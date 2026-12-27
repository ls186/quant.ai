/**
 * quant.ai - AI 加密货币自动交易系统
 * Copyright (C) 2025 sixi
 *
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU Affero General Public License as published by
 * the Free Software Foundation, either version 3 of the License, or
 * (at your option) any later version.
 *
 * This program is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the
 * GNU Affero General Public License for more details.
 *
 * You should have received a copy of the GNU Affero General Public License
 * along with this program. If not, see <https://www.gnu.org/licenses/>.
 */

import { bindRuntimeOwner } from "./quant/environment";
import "dotenv/config";
import "./database/startupPreflight";
import { initializeScannerConnectionSettings } from "./services/scannerConnectionSettings";
import { createLogger } from "./utils/loggerUtils";
import { createAdaptorServer } from "@hono/node-server";
import { startQuantPaperMonitor, stopQuantPaperMonitor } from "./quant/paperLifecycle";
import { startRuleShadowMonitor, stopRuleShadowMonitor } from "./quant/ruleShadow";
import { createApiRoutes } from "./api/routes";
import { initTradingSystem } from "./scheduler/tradingLoop";
import { isTradingLoopsEnabled } from "./system/tradingLoopsSwitch";
import { scheduleAutomatedRuntime, startAutomatedOptionalRuntime, stopAutomatedRuntime } from "./system/automatedRuntime";
import {
	startRiskCoordinator,
	stopRiskCoordinator,
} from "./scheduler/riskCoordinator";
import { initDatabase } from "./database/init";
import { hydrateExchangeRateLimitFuses } from "./services/exchangeRateLimiter";
import { RISK_PARAMS } from "./config/riskParams";
import { DEFAULT_TRADING_INTERVAL_MINUTES } from "./config/systemDefaultParams";
import { getRuntimeString } from "./utils/runtimeConfig";
import { getStrategyParams, getTradingStrategy } from "./agents/tradingAgent";
import { initializeTerminalEncoding } from "./utils/encodingUtils";
import { getExchangeType, createExchangeClient } from "./services/exchangeClient";
import { pendingQuantOrders } from "./quant/orderJournal";
import { recoverQuantOrders } from "./quant/orderRecovery";
import { quantDb } from "./quant/storage";
import { createDataRetentionScheduler } from "./scheduler/dataRetentionScheduler";
import { registerRuntimeResourceSources } from "./services/resourceSources";
import { resourceMonitor } from "./services/resourceMonitor";
import { sendNotification } from "./services/notificationService";
import { createCounterfactualSettlementScheduler } from "./scheduler/counterfactualSettlementScheduler";
import { pendingPositionCycleExecutions, recoverPositionCycleCandidateLinks } from "./scanner/utils/positionCycleRecovery";
import { assertExchangeSupportsLogicalProfiles } from "./utils/positionProfiles";
import {
	startBacktestScheduler,
	stopBacktestScheduler,
} from "./backtesting/backtestScheduler";
import {
	startTelegramCommandService,
	stopTelegramCommandService,
} from "./services/telegramCommandService";
import readline from "readline";

// 设置时区为中国时间（Asia/Shanghai，UTC+8）
process.env.TZ = "Asia/Shanghai";
// 初始化终端编码设置（解决Windows中文乱码问题）
initializeTerminalEncoding();

// 创建日志实例
const logger = createLogger({
	name: "ai-btc",
	level: "info",
});

// 全局服务器实例
let server: any = null;
let shuttingDown = false;
const dataRetentionScheduler = createDataRetentionScheduler(quantDb);
const counterfactualSettlementScheduler = createCounterfactualSettlementScheduler(quantDb);
let keepAliveTimer: NodeJS.Timeout | null = null;
let optionalServicesTimer: NodeJS.Timeout | null = null;
const KEEP_TERMINAL_OPEN =
	(process.env.KEEP_TERMINAL_OPEN || "false") === "true";

