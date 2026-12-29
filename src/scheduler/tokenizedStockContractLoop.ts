import { equityUniverse } from "../marketDiscovery/universeService";
import { readPolicy } from "../system/instrumentPolicy";
import { getTokenizedStockContractState,listTokenizedStockRestingOrders } from "../services/tokenizedStockContractTradingService";
import { isTokenizedStockModuleEnabled } from "../config/tokenizedStockModule";
import { createClient } from "../database/runtimeClient";
import {
	type UsEquityPortfolioCycleRecord,
	runUsEquityPortfolioCycle,
} from "../services/tokenizedStockPortfolioPlanner";
import {
	type TokenizedStockContractSettings,
	type UsEquityQuantStrategyId,
	getTokenizedStockContractSettings,
	isUsEquityThreeEngineStrategy,
} from "../services/tokenizedStockContractConfig";
import { isUsEquityClosingWindow } from "../services/usEquityThreeEngines";
import {
	type TokenizedStockSessionInfo,
	classifyTokenizedStockSession,
	computeNext15mBarCloseDelayMs,
	getSessionRiskProfile,
	isUsEquityOrbAlignedScheduleWindow,
} from "../services/tokenizedStockContractSession";
import { getTokenizedStockContractUniverse } from "../services/tokenizedStockContractUniverse";
import { isTradingLoopsEnabled } from "../system/tradingLoopsSwitch";
import { getExchangeCapabilities } from "../services/exchangeCapabilities";
import { getExchangeType } from "../services/exchangeClient";
import { createLogger } from "../utils/loggerUtils";
import { getRuntimeNumber } from "../utils/runtimeConfig";

const logger = createLogger({
	name: "tokenized-stock-contract-loop",
	level: "info",
});

export interface TokenizedStockContractLoopDecision {
	shouldRun: boolean;
	reasonCode:
		| "ready"
		| "disabled"
		| "global_trading_loops_disabled"
		| "already_running"
		| "empty_watchlist"
		| "session_closed"
		| "no_tradable_contracts";
	reason: string;
}

export interface TokenizedStockContractLoopResult {
	status: "success" | "skipped" | "failed" | "reconciling" | "partial";
	reasonCode: TokenizedStockContractLoopDecision["reasonCode"] | "execution_failed" | "receipt_pending" | "partial" | "llm_failed" | "scheduler_stopped";
	message: string;
	createdAt: string;
	responseText?: string;
	toolEvents?: Array<{
		toolName: string;
		status: "called" | "completed";
		input?: unknown;
		output?: unknown;
	}>;
	promptChars?: number;
	cycleId?: string;
	cycle?: UsEquityPortfolioCycleRecord;
}

export interface TokenizedStockContractLoopStatus {
	started: boolean;
	running: boolean;
	nextRunAt: string | null;
	currentIntervalMs: number;
	lastRunAt: string | null;
	lastFinishedAt: string | null;
	lastResult: TokenizedStockContractLoopResult | null;
	resultHistory: TokenizedStockContractLoopResult[];
}

const RESULT_HISTORY_LIMIT = 20;
const historyDb = createClient({
	url: process.env.DATABASE_URL || "file:./.voltagent/trading.db",
});
let historyStorageReady: Promise<void> | null = null;
let timer: ReturnType<typeof setTimeout> | null = null;
let started = false;
let running = false;
let nextRunAt: string | null = null;
let currentIntervalMs = computeTokenizedStockContractSchedulerIntervalMs(
	classifyTokenizedStockSession(),
);
let lastRunAt: string | null = null;
let lastFinishedAt: string | null = null;
let lastResult: TokenizedStockContractLoopResult | null = null;
const resultHistory: TokenizedStockContractLoopResult[] = [];

function clearLoopTimer() {
	if (timer) {
		clearTimeout(timer);
		timer = null;
	}
	nextRunAt = null;
}

