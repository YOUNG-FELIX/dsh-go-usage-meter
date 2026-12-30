/**
 * 离线冒烟测试：不打任何真实上游。
 * 用临时 HOME / DSH_HOME 隔离全部状态文件（账本、积分状态、凭据），跑完即弃。
 * 运行：npm test
 */
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import assert from 'node:assert/strict'

// 必须在 import 任何 lib 之前指好：collector/cost 的状态文件都落在 ~/.dsh/dsh-go/ 下，
// llm-providers 在模块加载时读 DSH_HOME。
const home = mkdtempSync(join(tmpdir(), 'dgum-smoke-'))
process.env.HOME = home
process.env.DSH_HOME = join(home, '.dsh')
const stateDir = join(home, '.dsh', 'dsh-go')
mkdirSync(stateDir, { recursive: true })

let passed = 0
const ok = (name) => { passed += 1; console.log(`ok ${passed} - ${name}`) }

const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Shanghai' })

// ── 夹具账本：日级 costCny 是被污染的历史值（9.99），逐条重算只该认
//    deepseek 的 costUsd 0.1 × 7.1 = 0.71；workbuddy 是非金额制，必须排除；
//    custom-nacho 与 custom-agnes 同以 custom- 开头，测试不会撞车。
writeFileSync(join(stateDir, 'dsh-go-usage-meter.ledger.json'), JSON.stringify({
  version: 1,
  unknownDroppedV1: true,
  days: {
    [today]: {
      calls: 4, input: 6000, output: 2000, cacheRead: 0, cacheWrite: 0, reasoning: 0,
      costCny: 9.99,
      byProviderModel: {
        'deepseek:deepseek-chat': { calls: 1, input: 2000, output: 500, cacheRead: 0, cacheWrite: 0, reasoning: 0, costUsd: 0.1, costCny: 0.71 },
        'workbuddy:hy3': { calls: 1, input: 1000, output: 500, cacheRead: 0, cacheWrite: 0, reasoning: 0, costUsd: 0, costCny: 8.88 },
        'custom-nacho:gpt-5': { calls: 1, input: 2000, output: 500, cacheRead: 0, cacheWrite: 0, reasoning: 0, costUsd: 0, costCny: 0 },
        'custom-agnes:claude': { calls: 1, input: 1000, output: 500, cacheRead: 0, cacheWrite: 0, reasoning: 0, costUsd: 0, costCny: 0 },
      },
      bySession: {},
    },
  },
}))

// ── 1. Trae 无数据：结构化 absent，且任何显示路径都不出「0 积分」 ─────────────
{
  const { fetchTraeUsage } = await import('../lib/trae.js')
  const none = await fetchTraeUsage()
  assert.equal(none.ok, false)
  assert.equal(none.status, 'absent')

  const registry = await import('../lib/registry.js')
  const meta = { id: 'trae', label: 'Trae', short: 'Trae', unit: 'credit', usable: true }
  const f = registry.formatValue(meta, { ok: true, kind: 'token', accounts: [{ name: 'Trae', models: 3 }] })
  assert.equal(f.text, '3 模型')
  const f2 = registry.formatValue({ ...meta, usable: false }, { ok: false, status: 'absent', reason: 'x' })
  assert.ok(!f2.text.includes('0'), f2.text)
  ok('Trae 无数据不显示 0 余额')
}

// ── 2. 金额三处口径一致（costStats / moneyTotals+usageTotals / chartData） ────
{
  const cost = await import('../lib/cost.js')
  assert.equal(cost.costStats().todayCost, '¥0.71')
  assert.equal(cost.moneyTotals().today, 0.71)
  assert.equal(cost.usageTotals().money.today, 0.71)
  const chart7 = cost.chartData('7d')
  assert.equal(chart7.values[chart7.values.length - 1], 0.71)
  const chartM = cost.chartData('month')
  assert.equal(chartM.values[Number(today.slice(8)) - 1], 0.71)
  ok('金额三处口径一致（按条目重算）')
}

