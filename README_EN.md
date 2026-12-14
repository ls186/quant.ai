<div align="center">

<img src="./public/images/logo.png" alt="Quant.AI Logo" width="84" />

# Quant.AI

**Deterministic Dual-Engine Crypto Quantitative Trading + Optional LLM Intelligence + Exchange-Native Risk Controls**

[![Node.js](https://img.shields.io/badge/Node.js-%E2%89%A520.19-339933?logo=node.js&logoColor=white)](https://nodejs.org)
[![TypeScript](https://img.shields.io/badge/TypeScript-Strict-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org)
[![Hono](https://img.shields.io/badge/Web-Hono-E36002)](https://hono.dev)
[![LibSQL](https://img.shields.io/badge/Database-LibSQL%20%2F%20SQLite-003B57?logo=sqlite&logoColor=white)](https://turso.tech/libsql)
[![Exchanges](https://img.shields.io/badge/Exchanges-Binance%20%7C%20OKX%20%7C%20Gate.io-F0B90B)](https://github.com/ccxt/ccxt)
[![License](https://img.shields.io/badge/License-AGPL--3.0-blue.svg)](./LICENSE)

[简体中文](./README.md) | **English** | [日本語](./README_JA.md) | [한국어](./README_KO.md)

<br />

<img src="./docs/images/01-dashboard.png" alt="Quant.AI Dark HUD Dashboard Overview" width="100%" />

</div>

---

> **Origin & Attribution**
> This project was originally derived from **[195440/nof1.ai](https://github.com/195440/nof1.ai)**. Sincere thanks to the original author and open-source community.
> Building upon the initial codebase, this repository has been extensively refactored and evolved for live futures trading—shifting from a pure LLM-loop prototype to a **production-grade deterministic dual-engine quantitative system (zero LLM token cost 24×7), optional AI decision / market scanner modules, exchange-native hard stop-loss protection, and a code-aligned backtesting lab**, released under the **[AGPL-3.0](./LICENSE)** license.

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
  - Built-in **`+2.0R` 50% partial take-profit + fee-buffered breakeven tightening + automatic exchange-native stop sync + `4.0R` runner target + 168h max holding time**.

### 2. Portfolio AI and market scanning
- Portfolio reviews can run on a schedule, on scanner events, or on both. Shadow mode records plans. Execution mode checks risk limits before submitting orders and can use optional post-only GTX orders.
- **Market Signal Scanner**: Unified global **Whitelist / Blacklist** governance; blacklist mode features **liquidity-first weighted discovery rankings** (50% volume / 20% gainers / 20% losers / 10% liquid new listings), automatic stablecoin exclusion, sideways core-anchor retention, and 5% boundary hysteresis;
- **Tokenized Equities Module**: Dedicated workspace and background context analysis for tokenized equity contracts.

### 3. Intelligent Backtest · AI Quant Lab
- Reuses the exact production 15m and 4H engines on 15m/1H historical candles with local disk caching;
- Pessimistic intra-bar execution (stop-loss checked before take-profit), round-trip maker/taker fee & slippage modeling, and multi-fold walk-forward statistics;
- Optional read-only AI diagnosis, saved backtest history, and diff-preview parameter application with robustness guards.

### 4. Multi-Layer Risk & Capital Governance
- **Exchange-Native Hard Stop-Loss Maintenance**: Atomically verifies, creates, and tightens exchange-hosted `STOP_MARKET` orders for all active positions—keeping funds protected even during restarts or network outages;
- **Unified Position Monitor Ownership Matrix**: Single source of truth isolating exit permissions across `midterm_4h`, `quant_15m_pure`, and `AI / scanner` positions to eliminate cross-monitor interference;
- **Unified Risk Sizing & Audit Trail**: Caps every entry by live equity risk percentage and strategy risk budgets with full downsizing step records;
- **One-Click Capital Scaling**: Reads live equity after deposits/withdrawals, previews proportional updates for 15m budgets and account circuit breakers, and applies safely with anti-false-halt guards;
- **Account & Macro Guardrails**: Account equity floor stop, cumulative max loss cap, 3-tier drawdown protection (warn / block new / force close), consecutive-loss circuit breaker, macro economic calendar risk windows (FOMC / CPI / NFP / PCE), and per-symbol execution locks.

### 5. Responsive Dark HUD Web Dashboard
- Designed for **Desktop, Foldable, and Mobile** viewports: real-time equity curve, active positions & open limit orders on interactive K-line charts, quant workspace, backtest lab, AI decision logs, operational diagnostics, and unified configuration;
- Password/session auth, read-only edit lock, secondary confirmation for sensitive actions, and Telegram / Webhook / Bark notifications.

---

## Screenshots & Highlights

> All screenshots below are captured directly from the real Quant.AI web console rendered with sanitized demo data (no live account or personal data included).

### 1. Dark HUD Trading Overview
![Dashboard Overview](./docs/images/01-dashboard.png)

- **Unified Risk & Equity Visibility**: Live market ticker bar, operational safety status badge, dual-line wallet balance & real-time equity curve, unrealized PnL, and drawdown tracking from peak equity.
- **Clear Mode Transparency**: Top-right badges display the active strategy engine profile (e.g., `DUAL-QUANT (15M + 4H)`) and optional pipeline state at a glance.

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

[Portfolio and scanner guide](./docs/portfolio-scanner.md#english)

---

## System Architecture

```mermaid
flowchart TB
    subgraph Engines["Strategy & Decision Layer"]
        Q15["15m Multi-Strategy Quant Engine<br/>(Range Reversion / GTX / Pure Exit)"]
        Q4H["4H Mid-Term Trend Engine<br/>(EMA20 GTX / +2R TP1 BE / 4R)"]
        AI["AI Trading Loop (Optional)<br/>(OpenAI-Compatible LLMs)"]
        SCAN["Market Signal Scanner (Optional)<br/>(Weighted Discovery / Filter Pipeline)"]
        STOCK["Tokenized Equities Module (Optional)"]
    end

    subgraph Risk["Risk & Monitor Orchestration (RiskCoordinator)"]
        OWN["Unified Position Monitor Ownership Matrix"]
        SIZE["Unified Entry Sizing & Capital Scaling"]
        SL["Stop-Loss / 4H TP1 Breakeven / Time-Exit"]
        NP["Exchange-Native Hard Stop Sync<br/>(NativeProtection)"]
        GUARD["Drawdown / Consecutive-Loss / Macro Calendar Guards"]
    end

    subgraph Infra["Execution & Persistence Layer"]
        EX["Multi-Exchange Adapters<br/>(Binance USDT-M / OKX / Gate.io<br/>Batched WS Framing + REST Fallback)"]
        DB["LibSQL (SQLite)<br/>Positions / Trades / Signals / Audits / Backtests"]
        WEB["Hono Web Server & HUD Dashboard<br/>(Default Port 3100)"]
    end

    SCAN -.->|Scanner events| AI
    Q15 & Q4H & AI & SCAN & STOCK --> SIZE --> EX
    EX --> OWN --> SL --> NP --> EX
    GUARD --> EX
    SL & SIZE & AI & SCAN --> DB
    DB <--> WEB
```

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

INITIAL_BALANCE=300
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
npm run db:init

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
| **Account & Risk Baseline** | `ACCOUNT_STOP_LOSS_USDT`, `MAX_POSITIONS`, `MAX_LEVERAGE`, Capital Scaling, Global Symbol List | Account floors, concurrency/leverage caps, unified risk sizing, one-click capital scaling, and global whitelist/blacklist |
| **Quant Tuning** | `QUANT_RANGE_*`, `MIDTERM_4H_TREND_*` | 15m range reversion (GTX / Pure Exit / SL cooldown) and 4H EMA20 GTX trend engine (`+2R` TP1 breakeven / `4R` target) |
| **Monitoring & Dynamic Position** | `EXTREME_STOP_LOSS_PERCENT`, `PYRAMID_*`, `DYNREDUCE_*` | Hard code-level stop protections; pyramid/reduce/low-efficiency rules apply only to AI/scanner positions (15m/4H exempt) |
| **AI & Scanner (Optional)** | `TRADING_LOOPS_ENABLED`, `SCANNER_SIGNAL_PIPELINE_ENABLED`, `NEWS_INSIGHT_ENABLED` | Standalone scanner trading and the AI loop share one primary mode. Hybrid AI reuses the scanner pipeline for candidates. The independent 15m and 4H engines retain control of their positions. |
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
npm run test:scanner-lab
npm run test:trading-safety

# Core strategy & risk unit tests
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
│   ├── quant/            # 15m quant engine, ownership matrix, sizing & exits
│   ├── scanner/          # Market scanner, weighted discovery & filter pipeline
│   ├── scheduler/        # Trading loop, risk coordinator & position monitors
│   ├── services/         # Exchange clients, 4H trend engine, native stops, capital scaling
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
> - Historical backtest performance does not guarantee future live results. Always validate thoroughly on Testnet with small capital before considering live deployment.
> - You are solely responsible for all trading outcomes, API key security, and operational risks.

---

## License & Acknowledgments

- **License**: Released under the **[GNU Affero General Public License v3.0 (AGPL-3.0)](./LICENSE)**. If you modify this software and run it as a network service, you must make your modified source code available under AGPL-3.0.
- **Origin**: Originally derived from **[https://github.com/195440/nof1.ai](https://github.com/195440/nof1.ai)**. We thank the original author and contributors for laying the foundation.
- **Contributing**: Issues and Pull Requests for strategy research, exchange adapters, risk controls, and localization are welcome.
