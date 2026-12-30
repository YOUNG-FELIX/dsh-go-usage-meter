/**
 * 模型用量插件（dsh-go 原生界面）：输入框上方显示各模型剩余量，点开是详情面板。
 * 不走插件 HTTP 路由（引擎层鉴权会 401），各自读凭据查上游：豆包 import quota 模块，
 * Trae / WorkBuddy / DeepSeek 读凭据文件发请求。
 * ⚠ 任一 provider 失败都不得影响其他 provider，也不能让徽标报错。
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fetchDeepseekUsage } from './deepseek.js'
import { fetchNativeProvidersUsage } from './native-providers.js'
import { fetchCustomUsage, matchCustomId, readCustomConfigRaw, normalizeCustomEntry, upsertCustomEntry, deleteCustomEntry } from './custom.js'
import { createPanel } from './panel.js'
import { pickOption, fmtTokens } from './shared.js'
import { accountUsage, noteStreamUsage, backfillAccountCosts, flush as flushLedger, fixLegacyMoneyMixup, importFromLegacy, migrateLoopbackProviders, prune as pruneLedger, readOwnLedger, repairLedgerTotals, repriceLedger } from './collector.js'
import { CREDIT_UNIT_PROVIDERS, isCreditUnit, beginStateBatch, endStateBatch, addSessionCost, addSessionCredit, sessionCreditsOf, costStats, chartData, dayDetail, peakStatus, recentTrends, seedCreditBaseline, tokenStats, creditCycleUsed, creditSpentToday, creditSpentTotal, lastSpendProviderOf, lastTurnSpendOf, lastTurnOf, recordTurnTokens, providerTokensOf, money, moneyTotals, usageTotals, providerCostToday, providerCostTotal, recordBalanceSnapshot, recordTurnSpend, sessionCostOf } from './cost.js'
import { BUILTIN, buildDisplayList, formatValue, hostUnits, summarizeOthers, unitLabel, unitOf, unlimitedOf, REGISTRY_OVERRIDE_FILE } from './registry.js'
import { isMoneyProvider } from './price.js'
import { fetchLlmProvidersUsage } from './llm-providers.js'
import { mountWebApi } from './web.js'

/**
 * 懒加载频道账号积分查询（our-free-model Channel Pack：MiniMax / ZCode …）。
 * 模块可选：未安装或无登录账号时返回 {}，不留噪音行。
 */
async function fetchChannelPackUsageSafe() {
  try {
    const mod = await import('./channel-pack.js')
    return await mod.fetchChannelPackUsage(hostEnv())
  } catch {
    return {}
  }
}

/**
 * 频道账号读取器的宿主上下文（三者都可能缺席，逐个判空）。
 *   accountPool：our-free-model 提供的账号池，决定供应商清单（没账号的不出现）；
 *   connection：宿主注册的 /api/channel-pack 路由，进程内直调余额接口；
 *   llm：查 provider 显示名，查不到用 provider id。
 * 全缺时读取器退回读本地账号文件。
 */
let hostCtxRef = null
function hostEnv() {
  return {
    accountPool: hostCtxRef?.accountPool,
    connection: hostCtxRef?.connection,
    webServer: hostCtxRef?.webServer,
    llm: llmRef,
  }
}

/**
 * CodeArts（华为云 CodeArts Agent）积分。
 * 账号由 dsh-codearts 持有（不在 channel-pack 里），凭证为 AK/SK + STS security_token，
 * 接口需 SDK-HMAC-SHA256 签名；签名细节在 ./codearts.js，这里只懒加载 + 兜底。
 */
async function fetchCodeArtsUsageSafe() {
  try {
    const mod = await import('./codearts.js')
    return await mod.fetchCodeArtsUsage()
  } catch {
    return {}
  }
}

/** 大数字压成 1.2M / 34K（复用 shared.js 统一口径）。 */
const fmtTok = fmtTokens

export const name = 'dsh-go-usage-meter'

/** 宿主 llm 服务引用（原生选择器同源），apply 时注入。 */
let llmRef = null

/** provider 显示名与查询函数；workbuddy 单独懒加载，缺失时不影响整插件。 */
const PROVIDERS = [
  { id: 'deepseek', label: 'DeepSeek', run: fetchDeepseekUsage },
]

/** 懒加载 WorkBuddy 查询；模块可选，未装或凭据目录为空时返回失败而非让 import 崩溃。 */
async function fetchWorkbuddyUsage() {
  try {
    const mod = await import('./workbuddy.js')
    return await mod.fetchWorkbuddyUsage()
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    if (/Cannot find module|ERR_MODULE_NOT_FOUND/.test(message)) {
      return { ok: false, status: 'absent', reason: '未安装 WorkBuddy 用量模块' }
    }
    return { ok: false, status: 'error', reason: `WorkBuddy 查询失败：${message.slice(0, 50)}` }
  }
}

const WORKBUDDY_PROVIDER = { id: 'workbuddy', label: 'WorkBuddy', run: fetchWorkbuddyUsage }

/**
 * 懒加载 Qoder 查询。其余额接口需 jobToken 交换，通用 /user/balance 取不到，
 * 故借 Qoder 自己的 CLI（status --json）取数；未安装时静默不显示。
 */
async function fetchQoderUsageSafe(opts = {}) {
  try {
    const mod = await import('./qoder.js')
    return await mod.fetchQoderUsage(opts)
  } catch (error) {
    return { ok: false, status: 'error', reason: `Qoder 查询失败：${String(error?.message ?? error).slice(0, 50)}` }
  }
}

const QODER_PROVIDER = { id: 'qoder', label: 'Qoder', run: fetchQoderUsageSafe }

/**
 * 懒加载豆包查询。豆包无独立凭据，复用 dsh-connect-doubao 内部的 quota 模块
 * （编译产物，文件名带版本 hash）。
 * 没装豆包插件 → 模块不存在，静默不显示；版本变了 → doubao.js 返回 {ok:false,reason}。
 */
let doubaoProbe // undefined = 还没探过；null = 不可用；对象 = 可用
async function doubaoProvider() {
  if (doubaoProbe === undefined) {
    try {
      const mod = await import('./doubao.js')
      doubaoProbe = typeof mod.fetchDoubaoUsage === 'function' ? { mod } : null
    } catch {
      doubaoProbe = null
    }
  }
  return doubaoProbe
}
/** 豆包模块是否可加载：首次 import 探测后缓存（doubaoProvider 用）。 */
/** 豆包插件是否已安装：探不到 quota 模块即未装，fetchAll 不查、面板不显示。 */
async function doubaoInstalled() {
  try {
    const mod = await import('./doubao.js')
    if (typeof mod.doubaoInstalled !== 'function') return false
    return await mod.doubaoInstalled()
  } catch {
    return false
  }
}
async function fetchDoubaoUsageSafe() {
  const p = await doubaoProvider()
  if (p === null) return { ok: false, status: 'absent', reason: '豆包插件未安装' }
  try {
    return await p.mod.fetchDoubaoUsage()
  } catch (error) {
    return { ok: false, status: 'error', reason: `豆包查询失败：${String(error?.message ?? error).slice(0, 50)}` }
  }
}
const DOUBAO_PROVIDER = { id: 'doubao', label: '豆包', run: fetchDoubaoUsageSafe }

/**
 * 懒加载 Trae 查询（trae.js：读 ~/.dsh/.trae-auth.cn.json，CN 积分制）。
 * README 一直宣称有这条路径，但旧实现从未接进采集清单——trae.js 是死代码，
 * Trae 只剩原生枚举的一条 token 行，还被注册表的 credit 单位打成红色「0 积分」。
 * 读取器输出已是标准形状（remain=剩余积分、percent=剩余百分比），直接对接。
 */
async function fetchTraeUsageSafe() {
  try {
    const mod = await import('./trae.js')
    return await mod.fetchTraeUsage()
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    if (/Cannot find module|ERR_MODULE_NOT_FOUND/.test(message)) {
      return { ok: false, status: 'absent', reason: '未安装 Trae 用量模块' }
    }
    return { ok: false, status: 'error', reason: `Trae 查询失败：${message.slice(0, 50)}` }
  }
}

const TRAE_PROVIDER = { id: 'trae', label: 'Trae', run: fetchTraeUsageSafe }

/**
 * 显示模式：all 显示全部，current 只显示当前会话用的那个。
 * 存于 $DSH_HOME/dsh-go/dsh-go-usage-meter.json，改后立刻写盘，下次刷新生效（无需重启）。
 */
const SETTINGS_FILE = 'dsh-go-usage-meter.json'
const MODE_ALL = 'all'
const MODE_CURRENT = 'current'

const SORT_DESC = 'desc' // 剩余量从多到少
const SORT_ASC = 'asc'   // 剩余量从少到多（快用完的在前）

/**
 * 胶囊放几个供应商，三档：compact 只留一家(+N) / normal 18 字 / full 24 字上限。
 * 胶囊宽度跟随文字，写满会横贯一行，所以要分档；改档不需重启，当场重画。
 */
const STRIP_COMPACT = 'compact'
const STRIP_NORMAL = 'normal'
const STRIP_FULL = 'full'
// 档位 10/18/24 字；24 是 bridge stripText 硬上限。
const STRIP_BUDGET = { [STRIP_COMPACT]: 10, [STRIP_NORMAL]: 18, [STRIP_FULL]: 24 }
// 自动刷新间隔可选档（分钟）：默认 3 分钟（搭配每轮结束后实时自动刷新）。
const REFRESH_INTERVAL_OPTIONS = [1, 3, 5, 10]
const DEFAULT_REFRESH_INTERVAL_MIN = 3

function settingsPath() {
  return join(homedir(), '.dsh', 'dsh-go', SETTINGS_FILE)
}

/** 读注册表覆盖（可改 label / short / unit / order / pinned）；没有就返回空对象。 */
function readRegistryOverrides() {
  try {
    const parsed = JSON.parse(readFileSync(join(homedir(), '.dsh', 'dsh-go', REGISTRY_OVERRIDE_FILE), 'utf8'))
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
  } catch { return {} }
}

/**
 * 一家「花费」文字，按单位分类，绝不混算：
 *   money → 今日 ¥（官方价目表折算）；credit → 今日 N 积分（余额快照差值）；
 *   quota / token → 今日 N token。
 */
function spendLineOf(id, unit) {
  try {
    if (unit === 'money') {
      const t = providerCostToday(id)
      const total = providerCostTotal(id)
      const parts = []
      if (t.calls > 0 && t.cost > 0) parts.push(`今日 ¥${Number(t.cost).toFixed(2)}`)
      if (total > 0) parts.push(`总花费 ¥${Number(total).toFixed(2)}`)
      return parts.join(' · ')
    }
    if (unit === 'credit') {
      const c = creditSpentToday(id)
      const spent = creditSpentTotal(id)
      const cycle = creditCycleUsed(id)
      const total = typeof spent === 'number' && spent > 0 ? spent : (typeof cycle === 'number' ? cycle : 0)
      const parts = []
      if (typeof c === 'number' && c > 0) parts.push(`今日 ${Math.round(c)} 积分`)
      if (total > 0) parts.push(`总花费 ${Math.round(total)} 积分`)
      return parts.join(' · ')
    }
    const { today, total } = providerTokensOf(id)
    const parts = []
    if (today > 0) parts.push(`今日 ${fmtTok(today)} tk`)
    if (total > 0) parts.push(`总花费 ${fmtTok(total)} tk`)
    return parts.join(' · ')
  } catch { return '' }
}

/**
 * 供应商类型标签：money → 金额 / credit → 积分 / quota → 配额 /
 * token → 仅 token（查不到余额的网关/免费通道）。
 */
function typeLabelOf(row) {
  if (row.unit === 'money') return '金额'
  if (row.unit === 'credit') return '积分'
  if (row.unit === 'quota') return '配额'
  return row.token !== undefined ? '仅 token' : '免费'
}

/**
 * 一个账号在当前单位下的显示值（卡片账号明细与「其他」表格共用）。
 *   money → ¥/$ + 余额；credit → 余额 + 积分；quota → 百分比；token → 模型数。
 * ⚠ 任何单位下拿不到数字都给「—」，绝不拿别的字段顶替。
 */
export function accountCell(a, unit, currency) {
  if (!a || typeof a !== 'object') return '—'
  if (a.unlimited === true) return String(a.brief || '∞')
  const hasRemain = typeof a.remain === 'number' && Number.isFinite(a.remain)
  if (unit === 'money') {
    if (!hasRemain) return '—'
    const raw = currency ?? a.currency
    const sym = raw === 'USD' ? '$' : (typeof raw === 'string' && raw !== '' && raw !== 'CNY' && raw !== '¥' ? raw : '¥')
    const n = a.remain
    return `${sym}${Math.abs(n) >= 100 ? n.toFixed(0) : String(Number(n.toFixed(2)))}`
  }
  if (unit === 'credit') {
    if (!hasRemain) return typeof a.models === 'number' ? `${a.models} 模型` : '—'
    const n = a.remain
    return `${n >= 100 ? n.toFixed(0) : String(Number(n.toFixed(2)))} 积分`
  }
  if (unit === 'quota') {
    const pct = typeof a.percent === 'number' ? Math.round(a.percent) : undefined
    if (pct === undefined) return hasRemain ? String(Number(a.remain.toFixed(2))) : '—'
    return `${pct}%`
  }
  // token 单位：优先模型数；频道账号 remain 有意义（如 ZCode 剩 0）时报 tk。
  if (typeof a.models === 'number') return `${a.models} 模型`
  if (hasRemain) return `${a.remain >= 1000 ? fmtTok(a.remain) : fmt3(a.remain)} tk`
  return '—'
}

/**
 * 一家供应商的统一单元格（卡片与「其他」表格共用）。
 * 列固定：供应商 / 类型 / 金额 / 积分 / 额度 / token / 模型数；有值显示，无值 undefined。
 */
export function providerCells(m, oInfo) {
  const accounts = Array.isArray(m?.result?.accounts) ? m.result.accounts : []
  const unit = m?.unit
  const sum = (k) => {
    let total = 0
    let seen = false
    for (const a of accounts) {
      if (typeof a?.[k] !== 'number' || !Number.isFinite(a[k])) continue
      total += a[k]
      seen = true
    }
    return seen ? total : undefined
  }
  const models = typeof accounts[0]?.models === 'number' && accounts[0].models > 0
    ? accounts[0].models
    : undefined
  const remain = sum('remain')
  // 查不到数据（ok !== true）type 写「不可用」而非「token」：
  // ZCode 积分制的免费号没有积分桶，unit 推断成 token 会显示成「token | 空」，像没接入。
  const unavailable = m?.result?.ok !== true
  const cells = {
    label: m?.label ?? '',
    type: unavailable
      ? '不可用'
      : (unit === 'money' ? '金额' : unit === 'credit' ? '积分' : unit === 'quota' ? '额度' : 'token'),
    // 金额：仅金额制填余额；未设上限账户标「未设上限」。
    money: unit === 'money'
      ? (accounts.some((a) => a?.unlimited === true)
        ? '未设上限'
        : (remain === undefined ? undefined : `${accounts[0]?.currency === 'USD' ? '$' : '¥'}${Math.abs(remain) >= 100 ? remain.toFixed(0) : String(Number(remain.toFixed(2)))}`))
      : undefined,
    credit: unit === 'credit' ? (remain === undefined ? undefined : Math.round(remain * 10) / 10) : undefined,
    quota: unit === 'quota' ? (() => {
      const pcts = accounts.map((a) => (typeof a?.percent === 'number' ? a.percent : undefined)).filter((n) => n !== undefined)
      return pcts.length > 0 ? `${Math.round(Math.max(...pcts))}%` : undefined
    })() : undefined,
    token: typeof oInfo?.total === 'number' && oInfo.total > 0 ? fmtTok(oInfo.total) : undefined,
    models,
  }
  return cells
}

