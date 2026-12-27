# SQLite 过程数据保留

系统在服务启动 60 秒后首次执行清理，常规清理仍每轮完成一小时后再次执行。仅扫描报表明细在两轮间另有每 10 秒一次的补偿清理。无需开启交易循环，维护任务也不调用交易所。在配置页的数据保留分组保存并重载后，下轮任务使用新值。修改 `.env` 后重启生效。数据库中保存的高级设置优先于环境变量。

## 配置

```dotenv
DATA_RETENTION_ENABLED=true
# 不显式设置时原始事件 14 天、报表明细 8 天。取消注释会将两表都设为 14 天。
# DATA_RETENTION_GATE_DAYS=14
DATA_RETENTION_SNAPSHOT_DAYS=60
DATA_RETENTION_PROCESS_DAYS=30
DATA_RETENTION_EVALUATION_DAYS=90
DATA_RETENTION_BATCH_SIZE=500
DATA_RETENTION_MAX_BATCHES=4
# 可选逐表覆盖，未列出的表沿用分组默认值。
# DATA_RETENTION_TABLE_DAYS='{"market_signals":45,"signal_reflections":0}'
```

过程和评估天数必须是 1–3650 的整数。扫描过程和组合快照天数允许 0–3650，0 分别关闭诊断清理或快照归档。批次大小范围 1–5000，每表批次数范围 1–100。无效配置会停止该轮清理并记录警告，不会悄悄使用更短的保留期。`DATA_RETENTION_ENABLED=false` 同时关闭定时清理和保留规则 CLI 的删除。

`DATA_RETENTION_TABLE_DAYS` 接受下表白名单中的表名，值为 1–3650 天或 0。0 跳过该表的索引准备、预览及删除。覆盖天数仍要求满足完成状态和关联保护条件。

启动和清理 CLI 对同名设置按 `startup:`、`runtime:`、环境变量的顺序取首个已设置的值，全部缺省才用默认值。必填保留参数的空串或纯空白属于错误。仅校验合并后生效的保留值。生效的环境或旧版运行配置有误时，定时和写入清理跳过本轮，清理 CLI 也会拒绝删除。CLI 在目标库读取配置失败时直接退出。高级设置保存或重载校验失败时保留上次生效值，已有非法 `startup:` 值会阻止启动。可选的 `DATA_RETENTION_TABLE_DAYS` 仍可用空串清除逐表覆盖。停用时请明确保存 `false` 或适用的 `0`，避免使用空串。离线复核命令为 `node --import tsx tests/system/reportGateStartup.test.ts`。

## 扫描报表明细

定时任务、清理 CLI 和扫描器写入后的行数整理共用同一规则。报表明细取 `DATA_RETENTION_TABLE_DAYS.scanner_report_gates`、显式 `DATA_RETENTION_GATE_DAYS`、默认 8 天中首个已设置的值。0 关闭到期清理，正数至少保留 8 天，覆盖 7 天报告和去重所需的额外 30 分钟。显式指定 14 天仍保留 14 天。全局关闭时两条自动路径都不执行。单独关闭报表到期清理时，原始事件行数整理会继续转存可用的报表证据。原始事件按表覆盖单独生效，短窗口也不会提前移除最近 8 天的 aggregator 报表来源。重复 JSON 键或非法天数会拒绝该轮配置。

报表明细每次按时间索引预读最多 500 行，写事务内复查到期时间、影子评估、市场信号和交易引用。按 UTC 日、gate_id、action、reason_code 将本次移除的明细计数累加到 `report_gate_daily`，与删除和额度记账一起提交或回滚。日汇总长期保留，只统计本版本上线后清理的报表明细，不代表所有原始事件。它不参与现有明细报表的查询。

`report_gate_budget` 按 SQLite 时间保留当前及此前 60 个分钟桶，定时、写入、CLI 和重启后的进程共享滚动一小时 10,000 行额度，最早一分钟整桶计入。每批独立提交。定时任务每次最多 125 行，完成后等待 10 秒再补偿，常规清理到期时合并执行，不追赶错过的时段。补偿任务不清理其他表，不执行快照归档、空间回收或检查点。写入路径每 5 分钟最多整理一次报表明细，最多 125 行，原始事件仍可分四批整理。行数配置只在确实缺省时使用 20,000，显式空值、非法值或读取失败跳过写入侧整理。CLI 每次报表清理最多 20 批，每批最多 500，仍受更小配置限制。首批允许完成，后续批次受 200 毫秒软限时约束，驱动锁等待可能更久。

