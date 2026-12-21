# 市场发现 D2 · 行情质量与独立归档

本批对应第二版方案 T6、T7。范围为加密永续分层扫描、共享缓存及独立研究归档。美股观察保留自身的盘口预算、过滤与交易白名单。没有向美股策略供数。

## 运行设置

| 环境变量 | 默认值 | 生效方式 |
|---|---|---|
| MARKET_DISCOVERY_QUALITY | compat-v1 | 设为 quality-v1 并重启，在 shared 模式对动态候选执行质量门槛 |
| MARKET_DISCOVERY_CAPTURE | false | 设为 true 并重启，分层粗筛独立记录发现批次 |
| MARKET_DISCOVERY_ARCHIVE_MB | 64 | 归档压缩文件总量上限，限制为 1 至 1024 MiB，按整段轮转 |

沿用 [共享调度说明](DISCOVERY_SHARED_ZH.md)。启用前核对交易环境、名单、生效模式和分层扫描开关。quality-v1 需要本轮分层粗筛确认的候选。未启动分层扫描或目录不可用时，扫描器不向动态评估交付未经确认的标的。固定白名单、独立量化、持仓保护与执行前复核继续使用原有权限链。关闭归档不会停止扫描，关闭信号也不会停止已有的发现采集。没有行情订阅时研究开关不会自行启动轮询。

恢复兼容排序可将 MARKET_DISCOVERY_QUALITY 改回 compat-v1 后重启。基础修复包括来源隔离、保留首次接收时间和丢弃迟到更新，兼容模式也生效。运行中不要通过切换行情源规避执行目录检查。

## 行情规则

- Binance 使用 closeTime，OKX 使用 ts，缺少可信时间时标记 receipt 并使用首次接收时间。Gate REST 使用首次接收时间。价格、盘口、成交额和处理时间分别记录。重复精扫不会给源行情续期。
- 价格与 24 小时计价成交额有效期取 90 秒，盘口取 30 秒。成交额缺失与零值分开。OKX 合约基础币数量乘最近价为估计值，保留来源标记。禁止将基础币数量直接作为 USDT 成交额。
- 双边价差按 (ask − bid) / 中间价 × 10000 计量。无盘口、反向、非正、时间超限的报价不能通过动态筛选。先按准入、成交额和涨跌幅筛选，再按成交额优先补齐最多 6 个盘口，等待上限 1500 毫秒。晚到结果不回填，底层请求可能稍后结束。
- 「信号扫描 → 市场发现 · 共享采集」展示最近粗筛、目录状态、质量合格数、盘口预算、兼容排序差异和归档缺口。GET /api/scanner/status 的 status.discoveryDiagnostics 包含 quality、costs 和 archive。quality 为最近一次动态粗筛，同批次使用同一个前池做兼容对照，reasons 保留排除原因，corrected 与 supplemented 分别列出成交额修正和盘口补齐。
- costs 键按消费者、数据源、请求类别、结果分组，累计计数并统计最近 128 次的 p95，最多 256 组。未标记的调用放在 default。缓存统计中交易所名后的 true 表示测试网，false 表示正式网，binance:mainnet 为独立主网行情源。订单、账户和公共盘口保持独立限流桶。

## 回放与完整性

位置为 `.voltagent/scanner-lab/discovery`。仅在粗筛结束时记录，精扫重用 snapshotId。每段最多 12 批，第一批为基线，其余保存相对基线有变化的字段，切换来源、配置版本或发生缺口时重建基线。队列最多 4 批。写入失败或队列满时累计 dropped，下一次成功写入会携带缺口。进程退出前尚未落盘的记录可能丢失。bytes 是累计写入量，包含重写压缩段，不能直接当作磁盘占用。

运行以下命令离线核对历史排序和上一轮候选保留情况。可附加目录和截止毫秒时间。工具不会获取当前行情或当前名单。

```powershell
node --import tsx scripts/discovery-replay.ts
node --import tsx scripts/discovery-replay.ts .voltagent/scanner-lab/discovery 1797782400000
```

- matches 表示重建顺序、来源、分数及候选时间与归档一致。comparable 还要求目录、报价和可见时间完整。不同账户、网络和版本的记录需分开解读。gaps 或 mismatches 非零时命令返回非零退出码。
- 归档保存粗筛入口可见的行情、目录及上市时间、允许集合、前池、门槛、配置、排名与排除原因。它不保存完整深度，depthComparable 固定为 false。信号归档用 discoverySnapshotIds 关联，旧信号报告仍由原扫描实验室读取。只有最终候选的旧报告不参与发现回放。
- 64 MiB 是保守初值。正式开启前需按本地市场规模采样每日压缩量、缺口及事件循环延迟后再调整。

## 离线验收

```powershell
npm run test:safety
npm run test:scanner-lab
node tests/discovery.browser.mjs
node --import ./tests/system/helpers/safetyPreload.mjs --import tsx tests/discovery.cost.ts
```

最后一条生成 reports/discovery-cost.json。使用 10 个模拟合约，每个合约分别由量化和信号各读取一次，对照组直接读取模拟接口，实验组消费同源事件。另用 12 个标的测试盘口预算。此样本衡量同源命中、输出一致性和请求上限，无法推断实盘收益、交易所延迟或长期影子覆盖率。
