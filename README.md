# dsh-go-usage-meter · 模型用量

**作者：YOUNG-FELIX** · [English](README.en.md)

模型用量与花费插件，同时支持 **dsh-go 手机 App** 与 **DSH 桌面端**：在输入框上方显示各家供应商的剩余额度胶囊，点开是完整的用量与花费面板。

## 截图

用量面板（各供应商余额与今日用量）：

![用量面板](assets/usage-panel.png)

花费页（金额与积分、环状占比图）：

![花费](assets/spend.png)

日历热力图（按日查看用量明细）：

![日历](assets/calendar.png)

输入框上方胶囊条：

![胶囊条](assets/strip.png)

---

## 它能做什么

**胶囊（输入框上方一行）**
- 显示当前各家供应商余额：DeepSeek 官方（金额）、豆包（百分比）、WorkBuddy / Trae / Qoder（积分）、**MiniMax Code / ZCode（经 our-free-model 频道包登录的账号，积分 / 额度）**、**CodeArts（华为云，积分）**
- 「仅当前」模式只显示正在用的那家，后面跟 `上轮-4` 和 `今日 615`
- 「全部」模式当前使用的供应商固定排最前，其余按剩余量紧急度排
- 一轮跑完有数字递减动画（`-xx` 出现后消失）

**面板（对话详情页「插件」页签 / 全部功能）**
- **用量**：四家供应商各自一张细框卡片，点击展开账号明细；金额 / 积分 / 百分比按各家计费方式分别显示；底部是峰谷时段进度条
- **花费**：金额与积分分列；今日 / 本月 / 累计；柱状图（最近 7 天，可切按月、左右翻月）；按模型分组、组内按供应商列出各自的钱或积分；本会话花费分金额 / 积分
- **配置**：显示范围、排序、不可用项、胶囊档位，都是点一下即生效的分段切换
- **添加供应商**：预设模板（DeepSeek / OpenRouter / 硅基流动 / 火山方舟 / 月之暗面 / 智谱）或全部手填，可自定义余额接口

## 数据来源（重要）

**余额**：插件自己发 HTTP 请求查询，不依赖任何账本插件。
- DeepSeek 官方：读 `$DSH_HOME/doubao-accounts.json` 等凭据文件
- WorkBuddy：读 `$DSH_HOME/workbuddy-vault/cn/*.json`
- Trae：读 `$DSH_HOME/.trae-auth.cn.json`。accessToken 只有 30 天，过期后会用
  refreshToken 自动换新（见 `lib/trae.js`）：先试按 edition 记录的 ClientID，再试
  另一个 —— SOLO 版和桌面版共用同一个端点但**只认各自的 ClientID**（用错就是
  `10101 refresh token is not matched to the client`）。换来的 refreshToken 会
  **轮换**，所以刷新成功后立刻原子写回凭据文件（临时文件 + rename），否则第二次
  刷新就是 `20101 refresh token is invalid`。写回前会比对文件里的 refreshToken
  是否仍是我们用过的那个，被别的进程抢先刷新就放弃本次写入。
- 豆包：复用 `dsh-connect-doubao` 的 quota 模块
- 自定义供应商：按你填的 URL / headers / 取值路径查询
- 频道账号（`$DSH_HOME/channel-pack/state.json`）：MiniMax / ZCode 这类经
  our-free-model 频道包登录的账号，积分走各家私有账单接口直查，凭据从
  `$DSH_HOME/.credentials.yaml` 的 `refs:` 段取。详见 `lib/channel-pack.js`
- CodeArts（`$DSH_HOME/.codearts-accounts.json`）：账号由 dsh-codearts 插件持有，
  凭证是华为云 AK/SK + STS security_token，接口要叠 `SDK-HMAC-SHA256` 签名
  （只带 `x-auth-token` 会被 APIG 拒）。主口径走
  `snap-access.cn-north-4.myhuaweicloud.com/snap-manager/v1/statistics/plugin`
  的 `usageTotalPackageCredit`；token 额度另走
  `opengw.developer.huaweicloud.com/api/v1/user/tokens/balance`（失败只是缺席）。
  只读现有凭证、不刷新 token、不写文件。详见 `lib/codearts.js`

