# 扫描与量化统一风险定仓

统一模式默认关闭，部署代码本身不会启用。此次改动不修改 `.env`、线上数据库或已有仓位。启用后只影响新开仓；扫描信号频率和筛选门槛不变。

## 计算方法

单笔损失预算 = 当前账户净值 × 风险比例 / 100。

理论名义仓位 = 损失预算 /（入场价到止损价的距离比例 + 往返成本比例）。

理论保证金 = 理论名义仓位 / 杠杆。

例如净值 5000U、风险比例 0.2，预算为 10U。止损距离 2%、成本预留 24bps、杠杆 5 倍时，理论名义仓位约 446.43U，理论保证金约 89.29U。实际金额还要经过现有风控和交易所数量精度限制。该预算是估计止损损失，跳空和超预期滑点可能使实际损失更大。

扫描按开单前的已收盘 K 线结构确定并冻结预算止损，量化沿用策略止损。扫描原有后置止损、止盈保护继续执行，止损只能收紧，不能放宽预算边界。量化纸面交易使用独立纸面账户净值，交易所执行使用交易所账户净值。成本取统一预留和该执行路径成本估计的较大值。

## 配置入口

仪表盘「配置」的监控配置中有「扫描与量化统一风险定仓」；扫描和量化页面均提供「风险定仓与缩仓记录」入口。表单需单独保存，读取和编辑不会自动生效。

| 参数 | 默认值 | 含义 |
| --- | --- | --- |
| enabled | false | 是否启用统一风险预算 |
| riskPercent | 0.2 | 单笔风险占净值百分比，范围 0.01–2 |
| scannerMarginCapPercent | 10 | 扫描单笔保证金占净值上限，范围 0.1–30 |
| costBps | 24 | 往返成本预留，范围 1–200bps |

认证接口：`GET /api/entry-sizing` 读取配置和最近 100 条定仓记录；`PUT /api/entry-sizing` 校验并保存配置。运行时配置使用 `runtime:ENTRY_RISK_SIZING`；没有运行时覆盖时，可通过环境变量 `ENTRY_RISK_SIZING` 提供同结构 JSON。

既有风控仍然生效：量化单笔保证金、单笔损失、组合、相关组合、日内预算和同向敞口；扫描的周期保证金上限、短线信号额度、时段折扣；两条路径的账户、杠杆、流动性及数量约束。因此提高风险比例不一定会扩大实际仓位，可直接查看具体限制原因。历史回测未传入账户净值时继续使用原有分配规则。

## 审计与保护

记录显示预算、理论保证金、最终计划或成交保证金、杠杆、名义仓位、预计损失、冻结止损和逐项缩仓原因。扫描保留 AI 原始建议金额以供比较。旧订单不补造历史定仓记录。

提交前重新验证配置、净值及可用余额；配置变化或预算不足会阻止发送。成交后按实际数量和价格复核，超限沿用现有回滚／强制退出流程。量化和周期候选订单恢复时使用冻结预算并同步审计记录。配置与审计使用现有 `system_config`，无需数据库结构迁移。

多策略量化执行层从扫描器分配前的策略限额重新核算组合风险，避免在已批准的订单上限上重复应用高波动和策略健康度折扣。订单使用初次批准与最新复核限额中的较小值，成交和恢复使用冻结的订单限额。

OKX 的普通挂单和算法挂单列表共用独立的只读限流，每两秒最多启动 16 次请求。入场复核仍逐类读取完整分页，以新鲜结果确认挂单风险。

## 离线验证

以下测试使用临时数据库及模拟交易所，不连接真实交易接口：

```powershell
node --import ./tests/system/helpers/offlineTrading.mjs --import tsx tests/system/entryRiskSizing.test.ts
node --import ./tests/system/helpers/offlineTrading.mjs --import tsx tests/system/positionPoolOpen.test.ts --risk-sizing
node --import ./tests/system/helpers/offlineTrading.mjs --import tsx tests/system/positionPoolOpen.test.ts --risk-sizing --recovery
node --import ./tests/system/helpers/offlineTrading.mjs --import tsx tests/system/positionPoolOpen.test.ts --risk-sizing --sizing-race
node --import ./tests/system/helpers/offlineTrading.mjs --import tsx tests/system/positionPoolOpen.test.ts --risk-sizing --sizing-account-race
node --import ./tests/system/helpers/offlineTrading.mjs --import tsx tests/system/quantQueuedSubmission.test.ts
node --import ./tests/system/helpers/offlineTrading.mjs --import tsx tests/system/quantSimulationExecution.test.ts --risk-sizing
$env:QUANT_TEST_ALLOCATED_BUDGET = '1'
$env:QUANT_TEST_IOC_ESTIMATE = '1'
node --import ./tests/system/helpers/safetyPreload.mjs --import tsx tests/system/quantLiveExecution.test.ts
Remove-Item Env:QUANT_TEST_ALLOCATED_BUDGET, Env:QUANT_TEST_IOC_ESTIMATE
node --import ./tests/system/helpers/safetyPreload.mjs --import tsx tests/system/quantPendingOrders.test.ts
```

部署后仍需在测试网显式启用并观察实际定仓记录，再决定参数；本次开发未启用任何线上账户。
