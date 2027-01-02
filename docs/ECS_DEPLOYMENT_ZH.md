# Alibaba Cloud Linux 测试服务器部署与 HTTPS

适用范围：当前宝塔服务器上的 quant.ai。部署工具是本地 Node.js CLI + OpenSSH + 服务器 Python 标准库，不依赖本机 Bash、rsync 或宝塔 API 密钥，也不迁移现有进程管理方式。

## 币安测试网服务的 CPU 调度

仅适用于单核主机上的 `quant-binance-demo.service`。此实例由 systemd 托管，监听 `127.0.0.1:3110`。仓库中的 [CPU 配置](../deploy/systemd/quant-binance-demo.service.d/80-cpu.conf) 只作用于该单元。宝塔应用和其他交易实例保留各自的配置。

- 服务内的所有进程共享每 20 毫秒 17 毫秒的 CPU 时间。85% 是上限，主机繁忙时实际可用时间可能更少。
- 交易主进程使用 nice 0，报告工作进程启动后自行降至 nice 10。保留现有的 560 MiB 内存上限和报告预计算负载检查。
- 部署前核对服务身份、测试网环境及待确认订单。确认没有提交中的订单后，在仓库根目录执行以下命令。若目标文件已存在，先比较内容并保存旧版。

```bash
unit=quant-binance-demo.service
file=deploy/systemd/$unit.d/80-cpu.conf
install -D -m 0644 "$file" "/etc/systemd/system/$unit.d/80-cpu.conf"
systemctl daemon-reload
systemctl restart "$unit"
systemctl show "$unit" -p MainPID -p CPUQuotaPerSecUSec -p CPUQuotaPeriodUSec -p MemoryMax -p Nice
curl -fsS http://127.0.0.1:3110/api/healthz
```

当前服务器使用 cgroup v1。在 `/sys/fs/cgroup/cpu/system.slice/quant-binance-demo.service/` 核对 `cpu.cfs_quota_us` 为 17000，`cpu.cfs_period_us` 为 20000。用 `ps -o pid,ni,comm` 检查进程实际优先级。检查前瞻报告时，分别测量相同时间窗口的冷查询和预计算命中。冷查询期间记录首页响应、主进程事件循环延迟和 `cpu.stat` 的计数增量。周期长度改变后，限流次数不能直接横向比较。

若服务异常，恢复此文件的旧版。首次安装时可将该文件移出单元配置目录。重新加载 systemd 并重启该单元，核对原配额、扫描和执行对账状态。保留其他配置文件。

## 2026-12-06 安全变更

- SSH 使用公钥，服务器防火墙当前仅显式放行 Web 的 `80/tcp`、`443/tcp`。SSH 继续通过原服务规则访问。旧应用直连端口 `3000`、`3100` 和宝塔端口 `8888` 已移除公网放行。
- 通过本地 SSH 隧道访问宝塔，保持隧道打开后访问 `https://127.0.0.1:18888`。宝塔使用自己的证书。

```powershell
ssh -N -L 127.0.0.1:18888:127.0.0.1:8888 -i "$env:USERPROFILE/.ssh/id_ed25519" root@YOUR_SERVER_IP
```

- Nginx 站点已切换到验证过 RPM 签名的 Nginx `1.30.8`，沿用原站点和证书配置。宝塔原 Nginx 二进制和配置备份保存在服务器 root 私有目录。
- 公网 `/api/healthz` 仅返回 `{"ok":true}`。运行诊断和构建信息由登录后的 `/api/healthz/details` 提供。仪表盘账户、持仓和运行配置接口需要会话。
- 仪表盘 LLM 连接测试只使用允许的 HTTPS 服务地址，不跟随重定向。自建公网服务通过服务器环境变量 `LLM_TEST_ALLOWED_BASE_URLS` 配置，使用逗号分隔完整 Base URL。切换服务地址时需输入该服务的密钥。

## 已上线环境（2026-10-29）

| 项目 | 配置 |
| --- | --- |
| 访问入口 | https://your-domain.example.com |
| SSH | `root@YOUR_SERVER_IP:22`，公钥认证 |
| 系统 | Alibaba Cloud Linux 3.2104 U12，x86_64 |
| 资源 | 1 核，约 2 GiB 内存，20 GiB 根磁盘 |
| 应用根目录 | `/www/wwwroot/nof1` |
| 应用用户 / Node | `www` / `/www/server/nodejs/v24.11.0/bin/node` |
| 启动方式 | 宝塔现有 `npm run start` → `node dist/index.js` |
| 宝塔启动脚本 | `/www/server/nodejs/vhost/scripts/nof1.sh` |
| 宝塔 PID 文件 | `/www/server/nodejs/vhost/pids/nof1.pid` |
| 后端监听 | `127.0.0.1:3100` |
| Nginx | `/www/server/nginx/sbin/nginx`，当前 1.26.1 |
| 站点配置 | `/www/server/panel/vhost/nginx/your-domain.example.com.conf` |
| 证书目录 | `/www/server/panel/vhost/cert/your-domain.example.com/<版本>/` |
| 当前证书截止时间 | **2027-01-27 07:59:59，北京时间** |