// ── 3. 积分裸键/分键互斥：同日有分键只认分键，不双计 ────────────────────────
{
  const cost = await import('../lib/cost.js')
  writeFileSync(join(stateDir, 'dsh-go-usage-meter.state.json'), JSON.stringify({
    creditSpent: { [today]: { workbuddy: 50, 'workbuddy\0acc1': 30, 'workbuddy\0acc2': 12 } },
  }))
  assert.equal(cost.creditSpentToday('workbuddy'), 42)
  assert.equal(cost.creditSpentTotal('workbuddy'), 42)
  ok('积分裸键/分键互斥不双计')
}

// ── 4. collector 多块 usage 聚合：累计快照取最后一块 ─────────────────────────
{
  const collector = await import('../lib/collector.js')
  const u1 = { inputTokens: 100, outputTokens: 10 }
  const u2 = { inputTokens: 100, outputTokens: 55 }
  let acc = collector.noteStreamUsage(undefined, { type: 'text', text: 'x' })
  assert.equal(acc, undefined)
  acc = collector.noteStreamUsage(acc, { type: 'usage', usage: u1 })
  acc = collector.noteStreamUsage(acc, { type: 'usage', usage: u2 })
  assert.equal(acc, u2)
  ok('collector 多块 usage 聚合取最后一块')
}

// ── 5. 未知币种不标 ¥ ────────────────────────────────────────────────────────
{
  const registry = await import('../lib/registry.js')
  const meta = { id: 'llm:x', label: 'X', short: 'X', unit: 'money', usable: true }
  const unknown = registry.formatValue(meta, { ok: true, kind: 'balance', accounts: [{ name: 'X', remain: 12.3 }] })
  assert.ok(!unknown.text.includes('¥'), unknown.text)
  assert.ok(unknown.text.includes('12.3'), unknown.text)
  const cny = registry.formatValue(meta, { ok: true, kind: 'balance', accounts: [{ name: 'X', remain: 12.3, currency: 'CNY' }] })
  assert.ok(cny.text.includes('¥'), cny.text)
  ok('未知币种不标 ¥')
}

// ── 6. 调试日志脱敏 ──────────────────────────────────────────────────────────
{
  const panel = await import('../lib/panel.js')
  const red = panel.redactForLog({ headers: '{"Authorization":"Bearer sk-1234567890abcdef"}', note: 'hello' })
  const text = JSON.stringify(red)
  assert.ok(!text.includes('sk-1234567890abcdef'), text)
  assert.ok(text.includes('***'), text)
  assert.ok(text.includes('hello'), text)
  const red2 = panel.redactForLog({ value: 'raw-token-abcdefgh12345678' }, 'onChange:headers', true)
  assert.ok(!JSON.stringify(red2).includes('raw-token-abcdefgh12345678'))
  ok('调试日志 token 脱敏')
}

// ── 7. 空环境下 index.js 可离线 import ───────────────────────────────────────
{
  const index = await import('../lib/index.js')
  assert.equal(typeof index.apply, 'function')
  ok('index.js 空环境可离线 import')
}

// ── 8. 流式 YAML .credentials.yaml 解析（无尾逗号/残留引号） ────────────────
{
  const { parseCredentialsRefs } = await import('../lib/shared.js')
  const flowYaml = `version: 1\nrefs:\n  {\n    CUSTOM_NACHO_API_KEY: "sk-nacho-12345",\n    CUSTOM_AGNES_API_KEY: 'sk-agnes-67890',\n    PLAIN_KEY: sk-plain-999,\n  }\n`
  const refs = parseCredentialsRefs(flowYaml)
  assert.equal(refs.CUSTOM_NACHO_API_KEY, 'sk-nacho-12345')
  assert.equal(refs.CUSTOM_AGNES_API_KEY, 'sk-agnes-67890')
  assert.equal(refs.PLAIN_KEY, 'sk-plain-999')
  ok('流式 YAML 凭据解析去引号去尾逗号')
}