**用量与花费**：插件**自建账本**，不依赖 `dsh-cost-meter`。
- 挂宿主 `llm/stream` 钩子，捕获每次模型调用的 token 用量
- 内置官方价格表（DeepSeek 各型号，含峰谷两档）折算金额
- 账本落在 `$DSH_HOME/dsh-go/dsh-go-usage-meter.ledger.json`
- 状态（上轮花费、积分快照）落在 `$DSH_HOME/dsh-go/dsh-go-usage-meter.state.json`
- 钱记钱、积分记积分，两套账严格分开；上轮花费按会话隔离、不过期，下一轮消耗自然覆盖

**没有桥接插件 / 没登录账号会怎样**：不会崩溃。所有查询都有 try/catch 兜底，失败的供应商返回占位；默认设置「隐藏不可用项」下不显示，改成「显示」后占位成 `DS--` 这样的形式。花费页无数据时显示 ¥0.00 和空图表。

## 安装

```sh
# 把 dsh-go-usage-meter 目录放到主机的 dsh-go 插件目录
cp -r dsh-go-usage-meter "$DSH_HOME/dsh-go/plugins/"
# 安装（手机本机引擎用的 profile 是 web）
dsh plugin --profile web add "$DSH_HOME/dsh-go/plugins/dsh-go-usage-meter"
```

改了 `lib/` 里的代码后，需要在 App「引擎」页**重启引擎**才生效。

胶囊座位要生效，需要在 `$DSH_HOME/dsh-go/ui.json` 里给插件一个座位：

```json
{
  "version": 1,
  "plugins": {
    "seats": {
      "dsh-go.panel": { "dsh-go-usage-meter": "native" }
    }
  }
}
```

## 环境要求

- dsh-go 手机 App（带 dshGoBridge 0.4.0 / view-v2）
- Node 24+（引擎内置）
- 只依赖 Node 内置模块，无第三方 npm 依赖
- 引擎需要允许插件挂 `llm/stream` 钩子

## 自检

```sh
node "$DSH_HOME/skills/dsh-go-plugin/kit/bin/check.mjs" ./dsh-go-usage-meter --load
# 期望：错误 0
```

---

## 脱敏说明（分发版）

本包是**可公开分发**的脱敏版本：

- 不含任何真实凭据、Token、账号、Cookie、手机号
- 不含任何真实会话 ID、账本数据、state 状态、日志、调试记录
- 所有本机路径都改为 `homedir()` 动态拼接，不写死 `/root/...`
- 预设模板里的 `{{API_KEY}}` 是占位符，不是密钥
- 运行产生的数据（账本 / state / 日志）都留在 `$DSH_HOME/dsh-go/` 下，**不随插件目录分发**

安装者需要自行登录各家账号，或按需配置自定义供应商。

## 2026-11-12 改造记录（动态供应商 / 单位分类 / 显示）

- **动态供应商注册**：新增 `lib/registry.js`，把原来散在 `index.js` / `panel.js` /
  `cost.js` / `price.js` 里写死的「四家」统一成一张可扩展注册表。内置四家给
  默认值，自定义项（`custom:*`）与运行时结果自动并入，用户可在
  `~/.dsh/dsh-go/dsh-go-usage-meter.registry.json` 覆盖
  `label / short / unit / order / pinned`。
- **胶囊 / 面板顺序**：DS 官方 `pinned` 固定第一；其余按**剩余量**降序取前两个
  显示；再往后的全部折叠成「其他 +N」（面板里是 `collapsible` 动态 list）。
  查不到数据的供应商一律沉底、标「Token」，不误算钱或积分。
- **名称加大加粗**：面板「用量」页顶部 3 个供应商槽位、以及「按模型」5 个槽位，
  名称用 v2 `size:title / weight:bold`；槽位固定、值走绑定（符合静态视图约束）。
- **单位严格分家**：`unitOf` 分为 `money`(¥) / `credit`(积分) / `quota`(配额%) /
  `token`(拿不到钱或积分时只报 token)。`isMoneyProvider` / `CREDIT_UNIT_PROVIDERS`
  全部改读 registry 口径，不再写死三家。按模型分组每行按供应商单位显示：
  `DeepSeek·¥5.98` / `WorkBuddy·93 积分` / `qodercn·2954204 token`。
