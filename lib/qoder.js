/**
 * Qoder（@dmh2002/dsh-connect-qoder）余额读取器 —— **按账号逐个查**。
 *
 * 为什么不用插件 CLI：`bin.js status` 每个区域只取 `vault[0]`（第一个账号），
 * 有多个 PAT 时只能看到一家。这里直接复用插件内部的
 * `QoderAccountStore` + `QoderUpstreamClient`，遍历账号池逐个 `fetchUsage`。
 *
 * 为什么不能像 llm-pi-ai 那样打 /user/balance：
 *   用量接口是 `GET {gateway}/sash/api/v2/me/usage`，认证要 jobToken 交换产出的
 *   `jt-…`（两次交换 + 设备风控头），裸 PAT 回 401 TOKEN_EXPIRE。
 *   所以必须借插件自己的客户端，不能自己拼请求。
 *
 * 内部模块文件名带构建 hash（`host-heartbeat-<hash>.js`），这里按前缀发现，
 * 插件升级换 hash 也能跟上；导出的类名同样按两个可能的键取。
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
export async function fetchQoderUsage() {
  if (cache.value !== null && Date.now() - cache.at < CACHE_MS) return cache.value

  const root = findPluginRoot()
  if (root === undefined) {
    const v = { ok: false, reason: '未安装 dsh-connect-qoder' }
    cache = { at: Date.now(), value: v }
    return v
  }

  let internals
  try {
    internals = await loadInternals(root)
  } catch (error) {
    const v = { ok: false, reason: `Qoder 模块加载失败：${String(error?.message ?? error).slice(0, 50)}` }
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
      // Qoder 的额度是**多个池子**：基础包 userQuota + 加购包 addOnQuota
      // （还有可选的 orgResourcePackage）。只算 userQuota 会漏掉加购那部分——
      // 实测 qoder198 基础剩 145 + 加购 500 = 645，和插件面板上的数字一致。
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
