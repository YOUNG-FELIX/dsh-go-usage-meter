# Changelog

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
