/**
 * 频道账号（Channel Pack）余额读取器。
 *
 * provider 列表由宿主 accountPool 推出，本地账号文件仅作兜底；余额统一调宿主
 * `credits.balances` RPC —— 本文件不含任何供应商名单，上游新增无需改动。
 *
 * RPC 两条路径：
 *   1. 进程内直调 fetchRoutes 里的路由（首选，无 peer 鉴权）；

 *
 * 宿主不可用时只保留「账号数」、balance 缺失；异常一律转成 {ok:false, reason}，不 throw。
 */
import { existsSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const DSH_HOME = process.env.DSH_HOME || join(homedir(), '.dsh')
const STATE_FILE = join(DSH_HOME, 'channel-pack', 'state.json')
const LEGACY_SETTINGS = join(DSH_HOME, 'settings-legacy.yaml')
const RPC_PATH = '/api/channel-pack'

/** 宿主 RPC 里 `method` 字段的固定值（our-free-model 的 CHANNEL_PACK_ENDPOINT）。 */
const RPC_CHANNEL = 'channel-pack'

// ── 数值小工具 ──────────────────────────────────────────────────────────────

function finite(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined
  if (typeof value === 'string' && value.trim() !== '') {
    const n = Number(value.trim())
    return Number.isFinite(n) ? n : undefined
  }
  return undefined
}

function round2(n) {
  return Math.round(n * 100) / 100
}

// ── 宿主 RPC ────────────────────────────────────────────────────────────────

/** 进程内直调宿主注册的 fetch 路由：fetchRoutes 为 path → { methods, fetch }，此层不做 peer 鉴权。 */
async function rpcInProcess(connection, method, payload) {
  const route = connection?.fetchRoutes?.get?.(RPC_PATH)
  if (route === undefined || typeof route.fetch !== 'function') return undefined
  const request = new Request(`http://127.0.0.1${RPC_PATH}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      type: 'client-request',
      rpcId: 'usage-meter',
      method: RPC_CHANNEL,
      payload: { method, payload },
    }),
  })
  const response = await route.fetch(request)
  if (response?.ok !== true) return undefined
  const message = await response.json()
  return message?.result
}

async function hostRpc(env, method, payload) {
  const { connection } = env ?? {}
  try { return await rpcInProcess(connection, method, payload) } catch { return undefined }
}

// ── 供应商发现（动态） ──────────────────────────────────────────────────────

/**
 * 从账号池拿 provider 列表（最权威的一层）。
 *
 * 兜底顺序：accountPool.listAllAccounts() → settings-legacy.yaml 的
 * channel-pack.accounts → channel-pack/state.json。只收 enabled !== false。
 */
function providersFromPool(accountPool) {
  try {
    const rows = accountPool?.listAllAccounts?.()
    if (!Array.isArray(rows)) return undefined
    const ids = new Set()
    for (const row of rows) {
      if (row === null || typeof row !== 'object') continue
      if (typeof row.provider !== 'string' || row.provider === '') continue
      if (row.enabled === false) continue
      ids.add(row.provider)
    }
    return [...ids].sort()
  } catch {
    return undefined
  }
}

/** 从 YAML 里「人工」抓 `- id: x / provider: y / enabled: z` 三行一组（不引入 YAML 依赖）。 */
function providersFromYamlText(text) {
  const ids = new Set()
  const lines = text.split(/\r?\n/)
  let provider
  let enabled = true
  for (const raw of lines) {
    const line = raw.replace(/\t/g, '  ')
    const p = line.match(/^\s*-?\s*provider:\s*(\S+)\s*$/)
    if (p !== null) { provider = p[1].replace(/^['"]|['"]$/g, ''); enabled = true; continue }
    const e = line.match(/^\s*enabled:\s*(true|false)\s*$/i)
    if (e !== null) { enabled = e[1].toLowerCase() === 'true'; continue }
    const id = line.match(/^\s*-?\s*id:\s*(\S+)\s*$/)
    if (id !== null && provider !== undefined) {
      if (enabled) ids.add(provider)
      provider = undefined
      enabled = true
    }
  }
  return [...ids].sort()
}

function providersFromFiles() {
  for (const file of [LEGACY_SETTINGS, STATE_FILE]) {
    if (!existsSync(file)) continue
    try {
      const text = readFileSync(file, 'utf8')
      if (!text.includes('provider:')) continue
      const ids = providersFromYamlText(text)
      if (ids.length > 0) return ids
    } catch { /* 换下一个文件 */ }
  }
  return []
}

async function discoverProviders(env) {
  const set = new Set()
  for (const id of providersFromPool(env?.accountPool) ?? []) set.add(id)
  if (set.size === 0) for (const id of providersFromFiles()) set.add(id)
  // LLM 供应商也可能有余额，但没有本地账号文件，只能靠 listProviders 补进探测范围；
  // 漏掉的会被 llm-providers 兜成「余额接口未公开」。
  const llm = env?.llm
  if (llm !== null && llm !== undefined && typeof llm.listProviders === 'function') {
    try {
      const list = await llm.listProviders()
      for (const p of Array.isArray(list) ? list : []) {
        if (typeof p?.id === 'string' && p.id !== '') set.add(p.id)
      }
    } catch { /* 问不到就只探已知的 */ }
  }
  return [...set]
}

// ── 余额 -> 面板行 ─────────────────────────────────────────────────────────

/**
 * `credits.balances` 的单账号结果 → 面板账号行。
 *
 * 宿主返回 { accountId, nickname, balance: { total, packages[], expiredTotal }, error?, extra? }：
 *   - balance.total 已是各包剩余之和，直接作 remain；
 *   - 总额度需累加 packages[].total，无包时不给 total（unitOf 按 remain 判单位）；
 *   - 单位：任一包 unit !== 'token' 记积分，全为 token 才标 token。
 */
function accountRowOf(entry) {
  const balance = entry?.balance ?? {}
  const packages = Array.isArray(balance.packages) ? balance.packages : []
  const name = String(entry?.nickname ?? entry?.accountId ?? '账号')
  const id = String(entry?.accountId ?? name)

  const remain = finite(balance.total)
  if (remain === undefined) {
    const why = typeof entry?.error === 'string' && entry.error !== '' ? entry.error : '未查到余额'
    return { error: `${name}: ${String(why).slice(0, 40)}` }
  }

  let total = 0
  let hasTotal = false
  let allToken = packages.length > 0
  let expiresAt
  for (const pkg of packages) {
    if (pkg === null || typeof pkg !== 'object') continue
    const t = finite(pkg.total)
    if (t !== undefined && t > 0) { total += t; hasTotal = true }
    if (pkg.unit !== 'token') allToken = false
    const exp = finite(pkg.deductionEndTime) ?? finite(pkg.expiredTime)
    if (exp !== undefined && exp > Date.now() && (expiresAt === undefined || exp < expiresAt)) expiresAt = exp
  }

  const consumed = hasTotal ? Math.max(0, total - remain) : undefined
  return {
    row: {
      name,
      id,
      remain: round2(remain),
      ...(hasTotal && total > 0 ? { total: round2(total) } : {}),
      ...(consumed === undefined ? {} : { consumed: round2(consumed) }),
      ...(hasTotal && total > 0 ? { percent: Math.round((remain / total) * 1000) / 10 } : {}),
      ...(expiresAt === undefined ? {} : { expiresAt }),
      ...(allToken ? { unit: 'token' } : {}),
      // 多包时列出各包剩余；只给合计看不出哪笔将用完。
      ...(packages.length > 1
        ? {
            pools: packages
              .map((pkg) => ({
                label: String(pkg.name ?? '资源包'),
                remain: round2(finite(pkg.remaining) ?? 0),
              }))
              .filter((p) => p.remain > 0),
          }
        : {}),
    },
  }
}

// ── 主入口 ─────────────────────────────────────────────────────────────────

/**
 * 查全部频道账号余额，按 provider 汇总。
 *
 * @param env { accountPool, connection, llm }，可省；省略即退化为本地账号文件。
 * @returns { [providerId]: { id, label, ok, kind, accounts[], note?, warnings? } }
 */
export async function fetchChannelPackUsage(env) {
  const providers = await discoverProviders(env)
  if (providers.length === 0) return {}

  const out = {}
  // 已由 llm-providers 出行的供应商不再补 ok:false，避免顶掉那条记录。
  const covered = new Set()
  try {
    const list = await env?.llm?.listProviders?.()
    for (const p of Array.isArray(list) ? list : []) if (typeof p?.id === 'string') covered.add(p.id)
  } catch { /* 忽略 */ }

  for (const provider of providers) {
    const result = await hostRpc(env, 'credits.balances', { provider })
    const accounts = Array.isArray(result?.value?.accounts) ? result.value.accounts : undefined

    if (result?.ok !== true || accounts === undefined) {
      if (covered.has(provider)) continue
      const why = result?.error?.message ?? '宿主余额接口不可用'
      out[provider] = {
        id: provider,
        label: await labelOf(env, provider),
        ok: false,
        status: 'absent',
        reason: String(why).slice(0, 60),
      }
      continue
    }

    const rows = []
    const errors = []
    for (const entry of accounts) {
      const converted = accountRowOf(entry)
      if (converted.error !== undefined) errors.push(converted.error)
      else rows.push(converted.row)
    }

    // 零账号不出行：未登录 / 未安装的供应商不占位。
    if (rows.length === 0 && errors.length === 0) continue

    if (rows.length === 0) {
      out[provider] = {
        id: provider,
        label: await labelOf(env, provider),
        ok: false,
        status: 'error',
        reason: errors.join('; ').slice(0, 80),
      }
      continue
    }

    const creditish = rows.some((row) => row.unit !== 'token')
    out[provider] = {
      id: provider,
      label: await labelOf(env, provider),
      ok: true,
      kind: 'credit',
      accounts: rows,
      note: creditish ? `频道账号 · ${rows.length} 个` : `频道额度 · ${rows.length} 个（token 计）`,
      ...(errors.length > 0 ? { warnings: errors } : {}),
    }
  }
  return out
}

/** 显示名取 llm 服务的 provider name（与模型选择器一致），取不到用 provider id。 */
async function labelOf(env, provider) {
  const llm = env?.llm
  if (llm !== null && llm !== undefined && typeof llm.listProviders === 'function') {
    try {
      const list = await llm.listProviders()
      if (Array.isArray(list)) {
        const hit = list.find((p) => p?.id === provider)
        if (typeof hit?.name === 'string' && hit.name !== '') return hit.name
      }
    } catch { /* 用 id 兜底 */ }
  }
  return provider
}

export default fetchChannelPackUsage
