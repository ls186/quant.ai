# 入场保护与回测时序 / Entry guards and backtest timing

以下两个环境开关只有设为 `true` 才生效，默认关闭。两者均不改变已有仓位的退出条件。
Both environment switches default to off and require the literal value `true`. Neither changes exit conditions for existing positions.

| 开关 / Switch | 范围和作用 / Scope and effect |
|---|---|
| `QUANT_RANGE_GTX_COST_GUARD` | 15 分钟区间回归被动开仓，排除纸面与验证信号。按双倍往返成本复核原门槛，信号收盘后不足 60 秒、报价不足 5 秒且未穿价时才允许提交。 / For 15m range-reversion maker entries outside paper and validation, recheck thresholds at twice the round-trip cost. Require a signal younger than 60 seconds, a quote younger than 5 seconds and a passive price. |
| `MIDTERM_4H_SAME_SIDE_RISK_DECAY_ENABLED` | 加密 4H 新开仓在原保证金上限内，将预算除以一加同向持仓和活动挂单数。保留原同向数量上限。 / Divide the capped 4H crypto entry margin by one plus the same-side position and working order count. The original count limit remains in force. |

## 执行与回测 / Execution and simulation

- 两个开关均关闭时，原委托截止时间、信号与报价时效检查仍然生效。已受理订单到期后仍需核验终态，未确认的单据禁止重发。详见 [运行诊断](OPERATIONAL_REVIEW.md)。
- 美股三引擎回测使用已收盘 K 线生成信号。市价按下一根开盘价模拟，缺少相邻 K 线时放弃该笔入场。GTX 不自动延长有效期。到期落在小时线内时，优先按有效期内的 15 分钟数据判断。无法证明到期前触价的次数记入 `gtxIndeterminate`。K 线无法确认真实排队成交。
- 单边手续费和滑点参数以基点计。回测使用模拟成本，运营账本使用已核验费用，两者的收益不可直接等同。
- Original deadlines and signal and quote freshness checks apply with both switches off. Verify the final state of an accepted order after expiry. Never resubmit an unresolved order.
- The three equity engines generate signals from closed candles. Market entries use the next open and skip gaps. A GTX order keeps its original lifetime. A partial hour can use 15-minute observations up to the deadline. The counter `gtxIndeterminate` records touches whose timing cannot be established. Candles cannot prove queue fills.
- Fees and slippage are expressed in basis points per side. Simulation uses modeled costs. The operations ledger uses verified evidence.
