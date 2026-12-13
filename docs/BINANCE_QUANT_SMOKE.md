# Binance 量化测试网生命周期验收

## Binance 测试网 REST 端点

签名请求和默认公开 REST 使用 Binance 官方测试网地址 `https://demo-fapi.binance.com`。历史域名仍接受为测试网公开行情覆写或备用地址。环境变量中的公开行情地址不参与签名路由。测试网落库仍保留 `binance:testnet` 来源，线上正式网保持 `https://fapi.binance.com`。[Binance 官方 REST 文档](https://developers.binance.com/en/docs/products/derivatives-trading-usds-futures/general-info)

## 分钟剥头皮执行延迟验收

`--minute-scalp` 使用新版 `minute_scalp` 的 1m 配置、30 秒信号期限、2 秒报价期限及 10 分钟持仓计划，注入符合成本空间的测试信号，复用实际开仓、成交核对、原生保护、平仓及清理流程。它不证明自然突破信号、完整扫描调度或盈利能力；正常验收主动退出，不等待 10 分钟到期。

```powershell
node --env-file=.env --import tsx tests/system/binanceSmokeTrade.test.ts --minute-scalp
node --env-file=.env --import tsx tests/system/binanceSmokeTrade.test.ts --minute-scalp --execute
# 有历史验收账本时继续该账本，保留冷却和亏损历史：
node --env-file=.env --import tsx tests/system/binanceSmokeTrade.test.ts --minute-scalp --execute --resume <原隔离目录>
node --env-file=.env --import tsx scripts/verify-minute-scalp-cleanup.ts <原隔离目录> <本次清理报告.json>
```

只允许 BTC/ETH、单个 1–20x 杠杆（默认 2x）、5–20 USDT 保证金上限；每次最多提交一笔开仓，禁止与候选、原生触发、回执丢失模式组合。20x 另验证部分退出。保持现有 WS 开关，WS 地址仅允许测试网默认地址，HTTP 守卫拒绝所有非测试网目的地及重定向。未修改 `.env`、实盘或业务账本。BTC 还受交易所最低名义金额限制，低杠杆小额测试可能应当被拒绝。

分钟模式支持 `BINANCE_SMOKE_SIDE=long`（默认）或 `short`，其他模式不接受 short。传输守卫要求分钟开仓为 LIMIT + IOC，验证对应 LONG/SHORT 持仓方向，并限制每次只有一笔开仓。报告 `cases[].minuteExecution` 保存冻结限价、成本估价、发送时实际报价/信号年龄；成交均价必须在限价内。延迟字段以传输实际开始时计量，不能从请求返回后的报价年龄反推。

可在完整开平仓结束、确认专用测试账户为空之后运行 30 轮只读关键段探针：

```powershell
$env:BINANCE_SMOKE_SYMBOL = 'ETH'
$env:BINANCE_SMOKE_LEVERAGES = '2'
node --env-file=.env --import tsx scripts/check-minute-scalp-submission-readiness.ts <报告.json>
```

探针复用实际适配器准备、报价校验、订单日志和发送前检查，但在订单 POST 到达网络前强制中止；网络只允许测试网 GET。它交替验证多空、默认每轮间隔 15 秒，可通过 `MINUTE_READINESS_ROUNDS`（1–240，默认 30）和 `MINUTE_READINESS_GAP_MS`（5000–60000，默认 15000）调整测量时长和压力；不改变任何风控期限。运行前加载实际执行器已提前加载的策略模块，不预取报价或缓存风险决策。使用独立证据库，不清理原交易账本的亏损/冷却。此入口只测关键段，不包含完整风控和成交，不计作额外成交样本。过期、盘口或配置拒绝均保留，任意拒绝导致退出码 1；报告应检查完整计划轮数，而非只看成功分位数。

`MINUTE_READINESS_SERVICE_AFTER` 默认 -1（不启动其他服务）。设为轮次序号可先测独立阶段、再加入同进程的真实服务，例如 90 轮中第 20 轮开始：

```powershell
$env:MINUTE_READINESS_ROUNDS = '90'
$env:MINUTE_READINESS_GAP_MS = '10000'
$env:MINUTE_READINESS_SERVICE_AFTER = '20'
node --env-file=.env --import tsx scripts/check-minute-scalp-submission-readiness.ts <长测报告.json>
node --import tsx scripts/summarize-minute-scalp-stability.ts <长测报告.json> <汇总.json>
```

组合测试在临时库启动真实 `MarketScanner`、`RiskCoordinator` 和产品 API 路由，本地服务器仅绑定 `127.0.0.1` 随机端口且只接受 GET；每 5 秒轮询账户、持仓、扫描器状态及健康接口。扫描器使用测试网 REST、BTC/ETH 白名单及分钟策略影子执行，保留默认粗筛/精扫节奏、过滤器和风控；不安装实盘信号桥、不启动 LLM/其他可选调度。关键段探针使用原共享执行锁，避免与订单恢复产生人为竞争。报告按来源记录实际 HTTP 和限流等待，保存扫描器状态、API 状态码和事件循环延迟，并在结束时关闭服务、等待已有请求结束。此为相关服务组合测试，不代表全部生产调度器或有真实持仓时的负载。

2026-10-19 的保护 IOC 修复、有限真实成交与只读稳定性样本见 [分钟策略验证](MINUTE_SCALP.md#保护-ioc-修复与复测2026-10-19)。

`--latency-baseline` 使用原有 `trend_pullback` 测试信号及相同计时、低杠杆、单次开仓约束，作为执行链路对照；与 `--minute-scalp` 互斥。对照模式的较长信号期限和报价期限均维持原策略语义，不能将其成交算作分钟策略通过。

每次预检采样 20 组账户查询及强制刷新持仓；报告 `latency` 包含成功/失败数量、P50/P95/最大值、完整工具耗时及订单提交到首次确认 `FILLED` 的本地观测时间。HTTP 耗时含响应体，工具耗时另包含本地限流排队和记账；交易所时间戳仅保存证据，不与未校准的本机时钟直接相减。小样本 P95 不能代替长期稳定性结论。失败及未提交的订单同样保留，不通过延长期限或删除历史取得通过结果。

使用专用空测试账户，先停止该账户的交易服务和其他下单进程。此脚本只允许 Binance 测试网；它不启动 AI 或扫描器，使用注入的测试信号验证实际执行链路，不评估策略收益。

前置配置：`EXCHANGE=binance`、`BINANCE_USE_TESTNET=true`、有效测试网密钥，以及足够的 `MAX_LEVERAGE`（默认测试 10x/20x，要求至少 20）。账户需已设置双向持仓，测试合约需为全仓；脚本不会切换这两项模式。

先只读预检：

```powershell
npx tsx --env-file=.env tests/system/binanceSmokeTrade.test.ts
```

预检打印实际模式、杠杆、数量上限与临时报告路径。下列命令才会在测试网上下单：

```powershell
npx tsx --env-file=.env tests/system/binanceSmokeTrade.test.ts --execute
```

默认 BTC、单次保证金上限 20 USDT、顺序验证 10x 和 20x。实际数量继续受单笔止损、组合、相关性、方向、日亏损及盘口限制，不为完成测试放宽风控。20x 包含部分平仓和剩余仓位退出。相邻开仓可能触发重入冷却；只对明确未提交的 `recent_close_cooldown` 等待 `eligibleAt` 后再尝试一次，最长接受 30 分钟等待，不删除交易历史或改变冷却参数。

可选环境变量：`BINANCE_SMOKE_SYMBOL`、`BINANCE_SMOKE_AMOUNT_USDT`（5–20）、`BINANCE_SMOKE_LEVERAGES`（逗号分隔、最多三个不同整数，10–50 且不超过账户配置）。旧的单项 `BINANCE_SMOKE_LEVERAGE` 仍支持。

每次默认在系统临时目录新建 `binance-quant-smoke-*` 账本，忽略原 `DATABASE_URL`，原交易库和 `.env` 不变。报告及数据库保留成交、实际手续费、仓位、委托恢复和保护单证据。异常时只处理本次账本中归属明确的仓位；未知委托查询恢复，不重新发原订单。清理未完成则退出失败，保留原目录并先核对，不能另建空库绕过未知状态重跑。

已清仓但测试被冷却等原因中断时，可继续使用原测试账本。例如单独续测 20x：

```powershell
$env:BINANCE_SMOKE_LEVERAGES = '20'
npx tsx --env-file=.env tests/system/binanceSmokeTrade.test.ts --execute --resume 'C:\Users\你的用户名\AppData\Local\Temp\binance-quant-smoke-原目录'
```

续测只接受临时目录中该脚本的已结束账本，并核对账户/网络；先备份原报告，再写本次报告，已有成交和冷却保留。`running` 报告及仍有持仓/挂单的账户不能直接续测；此入口不是任意故障的自动接管器。

结束必须核验交易所及本地无残仓、无普通单/保护单和待核对委托，然后恢复测试前的实际杠杆。返回非零或报告 `failed` 不算验收通过。跨多个续测报告的结果需一起检查；单次 `passed` 只覆盖该次选定的杠杆。

实际原生止损触发使用独立模式，默认只测 20x，也可通过上述杠杆变量指定单个值：

```powershell
npx tsx --env-file=.env tests/system/binanceSmokeTrade.test.ts --native-trigger
npx tsx --env-file=.env tests/system/binanceSmokeTrade.test.ts --native-trigger --execute
```

此模式注入 0.05% 价格止损的测试信号，只收紧本次退出距离，不改变策略配置或账户硬保护。挂单后最多等待 10 分钟，让市场行情自然触发；不会通过对敲、改价或人工平仓制造通过结果。未触发则测试失败并清理仓位，不能算止损验收通过。

通过要求：保护参数核验、条件单终态及触发时间、`actualOrderId` 与真实平仓成交一致、全部实际费用入账、量化退出事件完整、重复对账不重复记账、保护指针清理，并且整个正常测试只有一笔主动普通单（开仓）。空仓本身不足以证明止损触发。成交后先用正式对账路径回收本地仓位，再执行残留保护清理。参数依据：[Binance 条件单查询](https://developers.binance.com/docs/derivatives/usds-margined-futures/trade/rest-api/Query-Algo-Order)。

开仓成功响应丢失使用独立模式，默认 20x，只允许一次真实开仓提交：

```powershell
npx tsx --env-file=.env tests/system/binanceSmokeTrade.test.ts --lost-entry-response
npx tsx --env-file=.env tests/system/binanceSmokeTrade.test.ts --lost-entry-response --execute
```

测试守卫读取交易所成功回执后抛出网络样式错误，不把订单号交给执行器。正式恢复逻辑必须使用持久客户端标识找回原订单、核验成交和原生保护；不得重复开仓。随后验证部分平仓和剩余退出，保留原账户暂停。该模式不能与 `--native-trigger` 合用。它验证真实订单下的回执丢失，不代表物理断网或未知订单期间进程退出。

2026-09-20 复验已通过一个 BTC 多仓样本：20x、实际开仓 0.0021，分两次退出 0.0011 和 0.001；全部手续费 0.13520564 USDT，成交净盈亏 -0.17825564 USDT。最终本地与交易所无仓位/挂单/待核对委托，恢复原 3x 杠杆，暂停状态保留。此前保护查询返回 -2013 的失败记录不覆盖，也未通过放宽校验改判成功。见 [本次复验证据](validation/quant-lost-entry-response-retest-20260920.json)。

未知订单跨进程恢复可在回执丢失模式上附加 `--restart-recovery`：

```powershell
npx tsx --env-file=.env tests/system/binanceSmokeTrade.test.ts --lost-entry-response --restart-recovery
npx tsx --env-file=.env tests/system/binanceSmokeTrade.test.ts --lost-entry-response --restart-recovery --execute
```

提交由独立子进程完成；丢失回执并持久化未知状态后，子进程退出。监督进程必须等到退出事件后，才能通过生产恢复逻辑读取原账本、恢复订单及保护。报告记录两个 PID、退出/恢复时间与实际传输；子进程超时或失败会使本次验收失败，监督进程仍尝试核对与清理，不重发开仓。子进程加载完成后重新检查盘口，更新注入测试信号的参考买价，但不延长原信号期限或放宽生产限制。

2026-09-20 已通过一个 BTC 多仓跨进程样本，见 [验收记录](QUANT_PROCESS_RECOVERY_ZH.md)。这验证主动退出后由另一个进程恢复，不是强杀瞬间、物理断网或编译服务启动时接管未完成订单的证明。资金费归属、多币组合和策略表现仍需独立验收；各类验收结果不能互相替代。

## 验证单净利退出

```bash
node --env-file=.env --import tsx tests/system/binanceSmokeTrade.test.ts --validation-profit --execute
```

使用空的币安测试网账户和临时账本，默认 XRP、2 倍、最多 10 USDT 保证金。确认实际开仓与原生止损后，运行正常的止损监控入口。五分钟内出现 `validation_net_profit` 平仓事件且成交对账完成才算通过。行情未触发时执行有归属的清理，并报告测试未通过。

如果报告显示清理失败，保留原隔离目录。遇到 HTTP 418 时，等交易所返回的解封时间过去后，用原币种和原目录只做仓位核对、减仓清理和杠杆恢复。

```bash
node --env-file=.env --import tsx tests/system/binanceSmokeTrade.test.ts --validation-profit --execute --cleanup-only --resume <原隔离目录>
```

## 中长期候选模式

同一工具支持扫描候选的实际执行链路，避免另建一套下单和清理脚本：

```powershell
npx tsx --env-file=.env tests/system/binanceSmokeTrade.test.ts --candidate-profile medium_term
npx tsx --env-file=.env tests/system/binanceSmokeTrade.test.ts --candidate-profile medium_term --execute
```

档案只接受 `medium_term` / `long_term`，默认 ETH、20 USDT 保证金上限、2x 杠杆。可用原有环境变量指定币种和更小金额；候选测试只接受一个 1–5x 杠杆，仍须符合账户及交易所上限。不与原生触发、量化回执丢失模式混用。

测试注入带来源标识的候选，调用实际开仓工具，不调用 AI，也不覆盖行情或档案准入规则。发单前仍须通过真实已收盘行情、预算、精度、盘口及风险检查；交易所配置、订单、成交或保护不可核验即失败。传输守卫只允许一笔有持久客户端标识的候选开仓，清理只操作具有本次测试候选归属的仓位。

通过要求：候选关联实际仓位、v2 退出计划持久化、策略止损/止盈保持冻结值、原生灾难止损满足冻结风险约束、部分退出后仍为 `opened`、全平后为 `closed_feedback`，反馈与实际成交净盈亏一致，重复对账不增加交易。策略止损与原生灾难止损分别核验，两者不要求同价。

可在已结束的候选测试目录中继续另一档案，保留原有成交、费用和冷却历史：

```powershell
npx tsx --env-file=.env tests/system/binanceSmokeTrade.test.ts --candidate-profile long_term --resume <上次临时测试目录> --execute
```

量化模式和候选模式不能交叉续测。续测仍先确认交易所为空仓、无挂单；不清空旧记录、不解除账户暂停、不绕过准入。当前没有合格行情时，拒绝开仓是正确结果，但不计为完整成交验收。

杠杆 0 排查（2026-10-18）：GTC 测试网 `symbolConfig` 曾返回 `CROSSED`、`leverage: 0` 和有效名义金额上限，账户为双向持仓。只有 `setLeverage` 的设置前检查允许这个 0 值，随后必须显式设置目标杠杆并查询确认实际值。公开配置读取、直接开仓及设置后核验仍拒绝 0、缺失或非法值；未确认成功不得发单。只读 smoke 不会自动初始化合约，仍可能拒绝杠杆 0。离线回归 `npx tsx tests/system/binanceTradingConfiguration.test.ts` 覆盖初始化、设置后仍为 0、直接开仓拒绝和其他非法值拒绝。

2026-09-20：ETH 中期样本通过，2x 开仓 0.012，分两次各退出 0.006，实际手续费合计 0.02493609 USDT，净盈亏 -0.02517607 USDT（不含资金费）。后续 ETH 长期样本因横盘及确认项 2/3 被拒绝，零写请求；SOL 预检因交易所返回杠杆 0 被拒绝，同样零写请求。原失败记录保留。编译服务与浏览器展示正确候选状态及实际费用，重启后账本不变，三个视口通过；测试服务已关闭。见[实测证据](validation/binance-candidate-smoke-20260920.json)。

本轮未证明长期档案完整成交或逐仓资金费归属。联调观察到的 `MaxListenersExceededWarning` 后续已通过共享日志传输处理，见[日志完整性与重复监听器](NATIVE_STOP_TROUBLESHOOTING.md#日志完整性与重复监听器)。

## 2026-10-18 B12 专用测试网验收

20x BTC 小额生命周期通过：0.002 BTC 开仓、各 0.001 BTC 部分／最终退出，实际保证金 8.21234 USDT，净盈亏 -0.12436025 USDT。普通模式现复用已有 120 秒只读盘口等待，连续两次合格后仍进行完整入场及最终盘口校验，原风险阈值不变。

原生止损在同一账本续测，先等待 10 分钟平仓冷却，随后被 120 分钟连续亏损冷却拒绝，未发单；最早可在北京时间 2026-10-18 19:46:15.436 后重新评估，尚未通过实际触发验收。禁止删除历史或更换空库绕过冷却。最终独立核验零仓位／挂单／待核对记录，恢复原 3x、双向／全仓。守卫、类型及持仓一致性检查通过，未部署生产。完整失败记录、隔离账本和续测命令见 [B12 成交验收](../reports/backtest-execution-20261018/README.md)。

### 常规量化市价预算回退的保护 IOC

`--budget-ioc` 使用 Binance 官方 Demo 测试网和独立账本，只允许 ETH、5 倍、单次保证金至多 10 USDT。默认只读；`--execute` 每次最多提交一笔有持久化客户端订单号的 IOC 开仓。脚本在本进程启用 `BINANCE_QUANT_BUDGET_IOC_ENABLED`，注入按当时盘口构造的常规信号，确认同一信号的市价预算被拒绝、保护限价满足现有门槛。多空分开运行，前一轮清理完成后再切换方向。

```powershell
$env:BINANCE_SMOKE_SIDE = 'long'
node --env-file=.env --import tsx tests/system/binanceSmokeTrade.test.ts --budget-ioc
node --env-file=.env --import tsx tests/system/binanceSmokeTrade.test.ts --budget-ioc --execute

$env:BINANCE_SMOKE_SIDE = 'short'
node --env-file=.env --import tsx tests/system/binanceSmokeTrade.test.ts --budget-ioc --execute
```

验收同时核对订单流水固定的限价、交易所实际成交、整仓原生止损、双边手续费、全平与杠杆恢复。报告保留 `budgetIocPreflight`、`budgetIocExecution` 和交易所成交明细。盘口失效可在发单前结束，未知订单沿原账本核对。真实测试网成交记录见[多空开平仓验收](MULTI_QUANT_LIFECYCLE_AI_ZH.md#常规量化保护-ioc-测试网真实成交)。
