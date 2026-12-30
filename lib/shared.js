/** index.js、panel.js、web.js、cost.js 与读取器共用的纯工具。 */
import { readFileSync, statSync } from 'node:fs'

/** 把点按事件的值对回选项 value：value / 中文标签 / 下标三种都认。 */
export function pickOption(event, table) {
  const raw = event?.value?.value ?? event?.value ?? event?.selected ?? event?.index
  const keys = Object.keys(table)
  if (typeof raw === 'number' && Number.isInteger(raw)) return keys[raw]
  const text = String(raw ?? '').trim().toLowerCase()
  for (const [value, aliases] of Object.entries(table)) {
    if (text === value.toLowerCase() || aliases.some((a) => a.toLowerCase() === text)) return value
  }
  return void 0
}

/** 大数字压成 1.2M / 34K，面板 / Web / 胶囊统一口径。 */
export function fmtTokens(n) {
  const v = typeof n === 'number' && Number.isFinite(n) ? n : 0
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(1)}M`
  if (v >= 1_000) return `${Math.round(v / 1_000)}K`
  return String(Math.round(v))
}

/** 积分数量格式化：整数不带小数，小数留 1 位，≥1万压成 X.X万。 */
export function fmtCredits(n) {
  const v = typeof n === 'number' && Number.isFinite(n) ? n : 0
  if (Math.abs(v) >= 10_000) return `${Math.round(v / 1000) / 10}万`
  return Number.isInteger(Math.round(v * 10) / 10) ? String(Math.round(v)) : (Math.round(v * 10) / 10).toFixed(1)
}

/** 剥离 YAML/JSON flow 值尾部逗号与首尾引号，兼容 JSON 转义字符串。 */
function cleanRefValue(raw) {
  let val = String(raw ?? '').trim()
  // Flow-style YAML (`refs:\n  {\n    KEY: "val",\n  }`) 末尾带逗号，必须先去掉逗号再剥引号。
  if (val.endsWith(',')) val = val.slice(0, -1).trim()
  if (val.length >= 2 && val.startsWith('"') && val.endsWith('"')) {
    try { return JSON.parse(val) } catch { return val.slice(1, -1) }
  }
  if (val.length >= 2 && val.startsWith("'") && val.endsWith("'")) {
    return val.slice(1, -1).replace(/''/g, "'")
  }
  return val
}

/**
 * 解析 `.credentials.yaml` 的 `refs:` 段：同时兼容
 *   1. Block YAML：`refs:\n  KEY: value`
 *   2. Flow YAML / JSON：`refs:\n  {\n    KEY: "value",\n  }`
 *   3. 老式 `KEY=value` 行
 */
export function parseCredentialsRefs(text) {
  const map = {}
  if (typeof text !== 'string' || text === '') return map
  let inRefs = false
  let refsIndent = -1
  let inBraces = false
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/\t/g, '  ')
    const trimmed = line.trim()
    if (!inRefs) {
      if (/^refs:\s*\{?\s*$/.test(trimmed)) {
        inRefs = true
        refsIndent = line.match(/^\s*/)[0].length
        inBraces = trimmed.endsWith('{')
        continue
      }
      const eq = line.match(/^\s*([A-Za-z0-9_]+)\s*=\s*(.+?)\s*$/)
      if (eq) map[eq[1]] = cleanRefValue(eq[2])
      continue
    }
    if (trimmed === '' || trimmed.startsWith('#')) continue
    if (trimmed === '{') { inBraces = true; continue }
    if (trimmed === '}' || trimmed === '},') { inBraces = false; inRefs = false; continue }
    const indent = line.match(/^\s*/)[0].length
    if (!inBraces && indent <= refsIndent) { inRefs = false; continue }
    const m = line.match(/^\s*["']?([A-Za-z0-9_]+)["']?\s*:\s*(.*)$/)
    if (!m) continue
    const cleaned = cleanRefValue(m[2])
    if (cleaned !== '') map[m[1]] = cleaned
  }
  return map
}

const credsCacheByPath = new Map()

/** 带 mtime + 30s TTL 缓存的凭据 refs 读取器（改 key 后立即失效重读，无需重启）。 */
export function readCredentialsRefsCached(credFile) {
  let stamp = -1
  let size = -1
  try {
    const st = statSync(credFile)
    stamp = st.mtimeMs
    size = st.size
  } catch {
    return {}
  }
  const hit = credsCacheByPath.get(credFile)
  if (hit && hit.mtimeMs === stamp && hit.size === size && Date.now() - hit.at < 30_000) {
    return hit.map
  }
  let map = {}
  try {
    map = parseCredentialsRefs(readFileSync(credFile, 'utf8'))
  } catch {
    map = {}
  }
  credsCacheByPath.set(credFile, { at: Date.now(), mtimeMs: stamp, size, map })
  return map
}