DNS：`quant` A 记录指向 `YOUR_SERVER_IP`。阿里云安全组与系统 firewalld 均需允许 TCP 80、443；SSH 保持原有来源限制。HTTPS 上游不需要对公网开放 3100。现有 IP:3000 入口继续保留，仅将其转发来源头也改为覆盖客户端输入，防止启用可信代理后通过旧入口伪造 IP；其他站点配置保留。

本次实际配置：HTTP 308 跳转 HTTPS、TLS 1.2/1.3、HTTP/2、真实客户端 IP 转发，以及 SSE/WebSocket 所需的流式代理。Nginx 覆盖客户端传入的转发头，应用配置为 `TRUST_PROXY_HEADERS=true`、`HOST=127.0.0.1`、`HTTP_HOST=127.0.0.1`，避免公网直连后端伪造来源。

应用原黑名单包含回环地址，导致所有原反代请求 403。本次备份 `.env`、黑名单后，仅移除了回环地址记录，保留其他记录，使用现有宝塔脚本受控重启一次。配置备份：`/www/wwwroot/nof1/.deploy/proxy-20261029T015845-2da22a86/`（含秘密，仅服务器保留）。服务器环境配置为 OKX 测试网。未发布本地业务代码，未执行下单、平仓或数据库维护。

## 本机前提

在项目根目录用 PowerShell 执行。需要 Node.js、npm、`ssh`、`scp`、`tar`。SSH 私钥默认路径：`$HOME/.ssh/id_ed25519`；有口令时，先通过本机 `ssh-add` 加载。首次连接须人工核对主机指纹，工具使用 `StrictHostKeyChecking=yes`，不会自动接受陌生指纹或回退密码。

```powershell
node scripts/deploy-ecs.mjs --help
node scripts/deploy-ecs.mjs status
```

默认连接参数已经匹配当前服务器，可通过 `--host`、`--port`、`--user`、`--key` 显式覆盖。`--remote-root` 可用于读取另一目录的状态与发布预检；自动重启及代理配置仅支持上述宝塔 nof1 配置，不可用作其他服务的通用发布器。

## 上线与增量更新

### 1. 检查并构建

确保准备发布的业务代码已完成相应测试。如果代码涉及数据库结构变化，先在数据库副本上验证迁移，并安排维护窗口；本工具的回滚仅恢复发布文件，不恢复数据库。

```powershell
# 构建本地 dist/public-compressed，并对比服务器实际文件哈希；不更新应用
node scripts/deploy-ecs.mjs plan
```

预览输出 `changed` 和 `deleted`：前者为新增/变化文件，后者为发布范围内服务器多出的文件。删除项同样会备份。构建失败、依赖不匹配、异常路径或软链接会中止，不写应用目录。

已完成同一版本构建并确认产物后，可以使用 `plan --skip-build`；不要用旧的 `dist/` 发布新源码。

### 2. 增量发布

```powershell
node scripts/deploy-ecs.mjs deploy --apply --restart
```

该命令重新构建、比较实际远端 SHA-256、仅传输变化文件，随后在发布锁内备份旧文件、替换文件并移除多余文件。使用 `www` 用户启动原宝塔脚本，验证 `/api/healthz`，成功后输出 `release` ID。无文件变化时不上传、不重启。自动健康检查最多约 3 分钟，另有 SSH/进程停止时间。

工具只发送 `dist/`、`public/`、存在时的 `public-compressed/`。它不发送或删除 `.env`、`.voltagent/`、`logs/`、`node_modules/`、`data_cache/`、IP 黑名单或证书。压缩静态资源属于发布范围，可移除旧构建遗留的 `.br/.gz`。

发布会短暂停止原进程，不是零停机发布；不使用 PM2 cluster/滚动双实例，避免重复交易循环。若原进程无法优雅退出，拒绝强杀及重复启动。新进程启动/健康检查失败时，恢复旧发布文件，再尝试启动旧版本；错误中会明确报告服务是否恢复。

### 3. 完整传输构建产物

现有服务器首次采用该工具，或希望完整上传构建产物时：

```powershell
node scripts/deploy-ecs.mjs deploy --full --apply --restart
```

