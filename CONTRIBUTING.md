# 贡献指南 (Contributing Guide)

感谢你对 **Quant.AI** 项目的关注与支持！欢迎任何形式的贡献，包括 Bug 修复、策略研究、风控加固、交易所适配、UI 改进以及多语言文档完善。

> 本项目最初源自 **[195440/nof1.ai](https://github.com/195440/nof1.ai)**，并遵循 **[AGPL-3.0](./LICENSE)** 开源协议。提交 Pull Request 即表示你同意你的贡献以 AGPL-3.0 协议发布。

---

## 1. 开发环境准备

- **Node.js** `>= 20.19.0`
- **npm** `>= 10`

```bash
git clone <your-fork-url>
cd quant-ai-oss
npm ci
cp .env.example .env
npm run db:init
npm run dev
```

---

## 2. 不可妥协的风控与安全红线

作为实盘自动化交易系统，所有代码贡献必须严格遵守以下红线：

1. **绝不削弱风控底线**：不得移除或绕过账户级止损、回撤强平、极端止损、交易所原生硬止损（`NativeProtection`）、同币种交易锁或手动平仓二次密码验证。
2. **尊重持仓监控所有权矩阵**：新增策略引擎时，必须在 `src/quant/executionContext.ts` 的 `resolvePositionMonitorOwnership` 中显式声明监控权限，避免跨策略误平。
3. **测试网优先验证**：任何涉及下单、撤单、改单、止损或资金核算的改动，提交前必须在交易所测试网（Testnet）完成冒烟验证。
4. **严格脱敏**：绝不允许在代码、测试、文档或示例配置中提交真实 API Key、Secret、私钥、生产 IP、个人域名、交易日志或 `.voltagent/*.db`。
5. **浮点数精度安全**：交易所合约数量（尤其是 Binance 小数合约）必须按浮点数与步长（`stepSize`）处理，严禁使用 `parseInt` 截断持仓数量。

---

## 3. 提交与分支规范（强制规则）

1. **所有 Git Commit 信息必须使用中文**：统一采用 `<type>: <中文描述>` 格式，清晰说明改动意图与范围，禁止提交纯英文或无意义描述（如 `update`、`fix bug`）。
2. **推荐提交类型**（遵循 [Conventional Commits](https://www.conventionalcommits.org/) 前缀 + 中文正文）：
   - `feat:` 新功能或策略能力（例：`feat: 新增 4H 趋势分批保本止盈`）
   - `fix:` Bug 修复或风控隐患修复（例：`fix: 修复 WebSocket 批量订阅限流报错`）
   - `refactor:` 不改变外部行为的重构（例：`refactor: 统一持仓监控所有权矩阵`）
   - `perf:` 性能、内存或 API 限流优化（例：`perf: 降低盘口行情轮询内存占用`）
   - `docs:` 文档与多语言 README 更新（例：`docs: 补充多语言仓库说明与部署文档`）
   - `test:` 测试用例补充与修复（例：`test: 补充 4H 趋势分批止盈单元测试`）
   - `chore:` 构建、依赖与工程杂项（例：`chore: 清理无引用脚本并更新项目规范`）
3. **单次提交聚焦单一主题**：避免把不相关的重构、配置调整与策略逻辑混在同一个 Commit 中。

---

## 4. 仓库整洁与文件准入规范

为保持开源仓库轻量、可维护且无历史包袱，提交代码时必须遵守以下目录整洁规则：

1. **禁止提交内部 Agent / IDE 临时文件**：不得将 `AGENTS.md`、`CLAUDE.MD`、`.cursor/`、`.cursorignore`、`.claude/`、`.trae/`、个人 TODO 备忘或本地编辑器缓存提交进仓库。
2. **禁止提交未验证的配置或脚手架**：未经实测通过的部署编排（如未测试的 Dockerfile / Compose）、临时调试脚本或一次性排障工具，不得提交至主分支。
3. **禁止留存无引用死代码与孤儿文件**：
   - 新增或下线功能、前端页面、配置项时，必须同步清理 `package.json`、`scripts/`、`public/`、`tests/` 与 `docs/` 中的对应残留文件与引用；
   - `docs/` 仅保留长期有效的架构、运维与使用文档，不得按日期堆砌一次性调研报告、验收记录或会话过程文档；
   - `tests/` 与 `scripts/` 仅保留与当前架构直接相关且可执行的核心脚本与测试。
4. **提交前必须复核脱敏与目录干净度**：确认 `git status` 中无 `.env`、密钥、私钥、个人 IP/域名、真实数据库、日志或多余未引用文件。

---

## 5. 提交 PR 前自检清单

```bash
# 1. 类型检查与代码风格检查
npm run typecheck
npm run lint

# 2. 生产构建验证
npm run build

# 3. 核心回归测试
npx tsx tests/system/positionAdjustQuantGuard.test.ts
npx tsx tests/system/midTerm4hPartialTp.test.ts
npx tsx tests/system/scannerDiscoveryRanking.test.ts
npx tsx tests/system/scannerDiscoveryPool.test.ts
```

---

## Quick English Summary

- Fork the repo, create a descriptive feature branch from `main`, and write **all Git commit messages in Chinese** using `<type>: <中文描述>` (e.g., `feat:`, `fix:`, `refactor:`, `docs:`, `test:`, `chore:`).
- Keep the repository clean: never commit untested configs (e.g., untested Docker setups), local Agent/IDE prompt files (`AGENTS.md`, `CLAUDE.MD`, `.cursor/`, `.claude/`), one-off debugging scripts, or unreferenced dead code/docs.
- Never weaken hard stops, native exchange protection, symbol action locks, or auth guards.
- Never commit secrets, `.env`, `.db` files, personal IPs, or live logs.
- Run `npm run typecheck`, `npm run build`, and relevant regression tests before opening a Pull Request.
- All contributions are licensed under **[AGPL-3.0](./LICENSE)**.
