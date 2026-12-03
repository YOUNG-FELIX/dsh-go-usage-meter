/**
 * 模型用量插件（dsh-go 原生界面）。
 *
 * 在输入框上方显示一行「哪个模型还剩多少」，点开是三个 provider 的详情面板。
 *
 * 数据来源不走插件自己的 HTTP 路由（那些路由在引擎层要鉴权，从插件里访问会被
 * 401 挡掉），而是各自读凭据自己查上游：
 *   - 豆包：直接 import dsh-connect-doubao 的 quota 模块（纯 ESM，无宿主依赖）
 *   - Trae / WorkBuddy / DeepSeek：读凭据文件 + 自己发请求
 *
 * 设计约束：任何一个 provider 查询失败都不能影响其他三个，也不能让徽标报错。
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fetchDeepseekUsage } from './deepseek.js'
import { fetchNativeProvidersUsage } from './native-providers.js'
import { fetchCustomUsage, matchCustomId, readCustomConfigRaw, normalizeCustomEntry, upsertCustomEntry, deleteCustomEntry } from './custom.js'
import { createPanel } from './panel.js'
import { pickOption } from './shared.js'
import { accountUsage, backfillAccountCosts, flush as flushLedger, fixLegacyMoneyMixup, importFromLegacy, migrateLoopbackProviders, prune as pruneLedger, readOwnLedger, repairLedgerTotals, repriceLedger } from './collector.js'
import { CREDIT_UNIT_PROVIDERS, isCreditUnit, addSessionCost, addSessionCredit, sessionCreditsOf, costStats, chartData, dayDetail, peakStatus, seedCreditBaseline, tokenStats, creditCycleUsed, creditSpentToday, creditSpentTotal, lastSpendProviderOf, lastTurnSpendOf, lastTurnOf, recordTurnTokens, providerTokensOf, money, moneyTotals, usageTotals, providerCostToday, providerCostTotal, recordBalanceSnapshot, recordTurnSpend, sessionCostOf } from './cost.js'
import { BUILTIN, buildDisplayList, formatValue, hostUnits, unitLabel, unitOf, unlimitedOf, REGISTRY_OVERRIDE_FILE } from './registry.js'
import { isMoneyProvider } from './price.js'
import { fetchLlmProvidersUsage } from './llm-providers.js'
import { mountWebApi } from './web.js'

/**
 * 懒加载频道账号积分查询（our-free-model 的 Channel Pack：MiniMax / ZCode …）。
 *
 * 它的模块是可选的：没装 our-free-model、或频道包里没登录账号时返回 {}，
 * 不留噪音行。懒加载的原因和 workbuddy 一样——模块 import 阶段不该有机会
 * 把整个用量插件拖崩。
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
 * 给频道账号读取器的宿主上下文。
 *
 * 这三个服务是「问宿主」而不是「抄一份名单」的关键：
 *   - `accountPool`：our-free-model 自己 provide 的账号池，**有谁登录过它全知道**
 *     → 供应商清单动态来，没账号的供应商自然不出现（用户要的「没登录别显示」）；
 *   - `connection`：能拿到宿主注册的 `/api/channel-pack` fetch 路由，进程内直调
 *     余额接口，不伪造 cookie、不走网络；
 *   - `llm`：只是用来问「这家显示名叫什么」，问不到就用 provider id。
 *
 * 三者都可能缺席（our-free-model 没装、或注入还没完成），所以每个都要判空——
 * 全缺时读取器会退回读本地账号文件，至少列出「这家有几个账号」。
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
 *
 * 为什么单独一支：它的账号不在 channel-pack 里，由 dsh-codearts 插件持有，
 * 凭证是华为云 AK/SK + STS security_token，接口要叠 SDK-HMAC-SHA256 签名。
 * 数据和签名细节在 ./codearts.js，这里只做懒加载 + 兜底。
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

/** 每个 provider 的显示名与查询函数；workbuddy 单独懒加载，避免它缺失时整插件起不来。 */
const PROVIDERS = [
  { id: 'deepseek', label: 'DeepSeek', run: fetchDeepseekUsage },
]

/**
 * 懒加载 WorkBuddy 查询。
 *
 * 它的模块是可选的：没装 workbuddy 插件、或凭据目录为空时，直接返回失败而不是
 * 让整个插件在 import 阶段崩掉。
 */
async function fetchWorkbuddyUsage() {
  try {
    const mod = await import('./workbuddy.js')
    return await mod.fetchWorkbuddyUsage()
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    if (/Cannot find module|ERR_MODULE_NOT_FOUND/.test(message)) {
      return { ok: false, reason: '未安装 WorkBuddy 用量模块' }
    }
    return { ok: false, reason: `WorkBuddy 查询失败：${message.slice(0, 50)}` }
  }
}

const WORKBUDDY_PROVIDER = { id: 'workbuddy', label: 'WorkBuddy', run: fetchWorkbuddyUsage }

/**
 * 懒加载 Qoder 查询。
 *
 * Qoder 是桥接插件（@dmh2002/dsh-connect-qoder），它的余额接口要 jobToken 交换，
 * 通用 /user/balance 探测拿不到；所以借它自己的 CLI（status --json）取数。
 * 没装插件时静默不显示，不留噪音行。
 */
async function fetchQoderUsageSafe() {
  try {
    const mod = await import('./qoder.js')
    return await mod.fetchQoderUsage()
  } catch (error) {
    return { ok: false, reason: `Qoder 查询失败：${String(error?.message ?? error).slice(0, 50)}` }
  }
}

const QODER_PROVIDER = { id: 'qoder', label: 'Qoder', run: fetchQoderUsageSafe }

/**
 * 懒加载豆包查询。
 *
 * 豆包没有独立凭据，它复用 dsh-connect-doubao 内部的 quota 模块（编译产物，
 * 文件名带版本 hash）。所以：
 *   - 宿主没装豆包插件 → 模块不存在，静默不显示这一家（不留「不可用」噪音行）；
 *   - 装了但版本变了 → doubao.js 自己兜住，返回 {ok:false, reason}。
 *
 * 之前 fetchDoubaoUsage 只在文件顶部 import 了一次却从没进 PROVIDERS，
 * 结果是「豆包永远查不到余额」，但面板和账本里都有豆包的痕迹，用户会觉得数字缺一块。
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
/** 豆包当前是否可用（模块能加载）。首次调用会做一次 import 探测，之后走缓存。 */
/**
 * 豆包**插件**装没装（不是「本模块能不能 import」）。
 *
 * 探 dsh-connect-doubao 的 quota 模块；探不到就是没装，fetchAll 里直接不查，
 * 面板上连「不可用」那一行都不出现。
 */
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
  if (p === null) return { ok: false, reason: '豆包插件未安装' }
  try {
    return await p.mod.fetchDoubaoUsage()
  } catch (error) {
    return { ok: false, reason: `豆包查询失败：${String(error?.message ?? error).slice(0, 50)}` }
  }
}
const DOUBAO_PROVIDER = { id: 'doubao', label: '豆包', run: fetchDoubaoUsageSafe }

/**
 * 显示模式：`all` 显示全部 provider，`current` 只显示当前会话用的那个。
 *
 * 存在 `$DSH_HOME/dsh-go/dsh-go-usage-meter.json`，面板里改了立刻写盘，下次打开
 * 或下一轮刷新就按新设置来（不需要重启引擎）。
 */
const SETTINGS_FILE = 'dsh-go-usage-meter.json'
const MODE_ALL = 'all'
const MODE_CURRENT = 'current'

const SORT_DESC = 'desc' // 剩余量从多到少
const SORT_ASC = 'asc'   // 剩余量从少到多（快用完的在前）

/**
 * 胶囊放几个供应商。胶囊宽度跟着文字走，写满就会变成横贯一行的一条，
 * 所以给三档：精简只留一家（+N）、适中 18 字、全部用满 24 字上限。
 * 改这一档不用重启引擎：面板里点一下，胶囊当场重画。
 */
const STRIP_COMPACT = 'compact'
const STRIP_NORMAL = 'normal'
const STRIP_FULL = 'full'
// 10 / 18 / 24：24 是 bridge 的 stripText 硬上限，另外两档更短（见下方 BADGE_BUDGET_CHARS）。
const STRIP_BUDGET = { [STRIP_COMPACT]: 10, [STRIP_NORMAL]: 18, [STRIP_FULL]: 24 }

function settingsPath() {
  return join(homedir(), '.dsh', 'dsh-go', SETTINGS_FILE)
}

/** 读注册表覆盖（用户可改 label / short / unit / order / pinned）；没有就空对象。 */
function readRegistryOverrides() {
  try {
    const parsed = JSON.parse(readFileSync(join(homedir(), '.dsh', 'dsh-go', REGISTRY_OVERRIDE_FILE), 'utf8'))
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
  } catch { return {} }
}

/**
 * 一家的「花费」文字，严格按单位分类，绝不混算：
 *   money  → 今日金额 ¥（官方价目表折算）
 *   credit → 今日消耗 N 积分（余额快照差值）
 *   quota / token → 今日 N token（拿不到钱/积分就只报 token）
 */
function spendLineOf(id, unit) {
  try {
    if (unit === 'money') {
      const t = providerCostToday(id)
      return t.calls > 0 ? `今日¥${Number(t.cost).toFixed(2)}` : ''
    }
    if (unit === 'credit') {
      const c = creditSpentToday(id)
      // 消耗本身是正数；以前写成「今日-417积分」，会被读成余额变成负数。
      return typeof c === 'number' && c > 0 ? `今日 ${Math.round(c)} 积分` : ''
    }
    // quota / token：账本里按 provider 汇总的今日 token（输入+输出+缓存）。
    // 统一走 providerTokensOf，避免这里一套、web.js 又一套算错归集。
    const { today } = providerTokensOf(id)
    if (!(today > 0)) return ''
    return `今日${fmtTok(today)} tk`
  } catch { return '' }
}

/**
 * 供应商的「类型」标签 —— 一眼看出它是花钱的、扣积分的、还是只统计 token 的。
 *   money  → 金额
 *   credit → 积分
 *   quota  → 配额
 *   token  → 只统计 token（查不到余额的网关/免费通道）
 */
