import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

/**
 * 动态供应商注册表 + 单位分类 + 排序（dsh-go-usage-meter 改造新增）。
 *
 * 旧版把 doubao / trae / workbuddy / deepseek 四家写死在 index.js / panel.js
 * 的多处常量里，自定义供应商只能挤在末尾一段文字。这里把它们统一成一张可
 * 扩展的注册表：内置四家给默认，自定义项（custom:*）与运行时结果自动并入，
 * 排序/单位/显示全部由数据驱动，不再依赖写死的绑定键。
 *
 * 单位分类（用户要求「分清供应商积分还是钱，拿不到就用 token」）：
 *   money   —— 余额是钱（¥/$），余额来自上游钱包；花费按官方价目表折算人民币
 *   credit  —— 余额是积分（WB / Trae）；花费按余额快照差值算积分
 *   quota   —— 余额是配额百分比 / 窗口额度（豆包）；无金额、无积分
 *   token   —— 以上都拿不到：只显示 token 用量，绝不误算成钱或积分
 */

/**
 * 已知供应商的**美化元信息**（显示名、单位、排序提示）。
 *
 * 注意：这张表**不决定「有哪些供应商」**。
 * 真实供应商清单来自两处，每次刷新都重新读：
 *   1. 账本里出现过的 provider（用过的都算）
 *   2. cordis.patch.yml 里配置的 llm providers（配了还没用的也算）
 * 表里没有的供应商会自动用它的 id 当名字显示，不会消失、不会漏。
 */
export const KNOWN = [
  { id: 'deepseek', label: 'DeepSeek', short: 'DS', unit: 'money', pinned: true, order: 0 },
  { id: 'workbuddy', label: 'WorkBuddy', short: 'WB', unit: 'credit', order: 10 },
  { id: 'trae', label: 'Trae', short: 'Trae', unit: 'credit', order: 20 },
  // Qoder 走积分制（credits），不是 API 按量计费。桥接插件注册的 id 是
  // qoder / qoder-global；账本里可能记成 qodercn，key 归一化后都能命中。
  { id: 'qoder', label: 'Qoder', short: 'Qd', unit: 'credit', order: 40 },
  { id: 'doubao', label: '豆包', short: '豆包', unit: 'quota', order: 30 },
  // 经 our-free-model 频道包登录的账号：积分由 channel-pack.js 直查各家账单接口。
  //
  // ⚠ 这里**故意不写 unit**：写了就会盖掉 unitOf 的形态推断，而这两家随时可能
  // 查不到（ZCode 免费号的 balances 是空数组、凭据过期等）。写死 credit 的话，
  // 一条「只拿到 2 个模型」的 token 结果会被渲染成红色的「0 积分」——比
  // 「已连接 · 2 个模型」更误导。交给 unitOf：有 remain/total → credit，
  // 拿不到 → token，面板显示模型数。
  { id: 'minimax', label: 'MiniMax Code', short: 'MM', order: 50 },
  { id: 'zcode', label: 'ZCode', short: 'ZCode', order: 60 },
  // CodeArts（华为云）：积分由 codearts.js 直查（AK/SK 签名），和 channel-pack 同理
  // 不写死 unit —— 查不到时应该显示「N 个模型」而不是红色 0。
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
  // 账号自己声明了单位就用它（频道账号读取器会标 unit:'token' 表示这家的
  // 额度本来就是 token 计，比如 ZCode 免费号）—— 数据说了算，不看供应商名字。
  if (accounts.every((x) => x?.unit === 'token')) return 'token'
  // 读取器明确声明 kind='credit'（频道账号的积分制）→ 积分。
  // 这条必须有：MiniMax 的余额只有一个总数、没有总额和到期时间，
  // 靠下面「remain + total/expiresAt」的形态推断会误判成 token，
  // 于是它被渲染成「已连接 · N 个模型」，余额 4246 反而看不见。
  if (result.kind === 'credit') return 'credit'
  const a = accounts[0]
  // 有 total/remain 且是「积分制」供应商 → credit；否则按配额。
  if (typeof a.remain === 'number' && (typeof a.total === 'number' && a.total > 0 || typeof a.expiresAt === 'number')) return 'credit'
  if (typeof a.percent === 'number' || Array.isArray(a.windows)) return 'quota'
  return 'token'
}

