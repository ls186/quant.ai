import { createClient } from "../database/runtimeClient";
import {
	applyLastBacktestResult,
	checkBacktestDataset,
	getBacktestHistory,
	getBacktestState,
	runBacktestNow,
} from "../backtesting/backtestScheduler";
import { RISK_PARAMS } from "../config/riskParams";
import { getMarketScanner } from "../scanner/marketScanner";
import {
	getScannerReasonCodeLabel,
	getScannerSignalAttribution,
} from "../scanner/signalBridge";
import {
	getSignalReflectionSummary,
	runSignalReflection,
} from "../scanner/utils/signalPersistence";
import {
	getLatestAccountSnapshot,
	getLatestPositionsSnapshot,
} from "../scheduler/riskCoordinator";
import {
	getTradingLoopRuntimeStatus,
} from "../scheduler/tradingLoop";
import { getOperationMode, setOperationMode, type OperationMode } from "../system/operationMode";
import { getActiveOperationMode, startAutomatedRuntime } from "../system/automatedRuntime";
import { createLogger } from "../utils/loggerUtils";
import {
	getRuntimeString,
	setRuntimeConfigOverrides,
} from "../utils/runtimeConfig";
import { createExchangeClient } from "./exchangeClient";
import {
	closeAllPaperPositions,
	configurePaperTrading,
	getPaperTradingState,
	resetPaperTrading,
} from "./paperTradingService";
import { evaluateTelegramHealth } from "./telegramHealth";
import {
	getTelegramTransportStatus,
	TelegramTransportError,
	telegramTransport,
} from "./telegramTransport";

const logger = createLogger({
	name: "telegram-command-service",
	level: "info",
});

const dbClient = createClient({
	url: process.env.DATABASE_URL || "file:./.voltagent/trading.db",
});

let running = false;
let polling = false;
let starting = false;
let lifecycleGeneration = 0;
let offset = 0;
let timer: NodeJS.Timeout | null = null;
let stopReasonCode: string | null = "not_started";
const warnedReadinessReasons = new Set<string>();
const pendingConfirmations = new Map<
	string,
	{
		code: string;
		label: string;
		expiresAt: number;
		execute: () => Promise<string>;
	}
>();

type TelegramUpdate = {
	update_id: number;
	message?: {
		chat?: { id?: number | string };
		text?: string;
	};
};

type TelegramCommandConfig = {
	botToken: string;
	chatId: string;
	enabled: boolean;
	pollIntervalMs: number;
};

type TelegramResponse = {
	result?: TelegramUpdate[];
};

function createConfirmation(
	chatId: string | number,
	label: string,
	execute: () => Promise<string>,
): string {
	const code = String(Math.floor(1000 + Math.random() * 9000));
	pendingConfirmations.set(String(chatId), {
		code,
		label,
		expiresAt: Date.now() + 120000,
		execute,
	});
	return [
		"【需要确认】",
		`操作：${label}`,
		`确认：/confirm ${code}`,
		"如非本人操作，请忽略。",
	].join("\n");
}

async function confirmPending(
	chatId: string | number,
	code: string,
): Promise<string> {
	const key = String(chatId);
	const pending = pendingConfirmations.get(key);
	if (!pending) return "【无需确认】\n当前没有待确认操作。";
	if (Date.now() > pending.expiresAt) {
		pendingConfirmations.delete(key);
		return "【确认失效】\n请重新发送操作命令。";
	}
	if (code !== pending.code) return "【确认失败】\n确认码不正确。";
	pendingConfirmations.delete(key);
	return pending.execute();
}

function parseBool(value: string, fallback: boolean): boolean {
	if (!value) return fallback;
	const normalized = value.trim().toLowerCase();
	return (
		normalized !== "false" &&
		normalized !== "0" &&
		normalized !== "off" &&
		normalized !== "no"
	);
}

async function getTelegramCommandConfig(): Promise<TelegramCommandConfig> {
	const botToken = await getRuntimeString(
		"NOTIFICATION_TELEGRAM_BOT_TOKEN",
		process.env.NOTIFICATION_TELEGRAM_BOT_TOKEN || "",
	);
	const chatId = await getRuntimeString(
		"NOTIFICATION_TELEGRAM_CHAT_ID",
		process.env.NOTIFICATION_TELEGRAM_CHAT_ID || "",
	);
	const enabled = parseBool(
		await getRuntimeString(
			"TELEGRAM_COMMANDS_ENABLED",
			process.env.TELEGRAM_COMMANDS_ENABLED || "true",
		),
		true,
	);
	const pollIntervalMs = Math.max(
		1000,
		Number.parseInt(
			await getRuntimeString(
				"TELEGRAM_COMMANDS_POLL_INTERVAL_MS",
				process.env.TELEGRAM_COMMANDS_POLL_INTERVAL_MS || "3000",
			),
			10,
		) || 3000,
	);
	return { botToken, chatId, enabled, pollIntervalMs };
}

function getCommandReadiness(config: TelegramCommandConfig) {
	return evaluateTelegramHealth(
		{
			enabled: config.enabled,
			botToken: config.botToken,
			chatId: config.chatId,
		},
		getTelegramTransportStatus(),
	);
}

function warnCommandReadinessOnce(reasonCode: string): void {
	if (reasonCode === "ready" || warnedReadinessReasons.has(reasonCode)) return;
	warnedReadinessReasons.add(reasonCode);
	logger.warn(`Telegram 命令服务未启动，配置状态=${reasonCode}`);
}

async function sendMessage(
	token: string,
	chatId: string | number,
	text: string,
) {
	await telegramTransport.sendText(token, chatId, text);
}

async function initTelegramOffset(token: string) {
	const data = await telegramTransport.getUpdates<TelegramResponse>(token, {
		timeout: 0,
		allowed_updates: ["message"],
	});
	const updates = Array.isArray(data?.result)
		? (data.result as TelegramUpdate[])
		: [];
	for (const update of updates) {
		offset = Math.max(offset, Number(update.update_id || 0) + 1);
	}
	if (offset > 0) {
		await telegramTransport
			.getUpdates<TelegramResponse>(token, {
				offset,
				timeout: 0,
				allowed_updates: ["message"],
			})
			.catch(() => {});
	}
}

async function syncTelegramCommandMenu(token: string) {
	await telegramTransport.setMyCommands(token, {
		commands: [
			{ command: "status", description: "查看系统状态" },
			{ command: "account", description: "查看账户概览" },
			{ command: "positions", description: "查看当前持仓" },
			{ command: "paper", description: "查看影子账户" },
			{ command: "signals", description: "查看 Scanner 信号归因" },
			{ command: "risk", description: "查看风控状态" },
			{ command: "alerts", description: "查看预警任务" },
			{ command: "scannerstatus", description: "查看 Scanner 状态" },
			{ command: "backtest", description: "查看智能回测" },
			{ command: "pause", description: "暂停开新仓" },
			{ command: "closeonly", description: "只允许平仓" },
			{ command: "normal", description: "恢复正常模式" },
			{ command: "scanner", description: "切换到 Scanner 模式" },
			{ command: "loop", description: "切换到 Trading Loop 模式" },
			{ command: "trades", description: "查看最近交易" },
			{ command: "decisions", description: "查看最近决策" },
			{ command: "report", description: "查看交易报告" },
			{ command: "features", description: "查看 TG 功能列表" },
			{ command: "help", description: "查看帮助" },
		],
		language_code: "zh",
	});
}