`--full` 仅控制传输量，仍做备份和依赖检查；无变化不会为了全量传输而重启。这不是裸系统自动安装程序。当前服务器的 Node、npm 依赖、`.env`、持久化数据和宝塔进程定义均已就绪。

如果未来迁移到空服务器，先准备同样的项目目录、用户和宝塔启动/PID 配置，上传 `package.json`、`package-lock.json`（以及锁文件引用的本地 vendor 包），使用目标 Linux/Node 安装生产依赖、手动配置服务器 `.env` 和数据目录，再执行上述上线流程。不要上传 Windows 的 `node_modules`。

### 4. 依赖变更

预检会检查本地 `package.json` 与 lock 的依赖声明一致，并对比服务器与本地锁文件的 **Linux x64 兼容依赖指纹**。明确只支持 Windows/macOS/其他 CPU 的条目不参与比较；这允许本项目 Windows 专用 libsql 补丁与 Linux 服务器共存。Linux 可用依赖、完整性字段或声明发生变化，仍拒绝发布。

工具不会自动在运行中的服务目录执行 `npm ci`。若确实需要更新 Linux 依赖，在维护窗口通过宝塔停止原项目，备份旧 `package.json`、lock 和依赖目录，上传相应依赖清单及本地 vendor 包，使用现有 Node 环境执行 `npm ci --omit=dev`，再通过发布命令更新产物并恢复服务。停止后的 PID 文件可保留；工具检查旧 PID 未被其他进程复用且端口空闲后才允许启动。

当前默认启动仍需保持 `npm run start` 指向 `node dist/index.js`。维护脚本若依赖 `tsx/src`，应保留单独维护检出或另行构建，不能假定运行包包含它们。

## 回滚

```powershell
node scripts/deploy-ecs.mjs status
node scripts/deploy-ecs.mjs rollback --release 这里替换为发布输出的ID --apply --restart
```

备份位于 `.deploy/releases/<ID>/`。只允许回滚当前成功发布，按反向顺序逐次回退。回滚需要短暂停机及健康检查。常规发布不会清理历史备份。剩余空间不足以容纳备份、变更文件及 128 MiB 余量时拒绝发布。

### 单独清理旧回滚文件

先使用与发布相同的目标参数预览，核对 `removed_releases` 和 `freed_bytes`，确认无需再回退到这些版本之前才执行第二条命令。

```sh
node scripts/deploy-ecs.mjs prune --keep-releases 5
node scripts/deploy-ecs.mjs prune --keep-releases 5 --apply
```

`--keep-releases` 仅用于 `prune`，允许 1 至 100，默认保留最近 5 次回滚。执行时在发布锁内重新检查当前版本链与备份清单。版本链断裂、循环、清单异常或发现未知文件时停止清理。清理只移除本工具在当前链上明确登记的旧备份文件，保留 `release.json`，将 `success` 更名为 `pruned`。回到这个版本后不能继续向前回滚。

手工目录、`pre-*`、旧版未登记的备份和当前链之外的版本均由运维人员单独核对。已移除 `--keep-pre` 参数。请勿清空整个 `.deploy/`。

## 证书部署、续期与验证

首次部署或续期时，把 Nginx 格式证书 ZIP 放到本机项目目录；当前归档为 `your-ssl-cert-bundle.zip`，必须包含 `your-domain.example.com.pem` 和 `your-domain.example.com.key`。

```powershell
node scripts/deploy-ecs.mjs https
node scripts/deploy-ecs.mjs https --apply

# 下次续期使用新的归档
node scripts/deploy-ecs.mjs https --cert 新证书_nginx.zip --apply
```

工具检查证书域名、至少剩余 7 天、证书与私钥匹配，写入独立版本目录。私钥仅在受 SSH 保护的传输和服务器 root 目录中处理；临时归档执行后清理。Nginx 配置校验通过才热重载，校验失败恢复旧配置。续期不重启交易应用，不需要再次执行 `proxy`。证书不会自动续签，请在截止日期前重新申请并运行上述命令。

`proxy --apply` 是本次修复可信代理与监听配置的一次性操作，会备份 `.env`/黑名单并重启；日常发布和证书续期不需要执行。

```powershell
# 本机验证：正常信任链、HTTP 跳转、HTTPS 首页/健康接口、敏感路径、DNS
node scripts/ops/verify-https.mjs
```

验证器直接连接默认服务器 IP 并用域名进行 SNI/主机名校验，不关闭证书验证。DNS 结果单独报告：HTTPS 成功但 `dns.matches=false` 时，应检查本机 DNS、负缓存或网络代理。自定义目标可传 `node scripts/ops/verify-https.mjs IP 域名`。

