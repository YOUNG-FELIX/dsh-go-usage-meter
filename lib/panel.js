/**
 * 模型用量面板（dsh-go view v2）：
 *   - 顶部状态卡片：当前供应商徽标 + 上次刷新时间 + 原生 pending 旋转刷新按钮；
 *   - 四页签「用量 / 花费 / 配置 / 添加供应商」，使用 v2 card 容器、metric 7 天趋势折线、
 *     progress 环形优惠时段仪表盘、segmented 快捷切换；
 *   - 供应商卡片按真实数量动态生成（零空白折叠胶囊），「其他 N 家」折叠头直接展示金额与积分汇总。
 */
import { appendFileSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { chartData, costStats, dayDetail, money, peakStatus, sessionCostOf, sessionCreditsOf, tokenStats } from './cost.js'
import { fmtTokens, pickOption } from './shared.js'
import {
  readCustomConfigRaw, normalizeCustomEntry, upsertCustomEntry, deleteCustomEntry,
} from './custom.js'

const DEBUG_LOG = join(homedir(), '.dsh', 'dsh-go', 'dsh-go-usage-meter.debug.log')

const CREDIT_LABEL = {
  workbuddy: 'WorkBuddy', 'workbuddy-optimize': 'WorkBuddy 优化版',
  trae: 'Trae', 'trae-ofm': 'Trae', doubao: '豆包',
  qoder: 'Qoder', minimax: 'MiniMax', zcode: 'ZCode', codearts: 'CodeArts',
}
const CREDIT_SHORT = {
  workbuddy: 'WB', 'workbuddy-optimize': 'WB',
  trae: 'Trae', 'trae-ofm': 'Trae', doubao: '豆包',
  qoder: 'Qd', minimax: 'MM', zcode: 'ZCode', codearts: 'CA',
}

// ---------------------------------------------------------------- 表单草稿
const EMPTY_DRAFT = () => ({
  preset: 'custom', id: '', name: '', short: '', url: '', method: 'GET',
  headers: '', body: '', path: '', totalPath: '', kind: 'percent',
  currency: '¥', match: '',
})
let draft = EMPTY_DRAFT()
let formMessage = '选预设自动填模板；也可全部自己填。保存后重启引擎生效。'

const PRESET_OPTIONS = [
  { label: '自定义（全部手填）', value: 'custom' },
  { label: 'DeepSeek 官方', value: 'deepseek' },
  { label: 'OpenRouter', value: 'openrouter' },
  { label: '硅基流动', value: 'siliconflow' },
  { label: '火山方舟', value: 'volcengine' },
  { label: '月之暗面', value: 'moonshot' },
  { label: '智谱 GLM', value: 'zhipu' },
]

const PRESET_TEMPLATES = {
  deepseek: { id: 'ds_official', name: 'DeepSeek', short: 'DS2', url: 'https://api.deepseek.com/user/balance', method: 'GET', headers: '{"Authorization":"Bearer {{DEEPSEEK_API_KEY}}"}', body: '', path: 'balance_infos.0.total_balance', totalPath: '', kind: 'balance', currency: 'CNY', match: 'deepseek' },
  openrouter: { id: 'openrouter', name: 'OpenRouter', short: 'OR', url: 'https://openrouter.ai/api/v1/credits', method: 'GET', headers: '{"Authorization":"Bearer {{OPENROUTER_API_KEY}}"}', body: '', path: 'data.total_credits', totalPath: '', kind: 'balance', currency: 'USD', match: 'openrouter' },
  siliconflow: { id: 'siliconflow', name: '硅基流动', short: 'SF', url: 'https://api.siliconflow.cn/v1/user/info', method: 'GET', headers: '{"Authorization":"Bearer {{SILICONFLOW_API_KEY}}"}', body: '', path: 'data.balance', totalPath: '', kind: 'balance', currency: 'CNY', match: 'siliconflow' },
  volcengine: { id: 'volcengine', name: '火山方舟', short: '火山', url: 'https://ark.cn-beijing.volces.com/api/v3/balance', method: 'GET', headers: '{"Authorization":"Bearer {{ARK_API_KEY}}"}', body: '', path: 'data.remain', totalPath: '', kind: 'balance', currency: 'CNY', match: 'volcengine' },
  moonshot: { id: 'moonshot', name: '月之暗面', short: 'Kimi', url: 'https://api.moonshot.cn/v1/users/me/balance', method: 'GET', headers: '{"Authorization":"Bearer {{MOONSHOT_API_KEY}}"}', body: '', path: 'data.available_balance', totalPath: '', kind: 'balance', currency: 'CNY', match: 'moonshot' },
  zhipu: { id: 'zhipu', name: '智谱 GLM', short: 'GLM', url: 'https://open.bigmodel.cn/api/paas/v4/account/balance', method: 'GET', headers: '{"Authorization":"Bearer {{ZHIPU_API_KEY}}"}', body: '', path: 'data.remain', totalPath: '', kind: 'balance', currency: 'CNY', match: 'zhipu' },
}

const SELECT_FIELDS = [
  { key: 'preset', label: '预设模板', options: PRESET_OPTIONS, action: 'setPreset' },
  { key: 'method', label: '请求方法', options: [{ label: 'GET', value: 'GET' }, { label: 'POST', value: 'POST' }], action: 'setMethod' },
  { key: 'kind', label: '余额类型', options: [{ label: '百分比', value: 'percent' }, { label: '金额', value: 'balance' }], action: 'setKind' },
]

const TEXT_FIELDS = [
  { key: 'id', label: '唯一 id', placeholder: 'mimo', maxLength: 20, action: 'setId' },
  { key: 'name', label: '显示名称', placeholder: '小米 MiMo', maxLength: 40, action: 'setName' },
  { key: 'short', label: '徽标短名', placeholder: 'MM', maxLength: 8, action: 'setShort' },
  { key: 'url', label: '余额接口 URL', placeholder: 'https://host/api/balance', maxLength: 500, action: 'setUrl' },
  { key: 'path', label: '取值路径', placeholder: 'data.remaining', maxLength: 200, action: 'setPath' },
  { key: 'totalPath', label: '总量路径（可选）', placeholder: 'data.total', maxLength: 200, action: 'setTotalPath' },
  { key: 'headers', label: '请求头 JSON', placeholder: '{"Authorization":"Bearer {{TOKEN}}"}', maxLength: 1000, multiline: true, action: 'setHeaders' },
  { key: 'body', label: 'POST body（可选）', placeholder: '{"key":"value"}', maxLength: 1000, multiline: true, action: 'setBody' },
  { key: 'currency', label: '币种', placeholder: '¥', maxLength: 10, action: 'setCurrency' },
  { key: 'match', label: '当前模型匹配串（可选）', placeholder: 'mimo', maxLength: 60, action: 'setMatch' },
]

// ---------------------------------------------------------------- 调试日志（强制脱敏）
let debugCount = 0

const SENSITIVE_KEY = /header|token|secret|password|authorization|api[-_]?key/i
const CREDENTIAL_LIKE = /(Bearer\s+)\S+|(sk-[A-Za-z0-9_-]{8,})|(AKID[A-Za-z0-9]{8,})/g

export function redactForLog(value, keyHint = '', forceMask = false) {
  if (typeof value === 'string') {
    if (forceMask || SENSITIVE_KEY.test(keyHint)) return value.length <= 4 ? '***' : `***${value.slice(-4)}`
    return value.replace(CREDENTIAL_LIKE, (m, bearer, sk, akid) => {
      if (bearer) return `${bearer}***`
      const hit = sk ?? akid ?? m
      return `${hit.slice(0, 3)}***${hit.slice(-4)}`
    })
  }
  if (Array.isArray(value)) return value.map((v) => redactForLog(v, '', forceMask))
  if (value && typeof value === 'object') {
    const out = {}
    for (const [k, v] of Object.entries(value)) out[k] = redactForLog(v, k, forceMask)
    return out
  }
  return value
}

function debugLog(tag, payload) {
  if (debugCount++ > 300) return
  try {
    let text
    try { text = JSON.stringify(redactForLog(payload, tag, /headers|body/i.test(tag))).slice(0, 1500) } catch { text = String(payload) }
    let size = 0
    try { size = statSync(DEBUG_LOG).size } catch {}
    const line = `${new Date().toISOString()} ${tag} ${text}\n`
    if (size > 65536) writeFileSync(DEBUG_LOG, `[log reset]\n${line}`, { mode: 384 })
    else appendFileSync(DEBUG_LOG, line, { mode: 384 })
  } catch {}
}

function extractValue(event, field) {
  const v = event?.value
  if (v === undefined || v === null) return undefined
  if (typeof v === 'string') return v
  if (typeof v === 'number' || typeof v === 'boolean') return String(v)
  if (typeof v === 'object' && !Array.isArray(v)) {
    const direct = v[field] ?? v[`f_${field}`] ?? v[`data.f_${field}`]
    if (typeof direct === 'string') return direct
    const inner = v.value ?? v.text ?? v.input ?? v.newValue ?? v.fieldValue
    if (typeof inner === 'string') return inner
    if (inner && typeof inner === 'object' && typeof inner.value === 'string') return inner.value
  }
  return undefined
}

function mergeEventIntoDraft(event) {
  const v = event?.value
  if (!v || typeof v !== 'object' || Array.isArray(v)) return
  if (typeof v.field === 'string' && typeof v.value === 'string' && v.field in draft) {
    draft[v.field] = v.value
  }
  for (const box of [v, v.draft, v.values, v.form]) {
    if (!box || typeof box !== 'object' || Array.isArray(box)) continue
    for (const key of Object.keys(draft)) {
      const got = box[key] ?? box[`f_${key}`] ?? box[`data.f_${key}`]
      if (typeof got === 'string') draft[key] = got
    }
  }
}

function applyPreset(value) {
  const tpl = PRESET_TEMPLATES[value]
  if (tpl === undefined) return
  draft = { ...EMPTY_DRAFT(), ...tpl, preset: value }
}

let providerInfoCache = { at: 0, text: '' }
function invalidateProviderInfo() { providerInfoCache = { at: 0, text: '' } }

function providerInfoText() {
  const now = Date.now()
  if (providerInfoCache.text && now - providerInfoCache.at < 5000) return providerInfoCache.text
  const raw = readCustomConfigRaw()
  if (raw.length === 0) {
    providerInfoCache = { at: now, text: '还没有自定义供应商。' }
    return providerInfoCache.text
  }
  const lines = [`共 ${raw.length} 个自定义供应商：`]
  for (const c of raw) {
    lines.push(`${c.id}：${c.name ?? c.id}`)
    lines.push(`${c.url ?? ''}`)
    lines.push(`${c.method ?? 'GET'} · ${c.path ?? ''}${c.totalPath ? ` / ${c.totalPath}` : ''} · ${c.kind ?? 'percent'}${c.currency ? ` ${c.currency}` : ''}`)
  }
  providerInfoCache = { at: now, text: lines.join('\n') }
  return providerInfoCache.text
}

function draftPatch(settings) {
  const out = {}
  for (const [k, v] of Object.entries(draft)) out[`f_${k}`] = v
  out.formHint = formMessage
  out.providerInfo = providerInfoText()
  out.segMode = settings.readMode()
  out.segSort = settings.readSort()
  out.segDensity = settings.readShowUnavailable() ? 'all' : 'compact'
  out.segStrip = typeof settings.readStripDetail === 'function' ? settings.readStripDetail() : 'normal'
  out.segRefresh = typeof settings.readRefreshIntervalMin === 'function' ? String(settings.readRefreshIntervalMin()) : '3'
  return out
}

let settingsRef = null
let chartRange = '7d'
let chartAnchor = new Date()
let heatDay = ''
let chartKind = 'donut'

function fieldActions() {
  const out = {}
  for (const f of [...SELECT_FIELDS, ...TEXT_FIELDS]) {
    out[f.action] = (scope, event) => {
      debugLog(`onChange:${f.key}`, event)
      const value = extractValue(event, f.key)
      if (value !== undefined) {
        draft[f.key] = value
        if (f.key === 'preset') applyPreset(value)
      } else {
        mergeEventIntoDraft(event)
      }
      return { patch: { ...draftPatch(settingsRef), formHint: formMessage } }
    }
  }
  return out
}

// ---------------------------------------------------------------- 面板定义
export function createPanel(ctx, legacy, settings) {
  settingsRef = settings

  const inputNodes = [
    ...SELECT_FIELDS.map((f) => ({
      type: 'select', label: f.label, bind: `data.f_${f.key}`,
      options: f.options, onChange: f.action,
    })),
    ...TEXT_FIELDS.map((f) => ({
      type: 'textField', label: f.label, bind: `data.f_${f.key}`,
      placeholder: f.placeholder, maxLength: f.maxLength,
      ...(f.multiline ? { multiline: true, maxLines: 4 } : {}),
      onChange: f.action,
    })),
  ]

  const view = () => {
    // 动态按真实供应商数构建折叠卡：
    //   - 有几家画几张（最多 4 张主卡），彻底消灭空白折叠胶囊；
    //   - 只有存在「其他供应商」时才画「其他 N 家 · 汇总」折叠胶囊。
    const counts = typeof legacy.getDisplayCounts === 'function'
      ? legacy.getDisplayCounts()
      : { headCount: 0, othersCount: 0 }
    const headCount = Math.max(0, Math.min(4, Number(counts.headCount) || 0))
    const hasOthers = (Number(counts.othersCount) || 0) > 0

    const vendorNodes = []
    if (headCount === 0) {
      vendorNodes.push({
        type: 'emptyState',
        title: '暂无供应商余额数据',
        message: '点击刷新立即查询已配置的模型余额',
        icon: 'chart',
        action: { label: '立即刷新', icon: 'refresh', action: 'refresh' },
      })
    } else {
      for (let i = 0; i < headCount; i += 1) {
        vendorNodes.push({
          type: 'collapsible',
          label: { $: `data.v${i}Label` },
          expanded: false,
          children: [
            { type: 'text', text: { $: `data.v${i}Unit` }, tone: 'muted', style: { size: 'caption', maxLines: { $: `data.v${i}UnitLines` } } },
            { type: 'table', columns: { $: `data.v${i}AccCols` }, rows: { $: `data.v${i}AccRows` } },
          ],
        })
      }
      if (hasOthers) {
        vendorNodes.push({
          type: 'collapsible',
          label: { $: 'data.vendorsOthersLabel' },
          expanded: false,
          children: [
            { type: 'table', columns: { $: 'data.othersCols' }, rows: { $: 'data.othersRows' } },
          ],
        })
      }
    }

    return {
      v: 2,
      type: 'stack',
      title: '模型用量',
      accent: 'app',
      style: { gap: 'M' },
      children: [
        // ── 顶栏状态与刷新：使用原生 pending 按钮提供加载旋转与 Toast 反馈 ──
        {
          type: 'stack',
          style: { card: 'surface', padding: 'S', gap: 'S' },
          children: [
            {
              type: 'row',
              style: { align: 'center', gap: 'S' },
              children: [
                { type: 'badge', text: '实时', tone: 'good' },
                { type: 'text', text: { $: 'data.activeProviderLabel' }, style: { size: 'body', weight: 'semibold' } },
              ],
            },
            { type: 'text', text: { $: 'data.refreshStatus' }, tone: 'muted', style: { size: 'caption' } },
            {
              type: 'actions',
              items: [{ label: '刷新余额', icon: 'refresh', action: 'refresh' }],
            },
          ],
        },
        {
          type: 'tabs',
          items: [
            {
              label: '用量',
              children: [
                // ── 今日三格（附 7 天趋势折线 trend） ──
                {
                  type: 'stack',
                  style: { card: 'surface', padding: 'S', gap: 'S' },
                  children: [
                    {
                      type: 'grid',
                      columns: 3,
                      children: [
                        { type: 'metric', label: { $: 'data.heroMoneyLabel' }, value: { $: 'data.heroMoneyValue' }, caption: { $: 'data.heroMoneyCaption' }, trend: { $: 'data.heroMoneyTrend' } },
                        { type: 'metric', label: { $: 'data.heroCreditLabel' }, value: { $: 'data.heroCreditValue' }, caption: { $: 'data.heroCreditCaption' }, trend: { $: 'data.heroCreditTrend' } },
                        { type: 'metric', label: { $: 'data.heroTokenLabel' }, value: { $: 'data.heroTokenValue' }, caption: { $: 'data.heroTokenCaption' }, trend: { $: 'data.heroTokenTrend' } },
                      ],
                    },
                  ],
                },
                // ── 供应商余额卡片组（零空白占位） ──
                {
                  type: 'stack',
                  style: { card: 'surface', padding: 'S', gap: 'S' },
                  children: [
                    { type: 'text', text: { $: 'data.vendorCount' }, style: { size: 'caption', weight: 'semibold' }, tone: 'muted' },
                    ...vendorNodes,
                  ],
                },
                // ── 本会话消耗 ──
                {
                  type: 'stack',
                  style: { card: 'surface', padding: 'S', gap: 'S' },
                  children: [
                    { type: 'text', text: '本会话消耗', tone: 'muted', style: { size: 'caption', weight: 'semibold' } },
                    { type: 'keyValue', items: { $: 'data.costExtra' } },
                  ],
                },
                // ── 优惠时段（水平进度条更直观） ──
                {
                  type: 'stack',
                  style: { card: 'surface', padding: 'S', gap: 'S' },
                  children: [
                    { type: 'text', text: '优惠时段', tone: 'muted', style: { size: 'caption', weight: 'semibold' } },
                    { type: 'progress', shape: 'bar', label: { $: 'data.peakLabel' }, value: { $: 'data.peakPercent' }, max: 100, caption: { $: 'data.peakCaption' }, tone: { $: 'data.peakTone' } },
                    { type: 'text', text: { $: 'data.peakNote' }, tone: 'muted', style: { size: 'caption', maxLines: { $: 'data.peakNoteLines' } } },
                  ],
                },
                { type: 'text', text: { $: 'data.footer' }, tone: 'muted', style: { size: 'caption', align: 'center' } },
              ],
            },
            {
              label: '花费',
              children: [
                {
                  type: 'stack',
                  style: { card: 'surface', padding: 'S', gap: 'S' },
                  children: [
                    { type: 'text', text: '金额账本', tone: 'muted', style: { size: 'caption', weight: 'semibold' } },
                    { type: 'keyValue', items: { $: 'data.moneyRows' } },
                    { type: 'divider', size: 'S' },
                    { type: 'text', text: '积分账本', tone: 'muted', style: { size: 'caption', weight: 'semibold' } },
                    { type: 'keyValue', items: { $: 'data.creditRows' } },
                  ],
                },
                {
                  type: 'stack',
                  style: { card: 'surface', padding: 'S', gap: 'S' },
                  children: [
                    {
                      type: 'segmented', label: '统计范围', bind: 'data.segRange', onChange: 'chartRange',
                      options: [{ label: '近 7 天', value: '7d' }, { label: '按月', value: 'month' }, { label: '全部', value: 'all' }],
                    },
                    {
                      type: 'row',
                      style: { align: 'center', columns: [1, 4, 1] },
                      children: [
                        { type: 'actions', items: [{ label: '‹', action: 'chartPrev', style: 'plain' }] },
                        { type: 'text', text: { $: 'data.chartTitle' }, style: { size: 'body', weight: 'semibold', align: 'center' } },
                        { type: 'actions', items: [{ label: '›', action: 'chartNext', style: 'plain' }] },
                      ],
                    },
                    {
                      type: 'segmented', label: '图表', bind: 'data.segChart', onChange: 'chartKind',
                      options: [{ label: '环状占比', value: 'donut' }, { label: '每日柱状', value: 'bar' }],
                    },
                    { type: 'chart', kind: { $: 'data.chartKind' }, categories: { $: 'data.chartCats' }, series: { $: 'data.chartSeries' }, unit: { $: 'data.chartUnit' }, caption: { $: 'data.chartCap' } },
                    { type: 'divider', size: 'S' },
                    { type: 'text', text: '各供应商 token（本月 / 累计）', tone: 'muted', style: { size: 'caption', weight: 'semibold' } },
                    { type: 'keyValue', items: { $: 'data.tokenRows' } },
                  ],
                },
                {
                  type: 'stack',
                  style: { card: 'surface', padding: 'S', gap: 'S' },
                  children: [
                    { type: 'text', text: '按日明细', tone: 'muted', style: { size: 'caption', weight: 'semibold' } },
                    {
                      type: 'row',
                      style: { columns: 'equal' },
                      children: [
                        {
                          type: 'select', label: '上半月（1–15）', bind: 'data.heatPick', onChange: 'heatPick',
                          options: Array.from({ length: 15 }, (_, k) => ({ label: String(k + 1).padStart(2, '0'), value: String(k + 1) })),
                        },
                        {
                          type: 'select', label: '下半月（16–31）', bind: 'data.heatPick2', onChange: 'heatPick2',
                          options: Array.from({ length: 16 }, (_, k) => ({ label: String(k + 16), value: String(k + 16) })),
                        },
                      ],
                    },
                    { type: 'keyValue', items: { $: 'data.heatDetail' } },
                  ],
                },
                { type: 'text', text: '本月按模型', tone: 'muted', style: { size: 'caption', weight: 'semibold' } },
                { type: 'compare', items: { $: 'data.modelCards' } },
              ],
            },
            {
              label: '配置',
              children: [
                {
                  type: 'stack',
                  style: { card: 'surface', padding: 'S', gap: 'S' },
                  children: [
                    { type: 'text', text: '显示与自动刷新', tone: 'muted', style: { size: 'caption', weight: 'semibold' } },
                    {
                      type: 'segmented', label: '显示范围', bind: 'data.segMode', onChange: 'mode',
                      options: [{ label: '全部', value: 'all' }, { label: '仅当前', value: 'current' }],
                    },
                    {
                      type: 'segmented', label: '排序', bind: 'data.segSort', onChange: 'sort',
                      options: [{ label: '多→少', value: 'desc' }, { label: '少→多', value: 'asc' }],
                    },
                    {
                      type: 'segmented', label: '不可用项', bind: 'data.segDensity', onChange: 'density',
                      options: [{ label: '隐藏', value: 'compact' }, { label: '显示', value: 'all' }],
                    },
                    {
                      type: 'segmented', label: '胶囊长度', bind: 'data.segStrip', onChange: 'stripDetail',
                      options: [{ label: '精简', value: 'compact' }, { label: '适中', value: 'normal' }, { label: '全部', value: 'full' }],
                    },
                    {
                      type: 'segmented', label: '定时刷新', bind: 'data.segRefresh', onChange: 'refreshInterval',
                      options: [{ label: '1分', value: '1' }, { label: '3分', value: '3' }, { label: '5分', value: '5' }, { label: '10分', value: '10' }],
                    },
                    { type: 'text', text: '每轮对话结束且有消耗时会自动实时校准余额；定时刷新作为周期兜底。', tone: 'muted', style: { size: 'caption' } },
                  ],
                },
                {
                  type: 'stack',
                  style: { card: 'surface', padding: 'S', gap: 'S' },
                  children: [
                    { type: 'text', text: '自定义供应商的接口', tone: 'muted', style: { size: 'caption', weight: 'semibold' } },
                    { type: 'text', text: { $: 'data.providerInfo' }, tone: 'muted', style: { size: 'caption', maxLines: { $: 'data.providerInfoLines' } } },
                  ],
                },
              ],
            },
            {
              label: '添加供应商',
              children: [
                { type: 'text', text: { $: 'data.formHint' }, tone: 'muted', style: { size: 'caption' } },
                {
                  type: 'form', label: '供应商信息', submitLabel: '保存', submit: 'saveCustom',
                  children: [
                    ...inputNodes,
                    {
                      type: 'collapsible', label: '其他操作', expanded: false,
                      children: [
                        {
                          type: 'actions',
                          items: [
                            { label: '清空表单', action: 'clearDraft', style: 'plain' },
                            { label: '按 id 删除', action: 'deleteCustom', style: 'plain' },
                          ],
                        },
                      ],
                    },
                  ],
                },
              ],
            },
          ],
        },
      ],
    }
  }

  const costPatchOf = (scope) => {
    const stats = costStats()
    const tk = tokenStats()
    if (stats === void 0) {
      return {
        peakLabel: '峰谷', peakPercent: 0, peakCaption: '', peakTone: 'info',
        segRange: chartRange, chartTitle: '',
        segChart: chartKind, chartKind, chartCats: [], chartSeries: [{ values: [] }], chartUnit: '', chartCap: '',
        modelCards: [],
        tokenRows: [],
        heatDetail: [['提示', '选一个日期看明细']], heatPick: '', heatPick2: '',
        costExtra: [['本会话花费', '—']], creditRows: [], moneyRows: [],
        peakNote: '',
      }
    }
    const chart = chartData(chartRange, chartAnchor)
    const peak = peakStatus()
    const donutList = chartRange === 'all'
      ? tk.byProvider.filter((p) => p.total > 0)
      : tk.byProvider.filter((p) => p.month > 0)
    return {
      peakLabel: peak.label,
      peakPercent: peak.percent,
      peakCaption: peak.caption,
      peakTone: peak.tone,
      heatDetail: heatDay === '' ? [['提示', '选一个日期看明细']] : dayDetail(heatDay),
      segRange: chartRange,
      chartTitle: chart.title,
      segChart: chartKind,
      ...(chartKind === 'donut' ? {
        chartKind: 'donut',
        chartCats: donutList.map((p) => p.label),
        chartSeries: [{
          name: 'Tokens',
          values: donutList.map((p) => Number(((chartRange === 'all' ? p.total : p.month) / 1_000_000).toFixed(1))),
        }],
        chartUnit: 'M tokens',
        chartCap: `${chartRange === 'all' ? '累计' : '本月'}合计 ${fmtTokens(chartRange === 'all' ? tk.total : tk.month)} tokens`,
      } : {
        chartKind: 'bar',
        chartCats: chart.labels,
        chartSeries: [
          { name: `金额 ${stats.symbol}`, values: chart.values },
          { name: '积分', values: chart.credits },
          { name: 'token(M)', values: chart.tokens.map((n) => Number((n / 1_000_000).toFixed(1))) },
        ],
        chartUnit: '',
        chartCap: `${chartRange === 'all' ? '全部' : chartRange === 'month' ? '本月' : '近 7 天'}合计 ${money(chart.total, stats.symbol)} · 点柱子看明细`,
      }),
      tokenRows: tk.byProvider.filter((p) => p.total > 0).map((p) => [p.label, `${fmtTokens(p.month)} / ${fmtTokens(p.total)}`]),
      modelCards: (Array.isArray(stats?.models) ? stats.models : []).slice(0, 4).map((g, i) => ({
        title: `${g.name}  ${g.calls} 次`,
        badge: i === 0 ? '最多' : undefined,
        rows: (g.lines ?? []).map((line) => {
          const text = String(line).trim()
          const cut = text.lastIndexOf('·')
          if (cut <= 0) return [text, '']
          return [text.slice(0, cut).trim(), text.slice(cut + 1).trim()]
        }),
      })),
      costExtra: [
        ['本会话·金额', money(sessionCostOf(scope?.sessionId), stats.symbol)],
        ['本会话·积分', (() => {
          const rows = sessionCreditsOf(scope?.sessionId)
          if (rows.length === 0) return '0'
          return rows.map((r) => `${CREDIT_SHORT[r.id] ?? r.id} ${Math.round(r.credits)}`).join('　')
        })()],
      ],
      moneyRows: [
        ['今日', stats.todayCost],
        ['本月', stats.monthCost],
        ['累计', stats.totalCost],
      ],
      creditRows: (stats.creditBreakdown ?? []).map((row) => {
        const label = CREDIT_LABEL[row.id] ?? row.id
        const todayN = Math.round(row.today * 10) / 10
        const totalN = Math.round(row.total) > 0
          ? Math.round(row.total)
          : Math.round(row.cycle ?? 0)
        return [`${label}·积分`, `今日 ${todayN}　总花费 ${totalN}`]
      }),
      peakNote: stats.peakNote,
    }
  }

  const defaults = () => ({
    activeProviderLabel: '模型用量',
    activeProviderTone: 'info',
    refreshStatus: '正在读取余额…',
    v0Unit: '', v1Unit: '', v2Unit: '', v3Unit: '',
    v0Label: '', v1Label: '', v2Label: '', v3Label: '',
    v0UnitLines: 4, v1UnitLines: 4, v2UnitLines: 4, v3UnitLines: 4,
    v0AccCols: ['账号', '余额'], v0AccRows: [],
    v1AccCols: ['账号', '余额'], v1AccRows: [],
    v2AccCols: ['账号', '余额'], v2AccRows: [],
    v3AccCols: ['账号', '余额'], v3AccRows: [],
    othersCols: ['供应商', '类型'], othersRows: [],
    vendorsOthersLabel: '', vendorCount: '0 家供应商',
    heroMoneyLabel: '今日金额', heroMoneyValue: '—', heroMoneyCaption: '', heroMoneyTrend: [0, 0],
    heroCreditLabel: '今日积分', heroCreditValue: '—', heroCreditCaption: '', heroCreditTrend: [0, 0],
    heroTokenLabel: '今日 token', heroTokenValue: '—', heroTokenCaption: '', heroTokenTrend: [0, 0],
    peakNoteLines: 6, providerInfoLines: 20,
    footer: '正在查询余额…',
    peakLabel: '峰谷', peakPercent: 0, peakCaption: '', peakTone: 'info',
    segRange: chartRange, chartTitle: '',
    segChart: chartKind, chartKind, chartCats: [], chartSeries: [{ values: [] }], chartUnit: '', chartCap: '',
    heatDetail: [['提示', '选一个日期看明细']], heatPick: '', heatPick2: '',
    costExtra: [['本会话花费', '…']], creditRows: [], moneyRows: [], peakNote: '',
  })

  const data = (scope, emit) => {
    emit({ ...draftPatch(settings), ...defaults() })
    return legacy.data(scope, (patch) => {
      const costPatch = costPatchOf(scope)
      emit({
        ...draftPatch(settings),
        ...defaults(),
        ...patch,
        ...costPatch,
      })
    })
  }

  const pickDay = (event) => {
    const raw = String(event?.value?.value ?? event?.value ?? '').trim()
    const day = Number(raw.replace(/[^0-9]/g, ''))
    if (!Number.isInteger(day) || day < 1 || day > 31) {
      heatDay = ''
      return { toast: '选一个日期' }
    }
    const month = `${chartAnchor.getFullYear()}-${String(chartAnchor.getMonth() + 1).padStart(2, '0')}`
    heatDay = `${month}-${String(day).padStart(2, '0')}`
    return {
      patch: {
        heatDetail: dayDetail(heatDay),
        heatPick: day <= 15 ? String(day) : '',
        heatPick2: day > 15 ? String(day) : '',
      },
    }
  }

  const actions = {
    ...legacy.actions,
    ...fieldActions(),

    // 包装刷新动作：把 costPatch + draftPatch 一并合进延后结果，保证刷新完所有页签同步最新！
    refresh: (scope) => {
      const base = legacy.actions.refresh(scope)
      if (base && base.pending && typeof base.result === 'function') {
        return {
          pending: base.pending,
          result: async (signal) => {
            const res = await base.result(signal)
            return {
              ...res,
              patch: {
                ...draftPatch(settings),
                ...defaults(),
                ...(res?.patch ?? {}),
                ...costPatchOf(scope),
              },
            }
          },
        }
      }
      return base
    },

    chartKind: (scope, event) => {
      const raw = String(event?.value?.value ?? event?.value ?? '').trim()
      const next = raw === 'bar' || raw === '每日柱状' ? 'bar'
        : raw === 'donut' || raw === '环状占比' ? 'donut' : ''
      if (next === '') return { toast: '未知的图表类型' }
      chartKind = next
      return { toast: next === 'donut' ? '环状占比' : '每日柱状', patch: costPatchOf(scope) }
    },

    saveCustom: (scope, event) => {
      debugLog('saveCustom', event)
      mergeEventIntoDraft(event)
      const norm = normalizeCustomEntry(draft)
      if (!norm.ok) {
        formMessage = `未保存：${norm.reason}`
        return { patch: draftPatch(settings), toast: formMessage.slice(0, 40) }
      }
      if (upsertCustomEntry(norm.entry) === false) {
        formMessage = '未保存：写文件失败'
        return { patch: draftPatch(settings), toast: '写文件失败' }
      }
      invalidateProviderInfo()
      formMessage = `已保存 ${norm.entry.id}（${norm.entry.name}）。重启引擎后开始查询。`
      return { patch: draftPatch(settings), refresh: true, toast: '已保存，重启引擎生效' }
    },

    chartPrev: (scope) => {
      chartAnchor = chartRange === 'month'
        ? new Date(chartAnchor.getFullYear(), chartAnchor.getMonth() - 1, 1)
        : new Date(chartAnchor.getTime() - 7 * 86_400_000)
      heatDay = ''
      const patch = costPatchOf(scope)
      return { patch, toast: `◀ ${patch.chartTitle}` }
    },

    chartNext: (scope) => {
      chartAnchor = chartRange === 'month'
        ? new Date(chartAnchor.getFullYear(), chartAnchor.getMonth() + 1, 1)
        : new Date(chartAnchor.getTime() + 7 * 86_400_000)
      heatDay = ''
      const patch = costPatchOf(scope)
      return { patch, toast: `${patch.chartTitle} ▶` }
    },

    chartRange: (scope, event) => {
      debugLog('chartRange', event)
      const next = pickOption(event, { '7d': ['近 7 天', '最近 7 天', '近7天', '7天'], month: ['按月', '最近一个月', '本月'], all: ['全部', 'all'] })
      if (next === void 0) return { toast: '未知的统计范围' }
      chartRange = next
      chartAnchor = new Date()
      heatDay = ''
      return { patch: costPatchOf(scope) }
    },

    heatPick: (scope, event) => pickDay(event),
    heatPick2: (scope, event) => pickDay(event),

    clearDraft: () => {
      draft = EMPTY_DRAFT()
      formMessage = '已清空表单。'
      return { patch: draftPatch(settings), toast: '已清空' }
    },

    deleteCustom: () => {
      const id = String(draft.id ?? '').trim()
      if (!id) {
        formMessage = '未删除：先填 id（或选一个预设）'
        return { patch: draftPatch(settings), toast: '先填 id' }
      }
      if (deleteCustomEntry(id) === false) {
        formMessage = '未删除：写文件失败'
        return { patch: draftPatch(settings), toast: '写文件失败' }
      }
      invalidateProviderInfo()
      formMessage = `已删除 ${id}。重启引擎后生效。`
      return { patch: draftPatch(settings), refresh: true, toast: `已删除 ${id}` }
    },
  }

  return { view, data, actions }
}
