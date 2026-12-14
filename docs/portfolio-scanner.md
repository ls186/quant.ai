# 组合 AI 与扫描器回测

[English](#english) · [返回首页](../README.md)

## 看懂运行状态

| 选择 | 触发条件 | 检查位置 |
| --- | --- | --- |
| 周期 | 调度器到达评估时间 | AI 决策中的周期评估记录 |
| 仅扫描事件 | 扫描信号通过过滤与桥接 | 信号扫描中的管线状态、AI 决策中的扫描触发记录 |
| 混合驱动 | 周期评估和扫描事件共用组合决策 | 同时查看驱动模式和每轮的来源 |

混合驱动中出现一条周期记录是正常现象。独立扫描交易与 AI 循环共用主模式，AI 循环可以复用扫描器产生候选。关闭扫描管线会切断这一来源。15m 和 4H 量化独立启停，共享账户风控。组合 AI 可以读取量化仓位的风险，但不能替量化引擎平仓或改止损。

在「配置 → 账户与风控底线」点击「设置 AI 持仓上限」。账户最大持仓数约束全局，组合挂单占用 AI 名额，AI 上限设为 0 会禁止 AI 新开仓。先用影子模式检查计划。执行模式下，可选的 GTX 挂单需要等待交易所回执，核对实际成交和保护状态时请区分计划、挂单和成交。正式盘执行还受服务端 `PORTFOLIO_ALLOW_LIVE_EXECUTION` 和界面确认约束。

## 如何判断未成交发生在哪一步

先按环境和时间范围筛选组合记录，区分周期、扫描和复评。独立统计每个来源的轮次、候选、选择、委托和成交，避免将一次等待及其后续复评当成两次入场机会。

- 有扫描信号但无扫描决策时，按信号 ID 核对有效评级、桥接原因和调度结果。聚合通过和 LLM 准入是两道检查。
- 有组合计划但全部为 `wait` 时，先查看预算是否通过，再看模型理由。`review_only` 表示本轮不允许开新仓，不能只根据 `event_risk` 推断存在市场事件。
- 有开仓选择时，沿执行记录核对订单意图、交易所回执和实际成交数量。若有 GTX 挂单，还需确认是否仍在等待、部分成交、撤销或过期。

[查看各阶段的实现与只读检查接口](MARKET_SCANNER_DESIGN.md#排查未成交)

## 复现一次扫描对照

1. 进入「智能回测 → 扫描器回测」，读取当前参数。先不调整任何值运行一次，检查基线和回放的一致性。每次最多 3 个币种、72 小时，币种数乘以小时数不得超过 96。例如 3 个币种可以回看 32 小时。
2. 合约 K 线按分钟收盘近似。盘口、深度和持仓量等过滤条件需要实采快照。检查缺失输入、排除项和回放偏差，尤其是跨越配置变更的时段。
3. 只修改一个参数再运行。进度窗口可以收起。对照每一阶段的数量及新增、流失、反转的候选。检查 15、60 和 240 分钟的结果，单边手续费和滑点以基点填写，往返计算两次。样本外数量为零时，没有该窗口的样本外证据。
4. 需要模型协助时，在「配置 → 回测与量化研究」启用共享的 `BACKTEST_RESEARCH_ENABLED`，并在本轮选择 AI 诊断或候选研究。默认关闭，模型调用可能产生费用。候选由回放引擎验证，模型不能自行写入参数或下单。
5. 在已保存的报告中选择手动方案或已验证的 AI 候选，点击「对比并应用」。检查环境、样本外结果和每项差异。统一冷却可能同时改变 S、A 等级的独立冷却。只有勾选并确认后才写入系统，可能影响后续实盘交易。预览限用一次，五分钟有效。基线变化后重新读取并回测。

回测配置 `SCANNER_LAB_*` 为全站共享默认值。回放报告按环境保留最近 20 份，可提前导出。扫描快照滚动保存，受 7 天和 384 MiB 限制。交易记录另按[数据保留与归档规则](./DATA_RETENTION_ZH.md)管理。

## English

**Read the trigger and the mode separately.** A scheduled review can appear in hybrid mode. Hybrid mode also accepts scanner events through the existing bridge. Standalone scanner trading and the AI loop share the primary mode selector. The 15m and 4H engines own their positions and share account risk limits with portfolio AI.

**Check capacity before execution.** Open the AI position limit shortcut under account risk settings. Pending portfolio orders reserve AI slots. A limit of zero blocks new AI entries. Start with shadow mode to review plans. For optional post-only GTX orders, check fills and protection independently of the plan. Live execution also requires the server gate `PORTFOLIO_ALLOW_LIVE_EXECUTION` and explicit confirmation.

**Trace missing fills.** Separate scheduled, scanner and follow-up reviews. Check bridge rejection codes before counting model calls. A budget approval still permits the model to wait. Older `review_only` snapshots could show `event_risk` without a market event. For selected entries, trace the order intent, exchange receipt and filled quantity. Pending GTX orders may also expire or be cancelled.

**Compare one change at a time.** Open the scanner tab in Intelligent Backtest and load the current settings. Run an unchanged baseline first. The limits are three symbols, 72 hours and 96 symbol-hours per run. Use captured snapshots for order book and open interest filters. Minute candles approximate the market and can lack those inputs. Check missing inputs and replay discrepancies before interpreting results.

Compare stage counts, added and lost candidates, reversals and holdout samples at 15, 60 and 240 minutes. Fees and slippage are in basis points per side. The replay estimates signal outcomes without placing orders. You can minimize the progress dialog while it runs.

**Review before applying.** Rule replay runs without a model. AI diagnosis and proposals require the shared `BACKTEST_RESEARCH_ENABLED` setting and a per-run selection. Calls may incur charges. Select a manual comparison or validated AI proposal from a saved report. Review the environment, holdout sample size and current versus proposed values, including grade-specific cooldowns. Confirming changes system settings and can affect subsequent live trading. Previews are single-use and expire after five minutes. Reload and rerun if the baseline changes.

`SCANNER_LAB_*` defaults are shared. Export reports you need to keep beyond the latest 20 per environment. Snapshot retention is bounded by seven days and 384 MiB.

### Local verification

```sh
npm run typecheck
npm run test:scanner-lab
npm run test:i18n
npm run test:safety
```

## 可选的组合准入路径

在配置 → AI 循环决策 → 组合设置中独立开启，两项缺省均关闭。执行模式可能产生新订单，影子模式仅记录计划。

- **受控 A 级复核**。仅在组合扫描桥接的 LLM 等级门槛为 S 时提供额外入口。原始、有效等级均须为 A，通过桥接等级，评分须在 [86, 90) 内，独立于中长周期候选复核最低分，排除由 S 降级的信号。即使全局前瞻关闭，组合扫描和对应回放也会为该评分区间的 A 级候选单独计算前瞻。前瞻须正常放行且胜率、盈亏比和不确定性均达标。高价值检查、冷却、调度配额和开仓风控仍生效。
- **等待条件满足后重评**。统一调度和补漏开启时，最近有效周期计划须明确指定预算通过的等待规则，未暂停且未选中开仓。至少等待 5 分钟或更长的调度最小间隔，满 60 分钟失效。多头买价须回落至原区间下界与原入场价的中点或更低，空头卖价反向判断，均不得越过原区间。每个计划最多请求一次，仍须通过最新轮次与配置校验。重新采集行情、趋势和风险预算，限定原币种、方向与价格区间，只允许 IOC。扫描信号需重新通过桥接。持仓复核仍禁止开仓，使用 `review_only` 与市场事件限制区分。
- **诊断**。AI 决策页的近 24 小时扫描事件按全策略计数，组合执行按当前环境和触发来源分别统计轮次。模型列按保存了模型名的轮次统计，成交列要求开仓回执含持仓标识与正数量。挂单回执不代表已成交。相关性数据不足时保守合组，补取持仓和挂单行情不扩大可交易范围。

### Optional portfolio admission paths

Both switches default to off. Controlled grade A review supplements the S threshold only for original and effective A signals scoring 86 or more but below 90, independently of the position-cycle minimum. These candidates receive a forward evaluation even when the global evaluator is off. Bridge, forward quality, quota and risk checks still apply. A periodic wait can request one new evaluation after the longer of five minutes and the dispatch interval, before one hour elapses. Price must move at least halfway toward the favorable boundary and stay in range. Fresh checks constrain entry to the same symbol and side via IOC. Scanner evidence cannot be reused. The 24-hour view separates scanner events from execution cycles. Only entry receipts with a position identifier and positive quantity count as fills.

## 预算调整与模型等待复盘

在 AI 决策页点「快捷调整预算」打开组合预算。进入编辑模式后，「仅保存预算」会展示前后差异，按照已保存的交易模式确认，保留其他未提交的表单草稿。与完整保存共用版本检查。历史记录按决策时的参数展示，调参不回写历史。相关组按候选方向分别计算，持仓与挂单均可能占用额度。持仓复核单列，不参与入场统计。

点「复盘等待与拒绝」按需读取当前环境最近 48 轮中的近 24 小时执行记录，排除持仓复核、硬限制、无通过预算的候选、无有效计划和有减平仓动作的轮次。整轮未开仓时统计通过初始预算的等待或拒绝候选。已选开仓的轮次只取模型选择和当时保存的规则首选，二者重合时只记录一次。等待重评作为来源子集单列。各组存在交集，不能相加。模型说预算不足与初始定仓通过可以同时出现，防守定仓和执行前复核仍可能改变结果。

从记录完成后的下一根 5 分钟 K 线开盘价开始，按原方向计算一小时变动，触及原止损时提前退出，跳空按更差价格计，扣除快照中的点差与往返成本。历史报价和下单条件不会被重新验证。未模拟撮合、挂单、动态退出和资金费。最多查询 24 个币种，结果缓存 5 分钟，未满期、行情缺失和入场失效均不计入均值。重复候选、相邻重评与同一市场下的相关标的不能视为独立样本。

### Budget editing and missed opportunities

Use Quick budget edit in AI decisions to open the existing editor. Save budgets only preserves other drafts, checks the original revision and requires confirmation according to the saved execution mode. Historical budgets remain unchanged. Review waits and rejections compares eligible skipped candidates with the original rule picks. It uses the last 24 hours within 48 cycles, up to 24 symbols and a five-minute cache. One-hour directional changes start at the next five-minute open and account for the original stop, spread and estimated costs. Missing or immature observations are excluded. These overlapping samples do not establish profitability or simulate execution.

### 组合决策对照与确认

候选对照给出当轮规则首选与防守姿态的 IOC 定仓结果。防守允许缩小风险的开仓，暂停仍禁止开仓。模型需比较首选与保留现金，说明等待条件。系统只从同一环境、配置版本和模式下最近六小时内上一轮有效计划提取同币种同方向的等待原因代码、价格和点差变化。旧模型原文不进入新提示词。解释字段仅供展示，缺失时仍兼容旧计划，执行依赖已验证的结构化动作、实时风控和原有授权。

预算差异及逐字确认共用站内确认框，取消或按 Esc 均不提交。中英文界面使用同一确认短语。

### Decision comparison and confirmation

The model compares the rule pick, cash and defensive IOC sizing. Same-side waits can provide recent price and spread changes across matching environments, settings revisions and modes for up to six hours. Model explanations never authorize orders. The review compares model selections, original rule picks and rechecks using the same price proxy. Groups overlap. An in-app dialog verifies exact approval phrases in both languages.