/**
 * 「这家有没有设消费上限」。
 *
 * 中转站（New-API 系）对「没设上限」的账号统一回 hard_limit_usd = 100000000，
 * 这类账号的 remain 会被算成 0，但**它不是没钱**——是根本无法从上限推余额。
 * 所有下游（胶囊 tone、排序分数、面板文字）都必须先问过这个函数，
 * 否则会把健康账号显示成「余额见底」并让整行胶囊变红。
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
  // 排序口径：**按剩余量绝对值**，不按百分比。
  // 用户打开面板想知道「哪家还有多少」，不是「哪家用了百分之几」；
  // 百分比会让「总额 4000、剩 773」排到「总额 0、剩 645」后面，与直觉相反。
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
 * 这一家有没有「能直接给用户看的余额数字」。
 *
 * 为什么要单独判断：卡片只有 3 个位置（DS + 前二），
 * 而不同类型的「剩余量」根本没有可比性——21% 的积分配额、
 * 「未设上限」的美元账户、只查到 182 个模型的网关，混在一起按分数排
 * 会让真正有话费的号（WorkBuddy / Trae 积分）被挤下去，
 * 用户就「看不到我的余额了」。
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
 * 把查询结果 + 注册表合并成「显示条目」数组，按用户要求排序：
 *   DeepSeek（pinned）永远第一；其余按剩余量从多到少取前 2 个；
 *   再往后的全部归入「其他」折叠组。
 * @returns {{head:Array, others:Array, all:Array}}
 */
export function buildDisplayList(results, overrides = {}) {
  const byId = Object.fromEntries((results || []).map((r) => [r.id, r]))
  // 只认「实际有结果的」供应商：结果数组由 fetchAll 动态生成
  // （内置探针 + 配置里的 llm providers + 账本里出现过的 id）。
  // 不在这里塞写死的清单，否则删掉的供应商会一直挂在面板上。
  const ids = new Set(Object.keys(byId))
  const metas = []
  for (const id of ids) {
    const base = BUILTIN_BY_ID[id] ?? {
      // 未知供应商（配置里新增的、账本里出现的新 id）：
      // 用结果自带的 label/short，没有就用 id 本身。不预判单位。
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
      // 有没有「具体的余额数字」。
      // 未设上限（New-API 占位 1e8）和只查到模型数的 token 通道都算没有：
      // 它们没有可比的数量，不该抢占有限的卡片位。
      concrete: hasConcreteBalance(result, unit),
    })
  }
  // 稳态排序：pinned 先；其余「可用的按剩余量降序」在前，查不到的一律沉底，
  // 再按 order / id 收尾避免刷新跳来跳去。这样「按剩余量显示后两个」是严格成立的。
  metas.sort((a, b) => (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0)
    || (b.usable ? 1 : 0) - (a.usable ? 1 : 0)
    // 有具体余额的排在「未设上限 / 只有模型数」的前面：
    // 用户打开面板最想看的是「我还剩多少」，而不是「某家没设上限」。
    || (b.concrete ? 1 : 0) - (a.concrete ? 1 : 0)
    || b.score - a.score || a.order - b.order || String(a.id).localeCompare(String(b.id)))
  const pinned = metas.filter((m) => m.pinned)
  const rest = metas.filter((m) => !m.pinned)
  // 卡片位：pinned 全留 + 其余按余额绝对值取前 3（共 4 张）。
  // 原来只取 2 张，DS/WB/Trae/Qoder 四家都有余额时会挤掉一家。
  // 卡位与「其他」必须用同一个偏移，否则 head 里最后一张会重复出现在 others。
  const CARD_SLOTS = 3
  const shown = rest.slice(0, CARD_SLOTS)
  const others = rest.slice(CARD_SLOTS)
  return { head: [...pinned, ...shown], others, all: [...pinned, ...rest] }
}

/** 单位显示标签（用于徽标/面板，让用户一眼分清钱 / 积分 / 配额 / token）。 */
/**
 * 单位显示标签。
 * money 的货币符号不能写死 ¥——Agnes 这类是 USD，
 * 传 result 进去就按它自己的 currency 显示。
 */
