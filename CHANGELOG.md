# Changelog

## 0.24.1 - 2026-12-31

细节与交互打磨：

- **文案去歧义**：Web 与原生界面的主卡副标题、折叠明细、底部胶囊及积分账本统一将「总 xxx」改为「总花费 xxx」，不再与余额/总额混淆。
- **去除 Web 卡片底部绿线**：移除供应商行下方无标签的 2px 进度条，列表更简洁。
- **原生优惠时段改回水平进度条**：将 `progress` 由 `shape: "ring"` 改为 `shape: "bar"`，直观展示时段进度与说明。
- **原生顶部三格与状态栏优化**：明确标注折线为「近7日走势」，优化顶栏状态与刷新按钮排版。
- **「其他 N 家」汇总补全**：当折叠项金额与积分余量均为 0 但含免费通道模型时，补充展示已连接模型数（如 `0 积分 · 26 模型`）。

## 0.24.0 - 2026-12-31

架构优化、准确度全面修复、实时刷新反馈与原生/Web UI 升级版。

### 修复（准确度与稳定性）

- **修复自定义 LLM 供应商全员 HTTP 401**：重写 `.credentials.yaml` 解析（`parseCredentialsRefs`），正确剥离流式 YAML 的尾逗号与引号并补齐环境变量兜底。
- **修复 `trae-ofm` / `workbuddy-optimize` 匹配与计费错位**：`normalizeProviderId()` 改为优先精确匹配实时供应商 ID，不再将 `trae-ofm` 误截断为 `trae`；同步更新 `KNOWN`、`CREDIT_LABEL`、`CREDIT_SHORT` 与账本展示名称。
- **修复启动竞态丢频道供应商**：延迟防抖预热（等待 `llm` / `accountPool` / `connection` 注入）并在连接服务未就绪前保留磁盘缓存中的频道包供应商。
- **修复 `providerTokensOf` 自定义供应商前缀撞车**：`custom-nacho` 与 `custom-agnes` 不再因共同前缀 `custom` 互相串数。
- **修复 `dayDetail` 金额口径与遗漏积分**：日明细统一改用逐条重算 `dayMoneyOf()`，并新增当日积分行。
- **修复 Web 端与原生端隐藏不可用供应商不生效**：统一接入 `visibleResultsFor()`，配置页保留全量列表便于排查。
- **修复 Web 花费页左翻页箭头方向错误**：左箭头图标旋转 180°。
- **清理源码字面 NUL 字节**：改用 `\u0000` 转义，避免文本工具/编辑器误判为二进制文件。

### 新增与优化（实时同步与架构效率）

- **每轮对话结束后自动实时更新**：同时接入 NA v1.5 `ctx.dshGo.onEvent('turn.completed')`、`session/event` `turn/end` 与 `llm/stream` 流结束监听；每轮结束 1.5 秒后强制拉取最新余额并结算「上轮消耗」，积分制上游若存在扣费延迟将在 5 秒后自动补查一次；手机端同时支持 `app.foreground` 切回前台静默同步。
- **可配置定时自动刷新**：新增 1 / 3 / 5 / 10 分钟定时同步配置（默认 3 分钟），将旧版 4 个独立 60 秒轮询定时器重构为单一全局调度器 + Pub/Sub 推送总线。
- **状态读写性能优化**：为 `state.json` 增加 `mtime+size` 内存缓存、`beginStateBatch/endStateBatch` 批处理与原子 `tmp+rename` 写盘，将每次刷新的磁盘 I/O 从 30+ 次同步读 / 10 次写降至单次落盘。
- **凭据缓存与去重请求**：`.credentials.yaml` 解析结果增加 mtime+TTL 缓存；移除 `llm-providers` 重复的 `/dashboard/billing/subscription` 探测请求。

### UI 与交互升级（DSH Go 原生 View v2 + Web）

- **刷新按钮旋转加载与反馈**：
  - 原生端 `actions.refresh` 改用协议延后 `pending` 效果（原生加载态 + 完成后 Toast 与上次刷新时钟）。
  - Web 端刷新按钮增加旋转动画（最少 450ms 可见转动 + 防连点禁用 + 绿色 `✓ 已刷新` 提示 + `HH:mm:ss` 上次刷新时钟）。
