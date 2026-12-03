/**
 * 自动发现 llm providers 的余额（dsh-go-usage-meter 增强）。
 *
 * 之前插件只知道内置四家 + 手写 dsh-go-usage-meter.custom.json 的供应商，
 * 用户在 cordis.patch.yml 的 llm-pi-ai.providers 里配的供应商（TokenHub、zcode 等）
 * 完全看不到。这里把这些 provider 自动读出来，逐个尝试查余额。
 *
 * 查询策略（从便宜到贵，任一拿到数据就停）：
 *   1. GET {baseURL}/user/balance   —— 部分 OpenAI 兼容网关支持
 *   2. GET {baseURL}/dashboard/billing/credit_grants —— OpenAI 系
 *   3. GET {baseURL}/models         —— 只为验证 key 有效，拿不到余额
 *
 * 拿不到余额时不伪造数字：返回 ok:true 但 accounts 为空 + note 说明，
 * 由 registry 的 unitOf 落到 'token'，面板显示「已连接」而不编造金额。
 */
import { readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'

const DSH_HOME = process.env.DSH_HOME || join(homedir(), '.dsh')
const PATCH_FILE = join(DSH_HOME, 'profiles', 'web', 'cordis.patch.yml')
const CRED_FILE = join(DSH_HOME, '.credentials.yaml')

/** 极简 YAML 读取：只取 llm-pi-ai.providers 这一块，避免引入依赖。 */
function readProviders() {
  if (!existsSync(PATCH_FILE)) return []
  let text
  try { text = readFileSync(PATCH_FILE, 'utf8') } catch { return [] }

  const out = []
  const lines = text.split('\n')
  let inProviders = false
  let providersIndent = -1
  let cur = null

  for (const raw of lines) {
    const line = raw.replace(/\t/g, '  ')
    if (!inProviders) {
      if (/^\s*providers:\s*$/.test(line)) {
        // providers: 的缩进
        providersIndent = line.match(/^\s*/)[0].length
        inProviders = true
      }
      continue
    }
    if (line.trim() === '' || /^\s*#/.test(line)) continue
    const indent = line.match(/^\s*/)[0].length
    // 退出 providers 块
    if (indent <= providersIndent && line.trim() !== '') { inProviders = false; continue }

    const keyMatch = line.match(/^(\s+)([A-Za-z0-9_-]+):\s*(.*)$/)
    if (!keyMatch) continue
    const [, sp, key, val] = keyMatch
    const keyIndent = sp.length
    // provider 键是 providers 下一层
    if (keyIndent === providersIndent + 2 || keyIndent === providersIndent + 4) {
      if (key === 'displayName' || key === 'api' || key === 'baseURL' || key === 'apiKeyEnv' ||
          key === 'models' || key === 'apiKey') {
        if (cur) {
          if (key === 'displayName') cur.displayName = val.trim()
          else if (key === 'api') cur.api = val.trim()
          else if (key === 'baseURL') cur.baseURL = val.trim()
          else if (key === 'apiKeyEnv') cur.apiKeyEnv = val.trim()
          else if (key === 'apiKey') cur.apiKey = val.trim()
        }
        continue
      }
      // 新 provider 开始
      const id = val.trim() === '' ? key : key
      cur = { id, displayName: key, api: '', baseURL: '', apiKeyEnv: '', apiKey: '' }
      out.push(cur)
    }
  }
  return out.filter((p) => p.baseURL && p.baseURL.startsWith('http'))
}

/**
 * 从 .credentials.yaml 的 refs: 段读 key。
 * 该文件是 YAML，形如：
 *   refs:
 *     CUSTOM_TOKENHUB_API_KEY: sk-xxxx
 *     AGNES_API_KEY: 'sk-yyyy'
 * 同时兼容老式 KEY=value 行。
 */
function readCreds() {
  const map = {}
  if (!existsSync(CRED_FILE)) return map
  let text = ''
  try { text = readFileSync(CRED_FILE, 'utf8') } catch { return map }

  let inRefs = false
  let refsIndent = -1
  for (const raw of text.split('\n')) {
    const line = raw.replace(/\t/g, '  ')
    if (!inRefs) {
      if (/^refs:\s*$/.test(line)) { inRefs = true; refsIndent = 0 }
      // 老式 KEY=value 兜底
      const eq = line.match(/^\s*([A-Za-z0-9_]+)\s*=\s*(.+?)\s*$/)
      if (eq) map[eq[1]] = eq[2].replace(/^["']|["']$/g, '')
      continue
    }
    if (line.trim() === '' || /^\s*#/.test(line)) continue
    const indent = line.match(/^\s*/)[0].length
    if (indent <= refsIndent && line.trim() !== '') { inRefs = false; continue }
    const m = line.match(/^\s+([A-Za-z0-9_]+):\s*(.*)$/)
    if (!m) continue
    let val = m[2].trim()
    // 去引号
    if ((val.startsWith("'") && val.endsWith("'")) || (val.startsWith('"') && val.endsWith('"'))) {
      val = val.slice(1, -1)
    }
    map[m[1]] = val
  }
  return map
}

/**
 * 单个 provider 的余额查询。
 * 返回 { id, label, short, ok, accounts, note, kind }
 */
async function queryProvider(p, key) {
  const id = `llm:${p.id}`
  const label = p.displayName || p.id
  const short = label.slice(0, 4)
  const base = p.baseURL.replace(/\/+$/, '')
  const auth = key ? { authorization: `Bearer ${key}` } : {}

  // 0) OpenAI 系 billing：subscription 给上限，usage 给已用（美分）。
  //    余额 = 上限 - 已用/100，单位美元。TokenHub 实测走这条。
  try {
    const subR = await fetch(`${base}/dashboard/billing/subscription`, { headers: { ...auth, accept: 'application/json' }, signal: AbortSignal.timeout(12000) })
    if (subR.ok) {
      const sub = await subR.json()
      const limit = Number(sub?.hard_limit_usd ?? sub?.soft_limit_usd ?? 0)
      const useR = await fetch(`${base}/dashboard/billing/usage`, { headers: { ...auth, accept: 'application/json' }, signal: AbortSignal.timeout(12000) })
      let usedCents = 0
      if (useR.ok) {
        const u = await useR.json()
        usedCents = Number(u?.total_usage ?? 0)
      }
      if (limit > 0 || usedCents > 0) {
        const usedUsd = usedCents / 100
        const remain = Math.max(0, limit - usedUsd)
        // 大数字压成简写（Agnes 上限 1 亿美元，直接显示太难看）：
        //   ≥1e8 → 1亿  / ≥1e6 → 100M / ≥1e3 → 100K
        const fmtBig = (n) => n >= 1e8 ? `${Math.round(n / 1e8)}亿`
          : n >= 1e6 ? `${Math.round(n / 1e6)}M`
            : n >= 1e3 ? `${Math.round(n / 1e3)}K` : `${Math.round(n)}`
        // 中转站（New-API 系：nachoneko / Agnes 等）把「没设上限」写成
        // soft/hard/system_hard_limit_usd = 100000000（恰好 1e8）。
        // 把它当"余额一亿"显示是误导，这里改判为「未设上限」。
        //
        // 阈值定在 1e7（一千万美元）而不是更低：小额度账号是真实上限
        // （TokenHub 实测 hard_limit_usd=1），把 1 万/10 万误判成"无上限"会让
        // 真·快花完的号看起来无限充裕。1e7 同时覆盖 New-API 的 1e8 占位与
        // 其它网关的近似写法，又不会误伤真实的企业额度。
        const unlimited = limit >= 1e7
        // 「未设上限」也要带上已用金额：Agnes 本月还没花钱时显示「已用 $0.00」
        // 比单说「未设上限」更有信息量，也避免用户以为查不到任何数据。
        const usedText = `已用 $${usedUsd.toFixed(2)}`
        return { id, label, short, ok: true, kind: 'balance',
          accounts: [{
            name: label,
            remain: unlimited ? 0 : remain,
            currency: 'USD',
            total: unlimited ? 0 : limit,
            unlimited,
            // 未设上限时不给数字，免得胶囊上跳出「1亿」这种假额度
            brief: unlimited ? usedText : `${remain.toFixed(2)}`,
          }],
          note: unlimited
            ? `已用 $${usedUsd.toFixed(2)} · 该站点未设消费上限（返回上限值 ${fmtBig(limit)}）`
            : `已用 $${usedUsd.toFixed(2)} / 上限 $${fmtBig(limit)}` }
      }
    }
  } catch {}

  // 1) 试常见余额端点 —— **全部并发**，谁先成功用谁。
  //
  // 旧写法是串行挨个试，每个 12 秒超时：
  // 不支持余额接口的供应商（阿里云 / zcode / 火山）要等 4×12 秒才走到下一家，
  // 6 家并发也要 48 秒 → 面板首帧慢到 30 秒以上。
  // 并发后整批只等「最慢的那一家」，通常 1~3 秒。
  const candidates = [
    `${base}/dashboard/billing/subscription`,
    `${base}/user/balance`,
    `${base}/dashboard/billing/credit_grants`,
    `${base}/credits`,
  ]
  const attempts = await Promise.allSettled(candidates.map(async (url) => {
    const r = await fetch(url, { headers: { ...auth, accept: 'application/json' }, signal: AbortSignal.timeout(8000) })
    if (!r.ok) return null
    const text = await r.text()
    const parsed = parseBalance(text)
    return parsed === null ? null : { url, parsed, text }
  }))
  for (const a of attempts) {
    if (a.status !== 'fulfilled' || a.value === null) continue
    const { parsed } = a.value
    return { id, label, short, ok: true, kind: 'balance',
      accounts: [{ name: label, remain: parsed.remain, currency: parsed.currency ?? 'CNY', total: parsed.total }] }
  }

  // 2) 拿不到余额：用 /models 验证 key 是否有效
  try {
    const r = await fetch(`${base}/models`, { headers: { ...auth, accept: 'application/json' }, signal: AbortSignal.timeout(12000) })
    if (r.ok) {
      const j = await r.json().catch(() => ({}))
      const n = Array.isArray(j?.data) ? j.data.length : 0
      // 拿不到余额，但 key 有效：给一条「已连接」账号，让面板显示模型数而不是 --。
      return { id, label, short, ok: true, kind: 'token',
        accounts: [{ name: label, models: n }],
        note: n > 0 ? `已连接 · ${n} 个模型` : '已连接' }
    }
    return { id, label, short, ok: false, reason: `HTTP ${r.status}` }
  } catch (e) {
    return { id, label, short, ok: false, reason: String(e?.message || e).slice(0, 40) }
  }
}

/** 从多种可能的余额响应形态里抽出 remain / total / currency。 */
function parseBalance(j) {
  // 传进来可能是已解析的对象，也可能是原始文本
  if (typeof j === 'string') {
    try { j = JSON.parse(j) } catch { return null }
  }
  if (!j || typeof j !== 'object') return null
  const pick = (...vals) => {
    for (const v of vals) {
      const n = typeof v === 'string' ? Number(v) : v
      if (typeof n === 'number' && Number.isFinite(n)) return n
    }
    return undefined
  }
  // OpenAI credit_grants: { total_available, total_granted }
  const oa = pick(j.total_available, j.total_available_credit)
  if (oa !== undefined) return { remain: oa, total: pick(j.total_granted), currency: 'USD' }
  // 常见: { data: { balance / remain / available } }
  const d = j.data ?? j.result ?? j
  for (const node of Array.isArray(d) ? d : [d]) {
    if (!node || typeof node !== 'object') continue
    const remain = pick(node.remain, node.balance, node.available, node.credit, node.total_balance, node.amount)
    if (remain !== undefined) {
      const total = pick(node.total, node.total_balance, node.granted, node.quota)
      const currency = typeof node.currency === 'string' ? node.currency.toUpperCase() : undefined
      return { remain, total, currency }
    }
  }
  return null
}

/**
 * 自动发现并查询所有 llm providers 的余额。
 * 任何一家失败都不影响其它家。
 */
export async function fetchLlmProvidersUsage() {
  const providers = readProviders()
  if (providers.length === 0) return []
  const creds = readCreds()

  // 按 baseURL 归组：同一个供应商配了多个 key / 多个条目时，
  // 它们指向同一个网关，应该合成一家显示（各自查余额再合计），
  // 而不是在面板里出现两条同名记录。
  const groups = new Map()
  for (const p of providers) {
    const host = (() => { try { return new URL(p.baseURL).host } catch { return p.baseURL } })()
    if (!groups.has(host)) groups.set(host, [])
    groups.get(host).push(p)
  }

  const tasks = []
  for (const [host, list] of groups) {
    // 组内每个 entry 都要查（可能对应不同账号），结果稍后合并。
    for (const p of list) {
      const key = p.apiKey || (p.apiKeyEnv ? creds[p.apiKeyEnv] : '') || ''
      tasks.push({ host, p, key })
    }
  }

  const settled = await Promise.allSettled(tasks.map((t) => queryProvider(t.p, t.key)))

  // 先把每家的结果按 host 收集
  const byHost = new Map()
  settled.forEach((s, i) => {
    const { host, p } = tasks[i]
    let r
    if (s.status === 'fulfilled') {
      r = s.value
    } else {
      r = { id: `llm:${p.id}`, label: p.displayName || p.id, short: (p.displayName || p.id).slice(0, 4),
        ok: false, reason: '查询异常' }
    }
    if (!byHost.has(host)) byHost.set(host, [])
    byHost.get(host).push(r)
  })

  // 同一 host（同一网关）配了多个 key 时，**合并成一个供应商**：
  //   - 折叠状态显示所有账号的合计（金额/积分/token 相加）
  //   - 展开后逐账号列出各自余额
  // 这样既不占空间、又能看出哪个号快没钱了。
  const out = []
  for (const [host, list] of byHost) {
    if (list.length === 1) {
      out.push({ ...list[0], host })
      continue
    }
    // 多条：合成一条，accounts 里保留每个账号。
    const first = list[0]
    const accounts = []
    let totalRemain = 0
    let totalLimit = 0
    let anyUnlimited = false
    for (let i = 0; i < list.length; i++) {
      const r = list[i]
      const a = r.accounts?.[0]
      if (!a) continue
      // 每个账号一行，名字带上编号便于区分
      accounts.push({
        ...a,
        name: a.name && list.length > 1 ? `${a.name} #${i + 1}` : a.name,
        label: `${r.label || first.label}`,
      })
      if (a.unlimited) anyUnlimited = true
      if (typeof a.remain === 'number') totalRemain += a.remain
      if (typeof a.total === 'number') totalLimit += a.total
    }
    const merged = {
      ...first,
      id: first.id.replace(/#\d+$/u, ''),
      label: (first.label || host).replace(/\s*#\d+$/u, ''),
      accounts,
      accountCount: list.length,
    }
    // 合计值给折叠标题用
    if (accounts.length > 0) {
      if (anyUnlimited) {
        merged.accounts.unshift({
          name: merged.label, remain: 0, currency: accounts[0].currency,
          total: 0, unlimited: true,
          brief: accounts.some((x) => typeof x.brief === 'string' && x.brief.startsWith('已用'))
            ? '合计未设上限'
            : `合计未设上限（${accounts.length}账号）`,
        })
      } else {
        merged.sumRemain = totalRemain
        merged.sumCurrency = accounts[0].currency
      }
    }
    out.push(merged)
  }
  return out
}
