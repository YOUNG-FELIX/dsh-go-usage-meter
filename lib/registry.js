import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { fmtCredits, fmtTokens } from './shared.js'

/**
 * 动态供应商注册表：内置默认 + 自定义(custom:*)与运行时结果自动并入，
 * 排序/单位/显示全部数据驱动。
 *
 * 单位分类（决定余额与花费怎么算）：
 *   money  余额是钱（¥/$），花费按官方价目表折人民币
 *   credit 余额是积分（WB / Trae），花费按余额快照差值算
 *   quota  余额是配额百分比 / 窗口额度（豆包）
 *   token  以上都拿不到：只显示 token 用量，不折算成钱或积分
 */

/**
 * 已知供应商的显示元信息（显示名、单位、排序提示）。
 * 注意：这张表**不决定「有哪些供应商」**。
 * 真实清单每次刷新重读：账本里出现过的 provider + cordis.patch.yml 配置的 llm providers；
 * 表里没有的用 id 当名字，不丢。
 */
export const KNOWN = [
  { id: 'deepseek', label: 'DeepSeek', short: 'DS', unit: 'money', pinned: true, order: 0 },
  { id: 'workbuddy', label: 'WorkBuddy', short: 'WB', unit: 'credit', order: 10 },
  { id: 'workbuddy-optimize', label: 'WorkBuddy 优化版', short: 'WB', unit: 'credit', order: 12 },
  { id: 'trae', label: 'Trae', short: 'Trae', unit: 'credit', order: 20 },
  { id: 'trae-ofm', label: 'Trae', short: 'Trae', unit: 'credit', order: 22 },
  // Qoder 走积分制；插件 id 为 qoder / qoder-global，账本可能记 qodercn（归一化后命中）。
  { id: 'qoder', label: 'Qoder', short: 'Qd', unit: 'credit', order: 40 },
  { id: 'doubao', label: '豆包', short: '豆包', unit: 'quota', order: 30 },
  // 经 our-free-model 频道包登录的账号：积分由 channel-pack.js 直查各家账单接口。
  { id: 'minimax', label: 'MiniMax Code', short: 'MM', order: 50 },
  { id: 'zcode', label: 'ZCode', short: 'ZCode', order: 60 },
  // CodeArts（华为云）：积分由 codearts.js 直查（AK/SK 签名），同理不写死 unit（查不到显示模型数）。
  { id: 'codearts', label: 'CodeArts', short: 'CA', order: 70 },
]

/** 兼容旧名（别处可能引用 BUILTIN）。 */
export const BUILTIN = KNOWN

const BUILTIN_BY_ID = Object.fromEntries(BUILTIN.map((b) => [b.id, b]))

/** 注册表的持久化覆盖：用户可在配置里改 label / short / unit / order / pinned。 */
const OVERRIDE_FILE = 'dsh-go-usage-meter.registry.json'

/**
 * 判定一条查询结果的单位类别（优先用注册表覆盖，其次按结果形态推断）。
 * 关键：拿不到余额/积分/百分比时返回 'token'，避免把 token 折算成钱或积分。
 */
export function unitOf(meta, result) {
  if (meta && typeof meta.unit === 'string' && ['money', 'credit', 'quota', 'token'].includes(meta.unit)) {
    return meta.unit
  }
  if (result === undefined || result === null || result.ok !== true) return 'token'
  if (result.kind === 'balance') return 'money'
  // 自定义/百分比接口明确声明 kind='percent' → 配额，不要误判成 token。
  if (result.kind === 'percent') return 'quota'
  const accounts = Array.isArray(result.accounts) ? result.accounts : []
  if (accounts.length === 0) return 'token'
  // 账号自声明单位优先（读取器标 unit:'token' 表示额度本就按 token 计，如 ZCode 免费号）。
  if (accounts.every((x) => x?.unit === 'token')) return 'token'
  // kind='credit' → 积分。MiniMax 无 total/expiresAt，靠形态推断会误判 token，余额 4246 被藏。
  if (result.kind === 'credit') return 'credit'
  const a = accounts[0]
  // 有 total/remain 且是「积分制」供应商 → credit；否则按配额。
  if (typeof a.remain === 'number' && (typeof a.total === 'number' && a.total > 0 || typeof a.expiresAt === 'number')) return 'credit'
  if (typeof a.percent === 'number' || Array.isArray(a.windows)) return 'quota'
  return 'token'
}

