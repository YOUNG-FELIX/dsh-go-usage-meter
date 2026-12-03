/**
 * 自建计费账本：自己采集 token、自己算钱，不依赖任何外部插件的账本。
 *
 * 数据怎么来：挂宿主的 `llm/stream` 钩子。每次模型调用结束时，流里会带一个
 * `usage` 块（inputTokens / outputTokens / cacheReadTokens / cacheWriteTokens /
 * reasoningTokens 五个桶），我们把它接住，按官方价目表折算成人民币，累加到
 * 自己的账本文件里。
 *
 * 为什么不读 dsh-cost-meter：那是个 Web 插件，用户随时可能卸载。它记的账
 * 我们读得到，但它一删我们就全空了。这里自己记一份，删谁都照样有数据。
 *
 * 账本结构（自己定义，比 cost-meter 简化）：
 *   {
 *     version: 1,
 *     days: {
 *       "2026-11-10": {
 *         calls, input, output, cacheRead, cacheWrite, reasoning,
 *         costCny,
 *         byProviderModel: { "deepseek:deepseek-flash": { calls, input, ..., costCny } },
 *         bySession: { "<sessionId>": costCny },
 *       }
 *     }
 *   }
 *
 * 所有函数都不抛错：读写失败就退化成空数据，绝不让面板或胶囊崩掉。
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { computeCost, isMoneyProvider } from './price.js'
import { usdToCny } from './registry.js'

/**
 * 老账本里的 costCny 是用这个汇率折出来的（老 cost-meter 自动抓的历史值）。
 * 重新计价时先用它把人民币还原成美元，再按当前汇率换算，避免二次误差。
 */
const LEGACY_USD_TO_CNY = 6.6728

const TZ = 'Asia/Shanghai'

/** 账本文件：放在插件自己的目录下，和 cost-meter 的 storages 完全分开。 */
function ledgerPath() {
  return join(homedir(), '.dsh', 'dsh-go', 'dsh-go-usage-meter.ledger.json')
}

/** 上海时区的 YYYY-MM-DD。 */
export function dayKeyOf(at = new Date()) {
  return at.toLocaleDateString('en-CA', { timeZone: TZ })
}

const EMPTY = () => ({ version: 1, days: {} })

// 账本在内存里缓存：每个 usage 都要累加，每次都读盘太慢；
// 面板/胶囊每 60 秒读一次，读的也是这份缓存。
let ledger = undefined
let dirty = false
let writeTimer = undefined

function load() {
  if (ledger !== undefined) return ledger
  try {
    const parsed = JSON.parse(readFileSync(ledgerPath(), 'utf8'))
    ledger = parsed !== null && typeof parsed === 'object' && parsed.days !== null && typeof parsed.days === 'object'
      ? parsed
      : EMPTY()
  } catch {
    // 文件不存在或坏了：从空账本开始，不影响任何功能。
    ledger = EMPTY()
  }
  // 读盘即修正：
  //   1) 回环地址键（127.0.0.1）→ unknown
  //   2) 历史遗留的 `custom:模型` → 按模型名归到具体供应商
  //     （旧代码把 custom-token-hub-one / custom-agnes 等全切成了 custom）
  try { normalizeLoopback(ledger) } catch {}
  try { normalizeLegacyCustom(ledger) } catch {}
  // 迁移改的是内存副本，必须立刻落盘并把 dirty 清掉，否则：
  //   1) 文件里那条一直在，下次重启又读回来（虽然迁移是幂等的，但文件脏着看着难受）
  //   2) 其它写操作触发 flush 时用的是内存版，文件才终于变干净——时机不可控
  try {
    if (dropUnknownOnce(ledger) > 0) {
      dirty = true
      flush()
    }
  } catch {}
  return ledger
}

