# 升级到 1.2

> [!WARNING]
> **本版仅供模拟测试，不建议接入实盘。** 模拟运行没有观察到策略订单自然成交，尚未验证带仓保护。以下操作仅限隔离副本和模拟账户。
>
> 默认回撤未扣除净划转，转出可能触发禁开或强平。可选的 Binance 原生 USDT 基准本金固定，修改 `INITIAL_BALANCE` 不会改变它。升级前请核对划转流水，无法确认时保持暂停。启动自检未完整覆盖普通挂单和条件单，须分别核对。量化日损统计可能漏掉手工 GTX 等渠道，须另外核对全账户损益。

先[核对旧库基准](ACCOUNT_HISTORY_BASELINE_ZH.md)。若旧库最高值为 1000、当前权益为 600，系统仍可能按 40% 回撤触发保护。升级不会识别或删除旧版默认本金，也不会解除已触发的熔断。

## 配置与行为变化

- **初始权益**。只有空账本且明确设置有限正十进制金额时才写入本金，例如 `INITIAL_BALANCE=300.50`。支持十进制指数，拒绝空值、零、负数、十六进制、带单位的字符串和溢出值。没有可靠金额时删除或注释该项，等待首条核实权益。历史正权益优先，重启或修改配置不会重置基准。已有 `.env` 中的 1000 仍是显式配置。纸面账户和影子试验另有设置。
- **权益与浮盈**。首次账户检查仍执行绝对权益止损。OKX 只读权益上界可用于确认触发硬止损，不用于推算收益或放行增仓。接入方先判断 `/api/account` 的 `equityVerified` 和来源，再读取余额。无可信基准或权益未核实时 `returnPercent` 为 null。浮盈缺失时 `uplMissing=true`、`unrealisedPnl=null`，`/api/history` 的 `unrealizedPnl` 也可为 null。显式零仍是零。旧记录中的零不会追溯改写。
- **持仓与预算**。Binance 基础币数量、OKX 与 Gate 张数按[三所估值规则](v1.2-position-budget.md)计入 USDT 预算。多空分别累加。遇到 `cross_engine_positions_read_failed` 时核对快照新鲜度、合约标识、乘数、精度与汇率，再考虑恢复增仓。减仓和保护仍须有可信方向、数量与下单规格。
- **WebSocket**。订阅和取消订阅按当前连接的需求排队、限速，只有匹配的成功回执才能确认状态。超时可能留下未确认的订阅，客户端会协调清理或重新订阅。发送成功、连接在线、收到行情均不能替代回执。行情订阅回执也不能证明订单成交。
- **Google 登录（可选）**。原有密码登录、管理员首次绑定和已绑定账号登录流程保留。配置 `GOOGLE_OAUTH_CLIENT_ID`、`GOOGLE_OAUTH_CLIENT_SECRET` 和 `GOOGLE_OAUTH_REDIRECT_URI` 后，服务端需要访问 Google 令牌端点和 `https://www.googleapis.com/oauth2/v3/certs`。仅接受通过 RS256 签名和声明校验的 ID 令牌。公钥不可用且缓存无法验证时，使用管理员密码登录并检查网络和系统时间。

## 迁移演练

1. 暂停新增风险，确认交易所原生保护和独立监控仍有效。停止所有写入进程，保存旧代码版本、锁文件、配置及一致性数据库备份。使用 SQLite 在线备份或停写后完整保存数据库及配套 WAL 文件。检查 `DATABASE_URL` 和独立记忆库，记录权益、峰值、熔断、仓位、挂单和保护单。
2. 在隔离目录恢复副本，禁止外连，移除真实凭证。确认环境变量及本地 `.env` 均指向副本，例如 `DATABASE_URL=file:./sandbox/rehearsal.db`。保留足够空间用于重建历史表。不要启动交易服务。使用 Node 20.19 或 22 在项目根目录执行以下命令。

```sh
npm ci
npm run build
npm run typecheck
npx tsx --env-file=.env src/database/init.ts
```

3. 初始化自动执行 `20261224_account_history_nullable_upl`，按需在事务内重建账户历史表并恢复索引和触发器。再次初始化确认幂等。以下只读查询用于比对升级前后的历史与列约束。升级后 `unrealized_pnl` 的 `notnull` 应为 0。空库仅在已显式配置时新增起点。

```sql
PRAGMA integrity_check;
PRAGMA table_info(account_history);
SELECT COUNT(*), MIN(id), MAX(id), MAX(total_value) FROM account_history;
SELECT id, timestamp, total_value FROM account_history ORDER BY id LIMIT 1;
SELECT value, updated_at FROM system_config WHERE key = 'account_history:configured_seed';
```

4. 核对首条权益、收益率、回撤和保护状态。若出现不支持的自定义表定义、迁移错误或对账差异，保持停写并查明原因。演练通过后才在维护窗口按同样流程升级模拟环境的目标库，核对实际订单与保护后分阶段恢复。不要用重置、平仓重置或交易所同步脚本代替迁移。

## 升级后的保护核对

在隔离模拟环境演练以下情况，逐项保留交易所回执和本地记录。

1. Binance 不支持原子改价时，核对旧单实际触发价。若收紧目标尚未生效，按[原生止损排障](NATIVE_STOP_TROUBLESHOOTING.md)处理。空仓后仍需取得与原提交匹配的条件单终态。
2. 单仓熔断期间继续核对账户权益。证据完整且触发账户硬止损时，降险可扩大到账户范围。权益不完整时保留原有降险范围，等待复核。
3. 对照[自动清仓归属说明](AUTOMATIC_CLOSE_OWNERSHIP.md)逐笔检查余仓。无法确认归属时保持熔断，由授权人员人工核对。

## 回滚

停写并另存故障现场。恢复同一时点的代码、锁文件、配置和数据库备份，避免混用新旧 WAL。按旧版锁文件重新安装和构建。旧版可能把 null 解释为零，不能直接复用已升级库。若备份后产生过成交、资金费或划转，先对照交易所流水补齐差异，逐笔确认仓位、未结订单和保护单，避免重复提交。确认基准与风控状态后再恢复执行。

回退不会撤销交易所订单。旧版可能自动平掉没有本地记录的同名仓位。若有未归属余仓、未决提交或未核实的条件单，保持自动执行关闭，保留有效保护和当前熔断记录。先在隔离副本核对备份之后的变更，确认旧版降险范围安全后才恢复自动执行。

## 测试环境边界

[示例配置](../.env.example)将 `BINANCE_USE_TESTNET`、`OKX_USE_TESTNET`、`GATE_USE_TESTNET` 设为 true。逐项核对实际生效值、端点覆盖、独立测试凭证和独立数据库。测试网会发送请求并可能产生模拟成交。仅关闭 `TRADING_LOOPS_ENABLED` 不能隔离全部策略或手动操作。离线验证使用 `npm run test:safety`，无需接入交易所。

Binance 测试网佣金可能使用默认费率。OKX 模拟交易与正式交易共享 REST 域名，私有请求使用模拟标头，公共合约资料仍可来自公共市场。三所的合约可用性、深度、费用和成交行为均可能与正式账户不同。组合 AI 执行仍仅支持 Binance，测试网与正式网分别确认。离线回归和模拟成交均不能证明真实成交或保护单已生效。
