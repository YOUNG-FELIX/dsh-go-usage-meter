/**
 * 频道账号（our-free-model / Channel Pack）余额读取器 —— **完全动态，零硬编码**。
 *
 * ## 为什么重写成这一版
 *
 * 旧版是「一家写一个读取器 + 一张写死的 provider 表」（minimax / zcode 各一段
 * 手写 HTTP，LABELS 表里列着 8 个名字）。后果有两个，用户都踩到了：
 *
 *   1. freemodel 里新加的账号读不到 —— 表里没有的供应商直接 `continue` 跳过，
 *      于是 trae 明明登录了两个号，面板上却什么都没有；
 *   2. 没登录、甚至没装的供应商也占一行 —— 表里写死的名字会被无条件渲染，
 *      豆包就是被用户点名的那条「我没设置也没安装，显示出来干啥」。
 *
 * 现在改成「问宿主」：
 *   - **供应商有哪些**：问宿主的账号池（`accountPool` 服务，our-free-model
 *     自己在 apply 末尾 `ctx.provide("accountPool", pool)`），按账号反推
 *     provider。没有账号的供应商自然不会出现。
 *   - **余额是多少**：调宿主自己的 `credits.balances` RPC。它内部已经实现了
 *     trae / minimax / zcode / qoder / qoderCN / lobsterai / cline / loomy /
 *     raccoon / gemini / opencode 全部各家 —— 上游加一家，我们自动就有，
 *     不需要在这里再补一段 HTTP。
 *
 * 所以这份文件里**没有任何供应商名字**（除显示名兜底时用 provider id 本身）。
 *
 * ## RPC 怎么调（两条路，都不需要伪造 cookie 走网络）
 *
 * 1) **进程内直连**（首选）：`connection.fetchRoutes.get('/api/channel-pack')`
 *    拿到的就是 our-free-model 注册的那个 `fetch(request)`。它本身不做鉴权
 *    （鉴权在 `createSharedFetchHandler` 那一层，只有 HTTP 入口才需要），
 *    所以进程内直接 `route.fetch(new Request(url, {method:'POST', ...}))` 即可。
 * 2) **本机回环 + 自签 cookie**（兜底）：本文件自己用
 *    `$DSH_HOME/.credentials.yaml` 里 `client-connection/browser-session` 的
 *    secret 签一个 `dsh-auth-<hash(authority)>` cookie。secret 是 base64url，
 *    **必须解码成 32 字节再当 HMAC key**（直接拿字符串会 401）。
 *
 * ## 兜底：宿主不在时
 *
 * 读本地账号文档（`settings-legacy.yaml` 优先，其次 `channel-pack/state.json`）
 * 拿到 provider 列表，返回 `{ok:false, reason:'余额接口不可用'}` 的行 —— 至少
 * 让用户看到「这家有几个账号」，而不是整家消失。
 *
 * 任何异常都收敛成 `{ok:false, reason}`，绝不 throw。
 */
import { createHash, createHmac } from 'node:crypto'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const DSH_HOME = process.env.DSH_HOME || join(homedir(), '.dsh')
const STATE_FILE = join(DSH_HOME, 'channel-pack', 'state.json')
const LEGACY_SETTINGS = join(DSH_HOME, 'settings-legacy.yaml')
const CRED_FILE = join(DSH_HOME, '.credentials.yaml')
const RPC_PATH = '/api/channel-pack'
const RPC_TIMEOUT_MS = 20000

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

/**
 * 进程内直连宿主注册的 fetch 路由。
 *
 * `connection.fetchRoutes` 是 HostConnectionService 上的 Map（path → {methods,
 * requestBody, fetch}），our-free-model 用 `connection.fetch.register({path})` 注册。
 * 这里的 `route.fetch` 就是它自己的实现，**不做 peer 鉴权**，所以能直接用。
 */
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

