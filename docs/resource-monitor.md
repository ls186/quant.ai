# 资源监控与告警

HTTP 监听成功后立即采一次，之后每 5 分钟采一次，关闭时停表。单进程只运行一个采样器，上轮未结束时跳过，计时器不阻止进程退出。仅发送通知，不改变交易、风控、清理、缓存或调度策略。

## 查看趋势

用已有仪表盘会话请求 `GET /api/healthz/details`，查看 `resources`。追加 `?history=1` 返回按采样顺序排列的 history，最多 288 条，默认约 24 小时。接口只读取内存，访问不会触发采样、重置低谷或发送通知。沿用仪表盘读鉴权和 no-store。公开的 `/api/healthz` 仍只返回 ok。

- latest.at 为 Unix 毫秒。若距今已超过两个 intervalMs，先检查进程和采样是否停滞。首次采样前 latest 为 null，单项缺失为 null，不能按零处理。重启后历史、积压计时、告警状态清空。
- rssMB 用十进制 MB，heapUsedMiB、externalMiB 用二进制 MiB。low1h 是截至最近样本的一小时内各自最低采样值，不保证捕获 GC 后瞬时低谷。判断持续增长时对比多小时历史及 cachePoints。
- loopP99Ms、loopMaxMs 复用 processHealth 最近 60 秒的计时器间隔（含约 20 ms 基线），两次采样间的短峰值可能遗漏。
- 根目录 statfs 的 diskFreeGB 用非特权可用块计算，diskUsedPct 为已用块占已用与可用之和的百分比。检查对应挂载点，注意保留块。Linux 的 availableMiB 来自 /proc/meminfo 的 MemAvailable，反映主机视图，不代表容器限额。swapInPages、swapOutPages 为 /proc/vmstat 在相邻采样间的换入换出页数差，首次、计数回退、断档或来源缺失时为空。非 Linux 缺少 proc 指标。
- cachePoints 仅为当前发现聚合器的滚动窗口点数。seriesKeys、hl20Keys 分别是序列与高低价缓存键数。sharedCandleKeys、sharedTickerKeys、scannerCandleKeys、scannerTickerKeys 分别反映两套实例的 K 线与报价键数。blockedDecisionKeys 是被阻止决策的去重键数。无聚合器时点数与对应键数为空，已有空实例为零。
- cleanupUpdatedAt 是清理快照的 Unix 毫秒时间。cleanupCandidates 包含引用保护行，cleanupBacklog 只计探针中符合删除条件的行。cleanupTruncated 为 true 表示达到 501 行上限，两项计数均按下界理解。截断且可清数为零时返回未知，因为后续可能仍有可清数据。
- backlogHours 按不同且递增的清理时间戳累计，重复读取不延长。报告专项清理默认间隔 10 秒，完整清理每小时调度。按完整周期另留 30 分钟偏差。两次采样间发生失败又重试成功时，新的 lastFailureAt 也会中断累计一次。快照龄或清理间隔达到 90 分钟、监控间隔达到两倍周期、失败、时钟回退或未知值会中断累计。已有告警仅在新鲜快照确认可清数为零时解除。

## 启动环境配置

`RESOURCE_INTERVAL_MINUTES` 接受整数 5 至 10，非法值使用 5。下表变量前缀分别追加 `_YELLOW` 和 `_RED`，重启生效。每个值须为正有限数，方向错误、相等或百分比超过 100 时整对回退默认值。响应中的 thresholds 显示生效值。

|前缀|黄|红|触发|
|---|---:|---:|---|
|RESOURCE_DISK_USED_PCT|85|90|≥ %|
|RESOURCE_DISK_FREE_GB|2|1|≤ GB|
|RESOURCE_AVAILABLE_MIB|768|384|≤ MiB|
|RESOURCE_RSS_MB|800|1000|≥ MB|
|RESOURCE_BACKLOG_HOURS|2|6|≥ 小时|

alerts 按指标保存当前告警。只在进入、升级、降级、恢复时经 sendNotification 发送 system.resource。黄为 warn，红为 error，恢复沿用解除前级别。磁盘两项独立判断。缺值保留已有告警。沿用通知开关、最低级别和投递渠道，状态表示本地检测结果，投递失败不重试，同级别持续期间不重发。每个进程独立去重。

## 集成与离线验证

服务调用 registerRuntimeResourceSources 注册当前实例。每轮采样遍历一次窗口计数，读取缓存键数和最近的有界清理结果，不触发查询或清理。详情请求只读历史。

运行 `node scripts/run-safety-suite.mjs resources` 验证监控、数据库和内存。门禁仅对 scannerMemory 开启 --expose-gc。scannerMemory 与 reportGateSchedulerRecovery 各自时限为 300 秒。运行 `npm run test:safety:fast` 覆盖详情鉴权、合成实例读数和通知异常隔离。完整 `npm run test:safety` 包含两组测试。