function typeLabelOf(row) {
  if (row.unit === 'money') return '金额'
  if (row.unit === 'credit') return '积分'
  if (row.unit === 'quota') return '配额'
  return row.token !== undefined ? '仅 token' : '免费'
}

/**
 * 一个账号在当前单位下的显示值。卡片账号明细与「其他」表格共用这一个函数，
 * 避免两处各写一套判断（之前卡片先看 models，导致 Qoder 的余额 645 被显示成
 * 「13 模型」）。
 *
 * 规则：
 *   money  → ¥/$ + 余额
 *   credit → 余额 + 积分
 *   quota  → 百分比
 *   token  → 没有余额概念，只有模型数
 * 任何单位下拿不到数字都给「—」，绝不拿别的字段顶替。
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
  // token 单位：优先给模型数（网关类）；频道账号的额度本来就是 token 计，
  // 这时 remain 是有意义的数字（比如 ZCode 免费号剩 0 token），直接报 tk。
  if (typeof a.models === 'number') return `${a.models} 模型`
  if (hasRemain) return `${a.remain >= 1000 ? fmtTok(a.remain) : fmt3(a.remain)} tk`
  return '—'
}

/**
 * 一家供应商的统一单元格（卡片与「其他」表格共用）。
 *
 * 列固定这几样，**有就显示、没有就是 undefined**：
 *   供应商 / 类型 / 金额 / 积分 / 额度 / token / 模型数
 *
 * 为什么不各写一套：之前卡片先看 `models`，Qoder 的余额 645 被显示成「13 模型」；
 * 「其他」表格又把累计消耗塞进「总余量」列。两处逻辑一分叉，同一家在两处就对不上。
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
  // 查不到数据的家（ok !== true）：type 写「不可用」而不是「token」。
  // 坑：ZCode 是积分制但免费号没有积分桶，unit 推断成 token，
  // 表格里就显示成「ZCode | token | (空)」，看着像这类供应商只报 token，
  // 容易让人以为是插件没接进来。写「不可用」才对得上真实情况。
  const unavailable = m?.result?.ok !== true
  const cells = {
    label: m?.label ?? '',
    type: unavailable
      ? '不可用'
      : (unit === 'money' ? '金额' : unit === 'credit' ? '积分' : unit === 'quota' ? '额度' : 'token'),
    // 金额：金额制才填余额；未设上限的账户没有「余量」概念，标成「未设上限」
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
  // 默认「仅当前」：胶囊是贴在输入框里的，读者看的是「我现在用的这家还有多少」；
  // 一上来把十家全塞进 24 字预算里，只剩一堆缩写和省略号，反而读不出东西。
  // 想看全量在面板「配置 · 显示范围」里切一次就记住了。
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

/**
 * 胶囊的即时重画。设置里换了档位，等 60 秒的定时器太迟钝，
 * 所以 strip 的数据函数把自己的 emit 存下来，设置一改就从缓存重算一遍。
 */
const liveStrip = { emit: undefined, cached: [], refresh: undefined }

// ---------------------------------------------------------------- 本轮花费
//
// 跑完一轮后，在胶囊里把这一轮花掉的钱「减」给用户看：
//   余额数字往下走，后面跟一个 -0.011，停一下再消失。
// 数据来源只有一个：我们自己账本里今天的累计费用（CNY），回合前后各读一次，相减。
// 读不到就不演动画，绝不影响其余功能。
const spend = { turnId: undefined, start: undefined, flashed: undefined, busy: false, token: 0, lastPlayAt: 0 }
// 结算基线必须**按会话**存：baseline 是「这个会话上次结算到哪」，
// 全局共用会让 A 会话的花费被算到 B 会话头上（表现为某些会话永远不显示上轮）。
const baselineBySession = new Map() // sessionId -> 金额基线
const creditBaseBySession = new Map() // sessionId -> { provider, value } 积分基线
// 每个会话各自「当前在用哪家」：结算时要把钱记到这个会话自己用的那家头上，
// 不能读全局 lastGoodProvider（多会话并行时会串）。
const providerBySession = new Map() // sessionId -> providerId
// 最近一次真正结算的会话：playSpend 的动画恢复帧在全局作用域、拿不到 scope，
// 用它兜底去查上轮花费。
let lastActiveSessionId

/** 本轮花费的诊断日志：写一行，出问题时能看出是哪一步没走通。 */
function spendLog(tag, payload) {
  try {
    const path = join(homedir(), '.dsh', 'dsh-go', 'dsh-go-usage-meter.spend.log')
    let text
    try { text = JSON.stringify(payload) } catch { text = String(payload) }
    appendFileSync(path, `${new Date().toISOString()} ${tag} ${text}\n`, { mode: 384 })
  } catch {}
}

/** 今天到现在一共花了多少（读我们自己采的账本，不读外部插件）。 */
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

/** 花费保留最多 3 位小数，尾随的 0 去掉（0.0100 → 0.01）。 */
function fmtSpend(n) {
  const fixed = Math.abs(n).toFixed(3)
  return fixed.replace(/0+$/, '').replace(/\.$/, '')
}

/** 花费那一帧的文字：让「当前用的那家」的余额减下去，后面挂负号金额。 */
function spendFrame(provider, results, delta, ratio) {
  const result = results.find((r) => r.id === provider)
  const part = badgePart(provider, result)
  const shown = ratio >= 1 ? delta : delta * ratio
  const tail = `-${fmtSpend(shown)}`
  // 金额制才能真的把余额减下去；积分 / 百分比跟钱不是一个单位，只挂负号金额。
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

/** 跑完一轮：把这轮花掉的钱演一遍再收回去。 */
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
    // 演完补一次真实余额：动画里用的是缓存数字，这一步让面板/胶囊回到服务器真值。
    try { liveStrip.refresh?.() } catch {}
  }, 2600)
}

/**
 * 回合状态：优先读引擎自己的 turnBoundary 投影（内存里的状态，读它不花钱）。
 * 拿不到就退回用 feed 的 scope 猜。
 */
/**
 * 排查用：把回合边界的实际取值吐出来。
 *
 * 「上轮一直是空的」有两种可能：turnBoundary 投影读不到（压根没触发），
 * 或者读到了但 open 从没变成 false（结算没发生）。这里一次性把两者都摊开。
 */
/**
 * 轮次结算的兜底：没有 turn/end 事件时，靠「用量停滞」判断一轮结束。
 *
 * 实测这个部署里 `sessionProjections.snapshot(session, ['turnBoundary'])` 返回
 * 空对象（keys: []），所以 turnStateOf() 永远 undefined，webTurnTick 一次都没
 * 结算过 —— 胶囊上的「上轮」因此一直是空的，不是被截断，是压根没触发。
 *
 * 兜底逻辑（纯插件内，不依赖宿主投影）：
 *   每次 /status 轮询读一次这一家的「今日累计」（积分制读 creditSpentToday，
 *   金额制读 providerCostToday）。数字变大 = 还在跑；连续 3 次轮询不变
 *   （约 15 秒）且比上一次结算时大，就把差值记成这一轮的消耗。
 */
/**
 * 这个会话现在是第几轮（`turnOutline` 投影的最后一个 turn 号）。
 *
 * 实测这个部署没有 turnBoundary 投影，但有 turnOutline：
 *   [{turn:1,seq:6,prompt,response}, {turn:2,...}] —— 每来一条新提问就多一项。
 * 「轮数增加」正好等价于「上一轮结束、新一轮开始」，比猜用量是否停滞可靠得多。
 */
