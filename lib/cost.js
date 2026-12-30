/**
 * 花费统计：数据来自 collector.js 采集的自有账本（不读 dsh-cost-meter 的 ledger.json）。
 * 只做汇总：按天/月/模型/供应商 + 峰谷判断；全部 try/catch，异常退化为 undefined，不崩面板。
 * 账本结构：days["2026-11-10"] = { costCny, calls, byProviderModel: { "provider:model": {...} }, bySession: {...} }
 */
import { readFileSync, writeFileSync, existsSync, statSync, renameSync, mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { readOwnLedger } from './collector.js'
import { unitForProvider, readOverridesSync, usdToCny } from './registry.js'
import { PEAK_WINDOWS, isMoneyProvider, isPeakAt } from './price.js'
import { fmtTokens } from './shared.js'
const TZ = 'Asia/Shanghai'
// 插件小状态文件：上轮花费、当天积分。落盘以免重启丢失。
const STATE_PATH = () => join(homedir(), '.dsh', 'dsh-go', 'dsh-go-usage-meter.state.json')

// 内存状态缓存 + 批量原子写：
//   - 避免单次面板渲染同步 readFileSync 30+ 次；
//   - 检查文件 mtime/size，外部（或离线测试）改动文件时自动失效重读；
//   - batchDepth > 0 时合并多次 writeState，在 endStateBatch() 一次性原子落盘（tmp + rename）。
let _stateCache = null
let _stateStamp = ''
let _batchDepth = 0
let _batchDirty = false

function statStamp(p) {
  try {
    const st = statSync(p)
    return `${st.mtimeMs}:${st.size}`
  } catch {
    return ''
  }
}

function readState() {
  const p = STATE_PATH()
  if (_batchDepth > 0 && _stateCache !== null) return _stateCache
  const stamp = statStamp(p)
  if (_stateCache !== null && stamp === _stateStamp) return _stateCache
  try {
    const parsed = JSON.parse(readFileSync(p, 'utf8'))
    _stateCache = parsed !== null && typeof parsed === 'object' ? parsed : {}
  } catch {
    _stateCache = {}
  }
  _stateStamp = stamp
  return _stateCache
}

function flushStateNow() {
  if (_stateCache === null) return true
  try {
    const p = STATE_PATH()
    mkdirSync(dirname(p), { recursive: true })
    const tmp = `${p}.tmp`
    writeFileSync(tmp, JSON.stringify(_stateCache), { mode: 384 })
    renameSync(tmp, p)
    _stateStamp = statStamp(p)
    _batchDirty = false
    return true
  } catch {
    return false
  }
}

function writeState(patch) {
  const next = { ...readState(), ...patch }
  _stateCache = next
  if (_batchDepth > 0) {
    _batchDirty = true
    return true
  }
  return flushStateNow()
}

/** 合并同批次多次状态写入（如 recordSnapshots 遍历全部账号时只原子写盘 1 次）。 */
export function beginStateBatch() {
  _batchDepth += 1
}

export function endStateBatch() {
  if (_batchDepth > 0) _batchDepth -= 1
  if (_batchDepth === 0 && _batchDirty) flushStateNow()
}

/**
 * 账本视图，返回 { days, config } 形状，供下面的汇总函数使用。
 * config 的 symbol / peakWindows 是内置常量，对 cost-meter 零依赖。
 */
export function readLedger() {
  try {
    const book = readOwnLedger()
    if (book === undefined || book === null || typeof book.days !== 'object') return undefined
    return {
      days: book.days,
      // 人民币 + 峰谷时段引用 price.js 的 PEAK_WINDOWS：
      // 北京时间工作日 09–12、14–18，周末与法定节假日全天优惠价。
      config: {
        symbol: '¥',
        currency: 'CNY',
        peakEnabled: true,
        peakTimeZone: 'Asia/Shanghai',
        peakWindows: PEAK_WINDOWS.map((w) => ({ start: w.start, end: w.end })),
      },
    }
  } catch {
    return undefined
  }
}

/** 上海时区的 YYYY-MM-DD。 */
export function dayKey(at = new Date()) {
  return at.toLocaleDateString('en-CA', { timeZone: TZ })
}

function monthKey(at = new Date()) {
  return dayKey(at).slice(0, 7)
}

/** 金额：小的保留 2 位，大的不加小数点。 */
export function money(value, symbol = '¥') {
  const n = typeof value === 'number' && Number.isFinite(value) ? value : 0
  if (Math.abs(n) >= 1000) return `${symbol}${Math.round(n)}`
  return `${symbol}${n.toFixed(2)}`
}

/**
 * 积分制供应商某模型用掉多少积分。
 * 积分来自余额快照差值，账本只有整体数字，按该模型占本家总 token 比例分摊（近似值）。
 */
function creditForTokens(sum, allSums) {
  const today = creditSpentToday(sum.provider)
  if (typeof today !== 'number' || today <= 0) return 0
// 倍率 0 = 限时免费模型，不参与积分分摊。
  const mult = wbMultiplier(sum.name)
  if (mult === 0) return 0
  const weight = (x) => {
    const m = wbMultiplier(x.name)
    const w = m === undefined ? 1 : m
    return (x.tokens || 0) * w
  }
  // 分母**必须只在本供应商内**求和。
  // 用全局分母会让别家 token 摊走本家积分，每家都偏小且互相牵连。
  const sameProvider = (allSums || [sum]).filter((x) => x.provider === sum.provider)
  const denom = (sameProvider.length > 0 ? sameProvider : [sum]).reduce((n, x) => n + weight(x), 0)
  if (denom <= 0) return 0
  return today * (weight(sum) / denom)
}

/** 某家今天一共消耗多少 token（用来做分摊分母）。 */
function creditTokensOf(provider) {
  const ledger = readLedger()
  const record = ledger?.days?.[dayKey()]
  let total = 0
  for (const [key, entry] of Object.entries(record?.byProviderModel ?? {})) {
    if (!String(key).startsWith(`${provider}:`)) continue
    total += (Number(entry?.input) || 0) + (Number(entry?.output) || 0)
      + (Number(entry?.cacheRead) || 0) + (Number(entry?.cacheWrite) || 0)
  }
  return total
}



/**
 * WorkBuddy 模型积分倍率：来自 cordis.patch.yml 的 regions.*.lastCatalog，
 * 上游 /catalog 下发的 `credits: "x0.11 credits"`。
 * 注意：hy4free / hy3 / hy4flash-exp3 倍率为 0（限时免费，不扣积分），不计入分摊分母。
 */
function workbuddyMultipliers() {
  const out = {}
  try {
    const home = process.env.DSH_HOME || join(homedir(), '.dsh')
    const file = join(home, 'profiles', 'web', 'cordis.patch.yml')
    if (!existsSync(file)) return out
    const text = readFileSync(file, 'utf8')
    // 极简解析：找 lastCatalog 段里成对的 `id:` / `creditMultiplier:`
    let cur = null
    for (const raw of text.split('\n')) {
      const l = raw.replace(/\t/g, '  ')
      let m = l.match(/^\s*-\s+id:\s*([A-Za-z0-9._\/-]+)/u)
      if (m) { cur = m[1]; continue }
      m = l.match(/^\s*creditMultiplier:\s*([0-9]*\.?[0-9]+)/u)
      if (m && cur) { out[cur] = Number(m[1]); cur = null }
    }
  } catch {}
  return out
}
let _wbMultCache = null
/** provider id 归一化：只把**确定是同一家**的历史别名并掉，其它原样返回。 */
function normalizeProviderId(id) {
  const raw = String(id ?? '')
  if (raw === 'qodercn' || raw === 'qoder-global') return 'qoder'
  if (raw === 'trae-global') return 'trae'
  if (raw === 'deepseek-official') return 'deepseek'
  return raw
}

function wbMultiplier(model) {
  if (_wbMultCache === null) _wbMultCache = workbuddyMultipliers()
  return _wbMultCache[model]
}

/**
 * 已知供应商显示名，只影响「谁有更好看的名字」，不决定供应商列表。
 * 未登记的 id 原样返回，保证新增供应商正常显示。
 */
function knownLabels() {
  // 兜底表：宿主读不到时用（内置几家的名字来自各自插件，不在 llm providers 里）
  const fallback = {
    workbuddy: 'WorkBuddy', 'workbuddy-optimize': 'WorkBuddy 优化版',
    trae: 'Trae', 'trae-ofm': 'Trae', doubao: '豆包',
    deepseek: 'DeepSeek', 'deepseek-account': 'DeepSeek 账号',
    // 积分制供应商也要登记：花费页「按模型分组」用它当分组标题。
    // qodercn 是账本历史写法（Qoder 中国版），不映射会和 qoder 分两行。
    qoder: 'Qoder', qodercn: 'Qoder', 'qoder-global': 'Qoder',
    minimax: 'MiniMax', zcode: 'ZCode', codearts: 'CodeArts',
    'our-free-model': 'Our Free Model',
    '127': '未识别', '127.0.0.1': '未识别', unknown: '未识别',
  }
  // 动态来源：cordis.patch.yml 的 llm-pi-ai.providers.*.displayName（改配置即生效）。
  const fromHost = hostProviderLabels()
  return { ...fallback, ...fromHost }
}

/**
 * 从宿主配置读供应商显示名：{ 'custom-tokenhub': 'TokenHub', ... }，读不到返回 {}。
 */
let _hostLabelsCache = null
let _hostLabelsAt = 0
function hostProviderLabels() {
  const now = Date.now()
  if (_hostLabelsCache !== null && now - _hostLabelsAt < 30_000) return _hostLabelsCache
  const out = {}
  try {
    const home = process.env.DSH_HOME || join(homedir(), '.dsh')
    const file = join(home, 'profiles', 'web', 'cordis.patch.yml')
    if (!existsSync(file)) return (_hostLabelsCache = out)
    const text = readFileSync(file, 'utf8')
    let cur = null
    for (const raw of text.split('\n')) {
      const line = raw.replace(/\t/g, '  ')
      // provider 键：custom-xxx: （缩进 6 空格，在 providers 下）
      const key = line.match(/^\s{6}([A-Za-z0-9_-]+):\s*$/u)
      if (key !== null) { cur = key[1]; continue }
      if (cur === null) continue
      const dn = line.match(/^\s+displayName:\s*(.+?)\s*$/u)
      if (dn !== null) {
        const v = dn[1].replace(/^['"]|['"]$/gu, '')
        if (v !== '') out[cur] = v
        cur = null
      }
    }
  } catch { /* 读不到就用兜底 */ }
  _hostLabelsCache = out
  _hostLabelsAt = now
  return out
}


/**
 * 模型显示名补充说明（不改名，官方名就是 deepseek-flash）。
 * DeepSeek 官方文档：deepseek-flash 背后实际版本是 DeepSeek-V4.1-Flash-1017。
 */
function modelDisplayName(name) {
  const n = String(name ?? '')
  // 同一底层模型不同写法合并成一行：deepseek-flash / deepseek-v4.1-flash /
  // 带前缀 vanchin/deepseek-v4.1-flash，官方文档与价格表都按同一版本。
  const bare = n.includes('/') ? n.split('/').pop() : n
  if (bare === 'deepseek-flash' || bare === 'deepseek-v4.1-flash') return 'deepseek-v4.1-flash'
  // 其它带 -0813 / -0731 这类日期后缀的，去掉后缀归到主名字
  const noDate = bare.replace(/-\d{4}$/u, '')
  if (noDate === 'deepseek-v4-pro') return 'deepseek-v4-pro'
  if (noDate === 'deepseek-v4-flash') return 'deepseek-v4-flash'
  if (/^deepseek-v4-pro/i.test(bare)) return 'deepseek-v4-pro'
  return n
}

/** 大数字压成人看得懂的写法：1.2M / 34K。 */
function formatTokens(n) {
  const v = typeof n === 'number' && Number.isFinite(n) ? n : 0
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(1)}M`
  if (v >= 1_000) return `${Math.round(v / 1_000)}K`
  return String(Math.round(v))
}

/**
 * 金额口径（全插件唯一）：按条目重算——只认金额制供应商的条目，
 * 每条优先 costUsd × 当前汇率，没有 costUsd 才用条目自带 costCny。
 * 日级 costCny 是历史累加值（早期把非金额制供应商也折成了钱，还有汇率变迁），
 * 直接用会和逐条重算对不上；costStats / moneyTotals / usageTotals / chartData
 * 全部走这里，不许再各写一套。
 */
function entryMoneyOf(entry) {
  const usd = Number(entry?.costUsd)
  if (Number.isFinite(usd)) return usd * usdToCny()
  const cny = Number(entry?.costCny)
  return Number.isFinite(cny) ? cny : 0
}

/** 一天的金额合计（逐条重算口径）；一天没有任何条目时才退回日级历史值。 */
function dayMoneyOf(record) {
  const entries = Object.entries(record?.byProviderModel ?? {})
  if (entries.length === 0) {
    const value = record?.costCny ?? record?.cost
    return typeof value === 'number' && Number.isFinite(value) ? value : 0
  }
  let sum = 0
  for (const [key, entry] of entries) {
    const prov = String(key).includes(':') ? String(key).split(':')[0] : String(key)
    if (!isMoneyProvider(prov)) continue
    sum += entryMoneyOf(entry)
  }
  return sum
}

/**
 * 某家某天的积分消耗（creditSpent 的一天映射 → { found, sum }）。
 * 键有两种：裸键 `provider`（旧版本按账号数切键时期的历史值）与分键
 * `provider\0账号id`（现行写入口径，recordSnapshots 只写分键）。
 * 同一天里只要有分键就只认分键：裸键是同日旧账，直接相加会把同一笔消耗记两遍
 * （旧实现实测累计成真实值的 2.11 倍）；没有任何分键的纯历史日子才用裸键。
 */
function creditDayEntry(dayMap, provider) {
  if (!dayMap || typeof dayMap !== 'object') return { found: false, sum: 0 }
  const prefix = `${provider}\u0000`
  let bare = 0
  let sub = 0
  let hasBare = false
  let hasSub = false
  for (const [key, value] of Object.entries(dayMap)) {
    if (typeof value !== 'number') continue
    if (key === provider) { bare = value; hasBare = true }
    else if (key.startsWith(prefix)) { sub += value; hasSub = true }
  }
  if (hasSub) return { found: true, sum: sub }
  return { found: hasBare, sum: bare }
}

/**
 * 按供应商汇总 token 用量（本月 + 总计）及全部供应商合计。
 * 很多网关（TokenHub / zcode / 免费模型）查不到余额但真实消耗 token，
 * 金额算不出，用 token 总量体现用量。
 * @returns {{ total:number, month:number, byProvider:Array<{id,label,month,total,calls}> }}
 */
export function tokenStats(at = new Date()) {
  const ledger = readLedger()
  if (ledger === void 0) return { total: 0, month: 0, byProvider: [] }
  const days = ledger?.days ?? {}
  const month = monthKey(at)

  // 已知供应商显示名（好看用）；表里没有的用 id 本身。
  const PROVIDER_LABEL = knownLabels()
  // reasoning 已包含在 output 里（宿主口径），再加会把 token 总量算多。
  const tokensOf = (entry) =>
    (Number(entry?.input) || 0) + (Number(entry?.output) || 0)
    + (Number(entry?.cacheRead) || 0) + (Number(entry?.cacheWrite) || 0)

  const map = new Map()
  let allTotal = 0
  let allMonth = 0
  for (const [date, record] of Object.entries(days)) {
    const inMonth = date.startsWith(month)
    for (const [key, entry] of Object.entries(record?.byProviderModel ?? {})) {
      const text = String(key)
      // 归一化后再聚合：qoder / qodercn / qoder-global 是同一家的历史写法，
      // 不合并会在「用量」页出现两行 Qoder（token 各算各的）。
      const pid = normalizeProviderId(text.includes(':') ? text.split(':')[0] : text)
      const tk = tokensOf(entry)
      const calls = Number(entry?.calls) || 0
      const cur = map.get(pid) ?? { id: pid, label: PROVIDER_LABEL[pid] ?? pid, month: 0, total: 0, calls: 0 }
      cur.total += tk
      cur.calls += calls
      if (inMonth) cur.month += tk
      map.set(pid, cur)
      allTotal += tk
      if (inMonth) allMonth += tk
    }
  }
  // 给每家补单位口径：money 折人民币，
  // credit 走积分消耗（余额快照差值），token 只能看 token。
  for (const p of map.values()) {
    const unit = unitForProvider(p.id)
    p.unit = unit
    if (unit === 'credit') {
      const spentToday = creditSpentToday(p.id)
      const spentAll = creditSpentTotal(p.id)
      // 保留 1 位小数：浮点累加会出 261.69000000000005 这种尾数。
      p.creditToday = typeof spentToday === 'number' ? Math.round(spentToday * 10) / 10 : null
      p.creditTotal = typeof spentAll === 'number' ? Math.round(spentAll * 10) / 10 : null
    }
  }
  const byProvider = [...map.values()].sort((a, b) => b.month - a.month || b.total - a.total)
  return { total: allTotal, month: allMonth, byProvider }
}

/** 今天/本月/累计、近 7 天、本月模型 top5、峰谷。 */
export function costStats(at = new Date()) {
  const ledger = readLedger()
  if (ledger === void 0) return undefined
  const days = ledger?.days ?? {}
  const config = ledger?.config ?? {}
  const symbol = typeof config.symbol === 'string' && config.symbol !== '' ? config.symbol : '¥'
  const today = dayKey(at)
  const month = monthKey(at)
  // 金额口径统一走文件前部的 entryMoneyOf / dayMoneyOf（按条目重算）：
  // 日级 costCny 是历史累加值（早期把非金额制供应商也折成了钱），不再直接用。
  const entryMoney = entryMoneyOf
  const moneyOf = dayMoneyOf

  let monthTotal = 0
  let allTotal = 0
  const monthModels = new Map()
  for (const [date, record] of Object.entries(days)) {
    const cost = moneyOf(record)
    allTotal += cost
    if (!date.startsWith(month)) continue
    monthTotal += cost
    for (const [key, entry] of Object.entries(record?.byProviderModel ?? {})) {
      const text = String(key)
      const name = text.includes(':') ? text.split(':').slice(1).join(':') : text
      // 按「模型 + 供应商」分组：同一模型不同供应商消耗模式不同（扣钱/扣积分）。
      // provider 先归一化再当分组键，否则 qoder 三种写法会变成多行同名不同键。
      const rawProvider = text.includes(':') ? text.split(':')[0] : ''
      const provider = normalizeProviderId(rawProvider)
      const groupKey = `${provider}\u0000${name}`
      const sum = monthModels.get(groupKey) ?? { cost: 0, calls: 0, provider, name, tokens: 0 }
      // 非金额制供应商不参与金额分摊（账号渠道只报 token）。
      sum.cost += unitForProvider(provider, overridesForUnits()) === 'money' ? entryMoney(entry) : 0
      sum.calls += typeof entry?.calls === 'number' ? entry.calls : 0
      // token 总量（输入+输出+缓存），积分制供应商用它表示消耗。
      sum.tokens += (Number(entry?.input) || 0) + (Number(entry?.output) || 0)
        + (Number(entry?.cacheRead) || 0) + (Number(entry?.cacheWrite) || 0)
      monthModels.set(groupKey, sum)
    }
  }

  // 近 7 天（含今天），无数据记 0，图表才不会缺柱。
  const dayLabels = []
  const dayValues = []
  for (let i = 6; i >= 0; i -= 1) {
    const date = new Date(at.getTime() - i * 86_400_000)
    const key = dayKey(date)
    dayLabels.push(key.slice(5).replace('-', '/'))
    dayValues.push(Math.round(moneyOf(days[key]) * 100) / 100)
  }

  // 供应商显示名：workbuddy → WorkBuddy 这类。
  const PROVIDER_LABEL = knownLabels()
  // 按**模型**归组，组内按供应商分列：各供应商用自己单位显示。
  // 同时收集全部 (provider, model) 行，供积分分摊做全局分母。
  const allSums = [...monthModels.values()]
  const byModel = new Map()
  for (const sum of monthModels.values()) {
    const displayName = modelDisplayName(sum.name)
    const list = byModel.get(displayName) ?? []
    list.push(sum)
    byModel.set(displayName, list)
  }
  const models = [...byModel.entries()]
    .map(([name, list]) => {
      const total = list.reduce((n, x) => n + x.cost, 0)
      const calls = list.reduce((n, x) => n + x.calls, 0)
      // 排序键按 token 总量：
      // 积分制/网关 cost 恒为 0，按金额排会退化成按调用次数。
      const tokens = list.reduce((n, x) => n + (x.tokens || 0), 0)
      const lines = list
        .sort((a, b) => b.cost - a.cost || b.calls - a.calls)
        .map((sum) => {
          const who = PROVIDER_LABEL[sum.provider] ?? (sum.provider || 'DeepSeek')
          // 「按模型」这一栏只报纯 token，不做单位混排；
          // 金额/积分见上方按供应商聚合的两栏（真值，非分摊估算）。
          return `${who}·${formatTokens(sum.tokens || 0)} tokens`
        })
      return { name, total, calls, tokens, lines }
    })
    .sort((a, b) => b.tokens - a.tokens || b.calls - a.calls)
    .slice(0, 5)

  // 峰谷：账本只有窗口配置、没有逐小时花费，只报「窗口 + 现在是否高峰」。
  const windows = Array.isArray(config.peakWindows) ? config.peakWindows : []
  // 用 isPeakAt 判断：它同时考虑工作日、周末与法定节假日。
  // 只看小时会在周六 10:00 误报「在标准价时段内」。
  const inPeak = config.peakEnabled === true && isPeakAt(at.getTime())
  // DeepSeek 的打折时段就是反过来的，这里统一写成「标准价时段」避免歧义。
  const peakText = windows.length === 0
    ? '没有配置峰谷时段'
    : windows.map((w) => `${String(w.start).padStart(2, '0')}:00–${String(w.end).padStart(2, '0')}:00`).join('、')
  const peakNote = config.peakEnabled === false
    ? '峰谷已关闭，全天同一价'
    : `标准价时段 ${peakText}，现在${inPeak ? '在标准价时段内' : '是优惠价时段'}`

  // 积分制供应商的今日 / 累计消耗（来自状态文件，不是账本 costCny）。
  // 动态发现：已知积分制 + CREDIT_UNIT_PROVIDERS 判定 + 状态文件出现过的键；
  // 只保留真正有消耗记录的（hasToday / hasTotal / hasCycle 才 push）。
  const creditBreakdown = []
  for (const id of creditProviderIds()) {
    const todayCredits = creditSpentToday(id, at)
    const totalCredits = creditSpentTotal(id)
    // 本轮已用（Σ 总额-剩余）是精确值，历史快照清空也有数，
    // 所以也要参与「这栏有没有内容」的判断。
    const cycle = creditCycleUsed(id)
    const hasToday = (todayCredits ?? 0) > 0
    const hasTotal = totalCredits > 0
    const hasCycle = typeof cycle === 'number' && cycle > 0
    if (!hasToday && !hasTotal && !hasCycle) continue
    creditBreakdown.push({
      id,
      today: todayCredits ?? 0,
      total: totalCredits,
      ...(hasCycle ? { cycle } : {}),
    })
  }

  return {
    symbol,
    creditBreakdown,
    todayCost: money(moneyOf(days[today]), symbol),
    todayCalls: typeof days[today]?.calls === 'number' ? days[today].calls : 0,
    monthCost: money(monthTotal, symbol),
    totalCost: money(allTotal, symbol),
    dayLabels,
    dayValues,
    models,
    peakNote,
    updatedAt: today,
  }
}

// ---------------------------------------------------------------- 本会话花费
//
// 账本无「按会话」聚合，由插件自己累计：
// 每结算一轮把差值加到当前会话，换会话自动分开。
const sessionTotals = new Map()

export function addSessionCost(sessionId, delta) {
  if (typeof sessionId !== 'string' || sessionId === '') return
  if (!(delta > 0)) return
  sessionTotals.set(sessionId, (sessionTotals.get(sessionId) ?? 0) + delta)
}

// ──────────────────────────────────────────────────────────── 本会话积分
//
// 单开一份：账本 bySession 只累加 priced.cny，积分制供应商 cny 恒为 0，
// 用 stats.creditBreakdown[].today 顶替是今日全站，切会话永远同一个数。
// 这里按 (sessionId, provider) 累加轮次差值，落盘 state.sessionCredit。
const sessionCreditByKey = new Map() // key: `${sessionId}\u0000${provider}`

export function addSessionCredit(sessionId, provider, delta) {
  if (typeof sessionId !== 'string' || sessionId === '') return
  if (typeof provider !== 'string' || provider === '') return
  if (!(delta > 0)) return
  loadStateOnce()
  const key = `${sessionId}\u0000${provider}`
  sessionCreditByKey.set(key, (sessionCreditByKey.get(key) ?? 0) + delta)
  persistSessionCredit()
}

function persistSessionCredit() {
  const sessionCredit = {}
  for (const [key, value] of sessionCreditByKey) sessionCredit[key] = value
  writeState({ sessionCredit })
}

/** 本会话各供应商消耗的积分：[{id, credits}]，按多少降序。 */
export function sessionCreditsOf(sessionId) {
  if (typeof sessionId !== 'string' || sessionId === '') return []
  loadStateOnce()
  const prefix = `${sessionId}\u0000`
  const out = []
  for (const [key, value] of sessionCreditByKey) {
    if (!key.startsWith(prefix)) continue
    if (!(value > 0)) continue
    out.push({ id: key.slice(prefix.length), credits: value })
  }
  out.sort((a, b) => b.credits - a.credits)
  return out
}

export function sessionCreditsTotal(sessionId) {
  return sessionCreditsOf(sessionId).reduce((n, r) => n + r.credits, 0)
}

export function sessionCostOf(sessionId) {
  if (typeof sessionId !== 'string' || sessionId === '') return 0
  // 优先读账本 bySession（落盘不丢），否则用进程内 Map 兜底。
  const ledger = readLedger()
  let fromLedger = 0
  for (const record of Object.values(ledger?.days ?? {})) {
    const v = record?.bySession?.[sessionId]
    if (typeof v === 'number' && Number.isFinite(v)) fromLedger += v
  }
  return fromLedger > 0 ? fromLedger : (sessionTotals.get(sessionId) ?? 0)
}

// ---------------------------------------------------------------- 按供应商 + 图表
//
// 账本 byProviderModel 键是 `provider:model`（如 workbuddy:hy3），按前缀归到四家。
const PROVIDER_PREFIX = {
  // 账号渠道键是 `deepseek-account:…`，要归到 deepseek 名下，
  // 否则 providerCostToday/Total 永远算不到它（面板上就是「今日 — 总 0.00」）。
  deepseek: ['deepseek', 'deepseek-account'],
  doubao: ['doubao'],
  workbuddy: ['workbuddy'],
  trae: ['trae'],
}

function matchProvider(key) {
  const prefix = String(key).includes(':') ? String(key).split(':')[0] : String(key)
  for (const [id, list] of Object.entries(PROVIDER_PREFIX)) {
    if (list.includes(prefix) || list.includes(String(key))) return id
  }
  return undefined
}

/** 今天这家供应商花了多少（金额数字，不是字符串）。 */
export function providerCostToday(providerId, at = new Date()) {
  const ledger = readLedger()
  const record = ledger?.days?.[dayKey(at)]
  let sum = 0
  let calls = 0
  for (const [key, entry] of Object.entries(record?.byProviderModel ?? {})) {
    if (matchProvider(key) !== providerId) continue
    sum += entryMoneyOf(entry)
    calls += typeof entry?.calls === 'number' ? entry.calls : 0
  }
  return { cost: sum, calls }
}

/**
 * 今日 / 本月 / 累计三组总量：金额、积分、token。
 * 口径与图表一致：金额 = 按条目重算（dayMoneyOf）；token = 该日 byProviderModel 的
 * input+output+cacheRead+cacheWrite；积分 = state.creditSpent[day] 中属于积分制供应商的部分。
 * 三种量按同一天口径算齐：今日大字、本月与累计小字。
 */
export function usageTotals(at = new Date()) {
  const ledger = readLedger()
  const days = ledger?.days ?? {}
  loadStateOnce()
  const creditSpent = readState()?.creditSpent ?? {}
  const todayKey = dayKey(at)
  const monthKey = todayKey.slice(0, 7)

  const creditsOf = (key) => {
    const v = creditSpent?.[key]
    if (!v || typeof v !== 'object') return 0
    // 按供应商分组汇总：裸键与分键互斥（见 creditDayEntry），逐键全加会双计。
    let n = 0
    const names = new Set(Object.keys(v).map((k) => String(k).split('\u0000')[0]))
    for (const rawName of names) {
      const prov = normalizeProviderId(rawName.replace(/^(llm:)?custom-/u, 'custom-'))
      if (!isCreditUnit(prov) && !CREDIT_ONLY.has(prov)) continue
      n += creditDayEntry(v, rawName).sum
    }
    return n
  }
  const tokensOf = (key) => {
    const r = days[key]
    if (!r) return 0
    let n = 0
    for (const e of Object.values(r.byProviderModel ?? {})) {
      n += (Number(e?.input) || 0) + (Number(e?.output) || 0)
        + (Number(e?.cacheRead) || 0) + (Number(e?.cacheWrite) || 0)
    }
    return n
  }

  const money = { today: 0, month: 0, total: 0 }
  const credits = { today: 0, month: 0, total: 0 }
  const tokens = { today: 0, month: 0, total: 0 }
  // 积分可能落在没有账本记录的日子（只查余额没跑模型），所以键要取并集。
  const keys = new Set([...Object.keys(days), ...Object.keys(creditSpent ?? {})])
  for (const key of keys) {
    if (!/^\d{4}-\d{2}-\d{2}$/u.test(key)) continue
    const cny = dayMoneyOf(days[key])
    const cre = creditsOf(key)
    const tok = tokensOf(key)
    money.total += cny; credits.total += cre; tokens.total += tok
    if (key.slice(0, 7) === monthKey) { money.month += cny; credits.month += cre; tokens.month += tok }
    if (key === todayKey) { money.today += cny; credits.today += cre; tokens.today += tok }
  }
  const r2 = (n) => Math.round(n * 100) / 100
  return {
    money: { today: r2(money.today), month: r2(money.month), total: r2(money.total) },
    credits: { today: Math.round(credits.today), month: Math.round(credits.month), total: Math.round(credits.total) },
    tokens: { today: Math.round(tokens.today), month: Math.round(tokens.month), total: Math.round(tokens.total) },
  }
}

/**
 * 某供应商的 token 用量（今日 / 累计）。
 * token 制供应商无余额桶，只能把账本 token 累加；归属按 provider 前缀匹配（`llm:trae` 与 `trae` 同家）。
 */
export function providerTokensOf(providerId, at = new Date()) {
  const ledger = readLedger()
  const days = ledger?.days ?? {}
  const todayKey = dayKey(at)
  const clean = (x) => normalizeProviderId(String(x ?? '').replace(/^(llm:|custom:)+/u, '').replace(/#\d+$/u, ''))
  const target = clean(providerId)
  const same = (pid) => {
    const c = clean(pid)
    if (c === target) return true
    if (target === 'deepseek' && c === 'deepseek-account') return true
    if (target === 'deepseek-account' && c === 'deepseek') return true
    return false
  }
  let today = 0
  let total = 0
  for (const [key, rec] of Object.entries(days)) {
    let n = 0
    for (const [k, e] of Object.entries(rec?.byProviderModel ?? {})) {
      const pid = String(k).includes(':') ? String(k).split(':')[0] : String(k)
      if (!same(pid)) continue
      n += (Number(e?.input) || 0) + (Number(e?.output) || 0)
        + (Number(e?.cacheRead) || 0) + (Number(e?.cacheWrite) || 0)
    }
    total += n
    if (key === todayKey) today += n
  }
  return { today, total }
}

/** 今日 / 本月 / 累计金额：与 costStats 同一口径（dayMoneyOf 按条目重算），不读日级 costCny。 */
export function moneyTotals(at = new Date()) {
  const ledger = readLedger()
  const days = ledger?.days ?? {}
  const todayKey = dayKey(at)
  const monthKey = todayKey.slice(0, 7)
  let today = 0
  let month = 0
  let total = 0
  for (const [key, rec] of Object.entries(days)) {
    const cny = dayMoneyOf(rec)
    if (cny === 0) continue
    total += cny
    if (key.slice(0, 7) === monthKey) month += cny
    if (key === todayKey) today += cny
  }
  return {
    today: Math.round(today * 100) / 100,
    month: Math.round(month * 100) / 100,
    total: Math.round(total * 100) / 100,
  }
}

export function providerCostTotal(providerId) {
  const ledger = readLedger()
  const days = ledger?.days ?? {}
  let sum = 0
  for (const record of Object.values(days)) {
    for (const [key, entry] of Object.entries(record?.byProviderModel ?? {})) {
      if (matchProvider(key) !== providerId) continue
      sum += entryMoneyOf(entry)
    }
  }
  return sum
}

// 上一轮花在哪家、花了多少（结算时写入）。
//
// 按 (sessionId, provider) 两维记录，否则各会话的胶囊会显示同一个「上轮」值。
const lastTurnBySessionProvider = new Map() // key: `${sessionId}\u0000${provider}`
// 旧格式数据（裸 provider 名，无会话）暂存区：第一次有会话查时认领给它。
const legacyPending = new Map()
// 最近一次真的花掉钱的那家（全局兜底，仅在拿不到会话投影时用）。
let lastSpendProvider
// 状态文件读一次就够（同一个进程里后续以内存为准）。
let stateLoaded = false

function loadStateOnce() {
  if (stateLoaded) return
  stateLoaded = true
  const state = readState()
  if (state?.lastTurn !== null && typeof state?.lastTurn === 'object') {
    for (const [key, entry] of Object.entries(state.lastTurn)) {
      if (typeof entry?.cost !== 'number' || typeof entry?.at !== 'number') continue
      // 旧格式（0.8.8 前）的 key 是裸 provider 名、没记会话，
      // 先攒着，等第一次有会话查时认领给它，避免污染别的会话。
      if (!key.includes('\u0000')) legacyPending.set(key, { cost: entry.cost, at: entry.at })
      else lastTurnBySessionProvider.set(key, { cost: entry.cost, at: entry.at })
    }
  }
  if (typeof state?.lastSpendProvider === 'string') lastSpendProvider = state.lastSpendProvider
  if (state?.sessionCredit !== null && typeof state?.sessionCredit === 'object') {
    for (const [key, value] of Object.entries(state.sessionCredit)) {
      if (!key.includes('\u0000')) continue
      if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) continue
      sessionCreditByKey.set(key, value)
    }
  }
}

function persistLastTurn() {
  const lastTurn = {}
  for (const [key, entry] of lastTurnBySessionProvider) lastTurn[key] = entry
  writeState({ lastTurn, lastSpendProvider })
}

export function recordTurnSpend(sessionId, provider, delta) {
  if (!(delta > 0)) return
  loadStateOnce()
  lastSpendProvider = provider
  const key = `${sessionId ?? ''}\u0000${provider}`
  // unit 决定胶囊/面板怎么念这一轮：金额念钱、积分念分、token 念 token。
  const unit = isCreditUnit(provider) ? 'credit' : 'money'
  lastTurnBySessionProvider.set(key, { cost: delta, unit, at: Date.now() })
  persistLastTurn()
}

/**
 * 这一轮用掉多少 token（既没有钱、也没有积分的供应商用）。
 * Trae / MiniMax / 各家 llm 只回模型列表、无余额桶可做差，只能用会话累计 token 的差值表示。
 */
export function recordTurnTokens(sessionId, provider, tokens) {
  if (!(tokens > 0)) return
  loadStateOnce()
  const key = `${sessionId ?? ''}\u0000${provider}`
  lastTurnBySessionProvider.set(key, { tokens, unit: 'token', at: Date.now() })
  persistLastTurn()
}

/** 上一轮的完整记录：{cost, unit} 或 {tokens, unit:'token'}。 */
export function lastTurnOf(sessionId, provider) {
  loadStateOnce()
  const key = `${sessionId ?? ''}\u0000${provider}`
  const entry = lastTurnBySessionProvider.get(key)
  if (entry === void 0) return entry
  // 0.20 之前写的记录只有 {cost,at} 没有 unit。按 provider 的类型补：
  // 不补的话积分制（CodeArts）会被当成金额念成「上轮 ¥0.02」。
  if (entry.unit === void 0) entry.unit = isCreditUnit(provider) ? 'credit' : 'money'
  return entry
}

/** 最近一次花钱的那家（30 分钟内有效），用来兜底「当前在用哪家」。 */
export function lastSpendProviderOf() {
  loadStateOnce()
  if (lastSpendProvider === void 0) return undefined
  // 找到这个 provider 最近的一次记录（任意会话），判断是否在 30 分钟内。
  let latest = undefined
  for (const [key, entry] of lastTurnBySessionProvider) {
    if (!key.endsWith(`\u0000${lastSpendProvider}`)) continue
    if (latest === undefined || entry.at > latest.at) latest = entry
  }
  if (latest === void 0 || Date.now() - latest.at > 30 * 60_000) return undefined
  return lastSpendProvider
}

/**
 * 这一家「上一轮」花了多少（按会话查）。
 * 不过期：花过就一直返回最近那次，直到下一轮真正消耗把它覆盖。
 * 空表示这个会话还没在这一家花过钱。
 */
export function lastTurnSpendOf(sessionId, provider) {
  loadStateOnce()
  const key = `${sessionId ?? ''}\u0000${provider}`
  let entry = lastTurnBySessionProvider.get(key)
  // 旧格式数据还没被认领：认领给第一个来查它的会话
// （通常是用户正在用的那个）。
  if (entry === void 0 && legacyPending.has(provider)) {
    const legacy = legacyPending.get(provider)
    legacyPending.delete(provider)
    entry = legacy
    lastTurnBySessionProvider.set(key, legacy)
    persistLastTurn()
  }
  if (entry === void 0) return undefined
  return entry.cost
}

/**
 * 柱状图数据。
 * @param {'7d'|'month'} range
 * @param {Date} anchor 7 天模式的结束日 / 月模式的所属月
 */
export function chartData(range, anchor = new Date()) {
  const ledger = readLedger()
  const days = ledger?.days ?? {}
  // 金额口径与 costStats 完全一致（dayMoneyOf 按条目重算）。
  // 旧实现这里另备了一份 moneyOf 却没用上，三个分支全读日级 costCny 历史值。
  const moneyOf = dayMoneyOf
  const labels = []
  const values = []
  const credits = []
  const tokens = []
  /**
   * 某天的**积分**消耗（状态文件）与 token 总量（账本）。
   * 坑：creditSpent 里也混有 deepseek 余额下降、网关额度变化；直接全量求和会把
   * ¥0.66 当 0.66 积分加进曲线。按 provider 过滤，只累加 isCreditUnit() 判为积分的。
   */
  const dayCredits = (key) => {
    loadStateOnce()
    const v = readState()?.creditSpent?.[key]
    if (!v || typeof v !== 'object') return 0
    // 按供应商分组汇总：裸键与分键互斥（见 creditDayEntry），逐键全加会双计。
    let n = 0
    const names = new Set(Object.keys(v).map((k) => String(k).split('\u0000')[0]))
    for (const rawName of names) {
      const prov = normalizeProviderId(rawName.replace(/^(llm:)?custom-/u, 'custom-'))
      if (!isCreditUnit(prov) && !CREDIT_ONLY.has(prov)) continue
      n += creditDayEntry(v, rawName).sum
    }
    return n
  }
  const dayTokens = (key) => {
    const r = days[key]
    if (!r) return 0
    let n = 0
    for (const e of Object.values(r.byProviderModel ?? {})) {
      n += (Number(e?.input) || 0) + (Number(e?.output) || 0)
        + (Number(e?.cacheRead) || 0) + (Number(e?.cacheWrite) || 0)
    }
    return n
  }
  let title = ''
  if (range === 'all') {
    // 全部：按月聚合账本里出现过的所有月份
// （柱状图一行一个月，环状图看总量）。
    const months = new Map()
    for (const key of Object.keys(days).sort()) {
      const m = key.slice(0, 7)
      const acc = months.get(m) ?? { cost: 0, credits: 0, tokens: 0 }
      acc.cost += moneyOf(days[key])
      acc.credits += dayCredits(key)
      acc.tokens += dayTokens(key)
      months.set(m, acc)
    }
    for (const [m, acc] of [...months.entries()].sort()) {
      labels.push(m.slice(2))
      values.push(Math.round(acc.cost * 100) / 100)
      credits.push(Math.round(acc.credits * 10) / 10)
      tokens.push(acc.tokens)
    }
    title = '全部'
  } else if (range === 'month') {
    const month = dayKey(anchor).slice(0, 7)
    const [y, m] = month.split('-')
    const count = new Date(Number(y), Number(m), 0).getDate()
    for (let d = 1; d <= count; d += 1) {
      const key = `${month}-${String(d).padStart(2, '0')}`
      labels.push(String(d))
      values.push(Math.round(moneyOf(days[key]) * 100) / 100)
      credits.push(Math.round(dayCredits(key) * 10) / 10)
      tokens.push(dayTokens(key))
    }
    title = `${y} 年 ${Number(m)} 月`
  } else {
    for (let i = 6; i >= 0; i -= 1) {
      const date = new Date(anchor.getTime() - i * 86_400_000)
      const key = dayKey(date)
      labels.push(key.slice(5).replace('-', '/'))
      values.push(Math.round(moneyOf(days[key]) * 100) / 100)
      credits.push(Math.round(dayCredits(key) * 10) / 10)
      tokens.push(dayTokens(key))
    }
    const first = dayKey(new Date(anchor.getTime() - 6 * 86_400_000)).slice(5).replace('-', '/')
    const last = dayKey(anchor).slice(5).replace('-', '/')
    title = `${first} – ${last}`
  }
  const total = values.reduce((a, b) => a + b, 0)
  return { labels, values, credits, tokens, title, total }
}


/**
 * 峰谷状态：现在在标准价时段还是优惠价时段，这一段走了多少、还剩多久。
 * 账本只给了窗口配置（peakWindows，按小时），没有逐小时花费，所以只做时间进度。
 */
export function peakStatus(at = new Date()) {
  const ledger = readLedger()
  const config = ledger?.config ?? {}
  const enabled = config.peakEnabled !== false
  const windows = Array.isArray(config.peakWindows) ? config.peakWindows : []
  if (!enabled || windows.length === 0) {
    return { percent: 0, label: '峰谷', caption: '没有启用峰谷时段', tone: 'info', inPeak: false }
  }
  // 按分钟算，跨零点的窗口要拆成两段。
  const dayOf = (d) => Number(new Intl.DateTimeFormat('en-GB', { timeZone: TZ, hour: '2-digit', minute: '2-digit', hour12: false })
    .format(d).split(':').reduce((h, m) => Number(h) * 60 + Number(m), 0))
  const now = dayOf(at)
  const spans = []
  for (const w of windows) {
    const start = w.start * 60
    const end = w.end * 60
    if (end > start) spans.push([start, end])
    else {
      spans.push([start, 1440])
      spans.push([0, end])
    }
  }
  spans.sort((a, b) => a[0] - b[0])
  // 周末 / 法定节假日全天优惠价：即使落在窗口里也不算标准价。
  const peakNow = isPeakAt(at.getTime())
  const inside = peakNow ? spans.find(([s, e]) => now >= s && now < e) : undefined
  const fmt = (min) => {
    const m = ((min % 1440) + 1440) % 1440
    return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`
  }
  if (inside !== void 0) {
    const [s, e] = inside
    const percent = Math.max(0, Math.min(100, Math.round((now - s) / (e - s) * 100)))
    return {
      percent,
      label: '标准价时段',
      caption: `标准价到 ${fmt(e)} 结束，还剩 ${Math.max(0, e - now)} 分钟`,
      tone: 'warn',
      inPeak: true,
    }
  }
  const weekendNow = !peakNow && spans.some(([s, e]) => now >= s && now < e)
  const next = spans.find(([s]) => s > now) ?? spans[0]
  const nextStart = next[0] <= now ? next[0] + 1440 : next[0]
  const prevEnd = (spans.filter(([, e]) => e <= now).pop()?.[1]) ?? (spans[spans.length - 1][1] - 1440)
  // 周末/节假日是全天优惠，没有「几点转标准价」：进度条给满、直说全天优惠，
  // 以前显示 15%，像是快到标准价了。
  if (weekendNow) {
    return { percent: 100, label: '全天优惠价', caption: '周末/法定节假日，全天优惠价', tone: 'good', inPeak: false }
  }
  const percent = Math.max(0, Math.min(100, Math.round((now - prevEnd) / (nextStart - prevEnd) * 100)))
  return {
    percent,
    label: '优惠价时段',
    caption: `优惠价中，${fmt(nextStart)} 起转标准价（还有 ${nextStart - now} 分钟）`,
    tone: 'good',
    inPeak: false,
  }
}

/** 某一天的明细：费用（按条目统一口径）、积分、调用次数、输入/输出/缓存 token。 */
export function dayDetail(dateKey) {
  const ledger = readLedger()
  const record = ledger?.days?.[dateKey]
  loadStateOnce()
  const creditMap = readState()?.creditSpent?.[dateKey]
  let creditsDay = 0
  if (creditMap && typeof creditMap === 'object') {
    const names = new Set(Object.keys(creditMap).map((k) => String(k).split('\u0000')[0]))
    for (const rawName of names) {
      const prov = normalizeProviderId(rawName.replace(/^(llm:)?custom-/u, 'custom-'))
      if (!isCreditUnit(prov) && !CREDIT_ONLY.has(prov)) continue
      creditsDay += creditDayEntry(creditMap, rawName).sum
    }
  }
  if (record === void 0 && !(creditsDay > 0)) return [['这一天还没有记录', '']]
  const cost = record === void 0 ? 0 : dayMoneyOf(record)
  const rows = [
    ['金额花费', money(cost)],
  ]
  if (creditsDay > 0) rows.push(['积分消耗', `${Math.round(creditsDay * 10) / 10} 积分`])
  if (record !== void 0) {
    rows.push(
      ['调用', `${typeof record.calls === 'number' ? record.calls : 0} 次`],
      ['输入', `${fmtTokens(record.input)} tokens`],
      ['输出', `${fmtTokens(record.output)} tokens`],
      ['缓存命中', `${fmtTokens(record.cacheRead)} tokens`],
    )
  }
  return rows
}

/** 最近 N 天（默认 7 天）趋势数组：给原生 v2 metric.trend 迷你折线用。 */
export function recentTrends(daysCount = 7, at = new Date()) {
  const d = chartData('7d', at)
  const slice = (arr) => (Array.isArray(arr) ? arr.slice(-daysCount).map((n) => (Number.isFinite(Number(n)) ? Number(n) : 0)) : [])
  return {
    money: slice(d.values),
    credits: slice(d.credits),
    tokens: slice(d.tokens).map((n) => Math.round(n / 1000)),
  }
}

// ---------------------------------------------------------------- 积分 / 额度消耗
//
// 账本里所有供应商都记人民币折算价（costCny），但 WorkBuddy / Trae / 豆包是积分或额度制，
// 显示 ¥ 会让人以为在扣钱。积分无法从账本推（只有 token 和折算价，没有积分汇率），
// 只能靠「余额快照相减」：同一家同一账户余额降了多少就是花了多少；
// 精度受查询频率限制（60 秒一次）。

/**
 * 记一次余额快照，返回这次观察到的消耗。
 * `total` 是账号的额度包总额，它变化意味着「买了新包 / 老包过期」，
 * 这时候 remain 的跳变**不是用户消耗**，必须只重置基线、不记消耗。
 * 否则一个月度包到期，剩余额度掉一大截，会被记成一笔巨额消费。
 */
export function recordBalanceSnapshot(provider, remain, at = new Date(), total) {
  if (typeof remain !== 'number' || !Number.isFinite(remain)) return
  loadStateOnce()
  const day = dayKey(at)
  const state = readState()
  const snapshots = state?.balances ?? {}
  const prev = snapshots[provider]
  const spent = state?.creditSpent ?? {}
  const daySpent = spent?.[day] ?? {}
  let delta = 0
  // 只在**同一天**比较；跨天重置，不然昨天的余额会算成今天的花费。
  const sameDay = prev !== void 0 && prev?.day === day
  const totalChanged = sameDay
    && typeof total === 'number'
    && typeof prev?.total === 'number'
    && total !== prev.total
  if (sameDay && !totalChanged && typeof prev?.remain === 'number' && prev.remain > remain) {
    delta = prev.remain - remain
    daySpent[provider] = (typeof daySpent[provider] === 'number' ? daySpent[provider] : 0) + delta
  }
  const nextSnapshots = {
    ...snapshots,
    [provider]: {
      day,
      remain,
      // total 一起存：下次好判断是「用掉了」还是「包变了」
      ...(typeof total === 'number' ? { total } : {}),
      at: at.getTime(),
    },
  }
  const nextSpent = { ...spent, [day]: daySpent }
  // 只留最近 40 天的消耗记录，别让状态文件无限长。
  const days = Object.keys(nextSpent).sort().slice(-40)
  const trimmed = {}
  for (const d of days) trimmed[d] = nextSpent[d]
  writeState({ balances: nextSnapshots, creditSpent: trimmed })
  return delta
}

/**
 * 这一家**本轮额度**已用多少 = Σ(总额 - 剩余)。
 * 以它为主：余额快照相减受采样频率、上下线、额度包过期影响，记歪了无法纠正；
 * 而 `总额 - 剩余` 是上游直接给的、无需历史、任何时刻都精确。
 * 面板「本轮」用它，快照相减只保留给「上一轮/今日增量」。
 */
const BATCH_WINDOW_MS = 5_000

/**
 * 取「最近一批」快照：一次轮询把该供应商所有账号键在同一瞬间写入，
 * 「最近一批」就等于当前真实在线的账号集合。
 * 解决两问题：① 新旧键并存（昵称键 `workbuddy\0YANG` 与账号ID键 `workbuddy\03fc0a…`）
 * 直接求和翻倍，实测 WorkBuddy 余额 246.41 被算成 493；② 账号下线后旧键不删会被算进去。
 * 窗口取 5 秒：同一批写入的 at 只差几毫秒。
 */
function latestBatch(snapshots, provider) {
  const prefix = `${provider}\u0000`
  const rows = []
  for (const [key, snap] of Object.entries(snapshots ?? {})) {
    if (!key.startsWith(prefix)) continue
    const at = Number(snap?.at)
    if (!Number.isFinite(at)) continue
    rows.push({ key, snap, at })
  }
  if (rows.length === 0) return []
  const maxAt = Math.max(...rows.map((r) => r.at))
  return rows.filter((r) => r.at >= maxAt - BATCH_WINDOW_MS)
}

/**
 * 这一家**本轮额度**已用多少 = Σ(总额 - 剩余)。上游直接给的精确值，不依赖历史。
 */
export function creditCycleUsed(provider) {
  loadStateOnce()
  const batch = latestBatch(readState()?.balances ?? {}, provider)
  if (batch.length === 0) return undefined
  let used = 0
  let seen = false
  for (const { snap } of batch) {
    const remain = Number(snap?.remain)
    const total = Number(snap?.total)
    if (!Number.isFinite(remain) || !Number.isFinite(total) || total <= 0) continue
    seen = true
    used += Math.max(0, total - remain)
  }
  return seen ? Math.round(used * 100) / 100 : undefined
}

/**
 * 今天这家一共消耗多少积分/额度（没有记录时返回 undefined）。
 * 多账号快照按 `供应商\0账号id` 分键存；汇总口径见 creditDayEntry（裸键与分键互斥）。
 */
/**
 * 所有**可能有积分消耗**的供应商 id：balances 键 ∪ creditSpent 键 ∪ isCreditUnit() 判定，
 * 保证新接入供应商不会因写死名单漏账；键形如 `provider\0账号id`，取 \0 前的部分。
 */
const CREDIT_ONLY = new Set(['minimax', 'zcode', 'codearts'])

function creditProviderIds() {
  const ids = new Set(['workbuddy', 'trae', 'doubao', 'qoder', 'codearts'])
  try {
    const state = readState()
    for (const key of Object.keys(state?.creditSpent ?? {})) {
      // creditSpent 的第一层是日期，第二层才是 provider 键
      for (const provKey of Object.keys(state.creditSpent[key] ?? {})) {
        const prov = String(provKey).split('\u0000')[0]
        if (prov) ids.add(prov)
      }
    }
    for (const key of Object.keys(state?.balances ?? {})) {
      const prov = String(key).split('\u0000')[0]
      if (prov && !prov.startsWith('llm:') && !prov.startsWith('custom:')) ids.add(prov)
    }
  } catch { /* 读不到就只用内建名单 */ }
  // 再按单位判定补一遍：能拿到结果的供应商里，积分类的也加进来。
  const out = []
  for (const id of ids) {
    if (id === 'deepseek' || id === 'deepseek-account') continue
    if (isCreditUnit(id)) out.push(id)
  }
  return out
}

export function creditSpentToday(provider, at = new Date()) {
  loadStateOnce()
  const state = readState()
  const day = state?.creditSpent?.[dayKey(at)]
  // 裸键与分键互斥（见 creditDayEntry）：现行写入只写分键，裸键是旧版历史值，
  // 同日并存时直接相加会双计。旧注释称「消耗只记在其中一个上」并无写入口保证，已作废。
  const { found, sum } = creditDayEntry(day, provider)
  // 浮点累加会出 16.069999999999993 这种尾数，统一收敛到 2 位小数。
  return found ? Math.round(sum * 100) / 100 : undefined
}

/**
 * 这家一共消耗多少积分/额度（状态文件里保留的天数累加）。积分制供应商算不出人民币，只能按积分累计。
 */
export function creditSpentTotal(provider) {
  loadStateOnce()
  const state = readState()
  // 逐日按裸键/分键互斥口径汇总（见 creditDayEntry），不再逐键全加。
  const spent = state?.creditSpent ?? {}
  let sum = 0
  for (const day of Object.values(spent)) {
    sum += creditDayEntry(day, provider).sum
  }
  // 起始基数：修复前的历史累计已证明是错的
// （账号数变动时重复计费，WorkBuddy 实际 1053 被记成 2224）；
  // 无法反推逐日明细。用一次性基数接续到修复时刻真实用量（Σ总额-剩余），
// 之后按准确的分键差值累加。
  const seed = Number(state?.creditSeed?.[provider])
  if (Number.isFinite(seed) && seed > 0) sum += seed
  else if (sum === 0) {
    // 既没有基数、也没有任何分键记录：这家根本算不出「累计消耗」
// （Qoder 只给剩余额度，不给总额）。
    // 返回 undefined 让面板显示「—」，不要用 0 冒充「一次都没花」。
    return undefined
  }
  return sum
}

/**
 * 一次性写入积分起始基数。
 * 用 `creditCycleUsed`（Σ 总额-剩余）作为基数——上游直接给的精确值，不需要任何历史。
 * 写入后「总」= 基数 + 修复后新累计，数字连续且正确。幂等：已有 `creditSeed` 就不再写。
 */
export function seedCreditBaseline(providers = ['workbuddy', 'trae', 'doubao', 'qoder', 'minimax', 'codearts']) {
  loadStateOnce()
  const state = readState()
  if (state?.creditSeed !== undefined) return 0
  const seed = {}
  for (const id of providers) {
    const used = creditCycleUsed(id)
    if (typeof used === 'number' && used > 0) seed[id] = used
  }
  writeState({ creditSeed: seed })
  return Object.keys(seed).length
}

/** 这一家最近一次观察到的剩余量合计（给面板显示「余额」用）。 */
export function lastRemainOf(provider) {
  loadStateOnce()
  const snapshots = readState()?.balances ?? {}
  const batch = latestBatch(snapshots, provider)
  if (batch.length > 0) {
    let sum = 0
    let seen = false
    for (const { snap } of batch) {
      const remain = Number(snap?.remain)
      if (!Number.isFinite(remain)) continue
      seen = true
      sum += remain
    }
    if (seen) return Math.round(sum * 100) / 100
  }
  // 回落到裸 provider 键（老数据 / 单账号场景）
  const bare = snapshots[provider]
  if (bare !== undefined && Number.isFinite(Number(bare.remain))) return Number(bare.remain)
  return undefined
}

/**
 * 这家按「积分制」显示还是「金额制」显示。
 * 单位分类统一到 registry.js：内置积分/配额供应商 + 用户覆盖 + 未知 id 不误判。
 * 保留 .has(id) 接口（现有代码依赖它），但改成动态判定而非写死三家。
 */
export function overridesForUnits() {
  return readOverridesSync({ readFileSync }, join, homedir)
}

/** 精确判定：只有 unit=credit 或 quota 才算「非金额」；token 也不算钱。 */
export function isCreditUnit(id) {
  const u = unitForProvider(id, overridesForUnits())
  return u === 'credit' || u === 'quota'
}

export const CREDIT_UNIT_PROVIDERS = { has: (id) => isCreditUnit(id) }