function parseDelayMs(envKey: string, fallback: number): number {
	const value = Number.parseInt(process.env[envKey] || String(fallback), 10);
	return Math.max(0, Number.isFinite(value) ? value : fallback);
}

function parseHttpTimeoutMs(envKey: string, fallback: number): number {
	const value = Number.parseInt(process.env[envKey] || String(fallback), 10);
	return Math.max(1000, Number.isFinite(value) ? value : fallback);
}

function parseHttpBacklog(): number {
	const value = Number.parseInt(process.env.HTTP_LISTEN_BACKLOG || "2048", 10);
	return Math.max(128, Math.min(16384, Number.isFinite(value) ? value : 2048));
}

function configureHttpServerTimeouts(httpServer: any, port: number) {
	const keepAliveTimeoutMs = parseHttpTimeoutMs(
		"HTTP_KEEP_ALIVE_TIMEOUT_MS",
		65000,
	);
	const headersTimeoutMs = parseHttpTimeoutMs("HTTP_HEADERS_TIMEOUT_MS", 70000);
	const requestTimeoutMs = parseHttpTimeoutMs(
		"HTTP_REQUEST_TIMEOUT_MS",
		120000,
	);
	const backlog = parseHttpBacklog();
	try {
		httpServer.keepAliveTimeout = keepAliveTimeoutMs;
		httpServer.headersTimeout = Math.max(
			headersTimeoutMs,
			keepAliveTimeoutMs + 1000,
		);
		httpServer.requestTimeout = requestTimeoutMs;
		httpServer.on?.("clientError", (error: any, socket: any) => {
			logger.warn(
				`HTTP 客户端连接异常: ${error?.code || error?.message || String(error)}`,
			);
			try {
				socket?.destroy?.();
			} catch {}
		});
		logger.info(
			`HTTP 服务参数: port=${port}, pid=${process.pid}, keepAliveTimeout=${httpServer.keepAliveTimeout}ms, headersTimeout=${httpServer.headersTimeout}ms, requestTimeout=${httpServer.requestTimeout}ms`,
		);
	} catch (error) {
		logger.warn(`HTTP 服务参数配置失败: ${String(error)}`);
	}
}

async function listenHttpServer(httpServer: any, port: number): Promise<void> {
	const host = String(
		process.env.HOST || process.env.HTTP_HOST || "0.0.0.0",
	).trim();
	const backlog = parseHttpBacklog();
	await new Promise<void>((resolve, reject) => {
		const onError = (error: Error) => {
			httpServer.off?.("listening", onListening);
			reject(error);
		};
		const onListening = () => {
			httpServer.off?.("error", onError);
			resolve();
		};
		httpServer.once?.("error", onError);
		httpServer.once?.("listening", onListening);
		if (host) {
			httpServer.listen(port, host, backlog);
		} else {
			httpServer.listen(port, backlog);
		}
	});
	logger.info(
		`HTTP 服务已监听: host=${host || "*"}, port=${port}, backlog=${backlog}`,
	);
}

async function startOptionalServices() {
	try {
		await startBacktestScheduler();
	} catch (error) {
		logger.warn(`智能回测定时器启动失败: ${String(error)}`);
	}

	startQuantPaperMonitor();
	startRuleShadowMonitor();
	await startAutomatedOptionalRuntime();

	try {
		await startTelegramCommandService();
	} catch (error) {
		logger.warn(`Telegram 命令服务启动失败: ${String(error)}`);
	}
}

function scheduleOptionalServices() {
	if (optionalServicesTimer) clearTimeout(optionalServicesTimer);
	const delayMs = parseDelayMs("OPTIONAL_SERVICES_START_DELAY_MS", 15000);
	logger.info(`可选后台服务将在 ${Math.round(delayMs / 1000)} 秒后启动`);
	optionalServicesTimer = setTimeout(() => {
		optionalServicesTimer = null;
		void startOptionalServices().catch(error => logger.error({ error }, "后台服务启动失败"));
	}, delayMs);
}