/**
 * 这家有没有设消费上限。
 * New-API 系对「没设上限」账号回 hard_limit_usd=100000000，remain 会被算成 0，但不是没钱。
 * 所有下游（胶囊 tone、排序、面板文字）都必须先问过它，否则健康账号会显示成余额见底、整行变红。
 */
export function unlimitedOf(result) {
  const a = result?.accounts?.[0]
  return a?.unlimited === true
}

/** 这一家的「友好占位文字」（未设上限时的 breif，如「已用 $9.55」）。 */
export function briefOf(result) {
  const a = result?.accounts?.[0]
  return typeof a?.brief === 'string' && a.brief !== '' ? a.brief : ''
}

/** 取一家「剩余量」用于排序（统一成 0-100 的可比分数，越大越充裕）。 */
export function remainingScore(result, unit) {
  if (result?.ok !== true || !Array.isArray(result.accounts) || result.accounts.length === 0) return -1
  const accounts = result.accounts
  // 排序按剩余量绝对值，不按百分比（否则「总额4000剩773」会排到「总额0剩645」后面）。
  const remainSum = accounts.reduce((s, a) => s + (typeof a.remain === 'number' ? a.remain : 0), 0)
  if (unit === 'money') {
    // 未设上限：拿不到余额但也不是没钱，给一个足够靠前的分数。
    if (unlimitedOf(result)) return 1e6
    return Math.max(0, remainSum)
  }
  if (unit === 'credit') {
    return Math.max(0, remainSum)
  }
  if (unit === 'quota') {
    return Math.max(0, Math.min(100, Math.max(...accounts.map((a) => (typeof a.percent === 'number' ? a.percent : 0)))))
  }
  return 0 // token-only 排最后
}

/**
 * 这家有没有可直接展示的余额数字。
 * 卡片位有限且各类「剩余量」不可比（积分配额 / 未设上限美元 / 仅模型数），
 * 混排会把真正有余额的号（WB / Trae 积分）挤掉。
 */
export function hasConcreteBalance(result, unit) {
  if (result?.ok !== true || !Array.isArray(result?.accounts) || result.accounts.length === 0) return false
  if (unlimitedOf(result)) return false
  const a = result.accounts[0]
  if (unit === 'money') return typeof a?.remain === 'number'
  if (unit === 'credit') return typeof a?.remain === 'number'
  if (unit === 'quota') return typeof a?.remain === 'number' || typeof a?.percent === 'number'
  return false // token：只有模型数
}

/**
 * 合并查询结果与注册表为显示条目：pinned 第一，其余按剩余量降序取前 N，其余归入「其他」。
 * @returns {{head:Array, others:Array, all:Array}}
 */