async function setSafetyMode(
	safetyMode: "normal" | "pause_new_positions" | "close_only",
) {
	await dbClient.execute({
		sql: "INSERT OR REPLACE INTO system_config (key, value, updated_at) VALUES (?, ?, ?)",
		args: [
			"runtime:OPERATION_SAFETY_MODE",
			safetyMode,
			new Date().toISOString(),
		],
	});
	process.env.OPERATION_SAFETY_MODE = safetyMode;
	setRuntimeConfigOverrides({ OPERATION_SAFETY_MODE: safetyMode });
}

function safetyModeLabel(value: string): string {
	if (value === "pause_new_positions") return "暂停开新仓";
	if (value === "close_only") return "只允许平仓";
	return "正常";
}

function formatNumber(value: unknown, digits = 2): string {
	const num = Number(value || 0);
	return Number.isFinite(num) ? num.toFixed(digits) : "-";
}

function normalizePositionSymbol(position: any): string {
	return String(position.contract || position.symbol || "-").replace(
		/_USDT$/i,
		"",
	);
}

function positionSize(position: any): number {
	return Number.parseFloat(String(position.size ?? position.quantity ?? 0));
}

async function switchOperationMode(mode: OperationMode) {
  await setOperationMode(mode);
  await startAutomatedRuntime(mode === "trading_loop" ? { firstDecisionDelayMs: 0 } : {});
  return getActiveOperationMode() === mode;
}

async function buildStatusText(): Promise<string> {
	const mode = await getOperationMode();
	const safetyMode = await getRuntimeString(
		"OPERATION_SAFETY_MODE",
		process.env.OPERATION_SAFETY_MODE || "normal",
	);
	const scanner = getMarketScanner().getStats();
	const tradingLoop = getTradingLoopRuntimeStatus();
	const account = getLatestAccountSnapshot();
	const positions = getLatestPositionsSnapshot() || [];
	const totalBalance = Number(account?.totalBalance ?? 0);
	const availableBalance = Number(account?.availableBalance ?? 0);
	return [
		"【系统状态】",
		`运行模式：${mode === "market_scanner" ? "Scanner" : "Trading Loop"}`,
		`安全模式：${safetyModeLabel(safetyMode)}`,
		`Scanner：${scanner.isRunning ? "运行中" : "未运行"}`,
		`交易循环：${tradingLoop.tradingLoopScheduled ? "已调度" : "未调度"}`,
		`信号监控：${tradingLoop.signalMonitorRunning ? "运行中" : "未运行"}`,
		`持仓数：${positions.length}`,
		`账户权益：${Number.isFinite(totalBalance) ? totalBalance.toFixed(2) : "-"} USDT`,
		`可用余额：${Number.isFinite(availableBalance) ? availableBalance.toFixed(2) : "-"} USDT`,
	].join("\n");
}

async function buildAccountText(): Promise<string> {
	const snapshot = getLatestAccountSnapshot();
	let totalBalance = Number(snapshot?.totalBalance ?? 0);
	let availableBalance = Number(snapshot?.availableBalance ?? 0);
	let unrealisedPnl = Number(snapshot?.unrealisedPnl ?? 0);
	if (!snapshot) {
		const account = await createExchangeClient().getFuturesAccount();
		totalBalance = Number(account?.total ?? account?.totalBalance ?? 0);
		availableBalance = Number(
			account?.available ?? account?.availableBalance ?? 0,
		);
		unrealisedPnl = Number(
			account?.unrealisedPnl ?? account?.unrealizedPnl ?? 0,
		);
	}
	return [
		"【账户概览】",
		`账户权益：${formatNumber(totalBalance)} USDT`,
		`可用余额：${formatNumber(availableBalance)} USDT`,
		`未实现盈亏：${unrealisedPnl >= 0 ? "+" : ""}${formatNumber(unrealisedPnl)} USDT`,
	].join("\n");
}

async function buildPositionsText(): Promise<string> {
	const rawPositions =
		getLatestPositionsSnapshot() ||
		(await createExchangeClient().getPositions());
	const positions = rawPositions.filter(
		(position: any) => Math.abs(positionSize(position)) > 0,
	);
	if (positions.length === 0) return "【当前持仓】\n暂无持仓";
	const lines = ["【当前持仓】", `数量：${positions.length}`];
	for (const position of positions.slice(0, 12)) {
		const size = positionSize(position);
		const side = size > 0 ? "多" : "空";
		const symbol = normalizePositionSymbol(position);
		const entry = Number(position.entryPrice ?? position.entry_price ?? 0);
		const mark = Number(
			position.markPrice ?? position.mark_price ?? position.currentPrice ?? 0,
		);
		const pnl = Number(position.unrealisedPnl ?? position.unrealizedPnl ?? 0);
		const leverage = Number(position.leverage || 1);
		const margin = Number(position.margin || position.openValue || 0);
		lines.push(
			"",
			`${symbol} ${side} ${leverage}x`,
			`数量：${formatNumber(Math.abs(size), 4)}`,
			`入场/标记：${formatNumber(entry, 4)} / ${formatNumber(mark, 4)}`,
			`盈亏：${pnl >= 0 ? "+" : ""}${formatNumber(pnl)} USDT`,
			`保证金：${formatNumber(margin)} USDT`,
		);
	}
	if (positions.length > 12)
		lines.push(
			"",
			`仅显示前 12 个，剩余 ${positions.length - 12} 个请到 Dashboard 查看。`,
		);
	return lines.join("\n");
}

async function buildTradingReportText(period: "day" | "week"): Promise<string> {
	const now = new Date();
	const start = new Date(now);
	start.setHours(0, 0, 0, 0);
	if (period === "week") {
		const day = start.getDay() || 7;
		start.setDate(start.getDate() - day + 1);
	}
	const end = new Date(start);
	end.setDate(end.getDate() + (period === "week" ? 7 : 1));
	const startIso = start.toISOString();
	const endIso = end.toISOString();
	const tradesRes = await dbClient.execute({
		sql: `SELECT symbol, side, pnl, fee FROM trades
          WHERE type='close' AND pnl IS NOT NULL AND timestamp >= ? AND timestamp < ?`,
		args: [startIso, endIso],
	});
	const trades = (tradesRes.rows || []).map((row: any) => ({
		symbol: String(row.symbol || "-"),
		side: String(row.side || "-"),
		pnl: Number(row.pnl || 0),
		fee: Number(row.fee || 0),
	}));
	const totalTrades = trades.length;
	const winTrades = trades.filter((trade) => trade.pnl > 0).length;
	const totalPnl = trades.reduce((sum, trade) => sum + trade.pnl, 0);
	const totalFee = trades.reduce((sum, trade) => sum + trade.fee, 0);
	const bySymbol = new Map<string, { trades: number; pnl: number }>();
	for (const trade of trades) {
		const item = bySymbol.get(trade.symbol) || { trades: 0, pnl: 0 };
		item.trades += 1;
		item.pnl += trade.pnl;
		bySymbol.set(trade.symbol, item);
	}
	const symbolLines = Array.from(bySymbol.entries())
		.sort((a, b) => b[1].pnl - a[1].pnl)
		.slice(0, 5)
		.map(
			([symbol, item]) =>
				`${symbol}：${item.pnl >= 0 ? "+" : ""}${formatNumber(item.pnl)} USDT / ${item.trades} 笔`,
		);
	return [
		period === "week" ? "【本周交易报告】" : "【今日交易报告】",
		`交易次数：${totalTrades}`,
		`胜率：${totalTrades > 0 ? formatNumber((winTrades / totalTrades) * 100) : "0.00"}%`,
		`总盈亏：${totalPnl >= 0 ? "+" : ""}${formatNumber(totalPnl)} USDT`,
		`手续费：${formatNumber(totalFee)} USDT`,
		"",
		"币种表现：",
		...(symbolLines.length > 0 ? symbolLines : ["暂无平仓交易"]),
	].join("\n");
}

