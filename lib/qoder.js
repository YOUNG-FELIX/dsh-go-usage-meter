/**
 * Qoder（@dmh2002/dsh-connect-qoder）余额读取器，按账号逐个查。
 * 插件 `bin.js status` 每区域只取 `vault[0]`，多 PAT 只能看到一家；
 * 这里复用 `QoderAccountStore` + `QoderUpstreamClient` 遍历账号池。
 * 用量接口 `GET {gateway}/sash/api/v2/me/usage` 认证要 jobToken 交换出的
 * `jt-…`（两次交换 + 设备风控头）。所以必须借插件自己的客户端，不能自己拼请求；
 * 裸 PAT 直打回 401 TOKEN_EXPIRE。内部模块名带构建 hash，按前缀发现，类名按两键取。
 */
import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { pathToFileURL } from 'node:url'

const DSH_HOME = process.env.DSH_HOME || join(homedir(), '.dsh')
const CACHE_MS = 3 * 60 * 1000

let cache = { at: 0, value: null }

/** 在 $DSH_HOME/profiles/<name>/node_modules 里找 qoder 插件根目录。 */
function findPluginRoot() {
  const profiles = join(DSH_HOME, 'profiles')
  if (!existsSync(profiles)) return undefined
  let names = []
  try { names = readdirSync(profiles) } catch { return undefined }
  for (const name of names) {
    const root = join(profiles, name, 'node_modules', '@dmh2002', 'dsh-connect-qoder')
    if (existsSync(join(root, 'lib'))) return root
  }
  return undefined
}

/** 加载插件内部的客户端模块（文件名带 hash，按前缀找）。 */
async function loadInternals(root) {
  const libDir = join(root, 'lib')
  const file = readdirSync(libDir).find((x) => /^host-heartbeat-.*\.js$/u.test(x))
  if (file === undefined) throw new Error('找不到 host-heartbeat 模块')
  const mod = await import(pathToFileURL(join(libDir, file)).href)
  const Store = mod.d ?? mod.QoderAccountStore
  const Client = mod.b ?? mod.QoderUpstreamClient
  if (typeof Store !== 'function' || typeof Client !== 'function') {
    throw new Error('qoder 内部模块导出不匹配')
  }
  return { Store, Client }
}

/**
 * 查询 Qoder 所有账号的剩余额度。
 * @returns {Promise<{ok:boolean, accounts?:Array, reason?:string}>}
 */
export async function fetchQoderUsage(opts = {}) {
  const force = opts?.force === true
  if (!force && cache.value !== null && Date.now() - cache.at < CACHE_MS) return cache.value

  const root = findPluginRoot()
  if (root === undefined) {
    const v = { ok: false, status: 'absent', reason: '未安装 dsh-connect-qoder' }
    cache = { at: Date.now(), value: v }
    return v
  }

  let internals
  try {
    internals = await loadInternals(root)
  } catch (error) {
    const v = { ok: false, status: 'error', reason: `Qoder 模块加载失败：${String(error?.message ?? error).slice(0, 50)}` }
    cache = { at: Date.now(), value: v }
    return v
  }

  const { Store, Client } = internals
  const accounts = []
  const errors = []

  for (const region of ['cn', 'global']) {
    let vault = []
    try {
      vault = await new Store(region).vaultAccounts()
    } catch { continue }
    if (vault.length === 0) continue

    const client = new Client(region)
    const results = await Promise.allSettled(vault.map((a) => client.fetchUsage(a.pat)))
    results.forEach((r, i) => {
      const cred = vault[i]
      const name = String(cred?.accountName ?? cred?.id ?? `#${i + 1}`)
      if (r.status !== 'fulfilled') {
        errors.push(`${name}: ${String(r.reason?.message ?? r.reason).slice(0, 30)}`)
        return
      }
      // 额度按池计：基础包 userQuota + 加购包 addOnQuota（另可选 orgResourcePackage）。
      // 只算 userQuota 会漏掉加购，与插件面板数字对不上。
      const usage = r.value ?? {}
      const pools = [usage.userQuota, usage.addOnQuota]
        .filter((q) => q && typeof q.total === 'number' && q.total > 0)
      if (pools.length === 0) {
        errors.push(`${name}: 没有额度字段`)
        return
      }
      const poolSum = (k) => pools.reduce((s, q) => s + (typeof q[k] === 'number' ? q[k] : 0), 0)
      const remain = poolSum('remaining')
      const total = poolSum('total')
      const consumed = poolSum('used')
      accounts.push({
        name: region === 'cn' ? name : `${name} (global)`,
        id: String(cred?.id ?? name),
        remain,
        total,
        consumed,
        percent: total > 0 ? remain / total * 100 : 0,
        // 分池明细：展开时能看到「基础 / 加购」各剩多少
        pools: pools.map((q) => ({
          label: q === usage.userQuota ? '基础' : '加购',
          remain: typeof q.remaining === 'number' ? q.remaining : (q.total - (q.used ?? 0)),
          total: q.total,
        })),
        expiresAt: typeof usage.expiresAt === 'number' ? usage.expiresAt : undefined,
      })
    })
  }

  let value
  if (accounts.length === 0) {
    value = { ok: false, reason: `Qoder 查询失败：${errors.join('; ') || '没有可用账号'}` }
  } else {
    value = { ok: true, accounts, ...(errors.length > 0 ? { warnings: errors } : {}) }
  }
  cache = { at: Date.now(), value }
  return value
}

export default fetchQoderUsage