export function buildDisplayList(results, overrides = {}) {
  const byId = Object.fromEntries((results || []).map((r) => [r.id, r]))
  // 只认实际有结果的供应商（fetchAll 动态生成：内置探针 + llm providers + 账本 id），不写死清单。
  const ids = new Set(Object.keys(byId))
  const metas = []
  for (const id of ids) {
    const base = BUILTIN_BY_ID[id] ?? {
      // 未知供应商：用结果自带 label/short，无则用 id，不预判单位。
      id,
      label: byId[id]?.label ?? id,
      short: byId[id]?.short ?? String(id).replace(/^(llm:|custom:)/u, '').slice(0, 4),
      order: byId[id]?.order ?? 100,
    }
    const ov = overrides[id] ?? {}
    const meta = { ...base, ...ov, id }
    const result = byId[id]
    const unit = unitOf(meta, result)
    metas.push({
      ...meta,
      unit,
      result,
      score: remainingScore(result, unit),
      usable: result?.ok === true && Array.isArray(result?.accounts) && result.accounts.length > 0,
      // 有具体余额数字才 true；未设上限(1e8 占位)与仅模型数的 token 通道都算没有，不抢卡片位。
      concrete: hasConcreteBalance(result, unit),
    })
  }
  // 排序：pinned 先；可用者按剩余量降序，查不到沉底；再按 order/id 稳定收尾。
  metas.sort((a, b) => (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0)
    || (b.usable ? 1 : 0) - (a.usable ? 1 : 0)
    // 有具体余额者排在未设上限/仅模型数之前（用户最想看还剩多少）。
    || (b.concrete ? 1 : 0) - (a.concrete ? 1 : 0)
    || b.score - a.score || a.order - b.order || String(a.id).localeCompare(String(b.id)))
  const pinned = metas.filter((m) => m.pinned)
  const rest = metas.filter((m) => !m.pinned)
  // 卡片位：pinned 全留 + 其余按余额绝对值取前 3（共 4 张）。
  // 卡位与「其他」必须用同一偏移，否则 head 最后一张会重复出现在 others。
  const CARD_SLOTS = 3
  const shown = rest.slice(0, CARD_SLOTS)
  const others = rest.slice(CARD_SLOTS)
  return { head: [...pinned, ...shown], others, all: [...pinned, ...rest] }
}

/**
 * 汇总折叠组「其他 N 家」的余量统计（原生折叠胶囊与 Web 折叠胶囊共用同一口径）：
 *   按真实货币与积分分别累加（绝不混加）：
 *     - 金额按币种汇总（¥ / $ / 其它），未设上限不计入 0 元；
 *     - 积分汇总所有 credit 供应商的剩余积分；
 *     - 若既无钱也无积分，有模型/token 则展示模型数或 token 量，否则「暂无余量」。
 *   返回 { count, usableCount, moneyByCurrency, credits, models, tokens, summaryParts, summaryText, label }。
 */
export function summarizeOthers(others = [], tokenLookup = undefined) {
  const list = Array.isArray(others) ? others : []
  const count = list.length
  if (count === 0) {
    return {
      count: 0, usableCount: 0, moneyByCurrency: {}, credits: 0, models: 0, tokens: 0,
      summaryParts: [], summaryText: '', label: '',
    }
  }
  const moneyByCurrency = {}
  let hasMoney = false
  let credits = 0
  let hasCredit = false
  let models = 0
  let tokens = 0
  let usableCount = 0

  for (const m of list) {
    const r = m?.result
    const ok = m?.usable === true || (r?.ok === true && Array.isArray(r?.accounts) && r.accounts.length > 0)
    if (ok) usableCount += 1
    const unit = m?.unit ?? unitOf(m, r)
    const accounts = Array.isArray(r?.accounts) ? r.accounts : []
    if (ok && r?.kind !== 'token') {
      if (unit === 'money' && !unlimitedOf(r)) {
        if (typeof r.sumRemain === 'number') {
          const sym = r.sumCurrency === 'USD' ? '$' : r.sumCurrency === 'CNY' || r.sumCurrency === '¥' ? '¥' : (r.sumCurrency || '¥')
          moneyByCurrency[sym] = (moneyByCurrency[sym] ?? 0) + r.sumRemain
          hasMoney = true
        } else {
          for (const a of accounts) {
            if (a?.unlimited === true || typeof a?.remain !== 'number' || !Number.isFinite(a.remain)) continue
            const sym = a.currency === 'USD' ? '$' : a.currency === 'CNY' || a.currency === '¥' ? '¥' : (a.currency || '¥')
            moneyByCurrency[sym] = (moneyByCurrency[sym] ?? 0) + a.remain
            hasMoney = true
          }
        }
      } else if (unit === 'credit') {
        for (const a of accounts) {
          if (typeof a?.remain === 'number' && Number.isFinite(a.remain)) {
            credits += a.remain
            hasCredit = true
          }
        }
      }
    }
    if (ok) {
      for (const a of accounts) {
        if (typeof a?.models === 'number' && a.models > 0) models += a.models
      }
    }
    if (typeof tokenLookup === 'function') {
      const tk = Number(tokenLookup(m.id)) || 0
      if (tk > 0) tokens += tk
    }
  }

  const fmtAmt = (sym, n) => `${sym}${Math.abs(n) >= 100 ? n.toFixed(0) : String(Number(n.toFixed(2)))}`
  const summaryParts = []
  // 人民币优先，其次美元，再其余币种；仅 > 0 或仅存在金额制供应商时展示
  const currencyOrder = ['¥', '$', ...Object.keys(moneyByCurrency).filter((c) => c !== '¥' && c !== '$')]
  for (const sym of currencyOrder) {
    if (moneyByCurrency[sym] === undefined) continue
    const val = Math.round(moneyByCurrency[sym] * 100) / 100
    if (val > 0 || (hasMoney && !hasCredit && Object.keys(moneyByCurrency).length === 1)) {
      summaryParts.push(fmtAmt(sym, val))
    }
  }
  if (hasCredit && (credits > 0 || summaryParts.length === 0)) {
    summaryParts.push(`${fmtCredits(Math.round(credits * 10) / 10)} 积分`)
  }
  // 金额与积分均无正余量时，补充已连接的模型数（如「0 积分 · 26 模型」），不埋没免费通道。
  if (models > 0 && !(credits > 0) && !Object.values(moneyByCurrency).some((v) => v > 0)) {
    summaryParts.push(`${models} 模型`)
  }
  if (summaryParts.length === 0) {
    if (tokens > 0) summaryParts.push(`${fmtTokens(tokens)} tk`)
    else summaryParts.push('暂无余量')
  }
  const summaryText = summaryParts.join(' · ')
  const label = `其他 ${count} 家 · ${summaryText}`
  return {
    count, usableCount, moneyByCurrency, credits: Math.round(credits * 10) / 10,
    models, tokens, summaryParts, summaryText, label,
  }
}