`report_gate_cursor` 保存时间、行号、本轮扫描截止值和版本。候选查询在写锁外进行，同一事务核对版本、汇总、删除、扣减额度并更新进度。过期版本不能覆盖进度，额度耗尽时保留原位置。每十批复查一次开头，到达本轮末尾后回绕，解除保护的历史记录可再次进入清理。按默认节奏，在启动延迟和 SQL 开销合计不超过 200 秒时，一小时可处理约 340 批。即使最旧 30,000 行有引用，340 批中约 306 批向前推进，合计可越过保护区再处理约 8,250 行，超过每小时 4,099 行的目标。该估算要求后续存在足够可删行，长锁等待、大量保护行、更低的显式批量或新增量超过额度都可能导致积压。

从 `src/database/dataRetention` 同步调用 `getReportGateRetentionStats()` 读取进程内最近一轮报表清理快照，传入客户端可限定到该客户端，未运行返回 null。字段包括整轮删除行数 `deletedCount`、累计删除行数 `totalDeleted`、耗时 `durationMs`、毫秒时间戳 `updatedAt`、失败标记 `failed`、最近失败时间 `lastFailureAt` 和最早超期时间 `oldestExpiredAt`。写入触发一次报表清理，后续原始事件整理不会刷新报表快照。监控读取不查库。停用时检查快照时间，进程重启后内存统计重置。

清理结束后按索引探测最旧 501 行。`backlogRows` 包含受保护行，501 表示至少 501 行。`eligibleRows` 是探测范围内可清行数，截断时为下界，前 501 行全受保护时未知。缺索引等预检错误和执行失败发布失败快照，两项积压均为 null，保留累计删除数。监控遇到未知或跨越新的失败时间时应中断连续积压计时，不能将未知当作恢复。

### 备份与回退

1. 维护前停止写入并保留现场。使用 SQLite 在线备份、`.backup` 或 `VACUUM INTO` 生成一致副本。WAL 模式下不能仅复制主文件。在隔离副本执行 `PRAGMA integrity_check`，记录明细行数和引用、日汇总、分钟额度及游标版本，保留独立备份。
2. **旧版回退前必须先持久禁用全局清理并验证。** 在当前版本高级设置中保存 `DATA_RETENTION_ENABLED=false`，同时检查启动环境和已有的 `startup:DATA_RETENTION_ENABLED`、`runtime:DATA_RETENTION_ENABLED`，消除冲突，重启后确认生效值为 false。隔离验证旧版配置读取及定时、写入两路径均未删除明细，再切回旧版。验证失败时停止回退。**旧版运行期间禁止重新启用清理或运行删除 CLI**，旧版写入路径会绕过引用保护、汇总和额度。
3. 需要恢复明细时，先在隔离环境恢复同一时间点的 `scanner_report_gates`、`report_gate_daily`、`report_gate_budget` 和 `report_gate_cursor`，核对备份记录、后续交易和关联引用。避免用历史整库覆盖后续交易。确认新版本恢复、预览及引用检查通过后，才可在新版本恢复原有配置。

离线运行 `node --import tsx tests/system/reportGateSchedulerRecovery.test.ts`。测试缩短定时器等待，在临时百万行 WAL 库上跨进程检查保护前缀、重启、回绕、配置故障、备份恢复和并发额度。另运行 `tests/system/reportGateRetention.test.ts` 检查预检失败、恢复及故障回滚，`tests/system/forwardResearch.test.ts` 检查正常报表一致性。

## 组合快照分级存储

1. 最近 60 天保留原始组合快照。开仓已成交、已关联仓位依据、预留、执行意图或动作回执的周期始终保留在线原文。未结算、待确认和未知状态的周期也跳过。
2. 对已到期、已结束且无上述关联的周期，保留列表所需的标的、方向、触发来源、账户摘要和候选 ID。模型、用量、计划、拒绝原因和动作表保持原样。旧版决策保留全文。
3. 原始内容用 gzip 无损压缩后保存在同库 `ai_portfolio_snapshot_archive`，与主表按周期 ID 关联。写入前验证原始快照 ID，事务中读回、解压、核对 SHA-256 和逐字节一致性，最后复查状态与关联并替换主表快照。失败回滚，原文保留。每个周期一个短事务，每轮最多处理 100 条且不超过配置的候选预算。超过 2 MiB、压缩后无明显收益的快照保留原文。
4. 历史详情自动批量还原并校验。归档不自动删除，关闭归档后已归档的详情仍可读取。直接查库时，主表的 `snapshot.archive` 标记表示摘要，完整内容用 `readSnapshots` 读取。备份和恢复必须包含归档表，并使用 SQLite 一致性备份。归档与主库共用故障域，仍需独立备份。
5. 预览结果中的 `archive.matched` 是通过状态、时间和关联条件的候选数量，实际写入还须通过内容检查。`savedBytes` 是逻辑节省量估算，磁盘文件大小可能保持不变。

## 索引准备