async function buildRecentTradesText(): Promise<string> {
	const result = await dbClient.execute({
		sql: "SELECT symbol, side, type, price, quantity, leverage, pnl, fee, timestamp, status FROM trades ORDER BY id DESC LIMIT 8",
		args: [],
	});
	const rows = result.rows || [];
	if (rows.length === 0) return "【最近交易】\n暂无交易记录";
	const lines = ["【最近交易】"];
	for (const row of rows as any[]) {
		const pnl =
			row.pnl === null || row.pnl === undefined ? null : Number(row.pnl);
		lines.push(
			"",
			`${String(row.timestamp || "-")
				.replace("T", " ")
				.slice(0, 19)} ${row.symbol || "-"}`,
			`方向/类型：${row.side || "-"} / ${row.type || "-"}`,
			`价格/数量：${formatNumber(row.price, 4)} / ${formatNumber(row.quantity, 4)}`,
			`杠杆/状态：${row.leverage || 1}x / ${row.status || "-"}`,
			`盈亏/手续费：${pnl === null ? "-" : `${pnl >= 0 ? "+" : ""}${formatNumber(pnl)}`} / ${formatNumber(row.fee)} USDT`,
		);
	}
	return lines.join("\n");
}

function buildScannerStatusText(): string {
	const stats: any = getMarketScanner().getStats();
	const lastProcessTime = Number(stats.dataAggregator?.lastProcessTime || 0);
	const lastProcessAgeMs =
		lastProcessTime > 0 ? Date.now() - lastProcessTime : null;
	const candidatePool = stats.candidatePool || stats.candidatePoolManager || {};
	const aggregator = stats.dataAggregator || {};
	return [
		"【Scanner 状态】",
		`运行状态：${stats.isRunning ? "运行中" : "未运行"}`,
		`候选池：${candidatePool.poolSize ?? candidatePool.size ?? stats.candidatePoolSize ?? "-"}`,
		`扫描币种：${stats.symbolsCount ?? stats.symbolCount ?? stats.config?.maxScanSymbols ?? "-"}`,
		`最近处理：${lastProcessAgeMs === null ? "-" : `${Math.round(lastProcessAgeMs / 1000)} 秒前`}`,
		`处理批次：${aggregator.processCount ?? stats.processCount ?? "-"}`,
		`信号数：${stats.signalsGenerated ?? stats.totalSignals ?? "-"}`,
		`高质量信号：${stats.highQualitySignals ?? stats.highQualitySignalCount ?? "-"}`,
		`REST：${stats.config?.restEnabled === false ? "关闭" : "启用"}`,
		`WS：${stats.config?.wsEnabled ? "启用" : "关闭"}`,
	].join("\n");
}

async function buildSignalAttributionText(
	symbolFilter?: string,
): Promise<string> {
	const attribution = await getScannerSignalAttribution();
	const recent = attribution.recent || [];
	const normalizedSymbol = String(symbolFilter || "")
		.trim()
		.toUpperCase()
		.replace(/[_-]?USDT$/, "");
	const filtered = normalizedSymbol
		? recent.filter(
				(item: any) =>
					String(item.symbol || "")
						.toUpperCase()
						.replace(/[_-]?USDT$/, "") === normalizedSymbol,
			)
		: recent;
	const stats = attribution.stats || {};
	const topStats = Object.entries(stats)
		.sort((a, b) => Number(b[1]) - Number(a[1]))
		.slice(0, 5)
		.map(([code, count]) => `${getScannerReasonCodeLabel(code)}：${count}`);
	const lines = [
		normalizedSymbol
			? `【Scanner 信号归因 ${normalizedSymbol}】`
			: "【Scanner 信号归因】",
	];
	if (!normalizedSymbol)
		lines.push("统计：", ...(topStats.length > 0 ? topStats : ["暂无统计"]));
	lines.push("", "最近信号：");
	if (filtered.length === 0) {
		lines.push(normalizedSymbol ? "该币种暂无记录" : "暂无记录");
		return lines.join("\n");
	}
	for (const item of filtered.slice(0, 8)) {
		lines.push(
			"",
			`${item.timestamp} ${item.symbol} ${item.grade} score=${formatNumber(item.score, 1)}`,
			`路由：${item.routeLabel || item.route}`,
			`原因：${item.reasonLabel || getScannerReasonCodeLabel(String(item.reasonCode || "-"))}`,
			String(item.reason || "-").slice(0, 120),
		);
	}
	return lines.join("\n");
}

async function buildRiskText(): Promise<string> {
	const safetyMode = await getRuntimeString(
		"OPERATION_SAFETY_MODE",
		process.env.OPERATION_SAFETY_MODE || "normal",
	);
	const account = getLatestAccountSnapshot();
	const positions = getLatestPositionsSnapshot() || [];
	const totalBalance = Number(account?.totalBalance ?? 0);
	const availableBalance = Number(account?.availableBalance ?? 0);
	const unrealisedPnl = Number(
		account?.unrealisedPnl ?? (account as any)?.unrealizedPnl ?? 0,
	);
	const stopLossRes = await dbClient.execute({
		sql: "SELECT value FROM system_config WHERE key = ?",
		args: ["account_stop_loss_usdt"],
	});
	const takeProfitRes = await dbClient.execute({
		sql: "SELECT value FROM system_config WHERE key = ?",
		args: ["account_take_profit_usdt"],
	});
	const stopLossUsdt = Number(
		stopLossRes.rows[0]?.value ?? process.env.ACCOUNT_STOP_LOSS_USDT ?? 50,
	);
	const takeProfitUsdt = Number(
		takeProfitRes.rows[0]?.value ??
			process.env.ACCOUNT_TAKE_PROFIT_USDT ??
			10000,
	);
	const drawdownBlock = RISK_PARAMS.ACCOUNT_DRAWDOWN_NO_NEW_POSITION_PERCENT;
	const drawdownForce = RISK_PARAMS.ACCOUNT_DRAWDOWN_FORCE_CLOSE_PERCENT;
	return [
		"【风控状态】",
		`安全模式：${safetyModeLabel(safetyMode)}`,
		`持仓数：${positions.length} / ${RISK_PARAMS.MAX_POSITIONS}`,
		`最大杠杆：${RISK_PARAMS.MAX_LEVERAGE}x`,
		`账户权益：${formatNumber(totalBalance)} USDT`,
		`可用余额：${formatNumber(availableBalance)} USDT`,
		`未实现盈亏：${unrealisedPnl >= 0 ? "+" : ""}${formatNumber(unrealisedPnl)} USDT`,
		`账户止损线：${formatNumber(stopLossUsdt)} USDT`,
		`账户止盈线：${formatNumber(takeProfitUsdt)} USDT`,
		`距止损：${formatNumber(totalBalance - stopLossUsdt)} USDT`,
		`距止盈：${formatNumber(takeProfitUsdt - totalBalance)} USDT`,
		`回撤限制：${RISK_PARAMS.ACCOUNT_DRAWDOWN_WARNING_PERCENT}% / ${drawdownBlock}% / ${drawdownForce}%`,
		`极端止损：${RISK_PARAMS.EXTREME_STOP_LOSS_PERCENT}%`,
	].join("\n");
}

