# Quant Lab 回测边界与保证金

## 收线与结算

15m 按 15 分钟推进，4H 按 1 小时推进。K 线时间戳是开盘时间。交易要求开盘不早于窗口起点，且开盘加基础周期不晚于终点。窗口前数据仅供指标预热。聚合 1H、4H 和日线时要求基础 K 线连续且完整。BTC 基准、指标、三重屏障诊断、时间轴与期末平仓使用相同的已收线输入。期末按各标的最后完整 K 线收盘价及收盘时间结算，缺失尾部不向后补价。缓存文件增加 _closed 后缀，避免旧缓存留下的未收线快照污染后续窗口。

固定窗口追加未来数据时，除运行 ID、创建时间、耗时外，回放结果应一致。改变截止时间进行前缀验证时，只比对自然退出和截断时刻之前的重合权益点。截断本身产生的 end_of_test 退出另由固定窗口测试覆盖。

## 复现配置

通过 loadQuantLabSimulationInputs 加载时读取运行时配置。进程覆盖优先，其次为已保存值，环境变量兜底。沿用主线 runtimeConfig 缓存和回退行为。结果 config.marginSnapshot 保存以下三个归一化值。

| 字段 | 配置 | 单位与默认值 |
| --- | --- | --- |
| combined | ACCOUNT_GLOBAL_MAX_COMBINED_MARGIN_PCT | 权益比例，默认 0.90 |
| crypto | CRYPTO_GLOBAL_MAX_GROSS_MARGIN_PCT | 权益比例，默认 0.90 |
| side | CRYPTO_GLOBAL_MAX_NET_SIDE_NOTIONAL_MULT | 同向名义金额相对权益的倍数，默认 0 表示关闭 |

两个比例按主线将有效正值限制到 0.10 至 1.00。准入同时保留原 90% 上限、显式 grossMarginLimit 比例和可选 maxTotalMarginUsdt 绝对预算，取最严约束。可用 maxNetSideNotionalMult 进一步收紧同向限制。15m 杠杆默认 2，可传 leverage 降至 1。4H 沿用策略建议。单笔名义金额上限仍为 15m 的 40% 和 4H 的 30%。

重放时将保存的 config、相同历史数据、起止毫秒值和资金费率传给 runRange15mSimulation 或 runMidTerm4hSimulation。直接调用模拟器不查库，无快照时才用环境变量及默认值。通过加载入口重新运行会重新读取当前限制，保留显式更严限制。配置快照不包含行情数据。

## 准入与峰值

- grossMarginLimitPct 是有效比例上限，maxAdmissionMarginPct 是预留或成交时的最高占比。成交前移除本单预留，保留其余挂单并重新裁量，先记录成交瞬时占用，再处理同根止损。marginCapSkippedCount 统计因额度不足最低名义金额而跳过的次数。
- maxGrossMarginPct 还包括持有期间的收线估值和退出后的占用变化，可因浮亏或名义金额变化超过准入上限。以上三个字段单位均为百分数。非正风险权益禁止新增，非正净权益不计算比例。
- 峰值分母为结算余额加持仓净浮盈亏，包含尚未入账的部分止盈及资金费。准入额外逐仓剔除正收益，不以浮盈放大敞口。持仓按剩余入场名义与最近已收线估值中较大者除以杠杆。多空不抵销，同向限制另计挂单。新成交先按成交价估值，收线后更新下一步可用估值。

## 与真实账户的差异

线上联合占用用 max(0, 权益减 available)，已冻结订单隐含在可用余额中。历史行情没有账户快照，回测假设全部模拟挂单冻结并且只计一次。没有回放其他资产、其他策略、未冻结本地预留、交易所阶梯保证金、强平或盘中逐笔路径。绝对预算需显式提供，不自动读取线上策略账户。15m 仅模拟当根触价成交，4H GTX 才有跨根挂单。收线估值和保守同根止损无法给出逐笔真实峰值。收益曲线仍按策略结算规则记账。

## 离线门禁

在隔离目录执行以下命令，测试使用合成行情和离线账户。4H 挂单用固定的已评估信号隔离成交逻辑。另一个系统测试覆盖真实评估器的同步与异步一致性。

```sh
node --import tsx tests/system/quantLabBacktestWindowMargin.test.ts
node --import tsx tests/system/haltHardeningAndBacktestPerf.test.ts
node node_modules/typescript/bin/tsc --noEmit
```

根 tsconfig 默认只含 src。需要检查新增测试时，在临时 tsconfig 中继承根配置并把 src 和 tests/system/quantLabBacktestWindowMargin.test.ts 同时列入 include。
