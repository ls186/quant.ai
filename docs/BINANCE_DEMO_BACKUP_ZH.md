# 币安测试网备份与日志轮转

仅用于 /opt/quant-binance-demo。主库为 .voltagent/binance-demo.db。自动任务不包含环境变量、密钥、辅助库和实盘备份，也不提供异机容灾。

## 备份和清理

- 每天服务器当地时间 04:37 起随机延后最多 5 分钟执行，关机错过后由 systemd 补跑。同日重复执行复核已有归档，不覆盖当日快照。
- 使用 SQLite 在线备份读取已提交数据。检查 quick_check、关键表、解压后 SHA-256，再原子发布到 /root/quant-backups/daily-demo-YYYYMMDD/。剩余空间低于主库与 WAL 合计大小的两倍加 1 GiB 时跳过新建并报错。备份或校验失败时不轮转历史版本。
- 保留最新 3 个日备份和最新 6 个符合条件的部署目录。24 小时以内全部保留。部署目录须符合 demo-名称-提交哈希-YYYYMMDD，包含 previous/dist/index.js 和空的 stage 目录。部署结束后保留空 stage，回滚工作进行中请先创建 .keep。
- 需要长期保留的目录内创建 .keep 文件即可排除轮转，不占保留名额。其他命名、实盘备份、配置单独备份及 .deploy/releases 不参与清理。不要把其他数据放在保留给任务的 .daily-demo.incomplete 内。
- 拒单日志由系统 cron 调用 logrotate，每日轮转，保留 7 份，延迟一轮压缩。每次检查超过 8 MiB 可提前轮转，大小取决于检查频率。成交成本和运行监控沿用应用内轮转，分别为每份 16 MiB 加 3 份历史、每份 8 MiB 加 4 份历史。避免外部重复轮转这两个文件。

## 安装和核查

在服务器以 root 从仓库根目录运行。需要 Python 3.6+、SQLite CLI、systemd 和已有的 logrotate 定时任务。首次安装前检查实际路径和所有权。

```sh
install -d -m 0700 /root/quant-backups
install -D -m 0700 scripts/ops/quant-demo-backup.py /usr/local/libexec/quant-demo-backup.py
install -m 0644 deploy/systemd/quant-demo-backup.* /etc/systemd/system/
python3 -I /usr/local/libexec/quant-demo-backup.py
logrotate -d deploy/logrotate/quant-demo
install -m 0644 deploy/logrotate/quant-demo /etc/logrotate.d/quant-demo
systemctl daemon-reload
systemctl start quant-demo-backup.service
systemctl enable --now quant-demo-backup.timer
systemctl list-timers quant-demo-backup.timer
journalctl -u quant-demo-backup.service -n 20
```

预览将计划新建的快照计入保留数量。停用时执行 `systemctl disable --now quant-demo-backup.timer` 并移出 /etc/logrotate.d/quant-demo，已生成的备份和日志仍保留。

## 独立恢复验证

将日期换成待核对的备份日期。以下命令只在私有临时目录恢复，不覆盖交易库。实际回滚前应停交易服务并单独备份当前库和 WAL，核对交易所持仓、委托和本地账本后再恢复交易。

```sh
set -eu
umask 077
cd /root/quant-backups/daily-demo-YYYYMMDD
sha256sum -c SHA256SUMS
tmp=$(mktemp -d /root/restore-check.XXXXXXXX)
gzip -dc binance-demo.db.gz > "$tmp/check.db"
sqlite3 -readonly "$tmp/check.db" 'PRAGMA quick_check; SELECT count(*) FROM trades;'
rm -f "$tmp/check.db" "$tmp/check.db-wal" "$tmp/check.db-shm"
rmdir "$tmp"
```