/**
 * 一次性清掉历史遗留的 `unknown:*` 条目（用户 2026-11-22 明确要求移除）。
 *
 * 为什么需要「一次性」而不是每次都清：
 * 以后再走本地代理/网关时，宿主传进来的 provider 依然是回环地址，仍然只能记成
 * unknown。那是**真实发生的 token**，静默丢掉会让总量越算越少。所以这里是
 * 数据修复（把已知的那批历史垃圾清掉），不是长期行为——做完打个标记就不再管。
 *
 * 为什么必须在代码里做：引擎进程把账本读进内存后，任何外部改文件都会被下一次
 * flush 覆盖回去（实测：改完 4 秒就被写回原样）。只有在加载路径上清，重启后才真正生效。
 *
 * 同时同步扣减当天顶层聚合，否则日总额和明细对不上。
 */
function dropUnknownOnce(book) {
  if (book?.unknownDroppedV1 === true) return 0
  const days = book?.days
  if (!days || typeof days !== 'object') return 0
  const FIELDS = ['calls', 'input', 'output', 'cacheRead', 'cacheWrite', 'reasoning']
  let dropped = 0
  for (const record of Object.values(days)) {
    const pm = record?.byProviderModel
    if (!pm || typeof pm !== 'object') continue
    for (const key of Object.keys(pm)) {
      const pid = key.split(':')[0]
      if (pid !== 'unknown' && !pid.startsWith('127.') && pid !== 'localhost') continue
      const src = pm[key] ?? {}
      for (const f of FIELDS) {
        if (typeof record[f] === 'number' && typeof src[f] === 'number') record[f] -= src[f]
      }
      for (const f of ['costCny', 'costUsd']) {
        if (typeof record[f] === 'number' && typeof src[f] === 'number') {
          record[f] = Math.round(Math.max(0, record[f] - src[f]) * 1e8) / 1e8
        }
      }
      delete pm[key]
      dropped += 1
    }
  }
  book.unknownDroppedV1 = true
  return dropped
}

/**
 * 把 127.0.0.1 / localhost 这类回环键合并到真实供应商键。
 * 幂等：同一模型已有目标键时累加，原键删除；重复调用不会再变。
 */
function normalizeLoopback(book) {
  // 只做一件确定的事：把回环地址标成「未知来源」。
  //
  // 绝不按模型名猜供应商——同一个模型（如 hy3）可能由多家提供
  // （WorkBuddy 639 次、our 4 次），猜错就会把数据挪到错误的账上。
  // 真实供应商以宿主传进来的 provider 为准，账本里本来就有。
  const days = book?.days
  if (!days || typeof days !== 'object') return 0
  let moved = 0
  for (const record of Object.values(days)) {
    const pm = record?.byProviderModel
    if (!pm || typeof pm !== 'object') continue
    for (const key of Object.keys(pm)) {
      const pid = key.split(':')[0]
      if (!pid.startsWith('127.') && pid !== 'localhost') continue
      const model = key.split(':').slice(1).join(':')
      const newKey = `unknown:${model}`
      const src = pm[key]
      const dst = pm[newKey] ?? { calls: 0, costCny: 0 }
      dst.calls = (dst.calls ?? 0) + (src?.calls ?? 0)
      dst.costCny = (dst.costCny ?? 0) + (src?.costCny ?? 0)
      for (const b of ['input', 'output', 'cacheRead', 'cacheWrite', 'reasoning']) {
        dst[b] = (dst[b] ?? 0) + (src?.[b] ?? 0)
      }
      pm[newKey] = dst
      delete pm[key]
      moved += 1
    }
  }
  if (moved > 0) {
    dirty = true
    flush()
  }
  return moved
}

/** 攒 5 秒再写盘，避免一个回合几十次 usage 就写几十次文件。 */
function scheduleWrite() {
  dirty = true
  if (writeTimer !== undefined) return
  writeTimer = setTimeout(() => {
    writeTimer = undefined
    flush()
  }, 5_000)
  writeTimer.unref?.()
}

