# VergeX、NOFX 与 quant-ai-oss 的 AI 交易循环改造评审

2026-12-13 · 本仓库 `578b1ad` · [NOFX 固定版本 65e9037](https://github.com/NoFxAiOS/nofx/tree/65e9037b452707c216d9746ea2c942fd1843badc) · 范围为加密合约 AI 循环及其与扫描器、量化引擎共用的执行路径。

**建议在现有 AI 周期循环内增加组合决策选项。** 扫描器继续处理单标的事件。组合路径定期比较保留现仓、留出现金和选择新标的，模型提出一份计划，程序核验归属、风险预算与执行资格。首版沿用现有 AI 名额，先做只读对照。具体设计见第五章，交付与验收见第六章。

> 实施更新见第七章。前六章保留改造前的调查、复现和设计约束，原代码行号以基线提交为准。功能分支默认保留原有决策路径，未开通正式网组合交易。

## 一、先分清三个产品层次

[VergeX 官网](https://vergex.trade/)将自己定位为 AI 交易层，另有[策略发现页](https://vergex.trade/explore)。[NoFxAiOS 组织](https://github.com/NoFxAiOS)和[仓库说明](https://github.com/NoFxAiOS/nofx/blob/65e9037b452707c216d9746ea2c942fd1843badc/README.md)仍使用 NOFX 名称。Frontier 由人批准交易，Autopilot 可持续下单。本报告对标 Autopilot 的方向交易路径，不涵盖网格和人工批准流程。

公开提交可以追到 [5 月 25 日 README 增加 Vergex 关联](https://github.com/NoFxAiOS/nofx/commit/70db3f5ba332e287a2c4004e868db1e78b63f14a)、[8 月 15 日迁移方向变化 API](https://github.com/NoFxAiOS/nofx/commit/725408472c48b7d6f873582ada3bc14119905df9)、[同日简化方向交易](https://github.com/NoFxAiOS/nofx/commit/1019a2495322080d916757d8bee62d78bbae6e60)和 [10 月 4 日加入持有人胜率矩阵](https://github.com/NoFxAiOS/nofx/commit/943b62344220f57947961da4ea19945385ddb4f4)。这些证据支持品牌和产品演进上的连续性，不能确认整个 NOFX 已改名，或线上 VergeX 与公开代码逐行一致。本仓库 [package.json](../package.json) 标注源自 195440/nof1.ai，需独立判断代码沿革。

[数据客户端](https://github.com/NoFxAiOS/nofx/blob/65e9037b452707c216d9746ea2c942fd1843badc/provider/vergex/client.go#L27-L33)列出方向榜、当前方向、历史变化、成本与清算热图、资金流、持有人胜率等接口。[策略引擎](https://github.com/NoFxAiOS/nofx/blob/65e9037b452707c216d9746ea2c942fd1843badc/kernel/engine.go#L198-L229)通过 Claw402 接入 Vergex，也保留 nofxos 客户端。公开代码足以核对消费端逻辑，未验证信号生产算法、付费返回质量、历史可得性或收益。持有人胜率不能当作下一笔交易胜率。

## 二、NOFX 到底让模型决定什么

| 环节 | 公开实现和边界 | 对本项目的启发 |
|---|---|---|
| 候选 | [候选生成](https://github.com/NoFxAiOS/nofx/blob/65e9037b452707c216d9746ea2c942fd1843badc/kernel/engine.go#L716-L844)缓存方向信息，支持指定标的，自动筛选分支交错选择多空候选 | 区分全量方向证据和发给模型的短名单。跌出短名单不代表反转。多空都可见，允许一侧为空 |
| 上下文 | [交易上下文](https://github.com/NoFxAiOS/nofx/blob/65e9037b452707c216d9746ea2c942fd1843badc/trader/auto_trader_loop.go#L650-L704)读取该 trader 最近 10 笔已平仓交易和统计，结合[市场补充数据](https://github.com/NoFxAiOS/nofx/blob/65e9037b452707c216d9746ea2c942fd1843badc/kernel/engine_analysis.go#L45-L169) | 隔离各引擎成绩。重复给模型塞最近几轮文字容易放大先前偏见 |
| 提案 | [解析](https://github.com/NoFxAiOS/nofx/blob/65e9037b452707c216d9746ea2c942fd1843badc/kernel/engine_analysis.go#L280-L375)在缺少 JSON 时有回退等待的分支，[校验器](https://github.com/NoFxAiOS/nofx/blob/65e9037b452707c216d9746ea2c942fd1843badc/kernel/engine_position.go#L13-L105)限定六种动作，检查杠杆、名义金额和保护价等 | 让程序先看到整批意图。模型自报置信度不能代替风险预算 |
| 裁决 | [主循环](https://github.com/NoFxAiOS/nofx/blob/65e9037b452707c216d9746ea2c942fd1843badc/trader/auto_trader_loop.go#L261-L345)排序、限制标的范围、应用方向政策、再排序，每项复核运行状态与节流 | 先处理减险动作。只有确认成交并刷新账户后，才允许新单使用释放的名额 |
| 方向专属规则 | [信号策略](https://github.com/NoFxAiOS/nofx/blob/65e9037b452707c216d9746ea2c942fd1843badc/trader/auto_trader_signal_policy.go#L120-L203)在 `vergex_signal` 且存在快照时重建已有仓位动作。同向持有，反向、中性或榜内找不到时产生平仓动作。空仓只能按榜单方向开 | 模型可以放弃、等待或择时。已有仓位的常规退出由明确规则决定。此逻辑不能推广到所有策略 |
| 执行 | [仓位配置](https://github.com/NoFxAiOS/nofx/blob/65e9037b452707c216d9746ea2c942fd1843badc/trader/auto_trader_risk.go)可重算模型给定的杠杆和名义仓位。[开仓路径](https://github.com/NoFxAiOS/nofx/blob/65e9037b452707c216d9746ea2c942fd1843badc/trader/auto_trader_orders.go#L101-L171)在信号托管时跳过固定止盈，保留硬止损，设保护失败走紧急平仓核验 | 复用本项目按止损距离和成本定仓的能力。避免直接按配置上限用足仓位 |

三个容易误读的细节值得单列。

1. [快照测试](https://github.com/NoFxAiOS/nofx/blob/65e9037b452707c216d9746ea2c942fd1843badc/trader/auto_trader_signal_policy_test.go#L60-L164)区分整份快照缺失与单个标的缺失。整份缺失时该策略函数原样返回。主循环还可能在[候选为空时提前返回](https://github.com/NoFxAiOS/nofx/blob/65e9037b452707c216d9746ea2c942fd1843badc/trader/auto_trader_loop.go#L96-L124)。不能据此假设每一次掉榜都有独立、及时的平仓保障。
2. [普通节流](https://github.com/NoFxAiOS/nofx/blob/65e9037b452707c216d9746ea2c942fd1843badc/trader/auto_trader_throttle.go#L10-L133)包含 90 分钟最短持仓、3 小时噪声区和 4 小时再入场冷却等规则及例外。Vergex 路径绕开其中的平仓时间限制和再入冷却。注释里的回放得分不能外推到这里的品种、成本或周期。
3. 方向政策合成的持仓动作会写入 100 置信度。若与模型概率混在一起做校准，会高估模型表现。建议分别落库模型建议、规则裁决和交易所事实。

## 三、本项目的实际决策链

[周期调度](../src/scheduler/tradingLoop.ts#L3160)使用串行任务，周期启动要求处于 `trading_loop`。提醒和扫描事件也能进入 [runDecisionOnce](../src/scheduler/tradingLoop.ts#L2852)。[统一调度](../src/services/decisionDispatch.ts#L8)已有跨进程租约、去重、持仓指纹和补漏评估，配置默认关闭，[未启用时走旧路径](../src/scheduler/unifiedDecisionScheduler.ts#L83)。不能假设所有部署都有租约保护，也不宜同时打开两个互斥主模式。

[行情采集](../src/scheduler/tradingLoop.ts#L467)按标的循环获取 1m、3m、5m、15m、30m、1h 数据和衍生指标，部分有共享缓存。黑名单模式优先考虑允许范围内持仓和候选池。周期内先采集，再读取账户、账本差异和历史。模型服务[冷却检查](../src/scheduler/tradingLoop.ts#L2312)靠近实际调用，冷却中的周期仍可能负担前面的数据准备。应在确认无需持仓核验后提前跳过昂贵采集，同时保留调用前复核。

[主 Agent](../src/agents/tradingAgent.ts#L1543)会按策略装配工具。普通路径能查行情、开仓、挂撤单、创建提醒，部分策略还允许平仓或修改风控。专门的 RR 只读复核已用空工具集。扫描入场复评使用[冻结参数与 preflightId](../src/tools/trading/tradeExecution.ts#L2186)，可以扩展到其他增险入口。

[主模型调用](../src/scheduler/tradingLoop.ts#L2277)最多 20 步，工具可以在最终结论之前产生真实交易效果。[结论检查和恢复](../src/scheduler/tradingLoop.ts#L2386)会保留已经执行的事实，不带工具补写总结。这种恢复方式应保留。**最终文本不完整不能推断订单未发出，最终文本完整也不能证明已成交。**

现有[普通开仓检查](../src/tools/trading/tradeExecution.ts#L1762)已经覆盖 AI 名额、杠杆、再入场、亏损和方向反复冷却。[下单路径](../src/tools/trading/tradeExecution.ts#L3503)有动作意图，量化分支另有请求日志和恢复。改造应复用这些规则，避免为 AI 再维护一份相似但逐渐分叉的风控。

## 四、优先修复的执行问题

### 断网复现

在项目根目录运行 `node --import tsx scripts/inspect-ai-resting-offline.mjs`。[诊断脚本](../scripts/inspect-ai-resting-offline.mjs)使用仓库的网络禁用预加载器、内存业务库、临时运行时库和注入的模拟客户端。它直接测试服务函数，打印观测值，不以复现旧行为作为测试通过标准。没有调用真实模型或交易所。

[AI 被动挂单开关](../src/config/advancedSettings.ts#L122)默认关闭。实验显式开启，使用 Binance 模拟环境，普通全局杠杆上限 5，模拟请求 2 倍，订单量 1.01。结果仅说明在给定上下文调用服务会发生什么，不能据此推断线上模型调用频率、真实成交或损失。

| 场景 | 实测 | 修复后的验收目标 |
|---|---|---|
| control 正常对照 | 模拟发送 1 次，状态 open | 保持 |
| noSlots，AI 名额为 0 | 发送 1 次 | 0 次，记录 ai_max_positions |
| leverageCap，AI 上限 1 倍 | 发送 1 次 | 0 次，记录 ai_max_leverage |
| observation，行情观察提醒 | 发送 1 次 | 0 次增险操作。与已禁用工具的 RR 专项复核区分 |
| inventoryMismatch，账实不符 | 发送 1 次 | 0 次增险操作，继续核对与必要保护 |
| lostAck，发送阶段抛出模拟超时 | failed，下次巡检 checked=0 | 未决，按客户端 ID 查询，不重复提交 |
| partial，非终态累计成交 0.2 | 已记 filled_quantity=0.2，settled=0，positions 表 0 行 | 确认的 0.2 有归属、风险占用与保护，重复回报不重复入账 |
| cancel4h，4H 挂单后从 AI 上下文按币种撤单 | 模拟撤单 1 次 | 0 次，拒绝跨引擎撤单 |

### P0-A　统一授权与归属

[工具注册](../src/agents/tradingAgent.ts#L1634)把扫描复评的直接开仓换成受限工具，同时仍注册被动挂单。[挂单服务](../src/services/restingLimitOrderService.ts#L196)已有账户熔断、事件、档案杠杆、盘口、最大持仓和单笔风险检查，但缺少上述 AI 专属限制。[撤单查询](../src/services/restingLimitOrderService.ts#L535)限定环境和状态，未限定引擎。[4H 引擎](../src/services/midTermTrendEngine.ts#L469)共用该表，成交归属还会[读取自由文本特征](../src/services/restingLimitOrderService.ts#L619)。关闭 AI 新挂单开关也不能据此认定已有 4H 订单已隔离。

- 服务端写入不可由模型指定的 owner、environment、decisionId、candidateId、strategyVersion。存量单先与创建记录、客户端 ID 对账，归属不清时禁止 AI 撤改，保留独立保护职责。移除主 Agent 的[通用裸 ID 撤单](../src/tools/trading/tradeExecution.ts#L5267)，仅开放经归属验证的订单操作。
- 按轮次提供最小工具集。观察、账实异常、模型补写均不可增加敞口。仅允许对授权持仓提出减险建议。交易参数、监控开关及放宽止损等操作交给独立管理入口。对模型隐藏工具之外，执行服务仍需重新授权。
- 抽取普通开仓和 GTX 共用的准入规则，保留各自的盘口与成交方式检查。验证来源、方向、账户、候选有效期、开关、持仓指纹、配置版本、名额和风险预算。在改变杠杆前和实际发单前复核，利用 [Binance beforeSend](../src/services/binanceClient.ts#L889)。旧调度路径也需要可撤销的周期凭据，不能依赖可选的 dispatchContext。
- 在同一事务中预留账户和引擎名额及预算。未决单、待成交单与并发下单都要占用，部分成交按已成交和未成交余量拆分，同一意图避免重复占槽。用两个币种并发争最后一个名额验证，最多一个获准。独立风险引擎的减险操作不依赖模型。

### P0-B　恢复未知订单，保护部分成交

[提交过程](../src/services/restingLimitOrderService.ts#L448)先写 preparing，提交成功后改 open。发送中断或交易所受理后本地更新失败都可能走异常分支。[轮询](../src/services/restingLimitOrderService.ts#L714)只选 open。进程崩溃遗留的 preparing 还可能占用活动名额。[非终态增量](../src/services/restingLimitOrderService.ts#L793)只更新挂单表，当前路径在[结算后调用原生保护](../src/services/restingLimitOrderService.ts#L658)。这证明该路径存在保护时差，不能断言其他监控一定未介入。

币安明确说明部分 503 代表执行结果未知，另一些 503 才是失败，见[错误语义](https://developers.binance.com/docs/derivatives/usds-margined-futures/general-info)。[查询订单](https://developers.binance.com/docs/derivatives/usds-margined-futures/trade/rest-api/Query-Order)可使用 origClientOrderId。本项目已有 [getOrderByClientId](../src/services/binanceClient.ts#L1331) 和[量化恢复范例](../src/quant/orderRecovery.ts#L145)。

1. 发送前持久化请求摘要、唯一客户端 ID 和资金预留。可证明未发送或明确拒绝才释放。结果未知进入 uncertain。启动与运行期都扫描超时 preparing、uncertain、open 和未结算状态。先核对原单、成交和实际敞口，单次查无结果不自动重发。长时间不明则冻结相关增险并报警。
2. 优先验证简单策略。首次部分成交便记录并保护已确认数量，同时撤余单，查终态并补记撤单竞态的新增成交。不能等待撤单成功才保护。以成交 ID 去重，缺失时按累计数量和累计成交额计算增量，防止乱序回报倒退。首笔 0.2、重复 0.2、终态 0.35 的最终账本只能是 0.35。
3. 把成交、记账与保护确认分成独立状态。保护失败要重查、告警、阻断增险并按已有应急减险规则处理。验证断电发生在每个写入边界时都可恢复。持续报告首次成交至保护确认延迟、未保护名义金额乘时间、未知单年龄和跨引擎拒绝数。

## 五、AI 投资组合决策模式

### 5.1 产品定位和首版边界

**保留现有两个互斥运行模式。在 `trading_loop` 内增加可选的组合决策路径。** 每轮从整个账户出发，回答三个问题。当前已有风险是否值得继续承担？剩余预算应当留空，还是给哪个机会？下一次需要什么证据才能改变决定？

| 运行路径 | 决策起点 | 输出和权限 |
|---|---|---|
| 现有 `market_scanner` | 信号达到桥接门槛 | 保留按标的过滤、分级、直通或 AI 复评。无需改成组合调度 |
| 现有 `trading_loop` | 周期任务和提醒 | 保留原 Agent 作为基线，原策略与历史仓位的退出约束不变 |
| 拟新增的组合路径 | 周期性全账户复核，附带上次等待条件和新证据 | 一份跨标的计划。AI 只能建议如何使用 AI 预算，程序确定数量、杠杆、订单形式和能否执行 |
| 15m、4H 与账户保护 | 原有独立规则 | 对 AI 只读，全部计入账户风险，拥有各自的退出责任 |

[运行模式切换](../src/system/automatedRuntime.ts#L57)已有互斥机制。[扫描桥](../src/scanner/signalBridge.ts#L4427)会聚焦单一标的并覆盖策略为 scanner-driven。组合路径保留定期主动比较的能力，不依赖扫描信号、不启动第二个扫描器、不修改扫描桥的专用策略。

[AI 默认名额为 1、杠杆上限为 3](../src/quant/quantPositionOwnership.ts#L11)，运行值可以覆盖。首版不调大名额。即使 AI 只能持有一仓，仍须考虑量化仓和挂单带来的暴露。持有旧仓、留现金和选择新机会是互斥的资金用途。先解决这个选择，再评估多仓分配。

**首版控制范围**只比较现有可交易名单中的线性 USDT 合约。只接受已对账且明确授权的 AI 仓位。每轮最多一个新增仓位，禁止加仓、同轮反手、跨周期迁移、被动 GTX、通用撤单和修改风控参数。先做影子评估。上述限制为拟议实验边界，不改变现有其他策略。

### 5.2 代码核对后发现的五处约束

| 事实 | 对设计的影响 |
|---|---|
| [周期账本查询与投影](../src/scheduler/tradingLoop.ts#L2061)没有携带 source、opened_strategy、intent_note 或 ownerLabel。[格式化器](../src/utils/promptOptimizer.ts#L202)在缺失标签时回退到[归属判断](../src/quant/quantPositionOwnership.ts#L53) | 离线传入相同 UID，缺归属时显示“AI自管”，补 source 后分别显示 15m、4H 只读。这里复现的是输入误标风险。[平仓工具](../src/tools/trading/tradeExecution.ts#L4691)另有保护。先统一快照、提示词和执行授权的数据来源 |
| [全账户计数与聚焦持仓列表](../src/scheduler/tradingLoop.ts#L2085)分离，提醒可能只发送单个标的。[开仓范围](../src/scheduler/tradingLoop.ts#L2140)又受 focusSymbols 影响 | 单标的复评不能授权组合调仓。组合请求固定全账户范围，触发标的只是额外证据 |
| [账户摘要](../src/scheduler/tradingLoop.ts#L1060)的 totalBalance 不含未实现盈亏。[风险服务](../src/services/accountSafety.ts#L149)区分原生 USDT 和交易所权益，且可能锁定账户 | 预算读取核验后的风险口径，展示钱包余额、风险权益、可用保证金及其时间，避免重复计入浮盈。影子路径只读已产出的核验结果，禁止为采样调用有副作用的熔断逻辑。参照[币安账户字段](https://developers.binance.com/docs/derivatives/usds-margined-futures/account/rest-api/Account-Information-V3) |
| [旧循环在生成提示词前可能主动平仓](../src/scheduler/tradingLoop.ts#L2019)，[自主策略允许主动调整保护](../src/strategies/aiAutonomous.ts#L104) | 影子计划从只读快照分支生成，不额外调用一次旧循环。生产切换前逐条确认原持仓的时间退出、策略退出、账户保护和执行责任，禁止双重执行或漏掉保护 |
| [量化开仓会核验待成交订单](../src/services/pendingOrderRisk.ts#L107)，不能证明只减仓就阻止该次量化增险 | AI 的活动入场单可能影响另一引擎。首版先排除长期挂单，不削弱量化保护。另计被其他引擎占用名额和阻塞时长 |

### 5.3 每轮输入与信息边界

建议使用一个不可变的 `PortfolioSnapshotV1`。每个数值有单位、时点和来源。给模型的摘要与执行器使用同一份快照编号，原始行情和订单回执另存证据。

| 分区 | 必备字段或计算 | 无法核验时 |
|---|---|---|
| 身份与版本 | environment、账户指纹、modeEpoch、planCycleId、asOf、expiresAt、policyHash、snapshotHash | 拒绝相关计划。不得跨账户、热切换或配置版本复用 |
| 账户 | 风险权益、可用保证金、账户熔断、日内已用额度、总名额与 AI 名额、预留金额、未决请求 | 只允许只读分析和另行核验的必要减险 |
| 持仓 | positionUid、owner、可用动作、策略版本、数量与乘数、成本价、标记价、原始与生效止损、保护确认量、退出条件、指纹 | 归属不明只读，账实差异或未核验保护阻断新增风险 |
| 委托 | 客户端 ID、交易所 ID、归属、已成交与余量、是否确认为减仓、关联预留 | 未知状态继续占用，禁止按取消申请或超时释放 |
| 市场 | BTC/ETH 已收盘趋势、全池涨跌广度、波动分位、深度与点差、资金费率、事件窗口、数据覆盖率 | 标记 unknown。覆盖不足时不推断市场中性，不得扩大预算 |
| 机会 | candidateId、symbol、side、档案、预先定义的入场区间、结构失效价、有效期、成本、证据 ID、相关组及可分配上限 | 缺必需证据仅观察。缺失 OI 不用真实零代替 |
| 上轮假设 | thesisId、上次依据、反证、到期时间、已触发条件、实际成交与保护结果 | 按 UID 标明缺失，不让模型补造历史 |

**归属要按正面证据确认。** 新仓写不可变的 owner 与创建策略版本。旧仓利用订单、策略、来源和入场意图对账，不通过“没有识别为量化”推断 AI 有权操作。旧版归属判断依赖文本时只作迁移线索。多逻辑仓共用一条交易所仓位时，按合约和方向核对数量，账户敞口只计一次，减险必须绑定 UID 和可归属数量。

**市场摘要要能比较标的。** 从 [getSymbols](../src/scheduler/tradingLoop.ts#L116) 的允许池生成统一时点的轻量横截面，持仓即使退出允许池也保留复核。按同一持仓周期比较相对基准收益、趋势一致性、波动、预期交易成本和相关组。候选进入名单仅需符合数据、流动性、结构止损和交易资格，不要求产生扫描信号。初始实验可按方向各取最多 3 个深度样本，优先覆盖不同风险组。完整记录被截断者，留一个对照窗口评估漏选率。上下两侧均可为空。

程序从已收盘数据给出趋势、广度、波动和覆盖率。模型需解释证据冲突、指出哪种变化会推翻判断，输出 `pause`、`defensive` 或 `normal`。各档只允许使用预设风险系数，例如影子试验取 0、0.5、1。程序风险上限与模型档位取严。暂停新增风险不自动清仓，方向不明也不强迫选出交易。

### 5.4 模型提案与持仓生命周期

模型只读，单次输出严格的结构化计划。服务端先写入候选可执行的方向与条款。多空两种方案都有效时可提供两个候选 ID，模型可选择其一，也可全部放弃。下例假设已有一个 AI 仓和一个只读量化仓，AI 名额已满。

```json
{
  "version": 1,
  "snapshotId": "s17",
  "stance": "defensive",
  "evidenceIds": ["breadth_down", "btc_trend_up"],
  "reviews": [
    {"positionUid":"p8","action":"hold","thesis":"intact","evidenceIds":["support8"]}
  ],
  "choices": [
    {"candidateId":"c42","action":"wait","reasonCode":"no_slot","ruleId":"r42"},
    {"candidateId":"c19","action":"reject","reasonCode":"same_risk_group"}
  ],
  "preferred": "keep",
  "nextReviewRuleId": "r8"
}
```

- `reviews` 恰好覆盖每个 AI 可管 UID。只读仓单独作为约束输入。动作限定 hold、reduce、close。reduce 引用预设比例档位，close 和 reduce 必须引用当前可核验的退出依据，遵守开仓时冻结的策略权限。
- `choices` 覆盖本轮提供的候选，每个 ID 一次。动作限定 select、wait、reject。首版最多一个 select。`preferred` 取 keep、cash 或所选 ID。cash 表示不分配新预算，不产生隐式平仓。wait 引用已登记规则，触发后重新评估，不能直接发单。
- `stance`、`preferred`、逐仓动作和名额必须一致。禁止附带交易数量、杠杆、强制退出、账户 ID、外部工具或任意配置字段。解析失败、未知引用、矛盾方向、缺仓、多选或过期时拒绝整份可执行计划，记录具体原因。独立保护继续工作。
- 入场时保存假设与反证的版本、周期、观察条件和有效期。下一轮评估为有效、减弱、失效或数据不足。减弱优先复核，结构失效按原退出规则处理。跌出短名单、模型改变措辞或外部榜单失联都不足以直接平仓。硬止损、账户保护、紧急减险始终优先。

**一个名额如何换仓。** 当已有仓位假设仍成立，新候选排名更高也不能仅凭排名换仓。影子记录“保留、退出持币、换仓”三条路径及双边成本。首版只有现仓本身满足退出依据，才允许执行退出。待平、部分退出、未知回执都仍占槽。平仓终态且对账完成后，下一份新快照才可重新选标的。禁止原计划排队自动买入，也不在第一选择受阻后悄悄改买第二名。

### 5.5 程序如何裁决风险和数量

复用 [quant/portfolio.ts](../src/quant/portfolio.ts#L42) 的预算分层思想、[相关组](../src/quant/correlation.ts#L35)和 [calculateEntrySizing](../src/services/entryRiskSizing.ts#L49)。量化函数依赖 QuantSignal、量化策略止损和自己的日损数据，需将纯计算和来源适配分开，不应伪造量化信号或直接套用某一引擎配置。现有[统一风险定仓](ENTRY_RISK_SIZING.md)默认关闭，组合路径须显式配置并核验自身预算。

1. 汇总全部仓位及未决增险意图。分别给出多头名义、空头名义、总名义和净名义。多空对冲不释放总风险。参照[现有 exposure](../src/quant/portfolio.ts#L81)保守估计从成本价和标记价到保护位的较大损失，计入乘数与成本。已成交数量与未成交余量分开计，同一预留只占用一次。
2. 使用已收盘的 72 个小时对数收益、按多空方向调整的相关系数和 0.75 阈值构造连通组。缺样本或常量序列按相关合组。候选连接两个已有组时必须重算并集。上述是当前量化规则，可作为可重复的基线，后续再测试其他窗口。
3. 每个约束单独计算剩余量，最低为零。风险预算单位统一为 USDT。账户熔断、AI 名额、全局名额、所有权、冷却、保护状态、执行环境是硬条件，不能靠缩量绕过。

```text
单笔限额 = 核验权益 × 风险百分数 / 100 × 经裁决的档位系数
可批损失 = min(单笔限额, 全账户剩余, AI 剩余, 日内剩余, 相关组剩余, 策略剩余)
损失率 = |参考入场价 − 止损价| / 参考入场价 + 往返成本基点 / 10000
名义上限 = min(可批损失 / 损失率, 单方向剩余, 单币剩余, 总名义剩余,
              允许保证金 × 核定杠杆, 流动性容量)
合约数量 = 按交易所步长向下取整(名义上限 / 参考入场价 / 合约乘数)
```

日内剩余需定义结算日、已实现净损和未平仓预算，不能重复扣同一笔亏损。按成交量重算实际占用，以最终报价、价格精度和可用保证金复算，低于最小量则跳过。保留“获批上限”和“预计消耗”两个值。若超出可批损失，不允许自动放大杠杆或缩窄结构止损补足数量。跳空和异常滑点仍可使实际损失超出估计。

**可复算示例。** 在项目根目录运行 `node --import tsx scripts/inspect-ai-portfolio-offline.mjs`。使用合成 K 线、假设权益 5,000、风险百分数 0.2、正常档、两倍杠杆、入场 100、止损 98、成本 24 bps。账户预算 20，相关组预算 12。只读 BTC 多仓占用风险 8，AI 空仓，其他上限不约束。以下各行独立评估，禁止相加。

| 候选 | 相关组已用 | 可批损失 USDT | 理论名义 USDT | 理论保证金 USDT |
|---|---:|---:|---:|---:|
| A 与 BTC 收益同向同步 | 8 | 4 | 178.57 | 89.29 |
| B 与 BTC 合成收益不相关 | 0 | 10 | 446.43 | 223.21 |
| 相关序列缺失，保守合组 | 8 | 4 | 178.57 | 89.29 |

B 可分配额度更大，不代表 B 的预期收益更高。若 AI 只有一个名额，选 B 后不能再开 A。若未来增加名额并先预留 B 的 10，账户仅余 2，A 的理论名义上限降为 89.29。缺失行仅检验相关性模块，若其他必要证据缺失，整笔仍应拒绝。[离线脚本](../scripts/inspect-ai-portfolio-offline.mjs)调用仓库真实格式化、相关性和定仓函数，名额规则和预算组合是示例，不包含真实下单或并发证明。

### 5.6 调度与交易执行

**调度分工。** 周期请求使用 `periodic + ALL + dispatchKind=portfolio`，默认周期沿用现有配置。提醒、资金费率风险和补漏保留原触发范围，只能带来复核或减险建议。组合启用后要显式拦截旧 Agent 从这些分支新增风险。需要重选时请求一次全量评估，同一轮合并原因。扫描器的入场复评凭据不得跨模式使用。

[统一调度](../src/services/decisionDispatch.ts#L63)当前按 15 分钟桶参与去重，[运行入口](../src/scheduler/unifiedDecisionScheduler.ts#L19)还没有 portfolio 分支。组合任务使用环境、模式代次、策略版本和实际计划周期编号去重，避免短周期误合并。保留租约，区分排队过期和计划过期。当前统一调度默认关闭，拟议可执行组合路径仅在它启用且租约有效时工作，禁止悄悄回落到旧 Agent。影子计划不写正式持仓覆盖时间。[补漏退出](../src/scheduler/unifiedDecisionScheduler.ts#L63)在组合管理范围内保持只读，防止两个模型同时下达退出命令。

**执行顺序。**

1. 取得快照，生成完整计划，校验版本与动作权限。模型运行期间不得持有数据库写事务。计划只要有退出或减仓，首版该轮只执行减险，后续增险须重新规划。
2. 逐 UID 核对持仓指纹、未决退出和策略权限。调用既有平仓路径，保留原账户保护和交易锁。重复回执按成交 ID 去重。部分减仓后复核余量和保护，不提前释放名额。
3. 只有纯增险轮次才能创建持久化预留。短写事务内重新读取账户版本、活动意图、名额和每一项预算，唯一约束绑定环境、周期、动作和目标。量化、4H、普通 AI 和 GTX 都必须参与同一账户级预留，不能假定不同币种的执行锁能解决账户并发。跨路径未验证前保持影子模式。
4. 发送前按最新行情、交易开关、账户环境、配置摘要、保护状态和到期时间复核。价格离开允许区间、风险变大、旧单状态改变则取消授权。允许更小数量，禁止超出原批准值。调用现有执行适配器，确保最终请求与批准内容一致。
5. 已经可能发送的请求发生异常时进入 uncertain，按第四章恢复。新成交核验保护数量与方向后才记录完成。模型摘要失败不得重放交易。模式切换撤销未发送权限，已发送的请求继续恢复。

**存储与界面。** 拟新增以下记录，关联既有动作意图和订单日志，避免重复维护交易事实。

| 记录 | 最少存储内容 |
|---|---|
| ai_portfolio_cycles | 账户指纹、模式代次、周期号、快照摘要与受限证据引用、模型与策略版本、计划、校验结果、耗时与用量 |
| ai_portfolio_actions | 候选或 UID、原提案、裁决、限制原因、预估风险、既有 intentId、成交及保护引用 |
| account_risk_reservations | 唯一请求键、owner、风险组、名额、金额、余量、状态和修订号。过期不释放可能已发单的占用 |
| ai_position_theses | UID、入场假设、证据、反证、失效条件、下次检查规则及版本历史 |

配置中心在 AI 循环下增加“旧策略 / 组合影子 / 组合执行”，属于拟新增选项。默认旧策略。决策页同屏展示账户剩余额度、只读持仓、模型选择、程序否决原因、最终成交和保护。日志按模型提案、执行事实两条线展示。影子操作单独标记并排除出真实收益。

## 六、交付顺序与验收方法

| 交付批次 | 具体改动 | 验收与回退 |
|---|---|---|
| P0 权限与恢复 | 第四章问题，补齐 tradingLoop 和 promptOptimizer 归属投影，统一工具授权及挂单恢复 | 量化、手动、未知、AI 四类仓位逐 UID 验证。超时、部分成交、跨引擎撤单测试为硬门槛 |
| P1 只读快照 | 新增 portfolioSnapshot、portfolioPolicy 纯计算模块，接入账户保护结果、相关性、风险定仓和仓位指纹 | 固定输入可复算。名单打乱不改变程序裁决。同币多仓不重计、未知保护拒绝增险。可与 P0 并行离线开发 |
| P2 影子计划 | 独立 portfolioPlanner、严格 schema、只读工具集、审计表和对比页 | 模型拒绝、超时、重复 UID、只读仓被选中、引用过期均不得产生交易、修改风险配置或消耗真实提醒 |
| P3 测试网执行 | decisionDispatch、unifiedDecisionScheduler 增加组合类型，portfolioExecutor 连接共享预留与原订单恢复 | 两进程两个币抢最后一槽最多通过一单。每个写入边界模拟崩溃。配置切换、迟到响应、原生保护失败均有明确终态或在途恢复 |
| P4 效果评审 | 固定样本外对照、成本与故障复盘，评估是否允许后续受控切换 | 证据不足继续影子。回退先撤销新授权、核对未决单和既有退出责任，再恢复单一写入者。保护与对账持续运行 |

### 验证 AI 贡献

[执行快照](../src/services/executionSnapshotCapture.ts#L96)需要显式启用。现有[扫描回放](../src/scanner/research/capturedExecutionReplay.ts)不能还原当时的模型输出和订单队列。缺少快照时从只读前向采集开始，保存实际可见时间、模型版本、参数、候选与裁决。只在同一账户状态比较单轮计划，影子组合跨轮必须维护自己的现金、仓位、保护和挂单，不能每轮重置成真实持仓。

| 对照 | 固定条件 | 回答的问题 |
|---|---|---|
| A 现有 AI 循环 vs B 组合规则基线 | 相同时间、品种、初始资金、执行和成本边界 | 系统整体变化。B 采用预先冻结的同周期相对强弱排序、同分按成本与标的稳定排序，允许空仓 |
| B vs C 只增加 AI 选择与等待 | 完全相同的候选数据、资格、风险档位、定仓和退出 | AI 能否选得更好，避免的损失能否抵消费用和错失机会 |
| C vs D 加入 AI 风险档位 | 固定同一持仓复核和执行政策 | 收益改善来自降低风险还是择时能力，同时比较同等平均敞口 |
| D vs E 加入持仓假设复核 | 只改变普通减险建议，硬保护不变 | 是否减少无效换仓和过早离场 |
| E vs F 可选外部数据 | 仅加入当时可见的 VergeX 数据，计费与延迟入账 | 外部数据的边际贡献 |

主要指标为相同初始权益下逐日配对净损益差，含手续费、资金费、模型及数据成本，未平仓统一估值。真实成交价已含滑点时只另报滑点归因，不重复扣费。并列报告最大回撤、尾部日损、换手、平均风险占用、每候选净收益、等待后成交率、模型成本、P95 延迟、阻塞量化开仓次数和未保护敞口持续时间。无账单时报告用量与盈亏平衡成本，禁止按零费用算收益。

按时间滚动划分校准和留出，去除跨边界重叠标签，按趋势、震荡、高波动分层。预先登记主指标、风险容忍上限、交易成本假设与观察期。对连续日期分块配对重采样，报告 95% 区间。换仓评估必须包含双边成本、确认等待和名额竞争。若比较旧 GTX 路径，分别报告保守排队与乐观成交边界。持有人胜率、模型自评信心和单笔事后涨跌均不能替代组合对照。

**切换门槛。** 功能安全测试全部通过后方可测试网验证。模拟成交不能证明实盘收益。后续只有样本外净增益区间下界大于零、预先登记的风险约束达标且没有未解决的越权或订单恢复故障，才进入执行切换评审。若仅选币环节有效，只保留该环节，其他部分继续采用规则基线。

## 七、功能分支实施与验收

分支 `feature/ai-portfolio-decision` 从 `578b1ad` 建立。**默认 legacy，建议先用 shadow 收集证据。** 选择 shadow 或 execute 后，周期循环停止调用原交易 Agent。扫描器工作模式保留原入口。账户保护、独立量化引擎和订单对账仍在各自调度器运行。即使在 legacy 下，权限收紧、挂单恢复、账户写锁和原生保护修正也会生效。

### 操作与回退

1. 在配置页展开「AI 投资组合决策」，先核对自动循环总开关、运行模式、币种池、费用和风险上限。授权接口为 `GET/PUT /api/decision-dispatch/portfolio`。保存需携带当前 epoch，旧页面并发覆盖返回 409。交易凭据不进入模型。
2. 影子模式会调用模型并可能产生费用。AI 日志页提供规则基线、模型计划、持仓及保护、裁决和回执。每轮使用真实账户只读快照，适合单轮选择对照。跨轮收益需要下文的独立账本和成交轨迹。影子评估不会写入交易、预留、真实提醒消费或正式持仓覆盖记录。
3. execute 仅支持已配置的 Binance 测试网账户，并要求统一调度、显式确认和有效租约。切换账户后原执行授权不适用，按影子模式读取。测试网会提交模拟资金订单。程序没有按收益自动切换模式的入口。
4. 回退时先保存 shadow 撤销旧代次，核对所有 sending、uncertain、check_required 及保护状态。恢复按原环境运行，不自动补发或解除账户熔断。核实未决单、剩余仓位及退出责任后再保存 legacy。切换模式不会撤销交易所已有订单或平掉仓位。需保留新表和恢复代码，直到无未决订单。

### 组合模型默认设置

影子和执行路径共享[组合模型调用](../src/portfolio/completion.ts)。每次请求只接收一个 JSON 对象，不提供工具。对项目已适配的 `deepseek-flash`、`deepseek-v4-flash` 和 `deepseek-v4-pro`，包括带供应商前缀的模型名，默认发送 `thinking.type=disabled`。其他模型只发送通用的 `response_format.type=json_object`，需由所选兼容接口支持。原交易 Agent 的推理配置不受影响，启用组合的总开关仍默认保留 legacy。

单次输出上限 4,096 tokens，超时取计划剩余寿命和 60 秒中的较小值。模型调用不自动重试。只接受正常结束、非空且通过结构与权限核验的提案。截断、其他异常结束和空正文分别记为 `portfolio_output_truncated`、`portfolio_incomplete` 和 `portfolio_empty_response`。有模型回执时，审计记录保留用量、耗时、结束原因和请求模式。未收到回执的失败没有可核实的用量。

### 代码与约束

| 位置 | 实际行为 |
|---|---|
| [交易工具](../src/tools/trading/tradeExecution.ts)、[挂单服务](../src/services/restingLimitOrderService.ts)、[主 Agent](../src/agents/tradingAgent.ts) | 取消通用撤单、风险配置和紧急越权工具。AI 主动平仓核验 UID、来源与开仓成交。存量无 owner 挂单禁止 AI 撤改。委托和部分成交按同一订单累计，旧单继续巡检。 |
| [快照](../src/portfolio/capture.ts)、[特征](../src/portfolio/snapshot.ts)、[预算](../src/portfolio/policy.ts)、[日损](../src/portfolio/loss.ts) | BTC、ETH 为基准，使用已收盘 1h 数据，覆盖率低于 80% 或保护不明禁止开仓。按结构止损、保证金、方向、相关组和账户余量向下取整。上海日界统计负损，普通仓按已入账净平仓损益，量化逐笔手续费及已归集资金费按日入账，排除镜像交易。未知外部费用不能据此推断为零。 |
| [提案](../src/portfolio/planner.ts)、[运行](../src/portfolio/runtime.ts)、[观察](../src/portfolio/review.ts) | 单次无工具模型调用，严格 JSON 和证据绑定。多空各至多三个候选，每轮至多新开一个。等待条件为一小时内回到原候选价带且点差合格，最早一分钟后观察。同一快照合并一次复核。提醒、补漏和资金费风险只触发只读复核，下一周期重新选币。 |
| [账户准入](../src/portfolio/admission.ts)、[预留](../src/portfolio/reservation.ts)、[执行](../src/portfolio/executor.ts) | 所有相关增险路径共享按环境加锁的数据库写入权。组合另有逐单预留，旧引擎沿用其订单和意图表。存在未决操作或活动入场挂单时组合暂停增险。部分挂单采用保守占用，期间可能少开仓。只允许已有组合假设、开仓时与当前策略均授权的 AI 仓减险。到期假设只触发减弱复核，不自动平仓。 |
| [恢复](../src/portfolio/recovery.ts)、[审计](../src/portfolio/store.ts) | 入场流程为 reserved → sending → settled / released / uncertain。仅未发出且过期或已核验零成交的请求释放。按客户订单号、成交 ID、实际仓位和保护单核对。异常退出继续由既有平仓日志和账户对账处理，复核记录保留 check_required，不自动重试。 |

### P4 离线效果评审

使用 `node --import tsx scripts/evaluate-ai-portfolio.mjs study.json`。输入格式和可运行样例分别见 [校验与核算](../src/portfolio/evaluation.ts) 和 [合成轨迹测试](../tests/system/aiPortfolioEvaluation.test.ts)。只读取指定文件，不连接交易所、模型或 VergeX。

- `registration` 在观察期前固定初始权益、UTC 起始日序号、观察天数、校准期、隔离期、留出长度、分块天数、主对照、成本口径与风险上限。保存原始登记和输出哈希供复核。登记时间和费用真实性仍需外部凭证。
- `frames` 为连续、不跨 UTC 日界的观察区间。每帧给出开始、结束、当时的市场分层、期末标记价和每组独立轨迹。A 为旧循环，涉及 GTX 时提供 A_queue 与 A_touch 两组排队边界。B 从快照重算规则，C 只选择，D 可改变风险档，E 可减险，F 还要记录外部证据可见时间。各组按实际成交价计价，手续费为正数，资金费带符号。每组从空仓开始，账户、成交、保护、未决订单和模型输出必须对应本组自身历史。
- 核算器核验前后持仓、现金、未决订单和裁决，拒绝缺帧、重复成交、迟到提案与未来外部数据。不会用行情高低点捏造 GTX 成交或从同一个模型输出推测多组反事实决策。需要另行提供逐组前向或仿真轨迹。平均敞口归一化只作敏感性分析。缺账单时净收益和区间返回 null，列出已知成本后的盈亏平衡余量。
- 主指标为留出日配对差，方向为后一组减前一组。分块重采样 2,000 次，不跨隔离日。低于十个留出日、少于两个完整留出窗口、区间下界未超过零、风险超限或有未解故障，均保留影子。通过只产生 review_only。该工具不能证明输入成交的可实现性，执行授权仍需单独评审。

### 离线复验

```powershell
npm run typecheck
npm run build
npm run test:i18n
npm run test:safety
node --import tsx scripts/inspect-ai-resting-offline.mjs
node --import tsx scripts/inspect-ai-portfolio-offline.mjs
git diff --check
```

交易回归使用临时数据库、假凭据、断网预加载和模拟交易所。重点覆盖双进程抢最后名额、模型拒绝和超时、旧配置失效、等待去重、故障恢复、部分成交、止损缺失、按 UID 完成开平仓、授权接口、语言切换及效果核算。测试结果不能替代真实测试网成交验证。当前缺少真实模型、各对照组前向轨迹及费用账单，未得出收益提升结论。