async function buildAlertsText(): Promise<string> {
	const result = await dbClient.execute({
		sql: `SELECT key, value, updated_at
          FROM system_config
          WHERE key LIKE 'alert:%' OR key LIKE 'indicator_task:%' OR key LIKE 'pos_breakout:%'
          ORDER BY updated_at DESC
          LIMIT 10`,
		args: [],
	});
	if (result.rows.length === 0) return "【预警任务】\n暂无预警任务";
	const now = Date.now();
	const lines = ["【预警任务】"];
	for (const row of result.rows as any[]) {
		const key = String(row.key || "");
		let payload: any = {};
		try {
			payload = JSON.parse(String(row.value || "{}"));
		} catch {
			payload = { value: row.value };
		}
		const expiresAt = payload?.expiresAt
			? new Date(payload.expiresAt).getTime()
			: 0;
		const expired = expiresAt > 0 && now > expiresAt;
		const symbol = payload?.symbol || key.split(":")[1] || "-";
		const direction =
			payload?.direction === "down"
				? "跌破"
				: payload?.direction === "up"
					? "突破"
					: payload?.condition || payload?.type || "触发";
		const target =
			payload?.price ?? payload?.targetPrice ?? payload?.value ?? "-";
		lines.push(
			"",
			`${symbol} ${direction} ${target}`,
			`类型：${key.split(":")[0]} / ${expired ? "已过期" : "生效中"}`,
			`更新：${String(row.updated_at || "-")
				.replace("T", " ")
				.slice(0, 19)}`,
		);
	}
	return lines.join("\n");
}

async function buildRecentDecisionsText(): Promise<string> {
	const result = await dbClient.execute({
		sql: "SELECT timestamp, decision FROM agent_decisions ORDER BY id DESC LIMIT 5",
		args: [],
	});
	const rows = result.rows || [];
	if (rows.length === 0) return "【最近决策】\n暂无决策记录";
	const lines = ["【最近决策】"];
	for (const row of rows as any[]) {
		const decision = String(row.decision || "-")
			.replace(/\s+/g, " ")
			.slice(0, 120);
		lines.push(
			"",
			`${String(row.timestamp || "-")
				.replace("T", " ")
				.slice(0, 19)}`,
			decision,
		);
	}
	return lines.join("\n");
}

function buildFeaturesText(): string {
	return [
		"【TG 功能】",
		"状态：/status",
		"账户：/account",
		"持仓：/positions",
		"影子账户：/paper",
		"信号归因：/signals 或 /signals BTC",
		"风控状态：/risk",
		"预警任务：/alerts",
		"Scanner状态：/scanner status",
		"最近交易：/trades",
		"最近决策：/decisions",
		"交易报告：/report 或 /report week",
		"暂停开仓：/pause",
		"只允许平仓：/closeonly",
		"恢复正常：/normal",
		"切换 Scanner：/scanner",
		"切换 Trading Loop：/loop",
	].join("\n");
}

async function buildPaperPositionsText(): Promise<string> {
	const state = await getPaperTradingState();
	if (state.positions.length === 0) return "【影子账户持仓】\n暂无持仓";
	const lines = ["【影子账户持仓】", `数量：${state.positions.length}`];
	for (const position of state.positions.slice(0, 12)) {
		const pnl = Number(position.unrealizedPnl || 0);
		const pnlPct = Number(position.unrealizedPnlPct || 0) * 100;
		lines.push(
			"",
			`${position.symbol} ${position.side === "long" ? "多" : "空"} ${position.leverage}x / ${position.strategy || "balanced"}`,
			`入场/现价：${formatNumber(position.entryPrice, 4)} / ${formatNumber(position.currentPrice ?? position.entryPrice, 4)}`,
			`保证金/名义：${formatNumber(position.marginUsed)} / ${formatNumber(position.notionalUsdt)} USDT`,
			`浮盈亏：${pnl >= 0 ? "+" : ""}${formatNumber(pnl)} USDT（${pnlPct >= 0 ? "+" : ""}${formatNumber(pnlPct)}%）`,
			`来源：${position.source || "-"}`,
		);
	}
	if (state.positions.length > 12)
		lines.push(
			"",
			`仅显示前 12 个，剩余 ${state.positions.length - 12} 个请到 Dashboard 查看。`,
		);
	return lines.join("\n");
}

async function buildPaperTradesText(): Promise<string> {
	const state = await getPaperTradingState();
	if (state.trades.length === 0) return "【影子账户交易】\n暂无模拟交易";
	const lines = ["【影子账户交易】"];
	for (const trade of state.trades.slice(0, 10)) {
		const pnl = trade.pnl === undefined ? null : Number(trade.pnl);
		lines.push(
			"",
			`${String(trade.timestamp || "-")
				.replace("T", " ")
				.slice(0, 19)} ${trade.symbol}`,
			`类型：${trade.type === "open" ? "开仓" : "平仓"} / ${trade.side === "long" ? "多" : "空"} / ${trade.strategy || "balanced"}`,
			`价格/保证金：${formatNumber(trade.price, 4)} / ${formatNumber(trade.amountUsdt)} USDT`,
			`盈亏/手续费：${pnl === null ? "-" : `${pnl >= 0 ? "+" : ""}${formatNumber(pnl)}`} / ${formatNumber(trade.fee)} USDT`,
			`来源：${trade.source || "-"}`,
		);
	}
	return lines.join("\n");
}

function formatPercent(value: unknown, digits = 1): string {
	const num = Number(value || 0);
	return Number.isFinite(num) ? `${(num * 100).toFixed(digits)}%` : "-";
}

function formatBacktestMetrics(metrics: any): string[] {
	return [
		`交易/胜率：${Number(metrics?.trades || 0)} / ${formatPercent(metrics?.winRate)}`,
		`期望/PF：${formatNumber(Number(metrics?.expectancyPct || 0), 3)}% / ${formatNumber(metrics?.profitFactor)}`,
		`最大回撤：${formatNumber(metrics?.maxDrawdownPct)}%`,
	];
}

