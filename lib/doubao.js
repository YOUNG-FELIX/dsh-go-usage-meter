/**
 * 豆包额度查询：复用 dsh-connect-doubao 的 quota 模块（纯 ESM，可直接 import）。
 * 别名导出 n = fetchQuota（5 分钟缓存）、G = loadDoubaoCredentials。
 * 别名属编译产物内部名，上游升级可能变，故整体 try/catch，失败返回 { ok:false, reason }。
 */
import { homedir } from "node:os";
import path from "node:path";

// dsh-connect-doubao 的 quota 模块（编译产物，文件名带版本 hash，可能随升级变化）。
const QUOTA_MODULE = path.join(
  homedir(), ".dsh", "profiles", "web", "node_modules",
  "dsh-connect-doubao", "lib", "doubao-quota-Bq-V97h9.js",
);

/** 懒加载：模块不存在或加载失败时，只让这一次查询失败。 */
async function loadQuotaModule() {
  return await import(QUOTA_MODULE);
}

/**
 * 豆包是否安装：探 quota 模块能否加载。
 * ⚠ 这里必须探 `dsh-connect-doubao` 的 quota 模块，**不能**只探本文件能不能
 * import —— 本文件永远能 import，于是「没装豆包」会被误判成「装了但查不到」，
 * 面板上就永远挂着一条「豆包 · 不可用」。
 * 探到一次就记住，避免每轮刷新都去 import 一个不存在的大文件。
 */
let installedProbe
export async function doubaoInstalled() {
  if (installedProbe === undefined) {
    try {
      await loadQuotaModule()
      installedProbe = true
    } catch {
      installedProbe = false
    }
  }
  return installedProbe
}

/**
 * 查一次豆包额度。
 * @returns {Promise<{ok:true, accounts:Array<{name:string, percent:number, fiveHour?:number, weekly?:number, exhausted:boolean, plan:string}>} | {ok:false, reason:string}>}
 */
export async function fetchDoubaoUsage() {
  let mod;
  try {
    mod = await loadQuotaModule();
  } catch {
    return { ok: false, status: "absent", reason: "豆包插件未安装或版本不匹配" };
  }
  let credentials;
  try {
    credentials = mod.G();
  } catch {
    return { ok: false, reason: "豆包登录态读取失败" };
  }
  if (credentials?.ok !== true) {
    return { ok: false, status: "absent", reason: "还没有豆包登录态" };
  }
  let view;
  try {
    view = await mod.n();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, reason: `豆包额度查询失败：${message.slice(0, 60)}` };
  }
  if (view === void 0 || view === null) {
    return { ok: false, reason: "豆包额度无响应" };
  }
  if (typeof view.error === "string" && view.error !== "") {
    return { ok: false, reason: `豆包额度查询失败：${view.error.slice(0, 60)}` };
  }
  const windows = Array.isArray(view.windows) ? view.windows : [];
  const pick = (type) => windows.find((w) => w?.type === type);
  // 额度制：窗口含 usedAmount / totalAmount（次数或积分），百分比是换算值。
  // 面板按「剩 / 总」显示，与 WorkBuddy、Trae 一致。
  const labelOf = (w) => {
    if (typeof w?.label === 'string' && w.label !== '') return w.label;
    if (w?.type === 'five_hour') return '五小时';
    if (w?.type === 'weekly') return '本周';
    if (w?.type === 'incentive') return '活动赠送';
    return '额度';
  };
  const amountOf = (w) => {
    const total = typeof w?.totalAmount === 'number' ? w.totalAmount : void 0;
    const used = typeof w?.usedAmount === 'number' ? w.usedAmount : void 0;
    if (total === void 0 || used === void 0) return void 0;
    return { label: labelOf(w), remain: Math.max(0, total - used), total };
  };
  const amounts = windows.map(amountOf).filter((a) => a !== void 0);
  const mainAmount = (() => {
    const byLabel = (name) => amounts.find((a) => a.label === name);
    return byLabel('五小时') ?? byLabel('本周') ?? amounts[0];
  })();
  const fiveHour = pick("five_hour");
  const weekly = pick("weekly");
  // 主指标用五小时窗口（用量最频繁、最先耗尽），没有就退到周窗口。
  const main = fiveHour ?? weekly;
  const percent =
    typeof main?.remainingPercent === "number"
      ? Math.max(0, Math.min(100, main.remainingPercent))
      : 0;
  return {
    ok: true,
    accounts: [
      {
        name:
          typeof credentials.name === "string" && credentials.name !== ""
            ? credentials.name
            : "豆包",
        percent: Math.round(percent),
        fiveHour:
          typeof fiveHour?.remainingPercent === "number"
            ? Math.round(fiveHour.remainingPercent)
            : void 0,
        weekly:
          typeof weekly?.remainingPercent === "number"
            ? Math.round(weekly.remainingPercent)
            : void 0,
        exhausted: view.exhausted === true,
        plan: typeof view.plan === "string" ? view.plan : "",
        // 额度制字段：面板按「剩 / 总」显示，百分比只用来画进度条。
        ...(mainAmount === void 0 ? {} : { remain: mainAmount.remain, total: mainAmount.total }),
        windows: amounts,
      },
    ],
  };
}
