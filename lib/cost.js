/**
 * 花费统计：数据来自**我们自己的账本**（collector.js 采集），
 * 不再读 dsh-cost-meter 的 ledger.json —— 那个插件卸载后我们就全空了。
 *
 * 这里只做汇总：按天/按月/按模型/按供应商，外加峰谷时段判断。
 * 全部包在 try/catch 里，任何异常都退化成 undefined，绝不让面板或胶囊崩掉。
 *
 * 自己的账本结构见 collector.js 顶部注释：
 *   days["2026-11-10"] = { costCny, calls, byProviderModel: { "provider:model": {...} }, bySession: {...} }
 */
import { readFileSync, writeFileSync, existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { readOwnLedger } from './collector.js'
import { unitForProvider, readOverridesSync, usdToCny } from './registry.js'
import { PEAK_WINDOWS, isMoneyProvider, isPeakAt } from './price.js'
const TZ = 'Asia/Shanghai'
// 插件自己的小状态文件：上一轮花费、当天积分消耗。放磁盘是为了重启后还在
// （内存里的 Map 一重启就没了，用户看到的就是「上轮花费不见了」）。
const STATE_PATH = () => join(homedir(), '.dsh', 'dsh-go', 'dsh-go-usage-meter.state.json')

function readState() {
  try {
    const parsed = JSON.parse(readFileSync(STATE_PATH(), 'utf8'))
    return parsed !== null && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

function writeState(patch) {
  try {
    const next = { ...readState(), ...patch }
    writeFileSync(STATE_PATH(), JSON.stringify(next), { mode: 384 })
    return true
  } catch {
    return false
  }
}

/**
 * 账本视图。返回的对象形如旧结构（days + config），让下面的汇总函数不用大改。
 *
 * config 里的 symbol / peakWindows 现在是**内置常量**，不再是外部配置——
 * 这样插件对 cost-meter 零依赖。
 */
export function readLedger() {
  try {
    const book = readOwnLedger()
    if (book === undefined || book === null || typeof book.days !== 'object') return undefined
    return {
      days: book.days,
      // 内置：人民币 + 峰谷时段直接引用 price.js 的 PEAK_WINDOWS
      // （北京时间工作日 09–12、14–18，周末与法定节假日全天优惠价）。
      // 这里以前是写死的 01–04 / 06–10，跟真正算钱用的窗口不一致，
      // 面板会报「标准价时段 01:00–04:00」，与账单对不上。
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
 * 积分制供应商在某个模型上用掉多少积分。
 *
 * 积分是按「余额快照差值」算的，账本里只有整体数字，没有逐模型明细。
 * 所以按该模型占这家总 token 的比例分摊——只能算近似值，但比直接显示 0
 * 或者冒充金额要诚实得多。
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
  // 坑：原来用全局 allSums，把别家的 token 也算进分母 ——
  // 于是 minimax 的模型会分走 workbuddy 的积分，qoder 也会，
  // 相当于同一个积分池被多家重复分摊，每家的数字都偏小且互相牵连。
  // 积分的分母只能是「这家自己今天消耗的 token」。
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
 * WorkBuddy 模型积分倍率（来自 cordis.patch.yml 里 dsh-connect-workbuddy 的
 * regions.*.lastCatalog，上游 /catalog 下发的 `credits: "x0.11 credits"`）。
 *
 * 关键点：hy4free / hy3 / hy4flash-exp3 的倍率是 0 —— 限时免费，不扣积分。
 * 旧逻辑按 token 平摊把免费模型也算进分母，导致它们被摊到积分，是错的。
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
 * 已知供应商的显示名。**不决定有哪些供应商**——只决定「谁有更好看的名字」。
 * 未登记的 id 直接用它自己，保证新增供应商能正常显示。
 */
function knownLabels() {
  // 兜底表：宿主读不到时用（内置几家的名字来自它们自己的插件，不在 llm providers 里）
  const fallback = {
    workbuddy: 'WorkBuddy', trae: 'Trae', doubao: '豆包',
    deepseek: 'DeepSeek', 'deepseek-account': 'DeepSeek 账号',
    // 积分制供应商也要登记：花费页「按模型分组」会用它当分组标题，
    // 没登记的会显示成 `minimax` 这种内部 id。
    // qodercn 是账本里的历史写法（Qoder 中国版），不映射就会和 qoder 分成两行。
    qoder: 'Qoder', qodercn: 'Qoder', 'qoder-global': 'Qoder',
    minimax: 'MiniMax', zcode: 'ZCode', codearts: 'CodeArts',
    '127': '未识别', '127.0.0.1': '未识别', unknown: '未识别',
  }
  // 动态来源：cordis.patch.yml 里 llm-pi-ai.providers.*.displayName。
  // 用户在模型配置里改的名字会立刻反映到这里，不用改代码。
  const fromHost = hostProviderLabels()
  return { ...fallback, ...fromHost }
}

/**
 * 从宿主配置读供应商显示名。
 * { 'custom-tokenhub': 'TokenHub', 'custom-agnes': 'Agnes AI', ... }
 * 读不到就返回 {}，不影响兜底表。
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
 * 模型显示名补充说明。
 *
 * DeepSeek 官方文档明确：「模型名请使用 deepseek-flash」，
 * 它背后的实际版本是 DeepSeek-V4.1-Flash-1017。
 * 用户看到账本里只有 deepseek-flash 会疑惑「不是 4.1 吗」，
 * 这里补一句版本说明，不做改名（官方名就是 deepseek-flash）。
 */
function modelDisplayName(name) {
  const n = String(name ?? '')
  // 同一个底层模型在不同供应商上有不同写法，合并成一行统计：
  //   DeepSeek 官方叫 deepseek-flash（底层就是 DeepSeek-V4.1-Flash-1017）
  //   第三方/网关叫 deepseek-v4.1-flash 或带前缀 vanchin/deepseek-v4.1-flash
  // 官方文档明确这两者对应同一版本，价格表也一致，所以按同一个名字归一。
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
 * 按供应商汇总 token 用量（本月 + 总计），并给出「全部供应商合计」。
 *
 * 为什么要这个：很多网关（TokenHub / zcode / 各类免费模型）查不到余额，
 * 但它们真实产生了 token 消耗。金额算不出来，token 是实打实的，
 * 所以用 token 总量来体现这些供应商的用量。
 *
 * @returns {{ total:number, month:number, byProvider:Array<{id,label,month,total,calls}> }}
 */
export function tokenStats(at = new Date()) {
  const ledger = readLedger()
  if (ledger === void 0) return { total: 0, month: 0, byProvider: [] }
  const days = ledger?.days ?? {}
  const month = monthKey(at)

  // 已知供应商的显示名（好看用）；表里没有的用 id 本身，不会消失。
  const PROVIDER_LABEL = knownLabels()
  // reasoning 已经包含在 output 里（宿主口径），加进来会把 token 总量算多。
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
      // 归一化后再聚合：qoder / qodercn / qoder-global 是同一家的三种历史写法，
      // 不合并就会在「用量」页出现两行 Qoder（token 还各算各的）。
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
  // 给每家补上它自己的单位口径：
  //   money  → 折算人民币（DeepSeek 这类有官方价目表的）
  //   credit → 积分消耗（WorkBuddy / Trae，靠余额快照差值算）
  //   token  → 只能看 token（网关/免费通道，既没价格也没积分）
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
  const costOf = (record) => {
    const value = record?.costCny ?? record?.cost
    return typeof value === 'number' && Number.isFinite(value) ? value : 0
  }
  // 金额只认「金额制供应商」的条目：日级 costCny 是历史累加值，
  // 早期把账号渠道（deepseek-account）也折成了钱，直接用它当总额会多出一块。
  const rate = usdToCny()
  const entryMoney = (entry) => {
    const usd = Number(entry?.costUsd)
    if (Number.isFinite(usd)) return usd * rate
    const cny = Number(entry?.costCny)
    return Number.isFinite(cny) ? cny : 0
  }
  const moneyOf = (record) => {
    const entries = Object.entries(record?.byProviderModel ?? {})
    if (entries.length === 0) return costOf(record)
    let sum = 0
    for (const [key, entry] of entries) {
      const prov = String(key).includes(':') ? String(key).split(':')[0] : String(key)
      if (!isMoneyProvider(prov)) continue
      sum += entryMoney(entry)
    }
    return sum
  }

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
      // 按「模型 + 供应商」分组：同一模型在不同供应商上的消耗模式不一样
      // （有的扣钱、有的扣积分），混在一起看不出是谁在花钱。
      // provider 先归一化再当分组键：账本里 qoder 有 `qoder` / `qodercn` /
      // `qoder-global` 三种历史写法，不归一化会在「按模型分组」里
      // 变成「Qoder·17 积分」和「Qoder·3.0M tokens」两行（同名不同键）。
      const rawProvider = text.includes(':') ? text.split(':')[0] : ''
      const provider = normalizeProviderId(rawProvider)
      const groupKey = `${provider}\u0000${name}`
      const sum = monthModels.get(groupKey) ?? { cost: 0, calls: 0, provider, name, tokens: 0 }
      // 非金额制供应商不参与金额分摊（账号渠道只报 token）。
      sum.cost += unitForProvider(provider, overridesForUnits()) === 'money' ? entryMoney(entry) : 0
      sum.calls += typeof entry?.calls === 'number' ? entry.calls : 0
      // token 总量（输入+输出+缓存），积分制供应商用它表示「消耗了多少」。
      sum.tokens += (Number(entry?.input) || 0) + (Number(entry?.output) || 0)
        + (Number(entry?.cacheRead) || 0) + (Number(entry?.cacheWrite) || 0)
      monthModels.set(groupKey, sum)
    }
  }

  // 近 7 天（含今天），没有数据的那天记 0，图表才不会缺柱。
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
  // 按**模型**归组，组内按供应商分列。
  // 同一模型在不同供应商上的消耗模式不同（有的扣钱、有的扣积分），
  // 混成一个数字看不出是谁在花；每个供应商用它自己的单位显示。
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
      // 排序键：这栏现在只显示 token，就按 token 总量排。
      // 原来按 total（金额）排，而积分制/网关的 cost 恒为 0，
      // 实际退化成按调用次数排 —— 一堆 token 很少的模型排在几亿 token 的前面。
      const tokens = list.reduce((n, x) => n + (x.tokens || 0), 0)
      const lines = list
        .sort((a, b) => b.cost - a.cost || b.calls - a.calls)
        .map((sum) => {
          const who = PROVIDER_LABEL[sum.provider] ?? (sum.provider || 'DeepSeek')
          // 「按模型」这一栏只报 token —— 用户明确要求（2026-11-22）：
          // 「按模型那里只要 token 就行了，我看积分 token 混着的」。
          //
          // 之前这里按供应商单位混排：DeepSeek·¥22.17 与 WorkBuddy·15 积分 · 482M tokens
          // 挨在一起，同一列既有钱又有积分又有 token，没法横向比较，
          // 而且积分是「按 token 加权分摊」出来的估算值，不是账单真值。
          // 要积分/金额请看上面的「积分」「金额」两栏，那是按供应商聚合的真值。
          //
          // 一律纯 token，不做任何单位混排。
          return `${who}·${formatTokens(sum.tokens || 0)} tokens`
        })
      return { name, total, calls, tokens, lines }
    })
    .sort((a, b) => b.tokens - a.tokens || b.calls - a.calls)
    .slice(0, 5)

  // 峰谷：账本只记了窗口配置，没有逐小时花费，所以只报「窗口 + 现在是不是高峰」。
  const windows = Array.isArray(config.peakWindows) ? config.peakWindows : []
  // 用 isPeakAt 判断：它同时考虑工作日、周末与法定节假日。
  // 只看小时会在周六 10:00 报「在标准价时段内」，而实际是全天优惠价。
  const inPeak = config.peakEnabled === true && isPeakAt(at.getTime())
  // DeepSeek 的打折时段就是反过来的，这里统一写成「标准价时段」避免歧义。
  const peakText = windows.length === 0
    ? '没有配置峰谷时段'
    : windows.map((w) => `${String(w.start).padStart(2, '0')}:00–${String(w.end).padStart(2, '0')}:00`).join('、')
  const peakNote = config.peakEnabled === false
    ? '峰谷已关闭，全天同一价'
    : `标准价时段 ${peakText}，现在${inPeak ? '在标准价时段内' : '是优惠价时段'}`

  // 积分制供应商的今日 / 累计消耗（来自状态文件，不是账本的 costCny）。
  //
  // 坑：这里原来写死 ['workbuddy','trae','doubao'] 三家，而 qoder 从 2026-11
  // 接入后一直在真实消耗积分（今天 17），却因为不在名单里**整家从花费页消失**。
  // 新增供应商（minimax / 频道账号等）同样会被吞掉。
  //
  // 改成动态发现：
  //   1) 已知积分制（内建 + CREDIT_UNIT_PROVIDERS 判定 + 状态文件里出现过的键）
  //   2) 只保留真正有消耗记录的（hasToday / hasTotal / hasCycle 才 push）
  // 所以名单变长不会让花费页变脏，没有消耗的供应商照旧不出现。
  const creditBreakdown = []
  for (const id of creditProviderIds()) {
    const todayCredits = creditSpentToday(id, at)
    const totalCredits = creditSpentTotal(id)
    // 本轮已用（Σ 总额-剩余）是精确值，即使历史快照被清空也照样有数，
    // 所以它也要参与「这栏有没有内容」的判断，不能只看快照增量。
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
// 账本没有「按会话」的聚合计数，所以这一项由插件自己累计：
// 每次结算一轮，就把这一轮的差值加到当前会话头上。换会话自动分开计。
const sessionTotals = new Map()

export function addSessionCost(sessionId, delta) {
  if (typeof sessionId !== 'string' || sessionId === '') return
  if (!(delta > 0)) return
  sessionTotals.set(sessionId, (sessionTotals.get(sessionId) ?? 0) + delta)
}

// ──────────────────────────────────────────────────────────── 本会话积分
//
// 为什么要单开一份：账本 bySession 只累加 priced.cny，而积分制供应商
// （WorkBuddy / Trae / 豆包 / Qoder / MiniMax / ZCode / CodeArts）的 cny 恒为 0，
// 所以「本会话·积分」以前只能拿 stats.creditBreakdown[].today 顶替 ——
// 那是**今日全站**，切换会话永远同一个数，用户看到的就是「积分不对」。
// 这里按 (sessionId, provider) 累加轮次差值，落盘到 state.sessionCredit。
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
  // 优先读自建账本的 bySession（落盘，重启不丢）；
  // sessionTotals 是进程内 Map，只在账本还没记录时兜底。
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
// 账本的 byProviderModel 键是 `provider:model`（如 workbuddy:hy3、
// deepseek-account:deepseek-flash），这里按前缀归到面板里的四家。
const PROVIDER_PREFIX = {
  // 账号渠道的账本键是 `deepseek-account:…`，归到同一个 deepseek 名下，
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
    sum += typeof entry?.costCny === 'number' ? entry.costCny : 0
    calls += typeof entry?.calls === 'number' ? entry.calls : 0
  }
  return { cost: sum, calls }
}

/** 这家供应商累计花了多少（金额数字，所有天加起来）。 */
/**
 * 今日 / 本月 / 累计三个金额，全部从「日记录小计」加出来。
 *
 * 以前 todayCost 走 moneyOf（逐条 entry 判 isMoneyProvider），totalCost 走
 * rec.costCny，两套口径在账号渠道上会打架，出现「今日 3.34、累计 3.29」这种
 * 对不上的数。统一用 rec.costCny（backfill 之后它已经把账号渠道算进去了）。
 */
/**
 * 今日 / 本月 / 累计 三组总量：金额、积分、token。
 *
 * 用量页顶部原来只放「今日金额 + 本月 token」，看的人会以为今天只花了钱、
 * 或者今日只有金额没有积分/token。这里把三种量按同一个日子口径算齐，
 * 大字显示今日、小字带本月与累计。
 *
 * 口径与图表一致：金额 = rec.costCny，token = 该日 byProviderModel 的
 * input+output+cacheRead+cacheWrite，积分 = state.creditSpent[day] 里
 * 只属于积分制供应商的部分。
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
    let n = 0
    for (const [provKey, x] of Object.entries(v)) {
      if (typeof x !== 'number') continue
      const prov = normalizeProviderId(String(provKey).split(' ')[0].replace(/^(llm:)?custom-/u, 'custom-'))
      if (!isCreditUnit(prov) && !CREDIT_ONLY.has(prov)) continue
      n += x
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
    const cny = Number(days[key]?.costCny) || 0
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
 * 某一家供应商的 token 用量（今日 / 累计）。
 *
 * token 制供应商没有余额桶，胶囊和面板要显示「今日 / 总」时只能用账本里的
 * token 加起来。归属按 provider 前缀匹配（`llm:trae` 与 `trae` 算同一家）。
 */
export function providerTokensOf(providerId, at = new Date()) {
  const ledger = readLedger()
  const days = ledger?.days ?? {}
  const todayKey = dayKey(at)
  const target = String(providerId)
  const base = target.split(/[-:]/u)[0]
  const same = (pid) => {
    const p = String(pid)
    return p === target || p.split(/[-:]/u)[0] === base
  }
  let today = 0
  let total = 0
  for (const [key, rec] of Object.entries(days)) {
    let n = 0
    for (const [k, e] of Object.entries(rec?.byProviderModel ?? {})) {
      const pid = String(k).includes(":") ? String(k).split(":")[0] : String(k)
      if (!same(pid)) continue
      n += (Number(e?.input) || 0) + (Number(e?.output) || 0)
        + (Number(e?.cacheRead) || 0) + (Number(e?.cacheWrite) || 0)
    }
    total += n
    if (key === todayKey) today += n
  }
  return { today, total }
}

export function moneyTotals(at = new Date()) {
  const ledger = readLedger()
  const days = ledger?.days ?? {}
  const todayKey = dayKey(at)
  const monthKey = todayKey.slice(0, 7)
  let today = 0
  let month = 0
  let total = 0
  for (const [key, rec] of Object.entries(days)) {
    const cny = Number(rec?.costCny) || 0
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
      sum += typeof entry?.costCny === 'number' ? entry.costCny : 0
    }
  }
  return sum
}

// 上一轮花在哪家身上、花了多少（由插件结算时写入）。
//
// 关键：按 (sessionId, provider) 两维记录。每个会话的花费是独立的，
// 不能共用一个全局值——否则 A 会话跑完 DS，B 会话的胶囊也显示同样的
// 「上轮 -0.03」，用户就会看到「每个会话同一个供应商一模一样」。
const lastTurnBySessionProvider = new Map() // key: `${sessionId}\u0000${provider}`
// 旧格式数据（裸 provider 名，无会话）暂存区：第一次有会话来查时认领给它。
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
      // 旧格式（0.8.8 之前）的 key 是裸 provider 名，没记会话。
      // 先攒着，等第一次有会话来查时再「认领」给它——避免污染别的会话。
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
  // unit 决定胶囊/面板怎么念这一轮：金额制念钱、积分制念分、token 制念 token。
  const unit = isCreditUnit(provider) ? 'credit' : 'money'
  lastTurnBySessionProvider.set(key, { cost: delta, unit, at: Date.now() })
  persistLastTurn()
}

/**
 * 这一轮用掉多少 token（既没有钱、也没有积分的供应商用这个）。
 *
 * Trae / MiniMax / 各家 llm 供应商只回模型列表，没有余额桶可做差，
 * 所以「上一轮花了多少」只能用会话累计 token 的差值表示。
 */
export function recordTurnTokens(sessionId, provider, tokens) {
  if (!(tokens > 0)) return
  loadStateOnce()
  const key = `${sessionId ?? ''} ${provider}`
  lastTurnBySessionProvider.set(key, { tokens, unit: 'token', at: Date.now() })
  persistLastTurn()
}

/** 上一轮的完整记录：{cost, unit} 或 {tokens, unit:'token'}。 */
export function lastTurnOf(sessionId, provider) {
  loadStateOnce()
  const key = `${sessionId ?? ''} ${provider}`
  const entry = lastTurnBySessionProvider.get(key)
  if (entry === void 0) return entry
  // 0.20 之前写的记录只有 {cost,at}，没有 unit。按 provider 的类型补：
  // 不补的话积分制（CodeArts 这种）会被当成金额念成「上轮 ¥0.02」。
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
 *
 * 不过期：用户明确要求「一直显示就行，下一轮消耗时自然覆盖」。
 * 所以只要这个会话在这一家花过钱，就一直返回最近那次的值，
 * 直到下一次真正产生花费把它覆盖掉。
 *
 * 空表示这个会话还没在这一家花过钱。
 */
export function lastTurnSpendOf(sessionId, provider) {
  loadStateOnce()
  const key = `${sessionId ?? ''}\u0000${provider}`
  let entry = lastTurnBySessionProvider.get(key)
  // 旧格式数据还没被认领过：认领给第一个来查它的会话（通常是用户正在用的那个）。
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
  const costOf = (record) => {
    const value = record?.costCny ?? record?.cost
    return typeof value === 'number' && Number.isFinite(value) ? value : 0
  }
  // 金额只认「金额制供应商」的条目：日级 costCny 是历史累加值，
  // 早期把账号渠道（deepseek-account）也折成了钱，直接用它当总额会多出一块。
  const rate = usdToCny()
  const entryMoney = (entry) => {
    const usd = Number(entry?.costUsd)
    if (Number.isFinite(usd)) return usd * rate
    const cny = Number(entry?.costCny)
    return Number.isFinite(cny) ? cny : 0
  }
  const moneyOf = (record) => {
    const entries = Object.entries(record?.byProviderModel ?? {})
    if (entries.length === 0) return costOf(record)
    let sum = 0
    for (const [key, entry] of entries) {
      const prov = String(key).includes(':') ? String(key).split(':')[0] : String(key)
      if (!isMoneyProvider(prov)) continue
      sum += entryMoney(entry)
    }
    return sum
  }
  const labels = []
  const values = []
  const credits = []
  const tokens = []
  /**
   * 某天的**积分**消耗（状态文件）与 token 总量（账本）。
   *
   * 坑：creditSpent 里不只有积分制供应商——deepseek 的「余额下降」、自定义网关的
   * 额度变化也被记进同一个桶（用来算「本轮花了多少」）。直接全量求和会把
   * ¥0.66 的 DeepSeek 花费当成 0.66 积分加进积分曲线，图形看着有数但并不属于积分。
   * 所以按 provider 过滤，只累加 isCreditUnit() 判定为积分的。
   */
  const dayCredits = (key) => {
    loadStateOnce()
    const v = readState()?.creditSpent?.[key]
    if (!v || typeof v !== 'object') return 0
    let n = 0
    for (const [provKey, x] of Object.entries(v)) {
      if (typeof x !== 'number') continue
      const prov = normalizeProviderId(String(provKey).split('\u0000')[0].replace(/^(llm:)?custom-/u, 'custom-'))
      if (!isCreditUnit(prov) && !CREDIT_ONLY.has(prov)) continue
      n += x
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
    // 全部：按月聚合账本里出现过的所有月份（柱状图一行一个月，环状图看总量）。
    const months = new Map()
    for (const key of Object.keys(days).sort()) {
      const m = key.slice(0, 7)
      const acc = months.get(m) ?? { cost: 0, credits: 0, tokens: 0 }
      acc.cost += costOf(days[key]) || 0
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
      values.push(Math.round(costOf(days[key]) * 100) / 100)
      credits.push(Math.round(dayCredits(key) * 10) / 10)
      tokens.push(dayTokens(key))
    }
    title = `${y} 年 ${Number(m)} 月`
  } else {
    for (let i = 6; i >= 0; i -= 1) {
      const date = new Date(anchor.getTime() - i * 86_400_000)
      const key = dayKey(date)
      labels.push(key.slice(5).replace('-', '/'))
      values.push(Math.round(costOf(days[key]) * 100) / 100)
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
  // 周末/节假日是全天优惠，没有「几点转标准价」这回事：进度条给满，
  // 文案直说全天优惠（以前显示 15%，像是快到标准价了）。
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

/** 某一天的明细：费用、调用次数、输入/输出/缓存 token。 */
export function dayDetail(dateKey) {
  const ledger = readLedger()
  const record = ledger?.days?.[dateKey]
  if (record === void 0) return [['这一天还没有记录', '']]
  const cost = record?.costCny ?? record?.cost
  const tokens = (n) => {
    const value = typeof n === 'number' ? n : 0
    if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(2)}M`
    if (value >= 1_000) return `${(value / 1_000).toFixed(1)}K`
    return String(value)
  }
  return [
    ['花费', money(typeof cost === 'number' ? cost : 0)],
    ['调用', `${typeof record.calls === 'number' ? record.calls : 0} 次`],
    ['输入', `${tokens(record.input)} tokens`],
    ['输出', `${tokens(record.output)} tokens`],
    ['缓存命中', `${tokens(record.cacheRead)} tokens`],
  ]
}

// ---------------------------------------------------------------- 积分 / 额度消耗
//
// 账本里所有供应商都记人民币折算价（costCny），但 WorkBuddy / Trae / 豆包是
// **积分或额度制**——用户花的是积分，不是钱。直接显示 ¥ 会让人以为在扣钱。
//
// 积分消耗没法从账本推（账本只有 token 和折算价，没有积分汇率），只能靠
// 「余额快照相减」：每次查到余额就记一笔，同一家同一账户余额降了多少就是花了多少。
// 精度受查询频率限制（60 秒一次），但至少单位是对的。

/**
 * 记一次余额快照，返回这次观察到的消耗。
 *
 * `total` 是账号的额度包总额。它变化意味着「买了新包 / 老包过期」，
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
 *
 * 为什么以它为主：余额快照相减只能算「观察到的下降」，受采样频率、
 * 账号上下线、额度包过期影响，历史数据一旦记歪就再也纠不回来。
 * 而 `总额 - 剩余` 是上游直接给的、无需历史，**任何时刻都精确**。
 * 面板上的「本轮」用它，快照相减只保留给「上一轮/今日增量」。
 */
const BATCH_WINDOW_MS = 5_000

/**
 * 取「最近一批」快照。
 *
 * 一次轮询会把该供应商所有账号的键在**同一瞬间**写入，所以「最近一批」
 * 就等于当前真实在线的账号集合。这解决两个真实问题：
 *
 *   1. 旧版本用「昵称键」（`workbuddy\0YANG`）、新版本用「账号ID键」
 *      （`workbuddy\03fc0a…`）。两套键同时残留时直接求和会翻倍——
 *      实测 WorkBuddy 余额 246.41 被算成 493。
 *   2. 账号下线后旧键不会被删，直接求和会把已不在的账号也算进去。
 *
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
 * 这一家**本轮额度**已用多少 = Σ(总额 - 剩余)。
 * 上游直接给的精确值，不依赖历史。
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
 * 今天这家一共消耗了多少积分/额度（没有记录时返回 undefined）。
 *
 * 多账号供应商的快照按 `供应商::账号名` 分键存，消耗要**按前缀汇总**：
 * 只看精确键会漏掉分键的数据，只看前缀会重复算精确键。
 */
/**
 * 所有**可能有积分消耗**的供应商 id。
 *
 * 来源三处取并集，保证新接入的供应商不会因为写死名单而漏账：
 *   1. 状态文件 balances 里的键（历史上记过快照的，几乎等于「真用过的」）
 *   2. 状态文件 creditSpent 里的键（正在消耗的）
 *   3. isCreditUnit() 判定为积分的（内建表 / 用户覆盖 / 宿主 creditMultiplier）
 * 不包含裸 provider 后缀（键形如 `provider\0账号id`，取 \0 前的部分）。
 */
/** 明确按积分计、但宿主未必能推断出来的供应商（channel-pack 接入的）。 */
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
  if (!day || typeof day !== 'object') return undefined
  const prefix = `${provider}\u0000`
  let sum = 0
  let found = false
  for (const [key, value] of Object.entries(day)) {
    if (typeof value !== 'number') continue
    // 精确键（供应商级）和分键（供应商\0账号）都要算。
    // 两者可能同时存在（多账号供应商会同时写供应商级基线），
    // 但消耗只记在其中一个上，另一个只是基线快照 —— 累加不会重复。
    if (key === provider || key.startsWith(prefix)) { sum += value; found = true }
  }
  // 浮点累加会出 16.069999999999993 这种尾数，统一收敛到 2 位小数。
  return found ? Math.round(sum * 100) / 100 : undefined
}

/**
 * 这家一共消耗了多少积分/额度（状态文件里保留的天数累加）。
 * 和 providerCostTotal 对应：积分制供应商算不出人民币，只能按积分累计。
 */
export function creditSpentTotal(provider) {
  loadStateOnce()
  const state = readState()
  // 多账号分键也要汇总（见 creditSpentToday 的说明）
  const spent = state?.creditSpent ?? {}
  const prefix = `${provider}\u0000`
  let sum = 0
  for (const day of Object.values(spent)) {
    if (!day || typeof day !== 'object') continue
    for (const [key, value] of Object.entries(day)) {
      if (typeof value !== 'number') continue
      if (key === provider || key.startsWith(prefix)) sum += value
    }
  }
  // 起始基数：修复前的历史累计已被证明是错的（账号数变动时重复计费，
  // WorkBuddy 实际 1053 被记成 2224），无法反推逐日明细。
  // 这里用一个一次性基数把「总」接续到修复时刻的真实用量（Σ总额-剩余），
  // 之后再由准确的分键差值往上累加。
  const seed = Number(state?.creditSeed?.[provider])
  if (Number.isFinite(seed) && seed > 0) sum += seed
  else if (sum === 0) {
    // 既没有基数、也没有任何分键记录：这家根本算不出「累计消耗」
    // （Qoder 只给剩余额度，不给总额）。返回 undefined 让面板显示「—」，
    // 不要用 0 冒充「一次都没花」。
    return undefined
  }
  return sum
}

/**
 * 一次性写入积分起始基数。
 *
 * 用 `creditCycleUsed`（Σ 总额-剩余）作为基数——这是上游直接给的精确值，
 * 不需要任何历史。写入后「总」= 基数 + 修复后新累计，数字连续且正确。
 * 幂等：已有 `creditSeed` 就不再写，避免每次启动都往上加。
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