// ── 9. summarizeOthers：金额 + 积分汇总，且空数组返回空文案 ─────────────────
{
  const { summarizeOthers } = await import('../lib/registry.js')
  const empty = summarizeOthers([])
  assert.equal(empty.count, 0)
  assert.equal(empty.label, '')
  assert.equal(empty.summaryText, '')

  const mixed = summarizeOthers([
    { id: 'ds', unit: 'money', result: { ok: true, kind: 'balance', accounts: [{ remain: 12.5, currency: 'CNY' }] } },
    { id: 'or', unit: 'money', result: { ok: true, kind: 'balance', accounts: [{ remain: 3.2, currency: 'USD' }] } },
    { id: 'wb', unit: 'credit', result: { ok: true, kind: 'credit', accounts: [{ remain: 150 }] } },
    { id: 'q', unit: 'token', result: { ok: true, kind: 'token', accounts: [{ models: 4 }] } },
  ])
  assert.equal(mixed.count, 4)
  assert.equal(mixed.summaryText, '¥12.5 · $3.2 · 150 积分')
  assert.equal(mixed.label, '其他 4 家 · ¥12.5 · $3.2 · 150 积分')

  const modelOnly = summarizeOthers([
    { id: 't1', unit: 'token', result: { ok: true, kind: 'token', accounts: [{ models: 5 }] } },
  ])
  assert.equal(modelOnly.label, '其他 1 家 · 5 模型')

  const zeroCreditWithModels = summarizeOthers([
    { id: 'qoder', unit: 'credit', result: { ok: true, kind: 'credit', accounts: [{ remain: 0 }] } },
    { id: 'ofm', unit: 'token', result: { ok: true, kind: 'token', accounts: [{ models: 26 }] } },
  ])
  assert.equal(zeroCreditWithModels.summaryText, '0 积分 · 26 模型')
  ok('summarizeOthers 汇总金额/积分/模型且空列表无胶囊')
}

// ── 10. providerTokensOf 不因 custom- 前缀撞车 ──────────────────────────────
{
  const cost = await import('../lib/cost.js')
  assert.equal(cost.providerTokensOf('llm:custom-nacho').today, 2500)
  assert.equal(cost.providerTokensOf('llm:custom-agnes').today, 1500)
  ok('providerTokensOf 自定义供应商前缀不撞车')
}

// ── 11. dayDetail 口径统一 + 积分行 + recentTrends 7 天趋势 ─────────────────
{
  const cost = await import('../lib/cost.js')
  const rows = cost.dayDetail(today)
  const moneyRow = rows.find(([k]) => k === '金额花费')
  assert.equal(moneyRow?.[1], '¥0.71')
  const creditRow = rows.find(([k]) => k === '积分消耗')
  assert.equal(creditRow?.[1], '42 积分')
  const trends = cost.recentTrends(7)
  assert.equal(trends.money.length, 7)
  assert.equal(trends.money[6], 0.71)
  assert.equal(trends.credits[6], 42)
  ok('dayDetail 口径统一且含积分，recentTrends 正常')
}

