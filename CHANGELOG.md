# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

---

## [1.0.0] - 2026-12-13

> 开源初版发布（Open-Source Initial Release）。本项目最初源自 **[195440/nof1.ai](https://github.com/195440/nof1.ai)**，在长期实盘演进与深度重构后独立开源。

### Added
- **确定性双量化引擎（零 AI Token 消耗，24×7 运行）**
  - **15m 多策略区间回归引擎**：低小时 ADX 过滤、RSI(14)/RSI(7) 极值拐头反转、2h 最小过冲过滤、BTC 1h 瀑布保护、被动 Maker（GTX）挂单入场、Pure Exit 闭环及同币同向止损冷却。
  - **4H 中长线趋势引擎（EMA20 GTX）**：EMA20/50/100/200 顺大周期排列 + ADX/ER + BTC 4H 宏观过滤，锚定 4H EMA20 挂 12h Post-Only 限价单；内置 `+2.0R` 平仓 50% 落袋 + 含费保本 + 交易所原生止损自动收紧 + 余仓 `4.0R` 止盈 + `168h` 限时退出。
- **智能回测 · AI 量化实验室**
  - 与 15m / 4H 实盘 100% 同源的 15m / 1H 历史回放引擎、多折样本外评估、可选 AI 只读诊断、历史记录管理与带差异预览的一键参数应用。
- **多交易所与风控治理体系**
  - 完整支持 **Binance USDT-M 永续（主网/测试网）**、**OKX**、**Gate.io**；
  - 交易所原生 `STOP_MARKET` 硬止损原子维护与自动对账；
  - 统一持仓监控所有权矩阵（`resolvePositionMonitorOwnership`），彻底隔离 4H / 15m Pure Exit / AI 与扫描器仓位退出权限；
  - 统一风险定仓与缩仓全链路审计；
  - **本金变动一键联动调参**（含防误触熔断守卫）；
  - 全局交易币种白名单 / 黑名单统一管理与流动性优先加权榜单发现（50% 成交额 / 20% 涨幅 / 20% 跌幅 / 10% 新币 + 稳定币排除 + 核心锚点保底 + 5% 滞回保护）；
  - 宏观经济日历（FOMC / CPI / NFP / PCE）事件风控与新闻洞察；
  - 美股代币合约独立工作区。
- **响应式深色 HUD Web 控制台与多语言开源文档**
  - 完整适配 Desktop / Foldable / Mobile 视口；
  - 新增简体中文（默认）、English、日本語、한국어 四语 README 及完整 GitHub 开源协作规范。

### Changed & Fixed
- 将 Binance WebSocket 批量订阅改造为每批最多 20 流合并单帧 `SUBSCRIBE`，彻底消除重启期 `code=1008 Too many requests` 限流；
- 优化 SQLite 写队列重试预算、空队列只读短路与轻量增量空间回收，杜绝高频写锁引发的误停机；
- 精简退役页面与冗余配置分类，消除重复配置冲突。