/** 立即写盘。写坏了也不报错——下一次还会重试。 */
export function flush() {
  if (!dirty || ledger === undefined) return false
  dirty = false
  try {
    const path = ledgerPath()
    mkdirSync(dirname(path), { recursive: true })
    // 先写临时文件再改名：写到一半崩了也不会留下半个坏 JSON。
    const tmp = `${path}.tmp`
    writeFileSync(tmp, JSON.stringify(ledger), { mode: 384 })
    renameSync(tmp, path)
    return true
  } catch {
    dirty = true
    return false
  }
}

/** 建一天的容器（缺什么补什么）。 */
function dayRecord(days, key) {
  let record = days[key]
  if (record === null || typeof record !== 'object') {
    record = { calls: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, costCny: 0, byProviderModel: {}, bySession: {} }
    days[key] = record
  }
  return record
}

const BUCKETS = ['input', 'output', 'cacheRead', 'cacheWrite', 'reasoning']

/**
 * 记一次模型调用。
 *
 * @param {object} usage 宿主的 usage 块，五个 token 桶
 * @param {string} model 模型名
 * @param {string} sessionId 会话 id（可空）
 * @param {number} atMs 请求发起时刻
 * @param {string} provider provider id（如 deepseek-account / workbuddy）
 * @returns {{costCny:number, peak:boolean}|undefined} 记成功返回金额，失败返回 undefined
 */
export function accountUsage(usage, model, sessionId, atMs = Date.now(), provider = 'deepseek') {
  try {
    const book = load()
    const day = dayKeyOf(new Date(atMs))
    const record = dayRecord(book.days, day)
    // 归一化 provider id：deepseek-account → deepseek，127.0.0.1 → 127，
    // workbuddy/trae/doubao 保持原样。
    const rawProvider = String(provider ?? 'deepseek')
    // provider id 归一化。坑：以前用 split(/[-:]/)[0]，
    // 把 custom-token-hub-one / custom-agnes / custom-zcode 全切成 "custom"，
    // 导致所有自定义供应商的用量混成一家。
    // 规则：只对确定的「带后缀的内置 provider」剥后缀，其它原样保留。
    let providerId = rawProvider
    if (rawProvider.startsWith('deepseek-account')) providerId = 'deepseek-account'
    else if (rawProvider.startsWith('deepseek-')) providerId = 'deepseek'
    else if (rawProvider === '127.0.0.1' || rawProvider === 'localhost') providerId = 'unknown'
    else if (/^[a-z0-9.]+:\d+$/u.test(rawProvider)) providerId = 'unknown'
    else if (rawProvider.includes('\u0000')) providerId = rawProvider.split('\u0000')[0]
    else { try { const u = new URL(rawProvider); providerId = u.hostname || rawProvider } catch {} }
    // 只有金额制供应商折算人民币；积分制（WB/Trae/豆包）的积分另算，这里只记 token。
    // 注意：providerId 会把 deepseek-account 切成 deepseek、127.0.0.1 切成 127，
    // 但 workbuddy/trae/doubao 保持原样，正好用 isMoneyProvider 区分。
    const count = (v) => {
      const n = Number(v)
      return Number.isFinite(n) && n > 0 ? n : 0
    }
    const buckets = (
      {
        input: count(usage?.inputTokens ?? usage?.input),
        output: count(usage?.outputTokens ?? usage?.output),
        cacheRead: count(usage?.cacheReadTokens ?? usage?.cacheRead),
        cacheWrite: count(usage?.cacheWriteTokens ?? usage?.cacheWrite),
        reasoning: count(usage?.reasoningTokens ?? usage?.reasoning),
      }
    )
    // 计价按**供应商**判定，不按模型：金额制（DeepSeek 官方等）才算钱，
    // 积分制（WorkBuddy/Trae/豆包）记积分，两者严格分开，绝不混算。
    // 之前按模型计价，导致 WorkBuddy 上跑的 DeepSeek 模型也被算了钱——
    // 那是「积分被算成金额」的根源。
    const priced = isMoneyProvider(providerId)
      ? computeCost(model, buckets, atMs)
      : { cny: 0, peak: false }
    // 总量
    record.calls += 1
    for (const key of BUCKETS) record[key] = (record[key] ?? 0) + buckets[key]
    // 美元金额单独存一份：汇率以后可以改，人民币金额能随时重算。
    record.costUsd = (record.costUsd ?? 0) + (priced.usd ?? 0)
    record.costCny = (record.costCny ?? 0) + priced.cny
    // 按 provider:model
    const pmKey = `${providerId}:${model ?? 'default'}`
    const pm = record.byProviderModel[pmKey] ?? { calls: 0, costCny: 0 }
    pm.calls += 1
    pm.costUsd = (pm.costUsd ?? 0) + (priced.usd ?? 0)
    pm.costCny = (pm.costCny ?? 0) + priced.cny
    for (const key of BUCKETS) pm[key] = (pm[key] ?? 0) + buckets[key]
    record.byProviderModel[pmKey] = pm
    // 按会话
    if (typeof sessionId === 'string' && sessionId !== '') {
      record.bySession[sessionId] = (record.bySession[sessionId] ?? 0) + priced.cny
    }
    scheduleWrite()
    return { costCny: priced.cny, peak: priced.peak }
  } catch {
    return undefined
  }
}


