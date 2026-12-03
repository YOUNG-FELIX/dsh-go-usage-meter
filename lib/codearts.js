/**
 * CodeArts（华为云 CodeArts Agent）积分读取器。
 *
 * 为什么单独一个文件：
 *   CodeArts 不走 channel-pack，也不走 ctx.llm.listProviders() 的通用余额探测。
 *   它由 dsh-codearts 插件持有账号，凭证是华为云 IAM 的 AK/SK + STS security_token，
 *   上游接口必须叠一层 `SDK-HMAC-SHA256` 签名才回 200
 *   （只带 x-auth-token 会被 APIG 拒：`401 APIG.0301 decrypt token fail`，
 *    签名缺失/形状不对则是 `400 APIG.0602 invalid token format`）。
 *
 * 数据从哪来（宿主侧真实文件，不猜）：
 *   `$DSH_HOME/.codearts-accounts.json`
 *     { version, order: [userId...], accounts: { [userId]: {
 *         token, accessKeyId, secretAccessKey, refreshToken, dpopPrivateKey,
 *         clientId, expiration, userId, userName, domainId, label, storedAt } } }
 *   注意字段名：`token` 就是 STS security_token（不是 Bearer token），
 *   签名的 X-Security-Token 与 x-auth-token 都用它。`expiration` 是 ISO 时间。
 *
 * 上游接口（实测 200）：
 *   GET https://snap-access.cn-north-4.myhuaweicloud.com/snap-manager/v1/statistics/plugin
 *     积分体系：metrics[].name = usageTotalPackageCredit（主口径）
 *       → package_credit_amount / package_credit_used / package_credit_remain
 *         / package_credit_expiring_amount（金额都是字符串形式的数字）
 *     套餐：package.package_name_cn（体验版/专业版…）、package.status（normal 等）
 *     周期：start_date / end_date（额度重置区间）
 *   GET https://opengw.developer.huaweicloud.com/api/v1/user/tokens/balance
 *     日/月 token 额度与余额（次要口径，失败只是缺席，不算整家失败）
 *
 * 不做的：
 *   - 不刷新 token：那是 dsh-codearts 的 keeper 的事。这里只读现有凭证；
 *     过期就如实报「凭证过期」，让用户在 CodeArts 卡片里重新登录。
 *   - 不写任何文件、不改账号状态，只读 + 只发 GET。
 *   - 任何异常都收敛成 {ok:false, reason}，绝不 throw。
 */
import { createHash, createHmac } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const DSH_HOME = process.env.DSH_HOME || join(homedir(), '.dsh')
const ACCOUNTS_FILE = join(DSH_HOME, '.codearts-accounts.json')
const TIMEOUT_MS = 20000

const SNAP_HOST = 'https://snap-access.cn-north-4.myhuaweicloud.com'
const BENEFIT_HOST = 'https://opengw.developer.huaweicloud.com'
const EP_STATISTICS = '/snap-manager/v1/statistics/plugin'
const EP_TOKEN_BALANCE = '/api/v1/user/tokens/balance'

const ALGO = 'SDK-HMAC-SHA256'

/* ── 华为云 SDK-HMAC-SHA256 签名（与官方 AgentKernel 一致）──────────────── */

function sha256Hex(buf) {
  return createHash('sha256').update(buf).digest('hex')
}

function hmacHex(key, msg) {
  return createHmac('sha256', key).update(msg).digest('hex')
}

/** X-Sdk-Date：20060102T150405Z（UTC，无毫秒）。 */
function sdkDate(d = new Date()) {
  const p = (n, w = 2) => String(n).padStart(w, '0')
  return (
    `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}` +
    `T${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}Z`
  )
}

function canonicalURI(path) {
  let out = path.split('/').map((s) => encodeURIComponent(s)).join('/')
  if (!out.endsWith('/')) out += '/'
  return out
}

