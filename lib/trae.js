/**
 * 查询 Trae 剩余积分（纯 Node ESM，无第三方依赖）。
 *
 * 复刻 dsh-connect-trae 的 TraeUsageClient.snapshot()：
 *   POST https://api.trae.cn/trae/api/v2/pay/web_user_ent_usage
 *   body {"require_usage": true}
 *   header Authorization: "Cloud-IDE-JWT <accessToken>"
 *
 * 只支持 CN 区域（国际版 ai 用的是订阅制 ide_user_pay_status，没有积分概念）。
 */

import fs from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

const AUTH_FILE = path.join(homedir(), ".dsh", ".trae-auth.cn.json");
const CN_PAY_BASE = "https://api.trae.cn";
const USAGE_PATH = "/trae/api/v2/pay/web_user_ent_usage";
const TIMEOUT_MS = 15000;

/** 上游 end_time 是秒，这里统一换算成毫秒（>1e12 视为已是毫秒）。 */
function epochToMs(value) {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return 0;
  return value > 1e12 ? value : value * 1000;
}

/** 区域判定：userRegion 声明 > host 后缀 > edition 标签，与插件保持一致。 */
function regionOfCredential(cred) {
  const raw = typeof cred.userRegion === "object" && cred.userRegion !== null
    ? cred.userRegion.region
    : cred.userRegion;
  if (typeof raw === "string") {
    const v = raw.trim().toLowerCase();
    if (v === "cn") return "cn";
    if (v === "sg" || v === "ai") return "ai";
    if (v === "us") return "us";
  }
  const host = typeof cred.host === "string" ? cred.host.trim() : "";
  if (host !== "") {
    try {
      const hostname = new URL(host.startsWith("http") ? host : `https://${host}`).hostname;
      if (hostname === "traeapi.us" || hostname.endsWith(".traeapi.us")) return "us";
      if (hostname === "trae.ai" || hostname.endsWith(".trae.ai")) return "ai";
      if (hostname === "trae.cn" || hostname.endsWith(".trae.cn") || hostname.endsWith(".trae.com.cn")) return "cn";
    } catch {
      // host 解析失败就退回 edition 判断
    }
  }
  return cred.edition === "sg" || cred.edition === "solo-sg" ? "ai" : "cn";
}

/**
 * 解析 web_user_ent_usage 的返回体，抽成「总积分 / 已用 / 剩余」。
 *
 * 返回体关键结构：
 *   usage_summary: { total_amount, consumed_amount, consumption_ratio }
 *   user_entitlement_pack_list[]:
 *     entitlement_base_info.available_endpoint  0=通用 1=Work
 *     entitlement_base_info.product_extra.package_extra.quota.credits_limit
 *     entitlement_base_info.quota.credits_limit  (旧版回退)
 *     usage.credits_amount                      已消耗
 */
function parseUsage(payload) {
  const summary = payload?.usage_summary ?? {};
  const total = Number(summary.total_amount) || 0;
  const consumed = Number(summary.consumed_amount) || 0;

  const rawPacks = Array.isArray(payload?.user_entitlement_pack_list)
    ? payload.user_entitlement_pack_list
    : [];

  // 逐个权益包统计剩余，用来兜底「summary 缺失」以及挑最早到期时间
  let packRemain = 0;
  let earliestExpiry = 0;   // 优先取还有余额的包里最早到期的
  let fallbackExpiry = 0;   // 全都用完时，退回所有包的最早到期时间
  for (const pack of rawPacks) {
    if (typeof pack !== "object" || pack === null) continue;
    const base = pack.entitlement_base_info ?? {};
    const packageQuota = base.product_extra?.package_extra?.quota;
    const limit = Number(packageQuota?.credits_limit ?? base.quota?.credits_limit ?? 0) || 0;
    const used = Number(pack.usage?.credits_amount ?? 0) || 0;
    const remain = Math.max(0, limit - used);
    if (limit <= 0) continue; // 「免费」这类无额度包不计入
    packRemain += remain;
    const end = epochToMs(Number(base.end_time));
    if (end > 0 && (fallbackExpiry === 0 || end < fallbackExpiry)) fallbackExpiry = end;
    if (remain > 0 && end > 0 && (earliestExpiry === 0 || end < earliestExpiry)) {
      earliestExpiry = end;
    }
  }

  const remain = Math.max(0, total - consumed);
  return {
    total,
    consumed,
    remain,
    // summary 全为 0 但包里有额度时，用包汇总兜底
    ...(total === 0 && packRemain > 0 ? { total: packRemain, remain: packRemain, consumed: 0 } : {}),
    expiresAt: earliestExpiry || fallbackExpiry || undefined,
  };
}