/** 会话累计 token（tokenUsage 投影）；用它做差得到「上一轮用了多少 token」。 */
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
    // token 制供应商（Trae / MiniMax / llm:* 这些只回模型列表的）没有余额桶，
    // 连数字都取不到。必须在取值之前分流，否则会被下面的 continue 跳过，
    // 它们的「上轮」就永远是空的。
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
    // 被归成积分制、但这个部署里根本没有它的积分桶（MiniMax 这类只回模型
    // 列表的）：退回 token 口径，否则它的「上轮」永远是空的。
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
    // 首次见到就把 token 基准一起记下来，否则第一轮结算时差值是 0。
    const mark = settleMarks.get(key)
      ?? { base: value, turn: turnNow, stable: 0, tokens: tokenUsageOf(settleCtx, sessionId) }

    // 主路径：轮数增加 = 上一轮结束。差值就是那一轮的消耗。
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
      // 积分制：余额快照 60 秒才刷一次，刚结束那一轮的消耗常常还没进来，
      // 结果就是「上轮 0.02」这种明显偏小的数。这里主动刷一次，把差额补上。
      if (credit && typeof settleRefresh === 'function') {
        void Promise.resolve()
          .then(() => settleRefresh())
          .then(() => {
            const later = creditSpentToday(id)
            if (typeof later !== 'number') return
            if (later > prevBase + 1e-9) {
              // delta 已经记过一次，这里只补「补刷后多出来的那部分」，
              // 否则会话积分会被重复累加。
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

    // 兜底：拿不到轮数（或同一轮内）时，用「连续 N 次不变 + 有增长」判定。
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

/** 结算上一轮：等账本落盘，最多重试 4 次（约 4 秒），拿不到就安静放弃。 */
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

/** 当前供应商解析的调试日志：真机上排不出正确顺序时，看它到底解析成了什么。 */
function providerLog(tag, payload) {
  try {
    const path = join(homedir(), '.dsh', 'dsh-go', 'dsh-go-usage-meter.spend.log')
    let text
    try { text = JSON.stringify(payload) } catch { text = String(payload) }
    appendFileSync(path, `${new Date().toISOString()} provider:${tag} ${text}\n`, { mode: 384 })
  } catch {}
}

/**
 * 一个「回合结束」检查点：读一次账本，跟上次结算后的基线相减，
 * 差值就是这个回合花的钱。算完把基线推到最新，下一个回合接着算。
 *
 * 为什么用基线而不是回合开始时的快照：引擎的 turnBoundary 投影没有对外暴露
 * （没有 wire 字段，插件的 snapshot 读不到），所以只能靠「上一个回合结束时」
 * 这个时间点当基准——两轮之间是空闲的，不会花钱，基准是准的。
 */
function checkpoint(reason, scope) {
  const now = todayCostOf()
  const sid = scope?.sessionId ?? ''
  lastActiveSessionId = sid
  // 优先用「这个会话自己的当前供应商」，拿不到才退回全局兜底。
  const provider = providerBySession.get(sid) ?? lastGoodProvider ?? 'deepseek'
  const isCredit = CREDIT_UNIT_PROVIDERS.has(provider)
  // 积分制供应商（WorkBuddy / Trae / 豆包）花的是积分，账本里的 costCny 恒为 0，
  // 用钱的差值永远算不出「这一轮花了多少」，胶囊和面板的「上轮」就一直是空的。
  // 这一类改用「当天积分消耗」的差值当这一轮的花费。
  const creditNow = isCredit ? (creditSpentToday(provider) ?? 0) : undefined
  // 会话维度：这个会话自己的基线，不与别的会话共享。
  spendLog('checkpoint', { reason, sid, now, baseline: baselineBySession.get(sid), provider, creditNow })
  let delta = 0
  if (isCredit) {
    // 第一次见到这一家时没有基准，只记下基准，不当作花费。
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
  // 同一时刻别重复演：已有动画在放、或者刚刚放过，就只更新基线。
  if (spend.busy || Date.now() - spend.lastPlayAt < 4000) return
  if (delta > 0.0005) {
    spend.lastPlayAt = Date.now()
    // 积分制的 delta 是积分，不是人民币：不能进「本会话金额」，要进「本会话积分」。
    if (isCredit) { try { addSessionCredit(sid, provider, delta) } catch {} }
    else { try { addSessionCost(sid, delta) } catch {} }
    // 记到「这一轮用的那家」头上，按会话记录：每个会话的上轮是独立的。
    recordTurnSpend(sid, provider, delta)
    playSpend(delta)
  }
}

/**
 * 回合边界检测。两条路都走，谁先认出来算谁：
 *   1. 引擎的 turnBoundary 投影（准，3 秒轮询一次，纯内存）
 *   2. strip feed 的 scope（回合中出现 turnId，回合结束没有）
 * 两者共用同一份状态，用「起点费用是否还存在」保证同一轮只演一次。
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
  // 退化路径：靠 feed 的 scope 猜。
  // 回合中出现带 turnId 的 feed；回合结束后 App 换回不带 turnId 的 feed。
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
    // 重画失败无所谓：下一个 60 秒的 tick 会补上。
  }
}

/**
 * 当前会话正在用的 provider id。
 *
 * 读 `sessionProjections` 的 `modelSelection` 投影：`next` 是用户刚选的、还没发出
 * 请求时就是它；`lastUsed` 是上一次真正发出去的。优先 `next`。
 *
 * 拿不到就返回 undefined —— 调用方据此退回「显示全部」而不是显示空白。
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
    // 归一化：provider id 可能是 `dsh-connect-workbuddy` 这类带前缀的名字。
    const builtin = normalizeProviderId(provider)
    if (builtin !== void 0) return builtin
    // 内置四个都认不出时，再看是不是自定义 provider（按配置里的 match/id 匹配）。
    const custom = matchCustomId(provider)
    if (custom !== void 0) return custom
    // 投影里没有 / 认不出：用「最近一次真的花钱的那家」兜底，
    // 否则排序会退回 DeepSeek 打头，用户就会看到不是正在用的那家排最前。
    return lastSpendProviderOf()
  } catch {
    return lastSpendProviderOf()
  }
}

/**
 * 把 provider id 归一成「我们面板上用的那个 id」。
 *
 * 插件注册的 provider id 不一定等于面板 id：桥接插件通常叫
 * `dsh-connect-workbuddy`，频道供应商可能是 `@scope/dsh-connect-trae`。
 * 所以先剥壳（scope / dsh-connect- / dsh- 前缀），再拿剥完的名字去比对。
 *
 * 比对的候选集**不是写死的四家**，而是「内建 + registry 美化表 + 宿主配置里
 * 出现过的」三者并集 —— 上游加一家频道供应商、或在 cordis.patch.yml 里加了
 * 带 creditMultiplier 的新 provider，这里自动就认得，不用改代码。
 * 全都对不上就返回 undefined（模式退回「显示全部」，不会指着一个不存在的家）。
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

/** 候选 id 集合：内建 + registry 美化表 + 宿主配置推断出的积分制 provider。 */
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

/**
 * 模式下面那行小字：说明当前设置的实际效果。
 *
 * 「只显示当前」拿不到当前 provider 时必须说清楚退回了显示全部，否则用户会以为
 * 设置没生效。
 */
/**
 * 同一网关被多个 id 记录时，合并成一条。
 *
 * 为什么会重复：同一个网关可能出现三种 id——
 *   1. `llm:custom-xxx`   cordis.patch.yml 的 llm-pi-ai.providers
 *   2. `custom-xxx`       ctx.llm 原生枚举（插件注册的 provider）
 *   3. `deepseek-official` / `qodercn` / `trae-global`
 *                        宿主/插件注册的真实 provider id，和内置读取器的
 *                        `deepseek` / `qoder` / `trae` 其实是同一家
 *
 * 归并键优先用 **host**（最可靠，同一域名就是同一家）；没有 host 的内置读取器
 * 用别名表归一。合并时保留「信息最多」的那条：有余额的优先于只有模型数的，
 * 这样 DS 不会一条有 ¥9.68、一条只有 token。
 */
const GATEWAY_ALIAS = {
  'deepseek-official': 'deepseek',
  'deepseek-account': 'deepseek',
  qodercn: 'qoder',
  'qoder-global': 'qoder-global',   // 海外区确实是另一家，不合并
  'trae-global': 'trae-global',     // 同上
}

/** 一条结果的归并键：id 去掉前缀/序号，别名为准（不看 host）。 */
export function gatewayKeyOf(r) {
  const base = String(r?.id ?? '')
    .replace(/^(llm:|custom:)+/u, '')
    .replace(/#\d+$/u, '')
    .toLowerCase()
  return GATEWAY_ALIAS[base] ?? base
}

/** 这条结果「有多少信息」：有真实余额的数字 > 只有模型数 > 只有一个失败原因。 */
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

/** 按网关合并结果列表，保持首次出现的顺序。 */
export function dedupeResults(results = []) {
  // 第一轮：按 id 归并（`llm:custom-x` / `custom-x` / `x` 是同一家）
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
  // 第二轮：两条 id 不同但 host 相同（同一网关换了配置名）也并成一条，
  // 合并目标是**先出现的那条**，保留信息更全的字段。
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
 * 一个 provider 的「剩余量」，用于排序。
 *
 * 按钱计费的返回金额（负数=欠费），其余返回剩余百分比。DeepSeek 单独置顶、
 * 不参与这个比较，所以两组数值不混排；查不到返回 -1（排最后）。
 */
function remainingOf(result) {
  if (result === void 0 || result.ok !== true || !Array.isArray(result.accounts) || result.accounts.length === 0) return -1
  if (result.kind === 'balance') {
    const b = result.accounts[0]?.remain
    return typeof b === 'number' ? b : -1
  }
  return Math.max(...result.accounts.map((a) => (typeof a.percent === 'number' ? a.percent : 0)))
}

/** 金额格式化：DeepSeek 是按钱计费，显示 ¥x.xx 而不是百分比。 */
function formatBalance(account) {
  const currency = account?.currency === 'CNY' || account?.currency === void 0 ? '¥' : `${account.currency} `
  const amount = typeof account?.remain === 'number' ? account.remain : 0
  return `${currency}${amount.toFixed(2)}`
}


/** 徽标里用的短名，一行要装下四个。 */
// 已知供应商的短名（好看用）。未知供应商会退化成「结果自带 short」或 id 截断，
// 绝不因为不在这张表里就显示不出来。
const SHORT_LABEL = {
  doubao: '豆包', workbuddy: 'WB', deepseek: 'DS',
  'deepseek-account': 'DS', agnes: 'Agnes', tokenhub: 'Hub', zcode: 'ZCode',
  qoder: 'Qd', minimax: 'MM', codearts: 'CA',
}

/** provider 的固定顺序：徽标和面板都按这个顺序排，避免每次刷新跳来跳去。 */
// 内置两家（有专属探针）。它们只是「一定存在」，
// 面板上还要显示配置里/账本里出现的其他供应商 → 用 allIdsOf() 动态取。
// Trae 已随 dsh-connect-trae 插件卸载移除（2026-11-23）。
const BUILTIN_IDS = ['workbuddy', 'deepseek']
/** 兼容旧名。 */
const PROVIDER_ORDER = BUILTIN_IDS

/**
 * 上一次成功查到的结果。
 *
 * 为什么需要：strip/panel 的 data 函数是**异步**的，第一次 emit 要等网络（约 1 秒）。
 * 而 App 在会话运行中会改变 scope（带上 turnId），scope 一变 bridge 就新建一个
 * feed、停掉旧的——新 feed 从零开始，那 1 秒里没有任何数据，胶囊就「消失」了。
 *
 * 所以这里留一份上次的结果：新 feed 建立时立刻同步 emit 缓存值，网络回来再覆盖。
 * 用户看到的是「数字略微滞后一秒」而不是「整行不见了」。
 */
let lastGoodResults = []
// 余额查询结果缓存到磁盘：下次开面板直接读，不用等网络。
// 缓存里存的是「上次查到的值」，配合一个时间戳；过期了后台再刷。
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

/** 立刻能用的那一份（可能是空的，第一轮就是空的）。 */
function cachedResults() {
  return lastGoodResults
}

/**
 * 这条结果是不是「这家根本不存在」？
 *
 * 只认「没装 / 没登录」这两类原因——它们代表供应商在本机压根没有实体，
 * 不该在面板上占位。**不要**把「超时」「接口 500」「余额字段缺失」算进来：
 * 那些是装了却没查通，用户需要看到它，否则会以为是插件漏了这家。
 *
 * 这里匹配的是各读取器自己写的 reason 文案，不依赖 provider id，所以新增
 * 一家供应商（哪怕是第三方插件）只要按同样的措辞返回，就会被同样处理。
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
  const reason = String(result.reason ?? '')
  // 频道账号读取器在「这家一个账号都没有」时压根不会产出条目（channel-pack.js
  // 里直接 continue），所以这里遇到它的失败只可能是宿主接口不可用——那也等于
  // 现在拿不到数据，不留一行空壳。
  if (reason === '宿主余额接口不可用') return true
  return ABSENT_REASONS.some((re) => re.test(reason))
}

/** 所有 provider 一起查，各自独立失败。 */
async function fetchAll() {
  // 豆包是可选的：**真装了** dsh-connect-doubao 才查。
  //
  // 以前这里探的是「./doubao.js 能不能 import」——它永远能 import，于是没装豆包
  // 也会 push 一条 {ok:false,'豆包插件未安装'}，面板上就永久挂着一行「豆包 · 不可用」。
  // 用户的原话：「你妈留个豆包我都没设置 显示干几把？关键是我没登录没安装」。
  // 现在探的是豆包自己的 quota 模块（见 doubao.js 的 doubaoInstalled）。
  const withDoubao = (await doubaoInstalled()) ? [DOUBAO_PROVIDER, ...PROVIDERS] : PROVIDERS
  const all = [...withDoubao, WORKBUDDY_PROVIDER, QODER_PROVIDER]
  const [settled, custom, llm, native, channel, codearts] = await Promise.all([
    Promise.allSettled(all.map((p) => p.run())),
    // 自定义 provider 整组失败也不能拖垮内置四个。
    fetchCustomUsage().catch(() => []),
    // 自动发现 cordis.patch.yml 里配的 llm providers（TokenHub / zcode 等）。
    fetchLlmProvidersUsage().catch(() => []),
    // 原生选择器同源枚举：宿主 + 桥接插件注册的 provider 全都在这里。
    // 把文件里已读到的 id 传进去，原生枚举自动跳过重复网关。
    (async () => {
      const known = (await fetchLlmProvidersUsage().catch(() => [])).map((r) => r.id)
      return fetchNativeProvidersUsage(llmRef, known).catch(() => [])
    })(),
    // 频道账号（our-free-model 的 Channel Pack）：MiniMax / ZCode 这些是经
    // 频道包登录进来的，原生枚举只知道「有几个模型」，积分要走各家私有账单接口。
    // 只读 $DSH_HOME/channel-pack/state.json + .credentials.yaml，不碰网络以外的状态。
    fetchChannelPackUsageSafe(),
    // CodeArts：账号在 $DSH_HOME/.codearts-accounts.json，由 dsh-codearts 持有，
    // 积分接口要 AK/SK 签名（只读 GET，不刷新 token、不写文件）。
    fetchCodeArtsUsageSafe(),
  ])
  const results = all.map((provider, index) => {
    const outcome = settled[index]
    if (outcome.status === 'rejected') {
      const message =
        outcome.reason instanceof Error ? outcome.reason.message : String(outcome.reason)
      return { id: provider.id, label: provider.label, ok: false, reason: message.slice(0, 60) }
    }
    // 展开时要**先放 id/label**：各 fetch*Usage 只返回 {ok, accounts}，
    // 不带 id 的话后面按 id 建快照会得到 "undefined\0账号名" 这种错键。
    return { ...outcome.value, id: provider.id, label: provider.label }
  })
  results.push(...custom)
  results.push(...llm)
  results.push(...native)
  // 频道账号放在最后：dedupeResults 会按「信息量」挑，有真积分的这条
  // （infoScore 4）会覆盖原生枚举那条只有模型数的（3），同一家不会两行。
  results.push(...Object.values(channel))
  results.push(...Object.values(codearts))
  // 把「这家根本没登录 / 压根没装」的结果整条扔掉，不留「不可用」噪音行。
  //
  // 用户的原话：「关键是我没登录没安装 显示出来干啥？」。以前的逻辑是
  // 「查不到也占位，让用户知道这个 provider 存在」——对内置探针（DeepSeek 的
  // API key 失效）有意义，但对**没装的插件**纯粹是噪音：豆包没装、Qoder 没装，
  // 面板却各挂一行「不可用」。
  //
  // 判据不是「id 在不在白名单」（那又会变成硬编码），而是**失败原因本身**：
  // 只有「不存在」类的失败才丢；「装了但这次超时/报错」要留着，那是真故障。
  results.splice(0, results.length, ...results.filter((r) => !isAbsentResult(r)))
  // 按网关去重：同一 host / 同一别名只留一条（有余额的那条优先）。
  const merged = dedupeResults(results)
  results.length = 0
  results.push(...merged)
  // 每次查到余额都记一笔快照：积分制供应商的消耗靠「两次余额相减」算，
  // 没有别的数据源（账本只有 token 和人民币折算价，推不出积分）。
  recordSnapshots(results)
  // 只缓存「至少有一个 provider 拿到了数据」的结果：全是失败的快照不值得复用。
  if (results.some((r) => r.ok === true)) {
    lastGoodResults = results
    writeBalanceCache(results)
  }
  return results
}

/**
 * 把这一轮的余额记进状态文件，供积分消耗计算用。
 *
 * ⚠ 键的设计是这个功能最容易出错的地方，这里记下来避免再犯：
 *
 * 旧实现按「账号数」决定键：`accounts.length > 1` 用 `provider\0账号名`，
 * 否则用裸 `provider`。看起来省事，实际是**致命**的——
 * `fetchWorkbuddyUsage` 只把查询成功的账号放进 accounts，所以某个号临时超时
 * 就会让账号数在 1 和 2 之间跳动，键也跟着跳。两套键各存各的基线，
 * 切回去时旧基线（比如 600）对上现在的余额（400）就算出 200 的「消耗」，
 * 而这 200 早就在裸键下记过一次了。
 *
 * 实测后果：WorkBuddy 两个号本轮真实已用 1053.59 积分，
 * 插件却累计出 2224.77 —— 正好 2.11 倍。
 *
 * 现在的规则：
 *   1. **永远**用 `provider\0账号稳定id` 分键，不再有裸 provider 键；
 *   2. 账号 id 用 accountId / uid（昵称可改，不能当键）；
 *   3. 同一账号的 `total` 变了（买新包 / 包过期）不当消耗，只重置基线。
 */
function recordSnapshots(results) {
  for (const result of results) {
    if (result?.ok !== true || !Array.isArray(result.accounts) || result.accounts.length === 0) continue
    // provider id：结果对象不一定带 id（workbuddy.js / trae.js 的 fetch* 只返回 {ok, accounts}），
    // 缺失时用 results 数组的下标兜底 —— 否则快照键会变成 "undefined\0账号名"。
    const providerId = typeof result.id === 'string' && result.id !== ''
      ? result.id
      : `idx${results.indexOf(result)}`
    for (const account of result.accounts) {
      const remain = typeof account?.remain === 'number' ? account.remain : 0
      const total = typeof account?.total === 'number' ? account.total : undefined
      // remain <= 0 时也要记：不记的话余额归零那一次的消耗会永远漏掉；
      // 但差值计算本身会处理 0，这里只是把基线推进到 0。
      const accountId = account?.id ?? account?.accountId ?? account?.userId ?? account?.name ?? 'account'
      const key = `${providerId}\u0000${accountId}`
      recordBalanceSnapshot(key, remain, new Date(), total)
    }
  }
}

/**
 * 全部 provider id：**结果里出现的每一家**。
 *
 * 旧版是 `[...PROVIDER_ORDER, ...custom, ...llm]` —— 只算写死的两家加前缀项，
 * 于是频道账号（trae / minimax / zcode，不带 custom:/llm: 前缀）被完全漏掉：
 * badgeTone 从来不看它们，胶囊的紧急度只由 DS/WB 决定，那两家用尽也不变色。
 */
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
 * 短名：优先用结果自己带的 short，其次固定表，最后用 id。
 *
 * 顺序很重要——供应商清单是动态的（频道账号来自宿主账号池），上游哪天加一家
 * 新供应商，这里不该因为它不在 SHORT_LABEL 里就把整串 id 塞进只有 18 字的胶囊。
 * 结果自带 short（llm:custom-* 会带）就用它；没有就把 id 压到 4 个字符，
 * 至少不会把别的供应商挤出胶囊。
 */
function shortLabelOf(id, result) {
  if (typeof result?.short === 'string' && result.short !== '') return result.short
  if (SHORT_LABEL[id] !== undefined) return SHORT_LABEL[id]
  return String(id).replace(/^(llm:|custom:)/u, '').slice(0, 4)
}

/** 徽标文字上限：bridge 的 LIMITS.textChars.stripText = 24，超了会被硬截断。 */
const BADGE_MAX_CHARS = 24
/**
 * 实际用的预算比硬上限小：胶囊宽度跟随文字走，写满 24 字会变成一条很长的横条。
 * 收到 18 字，再把装不下的供应商压成「+N」，胶囊就短一截。
 */
const BADGE_BUDGET_CHARS = 18

/**
 * 把一个 provider 的结果压成徽标里的一个短片段 + 一个紧急度分数。
 *
 * 分数越小越紧急：欠费/用尽 = 0，快用完 = 1~2，其余按剩余百分比。
 * 片段带单位（百分比加 %、金额加 ¥）——用户分不清「数字是积分还是百分比」，
 * 所以单位不能省；靠紧急度排序 + 24 字预算来保证最重要的那些装得下。
 */
function badgePart(provider, result) {
  const short = shortLabelOf(provider, result)
  if (result === void 0 || result.ok !== true || !Array.isArray(result.accounts) || result.accounts.length === 0) {
    // 查不到也占位，让用户知道这个 provider 存在但没数据。
    return { text: `${short}--`, urgency: 50 }
  }
  if (result.kind === 'balance') {
    // 未设上限（New-API 系占位 1e8）：remain 是 0 但**不是没钱**。
    // 之前走下面那条分支会得到 urgency=-1，导致胶囊永久标红/标黄。
    if (unlimitedOf(result)) {
      // 胶囊只有 24 字预算，「Agne已用 $0.00」会挤掉第二家。
      // 用 ∞ 表示「没设上限」（面板里仍然写「已用 $X」，信息不丢）。
      return { text: `${short}∞`, urgency: 30 }
    }
    // 多账号合并结果（llm-providers 会算好 sumRemain）：按**合计**判断，
    // 否则「一个号花完、另一个号还有」会被第一号拖成"见底"，与折叠标题显示
    // 的合计金额自相矛盾。
    const balance = typeof result.sumRemain === 'number'
      ? result.sumRemain
      : (typeof result.accounts[0]?.remain === 'number' ? result.accounts[0].remain : 0)
    // 金额最多留一位小数，欠费用负号体现。
    // 精确到分：欠费金额是用户最关心的数字，不能为了省一个字把它四舍五入。
    // 去掉小数末尾的 0（-0.10 → -0.1），但 -0.1055 显示 -0.11。
    const amount = Math.abs(balance) >= 100
      ? balance.toFixed(0)
      : String(Number(balance.toFixed(2)))
    // 带 ¥ 才能一眼看出是金额而不是百分比；欠费的负号保留。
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
    // 积分可能到几千，超过 10000 就写成 1.2万，避免占满 24 字预算。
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
  // 额度制（豆包）直接显示剩余额度，和 WorkBuddy / Trae 的积分写法一致；
  // 百分比制才写 %，两者混在一行时用户分不清单位。
  const main = result.accounts[0]
  const amount = typeof main?.remain === 'number' ? fmt3(main.remain) : void 0
  return {
    text: `${short}${amount ?? `${percent}%`}`,
    urgency: percent <= 0 ? 0 : percent <= 20 ? 2 : percent,
  }
}

/**
 * 徽标该显示什么。
 *
 * 顺序规则（mode === 'all'）：DeepSeek 官方固定第一，其余外部供应商按设置里的
 * 排序（剩余量从多到少 / 从少到多）排。mode === 'current' 时只显示当前会话用的
 * 那个，不参与排序；拿不到当前 provider 就退回显示全部。
 *
 * 一行只有 24 字，四个 provider 一定装不下。排好序后从头塞进 24 字预算，塞不下
 * 就停 —— 所以「排前面」的一定能看到，被截掉的是排后面的。
 */
/**
 * 单家显示时胶囊后面的两段：`上轮-0.003` 和 `今日5.52`。
 * 上轮不过期：一直显示，直到下一轮消耗自然覆盖（用户明确要求）。
 * 「上轮」「今日」都带文字标签便于区分；不带「分」字省预算。
 */
function spendSuffixOf(provider, sessionId) {
  const parts = []
  const lastEntry = lastTurnOf(sessionId, provider)
  // 积分制不带 ¥：那家的「量」是积分，挂个钱符号会误导。
  const isCredit = CREDIT_UNIT_PROVIDERS.has(provider)
  if (lastEntry !== void 0) {
    // 三种量各念各的：有钱念钱、有积分念分、都没有就念 token。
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
    // 胶囊里余额已经由「短名+数值」那段显示了，这里只挂 今日 / 总。
    const today = creditSpentToday(provider)
    if (typeof today === 'number' && today > 0) parts.push(`今日${Math.round(today)}`)
    const total = creditSpentTotal(provider)
    if (total > 0) parts.push(`总${Math.round(total)}`)
  } else if (isMoneyProvider(provider)) {
    const today = providerCostToday(provider)
    const symbol = process?.env?.DSH_CURRENCY_SYMBOL ?? '¥'
    if (today.calls > 0) parts.push(`今日${money(today.cost, symbol).replace(symbol, '')}`)
    // 金额制也补「总」：用户要求胶囊对每家都给全 余额/上轮/今日/总 四个数。
    const total = providerCostTotal(provider)
    if (total > 0) parts.push(`总${total.toFixed(2)}`)
  } else {
    // 既没钱也没积分：念 token，单位随量级走（1234 → 1.2K，1.5e7 → 15.2M）。
    const t = providerTokensOf(provider)
    if (t.today > 0) parts.push(`今日${fmtTok(t.today)}tk`)
    if (t.total > 0) parts.push(`总${fmtTok(t.total)}tk`)
  }
  return parts
}

function badgeText(results, mode, currentProvider, maxChars = BADGE_BUDGET_CHARS, sort = SORT_DESC, sessionId) {
  const only = mode === MODE_CURRENT && currentProvider !== void 0 ? currentProvider : void 0
  // 动态供应商注册：DS 固定第一，其余按剩余量取前两个，再往后的折叠成「其他+N」。
  // 只显示「当前」时退回单家，不参与折叠。
  let ordered, otherCount = 0
  if (only !== void 0) {
    const r = results.find((x) => x.id === only)
    ordered = [{ id: only, ...badgePart(only, r) }]
  } else {
    const list = buildDisplayList(results, readRegistryOverrides())
    ordered = list.head.map((m) => {
      const part = badgePart(m.id, m.result)
      // 徽标片段用「短名+数值」，单位标签带在 subtitle 里由面板显示，胶囊保持精简。
      // 未设上限的段沿用 badgePart 的紧凑写法（「Agne∞」），
      // 否则 formatValue 会把它撑成「Agne已用 $0.00」，把后面那家挤出 24 字预算。
      const text = unlimitedOf(m.result) ? part.text : `${m.short}${formatValue(m, m.result).text}`
      return { id: m.id, ...part, text }
    })
    otherCount = list.others.length
  }
  if (ordered.length === 0) return '暂无用量'
  // 折叠组：末尾挂一个「其他+N」，点开面板看全部（面板里全列）。
  if (otherCount > 0) ordered.push({ id: '__others__', text: `其他+${otherCount}`, urgency: 99 })
  // 「仅当前」模式：余额后面还要挂上「上轮花了多少」和「今天这家一共花了多少」。
  // 装不下就少挂一个，优先保住上轮。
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
  // 「全部」模式：当前在用的那家后面先挂上「上轮 -0.031」，再拿剩下的空间塞别家。
  // 顺序很关键——先挂上轮再排其他供应商，否则挤不下时被裁掉的会是上轮，
  // 而用户要看的就是「这一轮花了多少」。
  if (only === void 0 && currentProvider !== undefined) {
    const lastTurn = lastTurnSpendOf(sessionId, currentProvider)
    if (lastTurn !== void 0) {
      ordered = ordered.map((part) =>
        part.id === currentProvider ? { ...part, text: `${part.text} -${fmtSpend(lastTurn)}` } : part)
    }
  }
  // 一个个往外套；哪一个**整段**装不下了，就不再硬塞它的半截数字，
  // 末尾改写省略号——「豆包7」这种看着像额度 7，比省略号更容易误读。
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
 * 徽标的颜色。
 *
 * 只有**全部**被显示的 provider 都见底才标红——徽标是整行，一个 provider 用尽
 * 不该把整行染红。按钱计费的 provider 余额 <= 0 视为见底。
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
 * 额度类（积分制）供应商：显示积分而不是百分比。
 *
 * 坑：这份名单以前是写死的，新接入的积分制供应商（minimax / 频道账号等）
 * 不进名单就会掉进下面的「百分比」分支——summaryOf 会把「3986.02 / 4000 积分」
 * 渲染成 `minimaxValue: 100`（一个光秃秃的 100），面板上看着像 100% 进度条。
 * 现在合并成 has()：先查名单，再查 registry 的单位判定（内建表 + 用户覆盖 +
 * 宿主 creditMultiplier 推断），新增供应商不用再改这里。
 */
const CREDIT_PROVIDERS = {
  has: (id) => CREDIT_BASE.has(id) || isCreditUnit(id),
}
const CREDIT_BASE = new Set(['workbuddy', 'qoder', 'doubao', 'codearts'])

/** 把积分取整显示，去掉没意义的小数尾巴。 */
function creditsOf(n) {
  if (typeof n !== 'number' || !Number.isFinite(n)) return 0
  // 用户要求：小数最多保留 3 位，多的截掉。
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
  // 金额保留两位（钱的最小单位是分），避免把 -0.1055 舍成 -0.106 改变数值；
  // 积分才用 3 位小数。
  return `${cur}${amount.toFixed(2)}`
}

/** 顶部摘要与明细用的完整显示名（用户意见：不要缩写、不要重复名字）。 */
const FULL_LABEL = {
  doubao: '豆包', trae: 'Trae', workbuddy: 'WorkBuddy', deepseek: 'DeepSeek',
  qoder: 'Qoder', minimax: 'MiniMax Code', zcode: 'ZCode', codearts: 'CodeArts',
}

/**
 * 一家的显示名。
 *
 * 优先级：结果自带 label（且**不等于** provider id）→ 注册表美化名 → id。
 *
 * 「不等于 id」这个判断是必需的：频道账号读取器只能拿到 provider id
 * （`trae` / `minimax` / `zcode`），它会把这个 id 当 label 传出来；直接采信就会
 * 在面板上显示成小写 `minimax`，而不是注册表里的「MiniMax Code」。
 */
function displayNameOf(id, result) {
  const fromResult = typeof result?.label === 'string' ? result.label : ''
  if (fromResult !== '' && fromResult !== id) return fromResult
  return FULL_LABEL[id] ?? BUILTIN_BY_ID_SAFE[id]?.label ?? id
}
const BUILTIN_BY_ID_SAFE = Object.fromEntries(BUILTIN.map((b) => [b.id, b]))

/**
 * 错误原因的显示：如果原因里已经包含供应商名，就不再重复加前缀。
 * 例如 reason='Trae 登录已过期' 时显示「Trae · 登录已过期」而不是「Trae · Trae 登录已过期」。
 */
function reasonText(id, reason) {
  const label = FULL_LABEL[id] ?? id
  const text = typeof reason === 'string' && reason !== '' ? reason : '不可用'
  if (text.startsWith(label)) {
    const rest = text.slice(label.length).replace(/^[:：\s]+/, '')
    return rest === '' ? label : rest
  }
  return text
}

/**
 * 把一个 provider 的结果展开成「一个账号一行」。
 *
 * 用户意见：信息不要截断、不同账号换行。所以这里一个账号返回一行，
 * 标题带账号名与关键数字，副标题只放补充信息（到期、说明），不做 slice。
 */
/**
 * 把「部分账号失败」的原因补成 muted 行。
 *
 * 为什么需要：`result.ok === true` 只代表**至少一个**账号查通了，其余账号失败
 * 的细节原本躺在 `warnings` 里没人渲染 —— 面板上就只剩成功的那些行，用户看到
 * 「Trae 有 251 积分」却不知道自己另一个号（Felix）已经登不上。这类静默丢失
 * 比直接报错更难查，所以失败账号必须各占一行、写清为什么。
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
  // 金额制：一个钱包一行。
  // 多账号时必须带上账号名，否则「TokenHub $0.00 / TokenHub $0.06」两行看不出是哪个号。
  // 未设上限的号（New-API 占位 1e8）remain 是 0，但**不是没钱**，
  // 之前会显示成「余额已用尽，需要充值」并标红，属于误告警。
  if (result.kind === 'balance') {
    const multi = accounts.length > 1
    return accounts.map((a) => {
      const balance = typeof a.remain === 'number' ? a.remain : 0
      const rawName = typeof a.name === 'string' ? a.name.trim() : ''
      // 合并账号时 name 已经是「TokenHub #1 / Token hub one #2」，
      // 再加一次 display 前缀会变成「TokenHub · TokenHub #1」。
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
  // 积分制：账号名 + 剩余积分；有总额时补「/ 总额」。
  //
  // 判定用「这条结果自己的形态」而不是 id 白名单：供应商清单是动态的
  // （频道账号来自宿主账号池），写死 id 的话上游加一家、或者用户新登录一家，
  // 就会被错判成额度制，显示成「剩 0%」而不是真实积分。unitOf 会先看
  // 账号自带的 unit、再看读取器声明的 kind，最后才退回形态推断。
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
  // token 制的账号（网关 / ZCode 免费号）：没有额度窗口，也没有积分。
  // 有模型数就报模型数，否则报剩余 token —— 不要落到下面按百分比渲染的
  // 分支（会显示成「剩 0%」并标红，看着像额度用光）。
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
  // 额度制（豆包）：接口给的是 usedAmount / totalAmount，按窗口列「剩多少 / 总额」，
  // 百分比只在没有额度数据时兜底。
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
 * 账号明细：给「账号芯片 → 弹出面板」用。
 *
 * 用户要求：点开能看到每个账号实际还剩多少（例如 T2、a1 各多少），
 * 所以这里按 provider 输出 keyValue 行，一个账号一组，不做截断。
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
  // 金额制：每个钱包一行。账号名优先（多号时 full 会让两行看起来一模一样）。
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
  // 积分制：账号名 → 剩余积分（有总额再补一句）。
  // 用 registry 的统一判定（内建表 + 用户覆盖 + 宿主 creditMultiplier 推断），
  // 否则新接入的积分制供应商（qoder 等）会掉进下面的百分比分支。
  if (unitOf({ id }, result) === 'credit' || CREDIT_PROVIDERS.has(id) || isCreditUnit(id)) {
    return {
      key: id,
      title: label,
      items: accounts.map((a) => {
        const remain = fmt3(a.remain)
        const total = creditsOf(a.total)
        const suffix = total > 0 ? ` / ${fmt3(total)}` : ''
        // 分池（基础 / 加购）各自剩多少：Qoder 这类有多笔额度的供应商，
        // 只给一个合计看不出「哪笔快用完了」。
        // 分池明细最多列 3 笔：Trae 一个号能有十来个「签到奖励」包，
        // 全列出来这一行会横到看不见总额。剩下的压成「+N」。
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
  // token 制的账号（网关 / ZCode 免费号）：没有积分也没有额度窗口。
  // 有模型数就报模型数，否则报剩余 token —— 不能落到最后那个百分比分支
  // （会显示「剩 0%」，看着像额度已耗尽）。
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
  // 额度制（豆包）：每个窗口一行「剩 / 总」，百分比只在没有额度数据时兜底。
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
 * 顶部四家的摘要绑定值。
 *
 * DeepSeek 给金额（metric），豆包给百分比（progress 0-100），
 * WorkBuddy / Trae 给积分（progress value=剩余积分、max=总额度）。
 * 查不到时统一给 muted + 说明，不留空白。
 */
export function summaryOf(id, result) {
  const full = FULL_LABEL[id] ?? id
  const bad = (why) => {
    if (id === 'deepseek') return { deepseekValue: '—', deepseekCaption: why, deepseekTone: 'muted' }
    // 查不到就一律显示「—」+ 原因，**不要**回落到 `Value: 0`。
    // 坑：0 会被 App 当成有效的进度值渲染（面板上是一条 0% 的红条），
    // 用户以为「这家额度用光了」，实际只是接口没数据（ZCode 免费号就是这样）。
    return { [`${id}Label`]: full, [`${id}Value`]: '—', [`${id}Caption`]: why, [`${id}Tone`]: 'muted' }
  }
  if (result === void 0 || result.ok !== true || !Array.isArray(result.accounts) || result.accounts.length === 0) {
    return bad(reasonText(id, result?.reason))
  }
  const accounts = result.accounts
  // 金额制：所有钱包合计。
  if (result.kind === 'balance') {
    // 全是「未设上限」的号：没有余额可合计，说清楚而不是显示 ¥0.00 + 标红。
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
  // token 计的账号（ZCode 免费号的额度本来就是 token）：
  // 只有一个 0 的余额，既不是积分也不是配额。显示「按 token 计」而不是
  // 落到百分比分支算出 0% 并标红 —— 那看着像「额度用光了」。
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
  // 积分制：直接显示剩余积分（不换成百分比，避免出现无意义的 2.46%）。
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
  // 百分比制（豆包）：进度条自己会显示百分比，label 只放名字，避免重复。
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
 * 把一个 provider 的结果转成面板绑定字段。
 *
 * 输出固定四个 key（percent / label / tone / detail），面板视图按 provider id
 * 拼出 `data.<id>Percent` 这样的绑定路径。失败时把原因写进 detail，进度条归零。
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
  // 按钱计费的 provider（DeepSeek）没有百分比：进度条画「余额健康度」，
  // <=0 见底、<10 元提醒、>=10 元算充足，文案写真实金额。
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
  // 明细里每个账号写成「名字 剩 X / Y」，用 · 分隔，一行装得下就装。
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


/** 面板设置动作的调试日志：写设置时把事件原样记一行，出问题能看出来。 */
function logPanelAction(tag, event) {
  try {
    const path = join(homedir(), '.dsh', 'dsh-go', 'dsh-go-usage-meter.debug.log')
    let text
    try { text = JSON.stringify(event).slice(0, 600) } catch { text = String(event) }
    appendFileSync(path, `${new Date().toISOString()} ${tag} ${text}\n`, { mode: 384 })
  } catch {}
}



/**
 * 工具名 → 供应商 id。
 * 生图工具背后的真实供应商取决于它的实现（imagegen 走 agnes/tokenhub/火山，
 * workbuddy_draw_* 走 WorkBuddy），这里按工具名归类，便于在用量里分开看。
 */
function toolProviderOf(name) {
  const n = String(name).toLowerCase()
  if (n.startsWith('workbuddy_draw')) return 'workbuddy'
  if (n.includes('imagegen') || n.includes('generate_image')) return 'imagegen'
  if (n.includes('generate_video')) return 'video'
  if (n.includes('search')) return 'search'
  return 'tool'
}

/**
 * 挂宿主的 llm/stream 钩子，自己采 token。
 *
 * 这是「不再依赖 dsh-cost-meter」的核心：cost-meter 也是挂这个钩子记账的，
 * 我们自己挂一份，就能算出自己的账。钩子在宿主里是监听器瀑布，只透传数据块、
 * 不改流协议，所以挂上去对正常对话没有任何影响。
 *
 * 拿不到钩子（老版本宿主没有这个事件，或权限不允许）时安静跳过——
 * 胶囊和面板的四家余额是另一条路（各自查上游），不受影响。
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
        let recorded = false
        for await (const chunk of source) {
          // usage 块在 finish 之前出现，接住它就能知道这次调用的真实用量。
          if (recorded === false && chunk?.type === 'usage' && chunk?.usage !== undefined) {
            recorded = true
            accountUsage(chunk.usage, model, sessionId, startedAtMs, provider)
          }
          yield chunk
        }
      })()
    }, { global: true })
    // 工具调用采集：生图/视频这类不走 llm/stream，只有 tool/result 事件。
    // 它们没有 token（响应里没有 usage），但调用次数是真实发生的，
    // 记一笔 calls 让「用过的都算进统计」，不会凭空消失在用量里。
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
    // 一次性迁移：从 cost-meter 老账本搬来金额制供应商的历史花费。
    // 积分制（WB/Trae/豆包）不搬钱，它们的积分在独立状态文件里。
    const imported = importFromLegacy()
    // 迁移历史账本里的回环地址（127.0.0.1）记录 → 归到真实渠道。
    try { migrateLoopbackProviders() } catch {}
    if (imported > 0) flushLedger()
    // 校正历史账本：非金额制供应商（qodercn/本地/自定义等）曾被误折算成 ¥，清零。
    const fixed = fixLegacyMoneyMixup()
    if (fixed > 0 || imported > 0) flushLedger()
    // 日级合计与供应商级合计可能被老账本导入拉歪：对齐一次，之后两边永远相等。
    const repaired = repairLedgerTotals()
    if (repaired > 0) flushLedger()
    // 汇率口径变了：老账本里的人民币金额按当前汇率重算一次（只跑一次）。
    // 积分「总」的起始基数：旧累计已被证明双计（WorkBuddy 2224 vs 真实 1053），
    // 无法反推逐日明细，用修复时刻的精确用量（Σ总额-剩余）接续一次。幂等。
    try { seedCreditBaseline() } catch {}
    const repriced = repriceLedger()
    if (repriced > 0) flushLedger()
    // 账号渠道（deepseek-account）历史上只记 token 不记钱，这里一次性补算。
    const backfilled = backfillAccountCosts()
    if (backfilled > 0) flushLedger()
    pruneLedger()
  } catch {
    // 挂不上就算了，静默降级。
  }
}


/**
 * Web 半身要用的全部读取/计算函数。
 *
 * badgeText / badgeTone / buildDisplayList 这些都是模块内私有函数，Web 端没有
 * 另一套实现——把它们**原样**交出去，是为了让 Web 胶囊和 dsh-go 原生胶囊
 * 用同一行代码算出同一个字符串（分档预算、`其他+N`、`上轮-0.011` 全部一致）。
 */
/**
 * Web 半身的「上轮」结算。
 *
 * 手机端由 dshGo 的 strip feed 驱动 checkpoint；Web 端没有 feed，
 * 于是 lastTurnSpendOf() 一直是空 —— 胶囊的「上轮-N」永远看不到。
 * 这里用 turnBoundary 投影当开关：回合打开时推基线，回合关闭时算差值并记到
 * 这一轮真正在用的那家头上。浏览器 5 秒轮询一次 /status，最迟 5 秒结算完。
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
    // 回合开始：把基线推到当下；上一轮已经结过账，这里差值≈0，不会重复计。
    if (prev === undefined || prev.open !== true) settleWebTurn(sessionId, provider, isCredit, true)
    return
  }
  if (prev !== undefined && prev.open === true) settleWebTurn(sessionId, provider, isCredit, false)
}

/**
 * 胶囊里「一家供应商」的完整一段：`DS¥7.72 上轮-0.011 今日0.02 总0.08`。
 *
 * 原生胶囊只给「当前那一家」挂上轮，Web 端要求每家都自带这四个数，
 * 所以这里不复用 badgeText 的拼装，改成逐家拼段再 join。
 */
function badgeSegmentOf(m, sessionId) {
  const part = badgePart(m.id, m.result)
  const seg = [part.text]
  const unit = m?.unit ?? ''
  // 四个数固定给全（没有就写 0），用户要的就是「每家都是这几段」。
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

/** 胶囊整串：当前模式只留当前那家；全部模式每家一段，用 · 隔开。 */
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

  // 原生模型选择器用的同一个服务：ctx.llm.listProviders()。
  // 存一份引用，fetchAll 里用它枚举「宿主 + 桥接插件」注册的全部 provider，
  // 这样新装插件自动出现，不必逐家写读取器。
  try {
    ctx.inject(['llm'], (llmCtx) => {
      llmRef = llmCtx.llm ?? null
    })
  } catch { /* 没有 llm 服务时只用文件/专用读取器 */ }

  /**
   * 拿宿主的账号池 + 连接服务。
   *
   * 这是「动态」的来源：账号池是 our-free-model 在 apply 末尾
   * `ctx.provide("accountPool", pool)` 出来的，它知道**所有登录过的频道账号**，
   * 所以供应商清单不用再写死一张表 —— 上游加一家、用户加一个号，这里自动就有。
   *
   * 都不存在时（没装 our-free-model）就不注入，读取器会退回读本地账号文件。
   * 用可选注入（不写进 inject 数组、外面包 try）而不是硬依赖，避免把整个用量
   * 插件连带 our-free-model 的加载顺序绑死。
   */
  for (const service of ['accountPool', 'connection', 'webServer']) {
    try {
      ctx.inject([service], (svcCtx) => {
        hostCtxRef = { ...(hostCtxRef ?? {}), [service]: svcCtx[service] ?? svcCtx.get?.(service) }
      })
    } catch { /* 该服务不存在：读取器退回文件兜底 */ }
  }

  // 启动即读缓存：面板/胶囊立刻就有数据，不用等网络。
  // 缓存过期也没关系——它只是让 UI 先有东西显示，随后 tick() 会用新数据覆盖。
  const cached = readBalanceCache()
  if (cached !== null) lastGoodResults = cached

  // 后台预热：不等它，插件照常加载；加载完后把新数据写进缓存。
  // 第一次（没有缓存）时，面板要先等这一轮网络查完才有余额 —— 这是首屏唯一的等待。
  // 之后每次开面板都是 0 延迟（读缓存）。
  const warm = async () => {
    try {
      await fetchAll()
    } catch { /* 预热失败不影响插件 */ }
  }
  void warm()

  // Web GUI（桌面端页面）：把同一份数据挂成 HTTP 路由，浏览器半身去画。
  // dsh-go 原生那套 dshGo 贡献点在 Web 组合里不存在，所以两个半身互不干扰。
  mountWebApi(ctx, webDeps(ctx), ctx.logger)

  ctx.inject(['dshGo'], (ctx) => {
    // 输入框上方那一行：每 60 秒刷新一次，切到前台时也刷一次。
    ctx.dshGo.strip('meter', (scope, emit, caps) => {
      let stopped = false
      // 上一次真正发出去的内容。只有变了才发，免得每几秒重复一帧同样的字。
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
       * 模型切换要「立刻」反映到胶囊上。
       *
       * 余额是网络查来的，只能 60 秒一查；但「当前用哪家」是内存里的投影，
       * 读它不要钱。所以另开一个 3 秒的轻量同步：不联网，只重读投影和设置，
       * 有变化就重发一帧。切模型后最多 3 秒，胶囊就换成新的那家。
       */
      const sync = () => {
        if (stopped) return
        // 回合起止也在这里认：turnBoundary 是内存投影，轮询它不花钱。
        trackTurnCost(ctx, scope)
        const mode = readMode()
        const currentProvider = currentProviderOf(ctx, scope)
        // currentProvider 有时读不到（投影那一帧没有 modelSelection），
        // 这时**不要**用 undefined 覆盖上一次有效值——否则「当前是哪家」
        // 在 true/false 之间反复横跳，结算时拿到的是回退值 deepseek，
        // 上轮花费永远记不到正在用的那家头上（这就是「上轮一直没有」的根因）。
        const changed = mode !== lastGoodMode || currentProvider !== lastGoodProvider
        lastGoodMode = mode
        if (currentProvider !== void 0) {
          lastGoodProvider = currentProvider
          providerBySession.set(scope?.sessionId ?? '', currentProvider)
        }
        if (changed) {
          push(liveStrip.cached ?? lastGoodResults, mode, currentProvider)
          // 换到一家还没有缓存数据的供应商：顺手查一次，别让胶囊一直显示「--」。
          const cached = liveStrip.cached ?? []
          if (currentProvider !== undefined && !cached.some((r) => r.id === currentProvider)) void tick()
        }
      }
      const tick = async () => {
        let results
        try {
          results = await fetchAll()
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
      // 关键：新 feed 建立时**先同步 emit**，一个字符都不能空。
      //
      // 会话运行中 scope 会变（带上 turnId），bridge 按 scope 建新 feed、旧 feed
      // 30 秒后才回收；新 feed 如果只等网络（1 秒以上），这段空窗期 App 就没有
      // 这行数据 —— 用户看到的就是「任务中胶囊消失」。
      //
      // 所以：有缓存用缓存；没缓存也要发一个占位（缓存为空时 badgeText 会返回
      // 「暂无用量」，绝不会是空串，因为 sanitizeStrip 会把空串变成 null = 整行消失）。
      const mode0 = readMode()
      const current0 = currentProviderOf(ctx, scope)
      lastGoodMode = mode0
      if (current0 !== void 0) {
        lastGoodProvider = current0
        providerBySession.set(scope?.sessionId ?? '', current0)
      }
      liveStrip.emit = emit
      liveStrip.cached = lastGoodResults
      // 面板：立刻用缓存出一帧（0 延迟），网络刷新在后面慢慢跑。
      // 之前是 void tick() 之前什么都不发，用户要干等十几秒才看到内容。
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

    // 「任务中胶囊消失」的第二条通道：micro。
    //
    // strip 这行在会话运行中会被 App 的工具胶囊挤掉（scope 带 turnId 时布局切换），
    // 而 micro 是 v1.2 的数据通道，不受那套布局影响。这里把同样的内容另发一份，
    // App 侧能读到就多一层保障；读不到也不影响 strip。
    //
    // micro 的值只能是 { text?, progress? }，text 上限 240 字符（这里远小于）。
    try {
      ctx.dshGo.micro('meterLive', {
        data: (scope, emit) => {
          let stopped = false
          const push = () => {
            if (stopped) return
            const mode = readMode()
            const current = currentProviderOf(ctx, scope)
            const text = badgeText(lastGoodResults, mode, current, stripBudget(), readSort(), scope?.sessionId)
            // micro 的 text 允许更长，这里给「胶囊文字 + 更新时间」便于用户判断新鲜度。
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
      // micro 是可选能力：旧版 App / 未协商时直接跳过，绝不影响插件其余部分。
      try { ctx.logger?.warn?.(`micro 通道不可用：${String(error?.message ?? error)}`) } catch {}
    }

    // 详情面板：动态 list + 收纳，而不是把每个 provider 平铺成固定行。
    //
    // 手机屏幕小，provider 会越加越多（自定义可无限加），所以：
    //   - 用一个 list 组件，行数由 data.rows 数组决定（view 仍是静态树，只是
    //     items 整个绑定到数组）—— 加多少 provider 都不会让 view 变长。
    //   - 默认「精简」：查不到/没配的 provider 不进列表，只在一行 footer 里报个数，
    //     想看就点「展开不可用」。
    //   - 分组用 list 里的 muted 行表示（DeepSeek 官方 / 外部 / 自定义），
    //     不用 divider 组件（检查器不认）。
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
          // 顶部三格（同 Web 端 hero）：今日金额/积分/token，小字带本月累计。
          {
            const ut = usageTotals()
            const sym = process?.env?.DSH_CURRENCY_SYMBOL ?? '¥'
            patch.heroMoneyLabel = '今日金额'
            patch.heroMoneyValue = money(ut.money?.today ?? 0, sym)
            patch.heroCreditLabel = '今日积分'
            patch.heroCreditValue = String(ut.credits?.today ?? 0)
            patch.heroTokenLabel = '今日 token'
            patch.heroTokenValue = fmtTok(ut.tokens?.today ?? 0)
            // 本月 / 累计 各自放进自己那张卡的小字（metric.caption），
            // 不再单独占一行 —— 原来的 heroSub 一长串和卡片是重复信息。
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
          //
          // ⚠ external 是**动态**的：结果里除 deepseek 与 custom:* 之外的每一家。
          // 旧版写死 `['workbuddy']`，于是「配置」标签页那排列表永远只有一家，
          // trae / minimax / zcode / qoder 全都不会出现 —— 用户看到的是
          // 「面板只认得 WorkBuddy」，跟他实际登录了几家无关。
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

          // 宽松查找 token 用量：配置 id 和账本 id 往往对不上
          // （配置是 custom-token-hub-one#2，账本是 custom-tokenhub；
          //   配置可能带 #1#2 多账号后缀）。按优先级依次尝试：
          //   1) 精确匹配  2) 去掉 #N  3) 按供应商特征词归类
          const tokenByProvider = {}
          const tokenInfoByProvider = {}
          // 供应商「大类」判定：同一个网关的多个配置项（多账号/多个键名）
          // 都属于同一家，token 要合并统计。
          const providerFamily = (id) => {
            const k = String(id).replace(/^(llm:|custom:)/u, '').replace(/#\d+$/u, '').toLowerCase()
            if (k.includes('tokenhub') || k.includes('token-hub')) return 'tokenhub'
            if (k.includes('agnes')) return 'agnes'
            if (k.includes('zcode') || k.includes('bigmodel')) return 'zcode'
            if (k.includes('qianwen') || k.includes('maas')) return 'qianwen'
            if (k.includes('ark') || k.includes('volces')) return 'ark'
            return k
          }
          // 按大类汇总 token（把 tokenByProvider 里的所有同族键加起来）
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
          // 各供应商 token 总量（按 provider id），供卡片副标题显示。
          // 账本里的 id 与显示列表的 id 可能不同（deepseek-account vs deepseek、
          // custom vs llm:custom-tokenhub），这里做归一化合并，避免同一家算成两条。
          const tkStats = tokenStats()
          for (const p of tkStats.byProvider ?? []) {
            const raw = String(p.id)
            let key = raw.replace(/^(llm:|custom:)/u, '')
            tokenByProvider[key] = (tokenByProvider[key] ?? 0) + (p.total ?? 0)
            if (key !== raw && tokenByProvider[raw] === undefined) tokenByProvider[raw] = tokenByProvider[key]
            // 带单位口径的完整信息，卡片副标题按它决定显示积分/金额/token。
            // creditToday 只在这里累加一次：初始化成 0，否则第一轮就把同一个值加两遍（417 会变成 834）。
            const info = tokenInfoByProvider[key] ?? { total: 0, unit: p.unit, creditToday: 0, creditTotal: p.creditTotal }
            info.total = (info.total ?? 0) + (p.total ?? 0)
            if (p.unit === 'credit') info.unit = 'credit'
            if (typeof p.creditToday === 'number') info.creditToday = (info.creditToday ?? 0) + p.creditToday
            if (typeof p.creditTotal === 'number') info.creditTotal = p.creditTotal
            tokenInfoByProvider[key] = info
            if (key !== raw && tokenInfoByProvider[raw] === undefined) tokenInfoByProvider[raw] = info
          }
          const summary = {}
          // 每家各自的账号明细（视图里是固定绑定键）。
          //
          // ⚠ 必须按**结果里实际出现的每一家**发，不能只发 PROVIDER_ORDER。
          // 旧版只发写死的两家 + 自定义，于是 trae / minimax / zcode 这些
          // 动态发现的供应商虽然卡片画出来了，点开「账号明细」却永远是空的
          // —— accountsOf 从来没被调用过。
          patch.accounts = {}
          for (const r of results) {
            const id = String(r?.id ?? '')
            if (id === '') continue
            patch.accounts[id] = accountsOf(id, r)
            Object.assign(summary, summaryOf(id, r))
          }

          // ── 动态供应商清单（registry 驱动）：所有供应商 + 自定义统一进一个 list ──
          // DS 固定第一，其余按剩余量排序；Top3 画成「一家一卡」（沿用原卡片风格），
          // 其余折叠进「其他 N 家」（折叠下用 list 显示各家总余量）。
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
          // 固定 3 张卡槽位（DS 第一 + 剩余量前二）：view 是静态树，槽位固定、值走绑定。
          // 沿用原卡片风格：标题 subtitle+semibold、数值 metric、下面带花费行与账号明细。
          for (let i = 0; i < 4; i++) {
            const r = dynRows[i]
            const m = dyn.head[i]
            patch[`v${i}Name`] = r ? r.title : ''
            patch[`v${i}Value`] = r ? `${r.trailing}` : ''
            patch[`v${i}Unit`] = r ? r.subtitle : ''
            patch[`v${i}Tone`] = r ? r.tone : 'muted'
            patch[`v${i}Action`] = r ? r.action : ''
            // 折叠标签：名称 + 关键数值（余额/可用量）。
            // 副标题：今日用量 + 剩余 + token 总量，三层信息各自独立不打架。
            const pidKey = m ? String(m.id).replace(/^(llm:|custom:)/u, '').replace(/#\d+$/u, '') : ''
            const tkInfo = m ? (tokenInfoByProvider[pidKey] ?? tokenInfoByProvider[m.id]) : undefined
            // 账号明细表格：多账号各一行（账号名 | 余额），单账号也一致显示。
            const accs = Array.isArray(m?.result?.accounts) ? m.result.accounts : []
            if (accs.length > 0) {
              // 符号按**这一家自己的单位**决定：
              //   金额制 → ¥ / $（看 currency）
              //   积分制 → 不加货币符号（WorkBuddy/Trae 显示纯数字，或带「积分」）
              //   其他   → 不加
              // 之前统一用 currency 判断，导致积分也被加了 ¥。
              const unitOfM = m?.unit ?? ''
              const moneySymbol = accs[0]?.currency === 'USD' ? '$'
                : accs[0]?.currency === 'CNY' || !accs[0]?.currency ? '¥' : String(accs[0].currency)
              const valOf = (a) => accountCell(a, unitOfM, moneySymbol)
              // 账号表的列名与「其他」表格同一套口径：金额 / 积分 / 额度 / token / 模型。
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
            // 按这家自己的单位口径给副标题：
            //   credit → 今日积分 + 累计积分（有真积分就用真积分）
            //   money  → 今日金额
            //   token  → token 总量
            const subParts = []
            if (tkInfo?.unit === 'credit') {
              if (typeof tkInfo.creditToday === 'number') subParts.push(`今日 ${Math.round(tkInfo.creditToday)}`)
              if (typeof tkInfo.creditTotal === 'number') subParts.push(`总 ${Math.round(tkInfo.creditTotal)}`)
              // 今日/总 靠余额快照差值算；新接入的供应商（minimax）第一次查询时
              // 没有历史快照，两个都是 null —— 副标题就只剩 token，用户看不出
              // 「这家到底花了多少」。这时用 cycle（Σ总额-剩余）当「总」。
              // 只报「今日 / 总」两个口径，不引入第三种说法。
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
              // 花费行（按单位：¥ / 积分 / token）。账号明细不在这里发：
              // 它由 panel.js 的「点卡片行展开」逻辑独占写 v{i}Acc，避免两边互相覆盖。
              patch[`v${i}Spend`] = spendLineOf(m.id, m.unit)
            } else {
              patch[`v${i}Spend`] = ''
              patch[`v${i}Sub`] = ''
              patch[`v${i}Label`] = ''
            }
          }
          // 其余全部折叠进一个动态 list（数量可变，用绑定数组）；折叠下展示各家的「名称·总余量」。
          // 其他家：表格排版（动态列）。
          //   第 1 列固定「供应商」，其余列只在真有数据时出现：
          //   金额 / 积分 / token / 余额。
          const otherRowsData = dyn.others.map((m) => {
            const okey = String(m.id).replace(/^(llm:|custom:)/u, '').replace(/#\d+$/u, '')
            const oInfo = tokenInfoByProvider[okey] ?? tokenInfoByProvider[m.id]
            return providerCells(m, oInfo)
          })
          // 列顺序固定：供应商 → 类型 → 金额 → 积分 → 额度 → token → 模型
          // 某一列**所有家都没有数据**时整列不出现（避免整列「—」）。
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
          // 原来只给数字，手机上就孤零零一个「12」，看不出是什么。
          patch.vendorCount = `${dyn.all.length} 家供应商`

          // 自定义供应商：只有这些才进列表（固定四家已在上面画好，不重复列）。
          const rows = []
          const customVisible = customIds.filter((id) => showUnavailable || usable(byId(id)))
          for (const id of customVisible) rows.push(...rowsForProvider(id, byId(id)))
          patch.rows = rows

          // 页脚统计用**动态**清单（dyn.all），不是写死的 PROVIDER_ORDER。
          // 以前写 `PROVIDER_ORDER.length` 是 2（内置 workbuddy/deepseek），
          // 面板明明列了 trae / minimax / zcode 好几家，页脚却说「1 / 2 家正常」。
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
          try { results = await fetchAll() } catch { results = [] }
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

    // 详情面板：view v2（panel.js 里的芯片分栏 / 表单），
    // 余额查询、显示设置、分组列表这套已验证的逻辑原样作为 legacy 传进去复用。
    const panelKit = createPanel(ctx, legacyPanel, {
      readMode, readSort, readShowUnavailable, readStripDetail,
    })
    ctx.dshGo.panel('usage', panelKit)

    // 回合脚注：会话**运行中** strip 会被 App 的工具胶囊挤掉，这条脚注是备份通道。
    //
    // turn.note 挂在每个回合上（scope 带 turnId），App 在回合结尾渲染一行小字；
    // 它和输入框上方那行是两套布局，不会互相顶掉。用户运行中看脚注，空闲看胶囊。
    ctx.dshGo.turnNote('meterNote', (scope, emit) => {
      let stopped = false
      const tick = async () => {
        let results
        try {
          results = await fetchAll()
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
      // 回合尾注每回合建一次 —— 这就是最可靠的「这一轮跑完了」信号：
      // 它是按 turn 挂的，引擎和 App 都不会漏。顺便在这里结算本轮花费。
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
