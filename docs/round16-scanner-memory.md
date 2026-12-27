# 第 16 轮扫描器内存回收验证

基线为 5480060beada0b384de86afa5e72b64711a0028e，已用 fetch 和 ls-remote 核对 origin/main。分支为 round16/idle-memory。仅使用本地离线夹具，临时 SQLite 数据库和合成行情。未改共享门禁入口、策略或风控参数。

## 监控接入

以下接口均只返回数字快照，不触发清理、行情读取、网络或持久化。请复用已有实例。

- MarketDataAggregator.getResourceStats() 返回 seriesKeys、seriesPoints、hl20Keys、hl20Inflight。统计点数只按交易对遍历，不复制数据点。正常 process 清理中，最后一个点超过 24 小时才删键，恰好 24 小时保留。HL20 使用原有 120 秒 TTL。
- src/scanner/signals/signalAggregator.ts 导出 getBlockedDecisionDedupeStats()，返回 entries、ttlMs。精确保留 symbol、reasonCode、动态 reason 和首次记录起 5 分钟去重。到期可立即重录。每分钟回收，空表停表。
- sharedMarketDataCache 和 scannerMarketDataCache 各自的 getResourceStats() 返回 candleKeys、tickerKeys、tickerReads、currentFetches、expiredCandles、expiredTickers、evictedCandles、evictedTickers、maxEntries、ttlMs。每实例每类缓存独立应用 maxEntries，ticker 取消原 500 下限。tickerReads 是可合并读取的键数，currentFetches 只统计正在执行的 K 线读取。原 getStats().candles.inflight 还包含排队请求。过期和容量淘汰分别累计。按到期时间在读写时清理，空闲每 30 秒检查，空表停表。展示 peek 和统计不清理。

## 复现

Node 24.15.0，仓库依赖就绪。在仓库根目录分进程运行，测试均使用 offlineTrading.mjs。未启用 --expose-gc 时跳过堆断言。

~~~sh
node node_modules/typescript/bin/tsc --noEmit
node --expose-gc --import tsx tests/system/scannerMemory.test.ts
node --import tsx tests/system/discoveryCache.test.ts
node --import tsx tests/system/discoveryQuality.test.ts
node --import tsx tests/system/scannerIndicators.test.ts
node --import tsx tests/system/majorTrendCaptureABC.test.ts
~~~

本地全部通过。72 小时每分钟推进，含首尾共 4,321 步，每实例 276,544 个不同 ticker 键。容量 32 时每实例 K 线过期 2,336、容量淘汰 584，ticker 过期 32、容量淘汰 276,512。稳定期 series 23,057 键、24,497 点，HL20 32 键。再推进 24 小时加 1 毫秒并触发回收后均为 0。另测在途合并、过期优先、不同周期与指定收盘时间隔离、动态 RSI 拦截及真实临时库写入计数。

第 36 至 72 小时每 6 小时强制 GC 后 heapUsed 字节采样为 44914904、45015840、45031704、45006920、45010664、45008128、45009632。极差 116800 字节，测试容差 8 MiB。六种窗口逐分钟对照原始价格，4,320 次合成单周期交易的信号方向及逐笔累计盈亏一致，终值均为 -6。

## 局限

- 堆样本来自加速合成回放，不能推断线上 RSS 或长期实盘收益。成交模型为下一分钟按价差结算一个单位，不含手续费或滑点。测试直接驱动内部滑窗和清理，未跑完整实盘调度。
- 保留既有单序列超过 10,000 点截为最近 5,000 点的保护，高频下实际覆盖时间仍受此限制。未给有效期内的序列键或精确去重键增设强制上限，峰值取决于窗口内不同键数。全部在途的 K 线可暂时超容量，结算后重新收敛。
- 共享门禁和监控接线由集成组处理。未推送、合并或部署。
