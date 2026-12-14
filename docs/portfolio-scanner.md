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
