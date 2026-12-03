/**
 * 自定义 Provider 余额查询。
 *
 * 为什么需要：模型接入只提供 chat/completions 端点，余额是各家私有的另一个接口，
 * 没有统一协议。所以用户按「URL + 请求头 + 从响应里取哪个字段」配一条，插件就
 * 能把它当成第 N 个 provider 一起显示。思路参考 dsh-cost-meter 的 customBalance。
 *
 * 配置文件：$DSH_HOME/dsh-go/dsh-go-usage-meter.custom.json，数组，每项：
 * {
 *   "id": "mimo",                       // 唯一 id（字母数字，用于 key）
 *   "name": "小米 MiMo",                // 面板显示名
 *   "short": "MM",                      // 徽标短名（建议 2~4 字）
 *   "url": "https://host/api/balance", // 余额接口（loopback 可 http，其余必须 https）
 *   "method": "GET",                    // 可选，默认 GET，支持 GET/POST
 *   "headers": { "Authorization": "Bearer {{MIMO_TOKEN}}" },
 *   "body": null,                       // 可选，POST 时发送（对象或字符串）
 *   "path": "data.remaining",          // 从 JSON 响应里取「剩余量」的点路径
 *   "totalPath": "data.total",         // 可选，给了就按 path/total 算百分比
 *   "kind": "percent",                 // percent（百分比）或 balance（金额），默认 percent
 *   "currency": "¥",                   // kind=balance 时的币种符号，默认 ¥
 *   "scale": 1,                       // 可选，金额换算系数（New-API 的 quota → USD 用 0.000002）
 *   "match": "mimo"                    // 可选，当前模型 provider id 含它就算「当前」
 * }
 *
 * {{NAME}} 占位符从 process.env 取；取不到留空（查询会失败，但不会崩）。
 *
 * 安全：拒绝重定向（避免把凭据转给别的 host）、超时 15 秒、响应体限 64KB、
 * URL 不含用户名/密码/fragment、错误一律降级成 {ok:false,reason} 不 throw。
 */
import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

const CONFIG_FILE = 'dsh-go-usage-meter.custom.json'
const MAX_BYTES = 65536
const TIMEOUT_MS = 15000

function configPath() {
  return join(homedir(), '.dsh', 'dsh-go', CONFIG_FILE)
}

/** 读并校验配置；文件缺失/损坏/不是数组时返回空数组（等于没启用自定义 provider）。 */
function readConfig() {
  try {
    const parsed = JSON.parse(readFileSync(configPath(), 'utf8'))
    if (!Array.isArray(parsed)) return []
    return parsed.filter((e) => e !== null && typeof e === 'object' &&
      typeof e.id === 'string' && /^[A-Za-z0-9_-]{1,20}$/.test(e.id) &&
      typeof e.url === 'string' && e.url !== '' &&
      typeof e.path === 'string' && e.path !== '')
  } catch {
    return []
  }
}

/** 校验 URL：必须 http(s)，loopback 可 http，其余必须 https，且不带凭据/fragment。 */
function safeUrl(raw) {
  let u
  try { u = new URL(raw) } catch { return void 0 }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return void 0
  if (u.username !== '' || u.password !== '' || u.hash !== '') return void 0
  const loopback = u.hostname === '127.0.0.1' || u.hostname === 'localhost' || u.hostname === '::1'
  if (!loopback && u.protocol !== 'https:') return void 0
  return u
}

/** 展开 {{NAME}}：优先 process.env，取不到回落到凭据文件。 */
/**
 * 凭据缓存。
 *
 * 必须带失效条件：用户改 key 走的是「设置 → 模型配置」，
 * 只改 ~/.dsh/.credentials.yaml，不重启引擎。缓存如果永不过期，
 * 改了 key 之后插件还在用旧值查余额，表现为「余额一直不更新 / 一直 401」。
 * 这里跟 picker.mjs 用同一套判据：文件 mtime 变了、或超过 30 秒就重读。
 */