function makeResult(
	status: TokenizedStockContractLoopResult["status"],
	reasonCode: TokenizedStockContractLoopResult["reasonCode"],
	message: string,
	extra: Partial<TokenizedStockContractLoopResult> = {},
): TokenizedStockContractLoopResult {
	return recordLoopResult({
		status,
		reasonCode,
		message,
		createdAt: new Date().toISOString(),
		...extra,
	});
}

async function ensureHistoryStorage(): Promise<void> {
	if (!historyStorageReady) {
		historyStorageReady = historyDb.execute(`
			CREATE TABLE IF NOT EXISTS tokenized_stock_contract_llm_results (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				status TEXT NOT NULL,
				reason_code TEXT NOT NULL,
				message TEXT NOT NULL,
				response_text TEXT,
				tool_events_json TEXT,
				prompt_chars INTEGER,
				created_at TEXT NOT NULL
			)
		`).then(() => undefined).catch((error) => {
			historyStorageReady = null;
			throw error;
		});
	}
	await historyStorageReady;
}

async function persistLoopResult(result: TokenizedStockContractLoopResult): Promise<void> {
	await ensureHistoryStorage();
	await historyDb.execute({
		sql: `INSERT INTO tokenized_stock_contract_llm_results
		      (status, reason_code, message, response_text, tool_events_json, prompt_chars, created_at)
		      VALUES (?, ?, ?, ?, ?, ?, ?)`,
		args: [
			result.status,
			result.reasonCode,
			result.message,
			result.responseText || null,
			result.toolEvents ? JSON.stringify(result.toolEvents) : null,
			result.promptChars ?? null,
			result.createdAt,
		],
	});
}

async function restoreResultHistory(): Promise<void> {
	await ensureHistoryStorage();
	const rows = await historyDb.execute({
		sql: `SELECT * FROM tokenized_stock_contract_llm_results
		      ORDER BY created_at DESC, id DESC LIMIT ?`,
		args: [RESULT_HISTORY_LIMIT],
	});
	resultHistory.splice(0, resultHistory.length);
	for (const row of rows.rows) {
		let toolEvents: TokenizedStockContractLoopResult["toolEvents"] = [];
		try {
			toolEvents = row.tool_events_json
				? JSON.parse(String(row.tool_events_json))
				: [];
		} catch {}
		resultHistory.push({
			status: String(row.status) as TokenizedStockContractLoopResult["status"],
			reasonCode: String(row.reason_code) as TokenizedStockContractLoopResult["reasonCode"],
			message: String(row.message || ""),
			responseText: row.response_text ? String(row.response_text) : undefined,
			toolEvents,
			promptChars: row.prompt_chars === null ? undefined : Number(row.prompt_chars),
			createdAt: String(row.created_at || ""),
		});
	}
	lastResult = resultHistory[0] || null;
}

function recordLoopResult(
	result: TokenizedStockContractLoopResult,
): TokenizedStockContractLoopResult {
	lastResult = result;
	resultHistory.unshift(result);
	if (resultHistory.length > RESULT_HISTORY_LIMIT) {
		resultHistory.splice(RESULT_HISTORY_LIMIT);
	}
	void persistLoopResult(result).catch((error) => {
		logger.warn(`美股代币合约 LLM 结果持久化失败: ${String(error)}`);
	});
	return result;
}

function computeNext1hBarCloseDelayMs(nowMs = Date.now(), offsetMs = 6_000): number {
	const hourMs = 3_600_000;
	const nextHour = Math.floor(nowMs / hourMs) * hourMs + hourMs + offsetMs;
	const delay = nextHour - nowMs;
	return delay >= 1_000 ? delay : delay + hourMs;
}

const US_EQUITY_CLOSING_WINDOW_START_MINUTES = 15 * 60 + 15; // 15:15 ET

