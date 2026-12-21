/** index.js 与 panel.js 共用的小工具。 */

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