/**
 * 单位显示标签；money 的货币符号不能写死 ¥——Agnes 是 USD，传 result 按自身 currency 显示。
 */
export function unitLabel(unit, result) {
  if (unit === 'money') {
    const cur = result?.accounts?.[0]?.currency
    // 币种未知就不带符号：默认 ¥ 会把未知币种的余额标错。
    const symbol = cur === 'USD' ? '$' : cur === 'CNY' || cur === '¥' ? '¥' : cur ? String(cur) : ''
    return symbol === '' ? '金额' : `金额 ${symbol}`
  }
  return { credit: '积分', quota: '配额 %', token: 'Token' }[unit] ?? 'Token'
}

/** 把一家结果格式化成「主数值 + 单位」文字；拿不到数据给占位。 */
export function formatValue(meta, result) {
  const unit = meta.unit ?? unitOf(meta, result)
  if (!meta.usable) return { text: `${meta.short}--`, unit, tone: 'muted' }
  // token 单位且「已连接」（有 accounts 但没金额/积分/配额）：显示模型数，不伪造金额。
  if (unit === 'token') {
    const n = result?.accounts?.[0]?.models
    if (typeof n === 'number' && n > 0) return { text: `${n} 模型`, unit, tone: 'good' }
    return { text: '已连接', unit, tone: 'good' }
  }
  // 注册表把单位钉成 money/credit/quota、结果却只有 token 形态（只拿到模型清单）时，
  // 按 token 显示：掉进金额/积分分支会把「没查到」画成 ¥0 / 红色的「0 积分」。
  if (result?.kind === 'token') {
    const n = result?.accounts?.[0]?.models
    if (typeof n === 'number' && n > 0) return { text: `${n} 模型`, unit, tone: 'good' }
    return { text: '已连接', unit, tone: 'good' }
  }
  const accounts = result.accounts
  if (unit === 'money') {
    // 未设上限：先说清「查不到余额」，别用 remain=0 冒充「0 元」。
    if (unlimitedOf(result)) {
      const brief = briefOf(result)
      return { text: brief || '未设上限', unit, tone: 'good' }
    }
    const a = accounts[0] ?? {}
    // 多账号：折叠状态显示合计（sumRemain 由 llm-providers 算好）
    if (typeof result.sumRemain === 'number') {
      const cur = result.sumCurrency === 'USD' ? '$' : result.sumCurrency === 'CNY' || result.sumCurrency === '¥' ? '¥' : (typeof result.sumCurrency === 'string' && result.sumCurrency !== '' ? result.sumCurrency : '')
      const n = result.sumRemain
      return { text: `${cur}${Math.abs(n) >= 100 ? n.toFixed(0) : n.toFixed(2)}`, unit, tone: n <= 0 ? 'bad' : n < 1 ? 'warn' : 'good' }
    }
    // 余额接口给了简写（如 ∞ (1亿)）就直接用，别再把长数字怼到胶囊上。
    if (typeof a.brief === 'string' && a.brief !== '') return { text: a.brief, unit, tone: 'good' }
    // CNY / ¥ 显示 ¥；USD 显示 $；其它币种按字面；币种未知不带符号（不许默认 ¥）。
    const raw = a.currency
    const cur = raw === 'USD' ? '$' : raw === 'CNY' || raw === '¥' ? '¥' : (typeof raw === 'string' && raw !== '' ? raw : '')
    const n = typeof a.remain === 'number' ? a.remain : 0
    return { text: `${cur}${Math.abs(n) >= 100 ? n.toFixed(0) : String(Number(n.toFixed(2)))}`, unit, tone: n <= 0 ? 'bad' : n < 10 ? 'warn' : 'good' }
  }
  if (unit === 'credit') {
    const remain = accounts.reduce((s, a) => s + (typeof a.remain === 'number' ? a.remain : 0), 0)
    // 整数就写整数，有小数保留 1 位——同一家的积分在卡片和副标题上要长得一样。
    const shown = remain >= 10000
      ? `${Math.round(remain / 1000) / 10}万`
      : (Number.isInteger(remain) ? String(remain) : remain.toFixed(1))
    return { text: shown, unit, tone: remain <= 0 ? 'bad' : 'good' }
  }
  if (unit === 'quota') {
    const pct = Math.round(Math.max(...accounts.map((a) => (typeof a.percent === 'number' ? a.percent : 0))))
    const a = accounts[0] ?? {}
    const w = Array.isArray(a.windows) ? a.windows[0] : undefined
    return { text: w ? `${fmtNum(w.remain)}/${fmtNum(w.total)}` : `${pct}%`, unit, tone: pct <= 0 ? 'bad' : pct <= 20 ? 'warn' : 'good' }
  }
  return { text: '仅 Token 用量', unit, tone: 'muted' }
}