/**
 * 主函数
 */
async function main() {
	logger.info("启动 AI 加密货币自动交易系统");

	// 1. 初始化数据库
	logger.info("初始化数据库...");
	await initDatabase();
	await bindRuntimeOwner(quantDb);
	await hydrateExchangeRateLimitFuses(quantDb).catch(() => {});
	assertExchangeSupportsLogicalProfiles(getExchangeType());

	// 2. 初始化交易系统配置（读取环境变量并同步到数据库）
	await initTradingSystem();
	await initializeScannerConnectionSettings();
	await (await import("./system/instrumentPolicy")).bindLegacyPolicyScopes();
	// Resolve persisted execution state before exposing manual or automated entry paths.
	const startupClient = createExchangeClient();
	if ((await pendingPositionCycleExecutions(quantDb)).length || (await pendingQuantOrders(quantDb)).length) {
		// Candidate opens have their own checkpoints; restore ownership before recovering any later closes.
		await recoverPositionCycleCandidateLinks(quantDb, undefined, startupClient);
		await recoverQuantOrders(quantDb, startupClient);
	}
	try {
		const { recoverPortfolio } = await import("./portfolio/recovery");
		await recoverPortfolio(quantDb, startupClient);
	} catch (error) {
		logger.warn(`启动阶段组合订单恢复检查失败（后续巡检将继续重试）: ${String(error)}`);
	}
	try {
		const { syncLlmRestingOrders } = await import("./services/restingLimitOrderService");
		await syncLlmRestingOrders();
	} catch (error) {
		logger.warn(`启动阶段被动挂单恢复检查失败（后续巡检将继续重试）: ${String(error)}`);
	}

	// 3. 启动 API 服务器
	try {
		const { resumeNativeStopCleanup } = await import("./services/nativeProtectionCleanup");
		await resumeNativeStopCleanup(quantDb, startupClient);
	} catch (error) {
		logger.warn(`启动阶段旧止损仍待核对，后续巡检继续恢复: ${String(error)}`);
	}
	logger.info("🌐 启动 Web 服务器...");
	const apiRoutes = createApiRoutes();

	const port = Number.parseInt(process.env.PORT || "3141");

	server = createAdaptorServer({
		fetch: apiRoutes.fetch,
	});
	configureHttpServerTimeouts(server, port);
	await listenHttpServer(server, port);
	registerRuntimeResourceSources();
	resourceMonitor.start(sendNotification);
	dataRetentionScheduler.start();
	counterfactualSettlementScheduler.start();

	logger.info(`Web 服务器已启动: http://localhost:${port}`);
	logger.info(`监控界面: http://localhost:${port}/`);

	// 4. 根据运行模式启动对应体系（交易轮询 或 市场扫描器）
	const tradingLoopsEnabled = await isTradingLoopsEnabled();
	scheduleAutomatedRuntime(parseDelayMs("AUTOMATED_MODE_START_DELAY_MS", 1000), {
		firstDecisionDelayMs: parseDelayMs("TRADING_FIRST_DECISION_DELAY_MS", 5000),
	});

	// 5. 账户资产记录器由风控协调器统一周期写库

	// 6-8. 启动风控协调器（统一10秒调度窗口）
	logger.info("启动风控协调器（统一调度窗口）...");
	process.env.RISK_COORDINATOR_MODE = "true";
	startRiskCoordinator();
	const startOptionalImmediately =
		(process.env.OPTIONAL_SERVICES_IMMEDIATE_START || "false") === "true";
	if (startOptionalImmediately) await startOptionalServices();
	else scheduleOptionalServices();

	const strategy = getTradingStrategy();
	const params = getStrategyParams(strategy);
	const isCodeLevelEnabled = params.enableCodeLevelProtection;

	logger.info("\n" + "=".repeat(80));
	logger.info("系统启动完成！");
	logger.info("=".repeat(80));
	logger.info(`\n监控界面: http://localhost:${port}/`);

	// 判断是否为双重防护模式
	const isDualProtection =
		isCodeLevelEnabled && params.allowAiOverrideProtection === true;
	const protectionMode = isDualProtection
		? " (🛡️ 双重防护: 代码自动 + AI主动)"
		: isCodeLevelEnabled
			? " (启用代码级保护)"
			: " (AI主导控制)";

	logger.info(`交易策略: ${params.name}${protectionMode}`);
	logger.info(`自动交易循环总开关: ${tradingLoopsEnabled ? "开启" : "关闭"}`);
	const interval = await getRuntimeString("TRADING_INTERVAL_MINUTES", String(DEFAULT_TRADING_INTERVAL_MINUTES));
	logger.info(`交易间隔: ${interval} 分钟`);
	logger.info(
		`账户记录间隔: ${process.env.ACCOUNT_RECORD_INTERVAL_MINUTES || 10} 分钟`,
	);

	if (isCodeLevelEnabled) {
		// 动态生成止损描述
		const levMin = params.leverageMin;
		const levMax = params.leverageMax;
		const lowThreshold = Math.ceil(levMin + (levMax - levMin) * 0.33);
		const midThreshold = Math.ceil(levMin + (levMax - levMin) * 0.67);

		logger.info(`\n📊 代码级移动止盈监控（每10秒检查）:`);
		logger.info(
			`  • Level 1: 峰值达到 ${params.trailingStop.level1.trigger}% 时，回落至 ${params.trailingStop.level1.stopAt}% 平仓`,
		);
		logger.info(
			`  • Level 2: 峰值达到 ${params.trailingStop.level2.trigger}% 时，回落至 ${params.trailingStop.level2.stopAt}% 平仓`,
		);
		logger.info(
			`  • Level 3: 峰值达到 ${params.trailingStop.level3.trigger}% 时，回落至 ${params.trailingStop.level3.stopAt}% 平仓`,
		);

		logger.info(`\n🛡️ 代码级自动止损监控（每10秒检查）:`);
		logger.info(
			`  • ${levMin}-${lowThreshold}倍杠杆，亏损 ${params.stopLoss.low}% 时止损`,
		);
		logger.info(
			`  • ${lowThreshold + 1}-${midThreshold}倍杠杆，亏损 ${params.stopLoss.mid}% 时止损`,
		);
		logger.info(
			`  • ${midThreshold + 1}倍以上杠杆，亏损 ${params.stopLoss.high}% 时止损`,
		);

		logger.info(`\n💰 代码级分批止盈监控（每10秒检查）:`);
		logger.info(
			`  • Stage 1: 盈利达到 ${params.partialTakeProfit.stage1.trigger}% 时，平仓 ${params.partialTakeProfit.stage1.closePercent}%`,
		);
		logger.info(
			`  • Stage 2: 盈利达到 ${params.partialTakeProfit.stage2.trigger}% 时，平仓 ${params.partialTakeProfit.stage2.closePercent}%`,
		);
		logger.info(
			`  • Stage 3: 盈利达到 ${params.partialTakeProfit.stage3.trigger}% 时，平仓 ${params.partialTakeProfit.stage3.closePercent}%`,
		);

		// 如果是双重防护模式，添加特别说明
		if (isDualProtection) {
			logger.info(`\n🛡️ 双重防护模式说明:`);
			logger.info(`  • 代码级监控作为安全网，自动执行止损止盈`);
			logger.info(`  • AI可以在自动触发之前主动止损止盈`);
			logger.info(`  • 提供更强的风险保护和操作灵活性`);
		}
	} else {
		logger.info(`\n⚠️  当前策略未启用代码级监控，止损止盈完全由AI控制`);
	}

	// 中文注释：动态显示允许的交易币种（支持黑白名单模式）
	try {
		const { getAllowedSymbols, getSymbolFilterMode } = await import(
			"./system/symbolRegistry"
		);
		const allowedSymbols = await getAllowedSymbols();
		const filterMode = await getSymbolFilterMode();
		const modeLabel = filterMode === "whitelist" ? "白名单" : "黑名单";
		logger.info(`\n支持币种 (${modeLabel}模式): ${allowedSymbols.join(", ")}`);
	} catch {
		logger.info(`\n支持币种: ${RISK_PARAMS.TRADING_SYMBOLS.join(", ")}`);
	}

	logger.info(`最大杠杆: ${RISK_PARAMS.MAX_LEVERAGE}x`);
	logger.info(`最大持仓数: ${RISK_PARAMS.MAX_POSITIONS}`);
	logger.info(
		`\n🔴 账户止损线: ${process.env.ACCOUNT_STOP_LOSS_USDT || 50} USDT (触发后全部清仓并退出)`,
	);
	logger.info(
		`🟢 账户止盈线: ${process.env.ACCOUNT_TAKE_PROFIT_USDT || 10000} USDT (触发后全部清仓并退出)`,
	);
	logger.info("\n按 Ctrl+C 停止系统\n");
}