启动初始化会复用现有索引，给不超过 10,000 行的过程表及引用表补建缺失的清理索引。每小时的任务不建索引。大表缺少必要索引时跳过对应清理并记录警告，可在数据库副本验证后于维护窗口运行以下命令。

```powershell
npm run db:cleanup:process -- --prepare-indexes
```

该命令准备索引和归档表，不删除记录，可重复执行。它只处理已经存在的表；后续首次启用相关功能而新建可选表时，需要再运行一次。缺少索引的表在自动清理中会被跳过，日志会包含该命令。其余已准备好的表仍会正常清理。

## 清理范围

| 类型 | 表 | 规则 |
| --- | --- | --- |
| 报表 | `scanner_report_gates` | 默认 8 天，保留受保护关联及长期日汇总 |
| 扫描 | `scanner_gate_events` | 默认 14 天，仅 pipeline、aggregator、forward。保留存在市场信号、影子评估或其他受保护关联的事件。扫描器行数上限采用相同保护，受保护数据可超过上限 |
| 过程 | `quant_events` | 默认 30 天，仅 evaluated 和 risk_config_observed，排除 signal、exit 前缀 |
| 过程 | `trading_signals`、`regime_signals` | 技术指标、市场状态记录，按记录时间保留 30 天 |
| 过程 | `market_signals` | 按信号时间保留 30 天，仅清理 `processed=1` 且无受保护关联的记录 |
| 评估 | `scanner_forward_evaluations` | 按 `outcome_checked_at` 保留 90 天，已结束状态为 resolved/checked/completed/unverified/invalid |
| 评估 | `scanner_forward_capture_attempts` | 按 `finished_at` 保留 90 天，仅 inserted/duplicate/failed，关联的评估仍在时保留 |
| 评估 | `scanner_gate_shadow_outcomes` | 按 `resolved_at` 保留 90 天，仅 resolved/unavailable |
| 评估 | `signal_reflections` | 按 `evaluated_at` 保留 90 天 |

截止时刻之前的记录才会清理，恰好等于截止时刻的记录保留。无法识别的时间、未知状态、未处理信号、未完成评估和 registered 捕获记录保留。关联评估和反思仍在保留期内时，对应原始扫描信号也保留；因此部分过程记录会超过 30 天。

扫描信号关联扫描决策、桥接订单、冷却回执、持仓周期候选、已接纳或不确定的桥接终态、美股代币自动状态，以及影子持仓/交易 `metadata_json.signalId` 时保留。执行摘要 ID 的精确匹配也保留。关联保护不受保留天数影响。旧表字段不兼容时该表清理失败并记录警告，不会绕开保护后继续删除。

**不在自动清理名单中的表一律不删除。** 包括实盘和影子成交、持仓、资金流水、账户历史、Agent/扫描决策、订单与恢复台账、幂等和冷却状态、桥接终态、风控配置，以及风控、开仓门禁事件和信号归因。未针对这些记录添加保留限制。

## 预览和手动执行

```powershell
# 预览全部符合保留规则的记录数量，不创建索引、不删除
npm run db:cleanup:process

# 执行一轮有限清理，要求已准备索引
npm run db:cleanup:process -- --execute
```

连接使用 `DATABASE_URL`，默认 `file:./.voltagent/trading.db`。命令行拒绝未知参数；`--prepare-indexes` 与 `--execute` 不可同时传入。

每张表每轮最多检查 `BATCH_SIZE × MAX_BATCHES` 个过期候选，默认 2000 条，实际删除数不会超过该上限。先在写锁外读取有限候选，再在删除语句中重新校验时间、状态和关联，每批独立提交并让出事件循环。内存游标让后续轮次越过已经检查的受保护记录；重启后重新扫描，修改天数也会重置对应游标。历史积压逐轮清理，所以预览的匹配总数可能高于单轮删除数。定时任务不重叠执行；退出时取消后续批次并等待当前操作结束。失败会记录表名和错误，下一轮继续尝试。

删除产生的空闲页供 SQLite 后续写入复用，不保证文件立即缩小。没有自动执行 `VACUUM`、重置库或修改交易状态。需要缩容时另安排维护窗口。

其他独立的手动工具（包括 `db:cleanup:signals` 和扫描器手动清理 API）保持原行为，**不受本功能的保护白名单和天数配置约束**。自动保留期限也不构成历史数据完整性的保证；长期统计或研究需要另做归档。

## 验证

隔离内存数据库测试：

```powershell
node --import tsx tests/system/dataRetention.test.ts
node --import tsx tests/system/dataRetentionScheduler.test.ts
```

测试覆盖真实基础 schema 的索引准备、时间边界、SQL/ISO 日期、配置、已完成和未知评估状态、交易关联保护、无索引跳过、只读预览、分批上限、受保护积压的游标推进、旧字段失败保护，以及调度重叠和停止取消。测试不访问现有数据库或交易所。
