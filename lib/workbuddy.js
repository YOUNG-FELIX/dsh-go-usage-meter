// WorkBuddy 剩余积分查询（纯 Node ESM，不依赖 dsh-connect-workbuddy）
//
// 数据来源：国内区计费接口
//   POST https://www.codebuddy.cn/v2/billing/meter/get-user-resource
// 凭据来源：$DSH_HOME/workbuddy-vault/cn/*.json 里的 auth.accessToken
//   （auth.expiresAt 单位是「秒」，不是毫秒）

import fs from "node:fs";
import path from "node:path";
import { homedir } from "node:os";

/** 凭据目录（国内区） */
const VAULT_DIR = path.join(homedir(), ".dsh", "workbuddy-vault", "cn");

/** 国内区计费网关基址 */
const CN_BILLING_BASE = "https://www.codebuddy.cn";

/** 单次请求超时（毫秒） */
const TIMEOUT_MS = 15000;

/** 「即将过期」窗口：3 天 */
const SOON_MS = 3 * 24 * 60 * 60 * 1000;

/** 把 Date 格式化成接口要求的 "YYYY-MM-DD HH:mm:ss"（本地时区） */
function formatTime(date) {
  const p = (n) => String(n).padStart(2, "0");
  return (
    `${date.getFullYear()}-${p(date.getMonth() + 1)}-${p(date.getDate())} ` +
    `${p(date.getHours())}:${p(date.getMinutes())}:${p(date.getSeconds())}`
  );
}

/** 解析接口返回的时间：毫秒时间戳或 "YYYY-MM-DD HH:mm:ss"（本地时区） */
function parseDate(raw) {
  if (typeof raw === "number" && raw > 1e12) return raw;
  if (typeof raw === "string" && raw !== "") {
    const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?$/.exec(raw.trim());
    if (m !== null) {
      const t = new Date(
        Number(m[1]), Number(m[2]) - 1, Number(m[3]),
        Number(m[4]), Number(m[5]), Number(m[6] ?? "0"),
      ).getTime();
      if (!Number.isNaN(t)) return t;
    }
    const fallback = Date.parse(raw);
    if (!Number.isNaN(fallback)) return fallback;
  }
  return undefined;
}