function fmtNum(n) {
  if (typeof n !== 'number' || !Number.isFinite(n)) return '0'
  return String(Math.round(n * 1000) / 1000)
}

/**
 * 只按 provider id 给单位（不需要查询结果）：给账本 / 花费侧统一口径用。
 * 优先级：注册表覆盖 > 内置默认 > 未知 id 一律 'token'（不误算钱/积分）。
 */

let _hostUnitsCache = null
let _hostUnitsAt = 0
/**
 * 从宿主配置推断「哪家是积分制」。
 *
 * 判据是 `cordis.patch.yml` 里某个 provider 的 catalog 带 `creditMultiplier`
 * （说明它的模型是按积分扣费，不是按 token 计价）。
 *
 * ⚠ 旧版是两条写死的正则（`/dsh-connect-workbuddy/`、`/dsh-connect-trae/`），
 * 等于又一张供应商名单 —— 上游换插件名、或新加一家积分制频道，这里就漏判。
 * 现在改成**扫所有 `- id: <plugin>` 段落**：哪个段落里出现 creditMultiplier，
 * 就按段落里的 provider id 记一条积分制。
 *
 * 段落 → provider id 的对应关系靠两处：
 *   1. 段落自己的 `- id: dsh-connect-xxx` → 去掉 `dsh-connect-` 前缀；
 *   2. our-free-model 的频道供应商（trae/minimax/zcode…）不会出现在这里，
 *      它们的单位由结果形态（unitOf）判定，不依赖这张表。
 */
