// dsh-go-usage-meter · Web 半身（浏览器端）。
//
// 原生四个贡献点的 Web 映射：
//   strip  胶囊 → `conversation.input.right`（输入框工具行）
//   panel  面板 → 点胶囊弹出，四页：用量 / 花费 / 配置 / 添加供应商
//   turnNote → Web 无回合脚注槽，改由胶囊与面板实时同步体现
//   micro    → 小程序专用，Web 不适用
//
// 样式规则：只用 `--dsw-alias-*` token，不写颜色字面量；
// 高层级表面 `border: 0` + `--dsw-elevation-prominent`；分割线 0.5px；字号行高成对。
window.__ModuleLoader__.load({
  id: 'dsh-go-usage-meter',
  factory: (require) => {
    const React = require('react')
    const h = React.createElement

    let ReactDOM = null
    try { ReactDOM = require('react-dom') } catch { ReactDOM = null }

    // 图标按钮取自 ui-primitives（规范要求先复用控件）；拿不到退化为纯文字。
    let UI = null
    try { UI = require('@deepseek-ai/dsh-client-ui-primitives') } catch { UI = null }
    const icon = (name, size = 14) => {
      const Component = UI?.[name]
      return Component === undefined ? null : h(Component, { size })
    }

    const API = '/plugins/dsh-go-usage-meter'
    const POLL_OPEN_MS = 3000
    const POLL_IDLE_MS = 10000

    let pluginCtx = null
    function lang() {
      try {
        const snap = pluginCtx?.locale?.getSnapshot?.()
        const id = snap?.active ?? snap?.locale ?? snap?.language
        return typeof id === 'string' && id.toLowerCase().startsWith('en') ? 'en' : 'zh'
      } catch { return 'zh' }
    }
    function t(zh, en) { return lang() === 'en' ? en : zh }

    /** 桌面端 baseURI 带路径前缀，直接 fetch('/plugins/...') 会 404。 */
    function resolveUrl(logical) {
      try {
        const url = new URL(logical.replace(/^\/+/u, ''), document.baseURI)
        return `${url.pathname}${url.search}`
      } catch { return logical }
    }

    function fmtClock(ts) {
      if (typeof ts !== 'number' || !Number.isFinite(ts) || ts <= 0) return ''
      try {
        return new Date(ts).toLocaleTimeString('zh-CN', { hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' })
      } catch { return '' }
    }

    // 语义色只用于文字与极小色块，背景一律走菜单面。
    const TONE = {
      bad: 'var(--dsw-alias-state-error-primary)',
      warn: 'var(--dsw-alias-state-warn-primary)',
      good: 'var(--dsw-alias-label-secondary)',
      muted: 'var(--dsw-alias-label-tertiary)',
      info: 'var(--dsw-alias-label-tertiary)',
    }
    const SERIES = [
      'var(--dsw-alias-chart-system)',
      'var(--dsw-alias-chart-tools)',
      'var(--dsw-alias-chart-messages)',
      'var(--dsw-alias-state-warn-primary)',
      'var(--dsw-alias-state-error-primary)',
      'var(--dsw-alias-state-success-primary)',
      'var(--dsw-alias-state-business-primary)',
      'var(--dsw-alias-label-dimmed)',
    ]

    // ---------------------------------------------------------------- 样式
    const CSS = `
@keyframes dgum-spin{from{transform:rotate(0deg)}to{transform:rotate(360deg)}}
.dgum-spin{display:inline-flex;align-items:center;justify-content:center;animation:dgum-spin .75s linear infinite}

/* ── 胶囊：与 ContextMeter .trigger 同参，保证和旁边控件同一基线 ── */
.dgum-pill{display:inline-flex;align-items:center;gap:5px;flex:none;padding:1px 8px;
  border:0;border-radius:var(--dsw-radius-sm);background:transparent;
  color:var(--dsw-alias-label-tertiary);font-family:inherit;
  font-size:var(--dsh-content-font-size-secondary,13px);
  font-variant-numeric:tabular-nums;
  line-height:calc(20px + var(--dsh-content-font-delta-secondary,0px));
  white-space:nowrap;cursor:pointer}
.dgum-pill[aria-expanded='true']{background:var(--dsw-alias-interactive-bg-hover);
  color:var(--dsw-alias-label-secondary)}
@media (hover:hover){.dgum-pill:hover{background:var(--dsw-alias-interactive-bg-hover);
  color:var(--dsw-alias-label-secondary)}}
.dgum-pill-text{overflow:hidden;text-overflow:ellipsis;max-width:min(64ch,46vw)}

/* ── 面板：固定高度，内容整体滚动（不做二级限高） ── */
.dgum-panel{position:fixed;z-index:1100;box-sizing:border-box;
  width:min(404px,calc(100vw - 24px));height:var(--dgum-h,540px);
  display:flex;flex-direction:column;overflow:hidden;
  padding:0;border:0;border-radius:var(--dsw-radius-lg);
  background:var(--dsw-specific-menu);
  backdrop-filter:var(--dsw-menu-backdrop-filter,blur(20px) saturate(1.4));
  --dsw-elevation-stroke-color:var(--dsw-alias-border-l1);
  box-shadow:var(--dsw-elevation-prominent,0 0 0 0.5px var(--dsw-alias-border-l1),0 14px 36px rgba(0,0,0,.28));
  font-family:inherit;font-size:12px;line-height:20px;
  color:var(--dsw-alias-label-secondary)}

.dgum-head{display:flex;align-items:center;gap:6px;padding:12px 12px 8px 14px;flex:none}
.dgum-title{flex:none;font-size:13px;line-height:20px;font-weight:600;
  letter-spacing:-.01em;color:var(--dsw-alias-label-primary)}
.dgum-chip{display:inline-flex;align-items:center;gap:4px;flex:none;height:18px;
  padding:0 7px;border-radius:999px;corner-shape:round;
  background:var(--dsw-alias-bg-layer-3);color:var(--dsw-alias-label-secondary);
  font-size:10px;line-height:18px;font-variant-numeric:tabular-nums;max-width:120px;
  overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dgum-chip>i{flex:none;width:5px;height:5px;border-radius:999px;corner-shape:round;
  background:var(--dgum-tint,var(--dsw-alias-label-tertiary))}
.dgum-head-sp{flex:1;min-width:0}
.dgum-head-meta{flex:none;font-size:10px;line-height:16px;font-variant-numeric:tabular-nums;
  color:var(--dsw-alias-label-tertiary);white-space:nowrap}
.dgum-head-meta[data-state='ok']{color:var(--dsw-alias-state-success-primary)}
.dgum-head-meta[data-state='err']{color:var(--dsw-alias-state-error-primary)}
.dgum-iconbtn{flex:none;display:inline-flex;align-items:center;justify-content:center;
  width:22px;height:22px;padding:0;border:0;border-radius:var(--dsw-radius-sm);
  background:transparent;color:var(--dsw-alias-label-tertiary);cursor:pointer;
  font:inherit;font-size:12px;line-height:1;transition:background-color .12s ease,color .12s ease}
.dgum-iconbtn:hover{background:var(--dsw-alias-interactive-bg-hover);
  color:var(--dsw-alias-label-primary)}
.dgum-iconbtn:disabled{opacity:.65;cursor:default}

/* 页签：等宽分段，比一排文字链更好点 */
.dgum-tabs{display:flex;gap:2px;padding:0 10px 8px;flex:none}
.dgum-tab{flex:1;padding:3px 0;border:0;border-radius:var(--dsw-radius-sm);
  background:transparent;color:var(--dsw-alias-label-tertiary);
  font:inherit;font-size:11px;line-height:18px;cursor:pointer;white-space:nowrap}
.dgum-tab:hover{background:var(--dsw-alias-interactive-bg-hover);
  color:var(--dsw-alias-label-secondary)}
.dgum-tab[aria-selected='true']{background:var(--dsw-alias-bg-layer-3);
  color:var(--dsw-alias-label-primary);font-weight:500}

/* 关键：子项一律不压缩，内容多了让整个 body 滚，绝不在折叠块里再造滚动条 */
.dgum-body{flex:1;min-height:0;overflow-y:auto;overflow-x:hidden;overscroll-behavior:contain;
  padding:2px 12px 14px;display:flex;flex-direction:column;gap:12px;
  --dsh-scrollbar-thumb:var(--dsw-alias-scrollbar-bg-l2);
  --dsh-scrollbar-thumb-hover:var(--dsw-alias-scrollbar-hover-l2)}
.dgum-body>*{flex:none}

.dgum-sect{display:flex;align-items:center;gap:8px;color:var(--dsw-alias-label-tertiary);
  font-size:10px;line-height:16px;font-weight:500;letter-spacing:.02em;text-transform:uppercase}
.dgum-sect::after{content:'';flex:1;height:0;border-bottom:0.5px solid var(--dsw-alias-border-l1)}
.dgum-cap{color:var(--dsw-alias-label-tertiary);font-size:10px;line-height:16px}
.dgum-pri{color:var(--dsw-alias-label-primary)}
.dgum-num{font-variant-numeric:tabular-nums}
.dgum-wrap{white-space:pre-wrap;word-break:break-word}

/* 顶部三个大数：今日金额 / 今日积分 / 今日 token */
.dgum-hero{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:6px}
.dgum-stat{display:flex;flex-direction:column;gap:0;padding:8px 10px;
  border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-layer-2)}
.dgum-stat-k{font-size:10px;line-height:15px;color:var(--dsw-alias-label-tertiary)}
.dgum-stat-v{font-size:17px;line-height:24px;font-weight:600;letter-spacing:-.02em;
  color:var(--dsw-alias-label-primary);font-variant-numeric:tabular-nums}
.dgum-stat-s{font-size:10px;line-height:15px;color:var(--dsw-alias-label-tertiary);
  overflow:hidden;text-overflow:ellipsis;white-space:nowrap}

/* 供应商清单：一个圆角容器内逐行分隔，展开为行内明细 */
.dgum-list{display:flex;flex-direction:column;border-radius:var(--dsw-radius-md);
  background:var(--dsw-alias-bg-layer-2);overflow:hidden}
.dgum-item+.dgum-item{border-top:0.5px solid var(--dsw-alias-border-l1)}
.dgum-item-h{display:flex;align-items:center;gap:8px;width:100%;padding:7px 10px;
  border:0;background:transparent;color:inherit;font:inherit;text-align:left;cursor:pointer}
.dgum-item-h:hover{background:var(--dsw-alias-interactive-bg-hover)}
.dgum-dot{flex:none;width:6px;height:6px;border-radius:999px;corner-shape:round;
  background:var(--dgum-tint,var(--dsw-alias-label-tertiary))}
.dgum-item-t{flex:1;min-width:0;display:flex;flex-direction:column}
.dgum-item-n{font-size:12px;line-height:17px;color:var(--dsw-alias-label-primary);
  overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dgum-item-s{font-size:10px;line-height:15px;color:var(--dsw-alias-label-tertiary);
  overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dgum-item-v{flex:none;font-size:13px;line-height:20px;font-weight:500;
  font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-primary);white-space:nowrap}
.dgum-item-b{display:flex;flex-direction:column;gap:4px;padding:0 10px 9px 24px}
.dgum-item-b>.dgum-kv{font-size:11px}

/* 其他 N 家折叠胶囊：标题行直接展示总金额与总积分，点开看明细表 */
.dgum-sum-pill{flex:none;display:inline-flex;align-items:center;padding:1px 7px;
  border-radius:999px;corner-shape:round;background:var(--dsw-alias-bg-layer-3);
  color:var(--dsw-alias-label-primary);font-size:10px;line-height:16px;
  font-variant-numeric:tabular-nums;max-width:58%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dgum-others-b{padding:2px 10px 9px 10px;border-top:0.5px solid var(--dsw-alias-border-l1)}

.dgum-caret{flex:none;display:inline-flex;align-items:center;justify-content:center;
  width:12px;height:12px;color:var(--dsw-alias-label-tertiary);
  transition:transform .12s var(--ds-ease-in-out,ease)}
.dgum-caret[data-open='1']{transform:rotate(90deg)}

/* KV 行：浅点线把键和值连起来 */
.dgum-kv{display:flex;align-items:baseline;gap:6px;padding:1px 0}
.dgum-kv-k{flex:none;max-width:62%;color:var(--dsw-alias-label-secondary);
  overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dgum-kv-d{flex:1;min-width:8px;border-bottom:0.5px dotted var(--dsw-alias-border-l2);
  transform:translateY(-3px)}
.dgum-kv-v{flex:none;color:var(--dsw-alias-label-primary);
  font-variant-numeric:tabular-nums;white-space:nowrap}

.dgum-table{width:100%;border-collapse:collapse;font-size:11px;line-height:17px}
.dgum-table th{text-align:left;font-weight:500;color:var(--dsw-alias-label-tertiary);
  padding:2px 8px 3px 0;white-space:nowrap}
.dgum-table td{padding:2px 8px 2px 0;color:var(--dsw-alias-label-primary);
  font-variant-numeric:tabular-nums;white-space:nowrap}
.dgum-table th:first-child,.dgum-table td:first-child{max-width:15ch;
  overflow:hidden;text-overflow:ellipsis}
.dgum-table th:last-child,.dgum-table td:last-child{text-align:right;padding-right:0}

.dgum-seg{display:inline-flex;align-items:center;padding:1px;gap:1px;flex:none;
  border-radius:var(--dsw-radius-sm);background:var(--dsw-alias-bg-layer-2)}
.dgum-seg>button{padding:1px 7px;border:0;border-radius:calc(var(--dsw-radius-sm) - 2px);
  background:transparent;color:var(--dsw-alias-label-tertiary);
  font:inherit;font-size:11px;line-height:18px;cursor:pointer;white-space:nowrap}
.dgum-seg>button:hover{color:var(--dsw-alias-label-secondary)}
.dgum-seg>button[aria-pressed='true']{background:var(--dsw-alias-bg-layer-3);
  color:var(--dsw-alias-label-primary);font-weight:500}

/* 设置项：左标签右控件，一列对齐 */
.dgum-set{display:flex;align-items:center;gap:10px;min-height:26px}
.dgum-set>.dgum-cap{flex:1;min-width:0;font-size:11px;line-height:16px;
  color:var(--dsw-alias-label-secondary)}
.dgum-row{display:flex;align-items:center;gap:8px}
.dgum-field{display:flex;flex-direction:column;gap:2px}
.dgum-line{display:flex;flex-direction:column;gap:1px;padding:4px 0}
.dgum-line+.dgum-line{border-top:0.5px solid var(--dsw-alias-border-l1)}
.dgum-grid2{display:grid;grid-template-columns:1fr 1fr;gap:8px}

.dgum-bar{position:relative;height:4px;border-radius:999px;corner-shape:round;
  background:var(--dsw-alias-bg-layer-3);overflow:hidden}
.dgum-bar>i{display:block;height:100%;border-radius:inherit;corner-shape:round;
  background:var(--dsw-alias-label-tertiary)}

.dgum-bars{display:flex;align-items:flex-end;gap:3px;height:68px;
  padding:0 2px;border-radius:var(--dsw-radius-sm)}
.dgum-bars>i{flex:1;min-height:1px;border-radius:2px 2px 0 0;
  background:var(--dsw-alias-chart-system);opacity:.8}
.dgum-bars>i:hover{opacity:1}
.dgum-labels{display:flex;gap:3px;margin-top:3px;padding:0 2px}
.dgum-labels>span{flex:1;text-align:center;overflow:hidden;white-space:nowrap;
  color:var(--dsw-alias-label-tertiary);font-size:9px;line-height:13px}
.dgum-donut{display:flex;align-items:center;gap:14px}
.dgum-donut>svg{flex:none}
.dgum-legend{display:flex;flex-direction:column;gap:3px;min-width:0;flex:1}
.dgum-legend-row{display:flex;align-items:center;gap:6px;min-width:0;font-size:11px;line-height:17px}
.dgum-legend-row>i{flex:none;width:7px;height:7px;border-radius:2px;
  background:var(--dgum-tint);corner-shape:round}
.dgum-legend-row>span:nth-child(2){flex:1;min-width:0;overflow:hidden;
  text-overflow:ellipsis;white-space:nowrap;color:var(--dsw-alias-label-secondary)}
.dgum-legend-row>span:last-child{font-variant-numeric:tabular-nums;
  color:var(--dsw-alias-label-primary)}

.dgum-btn{display:inline-flex;align-items:center;gap:4px;padding:2px 9px;
  border:0.5px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-sm);
  background:transparent;color:var(--dsw-alias-label-secondary);
  font:inherit;font-size:11px;line-height:18px;cursor:pointer;white-space:nowrap}
.dgum-btn:hover{background:var(--dsw-alias-interactive-bg-hover);
  color:var(--dsw-alias-label-primary)}
.dgum-btn[data-primary='1']{background:var(--dsw-alias-button-ghost-active-fill);
  color:var(--dsw-alias-label-primary)}
.dgum-btn[data-danger='1']:hover{background:var(--dsw-alias-interactive-bg-hover-danger);
  color:var(--dsw-alias-state-error-primary)}
.dgum-btn:disabled{opacity:.6;cursor:default}

.dgum-input{width:100%;box-sizing:border-box;padding:3px 8px;
  border:0.5px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-sm);
  background:transparent;color:var(--dsw-alias-label-primary);
  font:inherit;font-size:11px;line-height:18px;font-family:inherit}
.dgum-input:hover{border-color:var(--dsw-alias-border-l3)}
.dgum-input:focus-visible{outline:none;border-color:var(--dsw-alias-border-selected)}
textarea.dgum-input{min-height:34px;resize:vertical}
select.dgum-input{appearance:none;padding-right:20px;cursor:pointer}
.dgum-empty{padding:14px 2px;text-align:center;color:var(--dsw-alias-label-tertiary);
  font-size:11px;line-height:16px}
.dgum-foot{display:flex;align-items:center;justify-content:space-between;gap:8px;
  color:var(--dsw-alias-label-tertiary);font-size:10px;line-height:15px}

/* 日历热力图：一格一天，颜色深浅=当天 token 量，点一下看明细 */
.dgum-cal{display:flex;flex-direction:column;gap:3px}
.dgum-cal-head{display:grid;grid-template-columns:repeat(7,1fr);gap:3px}
.dgum-cal-head>span{text-align:center;color:var(--dsw-alias-label-tertiary);
  font-size:9px;line-height:13px;font-variant-numeric:tabular-nums}
.dgum-cal-row{display:grid;grid-template-columns:repeat(7,1fr);gap:3px}
.dgum-cal-cell{position:relative;display:flex;align-items:center;justify-content:center;
  aspect-ratio:1/1;min-height:0;padding:0;border:0;border-radius:var(--dsw-radius-xs);
  background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-tertiary);
  font:inherit;font-size:10px;line-height:1;font-variant-numeric:tabular-nums;
  cursor:pointer;corner-shape:round}
.dgum-cal-cell[data-empty='1']{background:transparent;cursor:default}
.dgum-cal-cell[data-lvl='1']{background:color-mix(in srgb,var(--dsw-alias-chart-system) 14%,transparent);color:var(--dsw-alias-label-secondary)}
.dgum-cal-cell[data-lvl='2']{background:color-mix(in srgb,var(--dsw-alias-chart-system) 28%,transparent);color:var(--dsw-alias-label-secondary)}
.dgum-cal-cell[data-lvl='3']{background:color-mix(in srgb,var(--dsw-alias-chart-system) 44%,transparent);color:var(--dsw-alias-label-primary)}
.dgum-cal-cell[data-lvl='4']{background:color-mix(in srgb,var(--dsw-alias-chart-system) 62%,transparent);color:var(--dsw-alias-label-primary)}
.dgum-cal-cell[data-lvl='5']{background:color-mix(in srgb,var(--dsw-alias-chart-system) 84%,transparent);color:var(--dsw-alias-label-primary)}
.dgum-cal-cell:hover{box-shadow:inset 0 0 0 1px var(--dsw-alias-border-l3)}
.dgum-cal-cell[aria-pressed='true']{box-shadow:inset 0 0 0 1px var(--dsw-alias-border-selected)}
.dgum-cal-legend{display:flex;align-items:center;gap:4px;justify-content:flex-end;
  color:var(--dsw-alias-label-tertiary);font-size:9px;line-height:13px}
.dgum-cal-legend>i{width:9px;height:9px;border-radius:2px;corner-shape:round;
  background:var(--dsw-alias-bg-layer-2)}
.dgum-cal-legend>i[data-lvl='1']{background:color-mix(in srgb,var(--dsw-alias-chart-system) 14%,transparent)}
.dgum-cal-legend>i[data-lvl='2']{background:color-mix(in srgb,var(--dsw-alias-chart-system) 30%,transparent)}
.dgum-cal-legend>i[data-lvl='3']{background:color-mix(in srgb,var(--dsw-alias-chart-system) 50%,transparent)}
.dgum-cal-legend>i[data-lvl='4']{background:color-mix(in srgb,var(--dsw-alias-chart-system) 72%,transparent)}
.dgum-cal-legend>i[data-lvl='5']{background:color-mix(in srgb,var(--dsw-alias-chart-system) 92%,transparent)}
@media (prefers-reduced-motion:reduce){.dgum-caret{transition:none}.dgum-spin{animation:none}}
`

    function injectCss() {
      const key = 'dsh-go-usage-meter/web.css'
      const found = document.querySelectorAll(`style[data-plugin-css="${key}"]`)
      if (found.length > 0) {
        found.forEach((el, i) => { if (i === 0) el.textContent = CSS; else el.remove() })
        return
      }
      const el = document.createElement('style')
      el.setAttribute('data-plugin-css', key)
      el.textContent = CSS
      document.head.appendChild(el)
    }

    // ---------------------------------------------------------------- 取数与状态总线
    const store = {
      state: {
        snapshot: null,
        refreshing: false,
        refreshState: '', // '' | 'ok' | 'err'
        refreshMsg: '',
      },
      listeners: new Set(),
      timer: undefined,
      pollMs: POLL_IDLE_MS,
      openPanels: 0,
      visibilityBound: false,
      feedbackTimer: undefined,
      sessionId: undefined,
      tab: 'usage',
      range: '7d',
      chartKind: 'donut',
      offset: 0,
      day: '',
      inflight: false,
      update(patch) {
        store.state = { ...store.state, ...patch }
        for (const fn of store.listeners) fn()
      },
      publish(next) {
        store.update({ snapshot: next })
      },
      subscribe(fn) {
        store.listeners.add(fn)
        return () => { store.listeners.delete(fn) }
      },
    }
    const readViewState = () => store.state

    function queryString() {
      const qs = new URLSearchParams({ range: store.range, chart: store.chartKind })
      if (store.offset !== 0) qs.set('offset', String(store.offset))
      if (store.day !== '') qs.set('day', store.day)
      if (store.sessionId !== undefined) qs.set('session', String(store.sessionId))
      return qs.toString()
    }

    async function pull() {
      if (store.inflight) return
      store.inflight = true
      try {
        const res = await fetch(resolveUrl(`${API}/status?${queryString()}`), {
          credentials: 'same-origin', redirect: 'error',
        })
        if (!res.ok) return
        const data = await res.json()
        if (data?.ok === true) store.publish(data)
      } catch { /* 宿主路由还没挂上：下一轮再试 */ }
      finally { store.inflight = false }
    }

    async function post(path, body) {
      try {
        const res = await fetch(resolveUrl(`${API}${path}?${queryString()}`), {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body ?? {}),
        })
        const data = await res.json().catch(() => null)
        if (data?.ok === true && data.badge !== undefined) store.publish(data)
        return data
      } catch { return null }
    }

    /** 带旋转反馈与防连点保护的手动刷新。 */
    async function triggerRefresh() {
      if (store.state.refreshing) return
      if (store.feedbackTimer !== undefined) {
        clearTimeout(store.feedbackTimer)
        store.feedbackTimer = undefined
      }
      store.update({ refreshing: true, refreshState: '', refreshMsg: t('刷新中…', 'Refreshing…') })
      const started = Date.now()
      const data = await post('/refresh', {})
      const elapsed = Date.now() - started
      // 保证最少可见旋转 450ms，避免瞬间返回让用户以为没点到。
      if (elapsed < 450) {
        await new Promise((resolve) => setTimeout(resolve, 450 - elapsed))
      }
      if (data?.ok === true) {
        store.update({ refreshing: false, refreshState: 'ok', refreshMsg: t('✓ 已刷新', '✓ Refreshed') })
        store.feedbackTimer = setTimeout(() => {
          store.feedbackTimer = undefined
          store.update({ refreshState: '', refreshMsg: '' })
        }, 2500)
      } else {
        store.update({ refreshing: false, refreshState: 'err', refreshMsg: t('刷新失败', 'Failed') })
        store.feedbackTimer = setTimeout(() => {
          store.feedbackTimer = undefined
          store.update({ refreshState: '', refreshMsg: '' })
        }, 3000)
      }
    }

    function setView(patch) {
      Object.assign(store, patch)
      void pull()
    }

    function reschedulePolling() {
      const targetMs = store.openPanels > 0 ? POLL_OPEN_MS : POLL_IDLE_MS
      if (store.timer !== undefined && store.pollMs === targetMs) return
      if (store.timer !== undefined) clearInterval(store.timer)
      store.pollMs = targetMs
      store.timer = setInterval(() => {
        if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
        void pull()
      }, targetMs)
    }

    function ensurePolling(sessionId) {
      if (store.sessionId !== sessionId) {
        store.sessionId = sessionId
        void pull()
      }
      if (!store.visibilityBound && typeof document !== 'undefined') {
        store.visibilityBound = true
        document.addEventListener('visibilitychange', () => {
          if (document.visibilityState === 'visible') void pull()
        })
      }
      reschedulePolling()
    }

    function useMeterState() {
      return React.useSyncExternalStore(store.subscribe, readViewState, readViewState)
    }

    // ---------------------------------------------------------------- 小件
    function Seg({ value, options, onPick, label }) {
      return h('div', { className: 'dgum-row' },
        label === undefined ? null : h('span', { className: 'dgum-cap' }, label),
        h('div', { className: 'dgum-seg', role: 'group' },
          ...options.map(([v, text]) => h('button', {
            key: v, type: 'button', 'aria-pressed': value === v ? 'true' : 'false',
            onClick: () => onPick(v),
          }, text))))
    }

    const KV = ({ label, value }) => h('div', { className: 'dgum-kv' },
      h('span', { className: 'dgum-kv-k', title: String(label) }, label),
      h('span', { className: 'dgum-kv-d' }),
      h('span', { className: 'dgum-kv-v' }, value))

    function Table({ cols, rows }) {
      if (!Array.isArray(rows) || rows.length === 0) return null
      return h('table', { className: 'dgum-table' },
        h('thead', null, h('tr', null, ...cols.map((c, i) => h('th', { key: i }, c)))),
        h('tbody', null, ...rows.map((row, i) => h('tr', { key: i },
          ...row.map((cell, j) => h('td', { key: j, title: String(cell) }, cell))))))
    }

    // ---------------------------------------------------------------- 胶囊
    function Pill(props) {
      injectCss()
      const { snapshot: snap } = useMeterState()
      const [open, setOpen] = React.useState(false)
      const rootRef = React.useRef(null)

      React.useEffect(() => { ensurePolling(props.sessionId) }, [props.sessionId])

      const text = snap?.badge?.text
      const hasPill = typeof text === 'string' && text !== ''
      if (!hasPill && !open) return null
      const tone = snap?.badge?.tone
      const glyph = icon('IconChartBarOutlineRegular', 13) ?? icon('IconSparkleRegular', 13)

      return h(React.Fragment, null,
        hasPill ? h('button', {
          ref: rootRef,
          type: 'button',
          className: 'dgum-pill',
          'aria-haspopup': 'dialog',
          'aria-expanded': open ? 'true' : 'false',
          'aria-label': `${t('模型用量', 'Usage')}：${text}`,
          style: tone === undefined || tone === 'muted' ? undefined : { color: TONE[tone] },
          onClick: () => setOpen((v) => !v),
        },
          glyph,
          h('span', { className: 'dgum-pill-text', title: text }, text)) : null,
        open ? h(Panel, { sessionId: props.sessionId, anchorRef: rootRef, onClose: () => setOpen(false) }) : null)
    }

    // ---------------------------------------------------------------- 浮层
    function Panel({ sessionId, anchorRef, onClose }) {
      injectCss()
      const { snapshot: snap, refreshing, refreshState, refreshMsg } = useMeterState()
      const [tab, setTabState] = React.useState(store.tab ?? 'usage')
      const setTab = (next) => { store.tab = next; setTabState(next) }
      const [pos, setPos] = React.useState(null)
      const boxRef = React.useRef(null)

      // 面板展开期间切换到 3 秒轮询并在打开瞬间拉一次最新快照，关闭后降回 10 秒。
      React.useEffect(() => {
        store.openPanels += 1
        reschedulePolling()
        void pull()
        return () => {
          store.openPanels = Math.max(0, store.openPanels - 1)
          reschedulePolling()
        }
      }, [])

      React.useLayoutEffect(() => {
        const el = anchorRef?.current
        if (el === null || el === undefined) return
        const place = () => {
          const r = el.getBoundingClientRect()
          const width = Math.min(404, window.innerWidth - 24)
          const left = Math.max(12, Math.min(r.left, window.innerWidth - width - 12))
          const above = r.top - 8 - 12
          const height = Math.max(360, Math.min(540, above))
          setPos({ left, top: Math.max(12, r.top - 8 - Math.min(height, window.innerHeight - 24)), height })
        }
        place()
        window.addEventListener('resize', place)
        return () => { window.removeEventListener('resize', place) }
      }, [anchorRef])

      React.useEffect(() => {
        const onDown = (event) => {
          if (boxRef.current?.contains(event.target) === true) return
          if (anchorRef?.current?.contains(event.target) === true) return
          onClose()
        }
        const onKey = (event) => { if (event.key === 'Escape') onClose() }
        const timer = setTimeout(() => document.addEventListener('mousedown', onDown, true), 0)
        document.addEventListener('keydown', onKey)
        return () => {
          clearTimeout(timer)
          document.removeEventListener('mousedown', onDown, true)
          document.removeEventListener('keydown', onKey)
        }
      }, [anchorRef, onClose])

      const tabs = [
        ['usage', t('用量', 'Usage')],
        ['cost', t('花费', 'Cost')],
        ['config', t('配置', 'Config')],
        ['add', t('添加供应商', 'Add')],
      ]

      const clock = fmtClock(snap?.lastRefreshAt)
      const headStatus = refreshMsg !== '' ? refreshMsg : (clock !== '' ? clock : '')
      const refreshIcon = icon('IconRefreshOutlineRegular', 14) ?? '⟳'

      const node = h('div', {
        ref: boxRef,
        className: 'dgum-panel',
        role: 'dialog',
        'aria-label': t('模型用量', 'Usage meter'),
        style: pos === null
          ? { left: -9999, top: -9999 }
          : { left: pos.left, top: pos.top, '--dgum-h': `${pos.height}px` },
      },
        h('div', { className: 'dgum-head' },
          h('span', { className: 'dgum-title' }, t('用量', 'Usage')),
          snap?.currentProvider !== undefined && snap.currentProvider !== null
            ? h('span', { className: 'dgum-chip', title: snap.modeNote ?? '' },
              h('i', { style: { '--dgum-tint': TONE[snap.badge?.tone] ?? TONE.muted } }),
              String(snap.currentProvider))
            : null,
          h('span', { className: 'dgum-head-sp' }),
          headStatus !== ''
            ? h('span', {
              className: 'dgum-head-meta',
              'data-state': refreshState || undefined,
              title: clock !== '' ? `${t('上次刷新', 'Last refresh')} ${clock}` : '',
            }, headStatus)
            : null,
          h('button', {
            className: 'dgum-iconbtn', type: 'button',
            disabled: refreshing,
            title: refreshing ? t('正在刷新…', 'Refreshing…') : t('刷新余额', 'Refresh'),
            'aria-label': t('刷新', 'Refresh'),
            'aria-busy': refreshing ? 'true' : 'false',
            onClick: () => void triggerRefresh(),
          }, h('span', { className: refreshing ? 'dgum-spin' : '' }, refreshIcon)),
          h('button', {
            className: 'dgum-iconbtn', type: 'button',
            title: t('关闭', 'Close'), 'aria-label': t('关闭', 'Close'),
            onClick: onClose,
          }, icon('IconCloseOutlineRegular', 14) ?? '✕')),
        h('div', { className: 'dgum-tabs', role: 'tablist' },
          ...tabs.map(([id, label]) => h('button', {
            key: id, type: 'button', className: 'dgum-tab', role: 'tab',
            'aria-selected': tab === id ? 'true' : 'false',
            onClick: () => setTab(id),
          }, label))),
        h('div', { className: 'dgum-body' }, h(TabBody, { tab, snap, sessionId })))

      return ReactDOM?.createPortal !== undefined ? ReactDOM.createPortal(node, document.body) : node
    }

    function TabBody({ tab, snap, sessionId }) {
      if (snap === null || snap === undefined) {
        return h('div', { className: 'dgum-empty' }, t('正在读取…', 'Loading…'))
      }
      if (tab === 'usage') return h(UsageTab, { snap })
      if (tab === 'cost') return h(CostTab, { snap })
      if (tab === 'config') return h(ConfigTab, { snap })
      return h(AddTab, { snap })
    }

    // ---------------------------------------------------------------- 用量页
    function ProviderItem({ card }) {
      const [open, setOpen] = React.useState(false)
      const caret = icon('IconChevronRightOutlineRegular', 12)
      const spend = typeof card.spend === 'string' ? card.spend : ''
      const sub = [card.lastTurn, card.spend, card.totalText]
        .filter((x) => typeof x === 'string' && x !== '').join(' · ')
      return h('div', { className: 'dgum-item' },
        h('button', {
          type: 'button', className: 'dgum-item-h',
          'aria-expanded': open ? 'true' : 'false',
          onClick: () => setOpen((v) => !v),
        },
          h('i', { className: 'dgum-dot', style: { '--dgum-tint': TONE[card.tone] ?? TONE.muted } }),
          h('span', { className: 'dgum-item-t' },
            h('span', { className: 'dgum-item-n', title: card.label }, card.label),
            sub !== '' ? h('span', { className: 'dgum-item-s', title: sub }, sub) : null),
          h('span', {
            className: 'dgum-item-v',
            style: card.tone === undefined || card.tone === 'muted' ? undefined : { color: TONE[card.tone] },
          }, card.value),
          h('span', { className: 'dgum-caret', 'data-open': open ? '1' : '0' },
            caret === null ? '›' : caret)),
        open
          ? h('div', { className: 'dgum-item-b' },
            h(KV, { label: t('额度', 'Allowance'), value: card.unitLine }),
            card.lastTurn !== undefined && card.lastTurn !== ''
              ? h(KV, { label: t('上轮', 'Last turn'), value: card.lastTurn }) : null,
            spend !== '' ? h(KV, { label: t('今日花费', 'Today'), value: spend }) : null,
            card.totalText !== undefined && card.totalText !== ''
              ? h(KV, { label: t('总花费', 'Total spent'), value: card.totalText }) : null,
            (card.accRows ?? []).length > 0
              ? h(Table, { cols: card.accCols ?? ['账号', '余额'], rows: card.accRows })
              : h('div', { className: 'dgum-cap' }, t('没有账号明细', 'No account detail')))
          : null)
    }

    /** 「其他 N 家」折叠胶囊：默认折叠并直接展示汇总金额/积分，展开看每家具体数值。 */
    function OthersCapsule({ others }) {
      const [open, setOpen] = React.useState(false)
      const rows = Array.isArray(others?.rows) ? others.rows : []
      if (rows.length === 0) return null
      const count = Number(others.count) || rows.length
      const summary = typeof others.summary === 'string' && others.summary !== ''
        ? others.summary
        : ''
      const caret = icon('IconChevronRightOutlineRegular', 12)
      return h('div', { className: 'dgum-list' },
        h('div', { className: 'dgum-item' },
          h('button', {
            type: 'button', className: 'dgum-item-h',
            'aria-expanded': open ? 'true' : 'false',
            onClick: () => setOpen((v) => !v),
          },
            h('span', { className: 'dgum-item-t' },
              h('span', { className: 'dgum-item-n' }, `${t('其他', 'Others')} ${count} ${t('家', '')}`.trim()),
              h('span', { className: 'dgum-item-s' },
                open ? t('点击收起明细', 'Click to collapse') : t('点击展开看各家余量', 'Expand for breakdown'))),
            summary !== ''
              ? h('span', { className: 'dgum-sum-pill', title: summary }, summary)
              : null,
            h('span', { className: 'dgum-caret', 'data-open': open ? '1' : '0' },
              caret === null ? '›' : caret)),
          open
            ? h('div', { className: 'dgum-others-b' },
              h(Table, { cols: others.cols ?? [], rows }))
            : null))
    }

    function UsageTab({ snap }) {
      const u = snap.usage
      if (u === undefined) return h('div', { className: 'dgum-empty' }, t('正在读取…', 'Loading…'))
      const cards = Array.isArray(u.cards) ? u.cards : []
      const others = u.others ?? { count: 0, rows: [], cols: [], summary: '' }
      const hasOthers = (others.rows ?? []).length > 0
      const money = snap.cost?.moneyRows ?? []
      const todayRow = money.find(([k]) => k === '今日')
      const refreshMin = snap.settings?.refreshIntervalMin ?? 3
      return h(React.Fragment, null,
        // 顶部三个大数：今日金额 / 今日积分 / 今日 token，小字带本月与累计。
        h('div', { className: 'dgum-hero' },
          ...(Array.isArray(u.hero) && u.hero.length > 0
            ? u.hero.map((item) => h('div', { key: item.key, className: 'dgum-stat' },
              h('span', { className: 'dgum-stat-k' }, item.label),
              h('span', { className: 'dgum-stat-v' }, item.value),
              ...(Array.isArray(item.sub)
                ? item.sub.map((line, i) => h('span', { key: i, className: 'dgum-stat-s' }, line))
                : [h('span', { className: 'dgum-stat-s' }, item.sub)])))
            : [
              h('div', { key: 'money', className: 'dgum-stat' },
                h('span', { className: 'dgum-stat-k' }, t('今日花费', 'Spent today')),
                h('span', { className: 'dgum-stat-v' }, todayRow === undefined ? '—' : todayRow[1]),
                h('span', { className: 'dgum-stat-s' },
                  `${u.vendorCount ?? 0} ${t('家供应商', 'providers')}`)),
              h('div', { key: 'token', className: 'dgum-stat' },
                h('span', { className: 'dgum-stat-k' }, t('本月 tokens', 'Tokens this month')),
                h('span', { className: 'dgum-stat-v' }, u.monthTokens),
                h('span', { className: 'dgum-stat-s' },
                  `${t('累计', 'Total')} ${u.totalTokens}`)),
            ])),

        cards.length > 0
          ? h(React.Fragment, null,
            h('div', { className: 'dgum-sect' }, t('余额', 'Balances')),
            h('div', { className: 'dgum-list' },
              ...cards.map((card) => h(ProviderItem, { key: card.id, card }))))
          : (!hasOthers
            ? h('div', { className: 'dgum-empty' }, t('暂未查到供应商余额，点击右上角刷新试试', 'No balance data yet, tap refresh'))
            : null),

        // 仅存在多余供应商时才渲染「其他 N 家」折叠胶囊（零空白胶囊）。
        hasOthers ? h(OthersCapsule, { others }) : null,

        (snap.cost?.costExtra ?? []).length > 0
          ? h(React.Fragment, null,
            h('div', { className: 'dgum-sect' }, t('本会话', 'This session')),
            h('div', null,
              ...snap.cost.costExtra.map(([k, v], i) => h(KV, { key: i, label: k, value: v }))))
          : null,

        h('div', { className: 'dgum-sect' }, t('优惠时段', 'Off-peak')),
        h('div', { style: { display: 'flex', flexDirection: 'column', gap: 4 } },
          h('div', { className: 'dgum-kv' },
            h('span', { className: 'dgum-kv-k' }, snap.cost?.peak?.label || t('峰谷', 'Peak')),
            h('span', { className: 'dgum-kv-d' }),
            h('span', { className: 'dgum-kv-v' }, `${Math.round(snap.cost?.peak?.percent ?? 0)}%`)),
          h('div', { className: 'dgum-bar' },
            h('i', {
              style: {
                width: `${Math.max(0, Math.min(100, snap.cost?.peak?.percent ?? 0))}%`,
                background: snap.cost?.peak?.tone === 'warn'
                  ? 'var(--dsw-alias-state-warn-primary)'
                  : snap.cost?.peak?.tone === 'good'
                    ? 'var(--dsw-alias-state-success-primary)'
                    : undefined,
              },
            })),
          snap.cost?.peak?.caption !== '' && snap.cost?.peak?.caption !== undefined
            ? h('div', { className: 'dgum-cap' }, snap.cost.peak.caption) : null,
          snap.cost?.peakNote !== '' && snap.cost?.peakNote !== undefined
            ? h('div', { className: 'dgum-cap' }, snap.cost.peakNote) : null),

        h('div', { className: 'dgum-foot' },
          h('span', null, u.footer),
          h('span', null, t(`每 ${refreshMin} 分自动同步`, `Auto ${refreshMin}m`))))
    }

    // ---------------------------------------------------------------- 花费页
    function CostTab({ snap }) {
      const c = snap.cost
      if (c === undefined) return h('div', { className: 'dgum-empty' }, t('正在读取…', 'Loading…'))
      const chart = c.chart ?? { kind: 'donut', slices: [], categories: [], series: [] }
      const chevronRight = icon('IconChevronRightOutlineRegular', 13)
      const chevronLeft = chevronRight === null
        ? '‹'
        : h('span', { style: { display: 'inline-flex', transform: 'rotate(180deg)' } }, chevronRight)

      return h(React.Fragment, null,
        (c.moneyRows ?? []).length > 0
          ? h('div', null,
            h('div', { className: 'dgum-sect' }, t('金额', 'Money')),
            h('div', { style: { marginTop: 4 } },
              ...c.moneyRows.map(([k, v], i) => h(KV, { key: i, label: k, value: v }))))
          : null,

        (c.creditRows ?? []).length > 0
          ? h('div', null,
            h('div', { className: 'dgum-sect' }, t('积分', 'Credits')),
            h('div', { style: { marginTop: 4 } },
              ...c.creditRows.map(([k, v], i) => h(KV, { key: i, label: k, value: v }))))
          : null,

        h('div', { style: { display: 'flex', flexDirection: 'column', gap: 6 } },
          h(Seg, {
            label: t('范围', 'Range'),
            value: c.range ?? '7d',
            options: [
              ['7d', t('7 天', '7d')],
              ['month', t('一个月', 'Month')],
              ['all', t('全部', 'All')],
            ],
            onPick: (v) => setView({ range: v, offset: 0 }),
          }),
          h(Seg, {
            label: t('图表', 'Chart'),
            value: c.chartKind ?? 'donut',
            options: [['donut', t('环状', 'Donut')], ['bar', t('柱状', 'Bar')]],
            onPick: (v) => setView({ chartKind: v }),
          })),

        h('div', { style: { display: 'flex', flexDirection: 'column', gap: 6 } },
          c.range === 'all'
            ? h('div', { className: 'dgum-row' },
              h('span', { style: { flex: 1, textAlign: 'center', color: 'var(--dsw-alias-label-primary)', fontSize: 12, lineHeight: '20px', fontWeight: 500 } },
                t('全部时间', 'All time')))
            : h('div', { className: 'dgum-row' },
              h('button', {
                className: 'dgum-iconbtn', type: 'button',
                title: t('往期', 'Previous'), 'aria-label': t('往期', 'Previous'),
                onClick: () => setView({ offset: store.offset - 1 }),
              }, chevronLeft),
              h('span', {
                style: {
                  flex: 1, textAlign: 'center', color: 'var(--dsw-alias-label-primary)',
                  fontSize: 12, lineHeight: '20px', fontWeight: 500,
                },
              }, chart.title ?? ''),
              h('button', {
                className: 'dgum-iconbtn', type: 'button',
                title: t('后一期', 'Next'), 'aria-label': t('后一期', 'Next'),
                disabled: store.offset >= 0,
                onClick: () => setView({ offset: Math.min(0, store.offset + 1) }),
              }, chevronRight ?? '›')),
          chart.kind === 'donut' ? h(Donut, { slices: chart.slices ?? [] }) : h(Bars, { chart }),
          h('div', { className: 'dgum-cap' }, chart.caption ?? '')),

        (c.tokenRows ?? []).length > 0
          ? h('div', null,
            h('div', { className: 'dgum-sect' }, t('各供应商 token（本月 / 累计）', 'Tokens by provider (month / total)')),
            h('div', { style: { marginTop: 4 } },
              ...c.tokenRows.map(([k, v], i) => h(KV, { key: i, label: k, value: v }))))
          : null,

        h('div', { style: { display: 'flex', flexDirection: 'column', gap: 6 } },
          h('div', { className: 'dgum-sect' },
            `${c.calendar?.year ?? ''} ${c.calendar?.month ?? ''} ${t('月', '')}`.trim()),
          h(Calendar, {
            cal: c.calendar,
            selected: c.heatDay ?? '',
            onPick: (key) => setView({ day: key }),
          }),
          (c.heatDetail ?? []).length > 0
            ? h('div', { style: { marginTop: 2 } },
              ...c.heatDetail.map(([k, v], i) => h(KV, { key: i, label: k, value: v })))
            : h('div', { className: 'dgum-cap' }, t('点日历里的一天看明细', 'Tap a day for details'))),

        (c.modelCards ?? []).length > 0
          ? h('div', { className: 'dgum-sect' }, t('本月按模型', 'By model this month'))
          : null,
        ...(c.modelCards ?? []).map((card, i) => h('div', { key: i, className: 'dgum-line' },
          h('div', { className: 'dgum-row' },
            h('span', { className: 'dgum-pri', style: { fontSize: 11, fontWeight: 500, flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, card.title),
            card.badge !== '' && card.badge !== undefined
              ? h('span', { className: 'dgum-cap' }, card.badge)
              : null),
          ...card.rows.map(([k, v], j) => h(KV, { key: j, label: k, value: v })))),

        c.peakNote !== '' ? h('div', { className: 'dgum-cap' }, c.peakNote) : null)
    }

    /** 日历热力图：一格一天，深浅=当天 token 量；点格看当天明细。 */
    function Calendar({ cal, selected, onPick }) {
      const days = cal?.days
      if (!Array.isArray(days) || days.length === 0) return null
      const max = days.reduce((n, d) => Math.max(n, Number(d.tokens) || 0), 0) || 1
      const cells = []
      const lead = Math.max(0, Math.min(6, Number(cal.firstWeekday) || 0))
      for (let i = 0; i < lead; i += 1) cells.push(null)
      for (const d of days) cells.push(d)
      while (cells.length % 7 !== 0) cells.push(null)
      const weeks = []
      for (let i = 0; i < cells.length; i += 7) weeks.push(cells.slice(i, i + 7))
      return h('div', { className: 'dgum-cal' },
        h('div', { className: 'dgum-cal-head' },
          ...['日', '一', '二', '三', '四', '五', '六'].map((w, i) => h('span', { key: i }, w))),
        ...weeks.map((week, wi) => h('div', { key: wi, className: 'dgum-cal-row' },
          ...week.map((d, di) => {
            if (d === null) return h('span', { key: di, className: 'dgum-cal-cell', 'data-empty': '1' })
            const tokens = Number(d.tokens) || 0
            const lvl = tokens > 0 ? Math.max(1, Math.min(5, Math.ceil((tokens / max) * 5))) : 0
            const on = (selected ?? '') === d.key
            const tip = [
              d.key,
              `¥${Number(d.cost || 0).toFixed(2)}`,
              `${Math.round(tokens)} tokens`,
              Number(d.credits) > 0 ? `${Math.round(d.credits)} 积分` : '',
            ].filter((x) => x !== '').join('　')
            return h('button', {
              key: di, type: 'button', className: 'dgum-cal-cell',
              'data-lvl': String(lvl), 'aria-pressed': on ? 'true' : 'false', title: tip,
              onClick: () => onPick(on ? '' : d.key),
            }, String(d.d))
          }))),
        h('div', { className: 'dgum-cal-legend' },
          h('span', null, t('少', 'Less')),
          ...[1, 2, 3, 4, 5].map((l) => h('i', { key: l, 'data-lvl': String(l) })),
          h('span', null, t('多', 'More'))))
    }

    /** 环状图：细环 + 图例，便于看出占比大头。 */
    function Donut({ slices }) {
      const list = slices.filter((s) => (Number(s.value) || 0) > 0)
      const total = list.reduce((n, s) => n + (Number(s.value) || 0), 0)
      if (total <= 0) {
        return h('div', { className: 'dgum-empty' }, t('本月还没有 token 记录', 'No tokens this month'))
      }
      const R = 24
      const W = 10
      const C = 2 * Math.PI * R
      let acc = 0
      return h('div', { className: 'dgum-donut' },
        h('svg', { width: 60, height: 60, viewBox: '0 0 60 60', 'aria-hidden': 'true' },
          h('circle', {
            cx: 30, cy: 30, r: R, fill: 'none', strokeWidth: W,
            stroke: 'var(--dsw-alias-bg-layer-3)',
          }),
          ...list.map((s, i) => {
            const len = ((Number(s.value) || 0) / total) * C
            const circle = h('circle', {
              key: i, cx: 30, cy: 30, r: R, fill: 'none',
              strokeWidth: W, stroke: SERIES[i % SERIES.length],
              strokeDasharray: `${Math.max(0, len - 1)} ${C - Math.max(0, len - 1)}`,
              strokeDashoffset: -acc,
              transform: 'rotate(-90 30 30)',
            })
            acc += len
            return circle
          })),
        h('div', { className: 'dgum-legend' },
          ...list.slice(0, 7).map((s, i) => h('div', { key: i, className: 'dgum-legend-row' },
            h('i', { style: { '--dgum-tint': SERIES[i % SERIES.length] } }),
            h('span', { title: s.label }, s.label),
            h('span', null, `${(Number(s.value) / 1_000_000).toFixed(1)}M`)))))
    }

    /** 柱状图：多组 series 按第一组（金额）定高，悬停给出全部明细。 */
    function Bars({ chart }) {
      const cats = chart.categories ?? []
      const series = chart.series ?? []
      if (cats.length === 0) {
        return h('div', { className: 'dgum-empty' }, t('这段时间还没有记录', 'No records in this range'))
      }
      const primary = series[0]?.values ?? []
      const max = Math.max(1, ...primary.map((v) => Number(v) || 0))
      return h(React.Fragment, null,
        h('div', { className: 'dgum-bars' },
          ...cats.map((label, i) => {
            const v = Number(primary[i]) || 0
            const detail = series.map((s) => `${s.name} ${Number(s.values?.[i]) || 0}`).join(' · ')
            return h('i', {
              key: i,
              style: { height: `${Math.max(2, (v / max) * 64)}px` },
              title: `${label}　${detail}`,
            })
          })),
        h('div', { className: 'dgum-labels' },
          ...cats.map((l, i) => h('span', { key: i }, l))),
        series.length > 1
          ? h('div', { className: 'dgum-cap', style: { textAlign: 'right' } },
            series.map((s) => s.name).join(' · '))
          : null)
    }

    // ---------------------------------------------------------------- 配置页
    function ConfigTab({ snap }) {
      const s = snap.settings
      if (s === undefined) return h('div', { className: 'dgum-empty' }, t('正在读取…', 'Loading…'))
      const groups = snap.providers ?? { official: [], external: [], custom: [] }
      const custom = Array.isArray(snap.custom) ? snap.custom : []

      const providerLine = (p) => h('div', { key: p.id, className: 'dgum-line' },
        h('div', { className: 'dgum-row' },
          h('span', {
            style: {
              flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis',
              whiteSpace: 'nowrap', fontSize: 12, lineHeight: '20px',
              color: 'var(--dsw-alias-label-primary)',
            },
          }, p.label),
          h('span', {
            style: { fontVariantNumeric: 'tabular-nums', color: TONE[p.tone] ?? undefined },
          }, p.value)),
        h('div', { className: 'dgum-cap' }, p.note))

      return h(React.Fragment, null,
        h('div', { className: 'dgum-sect' }, t('显示与同步', 'Display & Sync')),
        h('div', { style: { display: 'flex', flexDirection: 'column', gap: 5 } },
          h(Seg, {
            label: t('范围', 'Scope'), value: s.mode,
            options: [['all', t('全部', 'All')], ['current', t('仅当前', 'Current')]],
            onPick: (v) => void post('/settings', { mode: v }),
          }),
          h(Seg, {
            label: t('排序', 'Sort'), value: s.sort,
            options: [['desc', t('多→少', 'Most')], ['asc', t('少→多', 'Least')]],
            onPick: (v) => void post('/settings', { sort: v }),
          }),
          h(Seg, {
            label: t('不可用', 'Unusable'), value: s.showUnavailable ? 'all' : 'compact',
            options: [['compact', t('隐藏', 'Hide')], ['all', t('显示', 'Show')]],
            onPick: (v) => void post('/settings', { showUnavailable: v === 'all' }),
          }),
          h(Seg, {
            label: t('胶囊', 'Strip'), value: s.strip,
            options: [
              ['compact', t('精简', 'Compact')],
              ['normal', t('适中', 'Normal')],
              ['full', t('全部', 'Full')],
            ],
            onPick: (v) => void post('/settings', { strip: v }),
          }),
          h(Seg, {
            label: t('定时刷新', 'Auto sync'), value: String(s.refreshIntervalMin ?? 3),
            options: [
              ['1', t('1分', '1m')],
              ['3', t('3分', '3m')],
              ['5', t('5分', '5m')],
              ['10', t('10分', '10m')],
            ],
            onPick: (v) => void post('/settings', { refreshIntervalMin: Number(v) }),
          }),
          h('div', { className: 'dgum-cap' },
            t('每轮对话结束且有消耗时会自动实时校准余额，同时按上述间隔后台定时同步。',
              'Balances sync automatically after every turn with usage, plus on the interval above.'))),

        h('div', { className: 'dgum-sect' }, t('已接入的供应商', 'Providers')),
        (groups.official ?? []).length + (groups.external ?? []).length === 0
          ? h('div', { className: 'dgum-empty' }, t('还没有查到供应商', 'No providers yet'))
          : h('div', null,
            ...(groups.official ?? []).map(providerLine),
            ...(groups.external ?? []).map(providerLine)),

        h('div', { className: 'dgum-sect' }, t('自定义供应商的接口', 'Custom endpoints')),
        h('div', { className: 'dgum-cap dgum-wrap', style: { lineHeight: '16px' } },
          snap.providerInfo ?? ''),

        custom.length > 0
          ? h(React.Fragment, null,
            h('div', { className: 'dgum-sect' }, t('自定义供应商', 'Custom providers')),
            ...custom.map((c) => h('div', { key: c.id, className: 'dgum-line' },
              h('div', { className: 'dgum-row' },
                h('span', {
                  style: {
                    flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap', color: 'var(--dsw-alias-label-primary)',
                  },
                }, `${c.id} · ${c.name}`),
                h('button', {
                  className: 'dgum-btn', type: 'button', 'data-danger': '1',
                  onClick: () => void post('/custom', { action: 'delete', id: c.id }),
                }, t('删除', 'Delete'))),
              h('div', { className: 'dgum-cap dgum-wrap' }, `${c.method} ${c.url}`))))
          : null)
    }

    // ---------------------------------------------------------------- 添加供应商
    const PRESETS = {
      deepseek: { id: 'ds_official', name: 'DeepSeek', short: 'DS2', url: 'https://api.deepseek.com/user/balance', method: 'GET', headers: '{"Authorization":"Bearer {{DEEPSEEK_API_KEY}}"}', body: '', path: 'balance_infos.0.total_balance', totalPath: '', kind: 'balance', currency: 'CNY', match: 'deepseek' },
      openrouter: { id: 'openrouter', name: 'OpenRouter', short: 'OR', url: 'https://openrouter.ai/api/v1/credits', method: 'GET', headers: '{"Authorization":"Bearer {{OPENROUTER_API_KEY}}"}', body: '', path: 'data.total_credits', totalPath: '', kind: 'balance', currency: 'USD', match: 'openrouter' },
      siliconflow: { id: 'siliconflow', name: '硅基流动', short: 'SF', url: 'https://api.siliconflow.cn/v1/user/info', method: 'GET', headers: '{"Authorization":"Bearer {{SILICONFLOW_API_KEY}}"}', body: '', path: 'data.balance', totalPath: '', kind: 'balance', currency: 'CNY', match: 'siliconflow' },
      volcengine: { id: 'volcengine', name: '火山方舟', short: '火山', url: 'https://ark.cn-beijing.volces.com/api/v3/balance', method: 'GET', headers: '{"Authorization":"Bearer {{ARK_API_KEY}}"}', body: '', path: 'data.remain', totalPath: '', kind: 'balance', currency: 'CNY', match: 'volcengine' },
      moonshot: { id: 'moonshot', name: '月之暗面', short: 'Kimi', url: 'https://api.moonshot.cn/v1/users/me/balance', method: 'GET', headers: '{"Authorization":"Bearer {{MOONSHOT_API_KEY}}"}', body: '', path: 'data.available_balance', totalPath: '', kind: 'balance', currency: 'CNY', match: 'moonshot' },
      zhipu: { id: 'zhipu', name: '智谱 GLM', short: 'GLM', url: 'https://open.bigmodel.cn/api/paas/v4/account/balance', method: 'GET', headers: '{"Authorization":"Bearer {{ZHIPU_API_KEY}}"}', body: '', path: 'data.remain', totalPath: '', kind: 'balance', currency: 'CNY', match: 'zhipu' },
    }
    const EMPTY = {
      preset: 'custom', id: '', name: '', short: '', url: '', path: '', totalPath: '',
      headers: '', body: '', currency: '¥', match: '', method: 'GET', kind: 'balance',
    }

    function AddTab({ snap }) {
      const [draft, setDraft] = React.useState(EMPTY)
      const [msg, setMsg] = React.useState('')
      const [busy, setBusy] = React.useState(false)
      const set = (k) => (event) => setDraft((d) => ({ ...d, [k]: event.target.value }))

      const pickPreset = (value) => {
        if (value === 'custom') { setDraft(EMPTY); setMsg(''); return }
        const tpl = PRESETS[value]
        setDraft(tpl === undefined ? { ...draft, preset: value } : { ...EMPTY, ...tpl, preset: value })
      }
      const submit = async () => {
        setBusy(true); setMsg('')
        const data = await post('/custom', draft)
        setBusy(false)
        if (data === null) { setMsg(t('提交失败：宿主没响应', 'Request failed')); return }
        if (data.ok === true) {
          setMsg(data.message ?? t('已保存', 'Saved'))
          setDraft((d) => ({ ...EMPTY, preset: d.preset }))
        } else setMsg(`${t('未保存', 'Not saved')}：${String(data.error ?? '')}`)
      }
      const removeById = async () => {
        const id = String(draft.id ?? '').trim()
        if (id === '') { setMsg(t('未删除：先填 id', 'Fill the id first')); return }
        const data = await post('/custom', { action: 'delete', id })
        setMsg(data?.ok === true ? `${t('已删除', 'Deleted')} ${id}` : t('删除失败', 'Delete failed'))
      }

      const field = (label, k, placeholder, multiline) => h('label', { className: 'dgum-field' },
        h('span', { className: 'dgum-cap' }, label),
        multiline === true
          ? h('textarea', {
            className: 'dgum-input', rows: 2, value: draft[k], placeholder,
            onChange: set(k), spellCheck: false,
          })
          : h('input', {
            className: 'dgum-input', value: draft[k], placeholder, onChange: set(k), spellCheck: false,
          }))

      const select = (label, k, options) => h('label', { className: 'dgum-field' },
        h('span', { className: 'dgum-cap' }, label),
        h('select', { className: 'dgum-input', value: draft[k], onChange: set(k) },
          ...options.map(([v, text]) => h('option', { key: v, value: v }, text))))

      return h(React.Fragment, null,
        h('div', { className: 'dgum-sect' }, t('预设模板', 'Preset')),
        h('div', { style: { display: 'flex', flexDirection: 'column', gap: 6 } },
          h('select', {
            className: 'dgum-input', value: draft.preset,
            onChange: (e) => pickPreset(e.target.value),
          },
            h('option', { value: 'custom' }, t('自定义（全部手填）', 'Custom (fill everything)')),
            ...Object.keys(PRESETS).map((k) => h('option', { key: k, value: k }, PRESETS[k].name))),
          h('div', { className: 'dgum-grid2' },
            select(t('请求方法', 'Method'), 'method', [['GET', 'GET'], ['POST', 'POST']]),
            select(t('余额类型', 'Kind'), 'kind', [
              ['balance', t('金额', 'Money')],
              ['percent', t('百分比', 'Percent')],
            ]))),

        h('div', { className: 'dgum-sect' }, t('供应商信息', 'Provider')),
        h('div', { style: { display: 'flex', flexDirection: 'column', gap: 6 } },
          field(t('唯一 id', 'Unique id'), 'id', 'mimo'),
          field(t('显示名称', 'Label'), 'name', t('小米 MiMo', 'My provider')),
          field(t('徽标短名', 'Short name'), 'short', 'MM'),
          field(t('余额接口 URL', 'Balance URL'), 'url', 'https://host/api/balance'),
          field(t('取值路径', 'Value path'), 'path', 'data.remaining'),
          field(t('总量路径（可选）', 'Total path'), 'totalPath', 'data.total'),
          field(t('请求头 JSON', 'Headers JSON'), 'headers', '{"Authorization":"Bearer {{TOKEN}}"}', true),
          field(t('POST body（可选）', 'POST body'), 'body', '{"key":"value"}', true),
          h('div', { className: 'dgum-grid2' },
            field(t('币种', 'Currency'), 'currency', '¥'),
            field(t('模型匹配串（可选）', 'Model match'), 'match', 'mimo'))),

        h('div', { style: { display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' } },
          h('button', {
            className: 'dgum-btn', type: 'button', 'data-primary': '1', disabled: busy,
            onClick: () => void submit(),
          }, busy ? t('保存中…', 'Saving…') : t('保存', 'Save')),
          h('button', {
            className: 'dgum-btn', type: 'button',
            onClick: () => { setDraft(EMPTY); setMsg('') },
          }, t('清空', 'Clear')),
          h('button', {
            className: 'dgum-btn', type: 'button', 'data-danger': '1',
            onClick: () => void removeById(),
          }, t('按 id 删除', 'Delete by id'))),
        msg !== '' ? h('div', { className: 'dgum-cap dgum-wrap' }, msg) : null,
        h('div', { className: 'dgum-cap' },
          t('保存后与内置供应商一起参与排序；{{ENV}} 取同名环境变量。',
            'Saved providers join the ranking; {{ENV}} expands from the environment.')),

        h('div', { className: 'dgum-sect' }, t('已配置', 'Configured')),
        (snap?.custom ?? []).length === 0
          ? h('div', { className: 'dgum-empty' }, t('还没有自定义供应商', 'No custom providers'))
          : h(CustomList, { items: snap.custom ?? [] }))
    }

    function CustomList({ items }) {
      return h('div', null, ...items.map((c) => h('div', { key: c.id, className: 'dgum-line' },
        h('div', { className: 'dgum-row' },
          h('span', {
            style: {
              flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis',
              whiteSpace: 'nowrap', color: 'var(--dsw-alias-label-primary)',
            },
          }, `${c.id} · ${c.name}`),
          h('button', {
            className: 'dgum-btn', type: 'button', 'data-danger': '1',
            onClick: () => void post('/custom', { action: 'delete', id: c.id }),
          }, t('删除', 'Delete'))),
        h('div', { className: 'dgum-cap dgum-wrap' }, `${c.method} ${c.url}`))))
    }

    // ---------------------------------------------------------------- 设置页
    function SettingsCard() {
      injectCss()
      const { snapshot: snap, refreshing, refreshState, refreshMsg } = useMeterState()
      React.useEffect(() => { ensurePolling(undefined) }, [])
      const [tab, setTab] = React.useState('config')
      const tabs = [
        ['usage', t('用量', 'Usage')],
        ['cost', t('花费', 'Cost')],
        ['config', t('配置', 'Config')],
        ['add', t('添加供应商', 'Add')],
      ]
      const refreshIcon = icon('IconRefreshOutlineRegular', 13) ?? '⟳'
      return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 10 } },
        h('div', { className: 'dgum-row' },
          h('span', { className: 'dgum-title' }, t('模型用量与余额', 'Usage & balance')),
          h('span', { className: 'dgum-head-meta', 'data-state': refreshState || undefined, style: { marginLeft: 'auto' } },
            refreshMsg !== '' ? refreshMsg : (snap?.modeNote ?? '')),
          h('button', {
            className: 'dgum-btn', type: 'button', disabled: refreshing,
            onClick: () => void triggerRefresh(),
          },
            h('span', { className: refreshing ? 'dgum-spin' : '' }, refreshIcon),
            refreshing ? t('刷新中…', 'Refreshing…') : t('刷新', 'Refresh'))),
        h('div', { className: 'dgum-tabs', style: { padding: 0, borderBottom: 0 } },
          ...tabs.map(([id, label]) => h('button', {
            key: id, type: 'button', className: 'dgum-tab', role: 'tab',
            'aria-selected': tab === id ? 'true' : 'false',
            onClick: () => setTab(id),
          }, label))),
        h('div', { style: { display: 'flex', flexDirection: 'column', gap: 10 } },
          h(TabBody, { tab, snap, sessionId: undefined })))
    }

    // ---------------------------------------------------------------- 挂载
    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        pluginCtx = ctx
        injectCss()

        const mountPill = (slot) => {
          ctx.slots.inject(slot, () => ctx.slots.register({
            name: slot,
            id: 'dsh-go-usage-meter-pill',
            order: 6,
            inject: (sessionId) => ({ sessionId }),
          }, Pill))
        }
        try {
          mountPill('conversation.input.right')
        } catch (error) {
          console.error('[dsh-go-usage-meter] input.right slot failed:', error)
          try { mountPill('conversation.composer.dock') } catch (fallbackError) {
            console.error('[dsh-go-usage-meter] composer.dock slot failed:', fallbackError)
          }
        }

        try {
          ctx.slots.inject('settings.section', () => ctx.slots.register({
            name: 'settings.section',
            id: 'dsh-go-usage-meter',
            order: 62,
            label: () => t('模型用量与余额', 'Usage & balance'),
            inject: () => ({}),
          }, SettingsCard))
        } catch (error) {
          console.error('[dsh-go-usage-meter] settings.section slot failed:', error)
        }
      },
    }
  },
})