function formatBacktestValidationSummary(result: any): string[] {
	const selected = result?.selected || result || {};
	const lines: string[] = [];
	const oos = selected.oosValidation || result?.oosValidation;
	if (oos?.passed !== undefined) {
		lines.push(
			`OOS：${oos.passed ? "通过" : "未通过"} / 退化${formatPercent(oos.degradationPct)} / 期望${formatNumber(oos.metrics?.expectancyPct, 3)}%`,
		);
	}

	const walk = selected.walkForwardValidation || result?.walkForwardValidation;
	if (walk?.enabled) {
		lines.push(
			`WF：${walk.stable ? "稳定" : "不稳"} / 通过${Number(walk.passedFolds || 0)}/${Number(walk.evaluatedFolds || 0)} / 均期${formatNumber(walk.avgExpectancyPct, 3)}%`,
		);
	} else if (walk?.skippedReason) {
		lines.push(`WF：跳过 / ${walk.skippedReason}`);
	}

	const monteCarlo =
		selected.monteCarloValidation || result?.monteCarloValidation;
	if (monteCarlo?.enabled) {
		lines.push(
			`MC：${monteCarlo.stable ? "稳定" : "不稳"} / P10 ${formatNumber(monteCarlo.p10TotalReturnPct, 2)}% / 亏损概率${formatPercent(monteCarlo.lossProbability)}`,
		);
	} else if (monteCarlo?.skippedReason) {
		lines.push(`MC：跳过 / ${monteCarlo.skippedReason}`);
	}

	const health = result?.diagnostics?.dataHealth;
	if (health) {
		const fundingText =
			health.fundingRateCoveragePct === undefined
				? ""
				: ` / 资金费率${formatPercent(health.fundingRateCoveragePct)}`;
		lines.push(
			`数据：${Number(health.candles || 0)}根 / 断档${Number(health.gaps || 0)}处 / 新鲜度${formatNumber(health.staleHours, 1)}h${fundingText}`,
		);
	}

	return lines;
}

async function buildAgentAuditText(): Promise<string> {
	try {
		await dbClient.execute(`CREATE TABLE IF NOT EXISTS agent_api_audit (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      created_at TEXT NOT NULL,
      route TEXT NOT NULL,
      scope TEXT NOT NULL,
      status INTEGER NOT NULL,
      message TEXT,
      token_id INTEGER,
      agent_name TEXT,
      method TEXT,
      idempotency_key TEXT,
      duration_ms INTEGER,
      request_summary TEXT,
      response_summary TEXT
    )`);
		await dbClient
			.execute("ALTER TABLE agent_api_audit ADD COLUMN agent_name TEXT")
			.catch(() => {});
		await dbClient
			.execute("ALTER TABLE agent_api_audit ADD COLUMN method TEXT")
			.catch(() => {});
		await dbClient
			.execute("ALTER TABLE agent_api_audit ADD COLUMN duration_ms INTEGER")
			.catch(() => {});
		const res = await dbClient.execute({
			sql: "SELECT created_at, route, scope, status, message, agent_name, method, duration_ms FROM agent_api_audit ORDER BY id DESC LIMIT 10",
			args: [],
		});
		if (res.rows.length === 0) return "【Agent审计】\n暂无记录";
		const lines = ["【Agent审计】"];
		for (const row of res.rows) {
			lines.push(
				"",
				`${String(row.created_at || "-")
					.replace("T", " ")
					.slice(
						0,
						19,
					)} ${row.scope}/${row.status} ${row.duration_ms ?? "-"}ms`,
				`${row.method || "-"} ${row.route || "-"}`,
				`Agent：${row.agent_name || "-"}`,
				`${row.message || "-"}`,
			);
		}
		return lines.join("\n");
	} catch (error: any) {
		return `【Agent审计】\n读取失败：${String(error?.message || error)}`;
	}
}

async function buildBacktestStatusText(): Promise<string> {
	const state = await getBacktestState();
	const cfg = state.config;
	const result = state.lastResult;
	const lines = [
		"【智能回测状态】",
		`状态：${state.running ? "运行中" : "待机"}`,
		`自动回测：${cfg.enabled ? "启用" : "关闭"}`,
		`标的/周期：${cfg.symbol} / ${cfg.timeframeMinutes}m`,
		`数据文件：${cfg.csvPath}`,
		`上次运行：${state.lastRunAt || "-"}`,
		`下次运行：${state.nextRunAt || "-"}`,
		`上次采集：${state.lastDataCollectAt || "-"}`,
		`错误：${state.lastError || state.lastDataCollectError || "无"}`,
		`最近方案：${result?.selected?.proposal?.name || "-"}`,
		`质量门槛：${result ? (result.qualityGate?.passed ? "通过" : "未通过") : "-"}`,
	];
	if (result)
		lines.push(...formatBacktestValidationSummary(result).slice(0, 4));
	return lines.join("\n");
}

async function buildBacktestLastText(): Promise<string> {
	const state = await getBacktestState();
	const result = state.lastResult;
	if (!result)
		return "【最近回测】\n暂无本次运行结果，可查看 /backtest history。";
	const selected = result.selected;
	const lines = [
		"【最近回测】",
		`方案：${selected.proposal?.name || "-"}`,
		`风格：${selected.proposal?.style || "-"}`,
		`应用：${result.applied ? "已应用" : "未应用"}`,
		`质量门槛：${result.qualityGate?.passed ? "通过" : "未通过"}`,
		...formatBacktestMetrics(selected.metrics || {}),
		...formatBacktestValidationSummary(result),
	];
	const reasons = result.qualityGate?.reasons || [];
	if (reasons.length > 0) lines.push("", "门槛原因：", ...reasons.slice(0, 5));
	return lines.join("\n");
}

function normalizeBacktestSymbolFilter(value?: string): string {
	return String(value || "")
		.trim()
		.toUpperCase()
		.replace(/[_-]?USDT$/, "");
}

async function buildBacktestHistoryText(
	symbolFilter?: string,
	timeframeFilter?: string,
): Promise<string> {
	const symbolKey = normalizeBacktestSymbolFilter(symbolFilter);
	const timeframeKey = String(timeframeFilter || "")
		.trim()
		.toLowerCase();
	const history = (await getBacktestHistory(50))
		.filter((item) => {
			const itemSymbol = normalizeBacktestSymbolFilter(
				item.symbol || item.config?.symbol,
			);
			const itemTimeframe = String(
				item.config?.dataTimeframe || `${item.config?.timeframeMinutes || ""}m`,
			).toLowerCase();
			return (
				(!symbolKey || itemSymbol === symbolKey) &&
				(!timeframeKey || itemTimeframe === timeframeKey)
			);
		})
		.slice(0, 5);
	if (history.length === 0) return "【回测历史】\n暂无匹配历史回测";
	const lines = ["【回测历史】"];
	if (symbolKey || timeframeKey)
		lines.push(`过滤：${symbolKey || "全部"} / ${timeframeKey || "全部周期"}`);
	for (const item of history) {
		lines.push(
			"",
			`#${item.id} ${String(item.createdAt || "-")
				.replace("T", " ")
				.slice(0, 19)}`,
			`标的/周期：${item.symbol || "-"} / ${item.config?.dataTimeframe || `${item.config?.timeframeMinutes || "-"}m`}`,
			`方案：${item.selectedName || "-"}`,
			`应用：${item.applied ? "是" : "否"}`,
			...formatBacktestMetrics(
				item.metrics || item.result?.selected?.metrics || {},
			),
			...formatBacktestValidationSummary(item.result || item),
		);
	}
	return lines.join("\n");
}

