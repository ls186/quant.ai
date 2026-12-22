# G1 扫描与前瞻复核

在仓库根目录运行一次。将数据库路径和 G1 首次上线的 Unix 毫秒时间作为参数传入。若服务中途重启，沿用该版本首次上线时间。要求数据库只有一个交易环境，且已启用 capture5 采集协议。

```sh
python3 scripts/scanner-g1-snapshot.py "$DEMO_DB" "$G1_START_MS" | node --import tsx scripts/scanner-g1-audit.ts
```

快照脚本以只读事务获取最近 24 小时及额外 1441 分钟的前瞻记录。中间数据含市场候选与回报证据，使用受信任的管道传输。分析进程不会连接交易所，不会写交易库，也不需要 API 密钥。

## 阅读结果

- raw 和 effective 覆盖最近 24 小时。按标的和行情来源选取首个互不重叠的窗口，未到期记录也占用窗口。复用线上结算证据校验和模拟成本模型。
- counts.postDeployment 和 counts.scored 是最近 24 小时内上线后的原始采集数与可复算数。violationCount 为空表示没有可复算的评分且未发现违规，不能据此认定验证通过。出现规则不一致时命令以非零状态退出。
- conflicts 统计发生在评分之前的方向冲突。symbolMinutes 按标的和 UTC 分钟去重，soleRsiOpposition 指方向的一侧只有 RSI 极值。不同阶段事件不能相加当作候选数。
- attempts 是采集尝试，bridge 是桥接终态。二者均不证明实际成交。成交数量、自然来源、手续费、挂单余量和保护单需另外复核交易所与执行账本。
- allGrades 是全窗口的结果，匹配时区分评分版本。g1 仅包含新版本有效窗口。有效窗口仍可能受共同市场行情影响。
- priorEffective 和 legacySensitivity 分别复核有标的字段的旧窗口与只有缓存键的旧窗口。后者仅在币安测试网来源、标的、周期和协议均一致时做敏感性分析，不修改历史数据。以旧最终分作为上界，无法还原全部旧过滤器和下游执行条件。S.limit 依次按仅观察、独立组不足、追价限级、分数上限分类，不等同于真实成交或收益预测。

## 回归

```sh
node --import tsx tests/system/scannerG1Audit.test.ts
```
