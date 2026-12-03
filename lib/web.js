/**
 * Web 半身的宿主侧数据装配（HTTP 路由 + JSON 快照）。
 *
 * 为什么要有这一层：
 *   dsh-go 原生那套界面（输入框里胶囊 / 详情面板 / 回合脚注）走的是
 *   `ctx.dshGo.strip|panel|turnNote` —— 那是手机 App 的贡献点，Web GUI 里
 *   根本没有 `dshGo` 服务，于是整个 UI 在 Web 端一行都不显示。
 *
 *   余额查询、账本统计、排序/分档这套**逻辑**一行都不用改，缺的只是「谁来画」。
 *   所以这里把已经算好的东西序列化成一份 JSON，交给浏览器半身去画：
 *   - 胶囊文字与颜色：完全复用 badgeText / badgeTone（分档预算、`其他+N`、
 *     `上轮-0.011`、`今日 615` 这些行为一个字都不差）
 *   - 面板四页：用量 / 花费 / 配置 / 添加供应商，字段按 panel.js 的视图逐项对齐
 *
 * 只读：GET 拿快照，POST 改设置 / 增删自定义供应商。
 */

const ROUTE_PREFIX = '/plugins/dsh-go-usage-meter'

/** 大数字压成 1.2M / 34K，与 panel.js 的 fmtTokens 同口径。 */
function fmtTokens(n) {
  const v = typeof n === 'number' && Number.isFinite(n) ? n : 0
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(1)}M`
  if (v >= 1_000) return `${Math.round(v / 1_000)}K`
  return String(Math.round(v))
}

function sendJson(res, status, body) {
  const text = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(text),
  })
  res.end(text)
}

/** 积分制供应商的中文名（面板里的行标签用，与 panel.js 同表）。 */
const CREDIT_LABEL = {
  workbuddy: 'WorkBuddy', trae: 'Trae', doubao: '豆包', qoder: 'Qoder',
  minimax: 'MiniMax', zcode: 'ZCode', codearts: 'CodeArts',
}

/** 面板里「本会话·积分」那行用的短名（与 panel.js 同表）。 */
const CREDIT_SHORT = {
  workbuddy: 'WB', trae: 'Trae', doubao: '豆包', qoder: 'Qd',
  minimax: 'MM', zcode: 'ZCode', codearts: 'CA',
}

/** 与 panel.js 的 providerInfoText() 同口径：自定义供应商的完整接口信息。 */
function providerInfoText(raw) {
  if (!Array.isArray(raw) || raw.length === 0) {
    return '还没有自定义供应商。\n在下面按预设模板添加一家，填好余额接口就能并入排序。'
  }
  const lines = [`共 ${raw.length} 个自定义供应商：`]
  for (const c of raw) {
    lines.push('')
    lines.push(`${c.id}：${c.name ?? c.id}`)
    lines.push(`  ${c.method ?? 'GET'} ${c.url ?? ''}`)
    lines.push(`  取值 ${c.path ?? ''}${c.totalPath ? ` / ${c.totalPath}` : ''} · ${c.kind ?? 'percent'}${c.currency ? ` ${c.currency}` : ''}`)
    if (c.match) lines.push(`  匹配 ${c.match}`)
  }
  return lines.join('\n')
}

/**
 * 把 `ctx.slots` 之外的一切装配成一份快照。
 *
 * 这里**不联网**：只用 lastGoodResults（上一次 fetchAll 的结果，启动时从磁盘
 * 缓存预热）。所以浏览器 5 秒轮询一次也几乎零成本；只有 POST /refresh 才真查。
 */
function buildSnapshot(deps, sessionId, opts = {}) {
  // 每次取数顺带推进「上轮」结算：Web 端没有 strip feed，只能靠轮询驱动。
  try { deps.trackTurn?.(sessionId) } catch {}
  const results = Array.isArray(deps.cachedResults()) ? deps.cachedResults() : []
  const mode = deps.readMode()
  const sort = deps.readSort()
  const strip = deps.readStripDetail()
  const showUnavailable = deps.readShowUnavailable()
  const currentProvider = deps.currentProviderOf(sessionId)
  // 每轮取数顺带推进「上轮」结算。必须在 currentProvider 算出来之后调用
  // （原来放在函数开头，currentProvider 还是 TDZ，异常被 catch 吞掉，
  // 结果一次都没结算，胶囊和面板的「上轮」永远是空的）。
  try {
    const ids = [...new Set([currentProvider, ...results.map((r) => r.id)])].filter(Boolean)
    deps.pollSettle?.(sessionId, ids)
  } catch {}
  const range = opts.range === 'month' ? 'month' : opts.range === 'all' ? 'all' : '7d'
  const chartKind = opts.chartKind === 'bar' ? 'bar' : 'donut'
  const day = typeof opts.day === 'string' ? opts.day : ''
  const shift = Number.isFinite(Number(opts.offset)) ? Number(opts.offset) : 0

  // 图表的锚点：前/后翻页时把日期挪一段（7 天模式按天、按月模式按整月）。
  const anchor = (() => {
    if (shift === 0) return undefined
    const now = new Date()
    if (range === 'month') return new Date(now.getFullYear(), now.getMonth() + shift, 1)
    return new Date(now.getTime() + shift * 86_400_000)
  })()

  const badge = {
    text: deps.webBadge(results, mode, currentProvider, sort, sessionId),
    tone: deps.badgeTone(results, mode, currentProvider) ?? 'muted',
  }

  // ── token / 账本（用量页与花费页共用） ─────────────────────────────────────
  const tk = deps.tokenStats()
  const cs = deps.costStats()
  const display = deps.buildDisplayList(results, deps.readRegistryOverrides())

  // 每家 token 总量：账本 id 与显示 id 往往对不上（custom-token-hub-one#2 vs
  // custom-tokenhub），去掉前缀与 #N 后缀再合并，避免同一家算成两条 ——
  // 与 index.js 的 paint() 用同一套归一化。
  const foldId = (raw) => String(raw).replace(/^(llm:|custom:)/u, '').replace(/#\d+$/u, '')
  const tokenInfo = new Map()
  for (const p of tk.byProvider ?? []) {
    const key = foldId(p.id)
    const info = tokenInfo.get(key) ?? { total: 0, month: 0, unit: p.unit, creditToday: undefined, creditTotal: undefined }
    info.total += p.total ?? 0
    info.month += p.month ?? 0
    if (p.unit === 'credit' || p.unit === 'money') info.unit = p.unit
    if (typeof p.creditToday === 'number') info.creditToday = (info.creditToday ?? 0) + p.creditToday
    if (typeof p.creditTotal === 'number') info.creditTotal = p.creditTotal
    tokenInfo.set(key, info)
  }
  const infoFor = (id) => tokenInfo.get(foldId(id)) ?? tokenInfo.get(String(id))

  // ── 用量页：主卡（4 张） ──────────────────────────────────────────────────
  const cards = display.head.map((m) => {
    const f = deps.formatValue(m, m.result)
    const accs = Array.isArray(m?.result?.accounts) ? m.result.accounts : []
    const unit = m?.unit ?? ''
    const symbol = accs[0]?.currency === 'USD' ? '$'
      : accs[0]?.currency === 'CNY' || !accs[0]?.currency ? '¥' : String(accs[0].currency)
    const accCol = unit === 'credit' ? '积分' : unit === 'money' ? '金额' : unit === 'quota' ? '额度' : '模型'
    const info = infoFor(m.id)
    // ── 这一家到底该念什么 ────────────────────────────────────────────────
    // 规则（用户口径）：有钱念钱、有积分念积分、都没有就念 token。
    // 以前这里是「按 unit 分支 + 各处兜底」，结果同一家在不同位置念的量不同。
    const tokensOf = deps.providerTokensOf?.(m.id) ?? { today: 0, total: 0 }
    const creditTodayRaw = typeof info?.creditToday === "number" ? info.creditToday : deps.creditSpentToday?.(m.id)
    const creditTotalSpent = deps.creditSpentTotal?.(m.id)
    const creditTotalCycle = deps.creditCycleUsed?.(m.id)
    const creditTotalRaw = typeof info?.creditTotal === "number" && info.creditTotal > 0
      ? info.creditTotal
      : typeof creditTotalSpent === "number" && creditTotalSpent > 0
        ? creditTotalSpent
        : typeof creditTotalCycle === "number" ? creditTotalCycle : 0
    const moneyTodayRaw = deps.providerCostToday?.(m.id)?.cost ?? 0
    const moneyTotalRaw = deps.providerCostTotal?.(m.id) ?? 0

    const hasMoney = unit === "money" || moneyTotalRaw > 0 || moneyTodayRaw > 0
    const hasCredit = (creditTodayRaw ?? 0) > 0 || (Number(creditTotalRaw) || 0) > 0
    const kind = hasMoney ? "money" : hasCredit ? "credit" : "token"

    const fmtCredit = (v) => (v < 0.1 ? "<0.1" : v < 1 ? Number(v).toFixed(1) : String(Math.round(v)))

    const lastEntry = deps.lastTurnOf?.(sessionId, m.id)
    const lastTurnText = lastEntry === undefined
      ? ""
      : lastEntry.unit === "token"
        ? `上轮 ${deps.fmtTok?.(lastEntry.tokens ?? 0) ?? 0} tk`
        : lastEntry.unit === "credit"
          ? `上轮 ${fmtCredit(Number(lastEntry.cost) || 0)}`
          : `上轮 ${deps.money(Number(lastEntry.cost) || 0, symbol)}`

    const todayText = kind === "money"
      ? (moneyTodayRaw > 0 ? `今日 ${deps.money(moneyTodayRaw, symbol)}` : "")
      : kind === "credit"
        ? (typeof creditTodayRaw === "number" && creditTodayRaw > 0 ? `今日 ${fmtCredit(creditTodayRaw)}` : "")
        : (tokensOf.today > 0 ? `今日 ${deps.fmtTok?.(tokensOf.today) ?? fmtTokens(tokensOf.today)} tk` : "")

    const totalText = kind === "money"
      ? `总 ${deps.money(moneyTotalRaw, symbol)}`
      : kind === "credit"
        ? `总 ${Math.round(Number(creditTotalRaw) || 0)}`
        : (tokensOf.total > 0 ? `总 ${deps.fmtTok?.(tokensOf.total) ?? fmtTokens(tokensOf.total)} tk` : "")

    const unitLine = `${deps.unitLabel(unit, m.result)} · ${f.text}${m.usable ? "" : " · 不可用"}`
    // 一点数据都没有的家：给个明确说法，别留空白行。
    const subParts = [todayText, totalText].filter((x) => x !== "")
    if (subParts.length === 0) subParts.push("暂无消耗")
    const spend = todayText

    // 用户要的四段：上轮 / 今日 / 总（余额本身在 value 里）。
    const statParts = [lastTurnText, spend, totalText].filter((x) => typeof x === 'string' && x !== '')
    return {
      id: m.id,
      label: m.label,
      value: f.text,
      tone: f.tone ?? 'muted',
      title: `${m.label}  ${f.text}${statParts.length > 0 ? `　${statParts.join('　')}` : ''}`,
      unitLine,
      spend,
      lastTurn: lastTurnText,
      totalText,
      sub: subParts.join(' · '),
      accCols: ['账号', accCol],
      accRows: accs.map((a) => [a.name || '账号', deps.accountCell(a, unit, symbol)]),
    }
  })

  // 其他 N 家：列按「实际有数据的指标」动态出现，没数据的整列不画。
  // 「其他 N 家」不再铺一张 6 列的矩阵（金额/积分/token 三列里总有两列是 —），
  // 改成和上面主卡同一套口径：类型 + 余额 + 今日 + 总，各念各自的量。
  const symOf = (m) => {
    const accs = Array.isArray(m?.result?.accounts) ? m.result.accounts : []
    return accs[0]?.currency === "USD" ? "$" : accs[0]?.currency && accs[0].currency !== "CNY" ? String(accs[0].currency) : "¥"
  }
  const otherRows = display.others.map((m) => {
    const f = deps.formatValue(m, m.result)
    const unit = m?.unit ?? ""
    const sym = symOf(m)
    const t = deps.providerTokensOf?.(m.id) ?? { today: 0, total: 0 }
    const cToday = deps.creditSpentToday?.(m.id) ?? 0
    const cSpent = deps.creditSpentTotal?.(m.id) ?? 0
    const cCycle = deps.creditCycleUsed?.(m.id) ?? 0
    const cTotal = cSpent > 0 ? cSpent : cCycle
    const mToday = deps.providerCostToday?.(m.id)?.cost ?? 0
    const mTotal = deps.providerCostTotal?.(m.id) ?? 0
    const hasMoney = unit === "money" || mTotal > 0 || mToday > 0
    const hasCredit = cToday > 0 || cTotal > 0
    const kind = hasMoney ? "money" : hasCredit ? "credit" : "token"
    const todayText = kind === "money"
      ? (mToday > 0 ? deps.money(mToday, sym) : "—")
      : kind === "credit"
        ? (cToday > 0 ? String(Math.round(cToday * 10) / 10) : "—")
        : (t.today > 0 ? fmtTokens(t.today) : "—")
    const totalText = kind === "money"
      ? deps.money(mTotal, sym)
      : kind === "credit"
        ? String(Math.round(cTotal))
        : (t.total > 0 ? fmtTokens(t.total) : "—")
    const typeText = m?.result?.ok !== true
      ? "不可用"
      : kind === "money" ? "金额" : kind === "credit" ? "积分" : "token"
    return [m.label, typeText, f.text, todayText, totalText]
  })
  const okCount = display.all.filter((m) => m.usable).length
  const hidden = results.filter((r) => !display.all.some((m) => m.id === r.id)).length

  // 顶部三块：今日金额 / 今日积分 / 今日 token，小字带本月与累计。
  // 只放「今日金额」会让人以为今天没花积分、也没跑 token。
  const ut = deps.usageTotals?.() ?? {}
  const sym = cs?.symbol ?? '¥'
  const hero = [
    {
      key: 'money',
      label: '今日金额',
      value: deps.money(ut.money?.today ?? 0, sym),
      sub: [`本月 ${deps.money(ut.money?.month ?? 0, sym)}`, `累计 ${deps.money(ut.money?.total ?? 0, sym)}`],
    },
    {
      key: 'credit',
      label: '今日积分',
      value: String(ut.credits?.today ?? 0),
      sub: [`本月 ${ut.credits?.month ?? 0}`, `累计 ${ut.credits?.total ?? 0}`],
    },
    {
      key: 'token',
      label: '今日 tokens',
      value: fmtTokens(ut.tokens?.today ?? 0),
      sub: [`本月 ${fmtTokens(ut.tokens?.month ?? 0)}`, `累计 ${fmtTokens(ut.tokens?.total ?? 0)}`],
    },
  ]

  const debug = opts.debug === true
    ? {
      turn: deps.debugTurn?.(sessionId) ?? null,
      webTurns: [...(deps.webTurns?.entries?.() ?? [])].slice(0, 5),
      marks: [...(deps.settleMarks?.entries?.() ?? [])].filter(([k]) => k.includes(String(sessionId))).slice(0, 8),
    }
    : undefined

  const usage = {
    hero,
    vendorCount: display.all.length,
    monthTokens: fmtTokens(tk.month ?? 0),
    totalTokens: fmtTokens(tk.total ?? 0),
    cards,
    others: {
      label: display.others.length > 0 ? `其他 ${display.others.length} 家（展开看各家余量）` : '',
      cols: ['供应商', '类型', '余额', '今日', '总'],
      rows: otherRows,
      empty: otherRows.length === 0 ? '没有其他供应商' : '',
    },
    footer: [
      `${okCount} / ${display.all.length} 家正常`,
      (deps.readCustomConfigRaw() ?? []).length > 0 ? `${deps.readCustomConfigRaw().length} 个自定义` : '',
      hidden > 0 && !showUnavailable ? `${hidden} 个已隐藏` : '',
    ].filter((x) => x !== '').join(' · '),
  }

  // ── 花费页 ────────────────────────────────────────────────────────────────
  const chart = deps.chartData(range, anchor)
  const peak = deps.peakStatus()

  // 月份日历：沿用 chartData('month') 的逐日金额/积分/token，前端画热力图。
  const calAnchor = anchor ?? new Date()
  const calData = deps.chartData('month', calAnchor)
  const calYear = calAnchor.getFullYear()
  const calMonth = calAnchor.getMonth() + 1
  const calendar = {
    year: calYear,
    month: calMonth,
    firstWeekday: new Date(calYear, calMonth - 1, 1).getDay(),
    days: (calData.labels ?? []).map((label, i) => ({
      d: Number(label),
      key: `${calYear}-${String(calMonth).padStart(2, '0')}-${String(Number(label)).padStart(2, '0')}`,
      cost: calData.values?.[i] ?? 0,
      credits: calData.credits?.[i] ?? 0,
      tokens: calData.tokens?.[i] ?? 0,
    })),
  }

  // 三个金额同源（日记录小计），避免「今日 3.34 / 累计 3.29」这种对不上。
  const totals = deps.moneyTotals?.() ?? {}
  const moneyRows = [
    ['今日', deps.money(totals.today ?? 0, cs?.symbol ?? '¥')],
    ['本月', deps.money(totals.month ?? 0, cs?.symbol ?? '¥')],
    ['累计', deps.money(totals.total ?? 0, cs?.symbol ?? '¥')],
  ]
  const creditRows = (cs?.creditBreakdown ?? []).map((row) => {
    const label = CREDIT_LABEL[row.id] ?? row.id
    // 「总」的兜底：新接入的供应商第一次查询没有历史快照，today/total 都是 0，
    // 这时用 cycle（= Σ总额-剩余，精确的累计已用量），否则整行看着没消耗过。
    const totalN = Math.round(row.total ?? 0) > 0 ? Math.round(row.total) : Math.round(row.cycle ?? 0)
    // 与胶囊/卡片同一套取整：一位小数，别一处 73.5、一处 74。
    const t1 = Math.round((row.today ?? 0) * 10) / 10
    return [`${label} · 积分`, `今日 ${t1}　总 ${totalN}`]
  })
  const tokenRows = (tk.byProvider ?? [])
    .filter((p) => (p.total ?? 0) > 0)
    .map((p) => [p.label ?? p.id, `${fmtTokens(p.month)} / ${fmtTokens(p.total)}`])

  // 环状图按范围取桶：「全部」看累计，其余看本月（7 天粒度太碎，占比仍按月看）。
  const shareField = range === 'all' ? 'total' : 'month'
  const shareSum = (tk.byProvider ?? []).reduce((n, p) => n + (p[shareField] ?? 0), 0)
  const monthShare = (tk.byProvider ?? []).filter((p) => (p[shareField] ?? 0) > 0)
  const chartPayload = chartKind === 'donut'
    ? {
      kind: 'donut',
      caption: `${range === 'all' ? '累计' : '本月'}合计 ${fmtTokens(shareSum)} tokens · 点图例看各家占比`,
      slices: monthShare.map((p) => ({ label: p.label ?? p.id, value: p[shareField] ?? 0 })),
      categories: [],
      series: [],
    }
    : {
      kind: 'bar',
      caption: `${range === 'all' ? '全部' : range === 'month' ? '本月' : '最近 7 天'}合计 ${deps.money(chart.total ?? 0, cs?.symbol ?? '¥')} · 点柱子看明细`,
      slices: [],
      categories: chart.labels ?? [],
      series: [
        { name: '金额', values: chart.values ?? [] },
        { name: '积分', values: chart.credits ?? [] },
        { name: 'token(M)', values: (chart.tokens ?? []).map((n) => Number(((n ?? 0) / 1_000_000).toFixed(1))) },
      ],
    }

  const modelCards = (Array.isArray(cs?.models) ? cs.models : []).slice(0, 4).map((g, i) => ({
    title: `${g.name}  ${g.calls} 次`,
    badge: i === 0 ? '最多' : '',
    rows: (g.lines ?? []).map((line) => {
      // 按**最后一个** · 切：模型名里本身可能带 · 或空格。
      const text = String(line).trim()
      const cut = text.lastIndexOf('·')
      return cut <= 0 ? [text, ''] : [text.slice(0, cut).trim(), text.slice(cut + 1).trim()]
    }),
  }))

  const cost = {
    symbol: cs?.symbol ?? '¥',
    range,
    offset: shift,
    chartKind,
    moneyRows,
    creditRows,
    tokenRows,
    // 无数据时给一个「确实没有」的说明，而不是空白。
    chart: {
      title: chart.title ?? '',
      total: chart.total ?? 0,
      ...chartPayload,
      empty: chartPayload.slices.length === 0 && chartPayload.categories.length === 0
        ? (chartKind === 'donut' ? '本月还没有 token 记录' : '这段时间还没有记录')
        : '',
    },
    peak: {
      percent: peak?.percent ?? 0,
      label: peak?.label ?? '',
      caption: peak?.caption ?? '',
      tone: peak?.tone ?? 'info',
    },
    peakNote: cs?.peakNote ?? '',
    modelCards,
    heatDay: day,
    calendar,
    heatDetail: day === '' ? [] : deps.dayDetail(day),
    costExtra: [
      ['上一轮 · 当前供应商', (() => {
        const prov = deps.currentProviderOf(sessionId)
        if (prov === undefined || prov === null) return '—'
        const last = deps.lastTurnSpendOf?.(sessionId, prov)
        if (typeof last !== 'number') return '—'
        return CREDIT_LABEL[prov] !== undefined || deps.creditCycleUsed(prov) !== undefined
          ? `${Math.round(last)} 积分`
          : deps.money(last, cs?.symbol ?? '¥')
      })()],
      ['本会话 · 金额', deps.money(deps.sessionCostOf(sessionId), cs?.symbol ?? '¥')],
      ['本会话 · 积分', (() => {
        // 会话级积分（settle 时按 session+provider 累加），不能用今日全站顶替。
        const rows = deps.sessionCreditsOf?.(sessionId) ?? []
        if (rows.length === 0) return '0'
        return rows.map((r) => `${CREDIT_SHORT[r.id] ?? r.id} ${Math.round(r.credits ?? 0)}`).join('　')
      })()],
      ['今日 · 积分', (() => {
        const parts = (cs?.creditBreakdown ?? []).map((r) => `${CREDIT_SHORT[r.id] ?? r.id} ${Math.round(r.today ?? 0)}`)
        return parts.length > 0 ? parts.join('　') : '0'
      })()],
    ],
  }

  // ── 配置页 ────────────────────────────────────────────────────────────────
  const rowOf = (m) => {
    const f = deps.formatValue(m, m.result)
    const spend = deps.spendLineOf(m.id, m.unit)
    return {
      id: m.id,
      label: m.label,
      unit: m.unit,
      usable: m.usable === true,
      pinned: m.pinned === true,
      value: f.text,
      tone: f.tone ?? 'muted',
      note: `${deps.unitLabel(m.unit, m.result)}${spend ? ` · ${spend}` : ''}${m.usable ? '' : ' · 不可用'}`,
    }
  }
  const isCustom = (m) => String(m.id).startsWith('custom:')
  const providers = {
    official: display.all.filter((m) => !isCustom(m) && String(m.id).startsWith('deepseek')).map(rowOf),
    external: display.all.filter((m) => !isCustom(m) && !String(m.id).startsWith('deepseek')).map(rowOf),
    custom: display.all.filter(isCustom).map(rowOf),
  }
  const customRaw = deps.readCustomConfigRaw() ?? []

  return {
    ok: true,
    ...(debug === undefined ? {} : { debug }),
    at: Date.now(),
    badge,
    settings: { mode, sort, showUnavailable, strip },
    currentProvider: currentProvider ?? null,
    modeNote: deps.modeNoteText(mode, currentProvider, results),
    usage,
    cost,
    providers,
    providerInfo: providerInfoText(customRaw),
    custom: customRaw.map((e) => ({
      id: e.id,
      name: e.name ?? e.id,
      url: e.url ?? '',
      path: e.path ?? '',
      method: e.method ?? 'GET',
      kind: e.kind ?? 'percent',
    })),
  }
}

/**
 * 注册路由。
 *
 * `webServer` 在 web 组合里比插件晚发布，所以必须 `ctx.inject(['webServer'])`
 * 而不是 apply 时 `ctx.get('webServer')` —— 后者在那时是 undefined，
 * 路由永远不会注册上，浏览器侧一直是 404。
 */
export function mountWebApi(ctx, deps, logger) {
  try {
    ctx.inject(['webServer'], (scoped) => {
      const server = scoped.webServer
      scoped.effect(() => server.register({
        kind: 'prefix',
        path: ROUTE_PREFIX,
        handler: async (req, res) => {
          const url = new URL(req.url ?? '/', 'http://127.0.0.1')
          const path = url.pathname.slice(ROUTE_PREFIX.length) || '/'
          const q = url.searchParams
          const readOpts = () => ({
            range: ['month', 'all'].includes(q.get('range')) ? q.get('range') : '7d',
            chartKind: q.get('chart') === 'bar' ? 'bar' : 'donut',
            day: q.get('day') ?? '',
            offset: q.get('offset') ?? '0',
            debug: q.get('debug') === '1',
          })
          const sessionOf = () => q.get('session') ?? undefined
          try {
            if (path === '/status' || path === '/') {
              if (req.method !== 'GET' && req.method !== 'HEAD') {
                return sendJson(res, 405, { ok: false, error: 'method' })
              }
              const snapshot = buildSnapshot(deps, sessionOf(), readOpts())
              if (req.method === 'HEAD') {
                res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
                return res.end()
              }
              return sendJson(res, 200, snapshot)
            }
            if (path === '/refresh') {
              if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method' })
              await deps.fetchAll()
              return sendJson(res, 200, buildSnapshot(deps, sessionOf(), readOpts()))
            }
            if (path === '/settings') {
              if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method' })
              const patch = (await readBody(req)) ?? {}
              if (patch.mode === 'all' || patch.mode === 'current') deps.writeMode(patch.mode)
              if (patch.sort === 'asc' || patch.sort === 'desc') deps.writeSort(patch.sort)
              if (typeof patch.showUnavailable === 'boolean') deps.writeShowUnavailable(patch.showUnavailable)
              if (patch.strip === 'compact' || patch.strip === 'normal' || patch.strip === 'full') {
                deps.writeStripDetail(patch.strip)
              }
              return sendJson(res, 200, buildSnapshot(deps, sessionOf(), readOpts()))
            }
            if (path === '/custom' && req.method === 'POST') {
              const body = (await readBody(req)) ?? {}
              if (body.action === 'delete') {
                const ok = deps.deleteCustomEntry(String(body.id ?? '').trim())
                return sendJson(res, ok ? 200 : 500, {
                  ok,
                  error: ok ? undefined : '删除失败',
                  ...buildSnapshot(deps, sessionOf(), readOpts()),
                })
              }
              // 表单字段与 panel.js 的 TEXT_FIELDS 同名：path / headers / totalPath …
              const normalized = deps.normalizeCustomEntry({
                id: body.id,
                name: body.name,
                short: body.short,
                url: body.url,
                method: body.method,
                headers: body.headers,
                body: body.body,
                path: body.path,
                totalPath: body.totalPath,
                kind: body.kind,
                currency: body.currency,
                match: body.match,
              })
              if (!normalized.ok) return sendJson(res, 400, { ok: false, error: normalized.reason })
              const ok = deps.upsertCustomEntry(normalized.entry)
              return sendJson(res, ok ? 200 : 500, {
                ok,
                error: ok ? undefined : '写文件失败',
                message: ok ? `已保存 ${normalized.entry.id}（${normalized.entry.name}）` : undefined,
                ...buildSnapshot(deps, sessionOf(), readOpts()),
              })
            }
            return sendJson(res, 404, { ok: false, error: 'not found' })
          } catch (error) {
            logger?.warn?.(`dsh-go-usage-meter: web route failed: ${String(error?.message ?? error)}`)
            try {
              return sendJson(res, 500, { ok: false, error: String(error?.message ?? error) })
            } catch { /* 已发出 */ }
          }
        },
      }), 'dsh-go-usage-meter: web api')
    })
  } catch (error) {
    logger?.warn?.(`dsh-go-usage-meter: web api not mounted: ${String(error?.message ?? error)}`)
  }
}

function readBody(req) {
  return new Promise((resolve) => {
    let raw = ''
    req.on('data', (chunk) => {
      raw += chunk
      if (raw.length > 1_000_000) req.destroy()
    })
    req.on('end', () => {
      try { resolve(JSON.parse(raw || '{}')) } catch { resolve({}) }
    })
    req.on('error', () => resolve({}))
  })
}