/**
 * 迁移历史账本里的 127.0.0.1 / 127 记录。
 *
 * 这两类键是宿主没解析出真实供应商时写下的回环地址，不是一个供应商。
 * 按模型名归到实际渠道（hy3/hy4free → our，deepseek-* → deepseek 等），
 * 避免面板出现无意义的「本地」条目。
 *
 * 幂等：迁移后原键消失，重复调用不会重复累加。
 */
export function migrateLoopbackProviders() {
  try {
    const book = load()
    // load() 里已经做过 normalizeLoopback，这里再兜一次（幂等）。
    normalizeLoopback(book)
    return 0
  } catch {
    return 0
  }
}

function _unusedMigrate() {
  try {
    const book = load()
    const days = book?.days ?? {}
    let changed = 0
    for (const [date, record] of Object.entries(days)) {
      const pm = record?.byProviderModel
      if (!pm || typeof pm !== 'object') continue
      for (const key of Object.keys(pm)) {
        const pid = key.split(':')[0]
        if (!pid.startsWith('127.') && pid !== 'localhost') continue
        const model = key.split(':').slice(1).join(':')
        const m = String(model).toLowerCase()
        let target
        if (m.startsWith('hy3') || m.startsWith('hy4') || m.includes('free')) target = 'our'
        else if (m.startsWith('deepseek')) target = 'deepseek'
        else if (m.startsWith('doubao')) target = 'doubao'
        else if (m.startsWith('trae')) target = 'trae'
        else if (m.startsWith('glm')) target = 'zcode'
        else if (m.startsWith('kimi') || m.startsWith('qwen')) target = 'tokenhub'
        else target = 'other'
        const newKey = `${target}:${model}`
        const src = pm[key]
        const dst = pm[newKey] ?? { calls: 0, costCny: 0 }
        dst.calls = (dst.calls ?? 0) + (src?.calls ?? 0)
        dst.costCny = (dst.costCny ?? 0) + (src?.costCny ?? 0)
        for (const b of ['input', 'output', 'cacheRead', 'cacheWrite', 'reasoning']) {
          dst[b] = (dst[b] ?? 0) + (src?.[b] ?? 0)
        }
        pm[newKey] = dst
        delete pm[key]
        changed += 1
      }
    }
    if (changed > 0) {
      dirty = true
      flush()   // 立即落盘：迁移是一次性动作，不能等 5 秒延迟写
    }
    return changed
  } catch {
    return 0
  }
}


