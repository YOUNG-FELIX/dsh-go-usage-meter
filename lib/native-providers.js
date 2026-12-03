/**
 * 通用供应商枚举：直接问宿主「原生模型选择器看到哪些 provider」。
 *
 * 原生选择器（dsh-api-session-controller 的 buildModelCatalog）用的就是
 * `ctx.llm.listProviders()` + `ctx.llm.listModels(id)`。这里照抄同一条路，
 * 于是**任何新装的桥接插件**（qoder / workbuddy / trae / 以后别的）都会自动
 * 出现在用量面板里，不需要为每家再写一个读取器。
 *
 * 拿不到余额时**不编造数字**：返回 kind:'token' + 模型数，面板显示「已连接 · N 模型」。
 * 有专用余额读取器的（deepseek/trae/workbuddy/doubao/qoder）由那边的结果覆盖，
 * 这里只补「没人认领」的 provider，避免重复行。
 */

/** 已经有专用读取器的 provider：native 枚举时不重复列出。 */
// 已有专属读取器的供应商：native-providers 只给它们补「模型数」这类信息，
// 不再生成「已连接 · N 个模型（余额接口未公开）」这条占位结果去和真数据抢位。
// minimax / zcode 已由 channel-pack.js 读积分，必须登记在这里，
// 否则会出现同一家两条结果（一条有积分、一条只有模型数）。
/**
 * 本插件**自己**有专用读取器的供应商 —— 原生枚举要跳过它们，否则同一家会出现
 * 两行（一行有余额、一行只有模型数）。
 *
 * 这里只放「读取器写在这个插件里」的几家：deepseek / workbuddy / doubao / qoder。
 * 其余（trae / minimax / zcode / codearts / 以及上游以后新加的任何频道供应商）
 * **不写死**，由 index.js 的 fetchAll 在拿到实际结果后动态过滤（见
 * `filterNativeDuplicates`）—— 这样上游加一家频道供应商，这里不用改。
 */
const COVERED = new Set([
  'deepseek-account', 'deepseek', 'workbuddy', 'doubao', 'qoder', 'qoder-global',
])

/**
 * @param llm - 宿主 llm 服务（ctx.llm）
 * @returns 结果数组，形状与其它读取器一致：{ok, kind, accounts, note, id, label}
 */
export async function fetchNativeProvidersUsage(llm, knownIds = []) {
  if (llm === undefined || llm === null || typeof llm.listProviders !== 'function') return []

  let providers = []
  try {
    providers = llm.listProviders() || []
  } catch {
    return []
  }

  // 已知 id（llm-pi-ai 文件读出来的 `llm:custom-xxx`）如果和原生 provider
  // `custom-xxx` 指向同一个网关，就不要再列一遍——否则面板里同一家出现两行，
  // 一行有余额、一行只有模型数，看起来像两个不同的供应商。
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