/** 读全部设置；文件缺失或损坏时用默认值。两个键互不覆盖。 */
function readSettings() {
  // 默认「仅当前」：胶囊贴在输入框里，读者只关心当前这家还剩多少。
  const fallback = {
    mode: MODE_CURRENT, sort: SORT_DESC, showUnavailable: false, strip: STRIP_FULL,
    refreshIntervalMin: DEFAULT_REFRESH_INTERVAL_MIN,
  }
  try {
    const parsed = JSON.parse(readFileSync(settingsPath(), 'utf8'))
    const mins = Number(parsed?.refreshIntervalMin)
    return {
      mode: parsed?.mode === MODE_ALL ? MODE_ALL : MODE_CURRENT,
      sort: parsed?.sort === SORT_ASC ? SORT_ASC : SORT_DESC,
      showUnavailable: parsed?.showUnavailable === true,
      strip: Object.hasOwn(STRIP_BUDGET, parsed?.strip) ? parsed.strip : STRIP_FULL,
      refreshIntervalMin: REFRESH_INTERVAL_OPTIONS.includes(mins) ? mins : DEFAULT_REFRESH_INTERVAL_MIN,
    }
  } catch {
    return fallback
  }
}

/** 合并写：先读回当前值再覆盖其中一个键，避免 mode/sort 互相抹掉。 */
function writeSettings(patch) {
  try {
    const path = settingsPath()
    mkdirSync(dirname(path), { recursive: true })
    const next = { ...readSettings(), ...patch }
    writeFileSync(path, `${JSON.stringify(next)}\n`, { mode: 384 })
    return true
  } catch {
    return false
  }
}

function readMode() { return readSettings().mode }
function readSort() { return readSettings().sort }
function readShowUnavailable() { return readSettings().showUnavailable }
function readStripDetail() { return readSettings().strip }
function readRefreshIntervalMin() { return readSettings().refreshIntervalMin }
function readRefreshIntervalMs() { return readRefreshIntervalMin() * 60_000 }
function stripBudget() { return STRIP_BUDGET[readStripDetail()] ?? BADGE_BUDGET_CHARS }
function writeMode(mode) { return writeSettings({ mode }) }
function writeSort(sort) { return writeSettings({ sort }) }
function writeShowUnavailable(v) { return writeSettings({ showUnavailable: v }) }
function writeStripDetail(v) { return writeSettings({ strip: v }) }
function writeRefreshIntervalMin(v) {
  const n = Number(v)
  if (!REFRESH_INTERVAL_OPTIONS.includes(n)) return false
  const ok = writeSettings({ refreshIntervalMin: n })
  if (ok) rescheduleAutoRefresh()
  return ok
}

/** 全局实时推送总线 + 单一后台定时刷新调度器（避免 strip/panel/micro/turnNote 各自开定时器）。 */
const liveSubscribers = new Set()
let lastRefreshAt = 0
let dataVersion = 0
let autoRefreshTimer = undefined
const dirtySessions = new Map() // sessionId -> { providerId, at }
const turnRefreshTimers = new Map() // sessionId -> { primary, followup }

function notifySubscribers() {
  dataVersion += 1
  for (const fn of [...liveSubscribers]) {
    try { fn() } catch {}
  }
}

function rescheduleAutoRefresh() {
  if (autoRefreshTimer !== undefined) {
    clearInterval(autoRefreshTimer)
    autoRefreshTimer = undefined
  }
  const ms = readRefreshIntervalMs()
  autoRefreshTimer = setInterval(() => {
    void fetchAllShared().catch(() => {})
  }, ms)
  autoRefreshTimer.unref?.()
}

function formatRefreshClock(atMs) {
  if (!atMs || !Number.isFinite(atMs)) return '尚未刷新'
  try {
    return new Date(atMs).toLocaleTimeString('zh-CN', {
      timeZone: 'Asia/Shanghai', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
    })
  } catch {
    return ''
  }
}

/** 胶囊即时重画：换档位时从缓存的 emit 重算一遍，不等 60 秒定时器。 */
const liveStrip = { emit: undefined, cached: [], refresh: undefined }

// ---------------------------------------------------------------- 本轮花费
//
// 跑完一轮在胶囊里把本轮花费「减」给用户看（余额下降 + 尾随 -0.011 后消失）。
// 数据源：自己账本当天累计费用(CNY)，回合前后各读一次相减。
// 读不到就不演，不影响其余功能。
const spend = { turnId: undefined, start: undefined, flashed: undefined, busy: false, token: 0, lastPlayAt: 0 }
// 结算基线必须按会话存，全局共用会把 A 会话花费算到 B 头上。
const baselineBySession = new Map() // sessionId -> 金额基线
const creditBaseBySession = new Map() // sessionId -> { provider, value } 积分基线
// 每个会话各自「当前在用哪家」，结算时记到该会话自己的 provider，不能读全局。
const providerBySession = new Map() // sessionId -> providerId
// 最近一次真正结算的会话；playSpend 恢复帧拿不到 scope，用它兜底查上轮花费。
let lastActiveSessionId

/** 本轮花费诊断日志：写一行，便于定位哪一步没走通。 */
function spendLog(tag, payload) {
  try {
    const path = join(homedir(), '.dsh', 'dsh-go', 'dsh-go-usage-meter.spend.log')
    let text
    try { text = JSON.stringify(payload) } catch { text = String(payload) }
    appendFileSync(path, `${new Date().toISOString()} ${tag} ${text}\n`, { mode: 384 })
  } catch {}
}

/** 今天到现在一共花了多少（读自己账本的 costCny）。 */
function todayCostOf() {
  try {
    const day = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Shanghai' })
    const record = readOwnLedger()?.days?.[day]
    const value = record?.costCny
    return typeof value === 'number' && Number.isFinite(value) ? value : undefined
  } catch {
    return undefined
  }
}

/** 花费保留至多 3 位小数并去掉尾随 0（0.0100 → 0.01）。 */
function fmtSpend(n) {
  const fixed = Math.abs(n).toFixed(3)
  return fixed.replace(/0+$/, '').replace(/\.$/, '')
}

/** 花费那一帧的文字：把当前那家余额减下去并挂负号金额。 */
function spendFrame(provider, results, delta, ratio) {
  const result = results.find((r) => r.id === provider)
  const part = badgePart(provider, result)
  const shown = ratio >= 1 ? delta : delta * ratio
  const tail = `-${fmtSpend(shown)}`
  // 仅金额制真的减余额；积分/百分比不同单位，只挂负号金额。
  if (result?.ok === true && result.kind === 'balance') {
    const m = part.text.match(/^(.*?)(-?\d+(?:\.\d+)?)(.*)$/)
    if (m !== null) {
      const left = Number(m[2]) - shown
      const amount = Math.abs(left) >= 100 ? left.toFixed(0) : String(Number(left.toFixed(2)))
      return `${m[1]}${amount}${m[3]} ${tail}`
    }
  }
  return `${part.text} ${tail}`
}

/** 跑完一轮：把这轮花费演一遍再收回。 */
function playSpend(delta) {
  const emit = liveStrip.emit
  spendLog('play', { delta, hasEmit: typeof emit === 'function', cached: liveStrip.cached?.length ?? 0 })
  if (typeof emit !== 'function' || !(delta > 0.0005)) return
  const results = liveStrip.cached
  const provider = lastGoodProvider ?? (results.some((r) => r.id === 'deepseek') ? 'deepseek' : undefined)
  if (provider === undefined) return
  const token = ++spend.token
  spend.busy = true
  const steps = [
    { ratio: 0.34, at: 0 },
    { ratio: 0.67, at: 420 },
    { ratio: 1, at: 840 },
    { ratio: 1, at: 1260 },
  ]
  const draw = (ratio) => {
    if (token !== spend.token) return
    try {
      emit({ text: spendFrame(provider, results, delta, ratio).slice(0, 24), icon: 'chart', tone: 'info' })
    } catch {
      // feed 已经换掉了，动画就此打住。
      spend.token += 1
      spend.busy = false
    }
  }
  for (const step of steps) setTimeout(() => draw(step.ratio), step.at)
  // 停一下再把正常内容放回去，让「-」自己消失。
  setTimeout(() => {
    if (token !== spend.token) return
    spend.busy = false
    const mode = readMode()
    try {
      emit({
        text: badgeText(results, mode, lastGoodProvider, stripBudget(), readSort(), lastActiveSessionId),
        icon: 'chart',
        tone: badgeTone(results, mode, lastGoodProvider) ?? 'muted',
      })
    } catch {}
    // 演完补一次真实余额，把缓存数字换成服务器真值。
    try { liveStrip.refresh?.() } catch {}
  }, 2600)
}

/** 回合状态：优先读 turnBoundary 投影（内存、免费），拿不到退回 feed scope 猜。 */
/** 排查用：dump turnBoundary 等候选投影实际取值，定位「上轮为空」是没触发还是没结算。 */
/**
 * 轮次结算兜底：没有 turn/end 事件时，靠「用量停滞」判断一轮结束。
 * 每家每次轮询读今日累计（credit 制 creditSpentToday / 金额制 providerCostToday），
 * 连续 STABLE_POLLS 次不变且比上次结算大，就把差值记成该轮消耗。
 */
/** 会话当前第几轮（turnOutline 投影最后一个 turn）；轮数增加=上一轮结束，比猜用量可靠。 */
/** 会话累计 token（tokenUsage 投影）；做差得上一轮用了多少 token。 */
function tokenUsageOf(ctx, sessionId) {
  if (typeof sessionId !== 'string' || sessionId === '') return undefined
  try {
    const sessions = ctx.get('sessions')
    const projections = ctx.get('sessionProjections')
    if (sessions === undefined || projections === undefined) return undefined
    const session = sessions.get(sessionId)
    if (session === undefined) return undefined
    const u = projections.snapshot(session, ['tokenUsage'])?.values?.tokenUsage
    if (u === null || typeof u !== 'object') return undefined
    const n = (Number(u.uncachedInputTokens) || 0) + (Number(u.outputTokens) || 0)
      + (Number(u.cacheReadTokens) || 0) + (Number(u.cacheWriteTokens) || 0)
    return n
  } catch {
    return undefined
  }
}

/** 这家要按什么念：钱 / 积分 / token。 */
function unitOfProvider(id) {
  if (isCreditUnit(id)) return 'credit'
  if (isMoneyProvider(id)) return 'money'
  return 'token'
}

function turnIndexOf(ctx, sessionId) {
  if (typeof sessionId !== 'string' || sessionId === '') return undefined
  try {
    const sessions = ctx.get('sessions')
    const projections = ctx.get('sessionProjections')
    if (sessions === undefined || projections === undefined) return undefined
    const session = sessions.get(sessionId)
    if (session === undefined) return undefined
    const outline = projections.snapshot(session, ['turnOutline'])?.values?.turnOutline
    if (!Array.isArray(outline) || outline.length === 0) return 0
    const last = outline[outline.length - 1]
    return typeof last?.turn === 'number' ? last.turn : outline.length
  } catch {
    return undefined
  }
}

const settleMarks = new Map()
const STABLE_POLLS = 3
let settleCtx
let settleRefresh


function pollSettle(sessionId, providerIds) {
  if (typeof sessionId !== 'string' || sessionId === '') return
  const turnNow = turnIndexOf(settleCtx, sessionId)
  for (const id of providerIds) {
    if (typeof id !== 'string' || id === '') continue
    const credit = isCreditUnit(id)
    const unitKind = unitOfProvider(id)
    // token 制（Trae/MiniMax/llm:* 只回模型列表）没有余额桶，必须在取值前分流，
    // 否则被下面 continue 跳过，「上轮」永远空。
    if (unitKind === 'token') {
      const tkey = sessionId + '\u0000' + id
      const nowTokens = tokenUsageOf(settleCtx, sessionId)
      if (typeof nowTokens !== 'number') continue
      const tmark = settleMarks.get(tkey)
      if (tmark === undefined) {
        settleMarks.set(tkey, { base: 0, turn: turnNow, stable: 0, tokens: nowTokens })
        continue
      }
      if (typeof turnNow === 'number' && typeof tmark.turn === 'number' && turnNow > tmark.turn) {
        const deltaTokens = nowTokens - (tmark.tokens ?? nowTokens)
        if (deltaTokens > 0) { try { recordTurnTokens(sessionId, id, deltaTokens) } catch {} }
        tmark.tokens = nowTokens
        tmark.turn = turnNow
      }
      settleMarks.set(tkey, tmark)
      if (settleMarks.size > 200) settleMarks.clear()
      continue
    }
    let value
    try {
      value = credit ? creditSpentToday(id) : providerCostToday(id).cost
    } catch {
      value = undefined
    }
    // 归为积分制但此部署无该积分桶（MiniMax 等）：退回 token 口径，否则「上轮」永远空。
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      const tkey = sessionId + '\u0000' + id
      const nowTokens = tokenUsageOf(settleCtx, sessionId)
      if (typeof nowTokens !== 'number') continue
      const tmark = settleMarks.get(tkey)
      if (tmark === undefined) {
        settleMarks.set(tkey, { base: 0, turn: turnNow, stable: 0, tokens: nowTokens })
        continue
      }
      if (typeof turnNow === 'number' && typeof tmark.turn === 'number' && turnNow > tmark.turn) {
        const deltaTokens = nowTokens - (tmark.tokens ?? nowTokens)
        if (deltaTokens > 0) { try { recordTurnTokens(sessionId, id, deltaTokens) } catch {} }
        tmark.tokens = nowTokens
        tmark.turn = turnNow
      }
      settleMarks.set(tkey, tmark)
      if (settleMarks.size > 200) settleMarks.clear()
      continue
    }
    const key = `${sessionId}\u0000${id}`
    // 首次见到就把 token 基准一起记下，否则第一轮结算差值恒为 0。
    const mark = settleMarks.get(key)
      ?? { base: value, turn: turnNow, stable: 0, tokens: tokenUsageOf(settleCtx, sessionId) }

    // 主路径：轮数增加 = 上一轮结束，差值就是那一轮消耗。
    if (typeof turnNow === 'number' && typeof mark.turn === 'number' && turnNow > mark.turn) {
      const delta = value - mark.base
      const prevBase = mark.base
      mark.base = value
      mark.turn = turnNow
      mark.stable = 0
      settleMarks.set(key, mark)
      if (delta > 1e-9) {
        try { recordTurnSpend(sessionId, id, delta) } catch {}
        if (credit) { try { addSessionCredit(sessionId, id, delta) } catch {} }
        else { try { addSessionCost(sessionId, delta) } catch {} }
      }
      // 积分制余额快照 60 秒才刷：刚结束那轮消耗常没进来（上轮偏小）。
      // 这里主动刷一次补差额。
      if (credit && typeof settleRefresh === 'function') {
        void Promise.resolve()
          .then(() => settleRefresh())
          .then(() => {
            const later = creditSpentToday(id)
            if (typeof later !== 'number') return
            if (later > prevBase + 1e-9) {
              // delta 已记过一次，这里只补「补刷后多出的部分」，否则会话积分重复累加。
              const extra = later - prevBase - Math.max(delta, 0)
              if (extra > 1e-9) { try { addSessionCredit(sessionId, id, extra) } catch {} }
              try { recordTurnSpend(sessionId, id, later - prevBase) } catch {}
              mark.base = later
            }
          })
          .catch(() => {})
      }
      continue
    }

    // 兜底：拿不到轮数（或同一轮内）时用「连续 N 次不变 + 有增长」判定。
    if (value > mark.base + 1e-9) {
      mark.stable = 0
      mark.base = mark.base // 保留起点，等停滞时一次性结算
      mark.cur = value
    } else if (Math.abs(value - (mark.cur ?? value)) <= 1e-9) {
      mark.stable = (mark.stable ?? 0) + 1
    }
    if (turnNow === undefined && (mark.stable ?? 0) >= STABLE_POLLS && (mark.cur ?? 0) > mark.base + 1e-9) {
      const delta = mark.cur - mark.base
      try { recordTurnSpend(sessionId, id, delta) } catch {}
      if (credit) { try { addSessionCredit(sessionId, id, delta) } catch {} }
      else { try { addSessionCost(sessionId, delta) } catch {} }
      mark.base = mark.cur
      mark.stable = 0
    }
    settleMarks.set(key, mark)
    // 留痕：/status?debug=1 能看到每家当前的基准与轮号。
    if (settleMarks.size > 200) settleMarks.clear()
  }
}

