<div align="center">

<img src="./public/images/logo.png" alt="Quant.AI Logo" width="84" />

# Quant.AI

**确定性双引擎量化交易 + 币安美股永续合约（TradFi）+ 可选组合 AI / 市场扫描器 + AI 配置副驾驶 + 交易所原生风控闭环的自动化交易系统**

[![Node.js](https://img.shields.io/badge/Node.js-%E2%89%A520.19-339933?logo=node.js&logoColor=white)](https://nodejs.org)
[![TypeScript](https://img.shields.io/badge/TypeScript-Strict-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org)
[![Hono](https://img.shields.io/badge/Web-Hono-E36002)](https://hono.dev)
[![LibSQL](https://img.shields.io/badge/Database-LibSQL%20%2F%20SQLite-003B57?logo=sqlite&logoColor=white)](https://turso.tech/libsql)
[![Exchanges](https://img.shields.io/badge/Exchanges-Binance%20%7C%20OKX%20%7C%20Gate.io-F0B90B)](https://github.com/ccxt/ccxt)
[![License](https://img.shields.io/badge/License-AGPL--3.0-blue.svg)](./LICENSE)

**简体中文** | [English](./README_EN.md) | [日本語](./README_JA.md) | [한국어](./README_KO.md)

</div>

> [!WARNING]
> **仅供模拟测试，不建议接入实盘。** 本版只做了离线和模拟环境验证。模拟运行期间没有观察到策略订单自然成交，也未验证实际持仓下的保护单能否生效。请使用独立测试网密钥和数据库。
>
> - 默认回撤按账户权益与历史峰值计算，未剔除净划转。转出资金可能被误判为亏损，触发禁开或强平。可选的 Binance 原生 USDT 模式使用固定本金基准，无法适配任意入金。
> - 启动自检未全面核对交易所的普通挂单和条件单。即使自检通过，也应分别核对两类订单。
> - 量化日损上限只覆盖指定策略，手工 GTX 等订单的损失可能不计入。请单独核对全账户损益。

<div align="center">

<img src="./docs/images/01-dashboard.png" alt="Quant.AI 深色 HUD 控制台总览" width="100%" />

</div>

## 升级到 1.2 前

旧库升级前先阅读[账户历史与回撤基准](docs/ACCOUNT_HISTORY_BASELINE_ZH.md)，按[旧账户历史迁移与离线核对指南](docs/account-history-reconciliation.md)停写、备份、只读预检，并在隔离副本演练[升级与回滚](docs/UPGRADE_1_2_ZH.md)。执行库、旧熔断和历史行需分别核对归属。未确权的旧记录不计入当前账户峰值，未决历史会阻止增险。

新库不再默认写入 1000。确认本金后，在首次建库前设置 `INITIAL_BALANCE`。缺失浮盈显示为未知。三所[持仓预算](docs/v1.2-position-budget.md)统一换算至 USDT，估值不明时拒绝增仓。WebSocket 订阅需要匹配的交易所回执。测试网仍可提交模拟订单。

Binance 保留旧止损时，收紧目标可能尚未生效。请按[止损排障](docs/NATIVE_STOP_TROUBLESHOOTING.md)核对实际触发价和条件单终态。单仓熔断可能升级为账户级降险，未确认归属的余仓须按[自动清仓归属说明](docs/AUTOMATIC_CLOSE_OWNERSHIP.md)人工核对。

---

> **项目溯源与致谢（Origin & Attribution）**
> 本项目最初源自开源项目 **[195440/nof1.ai](https://github.com/195440/nof1.ai)**，在此向原作者及社区贡献者致以诚挚感谢。
> 在原始版本的基础上，本项目完成了架构级深度重构：从早期的纯 LLM 驱动模式升级为「**24×7 零 Token 确定性双量化引擎 + 币安美股永续合约（TradFi）+ 可选组合 AI / 市场扫描器 + AI 配置副驾驶 + 交易所原生硬止损风控 + 同源智能回测实验室**」量化系统，并继续遵循 **[AGPL-3.0](./LICENSE)** 开源协议发布。

---

## 目录

- [核心特性](#核心特性)
- [界面预览与亮点详解](#界面预览与亮点详解)
- [系统架构](#系统架构)
- [支持交易所与技术栈](#支持交易所与技术栈)
- [快速开始](#快速开始)
- [核心配置说明](#核心配置说明)
- [部署方式（PM2）](#部署方式pm2)
- [常用命令与测试](#常用命令与测试)
- [项目结构](#项目结构)
- [安全与风险声明](#安全与风险声明)
- [开源协议与致谢](#开源协议与致谢)

---

## 核心特性

### 1. 确定性双量化引擎（默认零 AI 消耗，24×7 独立运行）
- **15m 多策略量化引擎（短线区间回归）**
  - 内置低小时 ADX 震荡状态过滤、15m RSI(14) / RSI(7) 极值拐头反转、前 2 小时最小过冲幅度校验与 BTC 1h 瀑布保护；
  - 支持 **被动 Maker（GTX / Post-Only）限价挂单入场** 与超时自动撤单，降低滑点与吃单费率；
  - 支持 **Pure Exit（纯目标 / 硬止损 / 限时退出）** 闭环与同币同向止损后冷却，避免过早移动止盈截断收益。
- **4H 中长线趋势引擎（EMA20 GTX 回踩）**
  - 每根 4H 收盘自动评估 EMA20/50/100/200 顺大周期排列 + ADX / ER 效率比 + BTC 4H 宏观方向过滤；
  - 锚定 4H EMA20 自动挂出 Post-Only（GTX）限价单（2.5×ATR 硬止损，12h TTL 过期自动撤单）；
  - 内置 **`+2.0R` 平仓 50% 落袋 + 含费保本 + 交易所原生止损自动收紧 + 余仓 `4.0R` 止盈 + 168h 限时退出** 机制，并支持可选的 **BTC + 本币 4H 共振反转保护出场**。

### 2. 币安美股永续合约引擎（TradFi US Equity Perp）
- **独立资产隔离与预算治理**：覆盖 Binance TradFi 美股 USDT 永续合约（如 `NVDA / TSLA / AAPL / MSFT / META / COIN` 等），独立预算、并发持仓、日内最大亏损与行业集中度护栏，与加密资产引擎严格隔离；
- **盘中多策略 + 路线 A 盘前闸门**：内置 `15m 回踩 / 突破` 与美东常规盘 **ORB 30m 开盘区间突破**（含 `15:45 ET` 日内收盘平仓与周末护栏），结合 `SPY / QQQ` 基准趋势与可选 AI 事件闸门动态调控多空方向与仓位系数；
- **执行与保护闭环**：支持 Post-Only（GTX）限价挂单、自适应保护 IOC、未成交单次智能重试、成交后原生止损重锚定、`-4130` 保护单冲突恢复与周期性保护对账，以及盈利保本移动。

### 3. 组合 AI 与市场扫描器
- 组合 AI 可按周期、扫描事件或两者混合触发。影子模式记录计划，执行模式按风控结果处理订单，可单独启用 GTX 被动挂单。
- **市场信号扫描器**：支持全局**白名单 / 黑名单**统一治理；黑名单模式下内置**流动性优先加权榜单发现**（50% 成交额 / 20% 涨幅 / 20% 跌幅 / 10% 高流动性新币），自动剔除稳定币、核心锚点横盘保底与 5% 滞回防订阅抖动。

### 4. 智能回测 · AI 量化实验室（加密 + 扫描器 + 美股永续）
- 直接复用 15m / 4H 加密策略引擎与美股永续生产策略引擎进行历史回放与本地 K 线缓存；
- 支持多折样本外验证（Walk-Forward）、悲观同棒止损优先撮合、GTX vs 市价对比、双边手续费与滑点建模；
- 支持扫描器候选漏斗回放、可选 AI 只读诊断、历史回测记录对比以及带差异预览和稳健门槛校验的一键参数应用。

### 5. 快捷设置、配置体检、快照回滚与 AI 配置副驾驶
- **5 大工作流配置分组 + 全局跨类搜索**：配置侧栏重组为「常用总控 / 交易与风控核心 / AI 与扩展市场 / 扫描器与研究 / 系统与通知」，内置顶部跨分类实时搜索与「未保存 / 待生效」状态筛选；
- **场景预设、体检与一键回滚**：提供 4 套作用域明确的场景快捷预设（紧急防守 / 稳健双量化 / 平衡多引擎 / 震荡护盾）、零模型依赖的参数冲突与本金漂移体检，以及每次应用前自动生成的历史快照一键回滚；
- **AI 配置副驾驶（沿用当前主模型，只读起草）**：支持「智能改参草案 / AI 深度体检 / 语义找参数」，严格字段白名单与风险分级，涉及放宽风控的参数强制要求逐字确认短语与差异预览后方可应用。

### 6. 多层风控、资金治理与多通道运行诊断
- **交易所原生止损**支持保护单核验、补建和调整。下单与保护确认分开记录，需核对交易所回执及保护状态。
- **持仓管理权限**按开仓来源划分，区分 4H 趋势、15m 量化、美股永续、组合 AI、传统 AI 和独立扫描线路。账户级风控仍跨策略生效。
- **统一风险定仓与缩仓审计**：按实时权益百分比与策略固定风控预算取严定仓，并全程记录每一步缩仓推导链；
- **本金变动一键联动调参**：充提本金后可在 Web 控制台读取实时权益，预览并按需联动更新 15m 预算、组合 AI 固定额度与账户兜底风控线（内置防误触熔断守卫）；
- **多通道运行诊断控制室与安全恢复**：集中观测组合 AI、15m 量化、4H 趋势、美股永续、扫描器桥接的健康状态与近 7 天闭环绩效，监控事件循环 p95 延迟与跨资产逐仓原生止损覆盖，并支持**带已核验原生止损持仓的审计式人工熔断解除**；
- **账户与系统级护栏**：支持账户最低权益止损、最大累计亏损上限、回撤三级防线（预警 / 禁开 / 强平）、连续亏损熔断、宏观经济日历（FOMC / CPI / NFP / PCE）事件风控及同币种并发交易锁。

### 7. 现代响应式深色 HUD Web 控制台（中英双语）
- 适配 **桌面端 / 折叠屏 / 移动端**，顶栏导航按常用优先级排布（PC 展示完整名称、小屏自动切换紧凑短名），内置中英双语一键切换与持久化；
- 支持管理员口令 / 会话 / Google 绑定认证、只读安全锁、手动平仓二次验证以及 Telegram / Webhook / Bark 多通道告警通知。

---

## 界面预览与亮点详解

> 以下截图均来自本系统真实 Web 前端控制台（使用脱敏演示数据渲染，不含任何实盘个人账户隐私）。

### 1. 深色赛博 HUD 交易总览
![仪表盘总览](./docs/images/01-dashboard.png)

- **一屏掌控全局风控与资金健康**：顶部优先排布「仪表盘 / 持仓交易 / 美股永续 / 量化交易 / 信号扫描」导航与实时行情条，联动展示开仓安全状态灯、钱包余额与实时账户权益曲线、持仓浮盈亏、相对历史峰值回撤及美股永续实时摘要卡；
- **多模式状态一目了然**：右上角徽标清晰标示当前运行引擎组合与可选模块状态，杜绝「黑盒运行」。

---

### 2. 持仓交易 × 实时 K 线保护位联动
![持仓交易与 K 线联动](./docs/images/02-portfolio-kline.png)

- **仓位与盘面深度融合**：左侧集中展示活跃持仓（自动计算保证金、组合 ROE、杠杆与策略归属）及当前活动挂单（含 GTX 限价单与交易所原生止损单）；
- **保护价位直观上屏**：右侧集成 Lightweight Charts 专业 K 线图，自动叠加**开仓均价、分批止盈点、活动限价挂单与原生止损参考线**，一眼核对风险敞口。

---

### 3. 确定性双引擎量化中心（15m 短线回归 + 4H 中长线趋势）
![双引擎量化中心](./docs/images/03-quant-dual-engine.png)

- **默认 0 AI Token 成本、24×7 独立运行**：15m 多策略区间回归引擎与 4H 中长线趋势引擎（EMA20 被动 GTX）彼此解耦，不依赖扫描器或 LLM 即可独立值守；
- **4H 趋势全透明状态面板**：实时展示 BTC 4H 宏观方向滤网、并发持仓与挂单配额、`+2.0R` 平半保本 + `4.0R` 止盈规则参数，以及逐币种的 `ADX / ER`、距 EMA20 偏离度与最新判定原因。

---

### 4. 智能回测 · AI 量化实验室
![智能回测实验室](./docs/images/04-intelligent-backtest.png)

- **量化策略历史回放**：直接复用线上 15m / 4H 策略引擎代码与本地历史 K 线缓存，采用悲观同棒止损优先撮合，避免“回测美化、实盘失真”；
- **多折牛熊 Walk-Forward 与反过拟合评审**：自动输出净收益、利润因子（PF）、Calmar、最大回撤、多空盈亏拆分、跨牛/震荡/熊市多折分段表现与逐币归因表，并支持按需调用 LLM 做只读反过拟合诊断与带稳健门槛的一键参数应用。

---

### 5. 市场信号扫描器 & 流动性优先自动发现
![市场信号扫描器](./docs/images/05-market-scanner.png)

- 独立扫描交易与 AI 循环共用一个主模式。混合驱动复用扫描管线，候选经桥接进入组合评估。15m 和 4H 量化各自运行，组合 AI 对量化仓位只有读取权限。
- **S/A/B 级信号分级与过滤器透视**：内置多维流动性加权榜单发现与全局黑白名单治理，每条信号清晰展示评分等级、触发价、方向与命中的过滤器明细。

---

### 6. 本金变动一键联动调参 & 多层风控底线
![本金变动一键联动调参](./docs/images/06-capital-scaling-risk.png)

- **充提本金不再手动算参数**：自动从交易所读取实时权益，对比当前 15m 预算档位偏离度，一键生成 **15m 量化预算 7 项 + 账户兜底风控线 2 项** 的联动建议对比表（4H 引擎按实时权益百分比自动计算，天然免调参）；
- **内置防误触熔断守卫**：应用前自动校验账户最低权益止损线与实时权益的安全间距，确认资金到账并核对前后差异后方可一键原子生效。

---

### 7. AI 决策全链路透明审计（可选模块）
![AI 决策透明审计](./docs/images/07-ai-decisions.png)

- 组合决策记录按轮展示触发来源、候选预算、仓位保护、挂单预留和执行回执。图中为影子模式下的演示数据。
- **严格权限隔离**：AI 仅只读感知 15m / 4H 确定性量化仓位，受统一持仓监控所有权矩阵约束，不可越权平仓或篡改量化原生止损。

### 8. 扫描器回测与参数对比

![扫描器回测演示，聚合等级从 A 改为 B 后各阶段的候选数量](./docs/images/08-scanner-replay.png)

在「智能回测 → 扫描器回测」选择合约 K 线近似或实采快照。先看评级、冷却、流动性与桥接各阶段的流失，再比较样本外结果。图中使用演示数据，入选数量不代表成交笔数。

规则回放无需模型。可选 AI 诊断和候选研究需要开启共享开关，调用可能产生费用。回测时可收起进度窗口。点击「对比并应用」核对当前值和目标值，确认后才会写入系统参数。

[扫描与桥接架构](./docs/MARKET_SCANNER_DESIGN.md) · [组合决策与扫描器回测指南](./docs/portfolio-scanner.md) · [运行诊断与安全回归](./docs/OPERATIONAL_REVIEW.md) · [数据保留与归档](./docs/DATA_RETENTION_ZH.md)

---

### 9. 币安美股永续合约（TradFi）工作区
![美股永续工作区](./docs/images/09-us-equity-perp.png)

- **盘前闸门 × 盘中多策略**：顶部集中呈现当前执行模式（`live / shadow`）、决策模式、美东交易时段、独立资金预算与 `SPY / QQQ` 基准动量，自动计算路线 A 盘前方向与仓位缩放闸门；
- **标的行情、盘口与挂单闭环**：内置实时 K 线与止盈止损参考线、指数基差/资金费率/盘口深度面板，支持 GTX 限价挂单、自适应保护 IOC 及美股独立组合回测。

---

### 10. 快捷设置、配置体检与 AI 配置副驾驶
![快捷设置与 AI 配置副驾驶](./docs/images/10-quick-setup-copilot.png)

- **高频总控与场景预设**：默认聚焦常用风控与开关，一键切换 4 套场景化预设并实时展示差异预览；顶部支持跨全部分类搜索参数键与中文说明；
- **AI 配置副驾驶 + 快照回滚**：沿用当前已配置的主模型完成「智能改参草案 / AI 深度体检 / 语义找参数」，所有改动先经确定性风控校验并自动存档历史快照，支持随时一键回滚。

---

### 11. 多通道运行诊断控制室与逐仓保护核验
![多通道运行诊断控制室](./docs/images/11-ops-diagnostics.png)

- **全链路运行遥测**：一屏汇总运行版本、事件循环 p95/峰值延迟、内存占用、REST 错率与原生止损覆盖率，避免“隐性降级”；
- **多通道 24h 漏斗与 7d 闭环**：按通道独立追踪「组合 AI / 15m 量化 / 4H 趋势 / 美股永续 / 扫描器桥接」的评估、成交、拦截主因与 7 天胜率/盈亏，下方附跨加密与美股的逐仓原生止损核验表。

---

## 系统架构

图中各路径按配置启用。独立扫描交易和 AI 循环共用一个主模式。混合驱动将周期与扫描事件送入同一组合调度，持仓复核禁止开仓。可单独启用受控 A 级复核和周期等待重评，后者使用新行情与新预算决定是否开仓。量化引擎独立启停，共用账户风控。

```mermaid
flowchart TD
    S["共享扫描管线"] --> F["过滤、评级与去重"] --> B["信号桥接与复核准入"]
    B --> M["独立扫描交易"]
    B --> E["通过桥接的事件"]
    E --> D["统一调度与配额"]
    P["周期评估"] --> D
    W["周期等待条件满足后重新评估"] --> D
    R["持仓复核（禁止开仓）"] --> D
    D --> A["组合 AI 计划与预算"]
    D --> L["传统 AI 循环"]
    A --> H["影子记录"]
    A --> V["执行校验"]
    M --> G["账户风控与仓位归属"]
    L --> G
    V --> G
    Q["15m 与 4H 独立量化"] --> G
    U_EQ["美股永续引擎 (TradFi)"] --> G
    G --> X["交易所执行与保护"]
    X --> U["多通道诊断、审计与控制台"]
    H --> U
    C["快捷设置 / AI 配置副驾驶"] -.->|"校验 + 差异确认 + 快照"| G
```

组合 AI 执行目前仅支持 Binance，测试网与正式盘分别确认。扫描器回测在独立环境中比较候选，只有人工确认应用才会修改系统配置。

---

## 支持交易所与技术栈

| 类别 | 组件 / 能力 | 说明 |
| --- | --- | --- |
| **交易所** | **Binance USDT-M** / **OKX** / **Gate.io** | 交易所适配范围广于组合 AI 执行范围。组合执行仅支持 Binance，具体能力以账户和运行环境校验为准 |
| **后端运行时** | Node.js ≥ 20.19 · TypeScript (Strict) | 使用 `tsdown` 打包单文件 `dist/index.js`，附静态资源 gzip/brotli 预压缩 |
| **Web 与图表** | Hono · Lightweight Charts · Chart.js | 原生深色 HUD 界面，零前端构建依赖 |
| **AI 编排** | VoltAgent · Vercel AI SDK | 兼容 OpenRouter / DeepSeek / OpenAI / Anthropic / Gemini 等协议 |
| **数据存储** | LibSQL (SQLite) | 本地单文件持久化，内置定时过程数据保留清理与完整性校验 |

---

## 快速开始

### 1. 环境要求
- **Node.js** `>= 20.19.0`（推荐 Node.js 20 LTS 或 22 LTS）
- **npm** `>= 10`
- 至少一个支持合约交易的交易所 API 账户（**强烈建议先使用测试网 Testnet 验证**）

### 2. 安装依赖

```bash
git clone https://github.com/ls186/quant.ai.git
cd quant.ai
npm ci
```

### 3. 配置环境变量

复制模板并按需填写你的交易所与安全配置：

```bash
cp .env.example .env
```

最小化快速启动示例（以 Binance USDT-M 测试网为例）：

```env
# Web 控制台端口与登录保护（强烈建议设置强密码）
PORT=3100
AUTH_PASSWORD=change_this_to_a_strong_password
CLOSE_POSITION_PASSWORD=change_this_to_another_password

# 交易所配置（支持 binance / okx / gate）
EXCHANGE=binance
BINANCE_USE_TESTNET=true
BINANCE_API_KEY=your_testnet_api_key
BINANCE_API_SECRET=your_testnet_api_secret

# 基础风控参数（请务必按实际本金调整）
# INITIAL_BALANCE=300
MAX_POSITIONS=3
MAX_LEVERAGE=5
ACCOUNT_STOP_LOSS_USDT=220
ACCOUNT_TAKE_PROFIT_USDT=20000

# 可选：启用 AI 交易循环或智能回测 AI 诊断时再填写
OPENAI_BASE_URL=https://openrouter.ai/api/v1
OPENAI_API_KEY=
AI_MODEL_NAME=deepseek/deepseek-v3.2
```

### 4. 初始化并启动

```bash
# 初始化数据库
npx tsx --env-file=.env src/database/init.ts

# 开发模式（热重载）
npm run dev

# 生产构建与启动
npm run build
NODE_ENV=production npm run start
```

启动完成后访问 Web 控制台：`http://localhost:3100`。

> **首次使用建议**：
> 1. 确认三所测试网开关、测试密钥和独立数据库路径，保持自动执行关闭。
> 2. 登录后在「**配置 → 账户与风控底线**」中使用「**本金变动一键联动调参**」与「**全局交易币种名单**」核对模拟账户的预算与交易池。
> 3. 在「**量化交易**」页核对 15m 与 4H 引擎状态，另行核对模拟账户的持仓、普通挂单和条件单。

---

## 核心配置说明

大部分运行参数均可直接在 Web 控制台「**配置**」页面实时查看、修改并持久化到数据库（无需频繁改 `.env`）：

| 配置分类 | 关键环境变量 / 功能 | 默认值 / 说明 |
| --- | --- | --- |
| **常用总控（快捷设置与 AI 助手）** | 场景预设 / 配置体检 / 快照回滚 / AI 配置副驾驶 | 集中调整高频风控开关，提供跨全部分类搜索、零模型冲突体检、自动快照回滚及只读 AI 改参草案 |
| **账户与风控底线** | `ACCOUNT_STOP_LOSS_USDT` / `ACCOUNT_MAX_LOSS_USDT` / `MAX_POSITIONS` / `MAX_LEVERAGE` | 账户兜底止损、最大累计亏损、并发持仓与杠杆硬上限、统一风险定仓、本金一键联动调参、全局黑白名单 |
| **量化策略调优** | `QUANT_RANGE_REVERSION_MODE` / `QUANT_RANGE_PURE_EXIT_ENABLED` / `MIDTERM_4H_TREND_ENGINE_ENABLED` | 15m 区间回归（GTX / Pure Exit / 止损冷却）、4H 中长线趋势（EMA20 GTX / `+2R` 保本 / BTC 共振反转保护）与执行防追高保护 |
| **监控保护 & 动态仓位** | `EXTREME_STOP_LOSS_PERCENT` / `PYRAMID_*` / `DYNREDUCE_*` | 代码级硬止损保护；金字塔加仓、主动减仓与低效退出仅作用于 AI / 扫描器仓位，15m/4H 量化自动豁免 |
| **AI、美股永续与扫描器（可选）** | `TRADING_LOOPS_ENABLED` / `SCANNER_SIGNAL_PIPELINE_ENABLED` / `TOKENIZED_STOCK_*` / `NEWS_INSIGHT_ENABLED` | 独立扫描交易与 AI 循环共用主模式；美股永续（TradFi）具备独立预算、盘前闸门与 ORB/15m 策略；15m/4H 量化独立运行 |
| **交易所与通知** | `EXCHANGE` / `BINANCE_USE_WEBSOCKET` / `NOTIFICATION_*` | 支持 Binance / OKX / Gate.io 凭据及 Telegram / Webhook / Bark 告警 |

完整环境变量说明请参阅 [.env.example](./.env.example)。

---

## 部署方式（PM2）

```bash
npm ci
npm run build
npm run pm2:start
npm run pm2:logs
```

> **生产部署注意**：
> - `dist/` 与 `public/`（及预压缩 `public-compressed/`）必须同级部署，并保证工作目录为项目根目录；
> - 务必妥善备份并保护 `.voltagent/`（SQLite 数据库目录）与 `logs/`；
> - 切勿将 `.env` 或 `.voltagent/*.db` 提交到任何代码仓库。

---

## 常用命令与测试

```bash
# 类型检查与代码规范检查
npm run typecheck
npm run lint

# 核心安全、双语与交易回归测试
npm run test:safety:fast
npm run test:i18n
npm run test:scanner-lab
npm run test:trading-safety

# 关键策略、美股永续、快捷配置与风控专项单测
npx tsx tests/system/binanceUsEquityPerp.test.ts
npx tsx tests/system/usEquityQuantAndBacktest.test.ts
npx tsx tests/system/configQuickCopilot.test.ts
npx tsx tests/system/midTerm4hPartialTp.test.ts
npx tsx tests/system/positionAdjustQuantGuard.test.ts
npx tsx tests/system/scannerDiscoveryRanking.test.ts
npx tsx tests/system/scannerDiscoveryPool.test.ts
npx tsx tests/system/capitalScaling.test.ts

# Binance 测试网冒烟检查（需 EXCHANGE=binance 且 BINANCE_USE_TESTNET=true）
npx tsx --env-file=.env tests/system/binanceReadOnlyCheck.test.ts

# 持仓一致性检查与交易分析
npm run db:check-consistency
npm run analyze:trades
```

---

## 项目结构

```text
quant-ai-oss/
├── src/
│   ├── agents/           # LLM 交易与分析 Agent 定义
│   ├── api/              # Hono HTTP API 路由与认证中间件
│   ├── backtesting/      # 智能回测 · AI 量化实验室与历史回放引擎
│   ├── config/           # 风险参数、高级配置 Schema 与默认值
│   ├── database/         # LibSQL Schema、迁移与定期数据保留清理
│   ├── portfolio/        # 组合决策、风险预算与执行回执
│   ├── quant/            # 15m 多策略量化、所有权矩阵、定仓与自适应退出
│   ├── scanner/          # 市场信号扫描器、加权榜单发现与过滤管线
│   ├── scheduler/        # 交易循环、风险协调器、止损/止盈/动态仓位监控
│   ├── services/         # 多交易所客户端、4H 趋势、美股永续、原生止损、快捷配置与运行诊断
│   ├── system/           # 币种注册表、运行模式与全局运行时控制
│   ├── tools/            # 下单执行、行情查询、账户与预警工具
│   └── utils/            # 指标计算、日志、交易锁与通用工具
├── public/               # 深色 HUD 前端控制台（HTML / CSS / JS）
├── scripts/              # 运维、压缩、对账与测试辅助脚本
├── tests/                # 系统级与策略级自动化回归测试
├── docs/                 # 架构、部署与运维文档
├── .env.example          # 环境变量配置模板
└── LICENSE               # AGPL-3.0 开源许可证
```

---

## 安全与风险声明

> **重要免责声明**：
> - 加密货币合约交易具有**极高市场风险与杠杆爆仓风险**，可能导致全部本金损失。
> - 本项目仅供技术研究、量化学习与工程参考使用，**不构成任何投资或财务建议**。
> - 历史回测表现不代表未来实盘收益；本版请仅用于模拟测试。
> - 使用本软件产生的一切交易盈亏及技术风险均由使用者自行承担。

---

## 开源协议与致谢

- **开源协议**：本项目遵循 **[GNU Affero General Public License v3.0 (AGPL-3.0)](./LICENSE)**。如果你修改了本项目并将其用于网络服务，请按 AGPL-3.0 协议要求开源相应修改代码。
- **原始项目溯源**：本项目最初基于 **[https://github.com/195440/nof1.ai](https://github.com/195440/nof1.ai)** 衍生开发，谨向原作者及开源社区致谢。
- **贡献方式**：欢迎提交 Issue 反馈问题，或通过 Pull Request 贡献策略研究、交易所适配、风控改进与多语言文档完善。
