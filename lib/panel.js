/**
 * 模型用量面板 · view v2（P1 设计返工版）。
 *
 * 用户设计意见（2026-11-10）：
 *  1. 展开的内容太长 → 不再把所有区块平铺，改成「芯片分栏」：顶部一排 tab
 *     （用量 / 配置 / 添加供应商），点哪个看哪个，一屏只放一个区块。
 *  2. 去掉「自动获取模型」——查余额用不到模型清单。
 *  3. 按供应商特点显示：
 *     - DeepSeek：只显示名称 + 金额（不加「官方」）
 *     - WorkBuddy / Trae：积分制 → 直接显示积分，不显示百分比
 *     - 豆包：百分比 + 进度条
 *     - 多账号 → 每个账号单独一行，不截断
 *  4. 显示设置不再「勾选框 + 切换收纳」两个入口，改成三个小的分段选择器，
 *     刷新按钮收进配置栏，不再占大字按钮。
 *
 * 原来那套 data / actions 原样复用（legacy），这里只换外层视图。
 */
import { appendFileSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'

/** 大数字压成 1.2M / 34K，避免面板出现一长串数字。 */
function fmtTokens(n) {
  const v = typeof n === 'number' && Number.isFinite(n) ? n : 0
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(1)}M`
  if (v >= 1_000) return `${Math.round(v / 1_000)}K`
  return String(Math.round(v))
}

import { CREDIT_UNIT_PROVIDERS, chartData, costStats, creditCycleUsed, creditSpentToday, creditSpentTotal, dayDetail, lastRemainOf, lastTurnSpendOf, money, peakStatus, providerCostToday, providerCostTotal, sessionCostOf, sessionCreditsOf, tokenStats } from './cost.js'
import { join } from 'node:path'
import { pickOption } from './shared.js'
import {
  readCustomConfigRaw, normalizeCustomEntry, upsertCustomEntry, deleteCustomEntry,
} from './custom.js'

const DEBUG_LOG = join(homedir(), '.dsh', 'dsh-go', 'dsh-go-usage-meter.debug.log')

// ---------------------------------------------------------------- 表单草稿
const EMPTY_DRAFT = () => ({
  preset: 'custom', id: '', name: '', short: '', url: '', method: 'GET',
  headers: '', body: '', path: '', totalPath: '', kind: 'percent',
  currency: '¥', match: '',
})
let draft = EMPTY_DRAFT()
let formMessage = '选预设自动填模板；也可全部自己填。保存后重启引擎生效。'
// 账号浮层状态：点哪家的「账号」芯片就展示哪家，open=false 时收起。

const PRESET_OPTIONS = [
  { label: '自定义（全部手填）', value: 'custom' },
  { label: 'DeepSeek 官方', value: 'deepseek' },
  { label: 'OpenRouter', value: 'openrouter' },
  { label: '硅基流动', value: 'siliconflow' },
  { label: '火山方舟', value: 'volcengine' },
  { label: '月之暗面', value: 'moonshot' },
  { label: '智谱 GLM', value: 'zhipu' },
  { label: '腾讯混元', value: 'hunyuan' },
]

// 预设只是「参考模板」：URL 与 path 各家会变，表单里仍可改。{{NAME}} 从引擎环境变量取。
const PRESET_TEMPLATES = {
  deepseek: { id: 'ds_official', name: 'DeepSeek', short: 'DS2', url: 'https://api.deepseek.com/user/balance', method: 'GET', headers: '{"Authorization":"Bearer {{DEEPSEEK_API_KEY}}"}', body: '', path: 'balance_infos.0.total_balance', totalPath: '', kind: 'balance', currency: 'CNY', match: 'deepseek' },
  openrouter: { id: 'openrouter', name: 'OpenRouter', short: 'OR', url: 'https://openrouter.ai/api/v1/credits', method: 'GET', headers: '{"Authorization":"Bearer {{OPENROUTER_API_KEY}}"}', body: '', path: 'data.total_credits', totalPath: '', kind: 'balance', currency: 'USD', match: 'openrouter' },
  siliconflow: { id: 'siliconflow', name: '硅基流动', short: 'SF', url: 'https://api.siliconflow.cn/v1/user/info', method: 'GET', headers: '{"Authorization":"Bearer {{SILICONFLOW_API_KEY}}"}', body: '', path: 'data.balance', totalPath: '', kind: 'balance', currency: 'CNY', match: 'siliconflow' },
  volcengine: { id: 'volcengine', name: '火山方舟', short: '火山', url: 'https://ark.cn-beijing.volces.com/api/v3/balance', method: 'GET', headers: '{"Authorization":"Bearer {{ARK_API_KEY}}"}', body: '', path: 'data.remain', totalPath: '', kind: 'balance', currency: 'CNY', match: 'volcengine' },
  moonshot: { id: 'moonshot', name: '月之暗面', short: 'Kimi', url: 'https://api.moonshot.cn/v1/users/me/balance', method: 'GET', headers: '{"Authorization":"Bearer {{MOONSHOT_API_KEY}}"}', body: '', path: 'data.available_balance', totalPath: '', kind: 'balance', currency: 'CNY', match: 'moonshot' },
  zhipu: { id: 'zhipu', name: '智谱 GLM', short: 'GLM', url: 'https://open.bigmodel.cn/api/paas/v4/account/balance', method: 'GET', headers: '{"Authorization":"Bearer {{ZHIPU_API_KEY}}"}', body: '', path: 'data.remain', totalPath: '', kind: 'balance', currency: 'CNY', match: 'zhipu' },
  hunyuan: { id: 'hunyuan', name: '腾讯混元', short: '混元', url: 'https://hunyuan.tencentcloudapi.com/', method: 'POST', headers: '{"Content-Type":"application/json"}', body: '{"Action":"DescribeBalance"}', path: 'Response.Balance', totalPath: '', kind: 'balance', currency: 'CNY', match: 'hunyuan' },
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

// ---------------------------------------------------------------- 调试日志
let debugCount = 0
function debugLog(tag, payload) {
  if (debugCount++ > 300) return
  try {
    let text
    try { text = JSON.stringify(payload).slice(0, 1500) } catch { text = String(payload) }
    let size = 0
    try { size = statSync(DEBUG_LOG).size } catch {}
    const line = `${new Date().toISOString()} ${tag} ${text}\n`
    if (size > 65536) writeFileSync(DEBUG_LOG, `[log reset]\n${line}`, { mode: 384 })
    else appendFileSync(DEBUG_LOG, line, { mode: 384 })
  } catch {}
}

// ---------------------------------------------------------------- event.value 取值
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

// ---------------------------------------------------------------- data patch
let providerInfoCache = { at: 0, text: '' }
function invalidateProviderInfo() { providerInfoCache = { at: 0, text: '' } }

/** 每个自定义供应商的完整接口信息，不做任何截断。 */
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
  
  // 分段选择器要回显当前值，否则点开配置栏看不到现在选的是哪个。
  out.segMode = settings.readMode()
  out.segSort = settings.readSort()
  out.segDensity = settings.readShowUnavailable() ? 'all' : 'compact'
  out.segStrip = typeof settings.readStripDetail === 'function' ? settings.readStripDetail() : 'normal'
  return out
}


// ---------------------------------------------------------------- 字段 action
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

// fieldActions 需要读设置回显，用一个小引用避免循环依赖。
let settingsRef = null
// 最近一次从引擎拿到的账号明细（点击列表行时从这里取，不重新联网）。
let latestAccounts = {}
// 当前展开的是哪一家的账号明细（同一时间只展开一家）。
let openAccount = ''
// 图表的范围和锚点：7 天 / 按月，锚点决定看哪一段。
let chartRange = '7d'
let chartAnchor = new Date()
// 热力图里选中的日期（YYYY-MM-DD），空串表示还没选
let heatDay = ''
// 花费页图表类型：默认环状（看各供应商 token 占比）
let chartKind = 'donut'

// ---------------------------------------------------------------- 面板定义
export function createPanel(ctx, legacy, settings) {
  const { readMode, readSort, readShowUnavailable } = settings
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

  const view = () => ({
    v: 2,
    type: 'stack',
    title: '模型用量',
    children: [
      // 刷新：不用按钮（按钮自带圆角边框，怎么调都显得大），改成一行普通列表行。
      // 列表行是无边框的，高度也比按钮小。
      { type: 'list', items: [{ title: '刷新', icon: 'refresh', action: 'refresh' }] },
      {
        type: 'tabs',
        items: [
          {
            label: '用量',
            children: [
              // ── 今日三格（同 Web 端 hero）：金额 / 积分 / token ──
              // 本月 / 累计 用小字（metric.caption）放进**各自主卡内**，
              // 不再单占一行；宿主 metric 组件原生支持 caption（同生态插件均如此用）。
              { type: 'grid', columns: 3, children: [
                { type: 'metric', label: { $: 'data.heroMoneyLabel' }, value: { $: 'data.heroMoneyValue' }, caption: { $: 'data.heroMoneyCaption' } },
                { type: 'metric', label: { $: 'data.heroCreditLabel' }, value: { $: 'data.heroCreditValue' }, caption: { $: 'data.heroCreditCaption' } },
                { type: 'metric', label: { $: 'data.heroTokenLabel' }, value: { $: 'data.heroTokenValue' }, caption: { $: 'data.heroTokenCaption' } },
              ] },
              { type: 'divider', size: 'S' },
              { type: 'text', text: { $: 'data.vendorCount' }, style: { size: 'caption', weight: 'medium' }, tone: 'muted' },
              // 三张主卡：默认收起，展开看单位行、花费行与账号明细（与 Web 端一致）。
              ...[0, 1, 2, 3].map((i) => ({
                type: 'collapsible',
                label: { $: `data.v${i}Label` },
                expanded: false,
                children: [
                  { type: 'text', text: { $: `data.v${i}Unit` }, tone: 'muted', style: { size: 'caption', maxLines: { $: `data.v${i}UnitLines` } } },
                  { type: 'table', columns: { $: `data.v${i}AccCols` }, rows: { $: `data.v${i}AccRows` } },
                ],
              })),
              { type: 'collapsible', label: { $: 'data.vendorsOthersLabel' }, expanded: false, children: [
                { type: 'table', columns: { $: 'data.othersCols' }, rows: { $: 'data.othersRows' } },
                { type: 'emptyState', title: { $: 'data.othersEmpty' }, icon: 'chart' },
              ] },
              { type: 'divider', size: 'S' },
              // 本会话：金额和积分分开写，两个单位不能混在一个数字里。
              { type: 'text', text: '本会话', tone: 'muted', style: { size: 'caption' } },
              { type: 'keyValue', items: { $: 'data.costExtra' } },
              // 优惠时段：进度条 + 说明（对齐 Web：放在本会话之后、页脚之前）
              { type: 'text', text: '优惠时段', tone: 'muted', style: { size: 'caption' } },
              { type: 'progress', label: { $: 'data.peakLabel' }, value: { $: 'data.peakPercent' }, max: 100, tone: { $: 'data.peakTone' }, caption: { $: 'data.peakCaption' } },
              { type: 'text', text: { $: 'data.peakNote' }, tone: 'muted', style: { size: 'caption', maxLines: { $: 'data.peakNoteLines' } } },
              { type: 'text', text: { $: 'data.footer' }, tone: 'muted' },
            ],
          },
          {
            // 花费来自自建账本（collector.js 采集），不依赖 dsh-cost-meter，不联网。
            label: '花费',
            children: [
              // 金额和积分是两套账，分开列；用「供应商·数值」一行一个，
              // 不用三格并排——那会把「今日/本月/累计」撑得太开而换行。
              { type: 'text', text: '金额', tone: 'muted', style: { size: 'caption' } },
              { type: 'keyValue', items: { $: 'data.moneyRows' } },
              { type: 'text', text: '积分', tone: 'muted', style: { size: 'caption' } },
              { type: 'keyValue', items: { $: 'data.creditRows' } },
              { type: 'select', label: '统计范围', bind: 'data.segRange', onChange: 'chartRange',
                options: [{ label: '最近 7 天', value: '7d' }, { label: '最近一个月', value: 'month' }, { label: '全部', value: 'all' }] },
              // 中间是年月（按月）或日期区间（7 天），两边各挪一段。
              // 左右翻：日期在中间，两边是很窄的箭头（列宽 1:4:1 把按钮压小，
              // 不然 actions 默认按钮会撑成一整块，看着像摆设）。
              { type: 'row', style: { align: 'center', columns: [1, 4, 1] }, children: [
                { type: 'actions', items: [{ label: '‹', action: 'chartPrev', style: 'plain' }] },
                { type: 'text', text: { $: 'data.chartTitle' }, style: { size: 'body', weight: 'semibold', align: 'center' } },
                { type: 'actions', items: [{ label: '›', action: 'chartNext', style: 'plain' }] },
              ] },
              // 图形切换：默认环状（看各供应商 token 占比），可切柱状（看每日花费）。
              { type: 'segmented', label: '图表', bind: 'data.segChart', onChange: 'chartKind',
                options: [{ label: '环状', value: 'donut' }, { label: '柱状', value: 'bar' }] },
              // 只放一个 chart：kind / categories / series / caption 全走绑定，
              // 切换时只改数据。这样环状和柱状天然互斥，不会两个一起画。
              { type: 'chart', kind: { $: 'data.chartKind' }, categories: { $: 'data.chartCats' }, series: { $: 'data.chartSeries' }, unit: { $: 'data.chartUnit' }, caption: { $: 'data.chartCap' } },
              // 各供应商 token 总量（本月 / 累计）
              { type: 'text', text: '各供应商 token（本月 / 累计）', tone: 'muted', style: { size: 'caption' } },
              { type: 'keyValue', items: { $: 'data.tokenRows' } },
              { type: 'divider', size: 'S' },
              // 看某一天：拆成两个下拉（1–15 / 16–31），各 15/16 项，
              // 规避协议 24 项上限——31 项会被静默截断，25–31 号点不到。
              { type: 'select', label: '明细日期', bind: 'data.heatPick', onChange: 'heatPick',
                options: [{ label: '01', value: '1' }, { label: '02', value: '2' }, { label: '03', value: '3' }, { label: '04', value: '4' }, { label: '05', value: '5' }, { label: '06', value: '6' }, { label: '07', value: '7' }, { label: '08', value: '8' }, { label: '09', value: '9' }, { label: '10', value: '10' }, { label: '11', value: '11' }, { label: '12', value: '12' }, { label: '13', value: '13' }, { label: '14', value: '14' }, { label: '15', value: '15' }] },
              { type: 'select', label: '明细日期（16 号起）', bind: 'data.heatPick2', onChange: 'heatPick2',
                options: [{ label: '16', value: '16' }, { label: '17', value: '17' }, { label: '18', value: '18' }, { label: '19', value: '19' }, { label: '20', value: '20' }, { label: '21', value: '21' }, { label: '22', value: '22' }, { label: '23', value: '23' }, { label: '24', value: '24' }, { label: '25', value: '25' }, { label: '26', value: '26' }, { label: '27', value: '27' }, { label: '28', value: '28' }, { label: '29', value: '29' }, { label: '30', value: '30' }, { label: '31', value: '31' }] },
              { type: 'keyValue', items: { $: 'data.heatDetail' } },

              { type: 'text', text: '本月按模型', tone: 'muted', style: { size: 'caption' } },
              // compare 组件：title 即模型名，App 会加粗；rows 是各供应商明细。
              { type: 'compare', items: { $: 'data.modelCards' } },
            ],
          },
          {
            label: '配置',
            children: [
              // 显示设置：一层 segmented 平铺，点一下就切，不再有折叠行。
              { type: 'text', text: '显示设置', tone: 'muted', style: { size: 'caption' } },
              { type: 'segmented', label: '显示范围', bind: 'data.segMode', onChange: 'mode',
                options: [{ label: '全部', value: 'all' }, { label: '仅当前', value: 'current' }] },
              { type: 'segmented', label: '排序', bind: 'data.segSort', onChange: 'sort',
                options: [{ label: '多→少', value: 'desc' }, { label: '少→多', value: 'asc' }] },
              { type: 'segmented', label: '不可用项', bind: 'data.segDensity', onChange: 'density',
                options: [{ label: '隐藏', value: 'compact' }, { label: '显示', value: 'all' }] },
              // 胶囊宽度跟着文字走：想让上面那条短一点就选「精简」。
              { type: 'segmented', label: '胶囊', bind: 'data.segStrip', onChange: 'stripDetail',
                options: [{ label: '精简', value: 'compact' }, { label: '适中', value: 'normal' }, { label: '全部', value: 'full' }] },
              { type: 'divider', size: 'S' },
              { type: 'text', text: '自定义供应商的接口', tone: 'muted', style: { size: 'caption' } },
              // codeBlock 不接受绑定（检查器报「应该是字符串」），这里用多行文字：
              // 放开 maxLines 让它换行显示全文，不截断。
              { type: 'text', text: { $: 'data.providerInfo' }, tone: 'muted', style: { size: 'caption', maxLines: { $: 'data.providerInfoLines' } } },
            ],
          },
          {
            label: '添加供应商',
            children: [
              { type: 'text', text: { $: 'data.formHint' }, tone: 'muted' },
              {
                type: 'form', label: '供应商信息', submitLabel: '保存', submit: 'saveCustom',
                children: [
                  ...inputNodes,
                  { type: 'collapsible', label: '其他操作', expanded: false, children: [
                    { type: 'actions', items: [
                      { label: '清空表单', action: 'clearDraft', style: 'plain' },
                      { label: '按 id 删除', action: 'deleteCustom', style: 'plain' },
                    ] },
                  ] },
                ],
              },
            ],
          },
        ],
      },
    ],
  })

  // ---- 账号明细展开：点卡片行 => 在卡片下方显示该家的账号列表。
  // 视图是静态树，明细文本绑定在 data.v{i}Acc（槽位由 index.js 的 paint 发 v{i}Name 决定），
  // 所以这里要按「当前槽位顺序」把展开的那家写到对应的 v{i}Acc，其余槽位保持原值。
  const accTextOf = (id) => {
    if (!id || openAccount !== id) return ''
    const entry = latestAccounts[id]
    // 没数据就什么都不画：不留「暂无数据」占位行，展开后是空的就说明还没查到。
    const rows = (Array.isArray(entry?.items) ? entry.items : [])
      .map(([name, value]) => `${name}  ${String(value ?? '')}`)
    return rows.join('\n')
  }
  // 槽位顺序由最近一次 paint 发下来的 v{i}Action（形如 dyn:<id>）决定。
  let slotIds = ['', '', '', '']
  const noteSlotIds = (patch) => {
    if (!patch || typeof patch !== 'object') return
    for (let i = 0; i < 4; i++) {
      const a = patch[`v${i}Action`]
      if (typeof a === 'string') {
        slotIds[i] = a.startsWith('dyn:') ? a.slice('dyn:'.length) : ''
      }
    }
  }
  // 把展开状态落到所有槽位的 v{i}Acc 上：命中 openAccount 的那一槽给文本，其余给空。
  const accPatch = () => {
    const out = {}
    for (let i = 0; i < 4; i++) out[`v${i}Acc`] = accTextOf(slotIds[i])
    return out
  }
  const toggle = (id) => {
    if (!id) return { toast: '这一格没有供应商' }
    openAccount = openAccount === id ? '' : id
    return { patch: accPatch(), toast: openAccount === id ? '已展开账号明细' : '已收起' }
  }
  // 视图里的卡片行动作是 { id: 'toggleSlot', args: { i } }：按槽位号换成供应商 id 再切换。
  const toggleSlot = (slot) => {
    const i = Number(slot)
    if (!Number.isInteger(i) || i < 0 || i > 2) return { toast: '未知的位置' }
    return toggle(slotIds[i])
  }
  // 豆包那一行：右边的百分比和进度条下方的五小时/本周说明都从余额数据里推出来。
  const derived = (patch) => {
    const out = { ...patch }
    const pct = typeof out.doubaoValue === 'number' ? Math.round(out.doubaoValue) : undefined
    // 豆包是额度制：优先显示「剩 / 总」，没有额度数据才退回百分比。
    const amount = typeof out.doubaoAmount === 'string' && out.doubaoAmount !== '' ? out.doubaoAmount : undefined
    out.doubaoTrailing = out.doubaoTone === 'muted'
      ? '—'
      : (amount ?? (pct === undefined ? '—' : `${pct}%`))
    const bean = out.accounts?.['doubao']
    const rows = Array.isArray(bean?.items) ? bean.items : []
    // 进度条下面那行小字：除主窗口外，把其余窗口的额度也列出来（本周、活动赠送）。
    const rest = rows.slice(1).map(([name, value]) => `${name} ${value}`)
    out.doubaoDetail = rest.length > 0 ? rest.join('\n') : (bean?.note ?? '')
    return out
  }

  /**
   * 一家卡片里的「上轮 / 今日 / 总」那行小字：一行三个数字，不带单位、不带多余文字。
   *
   * 「总」是这家供应商的累计花费，不是本月。
   */
  const spendInfoOf = (id, symbol, sessionId) => {
    const isCredit = CREDIT_UNIT_PROVIDERS.has(id)
    const num = (n, digits) => {
      const v = typeof n === 'number' && Number.isFinite(n) ? n : 0
      return digits === void 0 ? String(Math.round(v)) : v.toFixed(digits)
    }
    // 上轮：金额制的由插件结算写入（真钱，三位小数）；积分制的用余额差（整数）。
    const lastTurn = lastTurnSpendOf(sessionId, id)
    const lastText = lastTurn === void 0 ? '—' : num(lastTurn, isCredit ? void 0 : 3)
    if (isCredit) {
      const credits = creditSpentToday(id)
      // 用户要的是三个数：余额 / 今日花了多少 / 总共花了多少。
      //  余额 = 最近一次查到的剩余积分（lastRemainOf）
      //  今日 = 余额快照相减得到的今日增量
      //  总   = 一次性基数（修复时刻的真实用量）+ 修复后的准确累计
      const remain = lastRemainOf(id)
      const remainText = typeof remain === 'number' ? num(remain) : '—'
      // 今日/总 靠余额快照差值算，首次接入的供应商（minimax）没有历史快照，
      // 两个都是 0 —— 这时补「本轮」（Σ总额-剩余，精确值），否则整行看着没消耗。
      const todayN = credits !== void 0 && credits > 0 ? credits : 0
      // 总：优先用快照差值累计；没有历史快照时退回 cycle（Σ总额-剩余）。
      let totalN = creditSpentTotal(id)
      if (totalN === 0) {
        const cycle = creditCycleUsed(id)
        if (typeof cycle === 'number' && cycle > 0) totalN = cycle
      }
      return `余额 ${remainText}   今日 ${num(todayN)}   总 ${num(totalN)}`
    }
    const today = providerCostToday(id)
    const remain = lastRemainOf(id)
    const remainText = typeof remain === 'number' ? remain.toFixed(2) : '—'
    return `余额 ${remainText}   今日 ${num(today.calls > 0 ? today.cost : 0, 2)}   总 ${num(providerCostTotal(id), 2)}`
  }

  /**
   * 模型统计的多行文本：
   *
   *   模型名（调用次数）
   *     供应商 · 今日钱   总钱
   *
   * 每个供应商用**它自己的单位**：金额制写 ¥，积分制写「积分」。
   */
  const modelTextOf = (stats) => {
    const groups = Array.isArray(stats?.models) ? stats.models : []
    if (groups.length === 0) return '还没有调用记录'
    const out = []
    for (const g of groups) {
      out.push(`${g.name}（${g.calls} 次）`)
      for (const line of g.lines ?? []) out.push(`　${line}`)
    }
    return out.join('\n')
  }

  const costPatchOf = (scope) => {
    const stats = costStats()
    const tk = tokenStats()
    if (stats === void 0) {
      return {
        spendInfoDeepseek: '', spendInfoDoubao: '', spendInfoWorkbuddy: '', spendInfoTrae: '',
        peakLabel: '峰谷', peakPercent: 0, peakCaption: '', peakTone: 'info',
        segRange: chartRange, chartTitle: '', chartCaption: '',
        costToday: '—', costTodayCalls: '', costMonth: '—', costTotal: '—',
        dayLabels: [], daySeries: [{ name: '花费', values: [] }],
        tokenMonth: '0', tokenTotal: '0',
        segChart: chartKind, chartKind: chartKind, chartCats: [], chartSeries: [{ values: [] }], chartUnit: '', chartCap: '',
        tokenSummary: [['本月', '0 tk'], ['累计', '0 tk']],
        tokenMonthLabel: '本月 tokens', tokenMonthValue: '0',
        tokenTotalLabel: '累计 tokens', tokenTotalValue: '0',
        othersEmpty: '没有其他供应商',
        donutCategories: [], donutSeries: [{ values: [] }], donutCaption: '',
        modelCards: [],
        tokenRows: [],
        modelRows: [{ title: '读不到本机账本', subtitle: '自建账本尚未写入', tone: 'muted' }],
        heatDetail: [['提示', '选一个日期看明细']], heatPick: '', heatPick2: '',
        costExtra: [['本会话花费', '—']], creditRows: [], moneyRows: [],
        peakNote: '',
      }
    }
    const chart = chartData(chartRange, chartAnchor)
    const peak = peakStatus()
    return {
      spendInfoDeepseek: spendInfoOf('deepseek', stats.symbol, scope?.sessionId),
      spendInfoDoubao: spendInfoOf('doubao', stats.symbol, scope?.sessionId),
      spendInfoWorkbuddy: spendInfoOf('workbuddy', stats.symbol, scope?.sessionId),
      spendInfoTrae: spendInfoOf('trae', stats.symbol, scope?.sessionId),
      peakLabel: peak.label,
      peakPercent: peak.percent,
      peakCaption: peak.caption,
      peakTone: peak.tone,
      heatDetail: heatDay === '' ? [['提示', '选一个日期看明细']] : dayDetail(heatDay),
      segRange: chartRange,
      chartTitle: chart.title,
      chartCaption: `${chartRange === 'month' ? '本月' : '最近 7 天'}合计 ${money(chart.total, stats.symbol)}`,
      costToday: stats.todayCost,
      costTodayCalls: `${stats.todayCalls} 次调用`,
      costMonth: stats.monthCost,
      costTotal: stats.totalCost,
      dayLabels: chart.labels,
      daySeries: [{ name: '花费', values: chart.values }],
      // ── token 总量（本月 / 累计）+ 环形图（各供应商占比）──
      tokenMonth: fmtTokens(tk.month),
      tokenTotal: fmtTokens(tk.total),
      segChart: chartKind,
      // 统一图表数据：环状看各供应商 token 占比，柱状看每日花费。
      ...(chartKind === 'donut' ? {
        chartKind: 'donut',
        chartCats: (chartRange === 'all' ? tk.byProvider.filter((p) => p.total > 0) : tk.byProvider.filter((p) => p.month > 0)).map((p) => p.label),
        chartSeries: [{ name: 'Tokens', values: (chartRange === 'all' ? tk.byProvider.filter((p) => p.total > 0) : tk.byProvider.filter((p) => p.month > 0)).map((p) => Number(((chartRange === 'all' ? p.total : p.month) / 1_000_000).toFixed(1))) }],
        chartUnit: 'M tokens',
        chartCap: `${chartRange === 'all' ? '累计' : '本月'}合计 ${fmtTokens(chartRange === 'all' ? tk.total : tk.month)} tokens`,
      } : {
        chartKind: 'bar',
        chartCats: chart.labels,
        // 三组 series：点柱子时 App 的小面板会同时列出金额 / 积分 / token。
        // token 转 M 量级，避免数值过大把另外两组压成一条线。
        chartSeries: [
          { name: `金额 ${stats.symbol}`, values: chart.values },
          { name: '积分', values: chart.credits },
          { name: 'token(M)', values: chart.tokens.map((n) => Number((n / 1_000_000).toFixed(1))) },
        ],
        chartUnit: '',
        chartCap: `${chartRange === 'all' ? '全部' : chartRange === 'month' ? '本月' : '最近 7 天'}合计 ${money(chart.total, stats.symbol)} · 点柱子看明细`,
      }),
      tokenSummary: [['本月', fmtTokens(tk.month) + ' tk'], ['累计', fmtTokens(tk.total) + ' tk']],
      tokenMonthLabel: '本月 tokens', tokenMonthValue: fmtTokens(tk.month),
      tokenTotalLabel: '累计 tokens', tokenTotalValue: fmtTokens(tk.total),

      othersEmpty: '',
      donutCategories: (chartRange === 'all' ? tk.byProvider.filter((p) => p.total > 0) : tk.byProvider.filter((p) => p.month > 0)).map((p) => p.label),
      donutSeries: [{ name: 'Tokens', values: (chartRange === 'all' ? tk.byProvider.filter((p) => p.total > 0) : tk.byProvider.filter((p) => p.month > 0)).map((p) => (chartRange === 'all' ? p.total : p.month)) }],
      donutCaption: `${chartRange === 'all' ? '累计' : '本月'}合计 ${fmtTokens(chartRange === 'all' ? tk.total : tk.month)} tokens`,
      tokenRows: tk.byProvider.filter((p) => p.total > 0).map((p) => [p.label, `${fmtTokens(p.month)} / ${fmtTokens(p.total)}`]),
      modelText: modelTextOf(stats),
      // compare 用：每组 = 一个模型（title 加粗），rows = 供应商明细
      modelCards: (Array.isArray(stats?.models) ? stats.models : []).slice(0, 4).map((g, i) => ({
        title: `${g.name}  ${g.calls} 次`,
        badge: i === 0 ? '最多' : undefined,
        rows: (g.lines ?? []).map((line) => {
          // 按**最后一个** · 切：供应商名里本身可能带空格（Token hub one）
          // 甚至是带 · 的中文名（DeepSeek 账号），从左切会把名字切碎，
          // 变成「[DeepSeek] → [账号·165.1M tokens]」。
          const text = String(line).trim()
          const cut = text.lastIndexOf('·')
          if (cut <= 0) return [text, '']
          return [text.slice(0, cut).trim(), text.slice(cut + 1).trim()]
        }),
      })),
      modelRows: stats.models.length > 0
        ? stats.models
        : [{ title: '本月还没有调用记录', tone: 'muted' }],
      // 本会话：金额和积分分开写，两个单位不能混在一个数字里。
      costExtra: [
        ['本会话·金额', money(sessionCostOf(scope?.sessionId), stats.symbol)],
        ['本会话·积分', (() => {
          // 以前这里读的是 stats.creditBreakdown[].today —— 那是**今日全站**积分，
          // 切换会话永远同一个数（用户报的「本会话积分不对」就是这个）。
          // 现在读会话账：settle 时按 (session, provider) 累加，落盘 state.sessionCredit。
          const rows = sessionCreditsOf(scope?.sessionId)
          if (rows.length === 0) return '0'
          const short = { workbuddy: 'WB', trae: 'Trae', doubao: '豆包', qoder: 'Qd', minimax: 'MM', zcode: 'ZCode', codearts: 'CA' }
          return rows.map((r) => `${short[r.id] ?? r.id} ${Math.round(r.credits)}`).join('　')
        })()],
      ],
      moneyRows: [
        ['今日', stats.todayCost],
        ['本月', stats.monthCost],
        ['累计', stats.totalCost],
      ],
      creditRows: (stats.creditBreakdown ?? []).map((row) => {
        // 名字表只决定「谁有更好看的名字」，没登记的 id 直接用它自己，
        // 保证新接入的积分制供应商（minimax / zcode / 频道账号）不会显示成内部 id。
        const label = {
          workbuddy: 'WorkBuddy', trae: 'Trae', doubao: '豆包',
          qoder: 'Qoder', minimax: 'MiniMax', zcode: 'ZCode',
          codearts: 'CodeArts',
        }[row.id] ?? row.id
        // 花费页只报两个口径：今日花了多少、累计花了多少。
        // 余额属于「还能用多少」，是用量页的事，不在这里重复。
        //
        // 「总」的兜底：今日/总 靠余额快照相减得到，新接入的供应商（minimax）
        // 第一次查询时没有历史快照，两个都是 0。这时用 cycle
        // （= Σ总额-剩余，精确的累计已用量）当「总」，否则整行看着没消耗过。
        const todayN = Math.round(row.today)
        const totalN = Math.round(row.total) > 0
          ? Math.round(row.total)
          : Math.round(row.cycle ?? 0)
        return [`${label}·积分`, `今日 ${todayN}　总 ${totalN}`]
      }),
      peakNote: stats.peakNote,
    }
  }

  const data = (scope, emit) => {
    // 初值单独抽出来：第二次 emit（余额查回来后）必须也带上它，
    // 否则「查询中」那几个 '…' 会被空 patch 覆盖成 undefined，面板显示「—」。
    const defaults = () => ({
      // 动态供应商槽位：初值给空串 / muted，避免「—」；查询回来由 index.js 的 paint 覆盖。
      v0Name: '', v0Value: '', v0Unit: '', v0Tone: 'muted',
      v1Name: '', v1Value: '', v1Unit: '', v1Tone: 'muted',
      v2Name: '', v2Value: '', v2Unit: '', v2Tone: 'muted',
      v3Name: '', v3Value: '', v3Unit: '', v3Tone: 'muted',
      // 今日三格初值（首帧不空白）
      heroMoneyLabel: '今日金额', heroMoneyValue: '—',
      heroCreditLabel: '今日积分', heroCreditValue: '—',
      heroTokenLabel: '今日 token', heroTokenValue: '—',
      heroMoneyCaption: '', heroCreditCaption: '', heroTokenCaption: '',
      heroSub: '',
      vendorsOthers: [], vendorsOthersLabel: '', vendorsAll: [], vendorCount: '0',
      v0Action: '', v0Spend: '', v0Acc: '', v0Sub: '', v0Label: '', v0UnitLines: 4, v0AccLines: 20,
      v1UnitLines: 4, v1AccLines: 20, v2UnitLines: 4, v2AccLines: 20,
      v3UnitLines: 4, v3AccLines: 20,
      peakNoteLines: 8, providerInfoLines: 20,
      v1Action: '', v1Spend: '', v1Acc: '', v1Sub: '', v1Label: '',
      v2Action: '', v2Spend: '', v2Acc: '', v2Sub: '', v2Label: '',
      v3Action: '', v3Spend: '', v3Acc: '', v3Sub: '', v3Label: '',
      doubaoLabel: '豆包', doubaoValue: 0, doubaoTone: 'muted', doubaoTrailing: '0%', doubaoDetail: '',
      workbuddyLabel: 'WorkBuddy', workbuddyValue: '…', workbuddyMax: 1, workbuddyTone: 'muted',
      traeLabel: 'Trae', traeValue: '…', traeMax: 1, traeTone: 'muted',
      deepseekValue: '…', deepseekCaption: '正在查询', deepseekTone: 'muted',
      customText: '', footer: '正在查询余额…',
      spendInfoDeepseek: '', spendInfoDoubao: '', spendInfoWorkbuddy: '', spendInfoTrae: '',
      peakLabel: '峰谷', peakPercent: 0, peakCaption: '', peakTone: 'info',
      segRange: chartRange, chartTitle: '', chartCaption: '',
      heatDetail: [['提示', '选一个日期看明细']], heatPick: '', heatPick2: '',
      costToday: '…', costTodayCalls: '', costMonth: '…', costTotal: '…',
      dayLabels: [], daySeries: [{ name: '花费', values: [] }],
      modelText: '还没有调用记录', modelRows: [], costExtra: [['本会话花费', '…']], creditRows: [], moneyRows: [], peakNote: '',
    })
    emit(derived({ ...draftPatch(settings), ...defaults() }))
    return legacy.data(scope, (patch) => {
      const costPatch = costPatchOf(scope)
      if (patch && typeof patch.accounts === 'object' && patch.accounts !== null) {
        latestAccounts = patch.accounts
      }
      // 记下这次 paint 的槽位顺序，供点卡片行时把明细写到正确的 v{i}Acc。
      noteSlotIds(patch)
      emit(derived({
        ...draftPatch(settings),
        ...defaults(),
        ...patch,
        ...costPatch,
        // 自定义供应商一家的标题里已经带了数值，一行一个即可；没有就空着不占位。
        customText: Array.isArray(patch?.rows) ? patch.rows.map((r) => r.title).join('\n') : '',
        ...accPatch(),
      }))
    })
  }

  /** 两个日期下拉共用的选日期逻辑（1–15 / 16–31 只是入口不同）。 */
  const pickDay = (event) => {
    const raw = String(event?.value?.value ?? event?.value ?? '').trim()
    const day = Number(raw.replace(/[^0-9]/g, ''))
    if (!Number.isInteger(day) || day < 1 || day > 31) {
      heatDay = ''
      return { toast: '选一个日期' }
    }
    const month = `${chartAnchor.getFullYear()}-${String(chartAnchor.getMonth() + 1).padStart(2, '0')}`
    heatDay = `${month}-${String(day).padStart(2, '0')}`
    // 两个下拉都要回显到各自的绑定键，明细同一份。
    return { patch: {
      heatDetail: dayDetail(heatDay),
      heatPick: day <= 15 ? String(day) : '',
      heatPick2: day > 15 ? String(day) : '',
    } }
  }

  const actions = {
    ...legacy.actions,
    ...fieldActions(),

    // 点供应商那一行：展开 / 收起它下面的账号列表。
    // 花费页图表切换：环状 / 柱状。
    chartKind: (scope, event) => {
      const raw = String(event?.value?.value ?? event?.value ?? '').trim()
      const next = raw === 'bar' ? 'bar' : raw === 'donut' ? 'donut' : ''
      if (next === '') return { toast: '未知的图表类型' }
      chartKind = next
      return { toast: next === 'donut' ? '环状图' : '柱状图', patch: costPatchOf(scope) }
    },
    // 点卡片行：展开 / 收起该槽位那家的账号明细。
    // 视图里写的是 { id: 'toggleSlot', args: { i } }，App 把 args 原样放进 event.value，
    // 所以优先读 value.i；另外两种是不同版本 App 的可能包装，留作兜底。
    toggleSlot: (scope, event) => {
      const v = event?.value
      const raw = (v && typeof v === 'object' ? v.i : v) ?? event?.args?.i ?? event?.value?.args?.i
      return toggleSlot(raw)
    },
    toggleDeepseek: () => toggle('deepseek'),
    toggleDoubao: () => toggle('doubao'),
    toggleWorkbuddy: () => toggle('workbuddy'),
    toggleTrae: () => toggle('trae'),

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

    // 往前挪一段：7 天模式挪一周，按月模式挪一个月。
    // 注意必须回 patch：refresh 只重取视图（静态树），数据不重新 emit，
    // 而标题和柱子都是绑定值，只给 refresh 的话点了看不出变化。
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

    // 显示设置：切统计范围
    chartRange: (scope, event) => {
      debugLog('chartRange', event)
      const next = pickOption(event, { '7d': ['最近 7 天', '近7天', '7天'], month: ['最近一个月', '本月', '按月'], all: ['全部', 'all'] })
      if (next === void 0) return { toast: '未知的统计范围' }
      chartRange = next
      chartAnchor = new Date()
      heatDay = ''
      return { patch: costPatchOf(scope) }
    },

    // 看某天：两个下拉（1–15 / 16–31）都走同一套逻辑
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