let credsCache = { at: 0, mtimeMs: -1, map: {} }
function credentialPath() {
  return join(homedir(), '.dsh', '.credentials.yaml')
}
/** 读 ~/.dsh/.credentials.yaml 的 refs 段（同 dsh-go 其它插件一致），失败返回 {}。 */
function credsRefs() {
  const file = credentialPath()
  let stamp = -1
  try { stamp = statSync(file).mtimeMs } catch { /* 文件不存在 */ }
  if (stamp === credsCache.mtimeMs && Date.now() - credsCache.at < 30_000) return credsCache.map
  const map = {}
  try {
    const text = readFileSync(file, 'utf8')
    let inRefs = false
    for (const line of text.split(/\r?\n/)) {
      if (/^refs:\s*$/.test(line)) { inRefs = true; continue }
      if (!inRefs) continue
      if (/^\S/.test(line)) break
      const m = line.match(/^\s+([A-Za-z0-9_]+):\s*(.+?)\s*$/)
      if (m) map[m[1]] = m[2].replace(/^['"]|['"]$/g, '')
    }
  } catch { /* 没有凭据文件就只认环境变量 */ }
  credsCache = { at: Date.now(), mtimeMs: stamp, map }
  return map
}

function expand(value) {
  return String(value).replace(/\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g, (_m, name) => {
    const v = process.env[name]
    if (typeof v === 'string' && v !== '') return v
    const c = credsRefs()[name]
    return typeof c === 'string' ? c : ''
  })
}

/** 按点路径取值，支持数组下标，如 data.Response.Data.TotalDosage。 */
function getPath(root, path) {
  let cur = root
  for (const part of String(path).split('.')) {
    if (cur === null || cur === void 0) return void 0
    cur = cur[part]
  }
  return cur
}

/** 只接受有限数字（含数字字符串），NaN/Infinity/布尔都拒绝。 */
function toNumber(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : void 0
  if (typeof value === 'string' && value.trim() !== '') {
    const n = Number(value)
    return Number.isFinite(n) ? n : void 0
  }
  return void 0
}

/** 读响应体，超过 64KB 直接放弃。 */
async function readJson(response) {
  const reader = response.body?.getReader?.()
  if (reader === void 0) return await response.json()
  const chunks = []
  let size = 0
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    size += value?.byteLength ?? 0
    if (size > MAX_BYTES) {
      try { await reader.cancel() } catch {}
      throw new Error('响应体过大')
    }
    chunks.push(value)
  }
  const buf = new Uint8Array(size)
  let off = 0
  for (const c of chunks) { buf.set(c, off); off += c.byteLength }
  return JSON.parse(new TextDecoder().decode(buf))
}

/** 查一条配置。 */
async function queryOne(cfg) {
  const label = typeof cfg.name === 'string' && cfg.name !== '' ? cfg.name : cfg.id
  const short = typeof cfg.short === 'string' && cfg.short !== '' ? cfg.short : label.slice(0, 2)
  const base = {
    id: `custom:${cfg.id}`,
    label,
    short,
    match: typeof cfg.match === 'string' ? cfg.match.toLowerCase() : cfg.id.toLowerCase(),
  }
  const url = safeUrl(cfg.url)
  if (url === void 0) return { ...base, ok: false, reason: `${label}：URL 不合法（须 https，或 loopback http）` }
  const method = String(cfg.method ?? 'GET').toUpperCase() === 'POST' ? 'POST' : 'GET'
  const headers = {}
  for (const [k, v] of Object.entries(cfg.headers ?? {})) {
    if (typeof v === 'string' || typeof v === 'number') headers[k] = expand(v)
  }
  const init = { method, headers, redirect: 'manual', signal: AbortSignal.timeout(TIMEOUT_MS) }
  if (method === 'POST' && cfg.body !== void 0 && cfg.body !== null) {
    init.body = typeof cfg.body === 'string' ? expand(cfg.body) : JSON.stringify(cfg.body)
    if (!Object.keys(headers).some((k) => k.toLowerCase() === 'content-type')) {
      headers['content-type'] = 'application/json'
    }
  }
  let payload
  try {
    const response = await fetch(url.href, init)
    if (response.status >= 300 && response.status < 400) {
      return { ...base, ok: false, reason: `${label}：请求被重定向（已拒绝）` }
    }
    if (!response.ok) return { ...base, ok: false, reason: `${label}：HTTP ${response.status}` }
    payload = await readJson(response)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return { ...base, ok: false, reason: `${label}：${message.slice(0, 40)}` }
  }
  const raw = getPath(payload, cfg.path)
  const remain = toNumber(raw)
  if (remain === void 0) return { ...base, ok: false, reason: `${label}：path ${cfg.path} 取不到数字` }
  const kind = cfg.kind === 'balance' ? 'balance' : 'percent'
  // scale：把站点给的原始额度换算成金额（New-API 系 quota / 500000 = USD，故 scale=0.000002）
  const scale = Number.isFinite(Number(cfg.scale)) && Number(cfg.scale) !== 0 ? Number(cfg.scale) : 1
  if (kind === 'balance') {
    return {
      ...base, ok: true, kind: 'balance',
      accounts: [{
        name: label,
        remain: remain * scale,
        total: 0, percent: 0,
        currency: typeof cfg.currency === 'string' ? cfg.currency : '¥',
      }],
    }
  }
  // percent：有 totalPath 就按 remain/total 算，否则把 remain 直接当百分比。
  let percent = remain
  let total = 0
  if (typeof cfg.totalPath === 'string' && cfg.totalPath !== '') {
    const t = toNumber(getPath(payload, cfg.totalPath))
    if (t !== void 0 && t > 0) { total = t; percent = remain / t * 100 }
  }
  percent = Math.max(0, Math.min(100, percent))
  return {
    ...base, ok: true, kind: 'percent',
    accounts: [{ name: label, remain, total, percent }],
  }
}

/**
 * 查询所有自定义 provider，并发、互不影响。
 * @returns {Promise<Array>} 每项形状与内置 provider 结果一致（多了 short / match）
 */
export async function fetchCustomUsage() {
  const configs = readConfig()
  if (configs.length === 0) return []
  const settled = await Promise.allSettled(configs.map(queryOne))
  return settled.map((s, i) => {
    if (s.status === 'fulfilled') return s.value
    const cfg = configs[i]
    const label = typeof cfg?.name === 'string' ? cfg.name : cfg?.id ?? '自定义'
    return { id: `custom:${cfg?.id ?? i}`, label, short: label.slice(0, 2), ok: false,
      reason: `${label}：查询异常` }
  })
}

/**
 * 读取原始自定义配置（不做校验），供面板全文展示用。
 * 文件缺失/损坏时返回空数组，绝不抛错。
 */
export function readCustomConfigRaw() {
  try {
    const parsed = JSON.parse(readFileSync(configPath(), 'utf8'))
    return Array.isArray(parsed) ? parsed.filter((e) => e && typeof e === 'object') : []
  } catch {
    return []
  }
}

/**
 * 校验并归一化一条「表单草稿」为可落盘的配置项。
 * 返回 { ok:true, entry } 或 { ok:false, reason }（reason 直接给用户看）。
 */
export function normalizeCustomEntry(input) {
  const get = (k) => typeof input?.[k] === 'string' ? input[k].trim() : ''
  const id = get('id')
  if (!/^[A-Za-z0-9_-]{1,20}$/.test(id)) return { ok: false, reason: 'id 只能是 1-20 位字母数字 _ -' }
  const url = get('url')
  if (!url) return { ok: false, reason: '余额接口 URL 不能为空' }
  let parsedUrl
  try { parsedUrl = new URL(url) } catch { return { ok: false, reason: 'URL 格式不合法' } }
  if (parsedUrl.protocol !== 'https:' && parsedUrl.protocol !== 'http:') {
    return { ok: false, reason: 'URL 必须是 http(s)' }
  }
  if (parsedUrl.username !== '' || parsedUrl.password !== '' || parsedUrl.hash !== '') {
    return { ok: false, reason: 'URL 不能带用户名/密码/fragment' }
  }
  const loopback = ['127.0.0.1', 'localhost', '::1'].includes(parsedUrl.hostname)
  if (!loopback && parsedUrl.protocol !== 'https:') {
    return { ok: false, reason: '非本机地址必须用 https（防明文外传凭据）' }
  }
  const path = get('path')
  if (!path) return { ok: false, reason: '取值路径 path 不能为空' }
  const headersText = get('headers')
  let headers = {}
  if (headersText) {
    try {
      const v = JSON.parse(headersText)
      if (!v || typeof v !== 'object' || Array.isArray(v)) return { ok: false, reason: '请求头必须是 JSON 对象' }
      for (const [k, val] of Object.entries(v)) {
        if (typeof val !== 'string' && typeof val !== 'number') return { ok: false, reason: `请求头 ${k} 的值必须是字符串` }
      }
      headers = v
    } catch { return { ok: false, reason: '请求头不是合法 JSON' } }
  }
  const bodyText = get('body')
  let body
  if (bodyText) {
    try { body = JSON.parse(bodyText) } catch { body = bodyText }
  }
  const method = String(input.method ?? 'GET').toUpperCase() === 'POST' ? 'POST' : 'GET'
  const kind = input.kind === 'balance' ? 'balance' : 'percent'
  const entry = {
    id,
    name: get('name') || id,
    short: get('short') || get('name').slice(0, 2) || id.slice(0, 2),
    url,
    method,
    headers,
    path,
    kind,
    match: get('match') || id,
  }
  if (method === 'POST' && body !== undefined) entry.body = body
  if (get('totalPath')) entry.totalPath = get('totalPath')
  if (kind === 'balance') entry.currency = get('currency') || '¥'
  return { ok: true, entry }
}

/** 追加或按 id 覆盖一条配置；成功返回 true，写失败返回 false。 */
export function upsertCustomEntry(entry) {
  try {
    const path = configPath()
    mkdirSync(dirname(path), { recursive: true })
    const list = readCustomConfigRaw()
    const index = list.findIndex((e) => e && String(e.id) === String(entry.id))
    if (index >= 0) list[index] = entry
    else list.push(entry)
    writeFileSync(path, `${JSON.stringify(list, null, 2)}\n`, { mode: 384 })
    return true
  } catch {
    return false
  }
}

/** 按 id 删除一条；不存在也返回 true（幂等），写失败返回 false。 */
export function deleteCustomEntry(id) {
  try {
    const path = configPath()
    const list = readCustomConfigRaw()
    const next = list.filter((e) => !e || String(e.id) !== String(id))
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, `${JSON.stringify(next, null, 2)}\n`, { mode: 384 })
    return true
  } catch {
    return false
  }
}

/**
 * 当前模型 provider id 能否匹配某条自定义配置。
 *
 * 基于配置文件匹配，不依赖查询结果 —— 这样第一轮（结果还没回来）也能认出
 * 「当前用的是这个自定义 provider」。
 */
export function matchCustomId(providerId) {
  if (typeof providerId !== 'string') return void 0
  const lower = providerId.toLowerCase()
  const hit = readConfig().find((c) => lower.includes(String(c.match ?? c.id).toLowerCase()))
  return hit === void 0 ? void 0 : `custom:${hit.id}`
}