// ── 令牌刷新 ────────────────────────────────────────────────────────────────
//
// Trae 的 accessToken 只有 30 天，过期后必须用 refreshToken 换新的。
// 刷新走 dsh-connect-trae 同一套契约（lib/index.js 的 CURRENT_CONTRACT /
// refreshTraeCredential）：
//
//   POST <host>/trae/api/v3/oauth/ExchangeToken        当前契约，需 DeviceProof
//   POST <host>/cloudide/api/v3/trae/oauth/ExchangeToken  旧契约，无 DeviceProof
//
// 当前契约要用本机安装的私钥对「方法+路径+ClientID+refreshToken+时间戳+随机数」
// 做 RSA-SHA256 签名。这台机器上没有 Trae 桌面安装（没有 storage.json 里的
// deviceKeyPair），签不出来，所以只能走旧契约 —— 实测可用（HTTP 200）。
//
// ClientID 按版本区分，而且**只认自己那一个**：SOLO 版 200 而桌面版 10101
// "refresh token is not matched to the client"，桌面版反之亦然。凭据里存的
// edition 可能是错的（历史上默认写成 cn），所以两个都试，谁 200 谁就是对的，
// 并把结论写回凭据，下次不必再猜。
//
// 两个坑：
//   1) refreshToken 会**轮换** —— 每次刷新都返回新的，旧的立即失效。拿到新值
//      必须写回文件，否则第二次刷新就 20101 "refresh token is invalid"。
//   2) 刷新即消耗：成功一次就把新令牌落盘，不能只存在内存里。
const DESKTOP_CLIENT_ID = "ono9krqynydwx5";
const SOLO_CLIENT_ID = "en1oxy7wnw8j9n";
const LEGACY_EXCHANGE_PATH = "/cloudide/api/v3/trae/oauth/ExchangeToken";
const REFRESH_TIMEOUT_MS = 20000;

