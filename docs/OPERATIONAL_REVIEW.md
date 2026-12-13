# 运行诊断、决策预演与安全回归

登录控制台后进入 **运行诊断**。诊断每 15 秒在当前可见页面刷新，30 秒未更新则显示未知。页面只展示观察结果，不启停交易、不恢复熔断、不撤销保护。

诊断有效期从查询开始计时；迟到响应不能续期。账户熔断、运行配置或模式在查询期间变化时显示未知。模型回退显示降级，缺失/异常字段与冷却记录不视为正常。账户安全、原生保护、订单恢复调度必须有近期完成记录；停止、报错或缺少记录会单独呈现。页面会拒绝过期或无效响应，并在到期及切回前台时清除旧状态。

## 接口

全部使用现有 Dashboard Bearer 登录令牌，响应 `Cache-Control: no-store`。

- `GET /api/ops/diagnostics`：复用安全状态、账户快照、订单恢复和供应商冷却；按检查项给出状态、原因、恢复条件。停止扫描或查询失败不视为健康。
- `POST /api/ops/decision-preview`：请求 `{ "symbol": "BTC", "runModel": false }`。只接受币种和是否调用模型，不允许请求传入订单、交易动作、提示词或配置覆盖。请求上限 1 KiB，同一进程只运行一个预演，普通预演冷却 10 秒、模型预演冷却 30 秒。
- `GET /api/ops/decision-previews`：最近 20 次预演摘要。

第一版预演范围是 **多策略量化选择器**，不是主 Trading Agent 的有工具交易循环。使用已保存的量化配置，复用正式提示词上下文、输出校验、策略触发规则、盘口、单笔止损预算和合约数量计算。`runModel=false` 不产生模型请求；`true` 使用当前配置的模型，可能收费。提供给模型的请求没有工具或交易能力。

预演行情使用独立、无交易凭证、关闭 WebSocket 的 REST 客户端，仅暴露 K 线、合约信息与盘口读取，复用三家交易所已有响应解析，不复用交易客户端单例或其缓存。公共请求仍遵守现有限流器，可能消耗公共接口额度；这不改变交易风控规则。结束前若检测到熔断/配置变化或快照过期，所有候选标为失效，不能保留“单笔预估通过”状态。

每次冻结行情、配置、提示词哈希与运行诊断；模型请求前先写审计。预演不会写入正式 AI 选择状态、订单日志或仓位账本。审计独立存放于现有 `system_config` 的 `audit:decision-preview:<id>`，不需要迁移；保留完整输入、结果、Token 和耗时，费用没有可靠报价时为 `null`。接口只列出最近 20 条，记录不自动删除；可下载当前完整结果用于复核。

结果始终为 `executionAuthorized=false`。`provisional` 候选仅表示单笔预估通过，**不是最终下单量**。账户实时持仓/挂单、资金费、组合与相关性预算、风险百分比定仓、杠杆档位、原生保护、连续选择确认及提交前核验仍由现有交易链路执行。`unchecked` 明确列出这些边界。配置或行情来源变化会标为过期；模型失败遵循预演中标注的既有规则回退策略，但不激活任何回退状态。

## 本地回归

```sh
npm run typecheck
npm run build
npm run test:safety:fast
npm run test:safety:core
# 快速、核心安全与策略回归一起运行
npm run test:safety
```

策略工作台、策略回归与 Chromium 浏览器 CI 已接入，使用方法与边界见 [策略工作台与自动化回归](STRATEGY_WORKBENCH.md)。

套件清单在 `scripts/safety-suites.mjs`。每个测试独立子进程，导入应用前先配置临时数据库与模拟凭证，禁止 HTTP 和原始 socket 联网，不继承交易凭证、生产数据库地址或项目 `.env`。单测试最多 120 秒，任一失败使套件非零退出。完整日志和 JSON 结果位于 `reports/core-safety/`。

浏览器验收使用锁定的 Playwright 开发依赖（不增加生产依赖）：先运行 `npx playwright install chromium`，再运行 `npm run test:browser`。也可通过 `QA_PLAYWRIGHT_MODULE` 指定外置模块绝对路径，通过 `QA_BROWSER_CHANNEL=msedge` 使用已安装的 Edge。仅启动 loopback 页面，API 全部为模拟数据，截图位于 `reports/core-safety/browser/`。

## CI 与测试网

`.github/workflows/core-safety.yml` 在 PR、main/dev push、手工触发及默认分支工作日 UTC 02:20 执行类型检查、构建、快速/核心安全、策略及浏览器回归；检查不设置 `continue-on-error`。快速层覆盖 Node 20.19/24，其余任务使用 Node 24。日志作为 artifact 保留 14 天，工作流仅有仓库读取权限，不读取交易 secrets。

合并强制阻断还需仓库管理员在分支保护/Rulesets 中将该工作流的 fast 两个 matrix job 与 `Core trading safety regression` 设置为 Required status checks；工作流文件本身不能修改远端分支保护。

真实交易所 smoke 与离线 CI 分开，按 `BINANCE_QUANT_SMOKE.md` 使用专用空测试网账户执行。本次接口与 UI 测试不需要真实下单，部署或真实交易验收仍遵守原有测试网流程。
