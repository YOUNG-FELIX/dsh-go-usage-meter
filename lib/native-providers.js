/**
 * 通用供应商枚举：直接问宿主原生模型选择器看到哪些 provider。
 * 与宿主 buildModelCatalog 同一条路：ctx.llm.listProviders() + listModels(id)，
 * 新装的桥接插件会自动出现在用量面板，不必每家有读取器。
 * 无余额接口时不编造数字：返回 kind:'token' + 模型数。
 */

/** 本插件自带专用读取器的 provider：原生枚举跳过，否则同一家两行。 */
/** 其余频道供应商由 index.js fetchAll 动态去重，不写死。 */
const COVERED = new Set([
  'deepseek-account', 'deepseek', 'workbuddy', 'doubao', 'qoder', 'qoder-global',
  // Trae 有专用读取器（trae.js 查积分）：不跳过的话原生枚举会再出一条只有模型数的
  // token 行，被注册表的 credit 单位渲染成红色的「0 积分」。
  'trae',
])

/**
 * @param llm 宿主 ctx.llm 服务
 * @returns 与其它读取器同形状：{ok, kind, accounts, note, id, label}
 */
export async function fetchNativeProvidersUsage(llm, knownIds = []) {
  if (llm === undefined || llm === null || typeof llm.listProviders !== 'function') return []

  let providers = []
  try {
    providers = llm.listProviders() || []
  } catch {
    return []
  }

  // 已知 id（llm:custom-xxx）与原生 provider 同网关时跳过，否则同一家两行。
  const known = new Set((knownIds || []).map((x) => String(x)))
  const baseOf = (x) => String(x).replace(/^(llm:|custom:)/u, '')
  const knownBases = new Set([...known].map(baseOf))

  const out = []
  await Promise.all(providers.map(async (provider) => {
    const id = String(provider?.id ?? '')
    if (id === '' || COVERED.has(id)) return
    if (known.has(id) || known.has(`llm:${id}`) || knownBases.has(baseOf(id))) return
    let models = []
    try {
      models = await llm.listModels(id)
    } catch {
      models = []
    }
    const n = Array.isArray(models) ? models.length : 0
    // 一个模型都没列出来 → 这条路由现在不可用，不占一行
    if (n === 0) return
    out.push({
      id,
      label: String(provider?.name ?? id),
      ok: true,
      kind: 'token',
      accounts: [{ name: String(provider?.name ?? id), models: n }],
      note: `已连接 · ${n} 个模型（余额接口未公开）`,
    })
  }))
  return out
}

export default fetchNativeProvidersUsage