- **历史错账修正**：旧版把 qodercn / 本地 / 自定义等非金额制供应商的 token
  也折算成了人民币。`fixLegacyMoneyMixup()` 启动时一次性把这些 `costCny`
  清零并重算每天总额（`moneyFixV2` 标记同步落盘，幂等）。本机实测本月从
  ¥11.92 修正为 ¥5.98（只剩真实 DeepSeek 花费）。
- **动态供应商数据**：`index.js` 的 `paint()` 额外 emit `v0*/v1*/v2*`（大号槽位）、
  `vendorsOthers`（折叠 list）、`m0*..m4*`（按模型），`panel.js` 视图与 defaults
  已配套。原四张账号明细卡保留，不破坏已验证的花费/账号逻辑。
- 自检：全部 lib 文件 `node --check` 语法通过；`npm test`（`scripts/smoke.mjs`，
  离线、不打真实上游）覆盖：Trae 无数据不显示 0、金额三处口径一致、collector
  多块 usage 聚合、未知币种不标 ¥、调试日志脱敏。改 `lib/` 后需在 App「引擎」页
  **重启引擎**生效。

## 已知限制

- 胶囊文字硬上限 24 字，超出会被截断，末尾用 `…`
- 积分消耗靠「余额快照差值」计算，精度受 60 秒查询频率限制
- 金额是按官方价目表折算的**应花金额**，不是官方账单的实扣
- 生成过程中 App 自带活动条会占掉那一行，胶囊可能被顶掉；插件侧无法抢占
- dsh-connect-doubao 的 quota 模块文件名带版本 hash，升级后可能变化，届时豆包查询会静默失败（不影响其他供应商）

---

**作者：YOUNG-FELIX**

## 汇率

面板上的人民币金额 = 官方美元价目表 × 汇率。汇率不再是常量：
`$DSH_HOME/dsh-go/dsh-go-usage-meter.registry.json` 里加一行即可覆盖，改完立即生效（不用重启）：

```json
{ "usdToCny": 7.1 }
```

默认 7.1；越界（<4 或 >9）会被忽略。账本每条都存了美元金额 `costUsd`，
换汇率后历史金额会按新汇率重算，不会把旧数字和新汇率乘两次。

## 供应商清单是动态的（v0.14.0 起）

以前这里有一张写死的供应商表：读不到就整家跳过，于是 freemodel 里新登录的账号
在面板上完全不出现；反过来没装、没登录的供应商（豆包）却一直挂着一行「不可用」。

现在全部改成「问宿主」：

| 要什么 | 从哪来 | 为什么 |
| --- | --- | --- |
| 有哪些供应商 | `ctx.inject(['accountPool'])` → `listAllAccounts()`，退回读 `settings-legacy.yaml` / `channel-pack/state.json` | 账号池是 our-free-model 自己 provide 的，它知道所有登录过的频道账号；没账号的供应商自然不会出现 |
| 余额是多少 | 宿主自己的 `credits.balances` RPC（trae/minimax/zcode/qoder/lobsterai/cline/loomy/raccoon/gemini/opencode 全部已实现） | 上游加一家供应商，这里自动就有，不用再写一段 HTTP |
| 怎么调 RPC | 只走进程内 `connection.fetchRoutes.get('/api/channel-pack').fetch(...)`；没有路由就不查 | 进程内那条路不做 peer 鉴权，零 cookie；HTTP 那条只作兜底 |
| 显示名叫什么 | `llm.listProviders()`；问不到就用 provider id | 不再维护「id → 中文名」表 |
| 单位（钱/积分/配额/token） | `unitOf()`：账号自带 `unit` → 读取器声明 `kind` → 形态推断 | 写死单位会把「余额只有一个总数」的 MiniMax 误判成 token、把 ZCode 免费号渲染成红色 0 |

`account.list` 不传 provider 会返回 0 条（`AccountPool.listAccounts` 内部是
`filter(a => a.provider === provider)`），所以发现阶段走 `listAllAccounts()`，
再用 `credits.balances {provider}` 逐个查。

「没装 / 没登录」的判定不看 id 白名单，看**失败原因本身**（`isAbsentResult`）：
只有「未安装」「插件未安装」「没有可用账号」「还没有登录态」这类才整条丢弃；
超时、接口 500、字段缺失要留着 —— 那是真故障，用户需要看到。