- **彻底消灭空白折叠胶囊**：原生与 Web 端均严格按实际供应商数量渲染卡片，无多余供应商时不渲染「其他」折叠胶囊。
- **「其他 N 家」折叠摘要统计**：原生与 Web 端共享 `summarizeOthers()`，折叠状态下直接显示汇总金额与总积分（如 `其他 4 家 · ¥12.5 · 150 积分`），点击展开查看各家具体余额与今日/累计明细。
- **DSH Go 原生 View v2 现代重构**：引入 `accent: "app"`、`style.card: "surface"` 分区卡片、`metric.trend` 7 天迷你趋势折线、`progress` 环形优惠时段仪表盘、顶部实时状态栏与 `emptyState` 空态提示。
- **Web 端卡片进度条与自适应轮询**：为带总额的供应商增加细粒度 2px 余量进度条；面板展开时 3 秒刷新、收起降频至 10 秒、页面隐藏暂停轮询。

## 0.23.9 - 2026-12-21

- fix: 删除回环 HTTP 自签 cookie 兜底，只走进程内 RPC，避免宿主把每次签名当新浏览器登录写凭据广播导致刷新风暴（issue #2）

## 0.23.8 - 2026-12-13

- fix(meta): 放宽 engines.dsh 上界到 <0.4.0-0，兼容 dsh 0.3.0-rc.1（此前 <0.3.0-0 会让插件在 0.3.0 系宿主下被整包跳过）


## 0.23.7 - 2026-12-10

纯修复版。本文件按《dsh-go 插件开发规范》于本版补建，此前版本未留条目。

### 修复

- **Trae 读取器真正接入采集路径**：`lib/trae.js` 此前从未被调用，Trae 只剩原生枚举的
  一条 token 行、被注册表钉死的积分单位渲染成红色「0 积分」。现已接进 fetchAll；
  同时原生枚举跳过 trae，formatValue 对「单位被钉死但结果只有 token 形态」的结果
  按 token 显示——「没查到」在任何单位分支下都不再被格式化成 0 余额。
- **金额口径统一**：今日/本月/累计金额全插件只留一套算法（按条目重算：
  costUsd × 当前汇率，只认金额制供应商）。costStats、moneyTotals、usageTotals、
  chartData（7d/月/全部三分支）、providerCostToday/Total 全部改用同一实现；
  此前日级 costCny 历史值与逐条重算并存，面板与 Web 能差出两倍以上。
- **collector 漏计**：`llm/stream` 的 usage 块改为聚合到流结束取最后一块
  （累计快照语义，见 `collector.noteStreamUsage`），不再只记第一块。
- **积分双计**：creditSpent 的裸键与分键（`provider\0账号`）改互斥口径——同日有
  分键只认分键，裸键只在纯历史日子计数（现行写入只写分键，裸键是旧版切键时期的
  历史值，相加实测可达真实值的 2.11 倍）。creditSpentToday/Total、usageTotals、
  chartData 同步此口径。
- **币种与合并**：llm-providers 不再默认 CNY——读不到币种标未知、显示不带 ¥；
  同 host 合并只许同币种相加，多币种不给合计（废弃「币种取第一家」）。
- **豆包单位统一**：index.js 的 CREDIT_BASE 移除豆包（配额制），与 registry 的
  quota 口径一致，不再把百分比当积分消耗算。
- **轮询放大**：fetchAll 内 llm 池只查一次（原生枚举复用同一份结果）；strip /
  面板 / 回合尾注三个 60 秒定时器改走单飞 + 45 秒 TTL 的共享采集，
  总轮询量回到 1 倍（结算与手动刷新仍直查）。
- **「没装」判定结构化**：读取器失败结果带 `status: 'absent' | 'error'`，
  isAbsentResult 优先看结构化字段，文案匹配只作旧读取器兼容回退；
  CodeArts「有账号却全查失败」等真故障不再被文案误判吞掉。
- **panel 调试日志脱敏**：用户手填的 token/key 落盘前脱敏（只留尾 4 位），
  headers/body 字段事件整串按凭据处理。
- **panel 第 4 张卡展开**：toggleSlot 槽位上限由写死的 2 改为 3（视图实有 v0–v3 四槽）。
- **panel 死数据清理**：删掉 v2 视图从不绑定的 v1 遗留键（spendInfo*、donut*、
  daySeries、tokenSummary、modelText/Rows、doubao*/workbuddy*/trae* 单家键等），
  其中 spendInfo 每轮要为四家各跑一遍状态读取，一并删除其计算函数。

### 变更

- **下架腾讯混元预设模板**：其余额接口要求 TC3 签名，自定义供应商的静态
  headers/body 模板表达不了，原预设按构造必失败（panel 与 Web 两处同步下架）。

### 新增

- `scripts/smoke.mjs` 离线冒烟测试（`npm test`）：覆盖 Trae 无数据不显示 0、
  金额三处口径一致、积分裸键/分键互斥、collector 多块 usage 聚合、
  未知币种不标 ¥、调试日志脱敏、空环境离线 import。