/**
 * 修复历史账本里被错误归并的 `custom:模型` 记录。
 *
 * 旧版账号采集用 split(/[-:]/)[0] 归一化 provider，
 * 把 custom-token-hub-one / custom-tokenhub / custom-agnes / custom-zcode
 * 全切成了 "custom"，导致不同供应商的用量混成一家。
 *
 * 这里按模型名把能确定的迁回具体供应商（幂等）：
 *   agnes-*        → custom-agnes
 *   gpt-image-*    → custom-tokenhub
 *   kimi/* qwen*   → custom-tokenhub
 * 无法确定的保留 custom（宁可留着，也不要猜错）。
 */
function normalizeLegacyCustom(book) {
  const days = book?.days
  if (!days || typeof days !== 'object') return 0
  const infer = (model) => {
    const m = String(model).toLowerCase()
    if (m.startsWith('agnes-')) return 'custom-agnes'
    if (m.startsWith('gpt-image-')) return 'custom-tokenhub'
    if (m.startsWith('kimi/') || m.startsWith('qwen')) return 'custom-tokenhub'
    // deepseek-* 走的是 TokenHub（当前会话就是 custom-token-hub-one/deepseek-v4.1-flash）
    if (m.startsWith('deepseek-')) return 'custom-tokenhub'
    if (m.includes('vanchin')) return 'custom-tokenhub'
    return null
  }
  let moved = 0
  for (const record of Object.values(days)) {
    const pm = record?.byProviderModel
    if (!pm || typeof pm !== 'object') continue
    for (const key of Object.keys(pm)) {
      // unknown:hy3 / unknown:hy4* —— hy 系列只有 WorkBuddy 提供，归回去。
      // 其它 unknown:xxx 保留（无法确定来源，不能瞎猜）。
      if (key.startsWith('unknown:')) {
        const model = key.slice('unknown:'.length)
        if (!/^hy[34]/iu.test(model)) continue
        const nk = `workbuddy:${model}`
        const src = pm[key]
        const dst = pm[nk] ?? { calls: 0, costCny: 0 }
        dst.calls = (dst.calls ?? 0) + (src?.calls ?? 0)
        dst.costCny = (dst.costCny ?? 0) + (src?.costCny ?? 0)
        for (const b of ['input', 'output', 'cacheRead', 'cacheWrite', 'reasoning']) {
          dst[b] = (dst[b] ?? 0) + (src?.[b] ?? 0)
        }
        pm[nk] = dst
        delete pm[key]
        moved += 1
        continue
      }
      if (!key.startsWith('custom:')) continue
      const model = key.slice('custom:'.length)
      const tgt = infer(model)
      if (!tgt) continue
      const nk = `${tgt}:${model}`
      const src = pm[key]
      const dst = pm[nk] ?? { calls: 0, costCny: 0 }
      dst.calls = (dst.calls ?? 0) + (src?.calls ?? 0)
      dst.costCny = (dst.costCny ?? 0) + (src?.costCny ?? 0)
      for (const b of ['input', 'output', 'cacheRead', 'cacheWrite', 'reasoning']) {
        dst[b] = (dst[b] ?? 0) + (src?.[b] ?? 0)
      }
      pm[nk] = dst
      delete pm[key]
      moved += 1
    }
  }
  if (moved > 0) { dirty = true; flush() }
  return moved
}

/** 读整个账本（只读快照，调用方不要改它）。 */
export function readOwnLedger() {
  return load()
}

/**
 * 校正历史账本里「非金额制供应商被误折算成人民币」的旧数据。
 * 旧版 isMoneyProvider 只排除 WB/Trae/豆包，导致 qodercn / 本地 / 自定义等
 * 供应商的积分或 token 也被算成 ¥。这里按当前 registry 口径把它们的 costCny
 * 清零，并重算每天总额。幂等：每次载入只做一次（内存标记 + 文件标记）。
 * 只动「单位判定为非 money」的条目，绝不碰真实的 DeepSeek 花费。
 */