/** 取数字字段，非数字返回 undefined */
function num(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/** 优先取 "xxxPrecise"（字符串浮点），回退到普通数字字段 */
function preciseOf(pkg, key) {
  const precise = pkg[`${key}Precise`];
  if (typeof precise === "string" && precise !== "") {
    const parsed = Number.parseFloat(precise);
    if (Number.isFinite(parsed)) return parsed;
  }
  const direct = num(precise);
  if (direct !== undefined) return direct;
  return num(pkg[key]) ?? 0;
}

/** 读取凭据目录里的全部账号，坏文件跳过 */
function readAccounts() {
  const files = fs
    .readdirSync(VAULT_DIR)
    .filter((name) => name.endsWith(".json"))
    .sort();

  const accounts = [];
  for (const file of files) {
    try {
      const full = path.join(VAULT_DIR, file);
      const doc = JSON.parse(fs.readFileSync(full, "utf8"));
      const auth = doc.auth ?? {};
      if (typeof auth.accessToken !== "string" || auth.accessToken === "") continue;

      // 昵称优先用 account.nickname，其次 accountId，最后文件名
      const name =
        (doc.account && typeof doc.account.nickname === "string" && doc.account.nickname) ||
        doc.accountId ||
        file.replace(/\.json$/u, "");

      accounts.push({
        file,
        name,
        accountId: doc.accountId ?? "",
        uid: (doc.account && doc.account.uid) || "",
        domain: typeof auth.domain === "string" ? auth.domain : "",
        accessToken: auth.accessToken,
        // expiresAt 是「秒」，统一换算成毫秒
        expiresAtMs: typeof auth.expiresAt === "number" ? auth.expiresAt * 1000 : undefined,
      });
    } catch {
      // 单个凭据损坏不影响其它账号
    }
  }
  return accounts;
}

/** 构造计费请求的请求体（时间窗口：现在 → 现在 + 约 100 年） */
function buildBody(now) {
  return {
    PageNumber: 1,
    PageSize: 100,
    ProductCode: "p_tcaca",
    Status: [0, 3],
    PackageEndTimeRangeBegin: formatTime(now),
    PackageEndTimeRangeEnd: formatTime(new Date(now.getTime() + 3185136e6)),
  };
}

/** 请求一个账号的积分包列表，返回原始 Accounts 数组 */
async function fetchPackages(account, now) {
  const headers = {
    Authorization: `Bearer ${account.accessToken}`,
    Accept: "application/json",
    "Content-Type": "application/json",
    "User-Agent": "WorkBuddy/5.8.3",
    "X-Requested-With": "XMLHttpRequest",
    "X-CodeBuddy-Request": "1",
    "Accept-Language": "zh-CN",
    Origin: CN_BILLING_BASE,
    Referer: `${CN_BILLING_BASE}/`,
  };
  if (account.uid !== "") headers["X-User-Id"] = account.uid;
  if (account.domain !== "") headers["X-Domain"] = account.domain;

  const response = await fetch(`${CN_BILLING_BASE}/v2/billing/meter/get-user-resource`, {
    method: "POST",
    headers,
    body: JSON.stringify(buildBody(now)),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });

  const text = await response.text();
  // 网关对失效 token 回的是 HTML 401，所以先看状态码再解析 JSON
  if (response.status === 401 || response.status === 403) {
    throw new Error(`凭据被拒绝 (http ${response.status})，可能需要重新登录`);
  }
  let envelope;
  try {
    envelope = JSON.parse(text);
  } catch {
    throw new Error(`非 JSON 响应 (http ${response.status}): ${text.slice(0, 120)}`);
  }
  if (typeof envelope !== "object" || envelope === null) {
    throw new Error(`响应格式异常 (http ${response.status})`);
  }
  if (!response.ok || envelope.code !== 0) {
    throw new Error(`上游错误 (http ${response.status}, code ${envelope.code}): ${String(envelope.msg ?? "").slice(0, 120)}`);
  }

  const wrapper = typeof envelope.data === "object" && envelope.data !== null ? envelope.data : {};
  const resp = typeof wrapper.Response === "object" && wrapper.Response !== null ? wrapper.Response : {};
  const inner = typeof resp.Data === "object" && resp.Data !== null ? resp.Data : {};
  return Array.isArray(inner.Accounts) ? inner.Accounts : [];
}

/**
 * 汇总一个账号的积分包，规则与插件一致：
 * - CapacityType === 4 为月度周期包，取 CycleCapacity* 字段，无固定到期日
 * - 其它为一次性包，取 Capacity* 字段，按 ExpiredTime 过期
 * - 一次性包中已用完或已过期的剔除
 */
function summarize(packages, nowMs) {
  let remain = 0;
  let total = 0;
  let nearestExpiryMs;

  for (const raw of packages) {
    if (typeof raw !== "object" || raw === null) continue;
    const monthly = num(raw.CapacityType) === 4;

    const size = preciseOf(raw, "CycleCapacitySize") || preciseOf(raw, "CapacitySize");
    const hasCycleRemain =
      raw.CycleCapacityRemain !== undefined || raw.CycleCapacityRemainPrecise !== undefined;
    const rawRemain = hasCycleRemain
      ? preciseOf(raw, "CycleCapacityRemain")
      : preciseOf(raw, "CapacityRemain");
    const cappedRemain = rawRemain < 0 ? 0 : rawRemain;

    const cycleEndMs = parseDate(raw.CycleEndTime);
    const expiresAtMs = monthly ? undefined : parseDate(raw.ExpiredTime) ?? cycleEndMs;

    // 一次性包：用完或过期的不计入
    if (!monthly && (cappedRemain <= 0 || (expiresAtMs !== undefined && expiresAtMs <= nowMs))) continue;

    remain += cappedRemain;
    total += size;

    if (expiresAtMs !== undefined) {
      if (nearestExpiryMs === undefined || expiresAtMs < nearestExpiryMs) nearestExpiryMs = expiresAtMs;
    }
  }

  return {
    remain: Math.round(remain * 100) / 100,
    total: Math.round(total * 100) / 100,
    nearestExpiryMs,
  };
}

/**
 * 查询所有 WorkBuddy 账号的剩余积分。
 * 永不 throw：任何失败都返回 `{ ok: false, reason }`。
 * @returns {Promise<{ok: true, accounts: Array<{name: string, remain: number, total: number, percent: number, expiresAt: number|null}>} | {ok: false, reason: string}>}
 */
export async function fetchWorkbuddyUsage() {
  try {
    let accounts;
    try {
      accounts = readAccounts();
    } catch (error) {
      return { ok: false, status: 'error', reason: `读取凭据目录失败: ${error instanceof Error ? error.message : String(error)}` };
    }

    if (accounts.length === 0) {
      return { ok: false, status: 'absent', reason: "凭据目录下没有可用账号" };
    }

    const now = new Date();
    const nowMs = now.getTime();
    const result = [];
    const failures = [];

    for (const account of accounts) {
      // 本地判断过期（expiresAt 是秒，已换算成毫秒）
      if (account.expiresAtMs !== undefined && account.expiresAtMs <= nowMs) {
        failures.push(`${account.name}: accessToken 已过期`);
        continue;
      }

      try {
        const packages = await fetchPackages(account, now);
        const summary = summarize(packages, nowMs);
        const percent =
          summary.total > 0 ? Math.round((summary.remain / summary.total) * 1000) / 10 : 0;
        result.push({
          name: account.name,
          // 稳定标识：用户改昵称不会变成一个「新账号」，
          // 否则积分差值会按新键重新起基线（旧基线作废，历史对不上）。
          id: account.accountId || account.uid || account.name,
          remain: summary.remain,
          total: summary.total,
          percent,
          expiresAt: summary.nearestExpiryMs ?? null,
        });
      } catch (error) {
        failures.push(`${account.name}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }

    if (result.length === 0) {
      return { ok: false, status: 'error', reason: failures.join("；") || "没有取到任何账号的积分" };
    }

    return { ok: true, accounts: result };
  } catch (error) {
    return { ok: false, status: 'error', reason: error instanceof Error ? error.message : String(error) };
  }
}
