# 原生止损巡检熔断排查

`native_stop_verification_failed` 表示巡检无法确认原生保护状态，可能发生于持仓查询、保护单核验、创建或清理阶段；原因码本身不能证明止损单丢失。

账户暂停新开仓，已有仓位仍由风控管理。成功巡检和进程重启都不会自动解除持久熔断。

巡检失败后，`system_config` 的 `safety:native_protection_failure` 保存同一次熔断的首个底层错误：

```sql
SELECT key, value, updated_at FROM system_config
WHERE key IN ('safety:account_halt', 'safety:native_protection_failure');
```

用 `haltTriggeredAt` 关联当前熔断，查看 `failedAt`、`stage`、`contract` 和脱敏的 `message`。`get_positions` 是持仓查询，`sync_position` 是某合约的止损维护，`cleanup_stop` 是已平仓保护单清理；`client_initialization`、`journal`、`protection_audit` 分别表示客户端初始化、持久提交记录和巡检证据写入失败。上线前发生的熔断不会补造诊断记录，应查询当时的终端日志。

Binance 签名 GET 的暂时网络错误（含请求超时）最多重试一次，重新生成时间戳和签名；重试失败继续报错并熔断。该网络重试不重放 POST/DELETE，不将未知止损状态视为成功。

处理底层故障后，通过仪表盘的恢复入口核验交易所持仓、普通挂单、条件挂单和本地持仓全部为空，再确认恢复。解除后自动交易可能重新开仓。不要直接删除熔断记录，也不要通过放宽风控阈值恢复。

离线回归：`npx tsx tests/system/nativeProtectionFailure.test.ts`、`npm run test:trading-safety`。

当前维护流程逐合约隔离故障：一份合约失败会立即暂停新增风险，同时继续维护其他合约。撤单后必须查询并确认终态才清理追踪；未知提交仍按客户端标识恢复，禁止重复提交。首故障诊断与完整的逐仓巡检证据并存，诊断保存失败不会解除账户暂停。

## SQLite 锁冲突

原生保护记录表初始化曾使用 `executeMultiple`，不经过运行时客户端的有界锁等待；巡检每轮创建新客户端，可能再次执行这段初始化。另一个连接短暂占用写锁就可能导致 `maintenance: SQLITE_BUSY` 并熔断，不能据此认定交易所止损单异常。

初始化现使用显式写事务批次，在开始事务时异步等待锁，并原子创建表、索引及不可篡改触发器。沿用 `DATABASE_BUSY_RETRY_MS`（默认 1500ms），不重放业务操作或交易所写请求；超过期限仍失败并保留熔断。初始化故障单独标记为 `journal_initialization`。此修复不自动解除已经发生的熔断，也不证明所有长期锁占用均已消除。

离线回归：`npx tsx tests/system/nativeProtectionContention.test.ts`，在独立临时数据库的真实连接间验证短锁恢复、无误熔断、完整触发器、持续锁超时及失败后重试。

## 日志完整性与重复监听器

此前每次 `createLogger` 都创建独立传输，模块集中加载时会重复创建线程并注册退出监听器；服务入口提高监听器上限没有消除这些重复资源。现在相同级别、颜色、时间格式和单行设置共用根日志，模块名称及子日志字段通过 child 保留，移除了入口的全局监听器上限调整。

日志适配器同时兼容 `(message, error/context)` 与现有 Pino 风格的 `(error/context, message)`；单独传入 Error 也保存原因和堆栈。此前风控协调器采用后一种顺序，终端可能只有“原生止损维护失败”的说明。此修复不修改故障分类、账户暂停或解除条件。

`npx tsx tests/system/loggerLifecycle.test.ts` 在测试和生产环境分别验证 80 个模块日志、级别隔离、格式隔离、环境覆盖、模块/子日志字段、两种错误顺序、脱敏，以及自然退出和显式退出时的刷写。

编译服务使用本地 OKX 503 夹具重现空仓查询故障，确认终端保留 `NativeProtectionError`、`get_positions`、HTTP/交易所错误码和堆栈，启动与重启均无监听器超限警告。浏览器、恢复核验、审计与零订单检查通过，服务已停止。见[联调证据](validation/logger-lifecycle-20260920.json)。本次未把历史 Windows 原生访问异常归因于日志线程，也未宣称已经解决全部进程稳定性问题。
