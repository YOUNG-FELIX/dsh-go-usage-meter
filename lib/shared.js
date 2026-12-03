/**
 * index.js 与 panel.js 共用的小工具。
 * 抽出来是为了避免同一逻辑两处各写一份——曾因改一处漏一处导致点选失效。
 */

/**
 * 把点按事件里的值对回选项的 value。
 * App 回传的可能是选项 value、中文标签、或下标，三种都要认。
 */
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