function computeDelayToUsEquityClosingWindowStartMs(
	session: TokenizedStockSessionInfo,
	nowMs = Date.now(),
	offsetMs = 6_000,
): number | null {
	if (session.session === "closed") return null;
	if (session.dayOfWeek < 1 || session.dayOfWeek > 5) return null;
	if (session.minutesOfDay >= US_EQUITY_CLOSING_WINDOW_START_MINUTES) return null;
	const minutesUntil = US_EQUITY_CLOSING_WINDOW_START_MINUTES - session.minutesOfDay;
	const remMsInMin = ((nowMs % 60_000) + 60_000) % 60_000;
	const delayMs = minutesUntil * 60_000 - remMsInMin + offsetMs;
	if (!Number.isFinite(delayMs) || delayMs < 1_000) return null;
	const targetSession = classifyTokenizedStockSession(new Date(nowMs + delayMs));
	if (!isUsEquityClosingWindow(targetSession)) return null;
	return delayMs;
}

export function computeTokenizedStockContractSchedulerIntervalMs(
	session: TokenizedStockSessionInfo,
	nowMs = Date.now(),
	enabledStrategies?: readonly UsEquityQuantStrategyId[],
): number {
	// 若显式传入启用策略且全为三引擎策略（无已退役的 ORB/15m 策略），跳过 09:45–12:00 ET 废弃高频轮询：
	// 尾盘 15:15–16:00 ET（XSec/IBS 触发窗）按 15m 收盘 +6s 对齐，其余常规/盘前/夜盘按 1H 收盘 +6s 对齐（供 CrossProxy 1H 信号触发）；
	// 并在 15:15 ET 前钳位唤醒时间，确保 15:00 ET 整点运行后不会直接睡到 16:00 ET 而跳过整个尾盘窗口。
	if (Array.isArray(enabledStrategies) && enabledStrategies.length > 0) {
		const threeEngineOnly = enabledStrategies.every((s) => isUsEquityThreeEngineStrategy(s));
		if (threeEngineOnly) {
			if (isUsEquityClosingWindow(session)) {
				return computeNext15mBarCloseDelayMs(nowMs, 6_000);
			}
			const hasCrossProxy = enabledStrategies.includes("crypto_proxy_zscore");
			const hasClosingStrategy =
				enabledStrategies.includes("ibs_rsi2_daily") ||
				enabledStrategies.includes("xsec_momentum_daily");
			const profile = getSessionRiskProfile(session);
			const baseDelay =
				hasCrossProxy || session.session === "regular" || session.session === "premarket"
					? computeNext1hBarCloseDelayMs(nowMs, 6_000)
					: Math.max(1, profile.llmIntervalMinutes) * 60 * 1000;
			if (hasClosingStrategy) {
				const closingStartDelay = computeDelayToUsEquityClosingWindowStartMs(session, nowMs, 6_000);
				if (closingStartDelay !== null && closingStartDelay < baseDelay) {
					return closingStartDelay;
				}
			}
			return baseDelay;
		}
	}
	// 兼容旧调用（未传 enabledStrategies 时沿用原 ORB 对齐窗口，确保旧测试行为不变，同时防止跨过 15:15 ET 尾盘窗）
	if (isUsEquityOrbAlignedScheduleWindow(session)) {
		return computeNext15mBarCloseDelayMs(nowMs, 6_000);
	}
	const profile = getSessionRiskProfile(session);
	const baseDelay = Math.max(1, profile.llmIntervalMinutes) * 60 * 1000;
	if (session.session === "regular") {
		const closingStartDelay = computeDelayToUsEquityClosingWindowStartMs(session, nowMs, 6_000);
		if (closingStartDelay !== null && closingStartDelay < baseDelay) {
			return closingStartDelay;
		}
	}
	return baseDelay;
}