function canonicalQuery(raw) {
  if (!raw) return ''
  const params = new URLSearchParams(raw)
  const keys = [...new Set(params.keys())].sort()
  const parts = []
  for (const k of keys) {
    for (const v of params.getAll(k).sort()) {
      parts.push(`${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
    }
  }
  return parts.join('&')
}

/**
 * 给一次 GET 加盖签名头。
 * 返回可直接交给 fetch 的 { url, headers }。
 */
function signedHeaders(url, cred, extraHeaders = {}) {
  const u = new URL(url)
  const headers = {
    'Content-Type': 'application/json',
    'X-Language': 'zh-cn',
    'X-Security-Token': cred.securityToken,
    ...extraHeaders,
  }
  const xDate = sdkDate()
  headers['X-Sdk-Date'] = xDate
  const payloadHash = sha256Hex(Buffer.from(''))
  headers['X-Sdk-Content-Sha256'] = payloadHash

  // 参与签名的头：全部小写、trim，再补 host，按名排序
  const all = Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v).trim()])
  all.push(['host', u.host])
  all.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))

  let canonicalHeaders = ''
  const signed = []
  for (const [k, v] of all) {
    canonicalHeaders += `${k}:${v}\n`
    signed.push(k)
  }
  const signedHeadersStr = signed.join(';')
  const canonicalRequest = [
    'GET',
    canonicalURI(u.pathname),
    canonicalQuery(u.search.slice(1)),
    canonicalHeaders,
    signedHeadersStr,
    payloadHash,
  ].join('\n')
  const stringToSign = [ALGO, xDate, sha256Hex(canonicalRequest)].join('\n')
  const signature = hmacHex(cred.secretAccessKey, stringToSign)
  headers['Authorization'] =
    `${ALGO} Access=${cred.accessKeyId}, ` +
    `SignedHeaders=${signedHeadersStr}, Signature=${signature}`
  return { url, headers }
}

async function signedGet(url, cred) {
  const { url: target, headers } = signedHeaders(url, cred)
  const signal = AbortSignal.timeout(TIMEOUT_MS)
  const resp = await fetch(target, { method: 'GET', headers, signal })
  const text = await resp.text().catch(() => '')
  if (!resp.ok) {
    const err = new Error(`HTTP ${resp.status} ${text.replace(/\s+/g, ' ').slice(0, 160)}`.trim())
    err.status = resp.status
    throw err
  }
  try {
    return JSON.parse(text)
  } catch {
    throw new Error('上游返回的不是 JSON')
  }
}

/* ── 响应解析 ──────────────────────────────────────────────────────────── */

function asRecord(v) {
  return typeof v === 'object' && v !== null ? v : {}
}

function asArray(v) {
  return Array.isArray(v) ? v : []
}

/** 上游用 -1 表示「该指标不适用」，负数一律当没有而不是 0。 */
function nonNegative(v) {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined
}

function numOrZero(v) {
  return nonNegative(v) ?? 0
}

function metricNamed(metrics, name) {
  for (const item of asArray(metrics)) {
    const m = asRecord(item)
    if (String(m.name ?? '') === name) return m
  }
  return undefined
}

/** 主口径：usageTotalPackageCredit。 */
function parseCredit(statistics) {
  const body = asRecord(statistics)
  const metric = metricNamed(body.metrics, 'usageTotalPackageCredit')
  if (metric === undefined) return undefined
  const total = nonNegative(metric.package_credit_amount)
  const used = nonNegative(metric.package_credit_used)
  const remain = nonNegative(metric.package_credit_remain)
  if (total === undefined && used === undefined && remain === undefined) return undefined
  const pkg = asRecord(body.package)
  return {
    planName: String(pkg.package_name_cn ?? pkg.package_name_en ?? '').trim(),
    total: numOrZero(total),
    used: numOrZero(used),
    remain: numOrZero(remain),
    expiring: numOrZero(metric.package_credit_expiring_amount),
    periodStart: String(body.start_date ?? '').trim(),
    periodEnd: String(body.end_date ?? '').trim(),
  }
}

/* ── 账号读取 ──────────────────────────────────────────────────────────── */

function readAccounts() {
  if (!existsSync(ACCOUNTS_FILE)) return []
  let doc
  try {
    doc = JSON.parse(readFileSync(ACCOUNTS_FILE, 'utf8'))
  } catch {
    return []
  }
  const accounts = asRecord(doc.accounts)
  const order = Array.isArray(doc.order) ? doc.order : Object.keys(accounts)
  return order
    .map((id) => {
      const a = asRecord(accounts[id])
      if (a.accessKeyId === undefined || a.secretAccessKey === undefined) return undefined
      return { id: String(id), ...a }
    })
    .filter(Boolean)
}

/** 凭证是否已过期（expiration 是 ISO 时间）。给 60 秒宽限。 */
function expiresAtMs(account) {
  const raw = String(account.expiration ?? '')
  const t = Date.parse(raw)
  return Number.isFinite(t) ? t : undefined
}

function isExpired(account) {
  const t = expiresAtMs(account)
  return t !== undefined && t <= Date.now() - 60_000
}

/* ── 单个账号 ──────────────────────────────────────────────────────────── */

async function fetchCodeArtsAccount(account) {
  if (isExpired(account)) throw new Error('凭证已过期，请在 CodeArts 卡片重新登录')

  const cred = {
    accessKeyId: String(account.accessKeyId),
    secretAccessKey: String(account.secretAccessKey),
    securityToken: String(account.token ?? ''),
  }

  const statistics = await signedGet(`${SNAP_HOST}${EP_STATISTICS}`, cred)
  const credit = parseCredit(statistics)
  if (credit === undefined) throw new Error('响应里没有积分指标')

  // 次要口径：token 余额。失败只是缺席，不能让主数字跟着没掉。
  let tokens
  try {
    const balance = asRecord(asRecord(await signedGet(`${BENEFIT_HOST}${EP_TOKEN_BALANCE}`, cred)).result)
    if (nonNegative(balance.total_balance) !== undefined || nonNegative(balance.total_quota) !== undefined) {
      tokens = {
        dailyLimit: numOrZero(balance.daily_token_limit),
        dailyUsed: numOrZero(balance.daily_tokens_used),
        monthlyLimit: numOrZero(balance.monthly_token_limit),
        monthlyUsed: numOrZero(balance.monthly_tokens_used),
        balance: numOrZero(balance.total_balance),
      }
    }
  } catch {
    /* 忽略：token 额度缺席不影响积分 */
  }

  const percent =
    credit.total > 0 ? Math.round((credit.remain / credit.total) * 1000) / 10 : 0

  return {
    remain: credit.remain,
    total: credit.total,
    consumed: credit.used,
    percent,
    ...(credit.expiring > 0 ? { expiring: credit.expiring } : {}),
    ...(credit.periodEnd !== '' ? { periodEnd: credit.periodEnd } : {}),
    ...(credit.planName !== '' ? { plan: credit.planName } : {}),
    ...(tokens === undefined ? {} : { tokens }),
    unit: 'credit',
  }
}

/* ── 对外入口 ──────────────────────────────────────────────────────────── */

/**
 * 查所有 CodeArts 账号的积分，汇总成面板能用的结果。
 *
 * 返回：
 *   {}                                          → 没装 CodeArts / 没登录账号
 *   { codearts: { ok, kind, accounts, note, warnings? } }
 *
 * 规则：
 *   - 所有账号都失败才 ok:false，并附各自原因
 *   - 有账号成功就 ok:true，失败的那些放进 warnings
 *   - 绝不 throw
 */
export async function fetchCodeArtsUsage() {
  let accounts
  try {
    accounts = readAccounts()
  } catch {
    return {}
  }
  if (accounts.length === 0) return {}

  const results = await Promise.allSettled(
    accounts.map(async (account) => {
      const value = await fetchCodeArtsAccount(account)
      const name = String(account.userName ?? account.id)
      return {
        name,
        id: account.id,
        remain: value.remain,
        total: value.total,
        consumed: value.consumed,
        percent: value.percent,
        ...(value.expiring === undefined ? {} : { expiring: value.expiring }),
        ...(value.periodEnd === undefined ? {} : { periodEnd: value.periodEnd }),
        ...(value.plan === undefined ? {} : { plan: value.plan }),
        ...(value.tokens === undefined ? {} : { tokens: value.tokens }),
        unit: value.unit,
      }
    }),
  )

  const rows = []
  const errors = []
  results.forEach((r, i) => {
    const name = String(accounts[i]?.userName ?? accounts[i]?.id ?? 'codearts')
    if (r.status === 'fulfilled') rows.push(r.value)
    else errors.push(`${name}: ${String(r.reason?.message ?? r.reason).slice(0, 40)}`)
  })

  if (rows.length === 0) {
    return {
      codearts: {
        id: 'codearts',
        label: 'CodeArts',
        ok: false,
        reason: errors.join('; ') || '没有可用账号',
      },
    }
  }

  return {
    codearts: {
      id: 'codearts',
      label: 'CodeArts',
      ok: true,
      kind: 'credit',
      accounts: rows.map(({ unit: _unit, ...rest }) => rest),
      note: `CodeArts 账号 · ${rows.length} 个`,
      ...(errors.length > 0 ? { warnings: errors } : {}),
    },
  }
}

export default fetchCodeArtsUsage
