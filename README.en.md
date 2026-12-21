# dsh-go-usage-meter · Model Usage

**Author: YOUNG-FELIX** · [中文](README.md)

A model usage and spend plugin for both the **dsh-go mobile app** and **DSH Desktop**: it shows each provider's remaining balance as a strip above the input box, and opens a full usage and spend panel on click.

## Screenshots

Usage panel (provider balances and today's usage):

![Usage panel](assets/usage-panel.svg)

Spend page (money and credits, donut share chart):

![Spend](assets/spend.svg)

Calendar heatmap (per-day usage detail):

![Calendar](assets/calendar.svg)

Balance strip above the input box:

![Strip](assets/strip.svg)

## Features

**Strip (above the input box)**
- Remaining balances per provider: DeepSeek (money), Doubao (percentage), WorkBuddy / Trae / Qoder (credits), MiniMax Code / ZCode (credits / quota), CodeArts (credits)
- "Current only" mode shows the active provider with last-turn and today totals
- "All" mode pins the active provider first, the rest sorted by urgency
- Animated decrement after each turn

**Panel**
- **Usage**: one card per provider with account detail; money / credits / percentage shown per billing type; peak/off-peak progress bar
- **Spend**: money and credits listed separately; today / this month / total; charts (last 7 days, monthly view); grouped by model and provider
- **Config**: display scope, sorting, unavailable items, strip level — segmented switches that apply immediately
- **Add provider**: presets (DeepSeek / OpenRouter / SiliconFlow / Volcano Ark / Moonshot / Zhipu) or fully custom balance endpoints

## Data sources

Balances are queried by the plugin itself over HTTP; usage and spend come from its own ledger hooked into the host `llm/stream`, priced with a built-in official price table. Money and credits are kept in separate ledgers. Without bridge plugins or logged-in accounts it does not crash: failed providers return placeholders.

## Install

```sh
dsh plugin --profile web add dsh-go-usage-meter
```

## Requirements

- dsh-go mobile app or DSH Desktop
- Node 24+ (bundled with the engine)
- No third-party npm dependencies

## License

MIT
