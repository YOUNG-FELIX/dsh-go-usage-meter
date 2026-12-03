/**
 * 官方价格表 + 费用计算（自带，不读任何外部账本）。
 *
 * 价格单位一律是「美元 / 百万 token」，与官方定价页一致；DeepSeek 分峰谷两档。
 * 数值抄自 dsh-cost-meter 的价格表（它是从官方定价页同步来的），但这里是我们
 * 自己的一份独立副本——cost-meter 卸载后照样能算。
 *
 * 计费公式（与官方一致）：
 *   cost = (input * cacheMiss + output * output + cacheRead * cacheHit
 *           + cacheWrite * cacheWrite) / 1_000_000
 *
 * 桶语义（以宿主 dsh-token-meter / dsh-llm-deepseek 为准）：
 *   - input 与 cacheRead / cacheWrite **互斥**：input 只算未命中缓存的输入，
 *     三者相加不重复计费；
 *   - reasoning **包含在 output 里**（宿主 usageTokens 的注释就是
 *     "without double-counting reasoning output"，且 reasoningTokens ≤ outputTokens），
 *     所以绝不能拿 reasoning 再乘一遍 output 单价——那会把思考 token 收两次钱。
 */
import { unitForProvider, usdToCny } from './registry.js'

/**
 * 美元 → 人民币的展示汇率。
 *
 * 官方价目表给的是美元，面板按人民币显示。汇率不再写死：读覆盖文件里的
 * `usdToCny`（$DSH_HOME/dsh-go/dsh-go-usage-meter.registry.json），
 * 没有就用默认值。旧值 6.6728 是老插件自动抓的历史汇率，比实际账单少算约 5%。
 */
export const USD_TO_CNY = usdToCny()

/**
 * DeepSeek 峰谷时段（北京时间，单位：小时）。
 *
 * 官方口径（api-docs.deepseek.com/zh-cn/quick_start/pricing）：
 *   「北京时间**周一至周五**（不含中国法定节假日）9:00-12:00、14:00-18:00 为高峰时段；
 *    其余时段，包括**周末**及法定节假日全天均为空闲时段。」
 *
 * 旧值 [1-4, 6-10] 是错的（既不对时段、也没算周末），
 * 导致几乎所有调用都按空闲价（=高峰的一半）计算，金额被低估。
 */
export const PEAK_WINDOWS = [
  { start: 9, end: 12 },
  { start: 14, end: 18 },
]

/**
 * 中国法定节假日（只影响是否算高峰）。
 * 官方说明「不含法定节假日」，这里列出已知的 2026 年放假日；
 * 缺的节日按工作日算（略高估），比全部按空闲算（低估）更保守。
 */
const CN_HOLIDAYS_2026 = new Set([
  '2026-01-01', '2026-01-02', '2026-01-03',                       // 元旦
  '2026-02-15', '2026-02-16', '2026-02-17', '2026-02-18',
  '2026-02-19', '2026-02-20', '2026-02-21',                       // 春节
  '2026-04-04', '2026-04-05', '2026-04-06',                       // 清明
  '2026-05-01', '2026-05-02', '2026-05-03', '2026-05-04', '2026-05-05', // 劳动节
  '2026-06-19', '2026-06-20', '2026-06-21',                       // 端午
  '2026-09-25', '2026-09-26', '2026-09-27',                       // 中秋
  '2026-10-01', '2026-10-02', '2026-10-03', '2026-10-04',
  '2026-10-05', '2026-10-06', '2026-10-07',                       // 国庆
])

/**
 * 每个模型的价格。字段含义：
 *   cacheMiss  未命中缓存的输入（美元/百万 token）
 *   cacheHit   命中缓存的输入
 *   output     输出
 *   cacheWrite 写缓存（缺省时按 cacheHit 算）
 *   peak / offPeak 可选，峰谷两档；缺省用顶层那三个字段
 */
const PRICES = {
  'deepseek-v4-flash': {
    cacheHit: 0.003, cacheMiss: 0.15, output: 0.6,
    peak: { cacheHit: 0.006, cacheMiss: 0.3, output: 1.2 },
    offPeak: { cacheHit: 0.003, cacheMiss: 0.15, output: 0.6 },
  },
  'deepseek-v4-flash-vision-exp': {
    cacheHit: 0.003, cacheMiss: 0.15, output: 0.6,
    peak: { cacheHit: 0.006, cacheMiss: 0.3, output: 1.2 },
    offPeak: { cacheHit: 0.003, cacheMiss: 0.15, output: 0.6 },
  },
  'deepseek-v4.1-flash': {
    cacheHit: 0.003, cacheMiss: 0.15, output: 0.6,
    peak: { cacheHit: 0.006, cacheMiss: 0.3, output: 1.2 },
    offPeak: { cacheHit: 0.003, cacheMiss: 0.15, output: 0.6 },
  },
  'deepseek-flash': {
    cacheHit: 0.003, cacheMiss: 0.15, output: 0.6,
    peak: { cacheHit: 0.006, cacheMiss: 0.3, output: 1.2 },
    offPeak: { cacheHit: 0.003, cacheMiss: 0.15, output: 0.6 },
  },
  'deepseek-v4-pro': {
    cacheHit: 0.022, cacheMiss: 0.66, output: 1.98,
    peak: { cacheHit: 0.044, cacheMiss: 1.32, output: 3.96 },
    offPeak: { cacheHit: 0.022, cacheMiss: 0.66, output: 1.98 },
  },
  // 认不出的模型按 flash 价算：宁可小估也不要算出离谱的 0 或天价。
  default: {
    cacheHit: 0.003, cacheMiss: 0.15, output: 0.6,
    peak: { cacheHit: 0.006, cacheMiss: 0.3, output: 1.2 },
    offPeak: { cacheHit: 0.003, cacheMiss: 0.15, output: 0.6 },
  },
}