async function buildBacktestCheckText(): Promise<string> {
	const dataset = await checkBacktestDataset();
	const health = dataset.health;
	const lines = [
		"【回测数据检查】",
		`文件：${dataset.filePath}`,
		`K线：${Number(health.candles || 0)}`,
		`范围：${health.startTime || "-"} 至 ${health.endTime || "-"}`,
		`连续片段：${Number(health.segments || 0)}，最大 ${Number(health.largestSegmentCandles || 0)} 根`,
		`断档：${Number(health.gaps || 0)} 处，最大 ${(Number(health.maxGapMs || 0) / 3600000).toFixed(2)} 小时`,
		`新鲜度：${Number(health.staleHours || 0).toFixed(1)} 小时`,
	];
	if (health.warnings?.length)
		lines.push("", "风险提示：", ...health.warnings.slice(0, 5));
	return lines.join("\n");
}

async function runBacktestAndBuildText(): Promise<string> {
	const result = await runBacktestNow();
	return [
		"【回测完成】",
		`方案：${result.selected.proposal?.name || "-"}`,
		`应用：${result.applied ? "已应用" : "未应用"}`,
		`质量门槛：${result.qualityGate?.passed ? "通过" : "未通过"}`,
		...formatBacktestMetrics(result.selected.metrics || {}),
		...formatBacktestValidationSummary(result),
	].join("\n");
}

function formatReflectionSummary(
	summary: Awaited<ReturnType<typeof getSignalReflectionSummary>>,
): string {
	const lines = [
		"【信号后验】",
		`样本/命中：${summary.evaluated} / ${summary.correct}`,
		`命中率/均值：${formatPercent(summary.accuracy)} / ${formatNumber(summary.avgReturnPct, 3)}%`,
	];
	const top = (items: Record<string, any>) =>
		Object.entries(items || {})
			.sort(
				(a, b) => Number(b[1]?.evaluated || 0) - Number(a[1]?.evaluated || 0),
			)
			.slice(0, 5)
			.map(
				([key, value]) =>
					`${key}:${Number(value.evaluated || 0)}条/${formatPercent(value.accuracy)}`,
			)
			.join("，");
	const grade = top(summary.byGrade);
	const regime = top(summary.byRegime);
	const filter = top(summary.byFilter);
	const symbol = top(summary.bySymbol);
	if (grade) lines.push(`等级：${grade}`);
	if (regime) lines.push(`Regime：${regime}`);
	if (filter) lines.push(`Filter：${filter}`);
	if (symbol) lines.push(`Symbol：${symbol}`);
	return lines.join("\n");
}

async function buildBacktestReflectionText(run = false): Promise<string> {
	const summary = run
		? await runSignalReflection({
				horizonMinutes: 60,
				limit: 200,
				overwrite: true,
			})
		: await getSignalReflectionSummary(500);
	return formatReflectionSummary(summary);
}

async function applyBacktestAndBuildText(): Promise<string> {
	await applyLastBacktestResult(false);
	return "【操作成功】\n最新回测方案已应用。";
}

async function handleBacktestCommand(
	parts: string[],
	chatId: string | number,
): Promise<string> {
	const action = parts[1]?.toLowerCase() || "status";
	if (action === "status") return buildBacktestStatusText();
	if (action === "last") return buildBacktestLastText();
	if (action === "history") return buildBacktestHistoryText(parts[2], parts[3]);
	if (action === "check") return buildBacktestCheckText();
	if (action === "reflection")
		return buildBacktestReflectionText(parts[2]?.toLowerCase() === "run");
	if (action === "run")
		return createConfirmation(
			chatId,
			"立即运行智能回测",
			runBacktestAndBuildText,
		);
	if (action === "apply")
		return createConfirmation(
			chatId,
			"应用最新智能回测方案",
			applyBacktestAndBuildText,
		);
	return [
		"【智能回测命令】",
		"/backtest status：查看回测状态",
		"/backtest last：查看最近回测",
		"/backtest history：查看回测历史",
		"/backtest history BTC 15m：按币种/周期过滤",
		"/backtest check：检查回测数据",
		"/backtest reflection：查看信号后验",
		"/backtest reflection run：刷新后验统计",
		"/backtest run：立即回测",
		"/backtest apply：应用最新方案",
	].join("\n");
}

async function buildPaperSymbolsText(): Promise<string> {
	const state = await getPaperTradingState();
	const stats = new Map<
		string,
		{
			opens: number;
			closes: number;
			wins: number;
			pnl: number;
			fees: number;
			positions: number;
			unrealized: number;
		}
	>();
	for (const trade of state.trades) {
		const item = stats.get(trade.symbol) || {
			opens: 0,
			closes: 0,
			wins: 0,
			pnl: 0,
			fees: 0,
			positions: 0,
			unrealized: 0,
		};
		if (trade.type === "open") item.opens += 1;
		if (trade.type === "close") {
			item.closes += 1;
			item.pnl += Number(trade.pnl || 0);
			if (Number(trade.pnl || 0) > 0) item.wins += 1;
		}
		item.fees += Number(trade.fee || 0);
		stats.set(trade.symbol, item);
	}
	for (const position of state.positions) {
		const item = stats.get(position.symbol) || {
			opens: 0,
			closes: 0,
			wins: 0,
			pnl: 0,
			fees: 0,
			positions: 0,
			unrealized: 0,
		};
		item.positions += 1;
		item.unrealized += Number(position.unrealizedPnl || 0);
		stats.set(position.symbol, item);
	}
	const rows = Array.from(stats.entries()).sort(
		(a, b) => b[1].pnl + b[1].unrealized - (a[1].pnl + a[1].unrealized),
	);
	if (rows.length === 0) return "【影子账户币种表现】\n暂无数据";
	const lines = ["【影子账户币种表现】"];
	for (const [symbol, item] of rows.slice(0, 12)) {
		const total = item.pnl + item.unrealized;
		lines.push(
			"",
			`${symbol}：${total >= 0 ? "+" : ""}${formatNumber(total)} USDT`,
			`已实现/浮盈亏：${item.pnl >= 0 ? "+" : ""}${formatNumber(item.pnl)} / ${item.unrealized >= 0 ? "+" : ""}${formatNumber(item.unrealized)}`,
			`开仓/平仓/持仓：${item.opens} / ${item.closes} / ${item.positions}`,
			`胜率/手续费：${item.closes > 0 ? formatNumber((item.wins / item.closes) * 100) : "0.00"}% / ${formatNumber(item.fees)} USDT`,
		);
	}
	return lines.join("\n");
}