export function resolveTokenizedStockContractLoopDecision(input: {
	settings: Pick<TokenizedStockContractSettings, "enabled" | "watchlist">;
	session: TokenizedStockSessionInfo;
	universeTradableCount: number;
	hasManagedPositions?: boolean;
	hasActiveOrders?:boolean;
	running: boolean;
	globalTradingLoopsEnabled?: boolean;
}): TokenizedStockContractLoopDecision {
	if (input.globalTradingLoopsEnabled === false) {
		return {
			shouldRun: false,
			reasonCode: "global_trading_loops_disabled",
			reason: "自动交易总开关已关闭，跳过美股代币合约 LLM 决策",
		};
	}
	if (!input.settings.enabled) {
		return {
			shouldRun: false,
			reasonCode: "disabled",
			reason: "美股代币合约模块未启用",
		};
	}
	if (input.running) {
		return {
			shouldRun: false,
			reasonCode: "already_running",
			reason: "上一轮美股代币合约 LLM 决策仍在运行",
		};
	}
	if (!input.hasManagedPositions && !input.hasActiveOrders && !input.settings.watchlist.length) {
		return {
			shouldRun: false,
			reasonCode: "empty_watchlist",
			reason: "美股代币合约 watchlist 为空",
		};
	}
	if (!input.hasManagedPositions && !input.hasActiveOrders && input.universeTradableCount <= 0) {
		return {
			shouldRun: false,
			reasonCode: "no_tradable_contracts",
			reason: "交易所当前没有可交易的 watchlist 合约",
		};
	}
	return {
		shouldRun: true,
		reasonCode: "ready",
		reason: "美股代币合约 LLM 决策条件满足",
	};
}

let lifecycleGeneration = 0;

let lastEnabledStrategies: UsEquityQuantStrategyId[] | undefined;

function scheduleNextRun(delayMs?: number) {
	const generation = lifecycleGeneration;
	if (!started) return;
	clearLoopTimer();
	const session = classifyTokenizedStockSession();
	currentIntervalMs = Math.max(
		1000,
		Math.floor(
			delayMs ?? computeTokenizedStockContractSchedulerIntervalMs(session, Date.now(), lastEnabledStrategies),
		),
	);
	nextRunAt = new Date(Date.now() + currentIntervalMs).toISOString();
	timer = setTimeout(() => {
		timer = null;
		void runTokenizedStockContractDecisionOnce("scheduled").catch(error => {
      logger.warn({error}, "美股合约调度准备失败，下一轮重试");
    }).finally(() => {
			if (generation === lifecycleGeneration) scheduleNextRun();
		});
	}, currentIntervalMs);
}