/** 北京时间的小时数（0-23）。 */
function beijingHour(atMs) {
  const text = new Date(atMs).toLocaleString('en-GB', {
    timeZone: 'Asia/Shanghai', hour: '2-digit', minute: '2-digit', hour12: false,
  })
  return Number(text.split(':')[0])
}

/** 这个时刻是否在标准价时段内。 */
export function isPeakAt(atMs) {
  // 周末与法定节假日全天都是空闲价。
  const d = new Date(atMs)
  const bj = new Date(d.getTime() + 8 * 3_600_000)   // 转成北京时间（UTC+8）
  const dow = bj.getUTCDay()                          // 0=周日 6=周六
  if (dow === 0 || dow === 6) return false
  const key = bj.toISOString().slice(0, 10)
  if (CN_HOLIDAYS_2026.has(key)) return false
  const hour = beijingHour(atMs)
  return PEAK_WINDOWS.some((w) => hour >= w.start && hour < w.end)
}

/** 取某个模型在某时刻该用的那档价格。 */
function tierFor(entry, atMs) {
  const peak = isPeakAt(atMs)
  const tier = peak ? entry?.peak : entry?.offPeak
  if (tier !== null && typeof tier === 'object') {
    return {
      cacheHit: num(tier.cacheHit, entry.cacheHit),
      cacheMiss: num(tier.cacheMiss, entry.cacheMiss),
      output: num(tier.output, entry.output),
      cacheWrite: num(tier.cacheWrite, entry.cacheWrite ?? entry.cacheHit),
    }
  }
  return {
    cacheHit: num(entry?.cacheHit, 0),
    cacheMiss: num(entry?.cacheMiss, 0),
    output: num(entry?.output, 0),
    cacheWrite: num(entry?.cacheWrite ?? entry?.cacheHit, 0),
  }
}

function num(value, fallback) {
  const n = Number(value)
  return Number.isFinite(n) && n >= 0 ? n : (Number.isFinite(Number(fallback)) ? Number(fallback) : 0)
}

/** 把模型名归一成价格表里的键（容忍带前缀、大小写、-official 后缀）。 */
export function normalizeModel(model) {
  const raw = String(model ?? '').toLowerCase().trim()
  if (raw === '') return 'default'
  if (Object.hasOwn(PRICES, raw)) return raw
  // 去掉 provider 前缀，如 workbuddy/deepseek-v4.1-flash
  const tail = raw.includes('/') ? raw.split('/').pop() : raw
  if (Object.hasOwn(PRICES, tail)) return tail
  // 去掉 -official / -preview 这类后缀再试
  const stripped = tail.replace(/-(official|preview|exp)$/g, '')
  if (Object.hasOwn(PRICES, stripped)) return stripped
  if (stripped.includes('v4-pro') || stripped.includes('v4pro')) return 'deepseek-v4-pro'
  if (stripped.includes('v4.1-flash') || stripped.includes('v41-flash')) return 'deepseek-v4.1-flash'
  if (stripped.includes('flash')) return 'deepseek-flash'
  return 'default'
}

/**
 * 算一次模型调用的花费。
 *
 * @param {string} model 模型名（容忍各种前缀写法）
 * @param {{input?:number,output?:number,cacheRead?:number,cacheWrite?:number,reasoning?:number}} usage
 * @param {number} atMs 请求发起时刻（决定峰谷档）
 * @returns {{usd:number, cny:number, peak:boolean, model:string}} 金额与所用档位
 */
export function computeCost(model, usage, atMs = Date.now()) {
  const key = normalizeModel(model)
  const entry = PRICES[key] ?? PRICES.default
  const tier = tierFor(entry, atMs)
  const count = (v) => {
    const n = Number(v)
    return Number.isFinite(n) && n > 0 ? n : 0
  }
  const input = count(usage?.input)
  const output = count(usage?.output)
  const cacheRead = count(usage?.cacheRead)
  const cacheWrite = count(usage?.cacheWrite)
  // 注意：reasoning 不单独计价，它已经在 output 里（见文件头说明）。
  const usd = (input * tier.cacheMiss
    + output * tier.output
    + cacheRead * tier.cacheHit
    + cacheWrite * tier.cacheWrite) / 1_000_000
  const safe = Number.isFinite(usd) && usd > 0 ? usd : 0
  // 每次按当前汇率换算（覆盖文件改了立即生效，不用重启）。
  return { usd: safe, cny: safe * usdToCny(), peak: isPeakAt(atMs), model: key }
}

/**
 * 只有「金额制」供应商按钱算——单位分类统一由 registry.js 决定，不再写死三家。
 * 未知 / 自定义供应商一律不是金额制（只记 token），避免把积分/配额误折算成人民币。
 */
export function isMoneyProvider(provider) {
  return unitForProvider(String(provider ?? '')) === 'money'
}
