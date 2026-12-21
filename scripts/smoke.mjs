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
//    deepseek 的 costUsd 0.1 × 7.1 = 0.71；workbuddy 是非金额制，必须排除。
writeFileSync(join(stateDir, 'dsh-go-usage-meter.ledger.json'), JSON.stringify({
  version: 1,
  unknownDroppedV1: true,
  days: {
    [today]: {
      calls: 2, input: 3000, output: 1000, cacheRead: 0, cacheWrite: 0, reasoning: 0,
      costCny: 9.99,
      byProviderModel: {
        'deepseek:deepseek-chat': { calls: 1, input: 2000, output: 500, cacheRead: 0, cacheWrite: 0, reasoning: 0, costUsd: 0.1, costCny: 0.71 },
        'workbuddy:hy3': { calls: 1, input: 1000, output: 500, cacheRead: 0, cacheWrite: 0, reasoning: 0, costUsd: 0, costCny: 8.88 },
      },
      bySession: {},
    },
  },
}))

// ── 1. Trae 无数据：结构化 absent，且任何显示路径都不出「0 积分」 ─────────────
{
  const { fetchTraeUsage } = await import('../lib/trae.js')
  const none = await fetchTraeUsage() // 临时 HOME 下没有凭据文件，不联网
  assert.equal(none.ok, false)
  assert.equal(none.status, 'absent')

  const registry = await import('../lib/registry.js')
  const meta = { id: 'trae', label: 'Trae', short: 'Trae', unit: 'credit', usable: true }
  // 单位被钉成 credit、结果却只有 token 形态（原生枚举行）：按 token 显示，不许出 0。
  const f = registry.formatValue(meta, { ok: true, kind: 'token', accounts: [{ name: 'Trae', models: 3 }] })
  assert.equal(f.text, '3 模型')
  // 失败结果：占位符，不带数字。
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
  assert.equal(acc, u2) // 不是第一块（漏计），不是相加（重复计）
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
  assert.ok(text.includes('hello'), text) // 普通字段不动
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

console.log(`\n${passed}/7 smoke passed`)
