# 安全政策 (Security Policy)

Quant.AI 涉及加密货币交易所 API 与自动化资金执行，我们高度重视代码安全、凭据保护与风控健壮性。

---

## 报告安全漏洞 (Reporting a Vulnerability)

**请勿在公开 Issue 中披露任何可能被利用的安全漏洞**（例如认证绕过、密码校验缺陷、命令注入、密钥泄露、风控熔断绕过等）。

请通过以下安全渠道私密联系维护者：

1. **首选**：使用 GitHub 仓库的 **Security → Advisories → Report a vulnerability**（Private Vulnerability Reporting）功能提交；
2. 若该功能暂未开启，请在仓库维护者主页获取联系邮箱，并在标题注明 `[SECURITY]`。

提交报告时请尽量包含：
- 漏洞影响范围与涉及的文件/接口路径；
- 最小可复现步骤（请勿附带真实实盘 API 密钥或资金数据）；
- 潜在风险评估与建议修复方向（如有）。

我们通常会在 **48 小时内**确认收到，并在核实后尽快发布修复与致谢。

---

## 实盘运行安全基线 (Operational Security Baseline)

为保障你的资金与服务器安全，部署前请务必遵守以下最佳实践：

1. **API 权限最小化**：交易所 API Key 仅开启所需的「读取 + 合约交易」权限，**严禁开启提现（Withdraw）权限**，并强烈建议绑定服务器固定出口 IP 白名单。
2. **强认证与反向代理**：务必在 `.env` 中设置高强度的 `AUTH_PASSWORD` 与 `CLOSE_POSITION_PASSWORD`；公网访问时请务必通过 HTTPS（Nginx / Caddy 等）反代，避免明文 HTTP 传输令牌。
3. **测试网与小资金先行**：首次部署或修改策略/风控参数后，务必先在测试网（Testnet）完成验证，再以可承受损失的小资金上线观察。
4. **严禁入库私密文件**：永远不要将 `.env`、`.voltagent/*.db`、日志或含真实订单数据的快照提交到 Git 仓库。

---

## English Summary

- **Do not report security vulnerabilities via public GitHub Issues.**
- Please use GitHub's **Private Vulnerability Reporting** (`Security -> Advisories -> Report a vulnerability`).
- Always restrict exchange API keys to Futures Trading only (**never enable withdrawals**), enforce IP whitelisting, use HTTPS behind a reverse proxy, and configure strong `AUTH_PASSWORD` & `CLOSE_POSITION_PASSWORD`.