function debugTurnOf(ctx, sessionId) {
  const out = { sessionId, hasSessions: false, hasProjections: false, found: false, tb: null, error: null }
  try {
    const sessions = ctx.get('sessions')
    const projections = ctx.get('sessionProjections')
    out.hasSessions = sessions !== undefined
    out.hasProjections = projections !== undefined
    if (sessions === undefined || projections === undefined) return out
    const session = sessions.get(sessionId)
    out.found = session !== undefined
    if (session === undefined) return out
    // 把所有候选投影名都试一遍，看这个部署到底能拿到什么。
    const names = ['turnBoundary', 'turn', 'turns', 'usage', 'turnUsage', 'modelSelection', 'turnCost']
    out.try = {}
    for (const name of names) {
      try {
        const snap = projections.snapshot(session, [name])
        out.try[name] = snap?.values?.[name] === undefined ? null : snap.values[name]
      } catch (err) {
        out.try[name] = `ERR ${String(err?.message ?? err).slice(0, 60)}`
      }
    }
    const snapshot = projections.snapshot(session, ['turnBoundary'])
    out.tb = snapshot?.values?.turnBoundary ?? null
    out.keys = Object.keys(snapshot?.values ?? {})
    out.sessionKeys = Object.keys(session ?? {}).slice(0, 40)
    out.hasEvents = Array.isArray(session?.events)
    out.eventCount = Array.isArray(session?.events) ? session.events.length : -1
    out.snapshotAll = Object.keys(projections.snapshot(session)?.values ?? {})
    const peek = projections.snapshot(session, ['turnOutline', 'tokenUsage', 'sessionStats'])
    out.peek = {}
    for (const name of ['turnOutline', 'tokenUsage', 'sessionStats']) {
      const v = peek?.values?.[name]
      out.peek[name] = v === undefined ? null : JSON.parse(JSON.stringify(v, (k, val) => (typeof val === 'bigint' ? String(val) : val)))
    }
  } catch (err) {
    out.error = String(err?.message ?? err)
  }
  return out
}

function turnStateOf(ctx, scope) {
  const sessionId = scope?.sessionId
  if (typeof sessionId !== 'string' || sessionId === '') return undefined
  try {
    const sessions = ctx.get('sessions')
    const projections = ctx.get('sessionProjections')
    if (sessions === void 0 || projections === void 0) return undefined
    const session = sessions.get(sessionId)
    if (session === void 0) return undefined
    const snapshot = projections.snapshot(session, ['turnBoundary'])
    const tb = snapshot?.values?.turnBoundary
    if (tb === void 0 || tb === null) return undefined
    return { open: tb.openTurnStartSeq !== null, turn: tb.lastTurn }
  } catch {
    return undefined
  }
}

/** 结算上一轮：等账本落盘，最多重试 4 次(约 4 秒)，拿不到就安静放弃。 */
function settleSpend(start) {
  const settle = (tries) => {
    const now = todayCostOf()
    const delta = now === undefined ? undefined : now - start
    spendLog('settle', { tries, start, now, delta })
    if (delta !== undefined && delta > 0.0005) {
      playSpend(delta)
      return
    }
    if (tries > 0) setTimeout(() => settle(tries - 1), 900)
    else spendLog('giveup', { start, now })
  }
  setTimeout(() => settle(4), 500)
}

/** 供应商解析调试日志：真机排序不对时看它解析成了什么。 */
function providerLog(tag, payload) {
  try {
    const path = join(homedir(), '.dsh', 'dsh-go', 'dsh-go-usage-meter.spend.log')
    let text
    try { text = JSON.stringify(payload) } catch { text = String(payload) }
    appendFileSync(path, `${new Date().toISOString()} provider:${tag} ${text}\n`, { mode: 384 })
  } catch {}
}

/**
 * 回合结束检查点：读一次账本，与上次基线相减得本回合花费，再把基线推到最新。
 * 用「上回合结束」当基准而非回合开始快照：turnBoundary 投影不对外暴露（snapshot 读不到）。
 */
function checkpoint(reason, scope) {
  const now = todayCostOf()
  const sid = scope?.sessionId ?? ''
  lastActiveSessionId = sid
  // 优先用本会话自己的当前供应商，拿不到才退回全局兜底。
  const provider = providerBySession.get(sid) ?? lastGoodProvider ?? 'deepseek'
  const isCredit = CREDIT_UNIT_PROVIDERS.has(provider)
  // 积分制（WorkBuddy/Trae/豆包）costCny 恒 0，钱差值算不出花费，改用当天积分消耗差值。
  const creditNow = isCredit ? (creditSpentToday(provider) ?? 0) : undefined
  // 会话维度：本会话自己的基线，不与其他会话共享。
  spendLog('checkpoint', { reason, sid, now, baseline: baselineBySession.get(sid), provider, creditNow })
  let delta = 0
  if (isCredit) {
    // 第一次见到这家时没有基准，只记基准，不当作花费。
    const prevCredit = creditBaseBySession.get(sid)
    const sameProvider = prevCredit !== undefined && prevCredit.provider === provider
    creditBaseBySession.set(sid, { provider, value: creditNow })
    if (!sameProvider) return
    delta = creditNow - prevCredit.value
  } else {
    creditBaseBySession.delete(sid)
    if (now === undefined) return
    const baseline = baselineBySession.get(sid)
    baselineBySession.set(sid, now)
    if (baseline === undefined) return
    delta = now - baseline
  }
  // 同一时刻别重复演：动画在放或刚放过，就只更新基线。
  if (spend.busy || Date.now() - spend.lastPlayAt < 4000) return
  if (delta > 0.0005) {
    spend.lastPlayAt = Date.now()
    // 积分制 delta 是积分不是人民币：进「本会话积分」而非「本会话金额」。
    if (isCredit) { try { addSessionCredit(sid, provider, delta) } catch {} }
    else { try { addSessionCost(sid, delta) } catch {} }
    // 记到「本轮用的那家」头上，按会话记录，各会话上轮独立。
    recordTurnSpend(sid, provider, delta)
    playSpend(delta)
  }
}

/**
 * 回合边界检测，两条路谁先认出来算谁：
 *   1. turnBoundary 投影（准，3 秒轮询，纯内存）；2. strip feed 的 scope（回合中有 turnId）。
 * 共用同一份状态，靠「起点费用是否存在」保证同一轮只演一次。
 */
function trackTurnCost(ctx, scope) {
  const tb = turnStateOf(ctx, scope)
  if (tb === void 0 && scope?.turnId !== undefined) spendLog('noProjection', { turnId: scope.turnId })
  if (tb !== void 0) {
    if (tb.open) {
      const key = `t${tb.turn}`
      if (spend.turnId !== key) {
        spend.turnId = key
        spend.start = todayCostOf()
        spendLog('open', { key, start: spend.start })
      }
      return
    }
    // 回合已关闭：有起点就结算。
    if (spend.start === undefined || spend.turnId === undefined || spend.flashed === spend.turnId) return
    const start = spend.start
    spend.flashed = spend.turnId
    spend.start = undefined
    spend.turnId = undefined
    settleSpend(start)
    return
  }
  // 退化路径：靠 feed 的 scope 猜；回合中有 turnId，结束后 App 换回无 turnId 的 feed。
  const turnId = typeof scope?.turnId === 'string' ? scope.turnId : undefined
  if (turnId !== undefined) {
    spend.turnId = turnId
    return
  }
  if (spend.turnId !== undefined) {
    // 从「回合中」回到「空闲」：一轮结束，结算一次。
    spend.turnId = undefined
    checkpoint('idleFeed', scope)
    return
  }
  // 一直空闲：只在最开始时记基线，不重复结算。
  if (baselineBySession.get(scope?.sessionId ?? '') === undefined) checkpoint('idleFirst', scope)
}
function repaintStrip(ctx, scope) {
  if (typeof liveStrip.emit !== 'function') return
  try {
    const mode = readMode()
    liveStrip.emit({
      text: badgeText(liveStrip.cached, mode, currentProviderOf(ctx, scope), stripBudget(), readSort(), scope?.sessionId),
      icon: 'chart',
      tone: badgeTone(liveStrip.cached, mode, currentProviderOf(ctx, scope)) ?? 'muted',
    })
  } catch {
    // 重画失败无所谓：下一个 60 秒 tick 会补上。
  }
}

/**
 * 当前会话正在用的 provider id。
 * 读 modelSelection 投影：next（用户刚选、未发请求）优先于 lastUsed（上次真正发出）。
 * 拿不到返回 undefined，调用方据此退回「显示全部」。
 */
function currentProviderOf(ctx, scope) {
  const sessionId = scope?.sessionId
  if (typeof sessionId !== 'string' || sessionId === '') return lastSpendProviderOf()
  try {
    const sessions = ctx.get('sessions')
    const projections = ctx.get('sessionProjections')
    if (sessions === void 0 || projections === void 0) return void 0
    const session = sessions.get(sessionId)
    if (session === void 0) return void 0
    const snapshot = projections.snapshot(session, ['modelSelection'])
    const selection = snapshot?.values?.modelSelection
    const provider = selection?.next?.provider ?? selection?.lastUsed?.provider
    // 归一化：provider id 可能是 dsh-connect-workbuddy 这类带前缀的名字。
    const builtin = normalizeProviderId(provider)
    if (builtin !== void 0) return builtin
    // 内置四个都认不出时，再看是不是自定义 provider（按配置 match/id 匹配）。
    const custom = matchCustomId(provider)
    if (custom !== void 0) return custom
    // 投影没有/认不出：用「最近一次真花钱的那家」兜底，否则排序会退回 DeepSeek 打头。
    return lastSpendProviderOf()
  } catch {
    return lastSpendProviderOf()
  }
}

/**
 * 把 provider id 归一成面板 id：
 *   1. 优先精确匹配当前已拉到的真实供应商 id（如 `trae-ofm`、`workbuddy-optimize`、`llm:custom-nacho`），
 *      绝不把 `trae-ofm` 误砍成 `trae`（否则余额/积分快照全对不上，上轮永远为 0）；
 *   2. 找不到精确匹配时再剥壳（@scope/、dsh-connect-、dsh-）比对已知集合。
 */