export function fixLegacyMoneyMixup() {
  try {
    const book = load()
    if (book.moneyFixV3 === true) return 0
    let cleared = 0
    for (const rec of Object.values(book.days ?? {})) {
      let total = 0
      for (const [key, entry] of Object.entries(rec?.byProviderModel ?? {})) {
        const prov = String(key).split(':')[0]
        if (isMoneyProvider(prov)) {
          total += typeof entry?.costCny === 'number' ? entry.costCny : 0
        } else if (typeof entry?.costCny === 'number' && entry.costCny !== 0) {
          entry.costCny = 0
          cleared += 1
        }
      }
      rec.costCny = total
    }
    book.moneyFixV3 = true
    // 立即、同步落盘：不能走 scheduleWrite 的 5 秒延迟（进程可能先退出，
    // 标记没写回去，下次启动又会读到旧错钱）。
    try {
      const path = ledgerPath()
      mkdirSync(dirname(path), { recursive: true })
      const tmp = `${path}.tmp`
      writeFileSync(tmp, JSON.stringify(book), { mode: 384 })
      renameSync(tmp, path)
      dirty = false
    } catch { scheduleWrite() }
    return cleared
  } catch { return 0 }
}

/** 删掉太老的日期，只保留最近 N 天，别让文件无限长。 */
export function prune(days = 400) {
  try {
    const book = load()
    const keys = Object.keys(book.days).sort()
    if (keys.length <= days) return
    for (const key of keys.slice(0, keys.length - days)) delete book.days[key]
    scheduleWrite()
  } catch {}
}

/** 测试用：把内存账本重置掉，强制下次从磁盘重读。 */
export function resetCacheForTest() {
  ledger = undefined
  dirty = false
  if (writeTimer !== undefined) {
    clearTimeout(writeTimer)
    writeTimer = undefined
  }
}

/**
 * 从 cost-meter 老账本导入历史花费（一次性迁移）。
 *
 * 只导入**金额制**供应商（deepseek / deepseek-account / 127.0.0.1 等）的 costCny，
 * 积分制（workbuddy / trae / doubao）的老记录**不导入金额**——它们的积分
 * 本来就不是钱，搬过来会污染金额账。积分侧有独立的状态文件，不在这里管。
 *
 * 幂等：按「老账本里有的天 × 金额制供应商」逐项写入，重复跑不会翻倍，
 * 因为我们用老账本的绝对值覆盖自建账本对应项。
 */
/**
 * 修一次「日级合计」与「供应商级合计」不一致的旧账本。
 *
 * 来源：从 cost-meter 老账本导入时，供应商级条目会按老账本建占位（token 有值、
 * 日级合计没有跟着加），于是面板按供应商求和会大于账本自己的日级数字。
 * 这里按「谁大用谁」逐字段对齐，差额补给一个 unknown 占位条目，保证
 * 日级合计 === 供应商级合计（面板、花费、图表从此同一套口径）。
 * 幂等：跑过一次就写入标记，不再动账本。
 */
