<div align="center">

<img src="./public/images/logo.png" alt="Quant.AI Logo" width="84" />

# Quant.AI

**Deterministic Dual-Engine Crypto Quant + Binance TradFi US Equity Perpetuals + Optional Portfolio AI / Scanner + AI Config Copilot + Exchange-Native Risk Controls**

[![Node.js](https://img.shields.io/badge/Node.js-%E2%89%A520.19-339933?logo=node.js&logoColor=white)](https://nodejs.org)
[![TypeScript](https://img.shields.io/badge/TypeScript-Strict-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org)
[![Hono](https://img.shields.io/badge/Web-Hono-E36002)](https://hono.dev)
[![LibSQL](https://img.shields.io/badge/Database-LibSQL%20%2F%20SQLite-003B57?logo=sqlite&logoColor=white)](https://turso.tech/libsql)
[![Exchanges](https://img.shields.io/badge/Exchanges-Binance%20%7C%20OKX%20%7C%20Gate.io-F0B90B)](https://github.com/ccxt/ccxt)
[![License](https://img.shields.io/badge/License-AGPL--3.0-blue.svg)](./LICENSE)

[简体中文](./README.md) | **English** | [日本語](./README_JA.md) | [한국어](./README_KO.md)

</div>

> [!WARNING]
> **Simulation testing only. We do not recommend connecting a live account.** Validation was limited to offline and simulated environments. No strategy orders filled through normal matching during the simulation, and protective orders were not verified with an open position. Use separate testnet keys and a separate database.
>
> - Default drawdown compares equity with its historical peak without adjusting for net transfers. A transfer out can look like a loss and block entries or trigger forced closure. The optional Binance native USDT mode assumes a fixed starting principal.
> - The startup check does not fully reconcile regular open orders or conditional orders. Check both lists at the exchange even if startup succeeds.
> - The quant daily loss limit covers selected strategies. It can omit losses from manual GTX orders and other channels. Reconcile account-wide P&L separately.

<div align="center">

<img src="./docs/images/01-dashboard.png" alt="Quant.AI Dark HUD Dashboard Overview" width="100%" />

</div>

## Before upgrading to 1.2

Back up the database and configuration together. Check [legacy balances](docs/ACCOUNT_HISTORY_BASELINE_ZH.md) before connecting. An old 1000 peak against 600 equity still implies a 40% drawdown. Omit `INITIAL_BALANCE` unless you know the opening equity. Only an empty ledger accepts a positive seed. Missing unrealized P&L is now nullable. [Position budgets](docs/v1.2-position-budget.md) require verified USDT exposure on all three venues. WebSocket subscriptions require matching acknowledgements.

Rehearse initialization on an isolated copy without credentials. To roll back, stop writes, restore the previous code, configuration and matching database, then reconcile orders and protection before restarting. Use separate testnet keys and storage. Simulated orders can still execute. See the [migration guide in Chinese](docs/UPGRADE_1_2_ZH.md).

If Binance retains the previous stop, a tighter target may still be pending. Check the trigger price and final order status in the [stop troubleshooting guide](docs/NATIVE_STOP_TROUBLESHOOTING.md). A position halt can escalate to account-wide risk reduction. Manually reconcile any remaining exposure of uncertain [ownership](docs/AUTOMATIC_CLOSE_OWNERSHIP.md). Both guides are in Chinese.

---

> **Origin & Attribution**
> This project was originally derived from **[195440/nof1.ai](https://github.com/195440/nof1.ai)**. Sincere thanks to the original author and open-source community.
> Building upon the initial codebase, this repository has been extensively refactored—shifting from a pure LLM-loop prototype to a **deterministic dual-engine quantitative system (zero LLM token cost 24×7), Binance TradFi US Equity Perpetuals engine, optional Portfolio AI / market scanner, AI Config Copilot, exchange-native hard stop-loss protection, and a code-aligned backtesting lab**, released under the **[AGPL-3.0](./LICENSE)** license.

---

## Table of Contents

- [Core Features](#core-features)
- [Screenshots & Highlights](#screenshots--highlights)
- [System Architecture](#system-architecture)
- [Supported Exchanges & Tech Stack](#supported-exchanges--tech-stack)
- [Quick Start](#quick-start)
- [Configuration Overview](#configuration-overview)
- [Deployment (PM2)](#deployment-pm2)
- [Common Commands & Testing](#common-commands--testing)
- [Project Structure](#project-structure)
- [Security & Risk Disclaimer](#security--risk-disclaimer)
- [License & Acknowledgments](#license--acknowledgments)

---

## Core Features

### 1. Deterministic Dual-Engine Quant Core (Zero LLM Cost, 24×7 Autonomous)
- **15m Multi-Strategy Quant Engine (Short-Term Range Reversion)**
  - Low hourly ADX range regime filtering, 15m RSI(14)/RSI(7) extreme reversal detection, 2-hour minimum overshoot filter, and BTC 1h waterfall cascade guard;
  - Supports **passive Post-Only Maker (GTX) limit entries** with automatic timeout cancellation to minimize fees and slippage;
  - Supports **Pure Exit** (fixed ATR target / hard stop / time-stop) and per-symbol post-SL cooldowns to avoid premature trailing-stop truncation.
- **4H Mid-Term Trend Engine (EMA20 GTX Pullback)**
  - Evaluates closed 4H candles for EMA20/50/100/200 trend alignment + ADX / Efficiency Ratio (ER) + BTC 4H macro trend filter;
  - Places Post-Only (GTX) limit orders anchored at 4H EMA20 with 2.5×ATR hard stop-loss and 12h TTL expiration;
  - Built-in **`+2.0R` 50% partial take-profit + fee-buffered breakeven tightening + automatic exchange-native stop sync + `4.0R` runner target + 168h max holding time**, plus an optional **BTC + symbol 4H resonance reversal exit**.

### 2. Binance TradFi US Equity Perpetuals Engine
- **Strict Isolation & Budget Governance**: Dedicated Binance US Equity USDT perpetual universe (`NVDA / TSLA / AAPL / MSFT / META / COIN`, etc.) with isolated capital budgets, concurrency caps, daily loss circuit breakers, and sector concentration guards;
- **Intraday Strategies + Route A Pre-Market Gate**: Includes `15m pullback / breakout` and Regular-Session **ORB 30m Opening Range Breakout** (with `15:45 ET` EOD close and weekend guard), paired with a `SPY / QQQ` benchmark trend & optional AI event gate to control direction and sizing;
- **Execution & Protection Closed Loop**: Post-Only (GTX) resting orders, adaptive protected IOC, single unfilled retry, post-fill native stop re-anchoring, `-4130` stop conflict recovery, exchange stop reconciliation, and breakeven tightening.

### 3. Portfolio AI and Market Scanning
- Portfolio reviews can run on a schedule, on scanner events, or on both. Shadow mode records plans. Execution mode checks risk limits before submitting orders and can use optional post-only GTX orders.
- **Market Signal Scanner**: Unified global **Whitelist / Blacklist** governance; blacklist mode features **liquidity-first weighted discovery rankings** (50% volume / 20% gainers / 20% losers / 10% liquid new listings), automatic stablecoin exclusion, sideways core-anchor retention, and 5% boundary hysteresis.

### 4. Intelligent Backtest · AI Quant Lab (Crypto + Scanner + US Equity)
- Reuses the exact production 15m / 4H crypto engines and US Equity perpetual strategy engines on historical candles with local disk caching;
- Pessimistic intra-bar execution (stop-loss checked before take-profit), GTX vs market execution comparison, round-trip fee & slippage modeling, and multi-fold walk-forward validation;
- Includes scanner funnel replay, optional read-only AI diagnosis, saved backtest history, and diff-preview parameter application with robustness guards.

### 5. Quick Setup, Config Health Check, Rollback Snapshots & AI Config Copilot
- **5 Task-Oriented Config Groups + Global Search**: Reorganized sidebar (`Quick Control / Trading & Risk Core / AI & Extended Markets / Scanner & Research / System & Alerts`) with cross-tab live search and `Unsaved / Pending` filters;
- **Presets, Deterministic Health Check & Rollback**: 4 scoped scenario presets (`Defensive / Steady Dual-Quant / Balanced Multi-Engine / Range Chop Shield`), zero-LLM conflict & capital-drift diagnostics, and automatic pre-apply snapshots with one-click rollback;
- **AI Config Copilot (Reuses Active Model, Read-Only Drafting)**: Supports `Smart Patch Draft / Deep AI Audit / Semantic Parameter Finder` with strict field allowlists, risk tagging, diff preview, and verbatim confirmation phrases for risk-loosening edits.

### 6. Multi-Layer Risk Governance & Multi-Channel Operations Control Room
- **Exchange-native stops** can be verified, recreated and adjusted. Check the order receipt and protection status separately.
- **Position ownership** determines which strategy may manage a position across 4H, 15m, US Equity Perp, Portfolio AI, legacy AI, and standalone scanner trading. Account limits apply across all engines.
- **Unified Risk Sizing & Capital Scaling**: Caps entries by live equity risk % and strategy budgets with full downsizing audits, plus one-click capital scaling with anti-false-halt guards;
- **Operations Diagnostics Control Room & Audited Recovery**: Tracks all-channel health and 7d closed-loop performance (Portfolio AI, 15m Quant, 4H Trend, US Equity Perp, Scanner Bridge), event-loop p95 latency & memory telemetry, cross-asset per-position native stop coverage, and audited manual halt recovery for verified-protected positions;
- **Account & Macro Guardrails**: Account equity floor stop, cumulative max loss cap, 3-tier drawdown protection, consecutive-loss circuit breaker, macro economic calendar windows (FOMC / CPI / NFP / PCE), and per-symbol execution locks.

### 7. Responsive Dark HUD Web Dashboard (Bilingual EN / ZH)
- Designed for **Desktop, Foldable, and Mobile** viewports with prioritized top navigation (full labels on PC, compact labels on small screens) and instant EN/ZH language switching;
- Password/session/Google auth, read-only edit lock, secondary confirmation for sensitive actions, and Telegram / Webhook / Bark notifications.

---

## Screenshots & Highlights

> All screenshots below are captured directly from the real Quant.AI web console rendered with sanitized demo data (no live account or personal data included).

### 1. Dark HUD Trading Overview
![Dashboard Overview](./docs/images/01-dashboard.png)

- **Unified Risk & Equity Visibility**: Prioritized top navigation (`Dashboard / Positions / US Equity / Quant / Scanner`), live market ticker bar, operational safety status badge, wallet balance & real-time equity curve, unrealized PnL, drawdown tracking, and a live US Equity Perpetuals summary widget.
- **Clear Mode Transparency**: Top-right badges display the active engine profile and optional pipeline state at a glance.

### 2. Positions, Open Orders & Interactive K-Line Protection Levels
![Portfolio and K-Line](./docs/images/02-portfolio-kline.png)

- **Real-Time Portfolio Management**: Consolidates active positions (margin, portfolio ROE, leverage, strategy attribution) alongside resting GTX limit orders and exchange-native stop orders.
- **On-Chart Protection Overlay**: Powered by Lightweight Charts, automatically overlaying entry price, partial take-profit markers, resting limit orders, and native stop levels directly on the candlestick chart.

### 3. Deterministic Dual-Engine Quant Center (15m + 4H)
![Dual-Engine Quant Center](./docs/images/03-quant-dual-engine.png)

- **Zero LLM Cost, 24×7 Autonomous**: Runs the 15m short-term range-reversion engine and the 4H mid-term EMA20 GTX trend engine independently without relying on the scanner or LLM loops.
- **Full 4H Structural Telemetry**: Shows the BTC 4H macro bias filter, concurrency & risk caps, `+2.0R` 50% partial TP + breakeven / `4.0R` runner rules, plus per-symbol ADX, Efficiency Ratio (ER), EMA20 distance, and decision reasoning.

### 4. Intelligent Backtest · AI Quant Lab
![Intelligent Backtest Lab](./docs/images/04-intelligent-backtest.png)

- **Same Engine as Production**: Replays historical 15m/1H cached candles through the exact live strategy code using pessimistic stop-loss-first intra-bar fills.
- **Multi-Fold Walk-Forward & Overfitting Review**: Breaks down net PnL, Profit Factor, Calmar ratio, max drawdown, long/short attribution, bull/range/bear fold consistency, per-symbol contribution, and optional read-only LLM overfitting diagnosis with guarded one-click apply.

### 5. Market Signal Scanner & Liquidity-First Discovery
![Market Signal Scanner](./docs/images/05-market-scanner.png)

- Standalone scanner trading and the AI loop share one primary mode. Hybrid AI reuses the scanner pipeline for candidates. The independent 15m and 4H engines retain control of their positions.
- **Graded Signal Stream**: Displays S/A/B graded signals with score, trigger price, direction, and exact triggered filter breakdown backed by liquidity-first weighted symbol discovery.

### 6. One-Click Capital Scaling & Account Risk Guardrails
![One-Click Capital Scaling](./docs/images/06-capital-scaling-risk.png)

- **Effortless Re-Calibration After Deposits/Withdrawals**: Reads live exchange equity, detects drift against the current 15m budget tier, and previews proportional updates across 7 quant budget parameters + 2 account-level risk floors (while the 4H engine scales automatically by live equity percentage).
- **Anti-False-Halt Guard**: Validates safe headroom above account stop-loss lines before atomically applying changes.

### 7. Transparent AI Decision Audit Trail (Optional)
![AI Decision Audit](./docs/images/07-ai-decisions.png)

- Each portfolio review shows its trigger, candidate budgets, protected positions, pending orders and execution receipts. The screenshot uses synthetic data in shadow mode.
- **Strict Ownership Isolation**: AI has read-only awareness of deterministic 15m/4H quant positions and is prevented by the unified ownership matrix from closing or altering quant stops.

### 8. Scanner replay and parameter comparison

![Demo replay comparing candidate counts at each stage with minimum grades A and B](./docs/images/08-scanner-replay.png)

Open **Intelligent Backtest → Scanner Replay** and choose historical candles or captured snapshots. Compare grade, cooldown, liquidity and bridge decisions, then check the holdout results. The example uses synthetic signals. Candidate counts do not measure fills.

Rule replay needs no model. Optional AI diagnosis and proposals require the shared research switch and may incur fees. Minimize the progress dialog to work in the background. Review the current and proposed values before explicitly confirming any change to system settings.

[Portfolio and scanner guide](./docs/portfolio-scanner.md#english) · [Operational Review & Safety Regression](./docs/OPERATIONAL_REVIEW.md)

### 9. Binance TradFi US Equity Perpetuals Workspace
![US Equity Perpetuals Workspace](./docs/images/09-us-equity-perp.png)

- **Pre-Market Gate × Intraday Strategies**: Displays live execution mode (`live / shadow`), decision mode, US Eastern session window, isolated USDT budget, `SPY / QQQ` benchmark momentum, and the Route A pre-market direction/sizing gate.
- **Chart, Orderbook & Protection Loop**: Interactive candlesticks with TP/SL overlays, index basis/funding/depth panel, GTX resting orders, adaptive protected IOC, and integrated US Equity portfolio backtesting.

### 10. Quick Setup, Config Health Check & AI Config Copilot
![Quick Setup & AI Config Copilot](./docs/images/10-quick-setup-copilot.png)

- **High-Frequency Controls & Scenario Presets**: Landing view for daily risk controls, 4 scoped scenario presets with diff previews, and a cross-tab search bar across all 5 configuration groups.
- **AI Config Copilot + Automatic Rollback**: Reuses the active primary model for read-only draft patches, deep audits, and semantic parameter lookup—enforcing deterministic validation, risk confirmation phrases, and automatic rollback snapshots.

### 11. Multi-Channel Operations Control Room & Protection Audit
![Multi-Channel Operations Diagnostics](./docs/images/11-ops-diagnostics.png)

- **Runtime Telemetry KPIs**: Consolidates build version, event-loop p95/peak latency, memory footprint, REST error rate, and native stop-loss coverage in one live view.
- **Channel Funnels & Cross-Asset Stop Verification**: Tracks 24h evaluation/fill/block funnels and 7d closed-loop metrics for Portfolio AI, 15m Quant, 4H Trend, US Equity Perp, and Scanner Bridge alongside per-position exchange stop verification.

---

## System Architecture

The primary mode selects standalone scanner trading or the AI loop. Hybrid mode sends scheduled and event requests to the same portfolio scheduler. Position reviews cannot open new positions. Optional controlled grade A review and periodic wait rechecks have separate switches. Rechecks require fresh market data and budget approval. The two quant engines run independently within shared account limits.

```mermaid
flowchart TD
    S["Shared scanner"] --> F["Filters, grades and deduplication"] --> B["Signal bridge and review gates"]
    B --> M["Standalone scanner trading"]
    B --> E["Eligible events"]
    E --> D["Shared scheduler and quotas"]
    P["Scheduled review"] --> D
    W["Periodic wait condition met"] --> D
    R["Position review without entry"] --> D
    D --> A["Portfolio plan and budget"]
    D --> L["Legacy AI loop"]
    A --> H["Shadow record"]
    A --> V["Execution checks"]
    M --> G["Account limits and ownership"]
    L --> G
    V --> G
    Q["Independent 15m and 4H engines"] --> G
    U_EQ["US Equity Perp Engine (TradFi)"] --> G
    G --> X["Exchange orders and protection"]
    X --> U["Diagnostics, audit records & dashboard"]
    H --> U
    C["Quick Setup / AI Config Copilot"] -.->|"Validated diff + snapshot"| G
```

Portfolio execution currently supports Binance only, with separate confirmations for testnet and live trading. Scanner replay runs separately. Only a confirmed application changes system settings.

---

## Supported Exchanges & Tech Stack

| Layer | Component | Notes |
| --- | --- | --- |
| **Exchanges** | **Binance USDT-M** · **OKX** · **Gate.io** | Testnet & Mainnet supported; Binance WS uses batched frame subscriptions to prevent `code=1008` rate limits with automatic REST fallback |
| **Runtime** | Node.js ≥ 20.19 · TypeScript (Strict) | Bundled via `tsdown` (`dist/index.js`) with gzip/brotli pre-compressed static assets |
| **Web & Charts** | Hono · Lightweight Charts · Chart.js | Zero-build dark HUD frontend |
| **AI Orchestration** | VoltAgent · Vercel AI SDK | Supports OpenRouter, DeepSeek, OpenAI, Anthropic, Gemini, etc. |
| **Database** | LibSQL (SQLite) | Single-file local persistence with scheduled process-data retention |

---

## Quick Start

### 1. Prerequisites
- **Node.js** `>= 20.19.0` (Node 20 LTS or 22 LTS recommended)
- **npm** `>= 10`
- Futures API credentials from Binance, OKX, or Gate.io (**always test on Testnet first**)

### 2. Install

```bash
git clone https://github.com/ls186/quant.ai.git
cd quant.ai
npm ci
```

### 3. Configure Environment

```bash
cp .env.example .env
```

Minimal starter `.env` (Binance USDT-M Testnet example):

```env
PORT=3100
AUTH_PASSWORD=change_this_to_a_strong_password
CLOSE_POSITION_PASSWORD=change_this_to_another_password

EXCHANGE=binance
BINANCE_USE_TESTNET=true
BINANCE_API_KEY=your_testnet_api_key
BINANCE_API_SECRET=your_testnet_api_secret

# INITIAL_BALANCE=300
MAX_POSITIONS=3
MAX_LEVERAGE=5
ACCOUNT_STOP_LOSS_USDT=220
ACCOUNT_TAKE_PROFIT_USDT=20000

# Optional: only required if enabling AI Trading Loop or AI backtest diagnosis
OPENAI_BASE_URL=https://openrouter.ai/api/v1
OPENAI_API_KEY=
AI_MODEL_NAME=deepseek/deepseek-v3.2
```

### 4. Initialize & Run

```bash
# Initialize SQLite schema
npx tsx --env-file=.env src/database/init.ts

# Development mode (hot reload)
npm run dev

# Production build & start
npm run build
NODE_ENV=production npm run start
```

Open the Web HUD at `http://localhost:3100`.

---

## Configuration Overview

Most runtime parameters can be inspected and updated live from the Web **Config** tab (persisted to LibSQL):

| Section | Key Controls | Description |
| --- | --- | --- |
| **Quick Control (Quick Setup & AI Copilot)** | Scenario Presets, Config Health Check, Rollback Snapshots, AI Copilot | High-frequency switches, global cross-tab search, zero-LLM conflict/drift checks, automatic snapshots, and read-only AI draft patches |
| **Account & Risk Baseline** | `ACCOUNT_STOP_LOSS_USDT`, `MAX_POSITIONS`, `MAX_LEVERAGE`, Capital Scaling, Global Symbol List | Account floors, concurrency/leverage caps, unified risk sizing, one-click capital scaling, and global whitelist/blacklist |
| **Quant Tuning** | `QUANT_RANGE_*`, `MIDTERM_4H_TREND_*` | 15m range reversion (GTX / Pure Exit / SL cooldown), 4H EMA20 GTX trend (`+2R` breakeven / BTC resonance reversal exit), and anti-chase execution guards |
| **Monitoring & Dynamic Position** | `EXTREME_STOP_LOSS_PERCENT`, `PYRAMID_*`, `DYNREDUCE_*` | Hard code-level stop protections; pyramid/reduce/low-efficiency rules apply only to AI/scanner positions (15m/4H exempt) |
| **AI, US Equity & Scanner (Optional)** | `TRADING_LOOPS_ENABLED`, `SCANNER_SIGNAL_PIPELINE_ENABLED`, `TOKENIZED_STOCK_*`, `NEWS_INSIGHT_ENABLED` | Standalone scanner and AI loop share one primary mode; Binance US Equity Perp runs with isolated budgets, pre-market gate, and ORB/15m strategies |
| **Exchange & Notifications** | `EXCHANGE`, `BINANCE_USE_WEBSOCKET`, `NOTIFICATION_*` | Exchange credentials/endpoints and Telegram / Webhook / Bark alerts |

See [.env.example](./.env.example) for the full variable reference.

---

## Deployment (PM2)

```bash
npm ci
npm run build
npm run pm2:start
npm run pm2:logs
```

> **Production Notes**: Deploy `dist/`, `public/`, and `public-compressed/` side-by-side from the project root, back up `.voltagent/` and `logs/`, and never commit `.env` or `.voltagent/*.db`.

---

## Common Commands & Testing

```bash
npm run typecheck
npm run lint
npm run test:safety:fast
npm run test:i18n
npm run test:scanner-lab
npm run test:trading-safety

# Core strategy, US Equity, Quick Config & risk unit tests
npx tsx tests/system/binanceUsEquityPerp.test.ts
npx tsx tests/system/usEquityQuantAndBacktest.test.ts
npx tsx tests/system/configQuickCopilot.test.ts
npx tsx tests/system/midTerm4hPartialTp.test.ts
npx tsx tests/system/positionAdjustQuantGuard.test.ts
npx tsx tests/system/scannerDiscoveryRanking.test.ts
npx tsx tests/system/scannerDiscoveryPool.test.ts
npx tsx tests/system/capitalScaling.test.ts

# Binance testnet read-only smoke check
npx tsx --env-file=.env tests/system/binanceReadOnlyCheck.test.ts

# Position consistency check & trade analytics
npm run db:check-consistency
npm run analyze:trades
```

---

## Project Structure

```text
quant-ai-oss/
├── src/
│   ├── agents/           # LLM trading & analysis agent definitions
│   ├── api/              # Hono HTTP API routes & auth middleware
│   ├── backtesting/      # Intelligent Backtest · AI Quant Lab engine
│   ├── config/           # Risk parameters, advanced settings schema & defaults
│   ├── database/         # LibSQL schema, migrations & data retention
│   ├── portfolio/        # Portfolio plans, budgets and receipts
│   ├── quant/            # 15m quant engine, ownership matrix, sizing & exits
│   ├── scanner/          # Market scanner, weighted discovery & filter pipeline
│   ├── scheduler/        # Trading loop, risk coordinator & position monitors
│   ├── services/         # Exchange clients, 4H trend, US Equity Perp, native stops, quick config & diagnostics
│   ├── system/           # Symbol registry, operation mode & runtime toggles
│   ├── tools/            # Order execution, market data & alert tools
│   └── utils/            # Indicators, logging, symbol action locks & helpers
├── public/               # Dark HUD web dashboard (HTML / CSS / JS)
├── scripts/              # Maintenance, compression & verification scripts
├── tests/                # System and strategy regression tests
├── docs/                 # Architecture, deployment & operations docs
├── .env.example          # Environment configuration template
└── LICENSE               # AGPL-3.0 License
```

---

## Security & Risk Disclaimer

> **Disclaimer**:
> - Leveraged cryptocurrency futures trading carries **substantial financial risk**, including total loss of capital.
> - This software is provided strictly for educational, research, and engineering purposes and **does not constitute financial or investment advice**.
> - Historical backtest performance does not guarantee future live results. Use this release for simulation testing only.
> - You are solely responsible for all trading outcomes, API key security, and operational risks.

---

## License & Acknowledgments

- **License**: Released under the **[GNU Affero General Public License v3.0 (AGPL-3.0)](./LICENSE)**. If you modify this software and run it as a network service, you must make your modified source code available under AGPL-3.0.
- **Origin**: Originally derived from **[https://github.com/195440/nof1.ai](https://github.com/195440/nof1.ai)**. We thank the original author and contributors for laying the foundation.
- **Contributing**: Issues and Pull Requests for strategy research, exchange adapters, risk controls, and localization are welcome.