async function closePaperAllAndBuildText(): Promise<string> {
	const state = await closeAllPaperPositions("telegram_paper_close_all");
	return [
		"【操作成功】",
		"影子账户持仓已全部按当前价平仓。",
		`余额/权益：${formatNumber(state.balance)} / ${formatNumber(state.equity)} USDT`,
		`剩余持仓：${state.positions.length}`,
	].join("\n");
}

async function buildPaperStatsText(): Promise<string> {
	const state = await getPaperTradingState();
	const lines = ["【影子账户策略统计】"];
	for (const strategy of state.strategies) {
		const trades = state.trades.filter(
			(trade) => (trade.strategy || "balanced") === strategy.name,
		);
		const closed = trades.filter((trade) => trade.type === "close");
		const wins = closed.filter((trade) => Number(trade.pnl || 0) > 0).length;
		const pnl = strategy.balance - strategy.initialBalance;
		const fees = trades.reduce((sum, trade) => sum + Number(trade.fee || 0), 0);
		let balance = strategy.initialBalance;
		let peak = balance;
		let maxDrawdown = 0;
		for (const trade of [...trades].reverse()) {
			if (trade.type === "open") balance -= Number(trade.fee || 0);
			if (trade.type === "close") balance += Number(trade.pnl || 0);
			peak = Math.max(peak, balance);
			if (peak > 0)
				maxDrawdown = Math.max(maxDrawdown, ((peak - balance) / peak) * 100);
		}
		const openPositions = state.positions.filter(
			(position) => (position.strategy || "balanced") === strategy.name,
		);
		const unrealized = openPositions.reduce(
			(sum, position) => sum + Number(position.unrealizedPnl || 0),
			0,
		);
		lines.push(
			"",
			`${strategy.name}`,
			`余额：${formatNumber(strategy.balance)} USDT（${pnl >= 0 ? "+" : ""}${formatNumber(pnl)}）`,
			`平仓/胜率：${closed.length} / ${closed.length > 0 ? formatNumber((wins / closed.length) * 100) : "0.00"}%`,
			`持仓/浮盈亏：${openPositions.length} / ${unrealized >= 0 ? "+" : ""}${formatNumber(unrealized)} USDT`,
			`最大回撤/手续费：${formatNumber(maxDrawdown)}% / ${formatNumber(fees)} USDT`,
		);
	}
	return lines.join("\n");
}

async function buildPaperStatusText(): Promise<string> {
	const state = await getPaperTradingState();
	const pnl = state.equity - state.initialBalance;
	const strategyLines = state.strategies.slice(0, 5).map((strategy) => {
		const strategyPnl = strategy.balance - strategy.initialBalance;
		return `${strategy.name}：${strategy.balance.toFixed(2)} USDT（${strategyPnl >= 0 ? "+" : ""}${strategyPnl.toFixed(2)}）`;
	});
	return [
		"【影子账户】",
		`状态：${state.enabled ? "启用" : "关闭"}`,
		`余额：${state.balance.toFixed(2)} USDT`,
		`权益：${state.equity.toFixed(2)} USDT`,
		`可用：${state.availableBalance.toFixed(2)} USDT`,
		`浮盈亏：${state.unrealizedPnl >= 0 ? "+" : ""}${state.unrealizedPnl.toFixed(2)} USDT`,
		`总收益：${pnl >= 0 ? "+" : ""}${pnl.toFixed(2)} USDT`,
		`持仓：${state.positions.length}`,
		`交易记录：${state.trades.length}`,
		"",
		"策略：",
		...(strategyLines.length > 0 ? strategyLines : ["暂无策略"]),
	].join("\n");
}

async function handlePaperCommand(
	parts: string[],
	chatId: string | number,
): Promise<string> {
	const action = parts[1]?.toLowerCase() || "status";
	if (action === "status") return buildPaperStatusText();
	if (action === "positions" || action === "pos")
		return buildPaperPositionsText();
	if (action === "trades") return buildPaperTradesText();
	if (action === "stats") return buildPaperStatsText();
	if (action === "symbols") return buildPaperSymbolsText();
	if (action === "closeall" || action === "kill")
		return createConfirmation(
			chatId,
			"平掉全部影子账户持仓",
			closePaperAllAndBuildText,
		);
	if (action === "on") {
		return createConfirmation(chatId, "启用影子账户", async () => {
			await configurePaperTrading({ enabled: true });
			return "【操作成功】\n影子账户：已启用";
		});
	}
	if (action === "off") {
		return createConfirmation(chatId, "关闭影子账户", async () => {
			await configurePaperTrading({ enabled: false });
			return "【操作成功】\n影子账户：已关闭";
		});
	}
	if (action === "reset") {
		const balance = Number(parts[2] || 1000);
		const nextBalance =
			Number.isFinite(balance) && balance > 0 ? balance : 1000;
		return createConfirmation(
			chatId,
			`重置影子账户为 ${nextBalance} USDT`,
			async () => {
				await resetPaperTrading(nextBalance);
				return `【操作成功】\n影子账户已重置为 ${nextBalance} USDT`;
			},
		);
	}
	return [
		"【影子账户命令】",
		"/paper：查看影子账户",
		"/paper positions：查看影子持仓",
		"/paper trades：查看影子交易",
		"/paper stats：查看策略统计",
		"/paper symbols：查看币种表现",
		"/paper on：启用影子账户",
		"/paper off：关闭影子账户",
		"/paper closeall：平掉全部影子持仓",
		"/paper reset 1000：重置余额",
	].join("\n");
}