服务器还可直接验证实际域名解析链路：

```bash
curl -I http://your-domain.example.com/
curl -fsS https://your-domain.example.com/api/healthz
/www/server/nginx/sbin/nginx -t
```

## 日志与磁盘

```powershell
node scripts/deploy-ecs.mjs logs
node scripts/deploy-ecs.mjs logs --apply
```

清理范围固定为当前服务器：

- 对超过 20 MiB 的原 Nginx 3000 访问日志重命名，通知 Nginx 重开后压缩，保留历史归档。
- 删除 `/www/wwwlogs/request/` 下修改时间超过 30 天的 `.json` 请求诊断日志。
- 轮换 systemd journal，清理旧归档 journal 至约 64 MiB 上限；不是对运行中 journal 的永久硬限制。
- 安装 `/etc/logrotate.d/quant-ecs`，轮换本项目新旧 Nginx 日志及宝塔应用标准输出：每日检查、超过 20 MiB 可提前轮换、保留 7 份并压缩。需要系统原有 logrotate 定时任务正常运行；20 MiB 不是实时文件大小上限。

**保留：** 数据库及 WAL/SHM、数据库备份、`execution-cost-evidence.jsonl`、`runtime-monitoring.jsonl*` 等交易审计证据。

2026-10-29 实际清理释放 **626,905,088 字节（约 598 MiB）**，根磁盘从约 89% 使用率降到约 86%，剩余约 2.7 GiB。交易执行证据约 856 MiB，数据库约 2 GiB，后续仍需关注增长并安排扩容/专项数据保留策略，不要以删库或截断交易证据代替运维日志轮换。

## 本次验证与边界

- 服务器真实验证：域名解析到 `YOUR_SERVER_IP`，HTTP 308，HTTPS 首页和 `/api/healthz` 200，`/.env` 404，证书信任链验证成功，伪造转发头不改变 Nginx 传递来源，流式代理关闭缓冲。
- 现有业务构建身份仍为 `84eb2745c1170baad6b8269bd58d637dd4b397ae` / `sourceHash=8b60eaa90e74311c40acec83a3383f56efb56e127814171e5cb43dd0142079f5`，未发布本地其他任务修改。
- 历史 Python 测试（当前仓库未收录）：隔离文件发布、删除、回滚、校验失败、健康失败、代理恢复和旧 PID 恢复测试。
- 历史 CLI 测试（当前仓库未收录）：CLI 参数、文件范围和跨平台依赖指纹测试。
- 本机 13 项 Python + 3 项 Node 测试通过，服务器 13 项 Python 测试通过；`node scripts/deploy-ecs.mjs plan` 完成真实本机构建与远端哈希预检，未执行应用文件更新。
- 同一 Python 文件测试也在服务器临时目录运行，不访问交易 API 或真实数据库。测试完成清理临时目录。

证书 ZIP 和 `*.key` 已加入 `.gitignore`。SSH 私钥、环境文件、服务器配置备份、证书私钥不能提交到仓库。旧 `deploy:bt` 命令保持原样；本服务器后续使用本文的新脚本。

## 2026-10-29 最新代码核对

本次重新构建并下载服务器原 `dist/index.js` 逐行比较。业务代码完全一致，仅 `sourceHash`、`sourceFiles`、`builtAt` 三行构建元数据不同；新增部署工具也会计入源码指纹。页面和新压缩目录内容一致，服务器 `public/` 下另有旧版本遗留的压缩副本。

因此本次未执行应用发布、重启或旧副本清理。不能仅因每次构建生成的新时间戳而认定业务代码更新。本机 13 项 Python、3 项 Node 测试及完整构建通过；HTTPS、DNS、HTTP 跳转、首页、健康接口和敏感路径检查均通过，服务 PID 保持 `973894`。

本次配置与 SQLite 在线一致性快照备份完成于 `/www/wwwroot/nof1/.deploy/backups/20261029T023251Z/`。包含服务器配置副本、`trading.db.gz`、`trading-memory.db.gz` 及 SHA-256 清单。主库备份已核对页数/文件大小、schema 与 positions 可读性，**全库 quick_check 扫描未完成**，不能将其记录为完整性扫描通过；辅助小库 quick_check 通过。初次辅助检查假设 positions 有 status 字段，与旧表结构不符，已修正为读取记录总数，不修改数据库。

收尾核对 `.env`、黑名单、依赖清单、两个 Nginx 配置及宝塔启动脚本的 SHA-256 均未变化；两个源数据库文件 inode 保持不变，未被替换。快照压缩后根磁盘剩余约 2.3 GiB。