// 错误处理
process.on("uncaughtException", (error) => {
	logger.error("未捕获的异常:", error);
	process.exit(1);
});

process.on("unhandledRejection", (reason: unknown) => {
	logger.error("未处理的 Promise 拒绝:", { reason });
});

// 优雅退出处理
async function gracefulShutdown(signal: string) {
	if (shuttingDown) return;
	shuttingDown = true;
	resourceMonitor.stop();
	await dataRetentionScheduler.stop();
	await counterfactualSettlementScheduler.stop();
	logger.info(`\n\n收到 ${signal} 信号，正在关闭系统...`);

	try {
		// 停止风控协调器（同时停止各监控器）
		logger.info("正在停止风控协调器...");
		if (optionalServicesTimer) {
			clearTimeout(optionalServicesTimer);
			optionalServicesTimer = null;
		}
		stopTelegramCommandService();
		stopAutomatedRuntime();
		stopQuantPaperMonitor();
		stopRuleShadowMonitor();
		stopBacktestScheduler();
		stopRiskCoordinator();
		logger.info("风控协调器已停止");

		// 账户资产记录器由风控协调器统一周期写库，无需单独停止

		// 关闭服务器
		if (server) {
			logger.info("正在关闭 Web 服务器...");
			server.close();
			logger.info("Web 服务器已关闭");
		}

		logger.info("系统已安全关闭");
		if (KEEP_TERMINAL_OPEN) {
			logger.info(
				"已停止所有任务，终端窗口将保持打开。再次按 Ctrl+C 或输入 exit 退出。",
			);
			if (!keepAliveTimer) {
				keepAliveTimer = setInterval(() => {}, 60 * 60 * 1000);
			}
			const rl = readline.createInterface({
				input: process.stdin,
				output: process.stdout,
			});
			rl.setPrompt("");
			rl.on("line", (line) => {
				const cmd = (line || "").trim().toLowerCase();
				if (cmd === "exit" || cmd === "quit") {
					rl.close();
					if (keepAliveTimer) {
						clearInterval(keepAliveTimer);
						keepAliveTimer = null;
					}
					process.exitCode = 0;
					process.exit(0);
				}
			});
		} else {
			process.exitCode = 0;
			process.exit(0);
		}
	} catch (error) {
		logger.error("关闭系统时出错:", error as any);
		process.exit(1);
	}
}

// 监听退出信号
process.on("SIGINT", () => gracefulShutdown("SIGINT"));
process.on("SIGTERM", () => gracefulShutdown("SIGTERM"));
process.on("SIGBREAK", () => gracefulShutdown("SIGBREAK"));

// 启动应用
await main();
