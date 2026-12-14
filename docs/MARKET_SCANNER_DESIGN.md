# 市场扫描器、信号桥与组合 AI

[系统架构](../README.md#系统架构) · [组合与回测操作指南](portfolio-scanner.md) · [运行诊断](OPERATIONAL_REVIEW.md)

## 谁在运行扫描器

[运行控制器](../src/system/automatedRuntime.ts)在独立扫描交易和 AI 循环之间选择主模式。两条线路复用同一个市场扫描器。15m 和 4H 量化分别启动，共用账户风险限制。组合 AI 读取量化持仓和挂单计算风险，管理权仍归原策略。

| 运行方式 | 新开仓评估的来源 | 说明 |
| --- | --- | --- |
| 独立扫描交易 | 扫描信号 | 由独立扫描线路处理。不能同时作为组合事件源运行 |
| AI 循环，传统模式 | 传统决策调度 | 不启动组合事件桥 |
| 组合，周期驱动 | 周期任务 | 可从允许交易的币种构造候选，无需扫描器先发信号 |
| 组合，仅扫描事件 | 通过桥接的新信号 | 常规周期入场停用。持仓复核仍可运行，等待重评不开启 |
| 组合，混合驱动 | 周期任务和扫描事件 | 两者共用调度与预算。一轮记录的来源只代表该轮触发方式 |

组合线路还需区分影子和执行。影子模式只评估。执行模式仍受账户、交易所、持仓归属、预算、计划有效性等限制。可选 GTX 限价委托可能在成交前过期或被撤销。

## 从行情到订单

```mermaid
flowchart TD
    DATA["行情与候选池"] --> FILTER["过滤器链、方向证据、评级与去重"]
    FILTER --> SIGNAL["发出信号与流动性检查"]
    SIGNAL --> BRIDGE["信号桥与复核准入"]
    BRIDGE --> SOLO["独立扫描线路"]
    BRIDGE --> BATCH["组合候选批次"]
    BATCH --> QUEUE["时效、配额与统一调度"]
    CLOCK["周期任务"] --> QUEUE
    REVIEW["持仓复核（禁止开仓）"] --> QUEUE
    WAIT["周期等待条件满足后重评"] --> QUEUE
    QUEUE --> BOOK["账户、仓位、挂单与候选预算"]
    BOOK --> MODEL["组合计划与校验"]
    MODEL --> LOG["影子、等待或拒绝记录"]
    MODEL --> CHECK["执行模式复核与风险预留"]
    CHECK --> ORDER["订单回执、成交核对与保护"]
    ORDER --> LOG
```

图中独立扫描线路只标出分流点。复核请求可以评估已有仓位，不能借用历史信号授权新开仓。扫描触发的组合入场只能从本批符合条件的标的与方向中选择。

### 扫描和桥接

1. [市场扫描器](../src/scanner/marketScanner.ts)负责行情和过滤任务。白名单限定范围，黑名单模式可使用[加权发现](SCANNER_AUTO_DISCOVERY.md)。进入候选池只表示纳入跟踪。
2. [过滤管线](../src/scanner/pipeline/filterPipeline.ts)、[信号聚合器](../src/scanner/signals/signalAggregator.ts)和[去重器](../src/scanner/signals/signalDeduplicator.ts)处理结构、方向、评级与冷却。最低聚合等级、低流动性等级、桥接等级和 LLM 复核等级是不同条件。
3. [信号桥](../src/scanner/signalBridge.ts)调用[复核规则](../src/scanner/reviewGate.ts)。除主等级门槛，还要看目标周期、原始与有效评级、短周期回退等路径。通过等级检查后仍有高价值审查。具体信号以终止原因和后续调度记录为准。
4. [组合桥](../src/scanner/portfolioBridge.ts)要求 AI 循环处于主模式、组合选择事件或混合驱动、统一调度和扫描管线均开启。调度器每 15 秒同步运行条件。这个间隔不等于行情采样周期或模型调用周期。
5. [事件批处理](../src/scanner/portfolioSignals.ts)默认合并约 500 毫秒内的候选，提交的批次最多 5 条。失效信号、配额不足、配置或环境变化、混合模式临近周期任务，都可能阻止本批进入模型。

[受控 A 级复核和等待重评](portfolio-scanner.md#可选的组合准入路径)分别作用于桥接和周期计划。扫描回放复用受控 A 级判断，仅评估规则放行，无法据此推断模型选择和交易所成交。

### 组合决策与成交

[组合快照](../src/portfolio/snapshot.ts)计算各候选的风险预算，量化持仓和未成交挂单都可能占用额度。[相关性计算](../src/quant/correlation.ts)使用已收盘小时数据，样本缺失或波动不足时保守合组。看到 `group` 应先核对组成员、未成交挂单和行情覆盖。

[计划校验](../src/portfolio/planner.ts)最多允许选择一个符合条件的新开仓候选。预算通过后模型仍可等待或拒绝。保留现金不会自动平仓。[执行流程](../src/portfolio/executor.ts)还需核对状态并处理交易所回执。组合执行目前仅支持 Binance，测试网和正式盘分别受[环境校验](../src/portfolio/reservation.ts)限制。

## 排查未成交

| 观察结果 | 下一处检查 |
| --- | --- |
| 扫描器运行，发出数很低 | 区分未命中结构、方向冲突、低于聚合等级、降级和冷却。总拒绝与具体原因可能记录同一次评估，不能相加 |
| 发出信号，没有扫描决策 | 按信号时间和币种查桥接终止原因。`below_llm_min_grade` 表示未进入主 LLM 复核。若已放行，再查批次、时效和配额 |
| 周期有候选但无订单 | 核对每项预算和模型选择。`wait` 表示等待，`cash` 表示本轮保留现金 |
| 复评显示 `event_risk` | 查看快照的 `events`。[运行时](../src/portfolio/runtime.ts)也会为 `review_only` 设置阻断。仅有该标识和复评来源时，不能据此认定发生了宏观风险事件 |
| 已选择但未成交 | 核对执行校验、预留、订单意图、回执、挂单状态和成交。用保护单核验已成交仓位 |

控制台可交叉查看「信号扫描」「AI 决策」和「持仓/交易」。登录后可通过以下只读接口复核。进程计数可能因重启归零，历史记录还受环境和保留期限约束。

- `GET /api/scanner/status` 和 `GET /api/scanner/gate-events` 查看扫描状态和分阶段事件。
- `GET /api/decision-dispatch` 和 `GET /api/decision-dispatch/portfolio` 查看调度与组合轮次。
- `GET /api/decision-dispatch/portfolio/monitor` 查看组合监控。使用 `GET /api/open-orders` 和 `GET /api/positions` 复核当前挂单和持仓。

## 回放与验证

[扫描器回测](../src/backtesting/scannerLab/service.ts)比较同一时段内基线与候选参数的放行结果。K 线近似存在输入缺失，盘口相关规则应参考实采快照。AI 研究用于解释数据和生成受限方案，不逐笔模拟实盘模型。回放入选数无法预测真实成交笔数。只有[预览并确认](../src/backtesting/scannerLab/apply.ts)才会更新系统的扫描参数。