async function handleCommand(
	text: string,
	chatId: string | number,
): Promise<string> {
	const parts = text.trim().split(/\s+/);
	const command = parts[0]?.toLowerCase().replace(/@[^\s]+$/, "") || "";
	if (command === "/start" || command === "/help") {
		return [
			"【可用命令】",
			"/status：查看系统状态",
			"/account：查看账户概览",
			"/positions：查看当前持仓",
			"/features：查看 TG 功能",
			"/pause：暂停开新仓",
			"/closeonly：只允许平仓",
			"/normal：恢复正常模式",
			"/scanner：切换到 Scanner 模式",
			"/loop：切换到 Trading Loop 模式",
			"/paper：查看影子账户",
			"/paper positions：查看影子持仓",
			"/paper trades：查看影子交易",
			"/paper stats：查看策略统计",
			"/paper symbols：查看币种表现",
			"/signals：查看 Scanner 信号归因",
			"/signals BTC：查看指定币种归因",
			"/risk：查看风控状态",
			"/alerts：查看预警任务",
			"/scanner status：查看 Scanner 状态",
			"/backtest status：查看回测状态",
			"/backtest last：查看最近回测",
			"/backtest history：查看回测历史",
			"/backtest history BTC 15m：过滤回测历史",
			"/backtest check：检查回测数据",
			"/backtest reflection：查看信号后验",
			"/backtest reflection run：刷新后验统计",
			"/backtest run：立即回测",
			"/backtest apply：应用最新方案",
			"/agent audit：查看Agent审计",
			"/trades：查看最近交易",
			"/decisions：查看最近决策",
			"/report：查看今日交易报告",
			"/report week：查看本周交易报告",
			"/paper on：启用影子账户",
			"/paper off：关闭影子账户",
			"/paper closeall：平掉全部影子持仓",
			"/paper reset 1000：重置影子账户",
			"/confirm 1234：确认变更类操作",
			"/help：查看帮助",
		].join("\n");
	}
	if (command === "/confirm") return confirmPending(chatId, parts[1] || "");
	if (command === "/status") return buildStatusText();
	if (command === "/account") return buildAccountText();
	if (command === "/positions" || command === "/pos")
		return buildPositionsText();
	if (command === "/features") return buildFeaturesText();
	if (command === "/signals") return buildSignalAttributionText(parts[1]);
	if (command === "/risk") return buildRiskText();
	if (command === "/alerts") return buildAlertsText();
	if (command === "/scannerstatus") return buildScannerStatusText();
	if (command === "/backtest") return handleBacktestCommand(parts, chatId);
	if (command === "/agent" && parts[1]?.toLowerCase() === "audit")
		return buildAgentAuditText();
	if (command === "/scanner" && parts[1]?.toLowerCase() === "status")
		return buildScannerStatusText();
	if (command === "/trades") return buildRecentTradesText();
	if (command === "/decisions") return buildRecentDecisionsText();
	if (command === "/report")
		return buildTradingReportText(
			parts[1]?.toLowerCase() === "week" ? "week" : "day",
		);
	if (command === "/paper") return handlePaperCommand(parts, chatId);
	if (command === "/pause") {
		return createConfirmation(chatId, "暂停开新仓", async () => {
			await setSafetyMode("pause_new_positions");
			return "【操作成功】\n安全模式：暂停开新仓";
		});
	}
	if (command === "/closeonly") {
		return createConfirmation(chatId, "只允许平仓", async () => {
			await setSafetyMode("close_only");
			return "【操作成功】\n安全模式：只允许平仓";
		});
	}
	if (command === "/normal") {
		return createConfirmation(chatId, "恢复正常模式", async () => {
			await setSafetyMode("normal");
			return "【操作成功】\n安全模式：正常";
		});
	}
	if (command === "/scanner") {
		return createConfirmation(chatId, "切换到 Scanner 模式", async () => {
			const active = await switchOperationMode("market_scanner");
			return active ? "【操作成功】\n运行模式：Scanner" : "【模式已保存】\nScanner 循环尚未启动";
		});
	}
	if (command === "/loop") {
		return createConfirmation(chatId, "切换到 Trading Loop 模式", async () => {
			const active = await switchOperationMode("trading_loop");
			return active ? "【操作成功】\n运行模式：Trading Loop" : "【模式已保存】\nTrading Loop 尚未启动";
		});
	}
	return "【未知命令】\n发送 /help 查看可用命令。";
}

function scheduleNextPoll(delayMs: number): void {
	if (!running) return;
	if (timer !== null) clearTimeout(timer);
	timer = setTimeout(
		() => {
			timer = null;
			void pollOnce();
		},
		Math.max(0, Math.floor(delayMs)),
	);
}

function isActivePollingGeneration(generation: number): boolean {
	return running && lifecycleGeneration === generation;
}

function getPollRetryDelay(error: unknown, fallbackMs: number): number {
	if (error instanceof TelegramTransportError && error.retryAfterMs) {
		return error.retryAfterMs;
	}
	return fallbackMs;
}

async function pollOnce() {
	if (polling || !running) return;
	const pollGeneration = lifecycleGeneration;
	polling = true;
	let nextDelayMs = 0;
	let pollIntervalMs = 3_000;
	try {
		const config = await getTelegramCommandConfig();
		if (!isActivePollingGeneration(pollGeneration)) return;
		pollIntervalMs = config.pollIntervalMs;
		const readiness = getCommandReadiness(config);
		if (!readiness.ready) {
			stopReasonCode = readiness.reasonCode;
			warnCommandReadinessOnce(readiness.reasonCode);
			running = false;
			return;
		}
		const data = await telegramTransport.getUpdates<TelegramResponse>(
			config.botToken,
			{
				offset: offset > 0 ? offset : undefined,
				timeout: 20,
				allowed_updates: ["message"],
			},
		);
		if (!isActivePollingGeneration(pollGeneration)) return;
		const updates = Array.isArray(data?.result)
			? (data.result as TelegramUpdate[])
			: [];
		for (const update of updates) {
			if (!isActivePollingGeneration(pollGeneration)) return;
			offset = Math.max(offset, Number(update.update_id || 0) + 1);
			const chatId = update.message?.chat?.id;
			const text = update.message?.text || "";
			if (!chatId || !text.startsWith("/")) continue;
			if (String(chatId) !== String(config.chatId)) {
				await sendMessage(
					config.botToken,
					chatId,
					"【未授权】\n当前聊天无权操作，请检查 Telegram Chat ID 配置。",
				).catch(() => {});
				continue;
			}
			try {
				const reply = await handleCommand(text, chatId);
				await sendMessage(config.botToken, chatId, reply);
			} catch (error) {
				await sendMessage(
					config.botToken,
					chatId,
					`【执行失败】\n原因：${error instanceof Error ? error.message : String(error)}`,
				);
			}
		}
	} catch (error) {
		nextDelayMs = getPollRetryDelay(error, pollIntervalMs);
		logger.warn(
			`Telegram 命令轮询失败: ${error instanceof Error ? error.message : String(error)}`,
		);
	} finally {
		polling = false;
		if (isActivePollingGeneration(pollGeneration))
			scheduleNextPoll(nextDelayMs);
	}
}

export async function startTelegramCommandService() {
	if (running || starting) return;
	starting = true;
	const startGeneration = ++lifecycleGeneration;
	try {
		const config = await getTelegramCommandConfig();
		if (startGeneration !== lifecycleGeneration) return;
		const readiness = getCommandReadiness(config);
		if (!readiness.ready) {
			stopReasonCode = readiness.reasonCode;
			warnCommandReadinessOnce(readiness.reasonCode);
			return;
		}
		await initTelegramOffset(config.botToken);
		if (startGeneration !== lifecycleGeneration) return;
		await syncTelegramCommandMenu(config.botToken).catch((error) => {
			logger.warn(
				`Telegram 命令菜单同步失败: ${error instanceof Error ? error.message : String(error)}`,
			);
		});
		if (startGeneration !== lifecycleGeneration) return;
		running = true;
		stopReasonCode = null;
		logger.info("Telegram 命令服务已启动");
		scheduleNextPoll(0);
	} finally {
		if (startGeneration === lifecycleGeneration) starting = false;
	}
}

export function stopTelegramCommandService() {
	running = false;
	starting = false;
	stopReasonCode = "stopped";
	lifecycleGeneration += 1;
	if (timer !== null) {
		clearTimeout(timer);
		timer = null;
	}
}

export function getTelegramCommandServiceStatus() {
	return {
		running,
		starting,
		polling,
		stopReasonCode,
	};
}

export const __telegramCommandServiceTestHooks = {
	formatBacktestMetrics,
	formatBacktestValidationSummary,
};