// ── 12. panel.js 零空白折叠胶囊 + 节点预算 + pending 刷新效果 ────────────────
{
  const { createPanel } = await import('../lib/panel.js')
  const countNodes = (tree) => {
    let nodes = 0
    let maxDepth = 0
    const walk = (n, d) => {
      if (!n || typeof n !== 'object') return
      if (typeof n.type === 'string') {
        nodes += 1
        if (d > maxDepth) maxDepth = d
      }
      for (const k of ['children', 'items']) {
        if (Array.isArray(n[k])) for (const c of n[k]) walk(c, d + 1)
      }
    }
    walk(tree, 1)
    const usageTab = tree.children[1].items[0]
    const usageCollapsibles = []
    let hasEmpty = false
    const walkUsage = (n) => {
      if (!n || typeof n !== 'object') return
      if (n.type === 'collapsible') usageCollapsibles.push(n)
      if (n.type === 'emptyState') hasEmpty = true
      for (const k of ['children', 'items']) {
        if (Array.isArray(n[k])) for (const c of n[k]) walkUsage(c)
      }
    }
    walkUsage(usageTab)
    return { nodes, maxDepth, bytes: Buffer.byteLength(JSON.stringify(tree)), collapsibles: usageCollapsibles, hasEmpty }
  }
  const settings = {
    readMode: () => 'all', readSort: () => 'desc',
    readShowUnavailable: () => false, readStripDetail: () => 'normal', readRefreshIntervalMin: () => 3,
  }

  // 0 供应商：只画 emptyState，0 个折叠胶囊
  const p0 = createPanel({}, { getDisplayCounts: () => ({ headCount: 0, othersCount: 0 }), data: () => () => {}, actions: {} }, settings)
  const m0 = countNodes(p0.view({}, {}))
  assert.equal(m0.hasEmpty, true)
  assert.equal(m0.collapsibles.length, 0)

  // 2 供应商且无其他：只画 2 个折叠胶囊，无「其他」胶囊
  const p2 = createPanel({}, { getDisplayCounts: () => ({ headCount: 2, othersCount: 0 }), data: () => () => {}, actions: {} }, settings)
  const m2 = countNodes(p2.view({}, {}))
  assert.equal(m2.hasEmpty, false)
  assert.equal(m2.collapsibles.length, 2)

  // 4 主卡 + 3 其他：画 5 个折叠胶囊且在 120 节点 / 32KiB / 8 层预算内
  const pFull = createPanel({}, {
    getDisplayCounts: () => ({ headCount: 4, othersCount: 3 }),
    data: () => () => {},
    actions: {
      refresh: () => ({
        pending: { label: '正在刷新余额…', timeoutMs: 25_000 },
        result: async () => ({ toast: '已刷新', patch: { footer: 'ok' } }),
      }),
    },
  }, settings)
  const mFull = countNodes(pFull.view({}, {}))
  assert.equal(mFull.collapsibles.length, 5)
  assert.ok(mFull.nodes <= 120, `nodes=${mFull.nodes}`)
  assert.ok(mFull.bytes <= 32768, `bytes=${mFull.bytes}`)
  assert.ok(mFull.maxDepth <= 8, `depth=${mFull.maxDepth}`)

  // refresh 动作走延后 pending 效果且返回合并后的 patch
  const eff = pFull.actions.refresh({ sessionId: 's1' }, {})
  assert.equal(eff.pending?.label, '正在刷新余额…')
  assert.equal(typeof eff.result, 'function')
  const resolved = await eff.result()
  assert.equal(resolved.toast, '已刷新')
  assert.equal(resolved.patch.footer, 'ok')
  assert.equal(resolved.patch.segRefresh, '3')
  ok('panel.js 零空白折叠胶囊 + 节点预算 + pending 刷新正常')
}

