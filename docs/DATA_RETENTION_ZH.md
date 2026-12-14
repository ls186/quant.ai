# SQLite 过程数据保留

系统在服务启动 60 秒后首次执行清理，此后每轮完成一小时后再次执行。无需开启交易循环，维护任务也不调用交易所。在配置页的数据保留分组保存并重载后，下轮任务使用新值。修改 `.env` 后重启生效。数据库中保存的高级设置优先于环境变量。

## 配置

```dotenv
DATA_RETENTION_ENABLED=true
DATA_RETENTION_GATE_DAYS=14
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
node --import tsx tests/system/dataRetentionCli.test.ts
```

测试覆盖真实基础 schema 的索引准备、时间边界、SQL/ISO 日期、配置、已完成和未知评估状态、交易关联保护、无索引跳过、只读预览、分批上限、受保护积压的游标推进、旧字段失败保护，以及调度重叠和停止取消。CLI 测试使用独立临时文件库。测试不访问现有数据库或交易所。