export function hostUnits() {
  const now = Date.now()
  if (_hostUnitsCache !== null && now - _hostUnitsAt < 30_000) return _hostUnitsCache
  const out = {}
  try {
    const home = process.env.DSH_HOME || join(homedir(), '.dsh')
    const file = join(home, 'profiles', 'web', 'cordis.patch.yml')
    if (existsSync(file)) {
      const text = readFileSync(file, 'utf8')
      // 按顶层 `- id: <plugin>` 切段；段落里出现 creditMultiplier 就是积分制。
      const blocks = text.split(/\n(?=- id: )/u)
      for (const block of blocks) {
        if (!/creditMultiplier/u.test(block)) continue
        const m = block.match(/^- id:\s*(\S+)/u)
        if (m === null) continue
        const pluginId = m[1].replace(/^['"]|['"]$/g, '')
        // dsh-connect-workbuddy → workbuddy；其它插件名去掉常见前缀后原样用。
        const provider = pluginId.replace(/^@[^/]+\//u, '').replace(/^dsh-connect-/u, '').replace(/^dsh-/u, '')
        if (provider !== '') out[provider] = 'credit'
      }
    }
  } catch { /* 读不到就走内建表 */ }
  _hostUnitsCache = out
  _hostUnitsAt = now
  return out
}

export function unitForProvider(id, overrides = {}) {
  const raw = String(id ?? '')
  // 账号渠道按 price.js 价目表折人民币计价；历史条目由 collector.backfillAccountCosts() 补齐。
  // 账本里 qoder 记成 qodercn（历史写法），统一归到 qoder 再查。
  const key = raw.startsWith('qodercn') ? 'qoder' : raw.split(/[-:]/)[0]
  // 1) 用户显式 override（dsh-go-usage-meter.registry.json）
  const ov = overrides[id] ?? overrides[key]
  if (ov && typeof ov.unit === 'string' && ['money', 'credit', 'quota', 'token'].includes(ov.unit)) return ov.unit
  // 2) 宿主配置推断（catalog 里有 creditMultiplier → 积分制）
  const host = hostUnits()
  const h = host[id] ?? host[key]
  if (h !== undefined) return h
  // 3) 内建表（内置三家的已知单位）
  const meta = BUILTIN_BY_ID[id] ?? BUILTIN_BY_ID[key]
  if (meta && typeof meta.unit === 'string' && ['money', 'credit', 'quota', 'token'].includes(meta.unit)) return meta.unit
  // 4) 仅影响花费侧口径的补充表（面板显示走 unitOf 按结果形态推断）。
  if (COST_ONLY_CREDIT.has(key)) return 'credit'
  return 'token'
}

/**
 * 花费侧兜底表（只影响 unitForProvider 折算，不影响面板显示）。
 * 账本里只有 provider id、无结果形态，频道账号须能判成积分制，否则积分账会空着。
 * 非穷举名单：先问 hostUnits、内建表，最后才落到这里，仅兜底。
 */
const COST_ONLY_CREDIT = new Set(['minimax', 'codearts', 'trae'])

/** 读取覆盖文件的便捷封装（供 collector / cost 侧调用；文件不存在返回 {}）。 */
export function readOverridesSync(fs, joinFn, homeFn) {
  try {
    const p = joinFn(homeFn(), '.dsh', 'dsh-go', OVERRIDE_FILE)
    const parsed = JSON.parse(fs.readFileSync(p, 'utf8'))
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
  } catch { return {} }
}

export const REGISTRY_OVERRIDE_FILE = OVERRIDE_FILE

/**
 * 美元 → 人民币换算汇率（可配置）：优先读覆盖文件里的 `usdToCny`（4–9 有效），
 * 否则用默认值 7.1。官方价目表为美元/百万 token，面板按人民币显示。
 */
export const DEFAULT_USD_TO_CNY = 7.1

export function usdToCny() {
  try {
    const home = process.env.DSH_HOME || join(homedir(), '.dsh')
    const file = join(home, 'dsh-go', OVERRIDE_FILE)
    if (existsSync(file)) {
      const parsed = JSON.parse(readFileSync(file, 'utf8'))
      const value = Number(parsed?.usdToCny)
      if (Number.isFinite(value) && value >= 4 && value <= 9) return value
    }
  } catch {}
  return DEFAULT_USD_TO_CNY
}