export function unitLabel(unit, result) {
  if (unit === 'money') {
    const cur = result?.accounts?.[0]?.currency
    const symbol = cur === 'USD' ? '$' : cur === 'CNY' || !cur ? '¥' : String(cur)
    return `金额 ${symbol}`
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
      const cur = result.sumCurrency === 'USD' ? '$' : result.sumCurrency === 'CNY' || !result.sumCurrency ? '¥' : String(result.sumCurrency)
      const n = result.sumRemain
      return { text: `${cur}${Math.abs(n) >= 100 ? n.toFixed(0) : n.toFixed(2)}`, unit, tone: n <= 0 ? 'bad' : n < 1 ? 'warn' : 'good' }
    }
    // 余额接口给了简写（如 ∞ (1亿)）就直接用，别再把长数字怼到胶囊上。
    if (typeof a.brief === 'string' && a.brief !== '') return { text: a.brief, unit, tone: 'good' }
    // CNY / 缺省 / ¥ 都显示 ¥；USD 显示 $；其它自定义币符号按字面。
    const raw = a.currency
    const cur = raw === 'USD' ? '$' : (typeof raw === 'string' && raw !== '' && raw !== 'CNY' && raw !== '¥' ? raw : '¥')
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

/**
 * 从宿主配置推断各供应商的「单位」。
 *
 * 依据（都是宿主侧真实数据，不是我猜的）：
 *   - WorkBuddy 的 catalog 里每个模型都带 `creditMultiplier` 字段
 *     → 这家是按积分扣的（credit）
 *   - Trae 同为积分制（它的 catalog 没有 multiplier 字段，但计费方式与 WB 一致）
 *   - DeepSeek 官方/有价格表的 → 金额（money）
 *   - 其余的（只查得到余额或模型列表）→ token
 *
 * 用户新增供应商时，只要它在宿主配置里有 creditMultiplier，就自动判成积分制。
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
  // 账号渠道（deepseek-account）以前被当成「订阅额度，只报 token」，于是胶囊和
  // 花费页的 DS 金额永远是 0.00（用户：ds 金额未计算）。现在和官方 API 一样按
  // price.js 的价目表折成人民币 —— 账本里本来就记了 token，只是没计价。
  // 历史条目的金额由 collector.backfillAccountCosts() 一次性补齐。
  // 账本里 qoder 的 provider 记成 qodercn（历史写法）；统一归到 qoder 再查。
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
  // 4) 只影响**花费侧口径**的补充表（不影响面板显示）。
  //    面板显示走 unitOf(meta, result)，会按结果形态推断；这里 unitForProvider
  //    只看 id，是账本折算用的。MiniMax 确实是积分制（有真实积分包），所以
  //    账本侧按积分算消耗；ZCode 免费号没有积分桶，保持 token 不清零积分账。
  if (COST_ONLY_CREDIT.has(key)) return 'credit'
  return 'token'
}

/**
 * 花费侧的补充：只影响账本折算口径（`unitForProvider`），不影响面板显示
 * （显示走 `unitOf(meta, result)`，看结果形态）。
 *
 * 为什么还需要它：账本里只有 provider id，没有结果形态可看。频道账号
 * （channel-pack 接入的那几家）的 id 在账本里出现时，要能判成积分制，
 * 否则「今日/总」会按 token 记，积分账永远空着。
 *
 * 这里**不是**一张穷举名单：`unitForProvider` 会先问宿主配置（hostUnits，
 * 扫 cordis.patch.yml 的 creditMultiplier）、再问内建表，最后才落到这里。
 * 这张表只是给「凭证在本机、但宿主配置里没有 creditMultiplier」的几家居中兜底。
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
 * 美元 → 人民币的换算汇率（可配置）。
 *
 * 官方价目表是「美元/百万 token」，面板按人民币显示，所以要一个汇率。
 * 以前写死 6.6728（老 cost-meter 自动抓的历史值），跟实际账单对不上：
 * 同样的 token 会算出比平台少 5% 左右的钱。现在优先读覆盖文件里的
 * `usdToCny`，没有才用内置默认值；越界的值当没填。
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