function normalizeProviderId(providerId) {
  if (typeof providerId !== 'string' || providerId === '') return void 0
  const raw = providerId.trim()
  const lower = raw.toLowerCase()
  const liveIds = new Set(lastGoodResults.map((r) => String(r?.id ?? '')).filter(Boolean))
  if (liveIds.has(raw)) return raw
  for (const id of liveIds) {
    const idLower = id.toLowerCase()
    if (idLower === lower || idLower === `llm:${lower}` || idLower === `custom:${lower}`) return id
  }
  const stripped = lower
    .replace(/^@[^/]+\//u, '')
    .replace(/^dsh-connect-/u, '')
    .replace(/^dsh-/u, '')
  if (liveIds.has(stripped)) return stripped
  for (const id of liveIds) {
    if (id.toLowerCase() === stripped || id.toLowerCase() === `llm:${stripped}`) return id
  }
  for (const id of knownProviderIds()) {
    if (stripped === id) return id
  }
  // 兜底子串匹配：优先长 ID 避免 `trae` 抢掉 `trae-ofm`
  const sortedKnown = [...knownProviderIds()].sort((a, b) => b.length - a.length)
  for (const id of sortedKnown) {
    if (stripped.includes(id)) return id
  }
  return void 0
}

/** 候选 id 集合：内建 + registry 美化表 + 宿主配置推断的积分制 provider。 */
function knownProviderIds() {
  const now = Date.now()
  if (_knownIdsCache !== null && now - _knownIdsAt < 30_000) return _knownIdsCache
  const ids = new Set(BUILTIN_IDS)
  for (const meta of BUILTIN) ids.add(meta.id)
  for (const id of Object.keys(hostUnits())) ids.add(id)
  _knownIdsCache = [...ids].filter((x) => typeof x === 'string' && x !== '')
  _knownIdsAt = now
  return _knownIdsCache
}
let _knownIdsCache = null
let _knownIdsAt = 0

/** 模式下面那行小字：说明当前设置的实际效果；「只显示当前」拿不到 provider 时要说清已退回全部。 */
/**
 * 同一网关被多个 id 记录时合并成一条（llm:custom-x / custom-x / 真实 provider id 可能同源）。
 * 归并键优先 host（同域名即同一家），无 host 的内置读取器用别名表；
 * 合时保留信息最多那条（有余额 > 只有模型数），避免一条有金额一条只有 token。
 */
const GATEWAY_ALIAS = {
  'deepseek-official': 'deepseek',
  'deepseek-account': 'deepseek',
  qodercn: 'qoder',
  'qoder-global': 'qoder-global',   // 海外区确实是另一家，不合并
  'trae-global': 'trae-global',     // 同上
}

/** 一条结果的归并键：id 去前缀/序号，别名为准（不看 host）。 */
export function gatewayKeyOf(r) {
  const base = String(r?.id ?? '')
    .replace(/^(llm:|custom:)+/u, '')
    .replace(/#\d+$/u, '')
    .toLowerCase()
  return GATEWAY_ALIAS[base] ?? base
}

/** 这条结果的「信息量」：真实余额 > 有模型数 > 只有失败原因。 */
function infoScore(r) {
  if (r?.ok !== true) return 0
  const accounts = Array.isArray(r.accounts) ? r.accounts : []
  let score = 1
  for (const a of accounts) {
    if (a?.unlimited === true) score = Math.max(score, 2)
    if (typeof a?.remain === 'number' && Number.isFinite(a.remain)) score = Math.max(score, 4)
    if (typeof a?.models === 'number') score = Math.max(score, 3)
  }
  if (r.kind === 'balance') score += 1
  return score
}

/** 按网关合并结果列表，保持首次出现顺序。 */
export function dedupeResults(results = []) {
  // 第一轮：按 id 归并（llm:custom-x / custom-x / x 是同一家）
  const order = []
  const byKey = new Map()
  const pick = (cur, next) => (infoScore(next) > infoScore(cur)
    ? { ...next, id: cur.id, label: cur.label ?? next.label }
    : cur)
  for (const r of results) {
    if (!r || typeof r !== 'object') continue
    const key = gatewayKeyOf(r)
    const prev = byKey.get(key)
    if (prev === undefined) { byKey.set(key, r); order.push(key); continue }
    byKey.set(key, pick(prev, r))
  }
  // 第二轮：id 不同但 host 相同（同网关换配置名）也并成一条；
  // 合并到先出现的那条，保留信息更全的字段。
  const hostToKey = new Map()
  for (const key of [...order]) {
    const row = byKey.get(key)
    const host = typeof row?.host === 'string' ? row.host.toLowerCase() : ''
    if (host === '') continue
    const owner = hostToKey.get(host)
    if (owner === undefined) { hostToKey.set(host, key); continue }
    if (owner === key) continue
    byKey.set(owner, pick(byKey.get(owner), row))
    byKey.delete(key)
    const i = order.indexOf(key)
    if (i >= 0) order.splice(i, 1)
  }
  return order.map((k) => byKey.get(k))
}

function modeNoteText(mode, currentProvider, results = []) {
  if (mode !== MODE_CURRENT) return '徽标显示全部 provider'
  if (currentProvider === void 0) return '没读到当前模型，已退回显示全部'
  const label = shortLabelOf(currentProvider, results.find((r) => r.id === currentProvider))
  return `徽标只显示 ${label}`
}

/** 排序下面那行小字。 */
function sortNoteText(sort) {
  return sort === SORT_ASC ? '外部供应商按剩余量从少到多（快用完的在前）' : '外部供应商按剩余量从多到少'
}

/**
 * 一个 provider 的剩余量，用于排序：按钱计费返回金额（负数=欠费），其余返回剩余百分比。
 * DeepSeek 置顶不参与比较，两组不混排；查不到返回 -1（排最后）。
 */
function remainingOf(result) {
  if (result === void 0 || result.ok !== true || !Array.isArray(result.accounts) || result.accounts.length === 0) return -1
  if (result.kind === 'balance') {
    const b = result.accounts[0]?.remain
    return typeof b === 'number' ? b : -1
  }
  return Math.max(...result.accounts.map((a) => (typeof a.percent === 'number' ? a.percent : 0)))
}

/** 金额格式化：DeepSeek 按钱计费，显示 ¥x.xx 而非百分比。 */
function formatBalance(account) {
  const currency = account?.currency === 'CNY' || account?.currency === void 0 ? '¥' : `${account.currency} `
  const amount = typeof account?.remain === 'number' ? account.remain : 0
  return `${currency}${amount.toFixed(2)}`
}


/** 徽标短名（一行装四个）。未知供应商退化为结果自带 short 或 id 截断，不会显示不出来。 */
const SHORT_LABEL = {
  doubao: '豆包', workbuddy: 'WB', 'workbuddy-optimize': 'WB', deepseek: 'DS',
  'deepseek-account': 'DS', agnes: 'Agnes', tokenhub: 'Hub', zcode: 'ZCode',
  qoder: 'Qd', minimax: 'MM', codearts: 'CA', trae: 'Trae', 'trae-ofm': 'Trae',
}

/** provider 固定顺序（徽标与面板都按此排）。内置仅两家有专属探针，其余供应商由 allIdsOf() 动态取。 */
const BUILTIN_IDS = ['workbuddy', 'deepseek']
/** 兼容旧名。 */
const PROVIDER_ORDER = BUILTIN_IDS

/**
 * 上一次成功查到的结果。strip/panel 的 data 函数异步，首次 emit 要等网络（~1 秒）；
 * 会话中 scope 变化（带 turnId）时 bridge 会重建 feed，新 feed 这 1 秒无数据、胶囊会消失。
 * 故留一份上次结果：新 feed 建立即同步 emit 缓存，网络回来再覆盖。
 */
let lastGoodResults = []
// 余额结果缓存到磁盘（带时间戳，TTL 过期后台再刷）。
// 下次开面板直接读，不用等网络。
const BALANCE_CACHE_FILE = () => join(homedir(), '.dsh', 'dsh-go', 'dsh-go-usage-meter.balances.json')
const BALANCE_CACHE_TTL_MS = 5 * 60_000

function readBalanceCache() {
  try {
    const p = BALANCE_CACHE_FILE()
    if (!existsSync(p)) return null
    const j = JSON.parse(readFileSync(p, 'utf8'))
    if (!Array.isArray(j?.results)) return null
    // 即使超过 TTL 也可先用于首帧冷启动展示，避免重启瞬间丢失供应商列表；随后异步刷新会覆盖。
    if (typeof j.at === 'number' && Number.isFinite(j.at)) lastRefreshAt = j.at
    return j.results
  } catch { return null }
}

function writeBalanceCache(results) {
  try {
    const p = BALANCE_CACHE_FILE()
    mkdirSync(dirname(p), { recursive: true })
    const now = Date.now()
    lastRefreshAt = now
    writeFileSync(p, JSON.stringify({ at: now, results }))
  } catch { /* 缓存写失败不影响主流程 */ }
}
let lastGoodMode = MODE_ALL
let lastGoodProvider

/** 立刻能用的那一份（可能为空）。 */
function cachedResults() {
  return lastGoodResults
}

/**
 * 这条结果是不是「这家根本不存在」？只认「没装 / 没登录」——本机没有实体，不该占位。
 * 「超时 / 接口 500 / 余额字段缺失」是装了没查通，要保留。
 * 匹配 reason 文案而非 provider id，第三方插件同样措辞也会被同样处理。
 */
const ABSENT_REASONS = [
  /未安装/u,          // '未安装 WorkBuddy 用量模块' / '未安装 dsh-connect-qoder'
  /插件未安装/u,      // '豆包插件未安装或版本不匹配'
  /没有可用账号/u,    // '凭据目录下没有可用账号'
  /没有可用登录账号/u,
  /还没有.*登录态/u,  // '还没有豆包登录态'
  /没有可用/u,        // 其它「没有可用 X」变体
]
function isAbsentResult(result) {
  if (result === null || typeof result !== 'object') return true
  if (result.ok === true) return false
  // 结构化状态优先：读取器明确标了 absent / error 就按它判，不再靠 reason 文案猜
  // （文案一改，真故障会被误判成「没装」而整行吞掉）。
  if (result.status === 'absent') return true
  if (result.status === 'error') return false
  const reason = String(result.reason ?? '')
  // 频道账号读取器「一个账号都没有」时不产出条目。
  // 故它的失败只能是宿主接口不可用，同样当不存在。
  if (reason === '宿主余额接口不可用') return true
  // 以下文案匹配只作未标 status 的旧读取器的兼容回退。
  return ABSENT_REASONS.some((re) => re.test(reason))
}

/** 所有 provider 一起查，各自独立失败。opts.force=true 时绕过 Qoder 等读取器内部缓存。 */
async function fetchAll(opts = {}) {
  const force = opts?.force === true
  const withDoubao = (await doubaoInstalled()) ? [DOUBAO_PROVIDER, ...PROVIDERS] : PROVIDERS
  const all = [...withDoubao, WORKBUDDY_PROVIDER, TRAE_PROVIDER, QODER_PROVIDER]
  const llmPromise = fetchLlmProvidersUsage().catch(() => [])
  const [settled, custom, llm, native, channel, codearts] = await Promise.all([
    Promise.allSettled(all.map((p) => p.run({ force }))),
    fetchCustomUsage().catch(() => []),
    llmPromise,
    (async () => {
      const known = (await llmPromise).map((r) => r.id)
      return fetchNativeProvidersUsage(llmRef, known).catch(() => [])
    })(),
    fetchChannelPackUsageSafe(),
    fetchCodeArtsUsageSafe(),
  ])
  const results = all.map((provider, index) => {
    const outcome = settled[index]
    if (outcome.status === 'rejected') {
      const message =
        outcome.reason instanceof Error ? outcome.reason.message : String(outcome.reason)
      return { id: provider.id, label: provider.label, ok: false, reason: message.slice(0, 60) }
    }
    return { ...outcome.value, id: provider.id, label: provider.label }
  })
  results.push(...custom)
  results.push(...llm)
  results.push(...native)
  results.push(...Object.values(channel))
  results.push(...Object.values(codearts))
  results.splice(0, results.length, ...results.filter((r) => !isAbsentResult(r)))
  const merged = dedupeResults(results)
  results.length = 0
  results.push(...merged)

  // 防启动竞态：若 hostCtxRef.connection 尚未注入，保留缓存里来自 channel-pack 的有效条目，
  // 避免启动瞬间的早期刷新把 trae-ofm / minimax 等频道供应商抹掉。
  if (!hostCtxRef?.connection && lastGoodResults.length > 0) {
    const present = new Set(results.map((r) => gatewayKeyOf(r)))
    for (const prev of lastGoodResults) {
      if (prev?.ok === true && !present.has(gatewayKeyOf(prev))) {
        results.push(prev)
        present.add(gatewayKeyOf(prev))
      }
    }
  }

  recordSnapshots(results)
  if (results.some((r) => r.ok === true)) {
    lastGoodResults = results
    writeBalanceCache(results)
  } else {
    lastRefreshAt = Date.now()
  }
  fetchAllCached = { at: Date.now(), results }
  notifySubscribers()
  return results
}

/**
 * 定时器共用的采集入口：单飞 + 动态 TTL 缓存（按刷新间隔的 75% 或 25s 取小，避免短间隔被 TTL 拦截）。
 */
let fetchAllInFlight = null
let fetchAllCached = null // { at, results }
async function fetchAllShared() {
  const ttl = Math.min(45_000, Math.max(15_000, Math.floor(readRefreshIntervalMs() * 0.75)))
  if (fetchAllCached !== null && Date.now() - fetchAllCached.at < ttl) return fetchAllCached.results
  if (fetchAllInFlight !== null) return fetchAllInFlight
  fetchAllInFlight = (async () => {
    try {
      return await fetchAll({ force: false })
    } finally {
      fetchAllInFlight = null
    }
  })()
  return fetchAllInFlight
}

/** 强制刷新（手动点击刷新 / 每轮结束结算）：单飞去重 + 绕过读取器缓存 + 重置后台定时周期。 */
async function fetchAllForce() {
  if (fetchAllInFlight !== null) return fetchAllInFlight
  fetchAllInFlight = (async () => {
    try {
      const results = await fetchAll({ force: true })
      rescheduleAutoRefresh()
      return results
    } finally {
      fetchAllInFlight = null
    }
  })()
  return fetchAllInFlight
}

function recordSnapshots(results) {
  beginStateBatch()
  try {
    for (const result of results) {
      if (result?.ok !== true || !Array.isArray(result.accounts) || result.accounts.length === 0) continue
      const providerId = typeof result.id === 'string' && result.id !== ''
        ? result.id
        : `idx${results.indexOf(result)}`
      for (const account of result.accounts) {
        const remain = typeof account?.remain === 'number' ? account.remain : 0
        const total = typeof account?.total === 'number' ? account.total : undefined
        const accountId = account?.id ?? account?.accountId ?? account?.userId ?? account?.name ?? 'account'
        const key = `${providerId}\u0000${accountId}`
        recordBalanceSnapshot(key, remain, new Date(), total)
      }
    }
  } finally {
    endStateBatch()
  }
}

/** 全部 provider id：结果里出现的每一家（含频道账号，不能只算写死的两家）。 */
function allIds(results) {
  const out = []
  const seen = new Set()
  for (const r of results) {
    const id = String(r?.id ?? '')
    if (id === '' || seen.has(id)) continue
    seen.add(id)
    out.push(id)
  }
  return out
}

/**
 * 短名：优先结果自带 short，其次 SHORT_LABEL，最后 id 压到 4 字符。
 * 供应商清单动态，新供应商不在表里也不能把整串 id 塞进胶囊。
 */
function shortLabelOf(id, result) {
  if (typeof result?.short === 'string' && result.short !== '') return result.short
  if (SHORT_LABEL[id] !== undefined) return SHORT_LABEL[id]
  return String(id).replace(/^(llm:|custom:)/u, '').slice(0, 4)
}

/** 徽标文字上限：bridge 的 stripText 硬上限 24，超出硬截断。 */
const BADGE_MAX_CHARS = 24
/**
 * 实际预算 18 < 硬上限 24：胶囊宽度跟随文字，写满会成一条长横条；装不下的压成「+N」。
 */
const BADGE_BUDGET_CHARS = 18

/**
 * 把一个 provider 结果压成徽标短片段 + 紧急度分数（越小越紧急：
 * 欠费/用尽=0，快用完=1~2，其余按剩余百分比）。片段带单位（% / ¥），
 * 靠紧急度排序 + 24 字预算保证最重要的装得下。
 */
function badgePart(provider, result) {
  const short = shortLabelOf(provider, result)
  if (result === void 0 || result.ok !== true || !Array.isArray(result.accounts) || result.accounts.length === 0) {
    // 查不到也占位，让用户知道这个 provider 存在但没数据。
    return { text: `${short}--`, urgency: 50 }
  }
  if (result.kind === 'balance') {
    // 未设上限（New-API 占位 1e8）：remain 0 但不是没钱；否则 urgency=-1 会永久标红/黄。
    if (unlimitedOf(result)) {
      // 24 字预算，「Agne已用 $0.00」会挤掉第二家；用 ∞ 表示未设上限（面板仍写已用）。
      return { text: `${short}∞`, urgency: 30 }
    }
    // 多账号合并（llm-providers 算好 sumRemain）：按合计判断，否则一号花完会误判见底。
    const balance = typeof result.sumRemain === 'number'
      ? result.sumRemain
      : (typeof result.accounts[0]?.remain === 'number' ? result.accounts[0].remain : 0)
    // 金额精确到分不随意四舍五入；去尾随 0（-0.10 → -0.1，-0.1055 → -0.11），欠费用负号。
    const amount = Math.abs(balance) >= 100
      ? balance.toFixed(0)
      : String(Number(balance.toFixed(2)))
    // 带 ¥ 才能一眼看出是金额而非百分比；欠费负号保留。
    return {
      text: `${short}¥${amount}`,
      // 欠费最紧急，其次余额很少。
      urgency: balance <= 0 ? -1 : balance < 10 ? 1 : 20,
    }
  }
  // 积分制（WorkBuddy / Trae）：直接显示剩余积分，不换算成百分比。
  if (CREDIT_PROVIDERS.has(provider)) {
    const accounts = result.accounts
    const remain = accounts.reduce((s, a) => s + creditsOf(a.remain), 0)
    const total = accounts.reduce((s, a) => s + creditsOf(a.total), 0)
    const pct = total > 0 ? remain / total * 100 : 0
    // 积分可能到几千，超过 10000 写成 1.2万，避免占满 24 字预算。
    const shown = remain >= 10000 ? `${Math.round(remain / 1000) / 10}万` : String(Math.round(remain))
    return {
      text: `${short}${shown}`,
      urgency: remain <= 0 ? 0 : total > 0 && pct <= 20 ? 2 : Math.max(1, Math.min(50, pct)),
    }
  }
  // 多账号取最大剩余：一个号用尽会自动切到另一个。
  const percent = Math.round(
    Math.max(...result.accounts.map((a) => (typeof a.percent === 'number' ? a.percent : 0))),
  )
  // 额度制（豆包）显示剩余额度（同积分写法）。
  // 百分比制才写 %，两者混一行会分不清单位。
  const main = result.accounts[0]
  const amount = typeof main?.remain === 'number' ? fmt3(main.remain) : void 0
  return {
    text: `${short}${amount ?? `${percent}%`}`,
    urgency: percent <= 0 ? 0 : percent <= 20 ? 2 : percent,
  }
}

/**
 * 徽标显示什么：mode=all 时 DeepSeek 官方第一、其余按剩余量排序；mode=current 只显示当前那家。
 * 一行 24 字装不下全部，按序塞满预算即停，排前面的必可见。
 */
/**
 * 单家显示时胶囊尾部两段 `上轮-0.003 今日5.52`；上轮不过期，直到下一轮覆盖。
 */
function spendSuffixOf(provider, sessionId) {
  const parts = []
  const lastEntry = lastTurnOf(sessionId, provider)
  // 积分制不带 ¥：那家的量是积分，挂钱符号会误导。
  const isCredit = CREDIT_UNIT_PROVIDERS.has(provider)
  if (lastEntry !== void 0) {
    // 三种量各念各的：有钱念钱、有积分念分、都没有念 token。
    if (lastEntry.unit === 'token') {
      parts.push(`上轮${fmtTok(lastEntry.tokens)}`)
    } else if (lastEntry.unit === 'credit' || isCredit) {
      const v = Number(lastEntry.cost) || 0
      parts.push(`上轮${v < 0.1 ? '<0.1' : v < 1 ? v.toFixed(1) : String(Math.round(v))}`)
    } else {
      parts.push(`上轮-${(Number(lastEntry.cost) || 0).toFixed(3)}`)
    }
  }
  if (isCredit) {
    // 胶囊余额已由「短名+数值」显示，这里只挂 今日 / 总花费。
    const today = creditSpentToday(provider)
    if (typeof today === 'number' && today > 0) parts.push(`今日${Math.round(today)}`)
    const total = creditSpentTotal(provider)
    if (total > 0) parts.push(`总花费${Math.round(total)}`)
  } else if (isMoneyProvider(provider)) {
    const today = providerCostToday(provider)
    const symbol = process?.env?.DSH_CURRENCY_SYMBOL ?? '¥'
    if (today.calls > 0) parts.push(`今日${money(today.cost, symbol).replace(symbol, '')}`)
    const total = providerCostTotal(provider)
    if (total > 0) parts.push(`总花费${total.toFixed(2)}`)
  } else {
    // 既没钱也没积分：念 token，单位随量级走（1234→1.2K，1.5e7→15.2M）。
    const t = providerTokensOf(provider)
    if (t.today > 0) parts.push(`今日${fmtTok(t.today)}tk`)
    if (t.total > 0) parts.push(`总花费${fmtTok(t.total)}tk`)
  }
  return parts
}

function badgeText(results, mode, currentProvider, maxChars = BADGE_BUDGET_CHARS, sort = SORT_DESC, sessionId) {
  const only = mode === MODE_CURRENT && currentProvider !== void 0 ? currentProvider : void 0
  // DS 固定第一，其余按剩余量取前两个，之后折叠成「其他+N」。
  // 仅当前模式退回单家，不折叠。
  let ordered, otherCount = 0
  if (only !== void 0) {
    const r = results.find((x) => x.id === only)
    ordered = [{ id: only, ...badgePart(only, r) }]
  } else {
    const list = buildDisplayList(results, readRegistryOverrides())
    ordered = list.head.map((m) => {
      const part = badgePart(m.id, m.result)
      // 徽标用「短名+数值」，单位留给面板 subtitle。
      // 未设上限沿用紧凑写法，否则会撑成「已用$0.00」挤掉别家。
      const text = unlimitedOf(m.result) ? part.text : `${m.short}${formatValue(m, m.result).text}`
      return { id: m.id, ...part, text }
    })
    otherCount = list.others.length
  }
  if (ordered.length === 0) return '暂无用量'
  // 折叠组：末尾挂「其他+N」，点开面板看全部。
  if (otherCount > 0) ordered.push({ id: '__others__', text: `其他+${otherCount}`, urgency: 99 })
  // 仅当前模式：余额后挂「上轮」「今日」，装不下就少挂，优先保上轮。
  if (only !== void 0 && ordered.length === 1) {
    const spend = spendSuffixOf(only, sessionId)
    let text = ordered[0].text
    for (const part of spend) {
      const next = `${text} ${part}`
      if (next.length > maxChars) break
      text = next
    }
    return text
  }
  // 全部模式：先给当前那家挂「上轮」，再拿剩余空间塞别家。
  // 顺序不能反，否则被裁的是上轮。
  if (only === void 0 && currentProvider !== undefined) {
    const lastTurn = lastTurnSpendOf(sessionId, currentProvider)
    if (lastTurn !== void 0) {
      ordered = ordered.map((part) =>
        part.id === currentProvider ? { ...part, text: `${part.text} -${fmtSpend(lastTurn)}` } : part)
    }
  }
  // 逐个套入；整段装不下就改成省略号，避免露「豆包7」这种半截数字误读。
  let out = ''
  for (const part of ordered) {
    const next = out === '' ? part.text : `${out} ${part.text}`
    if (next.length <= maxChars) {
      out = next
      continue
    }
    if (out === '') return `${part.text.slice(0, Math.max(1, maxChars - 1))}…`
    return out.length + 1 <= maxChars ? `${out}…` : `${out.slice(0, Math.max(1, maxChars - 1))}…`
  }
  return out
}

/**
 * 徽标颜色：仅「全部显示的 provider 都见底」才标红（徽标是整行，一家用尽不染整行）。
 * 按钱计费余额 <= 0 视为见底。
 */
function badgeTone(results, mode, currentProvider) {
  const only = mode === MODE_CURRENT && currentProvider !== void 0 ? currentProvider : void 0
  const urgencies = []
  for (const provider of allIds(results)) {
    if (only !== void 0 && provider !== only) continue
    const result = results.find((r) => r.id === provider)
    if (result === void 0 || result.ok !== true || !Array.isArray(result.accounts) || result.accounts.length === 0) {
      continue
    }
    urgencies.push(badgePart(provider, result).urgency)
  }
  if (urgencies.length === 0) return void 0
  if (urgencies.every((u) => u <= 0)) return 'bad'
  if (urgencies.some((u) => u <= 2)) return 'warn'
  return void 0
}

/**
 * 额度类（积分制）供应商：显示积分而非百分比。
 * ⚠ 名单写死会漏掉新接入的供应商，让它掉进百分比分支（渲染成光秃秃的 100）；
 * 故用 has()：先查名单，再查 registry 单位判定（内建 + 覆盖 + creditMultiplier 推断）。
 */
const CREDIT_PROVIDERS = {
  has: (id) => CREDIT_BASE.has(id) || isCreditUnit(id),
}
// 豆包不在此列：它是配额制（registry unit=quota），旧名单误列积分制，
// 让 creditCycleUsed 把百分比当积分消耗算。
const CREDIT_BASE = new Set(['workbuddy', 'qoder', 'codearts', 'trae'])

/** 把积分取整显示，去掉无意义的小数尾巴。 */
function creditsOf(n) {
  if (typeof n !== 'number' || !Number.isFinite(n)) return 0
  // 小数最多保留 3 位，多的截掉。
  return Math.round(n * 1000) / 1000
}

/** 数字转成最多 3 位小数的字符串，去掉无意义的尾随 0。 */
export function fmt3(n) {
  if (typeof n !== 'number' || !Number.isFinite(n)) return '0'
  return String(Math.round(n * 1000) / 1000)
}

/** 金额格式：¥12.34 / $3.20；负数保留负号。 */
function moneyOf(account) {
  const cur = account?.currency === 'CNY' || account?.currency === void 0
    ? '¥'
    : account.currency === 'USD' ? '$' : String(account.currency)
  const amount = typeof account?.remain === 'number' ? account.remain : 0
  // 金额保留两位（最小单位分），不把 -0.1055 舍成改变数值；积分才用 3 位。
  return `${cur}${amount.toFixed(2)}`
}

/** 顶部摘要与明细用的完整显示名（不缩写、不重复名字）。 */
const FULL_LABEL = {
  doubao: '豆包', trae: 'Trae', 'trae-ofm': 'Trae', workbuddy: 'WorkBuddy',
  'workbuddy-optimize': 'WorkBuddy 优化版', deepseek: 'DeepSeek',
  qoder: 'Qoder', minimax: 'MiniMax Code', zcode: 'ZCode', codearts: 'CodeArts',
}

/**
 * 一家的显示名：结果自带 label（且 ≠ provider id）→ 注册表美化名 → id。
 * 「≠ id」必需：频道账号读取器把 id 当 label 传出，否则会显示小写 minimax 而非注册名。
 */
function displayNameOf(id, result) {
  const fromResult = typeof result?.label === 'string' ? result.label : ''
  if (fromResult !== '' && fromResult !== id) return fromResult
  return FULL_LABEL[id] ?? BUILTIN_BY_ID_SAFE[id]?.label ?? id
}
const BUILTIN_BY_ID_SAFE = Object.fromEntries(BUILTIN.map((b) => [b.id, b]))

/** 错误原因显示：原因里已含供应商名就不再加前缀（避免「Trae · Trae 登录已过期」）。 */
function reasonText(id, reason) {
  const label = FULL_LABEL[id] ?? id
  const text = typeof reason === 'string' && reason !== '' ? reason : '不可用'
  if (text.startsWith(label)) {
    const rest = text.slice(label.length).replace(/^[:：\s]+/, '')
    return rest === '' ? label : rest
  }
  return text
}

/** 把 provider 结果展开成「一个账号一行」：标题带账号名+关键数字，副标题放补充（到期/说明），不截断。 */
/**
 * 把「部分账号失败」补成 muted 行：ok===true 只代表至少一个账号通了，
 * 其余失败细节在 warnings 里，不渲染会让用户不知道另一个号已登不上。
 */
function withFailures(rows, result, display) {
  const warnings = Array.isArray(result?.warnings) ? result.warnings : []
  if (warnings.length === 0) return rows
  const extra = warnings.map((w) => ({
    title: `${display} · 账号不可用`,
    subtitle: String(w),
    tone: 'muted',
  }))
  return [...rows, ...extra]
}

export function rowsForProvider(id, result) {
  const display = id === 'deepseek' ? 'DeepSeek' : displayNameOf(id, result)
  if (result === void 0 || result.ok !== true) {
    return [{ title: `${display} · 不可用`, subtitle: reasonText(id, result?.reason), tone: 'muted' }]
  }
  const accounts = Array.isArray(result.accounts) ? result.accounts : []
  if (accounts.length === 0) {
    return [{ title: `${display} · 无账号`, subtitle: '没有可用的登录账号', tone: 'muted' }]
  }
  // 金额制：一个钱包一行；多账号必带账号名（否则两行看不出是哪个号）。
  // 未设上限号（占位 1e8）remain 0 但不是没钱，不能显示成「余额已用尽」误告警。
  if (result.kind === 'balance') {
    const multi = accounts.length > 1
    return accounts.map((a) => {
      const balance = typeof a.remain === 'number' ? a.remain : 0
      const rawName = typeof a.name === 'string' ? a.name.trim() : ''
      // 合并账号时 name 已是「TokenHub #1」，再加 display 前缀会变「TokenHub · TokenHub #1」。
      const who = multi && rawName !== ''
        ? (rawName.toLowerCase().startsWith(display.toLowerCase()) ? rawName : `${display} · ${rawName}`)
        : display
      if (a.unlimited === true) {
        const used = typeof a.brief === 'string' && a.brief !== '' ? a.brief : '未设上限'
        return { title: `${who} ${used}`, subtitle: '该站点未设消费上限', trailing: used, tone: 'good' }
      }
      return {
        title: `${who} ${moneyOf(a)}`,
        subtitle: balance <= 0 ? '余额已用尽，需要充值' : '按金额计费',
        trailing: moneyOf(a),
        tone: balance <= 0 ? 'bad' : balance < 10 ? 'warn' : 'good',
      }
    })
  }
  // 积分制：账号名 + 剩余积分（有总额补 / 总额）。
  // 判定用结果自身形态（unitOf：账号 unit → 读取器 kind → 形态推断），不靠 id 白名单。
  if (unitOf({ id }, result) === 'credit' || CREDIT_PROVIDERS.has(id)) {
    return withFailures(accounts.map((a) => {
      const remain = creditsOf(a.remain)
      const total = creditsOf(a.total)
      const pct = typeof a.percent === 'number' ? Math.round(a.percent) : 0
      const expiry = typeof a.expiresAt === 'number' && a.expiresAt > 0
        ? ` · ${new Date(a.expiresAt).toLocaleDateString('zh-CN')} 到期`
        : ''
      return {
        title: `${a.name ?? display} ${remain}${total > 0 ? ` / ${total}` : ''} 积分`,
        subtitle: total > 0 ? `剩 ${pct}%${expiry}` : `剩余积分${expiry}`,
        trailing: `${remain}`,
        tone: remain <= 0 ? 'bad' : pct > 0 && pct <= 20 ? 'warn' : 'good',
      }
    }), result, display)
  }
  // token 制账号（网关 / ZCode 免费号）：有模型数报模型数，否则报 token，不落百分比分支（显示 0% 标红）。
  if (unitOf({ id }, result) === 'token') {
    const models = accounts.reduce((s, a) => s + (typeof a.models === 'number' ? a.models : 0), 0)
    const remain = accounts.reduce((s, a) => s + (typeof a.remain === 'number' ? a.remain : 0), 0)
    const text = models > 0 ? `${models} 个模型` : `${fmtTok(remain)} tk`
    return accounts.map((a) => ({
      title: a.name ?? display,
      subtitle: models > 0 ? '已连接（余额接口未公开）' : '按 token 计',
      trailing: text,
      tone: 'muted',
    }))
  }
  // 额度制（豆包）：接口给 usedAmount/totalAmount，按窗口列「剩 / 总额」，百分比仅兜底。
  return accounts.map((a) => {
    const pct = Math.max(0, Math.min(100, Math.round(typeof a.percent === 'number' ? a.percent : 0)))
    const windows = Array.isArray(a.windows) ? a.windows : []
    if (windows.length > 0) {
      return {
        title: a.name ?? display,
        subtitle: typeof a.plan === 'string' && a.plan !== '' ? a.plan : '按额度计费',
        trailing: `${fmt3(windows[0].remain)} / ${fmt3(windows[0].total)}`,
        tone: pct <= 0 ? 'bad' : pct <= 20 ? 'warn' : 'good',
        lines: windows.map((w) => [w.label, `${fmt3(w.remain)} / ${fmt3(w.total)}`]),
      }
    }
    const parts = []
    if (typeof a.fiveHour === 'number') parts.push(`五小时 ${a.fiveHour}%`)
    if (typeof a.weekly === 'number') parts.push(`本周 ${a.weekly}%`)
    if (typeof a.plan === 'string' && a.plan !== '') parts.push(a.plan)
    return {
      title: `${a.name ?? display} 剩 ${pct}%`,
      subtitle: parts.join(' · ') || '按配额计费',
      trailing: `${pct}%`,
      tone: pct <= 0 ? 'bad' : pct <= 20 ? 'warn' : 'good',
    }
  })
}

/**
 * 账号明细（账号芯片 → 弹出面板）：按 provider 输出 keyValue 行，一账号一组不截断。
 * 返回 { key, title, items: [[名称, 值], ...], note }。
 */
export function accountsOf(id, result) {
  const full = FULL_LABEL[id] ?? id
  const label = displayNameOf(id, result)
  if (result === void 0 || result.ok !== true) {
    return { key: id, title: label, items: [], note: reasonText(id, result?.reason) }
  }
  const accounts = Array.isArray(result.accounts) ? result.accounts : []
  if (accounts.length === 0) {
    return { key: id, title: label, items: [], note: '没有可用的登录账号' }
  }
  // 金额制：每个钱包一行，账号名优先（多号时 full 会让两行看起来一样）。
  if (result.kind === 'balance') {
    const unlimitedCount = accounts.filter((a) => a.unlimited === true).length
    return {
      key: id,
      title: label,
      items: accounts.map((a) => {
        const name = typeof a.name === 'string' && a.name !== '' ? a.name : full
        if (a.unlimited === true) {
          const used = typeof a.brief === 'string' && a.brief !== '' ? a.brief : '未设上限'
          return [name, `${used}（未设上限）`]
        }
        return [name, moneyOf(a)]
      }),
      note: unlimitedCount > 0
        ? `${unlimitedCount} 个号未设上限`
        : (accounts.length > 1 ? `${accounts.length} 个钱包` : '按金额计费'),
    }
  }
  // 积分制：账号名 → 剩余积分（有总额补一句）。
  // 用 registry 统一判定，否则新供应商会掉进百分比分支。
  if (unitOf({ id }, result) === 'credit' || CREDIT_PROVIDERS.has(id) || isCreditUnit(id)) {
    return {
      key: id,
      title: label,
      items: accounts.map((a) => {
        const remain = fmt3(a.remain)
        const total = creditsOf(a.total)
        const suffix = total > 0 ? ` / ${fmt3(total)}` : ''
        // 分池（基础/加购）各自剩多少：Qoder 多笔额度只看合计不知哪笔快用完。
        // 最多列 3 笔（Trae 一个号可有十来个包，全列会横到看不见总额），其余压成「+N」。
        const poolList = Array.isArray(a.pools) ? a.pools : []
        const shown = poolList.slice(0, 3)
        const hidden = poolList.length - shown.length
        const pools = poolList.length > 1
          ? `（${shown.map((p) => `${p.label} ${fmt3(p.remain)}`).join(' + ')}${hidden > 0 ? ` +${hidden}` : ''}）`
          : ''
        const expiry = typeof a.expiresAt === 'number' && a.expiresAt > 0
          ? `（${new Date(a.expiresAt).toLocaleDateString('zh-CN')} 到期）`
          : ''
        return [a.name ?? full, `${remain}${suffix} 积分${pools}${expiry}`]
      }),
      note: `${accounts.length} 个账号`,
    }
  }
  // token 制账号（网关/ZCode 免费号）：有模型数报模型数，否则报 token。
  // 不落百分比分支（会显示 0% 像耗尽）。
  if (unitOf({ id }, result) === 'token') {
    const models = accounts.reduce((acc, a) => acc + (typeof a.models === 'number' ? a.models : 0), 0)
    return {
      key: id,
      title: label,
      items: accounts.map((a) => {
        if (typeof a.models === 'number') return [a.name ?? full, `${a.models} 个模型`]
        const remain = typeof a.remain === 'number' ? a.remain : 0
        return [a.name ?? full, `${fmtTok(remain)} tk`]
      }),
      note: models > 0 ? '已连接 · 余额接口未公开' : `共 ${accounts.length} 个账号`,
    }
  }
  // 额度制（豆包）：每窗口一行「剩 / 总」，百分比仅无额度数据时兜底。
  const windowRows = accounts.flatMap((a) => {
    const windows = Array.isArray(a.windows) ? a.windows : []
    return windows.map((w) => [w.label, `${fmt3(w.remain)} / ${fmt3(w.total)}`])
  })
  if (windowRows.length > 0) {
    return { key: id, title: label, items: windowRows, note: accounts[0]?.plan || '按额度计费' }
  }
  return {
    key: id,
    title: label,
    items: accounts.map((a) => {
      const pct = Math.max(0, Math.min(100, Math.round(typeof a.percent === 'number' ? a.percent : 0)))
      const extra = []
      if (typeof a.fiveHour === 'number') extra.push(`五小时 ${a.fiveHour}%`)
      if (typeof a.weekly === 'number') extra.push(`本周 ${a.weekly}%`)
      const tail = extra.length > 0 ? `（${extra.join(' · ')}）` : ''
      return [a.name ?? full, `剩 ${pct}%${tail}`]
    }),
    note: `${accounts.length} 个账号`,
  }
}

/**
 * 顶部摘要绑定值：DeepSeek 给金额，豆包给百分比进度（0-100），
 * WorkBuddy / Trae 给积分进度（value=剩余积分、max=总额度）。查不到统一 muted + 说明。
 */
export function summaryOf(id, result) {
  const full = FULL_LABEL[id] ?? id
  const bad = (why) => {
    if (id === 'deepseek') return { deepseekValue: '—', deepseekCaption: why, deepseekTone: 'muted' }
    // 查不到一律「—」+ 原因，不要回落 Value:0 —— 0 会被当成有效进度渲染成 0% 红条，误以为用光。
    return { [`${id}Label`]: full, [`${id}Value`]: '—', [`${id}Caption`]: why, [`${id}Tone`]: 'muted' }
  }
  if (result === void 0 || result.ok !== true || !Array.isArray(result.accounts) || result.accounts.length === 0) {
    return bad(reasonText(id, result?.reason))
  }
  const accounts = result.accounts
  // 金额制：所有钱包合计。
  if (result.kind === 'balance') {
    // 全是「未设上限」的号：没有余额可合计，说清楚而不是显示 ¥0.00 标红。
    if (accounts.every((a) => a.unlimited === true)) {
      const usedBriefs = accounts
        .map((a) => (typeof a.brief === 'string' && a.brief !== '' ? a.brief : ''))
        .filter((x) => x !== '')
      const text = usedBriefs.length > 0 ? usedBriefs.join(' · ') : '未设上限'
      const out = { [`${id}Value`]: text, [`${id}Caption`]: '该站点未设消费上限', [`${id}Tone`]: 'good' }
      if (id === 'deepseek') {
        return { deepseekValue: text, deepseekCaption: '该站点未设消费上限', deepseekTone: 'good' }
      }
      return out
    }
    const total = accounts.reduce((sum, a) => sum + (typeof a.remain === 'number' ? a.remain : 0), 0)
    const first = accounts[0]
    // 货币符号：CNY/缺省 → ¥，USD → $，其它按字面（别把 "USD0.06" 怼给用户）。
    const symbolOfCurrency = (c) => (c === 'USD' ? '$' : c === 'CNY' || c === void 0 ? '¥' : String(c))
    const cur = symbolOfCurrency(first?.currency)
    if (id === 'deepseek') {
      return {
        deepseekValue: `${cur}${total.toFixed(2)}`,
        deepseekCaption: total <= 0 ? '余额已用尽' : '剩余可用余额',
        deepseekTone: total <= 0 ? 'bad' : total < 10 ? 'warn' : 'good',
      }
    }
    return { [`${id}Value`]: `${cur}${total.toFixed(2)}`, [`${id}Caption`]: '剩余余额', [`${id}Tone`]: total <= 0 ? 'bad' : 'good' }
  }
  // token 计的账号（ZCode 免费号额度本就是 token）：显示「按 token 计」而非落百分比分支算出 0% 标红。
  const shapeUnit = unitOf({ id }, result)
  if (shapeUnit === 'token') {
    const models = accounts.reduce((s, a) => s + (typeof a.models === 'number' ? a.models : 0), 0)
    const remain = accounts.reduce((s, a) => s + (typeof a.remain === 'number' ? a.remain : 0), 0)
    return {
      [`${id}Label`]: full,
      [`${id}Value`]: models > 0 ? models : fmt3(remain),
      [`${id}Caption`]: models > 0 ? `已连接 · ${models} 个模型` : '按 token 计，无积分额度',
      [`${id}Tone`]: models > 0 ? 'good' : 'muted',
    }
  }
  // 积分制：直接显示剩余积分，不换百分比（避免无意义的 2.46%）。
  if (shapeUnit === 'credit' || CREDIT_PROVIDERS.has(id)) {
    const remain = accounts.reduce((s, a) => s + creditsOf(a.remain), 0)
    const total = accounts.reduce((s, a) => s + creditsOf(a.total), 0)
    const pct = total > 0 ? remain / total * 100 : 0
    return {
      [`${id}Value`]: `${fmt3(remain)}${total > 0 ? ` / ${fmt3(total)}` : ''} 积分`,
      [`${id}Caption`]: accounts.length > 1 ? `${accounts.length} 个账号` : '剩余积分',
      [`${id}Tone`]: remain <= 0 ? 'bad' : total > 0 && pct <= 20 ? 'warn' : 'good',
    }
  }
  // 百分比制（豆包）：进度条自带百分比，label 只放名字，避免重复。
  const pct = Math.max(0, Math.min(100, Math.round(
    Math.max(...accounts.map((a) => (typeof a.percent === 'number' ? a.percent : 0))),
  )))
  const main = accounts[0]
  const amount = typeof main?.remain === 'number' && typeof main?.total === 'number'
    ? `${fmt3(main.remain)} / ${fmt3(main.total)}`
    : void 0
  return {
    [`${id}Label`]: full,
    [`${id}Value`]: pct,
    [`${id}Tone`]: pct <= 0 ? 'bad' : pct <= 20 ? 'warn' : 'good',
    ...(amount === void 0 ? {} : { [`${id}Amount`]: amount }),
  }
}

/**
 * provider 结果 → 面板绑定字段：固定 percent / label / tone / detail 四个 key，
 * 面板按 id 拼 data.<id>Percent；失败时原因写 detail、进度条归零。
 */
function providerBindings(id, result, displayLabel, slotKey = id) {
  const label = displayLabel ?? id
  const key = (suffix) => `${slotKey}${suffix}`
  if (result === void 0 || result.ok !== true) {
    const reason = result?.reason ?? '未查询'
    return {
      [key('Percent')]: 0,
      [key('Label')]: `${label} · 不可用`,
      [key('Tone')]: 'bad',
      [key('Detail')]: reason,
    }
  }
  const accounts = Array.isArray(result.accounts) ? result.accounts : []
  if (accounts.length === 0) {
    return {
      [key('Percent')]: 0,
      [key('Label')]: `${label} · 无账号`,
      [key('Tone')]: 'warn',
      [key('Detail')]: '没有可用的登录账号',
    }
  }
  // 钱计费（DeepSeek）无百分比：进度条画余额健康度（<=0 见底 / <10 元提醒 / >=10 充足），文案写真实金额。
  if (result.kind === 'balance') {
    const account = accounts[0]
    const balance = typeof account?.remain === 'number' ? account.remain : 0
    const health = balance <= 0 ? 0 : balance < 10 ? 10 : 100
    return {
      [key('Percent')]: health,
      [key('Label')]: `${label} · ${formatBalance(account)}`,
      [key('Tone')]: balance <= 0 ? 'bad' : balance < 10 ? 'warn' : 'good',
      [key('Detail')]: balance <= 0 ? '余额已用尽，需要充值' : '按金额计费',
    }
  }
  const percents = accounts
    .map((a) => (typeof a.percent === 'number' ? a.percent : 0))
    .map((p) => Math.max(0, Math.min(100, Math.round(p))))
  // 进度条画「最好那个账号」，明细里列出每个账号。
  const lowest = Math.max(...percents)
  // 明细每个账号写成「名字 剩 X / Y」，用 · 分隔。
  const detail = accounts
    .map((a) => {
      const name = typeof a.name === 'string' && a.name !== '' ? a.name : '账号'
      const remain = typeof a.remain === 'number' ? Math.round(a.remain * 100) / 100 : 0
      const total = typeof a.total === 'number' ? Math.round(a.total * 100) / 100 : 0
      return total > 0 ? `${name} 剩 ${remain} / ${total}` : `${name} 剩 ${Math.round(a.percent ?? 0)}%`
    })
    .join(' · ')
  const headline = `${label} · 剩 ${lowest}%`
  return {
    [key('Percent')]: lowest,
    [key('Label')]: headline,
    [key('Tone')]: lowest <= 0 ? 'bad' : lowest <= 20 ? 'warn' : 'good',
    [key('Detail')]: detail,
  }
}


/** 面板设置动作调试日志：写设置时把事件原样记一行。 */
function logPanelAction(tag, event) {
  try {
    const path = join(homedir(), '.dsh', 'dsh-go', 'dsh-go-usage-meter.debug.log')
    let text
    try { text = JSON.stringify(event).slice(0, 600) } catch { text = String(event) }
    appendFileSync(path, `${new Date().toISOString()} ${tag} ${text}\n`, { mode: 384 })
  } catch {}
}



/** 工具名 → 供应商 id（imagegen 走 agnes/tokenhub/火山，workbuddy_draw_* 走 WorkBuddy），便于用量分开看。 */
function toolProviderOf(name) {
  const n = String(name).toLowerCase()
  if (n.startsWith('workbuddy_draw')) return 'workbuddy'
  if (n.includes('imagegen') || n.includes('generate_image')) return 'imagegen'
  if (n.includes('generate_video')) return 'video'
  if (n.includes('search')) return 'search'
  return 'tool'
}

/**
 * 挂宿主 llm/stream 钩子自采 token。钩子是监听器瀑布，只透传数据块、不改流协议，
 * 对正常对话无影响。拿不到钩子（老宿主 / 权限不足）时安静跳过，
 * 胶囊与面板余额走另一条路（各自查上游），不受影响。
 */
function installCollector(ctx) {
  try {
    if (typeof ctx.on !== 'function') return
    ctx.on('llm/stream', (options, next) => {
      const startedAtMs = Date.now()
      const model = options?.model
      const sessionId = options?.sessionId
      const provider = options?.provider
      const source = next()
      return (async function* relay() {
        let streamUsage
        for await (const chunk of source) {
          streamUsage = noteStreamUsage(streamUsage, chunk)
          yield chunk
        }
        if (streamUsage !== undefined) {
          const rec = accountUsage(streamUsage, model, sessionId, startedAtMs, provider)
          if (rec && (rec.tokens > 0 || rec.costCny > 0)) {
            const sid = typeof sessionId === 'string' ? sessionId : ''
            const resolvedProv = normalizeProviderId(provider) ?? rec.providerId
            if (sid) {
              dirtySessions.set(sid, { providerId: resolvedProv, at: Date.now() })
              if (resolvedProv) providerBySession.set(sid, resolvedProv)
            }
            // 账本/token 已有新变化：立即通知订阅端重绘，并防抖准备回合结束后余额校准。
            notifySubscribers()
          }
        }
      })()
    }, { global: true })
    // 宿主会话事件：捕获每轮结束（turn/end），Web 端与原生端均可靠触发即时刷新与上轮结算。
    ctx.on('session/event', (session, event) => {
      try {
        if (!event || event.type !== 'turn/end') return
        const sid = typeof session?.id === 'string' ? session.id : (typeof session === 'string' ? session : '')
        if (sid) onTurnCompleted(ctx, sid, 'session/event')
      } catch {}
    }, { global: true })
    // 工具调用采集：生图/视频不走 llm/stream，只有 tool/result；无 token 但调用次数真实，记一笔 calls。
    ctx.on('tool/result', (event) => {
      try {
        const name = String(event?.message?.name ?? event?.name ?? '')
        if (!name) return
        const isCostly = /generate_image|generate_video|workbuddy_draw|imagegen|draw_image|draw_video|web_search|x_search/i.test(name)
        if (!isCostly) return
        const provider = toolProviderOf(name)
        const model = name.replace(/^(generate|workbuddy)_/u, '') || name
        const sid = event?.message?.sessionId
        accountUsage({ inputTokens: 0, outputTokens: 0 }, model, sid, Date.now(), provider)
        if (typeof sid === 'string' && sid !== '') {
          dirtySessions.set(sid, { providerId: provider, at: Date.now() })
        }
        notifySubscribers()
      } catch {}
    }, { global: true })
    ctx.effect?.(() => () => {
      flushLedger()
      if (autoRefreshTimer !== undefined) {
        clearInterval(autoRefreshTimer)
        autoRefreshTimer = undefined
      }
      if (serviceWarmTimer !== undefined) {
        clearTimeout(serviceWarmTimer)
        serviceWarmTimer = undefined
      }
      for (const timers of turnRefreshTimers.values()) {
        if (timers.primary) clearTimeout(timers.primary)
        if (timers.followup) clearTimeout(timers.followup)
      }
      turnRefreshTimers.clear()
      liveSubscribers.clear()
    }, 'dsh-go-usage-meter: cleanup & flush ledger')
    // 一次性迁移：从 cost-meter 老账本搬金额制供应商花费。
    // 积分制不搬钱（积分在独立状态文件）。
    const imported = importFromLegacy()
    // 迁移历史账本里的回环地址（127.0.0.1）记录 → 归到真实渠道。
    try { migrateLoopbackProviders() } catch {}
    if (imported > 0) flushLedger()
    // 校正历史账本：非金额制供应商曾被误折算成 ¥，清零。
    const fixed = fixLegacyMoneyMixup()
    if (fixed > 0 || imported > 0) flushLedger()
    // 日级合计与供应商级合计可能被老账本导入拉歪：对齐一次。
    const repaired = repairLedgerTotals()
    if (repaired > 0) flushLedger()
    // 汇率口径变了：老账本人民币按当前汇率重算一次。
    // 积分「总」起始基数：旧累计已双计无法反推逐日。
    // 用 Σ总额-剩余 一次性接续（幂等）。
    try { seedCreditBaseline() } catch {}
    const repriced = repriceLedger()
    if (repriced > 0) flushLedger()
    // 账号渠道（deepseek-account）历史上只记 token 不记钱，一次性补算。
    const backfilled = backfillAccountCosts()
    if (backfilled > 0) flushLedger()
    pruneLedger()
  } catch {
    // 挂不上就算了，静默降级。
  }
}


/**
 * Web 半身要用的全部读取/计算函数：badgeText / badgeTone / buildDisplayList 等私有函数原样交出，
 * 让 Web 胶囊与原生胶囊用同一行代码算出同一字符串。
 */
/**
 * Web 半身的「上轮」结算：Web 无 strip feed，用 turnBoundary 投影当开关
 * （回合开推基线、回合关算差值记到本轮所用 provider）；浏览器 5 秒轮询 /status。
 */
const webTurns = new Map()

function settleWebTurn(sessionId, provider, isCredit, baselineOnly) {
  let delta = 0
  if (isCredit) {
    const now = creditSpentToday(provider) ?? 0
    const prev = creditBaseBySession.get(sessionId)
    creditBaseBySession.set(sessionId, { provider, value: now })
    if (prev !== undefined && prev.provider === provider) delta = now - prev.value
  } else {
    creditBaseBySession.delete(sessionId)
    const now = todayCostOf()
    if (now === undefined) return
    const prev = baselineBySession.get(sessionId)
    baselineBySession.set(sessionId, now)
    if (prev !== undefined) delta = now - prev
  }
  if (baselineOnly || !(delta > 0.0005)) return
  try {
    if (isCredit) addSessionCredit(sessionId, provider, delta)
    else addSessionCost(sessionId, delta)
    recordTurnSpend(sessionId, provider, delta)
  } catch {}
}

function webTurnTick(ctx, sessionId) {
  if (typeof sessionId !== 'string' || sessionId === '') return
  const tb = turnStateOf(ctx, { sessionId })
  if (tb === undefined) return
  const prev = webTurns.get(sessionId)
  webTurns.set(sessionId, { turn: tb.turn, open: tb.open })
  const provider = currentProviderOf(ctx, { sessionId })
    ?? providerBySession.get(sessionId) ?? lastGoodProvider ?? 'deepseek'
  const isCredit = CREDIT_UNIT_PROVIDERS.has(provider)
  if (tb.open) {
    // 回合开始：把基线推到当下；上轮已结账，这里差值≈0 不会重复计。
    if (prev === undefined || prev.open !== true) settleWebTurn(sessionId, provider, isCredit, true)
    return
  }
  if (prev !== undefined && prev.open === true) settleWebTurn(sessionId, provider, isCredit, false)
}

/**
 * 胶囊里一家供应商的完整一段：`DS¥7.72 上轮-0.011 今日0.02 总0.08`。
 * Web 端要求每家都自带这四个数，故逐家拼段再 join（不复用 badgeText）。
 */
function badgeSegmentOf(m, sessionId) {
  const part = badgePart(m.id, m.result)
  const seg = [part.text]
  const unit = m?.unit ?? ''
  // 四个数固定给全（没有就写 0），每家都是这几段。
  const last = lastTurnSpendOf(sessionId, m.id)
  if (typeof last === 'number') {
    seg.push(CREDIT_UNIT_PROVIDERS.has(m.id) ? `上轮${Math.round(last)}` : `上轮-${last.toFixed(3)}`)
  }
  if (unit === 'credit') {
    const today = creditSpentToday(m.id)
    seg.push(`今日${Math.round(typeof today === 'number' ? today : 0)}`)
    const spent = creditSpentTotal(m.id)
    const cycle = creditCycleUsed(m.id)
    const total = spent > 0 ? spent : (typeof cycle === 'number' ? cycle : 0)
    seg.push(`总花费${Math.round(total)}`)
  } else if (unit === 'money') {
    const today = providerCostToday(m.id)
    seg.push(`今日${Number(today.cost ?? 0).toFixed(2)}`)
    seg.push(`总花费${providerCostTotal(m.id).toFixed(2)}`)
  }
  return seg.join(' ')
}

/** 胶囊整串：current 只留当前那家；all 每家一段，用 · 隔开。 */
function webBadgeText(results, mode, currentProvider, sort, sessionId) {
  const display = buildDisplayList(results, readRegistryOverrides())
  let list
  if (mode === MODE_CURRENT) {
    const hit = display.all.find((m) => m.id === currentProvider)
    list = hit === undefined ? display.head.slice(0, 1) : [hit]
  } else {
    list = sort === SORT_ASC ? [...display.all].reverse() : display.all
  }
  if (list.length === 0) return '暂无用量'
  return list.map((m) => badgeSegmentOf(m, sessionId)).join(' · ')
}

/** 按「隐藏不可用」开关过滤可见结果；pinned 或有数据的供应商始终保留。 */
function visibleResultsFor(results, showUnavailable) {
  const list = Array.isArray(results) ? results : []
  if (showUnavailable === true) return list
  return list.filter((r) => r?.ok === true && Array.isArray(r.accounts) && r.accounts.length > 0)
}

/**
 * 每轮对话完成后的实时自动更新调度：
 *   1. 若本轮确实有模型/工具消耗（dirtySessions 命中，或当前会话有活跃 provider），
 *      立即做一次本地账本结算并推送界面；
 *   2. 防抖 1.5s 后强制刷新一次最新上游余额（给上游计费入账留 1.5 秒），刷新后再次结算并推送；
 *   3. 若当前是积分制供应商且 1.5s 时上游扣减尚未入账（creditDelta === 0），
 *      在 +5s 后补查一次（最多补 1 次），确保「上轮消耗」和余额准确同步。
 */
let serviceWarmTimer = undefined

function onTurnCompleted(ctx, sessionId, source = 'hook') {
  if (typeof sessionId !== 'string' || sessionId === '') return
  const dirty = dirtySessions.get(sessionId)
  // 若同一次回合同时收到 session/event 和 dshGo turn.completed，通过防抖定时器自动合并成 1 次刷新。
  const existing = turnRefreshTimers.get(sessionId)
  if (existing?.primary) clearTimeout(existing.primary)
  if (existing?.followup) clearTimeout(existing.followup)

  const currentProv = currentProviderOf(ctx, { sessionId })
    ?? dirty?.providerId
    ?? providerBySession.get(sessionId)
    ?? lastGoodProvider
  if (currentProv) {
    lastGoodProvider = currentProv
    providerBySession.set(sessionId, currentProv)
  }

  // 没发生任何模型/工具调用且本会话也查不到变化时，仅同步本地状态，不白打远程余额接口。
  const hasActivity = dirty !== undefined || currentProv !== undefined
  if (!hasActivity) return
  dirtySessions.delete(sessionId)

  const isCredit = currentProv ? CREDIT_UNIT_PROVIDERS.has(currentProv) : false
  const creditBefore = isCredit && currentProv ? (creditSpentToday(currentProv) ?? 0) : 0

  // 1) 立刻结算本地账本（金额制 / token 制 0ms 生效）
  try {
    const ids = [...new Set([currentProv, ...lastGoodResults.map((r) => r?.id)])].filter(Boolean)
    pollSettle(sessionId, ids)
    if (!isCredit) checkpoint(`turn:${source}`, { sessionId })
  } catch {}
  notifySubscribers()

  // 2) 1.5s 后强制拉一次上游真余额，捕获积分扣减与最新余额
  const entry = { primary: undefined, followup: undefined }
  entry.primary = setTimeout(async () => {
    entry.primary = undefined
    try {
      const results = await fetchAllForce()
      const ids = [...new Set([currentProv, ...results.map((r) => r?.id)])].filter(Boolean)
      pollSettle(sessionId, ids)
      checkpoint(`turnRefresh:${source}`, { sessionId })
      notifySubscribers()

      // 3) 积分制上游常有 3-6 秒异步扣费延迟：若首次尚未看到扣减，5 秒后再补查 1 次
      if (isCredit && currentProv) {
        const creditAfter = creditSpentToday(currentProv) ?? 0
        if (creditAfter <= creditBefore + 1e-9) {
          entry.followup = setTimeout(async () => {
            entry.followup = undefined
            try {
              const latest = await fetchAllForce()
              const ids2 = [...new Set([currentProv, ...latest.map((r) => r?.id)])].filter(Boolean)
              pollSettle(sessionId, ids2)
              checkpoint(`turnFollowup:${source}`, { sessionId })
              notifySubscribers()
            } catch {}
            if (!entry.primary && !entry.followup) turnRefreshTimers.delete(sessionId)
          }, 5_000)
          entry.followup.unref?.()
          return
        }
      }
    } catch {}
    if (!entry.primary && !entry.followup) turnRefreshTimers.delete(sessionId)
  }, 1_500)
  entry.primary.unref?.()
  turnRefreshTimers.set(sessionId, entry)
}

function webDeps(ctx) {
  return {
    cachedResults,
    visibleResultsFor,
    lastRefreshAt: () => lastRefreshAt,
    dataVersion: () => dataVersion,
    readMode, readSort, readShowUnavailable, readStripDetail, stripBudget,
    readRefreshIntervalMin, writeRefreshIntervalMin,
    writeMode, writeSort, writeShowUnavailable, writeStripDetail,
    currentProviderOf: (sessionId) => currentProviderOf(ctx, { sessionId }),
    badgeText, badgeTone,
    tokenStats, costStats, peakStatus, creditCycleUsed, recentTrends,
    chartData: (range, anchor) => chartData(range, anchor),
    dayDetail, money, sessionCostOf, sessionCreditsOf,
    buildDisplayList, readRegistryOverrides, formatValue, unitLabel, summarizeOthers,
    providerCells, accountCell, spendLineOf, modeNoteText,
    readCustomConfigRaw, normalizeCustomEntry, upsertCustomEntry, deleteCustomEntry,
    fetchAll: () => fetchAllForce(),
    webBadge: (results, mode, currentProvider, sort, sessionId) =>
      webBadgeText(results, mode, currentProvider, sort, sessionId),
    creditSpentTotal, providerCostTotal, providerCostToday, creditSpentToday, moneyTotals, usageTotals, lastTurnOf, unitOfProvider, fmtTok, providerTokensOf,
    debugTurn: (sid) => debugTurnOf(ctx, sid),
    pollSettle,
    settleMarks,
    webTurns,
    trackTurn: (sessionId) => webTurnTick(ctx, sessionId),
    lastTurnSpendOf: (sessionId, provider) => lastTurnSpendOf(sessionId, provider),
  }
}

export function apply(ctx) {
  settleCtx = ctx
  settleRefresh = () => fetchAllForce()
  installCollector(ctx)

  // 服务注入完成后防抖 800ms 预热一次完整查询，避免启动竞态丢掉 channel-pack / native 供应商。
  const scheduleServiceWarm = (delayMs = 800) => {
    if (serviceWarmTimer !== undefined) clearTimeout(serviceWarmTimer)
    serviceWarmTimer = setTimeout(() => {
      serviceWarmTimer = undefined
      void fetchAll({ force: false }).catch(() => {})
    }, delayMs)
    serviceWarmTimer.unref?.()
  }

  try {
    ctx.inject(['llm'], (llmCtx) => {
      llmRef = llmCtx.llm ?? null
      scheduleServiceWarm(800)
    })
  } catch { /* 没有 llm 服务时只用文件/专用读取器 */ }

  for (const service of ['accountPool', 'connection']) {
    try {
      ctx.inject([service], (svcCtx) => {
        hostCtxRef = { ...(hostCtxRef ?? {}), [service]: svcCtx[service] ?? svcCtx.get?.(service) }
        scheduleServiceWarm(800)
      })
    } catch { /* 该服务不存在：读取器退回文件兜底 */ }
  }

  // 启动即读磁盘缓存：面板/胶囊立刻有完整数据，不丢频道供应商。
  const cached = readBalanceCache()
  if (cached !== null) lastGoodResults = cached

  // 延迟 1.8s 兜底预热（若上面服务均不存在也会照常查一次）+ 启动单一后台定时刷新（默认 3 分钟）。
  scheduleServiceWarm(1_800)
  rescheduleAutoRefresh()

  // Web GUI：把同一份数据挂成 HTTP 路由供浏览器半身画；与 dsh-go 原生半身互不干扰。
  mountWebApi(ctx, webDeps(ctx), ctx.logger)

  ctx.inject(['dshGo'], (ctx) => {
    // NA v1.5 生命周期钩子：
    //   1) turn.completed：任何对话回合完成时立刻触发实时余额/消耗更新（含外部 Agent 后端）；
    //   2) app.foreground：手机 App 切回前台且距上次刷新超过 60 秒时自动静默刷新一次。
    try {
      ctx.dshGo.onEvent?.('turn.completed', (payload) => {
        const sid = payload?.scope?.sessionId
        if (typeof sid === 'string' && sid !== '') onTurnCompleted(ctx, sid, 'dshGo.turnCompleted')
      })
      ctx.dshGo.onEvent?.('app.foreground', () => {
        if (Date.now() - lastRefreshAt > 60_000) {
          void fetchAllShared().catch(() => {})
        }
      })
    } catch { /* 旧版 bridge 无 onEvent 时静默跳过，session/event 与 turnNote 仍会兜底 */ }

    // 输入框上方那一行：订阅全局推送总线（每轮结束与后台定时刷新即时重绘），外加 3 秒轻量本地投影同步。
    ctx.dshGo.strip('meter', (scope, emit, caps) => {
      let stopped = false
      let lastSent = { text: undefined, tone: undefined }
      const push = (results, mode, currentProvider) => {
        if (stopped || spend.busy) return
        const text = badgeText(results, mode, currentProvider, stripBudget(), readSort(), scope?.sessionId)
        const tone = badgeTone(results, mode, currentProvider) ?? 'muted'
        if (text === lastSent.text && tone === lastSent.tone) return
        lastSent = { text, tone }
        emit({ text, icon: 'chart', tone })
      }
      const sync = () => {
        if (stopped) return
        trackTurnCost(ctx, scope)
        const mode = readMode()
        const currentProvider = currentProviderOf(ctx, scope)
        const changed = mode !== lastGoodMode || currentProvider !== lastGoodProvider
        lastGoodMode = mode
        if (currentProvider !== void 0) {
          lastGoodProvider = currentProvider
          providerBySession.set(scope?.sessionId ?? '', currentProvider)
        }
        if (changed) {
          push(lastGoodResults, mode, currentProvider)
          if (currentProvider !== undefined && !lastGoodResults.some((r) => r.id === currentProvider)) {
            void fetchAllShared().catch(() => {})
          }
        }
      }
      const onBroadcast = () => {
        if (stopped) return
        const mode = readMode()
        const currentProvider = currentProviderOf(ctx, scope)
        lastGoodMode = mode
        if (currentProvider !== void 0) {
          lastGoodProvider = currentProvider
          providerBySession.set(scope?.sessionId ?? '', currentProvider)
        }
        liveStrip.cached = lastGoodResults
        push(lastGoodResults, mode, currentProvider)
      }
      const mode0 = readMode()
      const current0 = currentProviderOf(ctx, scope)
      lastGoodMode = mode0
      if (current0 !== void 0) {
        lastGoodProvider = current0
        providerBySession.set(scope?.sessionId ?? '', current0)
      }
      liveStrip.emit = emit
      liveStrip.cached = lastGoodResults
      liveStrip.refresh = () => void fetchAllForce().catch(() => {})
      {
        const sid0 = scope?.sessionId ?? ''
        if (baselineBySession.get(sid0) === undefined) {
          const base = todayCostOf()
          baselineBySession.set(sid0, base)
          spendLog('baseline', { sid: sid0, value: base })
        }
      }
      trackTurnCost(ctx, scope)
      lastSent = {
        text: badgeText(lastGoodResults, mode0, current0, stripBudget(), readSort(), scope?.sessionId),
        tone: badgeTone(lastGoodResults, mode0, current0) ?? 'muted',
      }
      emit({ text: lastSent.text, icon: 'chart', tone: lastSent.tone })
      liveSubscribers.add(onBroadcast)
      if (lastGoodResults.length === 0) void fetchAllShared().catch(() => {})
      const syncTimer = setInterval(sync, 3_000)
      return () => {
        stopped = true
        liveSubscribers.delete(onBroadcast)
        clearInterval(syncTimer)
      }
    })

    // 第二通道 micro：订阅同一推送总线，零冗余定时器。
    try {
      ctx.dshGo.micro('meterLive', {
        data: (scope, emit) => {
          let stopped = false
          const push = () => {
            if (stopped) return
            const mode = readMode()
            const current = currentProviderOf(ctx, scope)
            const text = badgeText(lastGoodResults, mode, current, stripBudget(), readSort(), scope?.sessionId)
            emit({ text })
          }
          push()
          liveSubscribers.add(push)
          return () => {
            stopped = true
            liveSubscribers.delete(push)
          }
        },
      })
    } catch (error) {
      try { ctx.logger?.warn?.(`micro 通道不可用：${String(error?.message ?? error)}`) } catch {}
    }

    /** 构造面板全量绑定数据（供 data() 首次/实时推送与刷新 pending 动作共用）。 */
    const buildPanelPatch = (scope, results = lastGoodResults) => {
      const mode = readMode()
      const sort = readSort()
      const showUnavailable = readShowUnavailable()
      const currentProvider = currentProviderOf(ctx, scope)
      const visible = visibleResultsFor(results, showUnavailable)
      const patch = {
        mode,
        modeNote: modeNoteText(mode, currentProvider, results),
        sort,
        density: showUnavailable ? 'all' : 'compact',
        segRefresh: String(readRefreshIntervalMin()),
        refreshStatus: lastRefreshAt > 0
          ? `上次刷新 ${formatRefreshClock(lastRefreshAt)} · 每 ${readRefreshIntervalMin()} 分钟自动同步`
          : `每 ${readRefreshIntervalMin()} 分钟自动同步`,
        activeProviderLabel: currentProvider
          ? `当前：${displayNameOf(currentProvider, results.find((r) => r.id === currentProvider))}`
          : '全部供应商',
        activeProviderTone: badgeTone(results, MODE_CURRENT, currentProvider) ?? 'info',
      }
      // 顶部三格（含最近 7 天迷你趋势线 trend，供 v2 metric 原生折线渲染）。
      {
        const ut = usageTotals()
        const tr = recentTrends(7)
        const sym = process?.env?.DSH_CURRENCY_SYMBOL ?? '¥'
        patch.heroMoneyLabel = '今日金额'
        patch.heroMoneyValue = money(ut.money?.today ?? 0, sym)
        patch.heroMoneyCaption = `近7日走势 · 累 ${money(ut.money?.total ?? 0, sym)}`
        patch.heroMoneyTrend = tr.money.length >= 2 ? tr.money : [0, 0]
        patch.heroCreditLabel = '今日积分'
        patch.heroCreditValue = String(ut.credits?.today ?? 0)
        patch.heroCreditCaption = `近7日走势 · 累 ${ut.credits?.total ?? 0}`
        patch.heroCreditTrend = tr.credits.length >= 2 ? tr.credits : [0, 0]
        patch.heroTokenLabel = '今日 token'
        patch.heroTokenValue = fmtTok(ut.tokens?.today ?? 0)
        patch.heroTokenCaption = `近7日走势 · 本月 ${fmtTok(ut.tokens?.month ?? 0)} · 累计 ${fmtTok(ut.tokens?.total ?? 0)}`
        patch.heroTokenTrend = tr.tokens.length >= 2 ? tr.tokens : [0, 0]
      }

      const byId = (id) => results.find((r) => r.id === id)
      const usable = (r) => r !== void 0 && r.ok === true && Array.isArray(r.accounts) && r.accounts.length > 0
      const customIds = results.filter((r) => String(r.id).startsWith('custom:')).map((r) => r.id)

      // 先聚合各供应商 token，再建 family 索引（修复旧版先遍历空对象导致 family 恒空的 Bug）。
      const tokenByProvider = {}
      const tokenInfoByProvider = {}
      const providerFamily = (id) => {
        const k = String(id).replace(/^(llm:|custom:)/u, '').replace(/#\d+$/u, '').toLowerCase()
        if (k.includes('tokenhub') || k.includes('token-hub')) return 'tokenhub'
        if (k.includes('agnes')) return 'agnes'
        if (k.includes('zcode') || k.includes('bigmodel')) return 'zcode'
        if (k.includes('qianwen') || k.includes('maas')) return 'qianwen'
        if (k.includes('ark') || k.includes('volces')) return 'ark'
        return k
      }
      const tkStats = tokenStats()
      for (const p of tkStats.byProvider ?? []) {
        const raw = String(p.id)
        const key = raw.replace(/^(llm:|custom:)/u, '')
        tokenByProvider[key] = (tokenByProvider[key] ?? 0) + (p.total ?? 0)
        if (key !== raw && tokenByProvider[raw] === undefined) tokenByProvider[raw] = tokenByProvider[key]
        const info = tokenInfoByProvider[key] ?? { total: 0, unit: p.unit, creditToday: 0, creditTotal: p.creditTotal }
        info.total = (info.total ?? 0) + (p.total ?? 0)
        if (p.unit === 'credit') info.unit = 'credit'
        if (typeof p.creditToday === 'number') info.creditToday = (info.creditToday ?? 0) + p.creditToday
        if (typeof p.creditTotal === 'number') info.creditTotal = p.creditTotal
        tokenInfoByProvider[key] = info
        if (key !== raw && tokenInfoByProvider[raw] === undefined) tokenInfoByProvider[raw] = info
      }
      const tokenByFamily = {}
      for (const [k, v] of Object.entries(tokenByProvider)) {
        const f = providerFamily(k)
        tokenByFamily[f] = (tokenByFamily[f] ?? 0) + v
      }
      const tokenFor = (id) => {
        const raw = String(id)
        const key = raw.replace(/^(llm:|custom:)/u, '').replace(/#\d+$/u, '')
        if (tokenByProvider[key] !== undefined) return tokenByProvider[key]
        if (tokenByProvider[raw] !== undefined) return tokenByProvider[raw]
        const f = providerFamily(raw)
        if (tokenByFamily[f] !== undefined && tokenByFamily[f] > 0) return tokenByFamily[f]
        return 0
      }

      const summary = {}
      patch.accounts = {}
      for (const r of results) {
        const id = String(r?.id ?? '')
        if (id === '') continue
        patch.accounts[id] = accountsOf(id, r)
        Object.assign(summary, summaryOf(id, r))
      }

      const dyn = buildDisplayList(visible, readRegistryOverrides())
      if (sort === SORT_ASC && dyn.head.length > 1) {
        const [first, ...restHead] = dyn.head
        if (first?.pinned) dyn.head = [first, ...restHead.reverse()]
        else dyn.head = [...dyn.head].reverse()
      }

      patch.headCount = dyn.head.length
      patch.othersCount = dyn.others.length

      const fmtCreditSmall = (v) => (v < 0.1 ? '<0.1' : v < 1 ? Number(v).toFixed(1) : String(Math.round(v)))
      for (let i = 0; i < 4; i++) {
        const m = dyn.head[i]
        if (!m) {
          patch[`v${i}Name`] = ''
          patch[`v${i}Value`] = ''
          patch[`v${i}Unit`] = ''
          patch[`v${i}Tone`] = 'muted'
          patch[`v${i}Action`] = ''
          patch[`v${i}Label`] = ''
          patch[`v${i}Sub`] = ''
          patch[`v${i}Spend`] = ''
          patch[`v${i}UnitLines`] = 1
          patch[`v${i}AccCols`] = ['账号', '余额']
          patch[`v${i}AccRows`] = []
          continue
        }
        const f = formatValue(m, m.result)
        const spend = spendLineOf(m.id, m.unit)
        const accs = Array.isArray(m?.result?.accounts) ? m.result.accounts : []
        const unitOfM = m?.unit ?? ''
        const moneySymbol = accs[0]?.currency === 'USD' ? '$'
          : accs[0]?.currency === 'CNY' || accs[0]?.currency === '¥' ? '¥' : accs[0]?.currency ? String(accs[0].currency) : ''
        const accCol = unitOfM === 'credit' ? '积分'
          : unitOfM === 'money' ? '金额'
            : unitOfM === 'quota' ? '额度' : '模型'

        const lastEntry = lastTurnOf(scope?.sessionId, m.id)
        const lastStr = lastEntry === undefined
          ? ''
          : lastEntry.unit === 'token'
            ? `上轮 ${fmtTok(lastEntry.tokens ?? 0)} tk`
            : lastEntry.unit === 'credit'
              ? `上轮 ${fmtCreditSmall(Number(lastEntry.cost) || 0)}`
              : `上轮 ${money(Number(lastEntry.cost) || 0, moneySymbol || '¥')}`

        const unitParts = [
          `${unitLabel(unitOfM, m.result)} · ${f.text}`,
          lastStr,
          spend,
          m.usable ? '' : '不可用',
        ].filter(Boolean)
        const unitText = unitParts.join(' · ')

        patch[`v${i}Name`] = m.label
        patch[`v${i}Value`] = f.text
        patch[`v${i}Unit`] = unitText
        patch[`v${i}UnitLines`] = Math.min(8, Math.max(1, Math.ceil(unitText.length / 22) + 1))
        patch[`v${i}Tone`] = f.tone
        patch[`v${i}Action`] = `dyn:${m.id}`
        patch[`v${i}Spend`] = spend
        // 折叠头简洁清晰：「WorkBuddy · 612.4 积分」（有上轮则轻附）
        const headSuffix = unitOfM === 'credit' && !f.text.includes('模型') && !f.text.includes('已连接') ? `${f.text} 积分` : f.text
        patch[`v${i}Label`] = `${m.label}  ${headSuffix}${lastStr ? ` · ${lastStr}` : ''}`
        patch[`v${i}AccCols`] = ['账号', accCol]
        patch[`v${i}AccRows`] = accs
          .filter((a) => !a.unlimited || accs.length === 1)
          .map((a) => [a.name || '账号', accountCell(a, unitOfM, moneySymbol || '¥')])
      }

      // 「其他 N 家」汇总统计（与 Web 端共用同一 summarizeOthers）：
      // 折叠标题直接显示「其他 N 家 · ¥xx · xx 积分」，展开表格显示每家各自余量与消耗。
      const othersSummary = summarizeOthers(dyn.others, tokenFor)
      const otherRowsData = dyn.others.map((m) => {
        const okey = String(m.id).replace(/^(llm:|custom:)/u, '').replace(/#\d+$/u, '')
        const oInfo = tokenInfoByProvider[okey] ?? tokenInfoByProvider[m.id]
        return providerCells(m, oInfo)
      })
      const colDefs = [
        ['金额', (r) => r.money],
        ['积分', (r) => r.credit],
        ['额度', (r) => r.quota],
        ['token', (r) => r.token],
        ['模型', (r) => r.models],
      ].filter(([, get]) => otherRowsData.some((r) => get(r) !== undefined))
      patch.othersCols = ['供应商', '类型', ...colDefs.map(([name]) => name)]
      patch.othersRows = otherRowsData.map((r) => {
        const row = [r.label, r.type]
        for (const [, get] of colDefs) {
          const v = get(r)
          row.push(v === undefined ? '—' : String(v))
        }
        return row
      })
      patch.vendorsOthersLabel = othersSummary.label
      patch.othersSummary = othersSummary.summaryText
      const hiddenCount = Math.max(0, results.length - visible.length)
      patch.vendorCount = `${dyn.all.length} 家供应商${hiddenCount > 0 ? `（已隐藏 ${hiddenCount} 个不可用）` : ''}`

      const customVisible = customIds.filter((id) => showUnavailable || usable(byId(id)))
      const rows = []
      for (const id of customVisible) rows.push(...rowsForProvider(id, byId(id)))
      patch.rows = rows

      const okCount = results.filter((r) => usable(r)).length
      patch.footer = `${okCount} / ${results.length} 家正常`
        + (customIds.length > 0 ? ` · 自定义 ${customVisible.length} 个` : '')
        + (hiddenCount > 0 ? ` · ${hiddenCount} 个已隐藏` : '')
      Object.assign(patch, summary)
      return patch
    }

    const legacyPanel = {
      view: () => ({ type: 'stack', title: '模型用量', children: [] }),
      buildPatch: buildPanelPatch,
      getDisplayCounts: () => {
        const visible = visibleResultsFor(lastGoodResults, readShowUnavailable())
        const dyn = buildDisplayList(visible, readRegistryOverrides())
        return { headCount: dyn.head.length, othersCount: dyn.others.length }
      },
      data: (scope, emit) => {
        let stopped = false
        const emitNow = (results = lastGoodResults) => {
          if (stopped) return
          emit(buildPanelPatch(scope, results))
        }
        // 首次打开面板务必同步推送一次初始数据（即使 lastGoodResults 暂时为空），
        // 确保所有 v2 绑定字段（badge/metric/caption）都有合法字符串，避免首帧出现未绑定占位。
        emitNow(lastGoodResults)
        const onBroadcast = () => emitNow(lastGoodResults)
        liveSubscribers.add(onBroadcast)
        // 打开面板若距上次刷新已超过半个周期（或尚无缓存），静默补拉一次；否则直接使用实时数据。
        const stale = lastGoodResults.length === 0 || Date.now() - lastRefreshAt > Math.max(30_000, readRefreshIntervalMs() / 2)
        if (stale) {
          void fetchAllShared().then((results) => emitNow(results)).catch(() => {})
        }
        return () => {
          stopped = true
          liveSubscribers.delete(onBroadcast)
        }
      },
      actions: {
        refresh: (scope) => ({
          pending: { label: '正在刷新余额…', timeoutMs: 25_000 },
          result: async () => {
            const results = await fetchAllForce()
            const okCount = results.filter((r) => r?.ok === true && Array.isArray(r.accounts) && r.accounts.length > 0).length
            return {
              toast: `已刷新 · ${okCount}/${results.length} 家正常`,
              patch: buildPanelPatch(scope, results),
            }
          },
        }),
        mode: (scope, event) => {
          logPanelAction('mode', event)
          const next = pickOption(event, {
            [MODE_ALL]: ['全部', 'all', '显示全部'],
            [MODE_CURRENT]: ['仅当前', '当前', 'current', '只显示当前'],
          })
          if (next === void 0) return { toast: '未知的显示模式' }
          if (writeMode(next) === false) return { toast: '设置保存失败' }
          notifySubscribers()
          return { toast: next === MODE_CURRENT ? '只显示当前模型' : '显示全部模型', refresh: true }
        },
        sort: (scope, event) => {
          logPanelAction('sort', event)
          const next = pickOption(event, {
            [SORT_DESC]: ['多→少', '多到少', 'desc'],
            [SORT_ASC]: ['少→多', '少到多', 'asc'],
          })
          if (next === void 0) return { toast: '未知的排序' }
          if (writeSort(next) === false) return { toast: '设置保存失败' }
          notifySubscribers()
          return { toast: next === SORT_ASC ? '剩余量从少到多' : '剩余量从多到少', refresh: true }
        },
        density: (scope, event) => {
          logPanelAction('density', event)
          const next = pickOption(event, {
            hide: ['隐藏', 'compact'],
            all: ['显示', 'show'],
          })
          const on = next === 'all'
          if (writeShowUnavailable(on) === false) return { toast: '设置保存失败' }
          notifySubscribers()
          return { toast: on ? '显示不可用供应商' : '已隐藏不可用供应商', refresh: true }
        },
        stripDetail: (scope, event) => {
          logPanelAction('stripDetail', event)
          const next = pickOption(event, {
            [STRIP_COMPACT]: ['精简'],
            [STRIP_NORMAL]: ['适中'],
            [STRIP_FULL]: ['全部', 'full'],
          })
          if (next === void 0 || !Object.hasOwn(STRIP_BUDGET, next)) return { toast: '未知的胶囊档位' }
          if (writeStripDetail(next) === false) return { toast: '设置保存失败' }
          repaintStrip(ctx, scope)
          notifySubscribers()
          const label = next === STRIP_COMPACT ? '精简' : next === STRIP_FULL ? '全部' : '适中'
          return { toast: `胶囊显示：${label}`, refresh: true }
        },
        refreshInterval: (scope, event) => {
          logPanelAction('refreshInterval', event)
          const next = pickOption(event, {
            '1': ['1分', '1 分钟', '1分钟'],
            '3': ['3分', '3 分钟', '3分钟'],
            '5': ['5分', '5 分钟', '5分钟'],
            '10': ['10分', '10 分钟', '10分钟'],
          })
          if (next === void 0) return { toast: '未知的刷新间隔' }
          if (writeRefreshIntervalMin(Number(next)) === false) return { toast: '设置保存失败' }
          notifySubscribers()
          return { toast: `自动刷新：每 ${next} 分钟`, patch: buildPanelPatch(scope, lastGoodResults) }
        },
        toggleDensity: () => {
          const on = !readShowUnavailable()
          if (writeShowUnavailable(on) === false) return { toast: '设置保存失败' }
          notifySubscribers()
          return { toast: on ? '显示不可用供应商' : '已隐藏不可用供应商', refresh: true }
        },
      },
    }

    const panelKit = createPanel(ctx, legacyPanel, {
      readMode, readSort, readShowUnavailable, readStripDetail, readRefreshIntervalMin,
    })
    ctx.dshGo.panel('usage', panelKit)

    // 回合脚注（备用通道）：订阅全局推送总线，同时在首次建立时触发回合结束刷新。
    ctx.dshGo.turnNote('meterNote', (scope, emit) => {
      let stopped = false
      const push = () => {
        if (stopped) return
        const mode = readMode()
        const current = currentProviderOf(ctx, scope)
        const text = badgeText(lastGoodResults, mode, current, 16, readSort(), scope?.sessionId)
        const turn = typeof scope?.turnId === 'string' ? scope.turnId : '0'
        emit({ [turn]: { text, tone: badgeTone(lastGoodResults, mode, current) ?? 'muted' } })
      }
      if (typeof scope?.sessionId === 'string' && scope.sessionId !== '') {
        onTurnCompleted(ctx, scope.sessionId, 'turnNote')
      } else {
        checkpoint('turnNote', scope)
      }
      push()
      liveSubscribers.add(push)
      return () => {
        stopped = true
        liveSubscribers.delete(push)
      }
    })
  })
}