export function repairLedgerTotals() {
  try {
    const book = load()
    if (book.totalsRepaired === 1) return 0
    let changed = 0
    for (const rec of Object.values(book.days ?? {})) {
      const pmSum = { calls: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 }
      for (const entry of Object.values(rec?.byProviderModel ?? {})) {
        for (const key of Object.keys(pmSum)) pmSum[key] += Number(entry?.[key]) || 0
      }
      const daySum = { calls: Number(rec?.calls) || 0 }
      for (const key of ['input', 'output', 'cacheRead', 'cacheWrite', 'reasoning']) {
        daySum[key] = Number(rec?.[key]) || 0
      }
      for (const key of Object.keys(pmSum)) {
        const delta = pmSum[key] - daySum[key]
        if (delta > 0) {
          // 供应商级更多：补齐日级（老账本用过的量，算进来更接近真实消耗）。
          rec[key] = daySum[key] + delta
          changed += 1
        } else if (delta < 0) {
          // 日级更多：补一个占位条目，让逐家明细加起来等于日级。
          rec.byProviderModel = rec.byProviderModel ?? {}
          const placeholder = rec.byProviderModel['unknown:unknown'] ?? { calls: 0, costCny: 0 }
          for (const k of ['calls', 'input', 'output', 'cacheRead', 'cacheWrite', 'reasoning']) {
            placeholder[k] = (Number(placeholder[k]) || 0) + (k === key ? -delta : 0)
          }
          rec.byProviderModel['unknown:unknown'] = placeholder
          changed += 1
        }
      }
    }
    book.totalsRepaired = 1
    if (changed > 0) scheduleWrite()
    return changed
  } catch {
    return 0
  }
}

/**
 * 一次性把老账本的人民币金额换成「按当前汇率」的口径。
 *
 * 为什么需要：账本里的 costCny 是写入当时用固定汇率 6.6728 折的。
 * 汇率一改，历史金额不会跟着动，面板就会比平台账单少算几个百分点。
 * 这里给每条记录补一个 costUsd（= 老 costCny / 老汇率），再用当前汇率重算
 * costCny；之后记账都自带 costUsd，不再依赖这个反推。
 * 幂等：costUsdV1 标记写进账本，只跑一次。
 */
export function repriceLedger() {
  try {
    const book = load()
    if (book.costUsdV1 === true) return 0
    const rate = usdToCny()
    let touched = 0
    for (const rec of Object.values(book.days ?? {})) {
      let dayUsd = 0
      let dayCny = 0
      for (const [key, entry] of Object.entries(rec?.byProviderModel ?? {})) {
        if (entry === null || typeof entry !== 'object') continue
        if (typeof entry.costUsd !== 'number') {
          entry.costUsd = (Number(entry.costCny) || 0) / LEGACY_USD_TO_CNY
          touched += 1
        }
        const usd = Number(entry.costUsd) || 0
        const cny = usd * rate
        if (Math.abs((Number(entry.costCny) || 0) - cny) > 1e-9) {
          entry.costCny = cny
          touched += 1
        }
        const prov = String(key).includes(':') ? String(key).split(':')[0] : String(key)
        if (isMoneyProvider(prov)) {
          dayUsd += usd
          dayCny += cny
        }
      }
      rec.costUsd = dayUsd
      rec.costCny = dayCny
    }
    book.costUsdV1 = true
    if (touched > 0) scheduleWrite()
    return touched
  } catch {
    return 0
  }
}

/**
 * 一次性补算「当时按 token 记账、没有计价」的条目（deepseek-account 等）。
 *
 * 账本里 token 是全的，只是 costUsd/costCny 写成了 0。这里按 provider:model
 * 里的模型名重新走 computeCost，倒推回那一天的金额，并重算当天小计。
 * 幂等：跑完在账本里记 accountCostV1，之后不再执行。
 */
