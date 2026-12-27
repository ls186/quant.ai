# 资源监控与告警

HTTP 监听成功后立即采一次，之后每 5 分钟采一次，关闭时停表。单进程只运行一个采样器，上轮未结束时跳过，计时器不阻止进程退出。仅发送通知，不改变交易、风控、清理、缓存或调度策略。

## 查看趋势

用已有仪表盘会话请求 `GET /api/healthz/details`，查看 `resources`。追加 `?history=1` 返回按采样顺序排列的 history，最多 288 条，默认约 24 小时。接口只读取内存，访问不会触发采样、重置低谷或发送通知。沿用仪表盘读鉴权和 no-store。公开的 `/api/healthz` 仍只返回 ok。

- latest.at 为 Unix 毫秒。若距今已超过两个 intervalMs，先检查进程和采样是否停滞。首次采样前 latest 为 null，单项缺失为 null，不能按零处理。重启后历史、积压计时、告警状态清空。
- rssMB 用十进制 MB，heapUsedMiB、externalMiB 用二进制 MiB。low1h 是截至最近样本的一小时内各自最低采样值，不保证捕获 GC 后瞬时低谷。判断持续增长时对比多小时历史及 cachePoints。
- loopP99Ms、loopMaxMs 复用 processHealth 最近 60 秒的计时器间隔（含约 20 ms 基线），两次采样间的短峰值可能遗漏。
- 根目录 statfs 的 diskFreeGB 用非特权可用块计算，diskUsedPct 为已用块占已用与可用之和的百分比。检查对应挂载点，注意保留块。Linux 的 availableMiB 来自 /proc/meminfo 的 MemAvailable，反映主机视图，不代表容器限额。swapInPages、swapOutPages 为 /proc/vmstat 在相邻采样间的换入换出页数差，首次、计数回退、断档或来源缺失时为空。非 Linux 缺少 proc 指标。
- cleanupBacklog 为待清理数量。连续正值累计 backlogHours，未知或间隔达到两倍周期时重新计时。已经告警时缺值不算恢复，直至明确读到零才解除。排查时结合清理任务最后成功时间及数量变化，区分持续到达和停止处理。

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

集成组在服务初始化时从 `src/services/resourceMonitor.ts` 导入 `registerResourceSources`。可以分别注册或合并注册，同名回调后者覆盖。

```ts
registerResourceSources({ cachePoints: () => lastTotalPoints });
registerResourceSources({ cleanupBacklog: () => lastPendingCount });
```

回调只同步读取内存中已汇总的非负安全整数。未接入、无有效快照或数据过期时返回 null，异常或非法值也视为未知。避免现场查库、扫描缓存或触发清理。无适配器时对应指标为空，积压告警不可用。

在无凭证、无 .env、网络隔离的临时工作区中，使用已安装的项目依赖运行以下命令。第一项用合成时间、计数和通知替身。第二项使用临时数据库和应用内请求验证匿名拒绝、授权读取与 no-store。共享门禁由集成组接入。

```sh
node --import tsx --test tests/system/resourceMonitor.test.ts
node --import tsx tests/system/dashboardReadSecurity.test.ts
node node_modules/typescript/bin/tsc --noEmit
```
