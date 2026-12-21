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
import { pickOption } from './shared.js'
import { accountUsage, noteStreamUsage, backfillAccountCosts, flush as flushLedger, fixLegacyMoneyMixup, importFromLegacy, migrateLoopbackProviders, prune as pruneLedger, readOwnLedger, repairLedgerTotals, repriceLedger } from './collector.js'
import { CREDIT_UNIT_PROVIDERS, isCreditUnit, addSessionCost, addSessionCredit, sessionCreditsOf, costStats, chartData, dayDetail, peakStatus, seedCreditBaseline, tokenStats, creditCycleUsed, creditSpentToday, creditSpentTotal, lastSpendProviderOf, lastTurnSpendOf, lastTurnOf, recordTurnTokens, providerTokensOf, money, moneyTotals, usageTotals, providerCostToday, providerCostTotal, recordBalanceSnapshot, recordTurnSpend, sessionCostOf } from './cost.js'
import { BUILTIN, buildDisplayList, formatValue, hostUnits, unitLabel, unitOf, unlimitedOf, REGISTRY_OVERRIDE_FILE } from './registry.js'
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

/** 大数字压成 1.2M / 34K。 */
function fmtTok(n) {
  const v = typeof n === 'number' && Number.isFinite(n) ? n : 0
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(1)}M`
  if (v >= 1_000) return `${Math.round(v / 1_000)}K`
  return String(Math.round(v))
}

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
async function fetchQoderUsageSafe() {
  try {
    const mod = await import('./qoder.js')
    return await mod.fetchQoderUsage()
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
      return t.calls > 0 ? `今日¥${Number(t.cost).toFixed(2)}` : ''
    }
    if (unit === 'credit') {
      const c = creditSpentToday(id)
      // 消耗取正数；写成「今日-417积分」会被读成余额变负。
      return typeof c === 'number' && c > 0 ? `今日 ${Math.round(c)} 积分` : ''
    }
    // quota / token：今日按 provider 汇总的 token（输入+输出+缓存）；
    // 统一走 providerTokensOf，避免与 web.js 两套算法不一致。
    const { today } = providerTokensOf(id)
    if (!(today > 0)) return ''
    return `今日${fmtTok(today)} tk`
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
  const fallback = { mode: MODE_CURRENT, sort: SORT_DESC, showUnavailable: false, strip: STRIP_FULL }
  try {
    const parsed = JSON.parse(readFileSync(settingsPath(), 'utf8'))
    return {
      mode: parsed?.mode === MODE_ALL ? MODE_ALL : MODE_CURRENT,
      sort: parsed?.sort === SORT_ASC ? SORT_ASC : SORT_DESC,
      showUnavailable: parsed?.showUnavailable === true,
      strip: Object.hasOwn(STRIP_BUDGET, parsed?.strip) ? parsed.strip : STRIP_FULL,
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
function stripBudget() { return STRIP_BUDGET[readStripDetail()] ?? BADGE_BUDGET_CHARS }
function writeMode(mode) { return writeSettings({ mode }) }
function writeSort(sort) { return writeSettings({ sort }) }
function writeShowUnavailable(v) { return writeSettings({ showUnavailable: v }) }
function writeStripDetail(v) { return writeSettings({ strip: v }) }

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
    const key = `${sessionId} ${id}`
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
 * 把 provider id 归一成面板 id：先剥壳（@scope/、dsh-connect-、dsh- 前缀）再比对。
 * 候选集 = 内建 + registry 美化表 + 宿主配置（含 creditMultiplier 推断）的并集，
 * 上游新增自动识别；全对不上返回 undefined（模式退回「显示全部」）。
 */
function normalizeProviderId(providerId) {
  if (typeof providerId !== 'string' || providerId === '') return void 0
  const stripped = providerId
    .toLowerCase()
    .replace(/^@[^/]+\//u, '')
    .replace(/^dsh-connect-/u, '')
    .replace(/^dsh-/u, '')
  for (const id of knownProviderIds()) {
    if (stripped === id || stripped.includes(id)) return id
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
  doubao: '豆包', workbuddy: 'WB', deepseek: 'DS',
  'deepseek-account': 'DS', agnes: 'Agnes', tokenhub: 'Hub', zcode: 'ZCode',
  qoder: 'Qd', minimax: 'MM', codearts: 'CA',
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
    if (Date.now() - (Number(j.at) || 0) > BALANCE_CACHE_TTL_MS) return null
    return j.results
  } catch { return null }
}

function writeBalanceCache(results) {
  try {
    const p = BALANCE_CACHE_FILE()
    mkdirSync(dirname(p), { recursive: true })
    writeFileSync(p, JSON.stringify({ at: Date.now(), results }))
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

/** 所有 provider 一起查，各自独立失败。 */
async function fetchAll() {
  // 豆包可选：真装了 dsh-connect-doubao 才查。探 doubaoInstalled 而非「能否 import」
  // （后者永远成功，会让没装的豆包永久挂一行「不可用」）。
  const withDoubao = (await doubaoInstalled()) ? [DOUBAO_PROVIDER, ...PROVIDERS] : PROVIDERS
  const all = [...withDoubao, WORKBUDDY_PROVIDER, TRAE_PROVIDER, QODER_PROVIDER]
  // llm 池只查一次：原生枚举要的「已知 id」从同一份结果里取。
  // 旧实现给原生枚举又单独调了一遍 fetchLlmProvidersUsage，整池网络请求翻倍。
  const llmPromise = fetchLlmProvidersUsage().catch(() => [])
  const [settled, custom, llm, native, channel, codearts] = await Promise.all([
    Promise.allSettled(all.map((p) => p.run())),
    // 自定义 provider 整组失败也不拖垮内置。
    fetchCustomUsage().catch(() => []),
    // 自动发现 cordis.patch.yml 里配的 llm providers（TokenHub / zcode 等）。
    llmPromise,
    // 原生选择器同源枚举：宿主 + 桥接插件注册的 provider；传入已读 id，自动跳过重复网关。
    (async () => {
      const known = (await llmPromise).map((r) => r.id)
      return fetchNativeProvidersUsage(llmRef, known).catch(() => [])
    })(),
    // 频道账号（Channel Pack）：MiniMax/ZCode 经频道包登录，原生枚举只有模型数，积分走私有账单接口；
    // 只读 $DSH_HOME/channel-pack/state.json + .credentials.yaml。
    fetchChannelPackUsageSafe(),
    // CodeArts：账号在 $DSH_HOME/.codearts-accounts.json，由 dsh-codearts 持有；积分接口需 AK/SK 签名（只读 GET）。
    fetchCodeArtsUsageSafe(),
  ])
  const results = all.map((provider, index) => {
    const outcome = settled[index]
    if (outcome.status === 'rejected') {
      const message =
        outcome.reason instanceof Error ? outcome.reason.message : String(outcome.reason)
      return { id: provider.id, label: provider.label, ok: false, reason: message.slice(0, 60) }
    }
    // 展开时先放 id/label：fetch*Usage 只返回 {ok, accounts}，无 id 会得到 "undefined\0账号名" 错键。
    return { ...outcome.value, id: provider.id, label: provider.label }
  })
  results.push(...custom)
  results.push(...llm)
  results.push(...native)
  // 频道账号放最后：dedupe 按信息量挑。
  // 真积分(4)覆盖原生只有模型数(3)那条，同一家不会两行。
  results.push(...Object.values(channel))
  results.push(...Object.values(codearts))
  // 把「没登录 / 没装」的结果整条丢掉，不留「不可用」噪音行。
  // 判据是失败原因本身（不存在类才丢），不是 id 白名单。
  // 「装了但超时/报错」要留着，那是真故障。
  results.splice(0, results.length, ...results.filter((r) => !isAbsentResult(r)))
  // 按网关去重：同一 host / 同一别名只留一条（有余额的优先）。
  const merged = dedupeResults(results)
  results.length = 0
  results.push(...merged)
  // 每次查到余额记一笔快照。
  // 积分制消耗靠「两次余额相减」算，账本没有积分数据源。
  recordSnapshots(results)
  // 只缓存「至少一家拿到数据」的结果；全失败快照不复用。
  if (results.some((r) => r.ok === true)) {
    lastGoodResults = results
    writeBalanceCache(results)
  }
  return results
}

/**
 * 定时器共用的采集入口：单飞 + 45 秒 TTL 缓存。
 * strip / 面板 / 回合尾注各有一个 60 秒定时器，旧实现各自直调 fetchAll，
 * 一轮采集被放大约 3 倍。三个定时器改走这里后，同一分钟内最多真正查一次；
 * 需要强制新鲜的路径（回合结算 settleRefresh、Web 手动刷新）仍直调 fetchAll。
 */
let fetchAllInFlight = null
let fetchAllCached = null // { at, results }
async function fetchAllShared() {
  if (fetchAllCached !== null && Date.now() - fetchAllCached.at < 45_000) return fetchAllCached.results
  if (fetchAllInFlight !== null) return fetchAllInFlight
  fetchAllInFlight = (async () => {
    try {
      const results = await fetchAll()
      fetchAllCached = { at: Date.now(), results }
      return results
    } finally {
      fetchAllInFlight = null
    }
  })()
  return fetchAllInFlight
}

/**
 * 把本轮余额记进状态文件，供积分消耗计算用。
 *
 * ⚠ 键的设计最容易出错，务必遵守：
 *   1. 永远用 `provider\0账号稳定id` 分键，不留裸 provider 键
 *      （旧实现按账号数切键，号数在 1/2 间跳动会双记，实测累计成 2.11 倍）；
 *   2. 账号 id 用 accountId / uid（昵称可改，不能当键）；3. total 变（买包/过期）只重置基线。
 */
function recordSnapshots(results) {
  for (const result of results) {
    if (result?.ok !== true || !Array.isArray(result.accounts) || result.accounts.length === 0) continue
    // 结果对象不一定带 id（fetch* 只返回 {ok, accounts}），缺失用下标兜底，否则键变成 "undefined\0账号名"。
    const providerId = typeof result.id === 'string' && result.id !== ''
      ? result.id
      : `idx${results.indexOf(result)}`
    for (const account of result.accounts) {
      const remain = typeof account?.remain === 'number' ? account.remain : 0
      const total = typeof account?.total === 'number' ? account.total : undefined
      // remain <= 0 也要记：否则余额归零那次消耗会漏；差值计算会把基线推到 0。
      const accountId = account?.id ?? account?.accountId ?? account?.userId ?? account?.name ?? 'account'
      const key = `${providerId}\u0000${accountId}`
      recordBalanceSnapshot(key, remain, new Date(), total)
    }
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
    // 胶囊余额已由「短名+数值」显示，这里只挂 今日 / 总。
    const today = creditSpentToday(provider)
    if (typeof today === 'number' && today > 0) parts.push(`今日${Math.round(today)}`)
    const total = creditSpentTotal(provider)
    if (total > 0) parts.push(`总${Math.round(total)}`)
  } else if (isMoneyProvider(provider)) {
    const today = providerCostToday(provider)
    const symbol = process?.env?.DSH_CURRENCY_SYMBOL ?? '¥'
    if (today.calls > 0) parts.push(`今日${money(today.cost, symbol).replace(symbol, '')}`)
    // 金额制也补「总」：每家给全 余额/上轮/今日/总 四个数（用户要求）。
    const total = providerCostTotal(provider)
    if (total > 0) parts.push(`总${total.toFixed(2)}`)
  } else {
    // 既没钱也没积分：念 token，单位随量级走（1234→1.2K，1.5e7→15.2M）。
    const t = providerTokensOf(provider)
    if (t.today > 0) parts.push(`今日${fmtTok(t.today)}tk`)
    if (t.total > 0) parts.push(`总${fmtTok(t.total)}tk`)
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
  doubao: '豆包', trae: 'Trae', workbuddy: 'WorkBuddy', deepseek: 'DeepSeek',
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
        // usage 块是同一调用的累计快照、可能出现多块：聚合到流结束取最后一块
        // （语义见 collector.noteStreamUsage）。旧实现只记第一块，后续生成全部漏计。
        let streamUsage
        for await (const chunk of source) {
          streamUsage = noteStreamUsage(streamUsage, chunk)
          yield chunk
        }
        if (streamUsage !== undefined) {
          accountUsage(streamUsage, model, sessionId, startedAtMs, provider)
        }
      })()
    }, { global: true })
    // 工具调用采集：生图/视频不走 llm/stream，只有 tool/result；无 token 但调用次数真实，记一笔 calls。
    ctx.on('tool/result', (event) => {
      try {
        const name = String(event?.message?.name ?? event?.name ?? '')
        if (!name) return
        // 只关心会产生外部消耗的工具（生图/视频/搜索这类）。
        const isCostly = /generate_image|generate_video|workbuddy_draw|imagegen|draw_image|draw_video|web_search|x_search/i.test(name)
        if (!isCostly) return
        const provider = toolProviderOf(name)
        const model = name.replace(/^(generate|workbuddy)_/u, '') || name
        // token 全 0：这类工具按次计费，用量就是次数。
        accountUsage({ inputTokens: 0, outputTokens: 0 }, model, event?.message?.sessionId, Date.now(), provider)
      } catch {}
    }, { global: true })
    ctx.effect?.(() => () => {
      // 卸载时把没写盘的账本落盘。
      flushLedger()
    }, 'dsh-go-usage-meter: flush ledger')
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
    seg.push(`总${Math.round(total)}`)
  } else if (unit === 'money') {
    const today = providerCostToday(m.id)
    seg.push(`今日${Number(today.cost ?? 0).toFixed(2)}`)
    seg.push(`总${providerCostTotal(m.id).toFixed(2)}`)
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

function webDeps(ctx) {
  return {
    cachedResults,
    readMode, readSort, readShowUnavailable, readStripDetail, stripBudget,
    writeMode, writeSort, writeShowUnavailable, writeStripDetail,
    currentProviderOf: (sessionId) => currentProviderOf(ctx, { sessionId }),
    badgeText, badgeTone,
    tokenStats, costStats, peakStatus, creditCycleUsed,
    chartData: (range, anchor) => chartData(range, anchor),
    dayDetail, money, sessionCostOf, sessionCreditsOf,
    buildDisplayList, readRegistryOverrides, formatValue, unitLabel,
    providerCells, accountCell, spendLineOf, modeNoteText,
    readCustomConfigRaw, normalizeCustomEntry, upsertCustomEntry, deleteCustomEntry,
    fetchAll,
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
  settleRefresh = () => fetchAll()
  settleCtx = ctx
  installCollector(ctx)

  // 存 ctx.llm 引用：fetchAll 用它枚举「宿主 + 桥接插件」注册的全部 provider，新装插件自动出现。
  try {
    ctx.inject(['llm'], (llmCtx) => {
      llmRef = llmCtx.llm ?? null
    })
  } catch { /* 没有 llm 服务时只用文件/专用读取器 */ }

  /**
   * 拿宿主账号池 + 连接服务（动态来源）。accountPool 由 our-free-model provide，
   * 知道所有登录过的频道账号，故供应商清单不必写死；不存在时不注入、读取器退回读本地账号文件。
   * 用可选注入（包 try、不写进 inject 数组）而非硬依赖，避免加载顺序绑死。
   */
  for (const service of ['accountPool', 'connection']) {
    try {
      ctx.inject([service], (svcCtx) => {
        hostCtxRef = { ...(hostCtxRef ?? {}), [service]: svcCtx[service] ?? svcCtx.get?.(service) }
      })
    } catch { /* 该服务不存在：读取器退回文件兜底 */ }
  }

  // 启动即读缓存：面板/胶囊立刻有数据，不用等网络；过期也无妨，随后 tick() 会覆盖。
  const cached = readBalanceCache()
  if (cached !== null) lastGoodResults = cached

  // 后台预热：不阻塞加载，查完写缓存。
  // 首次(无缓存)面板需等这轮网络，之后开面板 0 延迟。
  const warm = async () => {
    try {
      await fetchAll()
    } catch { /* 预热失败不影响插件 */ }
  }
  void warm()

  // Web GUI：把同一份数据挂成 HTTP 路由供浏览器半身画；与 dsh-go 原生半身互不干扰。
  mountWebApi(ctx, webDeps(ctx), ctx.logger)

  ctx.inject(['dshGo'], (ctx) => {
    // 输入框上方那一行：每 60 秒刷新一次，切前台时也刷。
    ctx.dshGo.strip('meter', (scope, emit, caps) => {
      let stopped = false
      // 上一次真正发出去的内容：只有变了才发，免得每几秒重复同一帧。
      let lastSent = { text: undefined, tone: undefined }
      const push = (results, mode, currentProvider) => {
        if (stopped || spend.busy) return
        const text = badgeText(results, mode, currentProvider, stripBudget(), readSort(), scope?.sessionId)
        // tone 必须是字面量：undefined 会让 App 显示「—」。
        const tone = badgeTone(results, mode, currentProvider) ?? 'muted'
        if (text === lastSent.text && tone === lastSent.tone) return
        lastSent = { text, tone }
        emit({ text, icon: 'chart', tone })
      }
      /**
       * 模型切换立刻反映到胶囊：余额 60 秒一查，但「当前用哪家」是内存投影、读取免费。
       * 故另开 3 秒轻量同步（不联网，只重读投影与设置），有变化就重发一帧，最多 3 秒生效。
       */
      const sync = () => {
        if (stopped) return
        // 回合起止也在这里认：turnBoundary 是内存投影，轮询不花钱。
        trackTurnCost(ctx, scope)
        const mode = readMode()
        const currentProvider = currentProviderOf(ctx, scope)
        // currentProvider 有时读不到（投影该帧无 modelSelection）：不要用 undefined 覆盖上次有效值，
        // 否则「当前是哪家」反复横跳，结算会拿到回退值 deepseek，上轮记不到正在用的那家。
        const changed = mode !== lastGoodMode || currentProvider !== lastGoodProvider
        lastGoodMode = mode
        if (currentProvider !== void 0) {
          lastGoodProvider = currentProvider
          providerBySession.set(scope?.sessionId ?? '', currentProvider)
        }
        if (changed) {
          push(liveStrip.cached ?? lastGoodResults, mode, currentProvider)
          // 换到一家还没缓存数据的供应商：顺手查一次，别让胶囊一直「--」。
          const cached = liveStrip.cached ?? []
          if (currentProvider !== undefined && !cached.some((r) => r.id === currentProvider)) void tick()
        }
      }
      const tick = async () => {
        let results
        try {
          results = await fetchAllShared()
        } catch {
          results = []
        }
        if (stopped) return
        // 每次刷新都重读设置，面板里改了模式这里立刻跟上。
        const mode = readMode()
        const currentProvider = currentProviderOf(ctx, scope)
        lastGoodMode = mode
        if (currentProvider !== void 0) {
          lastGoodProvider = currentProvider
          providerBySession.set(scope?.sessionId ?? '', currentProvider)
        }
        liveStrip.cached = results
        push(results, mode, currentProvider)
      }
      // 新 feed 建立时先同步 emit，绝不能空：会话中 scope 变（带 turnId）会重建 feed，
      // 只等网络(>1 秒)的空窗期 App 就没有这行数据 =「任务中胶囊消失」。
      // 有缓存用缓存；没缓存也发占位 —— badgeText 空时返回「暂无用量」，
      // 而 sanitizeStrip 会把空串变 null（整行消失）。
      const mode0 = readMode()
      const current0 = currentProviderOf(ctx, scope)
      lastGoodMode = mode0
      if (current0 !== void 0) {
        lastGoodProvider = current0
        providerBySession.set(scope?.sessionId ?? '', current0)
      }
      liveStrip.emit = emit
      liveStrip.cached = lastGoodResults
      // 面板：先用缓存出帧(0 延迟)，网络刷新在后面跑，不必干等十几秒。
      if (lastGoodResults.length > 0) {
        const modeC = readMode()
        const currentC = currentProviderOf(ctx, scope)
        lastSent = {
          text: badgeText(lastGoodResults, modeC, currentC, stripBudget(), readSort(), scope?.sessionId),
          tone: badgeTone(lastGoodResults, modeC, currentC) ?? 'muted',
        }
        emit({ text: lastSent.text, icon: 'chart', tone: lastSent.tone })
      }
      liveStrip.refresh = () => void tick()
      // 基线：第一次拿到胶囊时记一次，之后由回合尾注/结算推进。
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
      void tick()
      const timer = setInterval(() => void tick(), 60_000)
      const syncTimer = setInterval(sync, 3_000)
      return () => {
        stopped = true
        clearInterval(timer)
        clearInterval(syncTimer)
      }
    })

    // 「任务中胶囊消失」的第二条通道 micro：会话运行中 strip 被 App 工具胶囊挤掉，
    // 而 micro（v1.2 数据通道）不受布局影响，同样内容另发一份作保障。
    // micro 的值只能是 { text?, progress? }，text 上限 240 字符。
    try {
      ctx.dshGo.micro('meterLive', {
        data: (scope, emit) => {
          let stopped = false
          const push = () => {
            if (stopped) return
            const mode = readMode()
            const current = currentProviderOf(ctx, scope)
            const text = badgeText(lastGoodResults, mode, current, stripBudget(), readSort(), scope?.sessionId)
            // micro text 允许更长，给「胶囊文字 + 更新时间」便于判断新鲜度。
            emit({ text })
          }
          push()
          const timer = setInterval(push, 60_000)
          return () => {
            stopped = true
            clearInterval(timer)
          }
        },
      })
    } catch (error) {
      // micro 是可选能力：旧版 App / 未协商时跳过，不影响插件其余部分。
      try { ctx.logger?.warn?.(`micro 通道不可用：${String(error?.message ?? error)}`) } catch {}
    }

    // 详情面板：用动态 list（行数由 data.rows 决定，view 仍是静态树），不用固定行平铺。
    // 默认「精简」：查不到/没配的 provider 不进列表，只在一行 footer 报个数。
    // 分组用 list 的 muted 行（DeepSeek 官方 / 外部 / 自定义），不用 divider（检查器不认）。
    const legacyPanel = {
      view: () => ({
        type: 'stack',
        title: '模型用量',
        children: [
          { type: 'options', id: 'mode', options: [
            { label: '显示全部', value: MODE_ALL },
            { label: '只显示当前', value: MODE_CURRENT },
          ], selected: { $: 'data.mode' } },
          { type: 'text', text: { $: 'data.modeNote' }, tone: 'muted' },
          { type: 'options', id: 'sort', options: [
            { label: '从多到少', value: SORT_DESC },
            { label: '从少到多', value: SORT_ASC },
          ], selected: { $: 'data.sort' } },
          { type: 'options', id: 'density', options: [
            { label: '精简', value: 'compact' },
            { label: '展开不可用', value: 'all' },
          ], selected: { $: 'data.density' } },
          { type: 'list', items: { $: 'data.rows' } },
          { type: 'text', text: { $: 'data.footer' }, tone: 'muted' },
          { type: 'actions', items: [
            { label: '刷新', action: 'refresh', style: 'plain' },
            { label: '切换收纳', action: 'toggleDensity', style: 'plain' },
          ] },
        ],
      }),
      data: (scope, emit) => {
        let stopped = false
        const paint = (results, mode, currentProvider, sort, showUnavailable) => {
          const patch = {
            mode,
            modeNote: modeNoteText(mode, currentProvider, results),
            sort,
            density: showUnavailable ? 'all' : 'compact',
          }
          // 顶部三格（同 Web hero）：今日金额/积分/token，小字带本月累计。
          {
            const ut = usageTotals()
            const sym = process?.env?.DSH_CURRENCY_SYMBOL ?? '¥'
            patch.heroMoneyLabel = '今日金额'
            patch.heroMoneyValue = money(ut.money?.today ?? 0, sym)
            patch.heroCreditLabel = '今日积分'
            patch.heroCreditValue = String(ut.credits?.today ?? 0)
            patch.heroTokenLabel = '今日 token'
            patch.heroTokenValue = fmtTok(ut.tokens?.today ?? 0)
            // 本月 / 累计放进对应卡片的小字(metric.caption)，不再单占一行(heroSub 与卡片重复)。
            patch.heroMoneyCaption =
              `本月 ${money(ut.money?.month ?? 0, sym)} · 累计 ${money(ut.money?.total ?? 0, sym)}`
            patch.heroCreditCaption =
              `本月 ${ut.credits?.month ?? 0} · 累计 ${ut.credits?.total ?? 0}`
            patch.heroTokenCaption =
              `本月 ${fmtTok(ut.tokens?.month ?? 0)} · 累计 ${fmtTok(ut.tokens?.total ?? 0)}`
            patch.heroSub = ''
          }
          const byId = (id) => results.find((r) => r.id === id)
          const usable = (r) => r !== void 0 && r.ok === true && Array.isArray(r.accounts) && r.accounts.length > 0

          // 分组：DeepSeek 官方永远第一；外部供应商按剩余量排；自定义另起一组。
          // ⚠ external 是**动态**的：结果里除 deepseek 与 custom:* 之外的每一家。
          // 写死名单会漏掉 trae / minimax / zcode / qoder，面板只认得 WorkBuddy。
          const external = results
            .map((r) => String(r?.id ?? ''))
            .filter((id) => id !== '' && id !== 'deepseek' && id !== 'deepseek-account' && !id.startsWith('custom:'))
            .sort((a, b) => {
              const ra = remainingOf(byId(a)), rb = remainingOf(byId(b))
              return sort === SORT_ASC ? ra - rb : rb - ra
            })
          const customIds = results.filter((r) => String(r.id).startsWith('custom:')).map((r) => r.id)
          customIds.sort((a, b) => {
            const ra = remainingOf(byId(a)), rb = remainingOf(byId(b))
            return sort === SORT_ASC ? ra - rb : rb - ra
          })
          const groups = [
            { title: '官方', ids: ['deepseek'] },
            { title: '外部供应商', ids: external },
            ...(customIds.length > 0 ? [{ title: '自定义', ids: customIds }] : []),
          ]

          // 宽松查 token 用量：配置 id 与账本 id 常对不上（如 custom-token-hub-one#2 vs custom-tokenhub）。
          // 优先级：1) 精确匹配 2) 去 #N 3) 按供应商特征词归类。
          const tokenByProvider = {}
          const tokenInfoByProvider = {}
          // 供应商「大类」判定：同一网关的多个配置项属同一家。
          // （多账号 / 多个键名）token 要合并统计。
          const providerFamily = (id) => {
            const k = String(id).replace(/^(llm:|custom:)/u, '').replace(/#\d+$/u, '').toLowerCase()
            if (k.includes('tokenhub') || k.includes('token-hub')) return 'tokenhub'
            if (k.includes('agnes')) return 'agnes'
            if (k.includes('zcode') || k.includes('bigmodel')) return 'zcode'
            if (k.includes('qianwen') || k.includes('maas')) return 'qianwen'
            if (k.includes('ark') || k.includes('volces')) return 'ark'
            return k
          }
          // 按大类汇总 token（把 tokenByProvider 所有同族键加起来）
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
            // 同族合计（多账号 / 多个键名指向同一网关）
            const f = providerFamily(raw)
            if (tokenByFamily[f] !== undefined && tokenByFamily[f] > 0) return tokenByFamily[f]
            return 0
          }
          // 各供应商 token 总量（供卡片副标题）：账本 id 与显示 id 可能不同
          // （deepseek-account vs deepseek、custom vs llm:custom-*），归一化合并避免同一家算两条。
          const tkStats = tokenStats()
          for (const p of tkStats.byProvider ?? []) {
            const raw = String(p.id)
            let key = raw.replace(/^(llm:|custom:)/u, '')
            tokenByProvider[key] = (tokenByProvider[key] ?? 0) + (p.total ?? 0)
            if (key !== raw && tokenByProvider[raw] === undefined) tokenByProvider[raw] = tokenByProvider[key]
            // 带单位口径的完整信息。
            // creditToday 只累加一次：初始化 0，否则第一轮会把同一值加两遍(417→834)。
            const info = tokenInfoByProvider[key] ?? { total: 0, unit: p.unit, creditToday: 0, creditTotal: p.creditTotal }
            info.total = (info.total ?? 0) + (p.total ?? 0)
            if (p.unit === 'credit') info.unit = 'credit'
            if (typeof p.creditToday === 'number') info.creditToday = (info.creditToday ?? 0) + p.creditToday
            if (typeof p.creditTotal === 'number') info.creditTotal = p.creditTotal
            tokenInfoByProvider[key] = info
            if (key !== raw && tokenInfoByProvider[raw] === undefined) tokenInfoByProvider[raw] = info
          }
          const summary = {}
          // 每家各自的账号明细（视图里固定绑定键）。
          // ⚠ 必须按**结果里实际出现的每一家**发，不能只发 PROVIDER_ORDER，
          // 否则 trae / minimax / zcode 等动态供应商卡片有、点开账号明细永远空。
          patch.accounts = {}
          for (const r of results) {
            const id = String(r?.id ?? '')
            if (id === '') continue
            patch.accounts[id] = accountsOf(id, r)
            Object.assign(summary, summaryOf(id, r))
          }

          // ── 动态供应商清单（registry 驱动）：所有供应商 + 自定义统一进一个 list ──
          // DS 固定第一，其余按剩余量排序；Top3 一家一卡，其余折叠进「其他 N 家」。
          const dyn = buildDisplayList(results, readRegistryOverrides())
          const toRow = (m) => {
            const f = formatValue(m, m.result)
            const spend = spendLineOf(m.id, m.unit)
            return {
              title: m.label,
              subtitle: `${unitLabel(m.unit, m.result)} · ${f.text}${spend ? ` · ${spend}` : ''}${m.usable ? '' : ' · 不可用'}`,
              trailing: f.text,
              tone: f.tone,
              icon: m.pinned ? 'star' : (m.unit === 'money' ? 'wallet' : m.unit === 'credit' ? 'coin' : 'chart'),
              action: `dyn:${m.id}`,
            }
          }
          const dynRows = dyn.head.map(toRow)
          // 固定卡槽位（DS 第一 + 剩余量前二）：view 静态树，槽位固定、值走绑定。
          for (let i = 0; i < 4; i++) {
            const r = dynRows[i]
            const m = dyn.head[i]
            patch[`v${i}Name`] = r ? r.title : ''
            patch[`v${i}Value`] = r ? `${r.trailing}` : ''
            patch[`v${i}Unit`] = r ? r.subtitle : ''
            patch[`v${i}Tone`] = r ? r.tone : 'muted'
            patch[`v${i}Action`] = r ? r.action : ''
            // 折叠标签：名称+关键数值；副标题：今日用量+剩余+token 总量，三层各不打架。
            const pidKey = m ? String(m.id).replace(/^(llm:|custom:)/u, '').replace(/#\d+$/u, '') : ''
            const tkInfo = m ? (tokenInfoByProvider[pidKey] ?? tokenInfoByProvider[m.id]) : undefined
            // 账号明细表格：多账号各一行（账号名 | 余额），单账号也一致。
            const accs = Array.isArray(m?.result?.accounts) ? m.result.accounts : []
            if (accs.length > 0) {
              // 符号按这一家自己的单位：金额制 → ¥/$（看 currency）；积分制 / 其他 → 不加。
              // （统一用 currency 判断曾让积分也被加了 ¥。）
              const unitOfM = m?.unit ?? ''
              const moneySymbol = accs[0]?.currency === 'USD' ? '$'
                : accs[0]?.currency === 'CNY' || !accs[0]?.currency ? '¥' : String(accs[0].currency)
              const valOf = (a) => accountCell(a, unitOfM, moneySymbol)
              // 账号表列名与「其他」表格同一口径：金额 / 积分 / 额度 / token / 模型。
              const accCol = unitOfM === 'credit' ? '积分'
                : unitOfM === 'money' ? '金额'
                  : unitOfM === 'quota' ? '额度' : '模型'
              patch[`v${i}AccCols`] = ['账号', accCol]
              patch[`v${i}AccRows`] = accs
                .filter((a) => !a.unlimited || accs.length === 1)
                .map((a) => [a.name || '账号', valOf(a)])
            } else {
              patch[`v${i}AccCols`] = ['账号', '余额']
              patch[`v${i}AccRows`] = []
            }
            const tkText = tkInfo?.total > 0 ? fmtTok(tkInfo.total) : ''
            // 按这家单位给副标题：credit → 今日积分 + 累计积分；money → 今日金额；token → token 总量。
            const subParts = []
            if (tkInfo?.unit === 'credit') {
              if (typeof tkInfo.creditToday === 'number') subParts.push(`今日 ${Math.round(tkInfo.creditToday)}`)
              if (typeof tkInfo.creditTotal === 'number') subParts.push(`总 ${Math.round(tkInfo.creditTotal)}`)
              // 今日/总靠余额快照差值。
              // 新供应商首次查询无历史快照(都 null)时，用 cycle(Σ总额-剩余)当「总」。
              if (typeof tkInfo.creditToday !== 'number' && typeof tkInfo.creditTotal !== 'number') {
                const cycle = creditCycleUsed(m.id)
                if (typeof cycle === 'number' && cycle > 0) subParts.push(`总 ${Math.round(cycle)}`)
              }
              if (tkText) subParts.push(`${tkText} tk`)
            } else if (tkInfo?.unit === 'money') {
              const todaySpend = m ? spendLineOf(m.id, m.unit) : ''
              if (todaySpend) subParts.push(todaySpend)
              if (tkText) subParts.push(`${tkText} tk`)
            } else {
              if (tkText) subParts.push(`${tkText} tk`)
            }
            subParts.push('账号明细 ›')
            patch[`v${i}Label`] = r ? `${r.title}  ${r.trailing}` : ''
            patch[`v${i}Sub`] = r ? subParts.join(' · ') : ''
            // 行数按实际内容算，不写死（协议上限：Unit 8 行、Acc 20 行）。
            const unitText = String(patch[`v${i}Unit`] || '')
            patch[`v${i}UnitLines`] = Math.min(8, Math.max(1, Math.ceil(unitText.length / 22) + 1))
            if (m) {
              // 花费行按单位（¥/积分/token）；账号明细由 panel.js 的「点卡片行展开」独占写 v{i}Acc，避免覆盖。
              patch[`v${i}Spend`] = spendLineOf(m.id, m.unit)
            } else {
              patch[`v${i}Spend`] = ''
              patch[`v${i}Sub`] = ''
              patch[`v${i}Label`] = ''
            }
          }
          // 其余折叠进动态 list；其他家用表格排版（动态列）：第 1 列供应商，
          // 其余列（金额 / 积分 / token / 余额）只在真有数据时出现。
          const otherRowsData = dyn.others.map((m) => {
            const okey = String(m.id).replace(/^(llm:|custom:)/u, '').replace(/#\d+$/u, '')
            const oInfo = tokenInfoByProvider[okey] ?? tokenInfoByProvider[m.id]
            return providerCells(m, oInfo)
          })
          // 列顺序固定：供应商 → 类型 → 金额 → 积分 → 额度 → token → 模型；某列全无数据则整列不出现。
          const colDefs = [
            ['金额', (r) => r.money],
            ['积分', (r) => r.credit],
            ['额度', (r) => r.quota],
            ['token', (r) => r.token],
            ['模型', (r) => r.models],
          ].filter(([, get]) => otherRowsData.some((r) => get(r) !== undefined))
          patch.othersCols = ['供应商', '类型', ...colDefs.map(([name]) => name)]
          patch.othersEmpty = otherRowsData.length === 0 ? '没有其他供应商' : ''
          patch.othersRows = otherRowsData.map((r) => {
            const row = [r.label, r.type]
            for (const [, get] of colDefs) {
              const v = get(r)
              row.push(v === undefined ? '—' : String(v))
            }
            return row
          })
          patch.vendorsOthersLabel = dyn.others.length > 0 ? `其他 ${dyn.others.length} 家（展开看各家总余量）` : ''
          // 补上「家供应商」：只给数字手机上读不出含义。
          patch.vendorCount = `${dyn.all.length} 家供应商`

          // 自定义供应商：只有这些才进列表（固定四家已在上面画好，不重复列）。
          const rows = []
          const customVisible = customIds.filter((id) => showUnavailable || usable(byId(id)))
          for (const id of customVisible) rows.push(...rowsForProvider(id, byId(id)))
          patch.rows = rows

          // 页脚统计用动态清单 dyn.all，不是写死的 PROVIDER_ORDER（旧写法只有 2 家，页脚会错报 1/2 家正常）。
          const okCount = dyn.all.filter((m) => m.usable).length
          const customHidden = customIds.length - customVisible.length
          patch.footer = `${okCount} / ${dyn.all.length} 家正常`
            + (customIds.length > 0 ? ` · 自定义 ${customVisible.length} 个` : '')
            + (customHidden > 0 ? ` · ${customHidden} 个已隐藏` : '')
          Object.assign(patch, summary)
          emit(patch)
        }
        if (lastGoodResults.length > 0) {
          paint(lastGoodResults, readMode(), currentProviderOf(ctx, scope), readSort(), readShowUnavailable())
        }
        const push = async () => {
          const mode = readMode(), sort = readSort()
          const currentProvider = currentProviderOf(ctx, scope)
          const showUnavailable = readShowUnavailable()
          let results
          try { results = await fetchAllShared() } catch { results = [] }
          if (stopped) return
          paint(results, mode, currentProvider, sort, showUnavailable)
        }
        void push()
        const timer = setInterval(() => void push(), 60_000)
        return () => { stopped = true; clearInterval(timer) }
      },
      actions: {
        refresh: () => ({ refresh: true }),
        mode: (scope, event) => {
          logPanelAction('mode', event)
          const next = pickOption(event, {
            [MODE_ALL]: ['全部', 'all', '显示全部'],
            [MODE_CURRENT]: ['仅当前', '当前', 'current', '只显示当前'],
          })
          if (next === void 0) return { toast: '未知的显示模式' }
          if (writeMode(next) === false) return { toast: '设置保存失败' }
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
          return { toast: on ? '展开不可用' : '精简显示', refresh: true }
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
          // 不用等下一轮 60 秒刷新：拿缓存当场重画胶囊。
          repaintStrip(ctx, scope)
          const label = next === STRIP_COMPACT ? '精简' : next === STRIP_FULL ? '全部' : '适中'
          return { toast: `胶囊显示：${label}`, refresh: true }
        },
        toggleDensity: () => {
          const on = !readShowUnavailable()
          if (writeShowUnavailable(on) === false) return { toast: '设置保存失败' }
          return { toast: on ? '展开不可用' : '精简显示', refresh: true }
        },
      },
    }

    // 详情面板 view v2（panel.js 芯片分栏 / 表单）；已验证的查询/设置/分组逻辑作为 legacy 传入复用。
    const panelKit = createPanel(ctx, legacyPanel, {
      readMode, readSort, readShowUnavailable, readStripDetail,
    })
    ctx.dshGo.panel('usage', panelKit)

    // 回合脚注（备用通道）：会话运行中 strip 会被工具胶囊挤掉；turn.note 挂每回合(scope 带 turnId)，
    // App 在回合结尾渲染一行小字，与输入框上方那行是两套布局，不互相顶掉。
    ctx.dshGo.turnNote('meterNote', (scope, emit) => {
      let stopped = false
      const tick = async () => {
        let results
        try {
          results = await fetchAllShared()
        } catch {
          results = []
        }
        if (stopped) return
        const mode = readMode()
        const text = badgeText(results, mode, currentProviderOf(ctx, scope), 16, readSort(), scope?.sessionId)
        // key 必须是真实 turnId，写死 "0" App 找不到对应回合就不会渲染。
        const turn = typeof scope?.turnId === 'string' ? scope.turnId : '0'
        emit({ [turn]: { text, tone: badgeTone(results, mode, currentProviderOf(ctx, scope)) ?? 'muted' } })
      }
      // 回合尾注每回合建一次，是最可靠的「这一轮跑完了」信号。
      // （按 turn 挂，不会漏）顺便在这里结算本轮花费。
      checkpoint('turnNote', scope)
      // 和 strip 一样：新 feed 先同步发一次，没缓存也发占位，绝不空着。
      {
        const mode = readMode()
        const current = currentProviderOf(ctx, scope)
        const text = badgeText(lastGoodResults, mode, current, 16, readSort(), scope?.sessionId)
        const turn = typeof scope?.turnId === 'string' ? scope.turnId : '0'
        emit({ [turn]: { text, tone: badgeTone(lastGoodResults, mode, current) ?? 'muted' } })
      }
      void tick()
      const timer = setInterval(() => void tick(), 60_000)
      return () => {
        stopped = true
        clearInterval(timer)
      }
    })
  })
}
