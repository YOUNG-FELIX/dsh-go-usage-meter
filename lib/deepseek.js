/**
 * DeepSeek 官方账号余额查询。
 * 接口 `/api/v0/users/get_user_summary`，鉴权头 `x-dsh-auth-token`（不是 Bearer）。
 * 凭据取 `.credentials.yaml` 中 deepseek-account-platform/default 的 payload.token。
 * 插件只能用 node 内置模块，故用正则解析，不引 yaml。
 * 按钱计费（¥）而非配额百分比，返回 kind:"balance"，面板显示金额。
 */
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const CREDENTIALS_FILE = ".credentials.yaml";
const RECORD_KEY = "deepseek-account-platform/default";
const SUMMARY_PATH = "/api/v0/users/get_user_summary";

/** 凭据文件路径。 */
function credentialsPath() {
  return join(homedir(), ".dsh", CREDENTIALS_FILE);
}

/**
 * 从 credentials.yaml 取 token 与 issuer；失败返回 undefined。
 * 不引 yaml：记录形状固定，按缩进正则匹配即可
 *   deepseek-account-platform/default:
 *     kind: grant
 *     payload:
 *       version: 1
 *       token: <64 chars>
 *       issuer: https://platform.deepseek.com
 */
function readGrant() {
  let raw;
  try {
    raw = readFileSync(credentialsPath(), "utf8");
  } catch {
    return void 0;
  }
  // 只截取该 key 之后的一小段，避免误匹配别的记录里的 token。
  const start = raw.indexOf(`${RECORD_KEY}:`);
  if (start < 0) return void 0;
  const block = raw.slice(start, start + 600);
  const token = /token:\s*(\S+)/.exec(block)?.[1];
  const issuer = /issuer:\s*(\S+)/.exec(block)?.[1];
  if (token === void 0 || issuer === void 0) return void 0;
  return { token, issuer };
}

/** 从 wallets 里把同币种的余额加起来。 */
function sumWallets(wallets) {
  const byCurrency = new Map();
  for (const wallet of Array.isArray(wallets) ? wallets : []) {
    const currency = typeof wallet?.currency === "string" ? wallet.currency : "CNY";
    const balance = Number(wallet?.balance);
    if (!Number.isFinite(balance)) continue;
    byCurrency.set(currency, (byCurrency.get(currency) ?? 0) + balance);
  }
  return byCurrency;
}

/**
 * 查一次 DeepSeek 官方余额。
 * 成功 {ok:true,kind:"balance",accounts}，失败 {ok:false,reason}。
 * account 字段：name / remain / total / percent / currency。
 */
export async function fetchDeepseekUsage() {
  const grant = readGrant();
  if (grant === void 0) {
    return { ok: false, status: "absent", reason: "还没有 DeepSeek 官方登录" };
  }
  let body;
  try {
    const response = await fetch(new URL(SUMMARY_PATH, grant.issuer).href, {
      method: "GET",
      headers: {
        "x-dsh-auth-token": grant.token,
        accept: "application/json",
      },
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) {
      return { ok: false, reason: `DeepSeek 返回 ${response.status}` };
    }
    body = await response.json();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, reason: `DeepSeek 查询失败：${message.slice(0, 60)}` };
  }
  // 40003 = token 失效，需要重新登录。
  if (body?.code === 40003) {
    return { ok: false, reason: "DeepSeek 登录已失效，请重新登录" };
  }
  if (body?.code !== 0) {
    const msg = typeof body?.msg === "string" && body.msg !== "" ? body.msg : `code ${body?.code}`;
    return { ok: false, reason: `DeepSeek 查询失败：${msg.slice(0, 60)}` };
  }
  const data = body?.data?.biz_data;
  const normal = sumWallets(data?.normal_wallets);
  const bonus = sumWallets(data?.bonus_wallets);
  const accounts = [];
  for (const [currency, balance] of normal) {
    accounts.push({
      name: "DeepSeek 官方",
      // 充值余额 + 赠送余额：用户能花的是这两者之和。
      remain: Math.round((balance + (bonus.get(currency) ?? 0)) * 100) / 100,
      total: 0,
      percent: 0,
      currency,
    });
  }
  if (accounts.length === 0) {
    return { ok: false, reason: "DeepSeek 没有返回余额" };
  }
  return { ok: true, kind: "balance", accounts };
}
