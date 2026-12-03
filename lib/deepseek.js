/**
 * DeepSeek 官方账号余额查询。
 *
 * 走平台自己的接口 `/api/v0/users/get_user_summary`，鉴权头是 `x-dsh-auth-token`
 * （不是 Bearer —— 这是 dsh-deepseek-account-platform 内部的约定）。
 *
 * 凭据从 `$DSH_HOME/.credentials.yaml` 里读 `deepseek-account-platform/default`
 * 这条 grant 的 `payload.token`。这个文件是 YAML，但结构固定、只取两个字段，
 * 所以用正则而不是引入 yaml 依赖（插件只允许 node 内置模块）。
 *
 * 注意：DeepSeek 是**按钱计费**（¥），不是按百分比配额。所以这里返回 kind:"balance"，
 * 徽标和面板对它会显示金额而不是百分比。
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
 * 从 credentials.yaml 里取 DeepSeek 平台 token 与 issuer。
 *
 * 不引入 yaml 解析：这条记录的形状是固定的
 *   deepseek-account-platform/default:
 *     kind: grant
 *     payload:
 *       version: 1
 *       token: <64 chars>
 *       issuer: https://platform.deepseek.com
 * 用正则按缩进匹配即可，失败就返回 undefined。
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
 * @returns {Promise<{ok:true, kind:"balance", accounts:Array<{name:string, remain:number, total:number, percent:number, currency:string}>} | {ok:false, reason:string}>}
 */
export async function fetchDeepseekUsage() {
  const grant = readGrant();
  if (grant === void 0) {
    return { ok: false, reason: "还没有 DeepSeek 官方登录" };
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