/** 读 `.credentials.yaml` 的 `records:` 段，取浏览器会话签名 secret（base64url 字符串）。 */
let secretCache = { at: 0, mtimeMs: -1, value: undefined }
function browserSecret() {
  let stamp = -1
  try { stamp = statSync(CRED_FILE).mtimeMs } catch { return undefined }
  if (stamp === secretCache.mtimeMs && Date.now() - secretCache.at < 60_000) return secretCache.value
  let value
  try {
    const text = readFileSync(CRED_FILE, 'utf8')
    const tail = text.slice(text.indexOf('records:'))
    const m = tail.match(/client-connection\/browser-session:[\s\S]*?secret:\s*(\S+)/)
    value = m === null ? undefined : m[1].replace(/^['"]|['"]$/g, '')
  } catch { /* 没有凭据文件就没 secret */ }
  secretCache = { at: Date.now(), mtimeMs: stamp, value }
  return value
}

function base64url(buf) {
  return Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '')
}

/**
 * 签一个浏览器会话 cookie。
 *
 * 格式与 `dsh-client-connection` 的 `encodeCookie` 完全一致：
 *   cookie 名 = `dsh-auth-` + base64url(sha256(authority))
 *   值       = `v1.${body}.${sig}`，body = base64url(JSON{v1,authority,issuedAt,expiresAt})
 *              sig  = base64url(HMAC-SHA256(secret32, body))
 * ⚠ secret 必须解码成 32 字节（`canonicalSecret` 会校验长度），拿字符串当 key 会 401。
 */
function sessionCookie(authority) {
  const raw = browserSecret()
  if (typeof raw !== 'string' || raw === '') return undefined
  const secret = Buffer.from(raw.replace(/-/g, '+').replace(/_/g, '/'), 'base64')
  if (secret.length !== 32) return undefined
  const name = `dsh-auth-${base64url(createHash('sha256').update(authority).digest())}`
  const now = Date.now()
  const body = base64url(Buffer.from(JSON.stringify({
    version: 1,
    authority,
    issuedAt: now,
    expiresAt: now + 3_600_000,
  }), 'utf8'))
  const sig = base64url(createHmac('sha256', secret).update(body).digest())
  return `${name}=v1.${body}.${sig}`
}

/** 回环 HTTP 兜底：`webServer.port` 拿到真实端口，签 cookie 后 POST。 */
async function rpcOverHttp(webServer, method, payload) {
  let port
  try { port = webServer?.port } catch { port = undefined }
  if (typeof port !== 'number' || port <= 0) return undefined
  const authority = `127.0.0.1:${port}`
  const cookie = sessionCookie(authority)
  if (cookie === undefined) return undefined
  const response = await fetch(`http://${authority}${RPC_PATH}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookie },
    body: JSON.stringify({
      type: 'client-request',
      rpcId: 'usage-meter',
      method: RPC_CHANNEL,
      payload: { method, payload },
    }),
    signal: AbortSignal.timeout(RPC_TIMEOUT_MS),
  })
  if (!response.ok) return undefined
  const message = await response.json()
  return message?.result
}

/** 统一入口：先进程内，再回环 HTTP；都没有就返回 undefined。 */
async function hostRpc(env, method, payload) {
  const { connection, webServer } = env ?? {}
  try {
    const viaProcess = await rpcInProcess(connection, method, payload)
    if (viaProcess !== undefined) return viaProcess
  } catch { /* 落到 HTTP */ }
  try {
    return await rpcOverHttp(webServer, method, payload)
  } catch {
    return undefined
  }
}

// ── 供应商发现（动态） ──────────────────────────────────────────────────────

/**
 * 从账号池拿 provider 列表。
 *
 * 三层，都是「有什么就报什么」，没有写死的名单：
 *   1. `accountPool.listAllAccounts()`（进程内服务，最权威）
 *   2. `$DSH_HOME/settings-legacy.yaml` 的 `channel-pack.accounts`
 *      （settings 后端可用时，账号真正落盘的地方）
 *   3. `$DSH_HOME/channel-pack/state.json`（file 后端才会用；本机是旧副本）
 * 只收 `enabled !== false` 的账号。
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
  // 宿主 LLM 供应商里也可能有积分余额（trae / minimax / zcode …）：
  // 它们没有本地账号文件，余额只能问 credits.balances。以前只探「账号池里有的」，
  // 于是这几家永远走到 llm-providers 的「余额接口未公开」，积分就显示不出来。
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
 * 把宿主 `credits.balances` 的一条账号结果转成面板用的账号行。
 *
 * 宿主返回：`{ accountId, nickname, balance: { total, packages[], expiredTotal }, error?, extra? }`
 *   - `balance.total` 已经是「各包剩余之和」，直接当 remain；
 *   - total（总额度）要自己加 `packages[].total`；没有包时留空，
 *     由 `unitOf` 按 remain 判单位 —— 不硬写「credit」是因为 zcode 免费号
 *     的包单位是 token，写死会被渲染成「0 积分」。
 *   - 单位：只要有一个包的 `unit !== 'token'` 就按积分，全部是 token 才标 token。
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
      // 分池明细：面板「账号明细」里能看到每个包的剩/总，qoder 那种多笔额度
      // 只给合计看不出哪笔快用完。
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
 * 查所有频道账号的余额，按 provider 汇总成面板能用的结果。
 *
 * @param env 可选上下文：`{ accountPool, connection, webServer, llm }`。
 *            传了就优先用宿主自己的能力；不传就退回本地文件（只有账号数，没有余额）。
 * @returns `{ [providerId]: { id, label, ok, kind, accounts[], note?, warnings? } }`
 */
export async function fetchChannelPackUsage(env) {
  const providers = await discoverProviders(env)
  if (providers.length === 0) return {}

  const out = {}
  // 这些家已经由 llm-providers 兜底（「已连接 · N 个模型」）。余额问不到时
  // 别再塞一条 ok:false 把好记录顶掉，直接跳过即可。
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

    // 一个账号都没有：**不出现这一行**。
    // 这正是用户要的「没登录 / 没安装就别显示」——以前写死的豆包就是反例。
    if (rows.length === 0 && errors.length === 0) continue

    if (rows.length === 0) {
      out[provider] = {
        id: provider,
        label: await labelOf(env, provider),
        ok: false,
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

/**
 * 显示名：优先问宿主 llm 服务的 provider 名称（它在模型选择器里就是那个名字），
 * 问不到就用 provider id 本身 —— 不再维护「id → 中文名」的写死表。
 */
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