export function backfillAccountCosts() {
  try {
    const book = load()
    if (book.accountCostV1 === true) return 0
    const rate = usdToCny()
    let touched = 0
    for (const [day, rec] of Object.entries(book.days ?? {})) {
      if (rec === null || typeof rec !== 'object') continue
      const at = new Date(`${day}T12:00:00+08:00`).getTime()
      let dayUsd = 0
      let dayCny = 0
      for (const [key, entry] of Object.entries(rec.byProviderModel ?? {})) {
        if (entry === null || typeof entry !== 'object') continue
        const prov = String(key).includes(':') ? String(key).split(':')[0] : String(key)
        const already = Number(entry.costUsd) || Number(entry.costCny) || 0
        if (already === 0 && isMoneyProvider(prov)) {
          const model = String(key).includes(':') ? String(key).split(':').slice(1).join(':') : 'default'
          const priced = computeCost(model, {
            input: Number(entry.input) || 0,
            output: Number(entry.output) || 0,
            cacheRead: Number(entry.cacheRead) || 0,
            cacheWrite: Number(entry.cacheWrite) || 0,
            reasoning: Number(entry.reasoning) || 0,
          }, Number.isFinite(at) ? at : Date.now())
          if ((priced.usd ?? 0) > 0 || (priced.cny ?? 0) > 0) {
            entry.costUsd = priced.usd ?? 0
            entry.costCny = priced.cny ?? 0
            touched += 1
          }
        }
      }
      for (const [key, entry] of Object.entries(rec.byProviderModel ?? {})) {
        if (entry === null || typeof entry !== 'object') continue
        const prov = String(key).includes(':') ? String(key).split(':')[0] : String(key)
        if (!isMoneyProvider(prov)) continue
        dayUsd += Number(entry.costUsd) || 0
        dayCny += Number(entry.costCny) || 0
      }
      rec.costUsd = Math.round(dayUsd * 1e6) / 1e6
      rec.costCny = Math.round(dayCny * 1e6) / 1e6
    }
    book.accountCostV1 = true
    scheduleWrite()
    return touched
  } catch {
    return 0
  }
}

export function importFromLegacy() {
  try {
    const legacyPath = join(homedir(), '.dsh', 'storages', 'cost-meter', 'ledger.json')
    const legacy = JSON.parse(readFileSync(legacyPath, 'utf8'))
    const book = load()
    // 一次性迁移标记：跑过就不再跑，避免每次启动都用老账本的旧数字
    // 覆盖自建账本已经累积的 calls / token（曾导致调用次数显示差一倍）。
    if (book.legacyImported === true) return 0
    let imported = 0
    for (const [day, rec] of Object.entries(legacy?.days ?? {})) {
      const record = dayRecord(book.days, day)
      for (const [key, entry] of Object.entries(rec?.byProviderModel ?? {})) {
        const prov = String(key).split(':')[0]
        // 只收金额制供应商的钱，积分制跳过。
        if (!isMoneyProvider(prov)) continue
        const cost = typeof entry.costCny === 'number' ? entry.costCny : 0
        const model = key.includes(':') ? key.split(':').slice(1).join(':') : key
        const pmKey = `${prov}:${model}`
        const pm = record.byProviderModel[pmKey] ?? { calls: 0, costCny: 0 }
        // 只搬金额：calls / token 是自建账本自己采的，绝不能用老账本覆盖。
        // 若自建账本还没有这个 pmKey，才用老账本建一条占位（金额对得上即可）。
        if (record.byProviderModel[pmKey] === undefined) {
          pm.calls = 0
          for (const b of BUCKETS) pm[b] = typeof entry[b] === 'number' ? entry[b] : 0
        }
        // 金额取两者较大者：自建账本可能已经采了新的钱，别把它压回旧值。
        pm.costCny = Math.max(pm.costCny ?? 0, cost)
        record.byProviderModel[pmKey] = pm
        imported += 1
      }
    }
    book.legacyImported = true
    // 清掉积分制供应商残留的金额（之前「按模型计价」错误写入的），
    // 并重算每天总额（只统计金额制供应商）。
    for (const rec of Object.values(book.days ?? {})) {
      let total = 0
      for (const [key, entry] of Object.entries(rec?.byProviderModel ?? {})) {
        const prov = String(key).split(':')[0]
        if (isMoneyProvider(prov)) {
          total += entry?.costCny ?? 0
        } else {
          // 积分制供应商不该有金额，之前算错的清零。
          entry.costCny = 0
        }
      }
      rec.costCny = total
    }
    if (imported > 0) scheduleWrite()
    return imported
  } catch {
    return 0
  }
}