/** 单次 ExchangeToken 调用；成功返回新令牌组，失败抛错。 */
async function postExchange(host, clientId, cred) {
  const res = await fetch(`${host}${LEGACY_EXCHANGE_PATH}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      ClientID: clientId,
      ClientSecret: "-",
      RefreshToken: cred.refreshToken,
      UserID: cred.userId,
    }),
    signal: AbortSignal.timeout(REFRESH_TIMEOUT_MS),
  });
  const payload = await res.json().catch(() => ({}));
  const result = payload?.Result;
  if (!res.ok || typeof result?.Token !== "string" || result.Token === "") {
    const meta = payload?.ResponseMetadata?.Error;
    const code = meta?.Code ?? res.status;
    const why = meta?.Data?.["__Message.error"] ?? meta?.Message ?? "no token in response";
    throw new Error(`${clientId}: ${code} ${why}`);
  }
  return {
    accessToken: result.Token,
    refreshToken: typeof result.RefreshToken === "string" && result.RefreshToken !== "" ? result.RefreshToken : undefined,
    expiresAtMs: Number(result.TokenExpireAt) || 0,
    refreshExpiresAtMs: Number(result.RefreshExpireAt) || undefined,
  };
}

/**
 * 用 refreshToken 换新令牌。两个 ClientID 都试，成功的那个即正确版本。
 *
 * `preferred` 是凭据里已有的 edition —— 猜对了就不用多打一次请求。
 * 返回 { outcome, edition }，全失败时抛错（错误里列出每次尝试）。
 */
async function refreshCredential(cred, preferred) {
  if (typeof cred.refreshToken !== "string" || cred.refreshToken === "") {
    throw new Error("没有 refreshToken");
  }
  const host = (typeof cred.host === "string" && cred.host !== "" ? cred.host : "https://api.trae.cn").replace(/\/$/, "");

  // 先试凭据里声明的版本，再试另一个 —— 历史上 edition 被默认写成 cn，
  // 实际可能是 SOLO，所以不能只信它。
  const soloFirst = preferred === "solo" || preferred === "solo-sg";
  const order = soloFirst
    ? [["solo", SOLO_CLIENT_ID], ["cn", DESKTOP_CLIENT_ID]]
    : [["cn", DESKTOP_CLIENT_ID], ["solo", SOLO_CLIENT_ID]];

  const failures = [];
  for (const [edition, clientId] of order) {
    try {
      const outcome = await postExchange(host, clientId, cred);
      return { outcome, edition };
    } catch (error) {
      failures.push(`ExchangeToken ${error?.message ?? String(error)}`);
    }
  }
  throw new Error(failures.join("; "));
}

/**
 * 把刷新结果写回凭据文件。
 *
 * 读-改-写整体在同一个文件句柄生命周期内完成：期间别的进程可能也在刷新同一个
 * 账号（插件卡片、Trae 官方客户端），发现文件里的 refreshToken 已经不是我们
 * 用来刷新的那个，就放弃本次写入 —— 用别人的新令牌覆盖会把账号刷废。
 *
 * 写入用「临时文件 + rename」保证原子，避免半截 JSON 让插件读不出凭据。
 * 返回 true 表示写入成功，false 表示被别人抢先刷新过（本次结果作废）。
 */
function persistRefreshed(userId, usedRefreshToken, outcome, edition) {
  const document = JSON.parse(fs.readFileSync(AUTH_FILE, "utf8"));
  const list = Array.isArray(document?.credentials) ? document.credentials : [];
  const target = list.find((c) => c?.userId === userId);
  if (target === undefined) return false;

  // 乐观并发：文件里的 refreshToken 已经变了，说明别人先刷新成功了，
  // 我们的结果基于已被轮换掉的旧令牌，不能覆盖。
  if (target.refreshToken !== usedRefreshToken) return false;

  target.accessToken = outcome.accessToken;
  if (outcome.refreshToken !== undefined) target.refreshToken = outcome.refreshToken;
  if (outcome.expiresAtMs > 0) target.expiresAtMs = outcome.expiresAtMs;
  if (outcome.refreshExpiresAtMs !== undefined) target.refreshExpiresAtMs = outcome.refreshExpiresAtMs;
  // 记住这次试出来的真实版本，下次先试对的，省一次请求。
  if (edition === "solo" || edition === "cn") target.edition = edition;

  const tmp = `${AUTH_FILE}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(document, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, AUTH_FILE);
  return true;
}

/** 上游以鉴权失败拒绝（令牌过期/被吊销），而不是网络抖动。 */
function isAuthFailure(error) {
  const message = String(error?.message ?? error);
  return /\bHTTP (401|403)\b/u.test(message);
}

/** 单个账号查询；失败抛错，由调用方统一收敛。 */
async function fetchAccount(cred) {
  const region = regionOfCredential(cred);
  if (region !== "cn") {
    throw new Error(`账号 ${cred.accountName ?? "?"} 属于 ${region} 区域，仅支持 CN`);
  }
  const origin = "https://www.trae.cn";
  const res = await fetch(`${CN_PAY_BASE}${USAGE_PATH}`, {
    method: "POST",
    headers: {
      "Authorization": `Cloud-IDE-JWT ${cred.accessToken}`,
      "Content-Type": "application/json",
      "User-Agent": "Mozilla/5.0",
      "Origin": origin,
      "Referer": `${origin}/`,
    },
    body: JSON.stringify({ require_usage: true }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const payload = await res.json();
  const usage = parseUsage(payload);
  const percent = usage.total > 0
    ? Math.round((usage.remain / usage.total) * 1000) / 10
    : 0;
  return {
    name: cred.accountName || cred.userId || "Trae",
    // 稳定标识：accountName 是可改的昵称，userId 才是账号本体
    id: cred.userId || cred.accountName || "Trae",
    remain: usage.remain,
    total: usage.total,
    consumed: usage.consumed,
    percent,
    expiresAt: usage.expiresAt ?? null,
  };
}

/**
 * 读取本地 Trae 凭据并查询每个账号的剩余积分。
 * 任何异常都收敛成 { ok:false, reason }，绝不 throw。
 */
export async function fetchTraeUsage() {
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(AUTH_FILE, "utf8"));
  } catch (err) {
    return { ok: false, reason: `读不到 Trae 凭据（${AUTH_FILE}）` };
  }

  const credentials = Array.isArray(parsed?.credentials) ? parsed.credentials : [];
  if (credentials.length === 0) return { ok: false, reason: "Trae 凭据中没有账号" };

  const now = Date.now();
  const hasToken = (c) => typeof c?.accessToken === "string" && c.accessToken !== "";
  // 提前 2 分钟算过期，免得请求发出去正好卡在边界上。
  const freshEnough = (c) => Number(c.expiresAtMs) > now + 120_000;

  const accounts = [];
  const errors = [];
  const warnings = [];

  for (const cred of credentials) {
    if (!hasToken(cred) && !(typeof cred.refreshToken === "string" && cred.refreshToken !== "")) {
      errors.push(`${cred.accountName ?? cred.userId ?? "?"}: 没有可用令牌`);
      continue;
    }

    let usable = cred;

    // 先尝试用现有 accessToken 直接查；401/403 也当作需要刷新 —— 服务器侧
    // 可能提前吊销，本地 expiresAtMs 不总是可信。
    if (hasToken(cred) && freshEnough(cred)) {
      try {
        accounts.push(await fetchAccount(cred));
        continue;
      } catch (error) {
        if (!isAuthFailure(error)) {
          errors.push(`${cred.accountName ?? cred.userId ?? "?"}: ${error?.message ?? String(error)}`);
          continue;
        }
      }
    }

    // 走到这里说明令牌过期或被拒 —— 用 refreshToken 换新的。
    if (typeof cred.refreshToken !== "string" || cred.refreshToken === "") {
      errors.push(`${cred.accountName ?? cred.userId ?? "?"}: 登录已过期，且没有 refreshToken`);
      continue;
    }

    let refreshed;
    try {
      refreshed = await refreshCredential(cred, cred.edition);
    } catch (error) {
      errors.push(`${cred.accountName ?? cred.userId ?? "?"}: 刷新失败（${error?.message ?? String(error)}）`);
      continue;
    }

    usable = {
      ...cred,
      accessToken: refreshed.outcome.accessToken,
      ...(refreshed.outcome.refreshToken === undefined ? {} : { refreshToken: refreshed.outcome.refreshToken }),
      expiresAtMs: refreshed.outcome.expiresAtMs,
      edition: refreshed.edition,
    };

    // 立即落盘：refreshToken 会轮换，不写回的话下一次刷新就是 20101。
    try {
      const wrote = persistRefreshed(cred.userId, cred.refreshToken, refreshed.outcome, refreshed.edition);
      if (!wrote) warnings.push(`${cred.accountName ?? cred.userId}: 凭据已被其他进程刷新，本次结果未写回`);
    } catch (error) {
      warnings.push(`${cred.accountName ?? cred.userId}: 刷新成功但写回凭据失败（${error?.message ?? String(error)}）`);
    }
    if (refreshed.edition !== cred.edition) {
      warnings.push(`${cred.accountName ?? cred.userId}: 版本识别为 ${refreshed.edition}（原记录是 ${cred.edition}），已更正`);
    }

    try {
      accounts.push(await fetchAccount(usable));
    } catch (error) {
      errors.push(`${cred.accountName ?? cred.userId ?? "?"}: ${error?.message ?? String(error)}`);
    }
  }

  if (accounts.length === 0) {
    return { ok: false, reason: `Trae 查询失败：${errors.join("; ") || "未知错误"}` };
  }
  const notes = [...errors, ...warnings];
  return { ok: true, accounts, ...(notes.length > 0 ? { warnings: notes } : {}) };
}

export default fetchTraeUsage;