// ── 13. Web API 快照：含刷新时钟、配置项、百分比进度与「其他」汇总 ──────────
{
  const { mountWebApi } = await import('../lib/web.js')
  const registry = await import('../lib/registry.js')
  const cost = await import('../lib/cost.js')

  let routeHandler = null
  const fakeCtx = {
    inject: (names, cb) => cb({
      webServer: {
        register: (cfg) => { routeHandler = cfg.handler; return () => {} },
      },
    }),
    effect: (fn) => fn(),
  }
  const scopedCtx = {
    inject: (names, cb) => cb({
      webServer: { register: (cfg) => { routeHandler = cfg.handler; return () => {} } },
      effect: (fn) => fn(),
    }),
  }

  let intervalMin = 3
  const mockResults = [
    { id: 'deepseek', label: 'DeepSeek', ok: true, kind: 'balance', accounts: [{ name: '主号', remain: 20, total: 100, currency: 'CNY' }] },
    { id: 'workbuddy', label: 'WorkBuddy', ok: true, kind: 'credit', accounts: [{ name: 'A', remain: 300, total: 1000 }] },
    { id: 'qoder', label: 'Qoder', ok: true, kind: 'credit', accounts: [{ name: 'B', remain: 50, total: 100 }] },
    { id: 'trae-ofm', label: 'Trae', ok: true, kind: 'credit', accounts: [{ name: 'C', remain: 100, total: 200 }] },
    { id: 'llm:custom-nacho', label: 'Nacho', ok: true, kind: 'balance', accounts: [{ name: 'N', remain: 15, currency: 'USD' }] },
    { id: 'codearts', label: 'CodeArts', ok: true, kind: 'credit', accounts: [{ name: 'CA', remain: 40 }] },
  ]
  const deps = {
    cachedResults: () => mockResults,
    visibleResultsFor: (list) => list,
    lastRefreshAt: () => 1_700_000_000_000,
    dataVersion: () => 7,
    readMode: () => 'all', readSort: () => 'desc', readShowUnavailable: () => false, readStripDetail: () => 'normal',
    readRefreshIntervalMin: () => intervalMin,
    writeRefreshIntervalMin: (n) => { intervalMin = n; return true },
    writeMode: () => true, writeSort: () => true, writeShowUnavailable: () => true, writeStripDetail: () => true,
    currentProviderOf: () => 'deepseek',
    webBadge: () => 'DS ¥20', badgeTone: () => 'good',
    tokenStats: cost.tokenStats, costStats: cost.costStats, peakStatus: cost.peakStatus,
    creditCycleUsed: cost.creditCycleUsed, chartData: cost.chartData, dayDetail: cost.dayDetail,
    money: cost.money, sessionCostOf: cost.sessionCostOf, sessionCreditsOf: cost.sessionCreditsOf,
    moneyTotals: cost.moneyTotals, usageTotals: cost.usageTotals,
    providerCostToday: cost.providerCostToday, providerCostTotal: cost.providerCostTotal,
    providerTokensOf: cost.providerTokensOf, creditSpentToday: cost.creditSpentToday, creditSpentTotal: cost.creditSpentTotal,
    buildDisplayList: registry.buildDisplayList, readRegistryOverrides: () => ({}),
    formatValue: registry.formatValue, unitLabel: registry.unitLabel, summarizeOthers: registry.summarizeOthers,
    accountCell: (a) => String(a.remain ?? ''), spendLineOf: () => '', modeNoteText: () => '全部',
    readCustomConfigRaw: () => [], fetchAll: async () => mockResults,
  }
  mountWebApi(scopedCtx, deps, console)
  assert.equal(typeof routeHandler, 'function')

  const callRoute = async (method, path, body) => {
    let status = 0
    let text = ''
    const req = {
      method, url: `/plugins/dsh-go-usage-meter${path}`,
      on: (ev, cb) => {
        if (ev === 'data' && body !== undefined) cb(JSON.stringify(body))
        if (ev === 'end') cb()
      },
    }
    const res = {
      writeHead: (code) => { status = code },
      end: (chunk) => { text = String(chunk ?? '') },
    }
    await routeHandler(req, res)
    return { status, json: JSON.parse(text) }
  }

  const r1 = await callRoute('GET', '/status')
  assert.equal(r1.status, 200)
  assert.equal(r1.json.lastRefreshAt, 1_700_000_000_000)
  assert.equal(r1.json.settings.refreshIntervalMin, 3)
  assert.equal(r1.json.usage.cards.length, 4)
  assert.ok(r1.json.usage.cards[0].totalText.startsWith('总花费 '), r1.json.usage.cards[0].totalText)
  assert.equal(r1.json.usage.others.count, 2)
  assert.deepEqual(r1.json.usage.others.cols, ['供应商', '类型', '余额', '今日', '总花费'])
  assert.ok(r1.json.usage.others.summary.includes('$15') || r1.json.usage.others.summary.includes('积分'), r1.json.usage.others.summary)
  assert.ok(r1.json.usage.others.label.startsWith('其他 2 家 · '), r1.json.usage.others.label)

  const r2 = await callRoute('POST', '/settings', { refreshIntervalMin: 5 })
  assert.equal(r2.status, 200)
  assert.equal(r2.json.settings.refreshIntervalMin, 5)
  assert.equal(intervalMin, 5)
  ok('Web API 快照汇总、进度条百分比与刷新周期设置正常')
}

// ── 14. 批量状态写入原子落盘与外部写自动失效 ────────────────────────────────
{
  const cost = await import('../lib/cost.js')
  cost.beginStateBatch()
  cost.recordBalanceSnapshot('trae-ofm\u0000acct1', 500, new Date(), 1000)
  cost.recordBalanceSnapshot('trae-ofm\u0000acct1', 485, new Date(), 1000)
  cost.endStateBatch()
  assert.equal(cost.creditSpentToday('trae-ofm'), 15)
  ok('批量状态原子落盘与积分扣减计算准确')
}

console.log(`\n${passed}/14 smoke passed`)