export async function runTokenizedStockContractDecisionOnce(
	reason = "manual",
): Promise<TokenizedStockContractLoopResult> {
	const generation = lifecycleGeneration;
	if (!getExchangeCapabilities(getExchangeType()).supportsTradFiEquityPerp) {
		stopTokenizedStockContractLoop();
		lastResult = makeResult(
			"skipped",
			"disabled",
			`当前交易所 (${getExchangeType()}) 不支持美股代币永续合约，已自动跳过`,
		);
		return lastResult;
	}
	if (running) {
		lastResult = makeResult(
			"skipped",
			"already_running",
			"上一轮美股代币合约 LLM 决策仍在运行",
		);
		return lastResult;
	}

	const settings = await getTokenizedStockContractSettings();
	lastEnabledStrategies = [...settings.enabledStrategies];
	const session = classifyTokenizedStockSession();
	const globalTradingLoopsEnabled = await isTradingLoopsEnabled().catch(() => false);
	const isManualTrigger = reason === "dashboard_manual" || reason === "manual";
	if (generation !== lifecycleGeneration) return makeResult("skipped", "scheduler_stopped", "调度已停止或重新配置，取消尚未开始的决策");
	if (!settings.enabled || !globalTradingLoopsEnabled) stopTokenizedStockContractLoop();
	const firstDecision = resolveTokenizedStockContractLoopDecision({
		settings,
		session,
		universeTradableCount: 0,
		running,
		globalTradingLoopsEnabled: isManualTrigger ? true : globalTradingLoopsEnabled,
	});
	if (
		!firstDecision.shouldRun &&
		firstDecision.reasonCode !== "no_tradable_contracts" && firstDecision.reasonCode !== "empty_watchlist"
	) {
		lastResult = makeResult(
			"skipped",
			firstDecision.reasonCode,
			firstDecision.reason,
		);
		return lastResult;
	}

	running = true;
	lastRunAt = new Date().toISOString();
	try {
		const universe = await getTokenizedStockContractUniverse();
		const policy = await readPolicy("tokenized_equity_derivative", settings.executionMode).catch(()=>null);
		const eligible = equityUniverse(policy,universe.tradable,()=>true).entries;
		const hasManagedPositions = !eligible.length &&
			(await getTokenizedStockContractState({refreshMarket:false,tradesLimit:1})).positions.length > 0;
		const hasActiveOrders=!eligible.length&&!hasManagedPositions&&
			(await listTokenizedStockRestingOrders({activeOnly:true})).length>0;
		if (generation !== lifecycleGeneration) return makeResult("skipped", "scheduler_stopped", "调度已停止或重新配置");
		const decision = resolveTokenizedStockContractLoopDecision({
			settings,
			session,
			universeTradableCount: eligible.length,
			hasManagedPositions,hasActiveOrders,
			running: false,
			globalTradingLoopsEnabled: isManualTrigger ? true : globalTradingLoopsEnabled,
		});
		if (!decision.shouldRun) {
			lastResult = makeResult("skipped", decision.reasonCode, decision.reason);
			return lastResult;
		}

		const cycle = await runUsEquityPortfolioCycle({ reason, supply:policy?.equityDiscoveryMode==="authorized"?{universe,scope:policy.scope,revision:policy.revision}:undefined });
		if(!isManualTrigger && cycle.status!=="failed")
			void import("../marketDiscovery/equityAdapter").then(m=>m.observeAfterCycle())
				.catch(error=>logger.warn({error},"Equity observation skipped"));
		const summaryText = cycle.proposal?.plan?.rationale || cycle.reason || "美股永续组合决策完成";
		lastResult = makeResult(
			cycle.status === "failed" || cycle.status==="partial" || cycle.status==="reconciling" ? cycle.status : "success",
			cycle.status === "failed" ? "execution_failed" : cycle.status==="reconciling"?"receipt_pending":cycle.status==="partial"?"partial":"ready",
			summaryText,
			{
				responseText: summaryText,
				cycleId: cycle.id,
				cycle,
				toolEvents: cycle.actions.map((a) => ({
					toolName: `us_equity_${a.type}`,
					status: "completed" as const,
					output: a,
				})),
			},
		);
		return lastResult;
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		logger.warn(`美股代币合约 LLM 决策失败: ${message}`);
		lastResult = makeResult("failed", "llm_failed", message);
		return lastResult;
	} finally {
		running = false;
		lastFinishedAt = new Date().toISOString();
		currentIntervalMs = computeTokenizedStockContractSchedulerIntervalMs(
			classifyTokenizedStockSession(),
			Date.now(),
			lastEnabledStrategies,
		);
	}
}

export async function startTokenizedStockContractLoop(options: {
	runImmediately?: boolean;
	initialDelayMs?: number;
} = {}): Promise<void> {
    stopTokenizedStockContractLoop();
    if (!isTokenizedStockModuleEnabled()) return;
    const generation = lifecycleGeneration;
    const [settings, enabled] = await Promise.all([getTokenizedStockContractSettings(), isTradingLoopsEnabled()]);
    if (generation !== lifecycleGeneration || !settings.enabled || !enabled) return;
    lastEnabledStrategies = [...settings.enabledStrategies];
	await restoreResultHistory().catch((error) => {
		logger.warn(`恢复美股代币合约 LLM 历史失败: ${String(error)}`);
	});
	if (generation !== lifecycleGeneration) return;
	started = true;
	if (options.runImmediately) {
		scheduleNextRun(Math.max(0, options.initialDelayMs ?? 0));
		return;
	}
	scheduleNextRun(options.initialDelayMs);
}

export function stopTokenizedStockContractLoop(): void {
	lifecycleGeneration++;
	started = false;
	clearLoopTimer();
}

export function getTokenizedStockContractLoopStatus(): TokenizedStockContractLoopStatus {
	return {
		started,
		running,
		nextRunAt,
		currentIntervalMs,
		lastRunAt,
		lastFinishedAt,
		lastResult,
		resultHistory: [...resultHistory],
	};
}

export const __tokenizedStockContractLoopTesting = {
	recordResultForHistory: recordLoopResult,
};
