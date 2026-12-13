import { isTokenizedStockModuleEnabled } from "../config/tokenizedStockModule";
import { createClient } from "../database/runtimeClient";
import { stepCountIs } from "ai";
import {
	buildTokenizedStockContractPrompt,
	createTokenizedStockContractAgent,
} from "../agents/tokenizedStockContractAgent";
import { getLatestTokenizedStockContextBySymbols } from "../services/tokenizedStockContextService";
import type { TokenizedStockContractSettings } from "../services/tokenizedStockContractConfig";
import { getTokenizedStockContractSettings } from "../services/tokenizedStockContractConfig";
import {
	type TokenizedStockSessionInfo,
	classifyTokenizedStockSession,
	getSessionRiskProfile,
} from "../services/tokenizedStockContractSession";
import { getTokenizedStockContractState } from "../services/tokenizedStockContractTradingService";
import { getTokenizedStockContractUniverse } from "../services/tokenizedStockContractUniverse";
import { isTradingLoopsEnabled } from "../system/tradingLoopsSwitch";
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
	status: "success" | "skipped" | "failed";
	reasonCode: TokenizedStockContractLoopDecision["reasonCode"] | "llm_failed" | "scheduler_stopped";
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

function extractResponseText(response: unknown): string {
	if (typeof response === "string") return response;
	if (!response || typeof response !== "object") return "";
	const value = response as {
		text?: unknown;
		steps?: Array<{ text?: unknown }>;
	};
	if (typeof value.text === "string" && value.text.trim()) return value.text;
	if (Array.isArray(value.steps)) {
		return value.steps
			.map((step) => (typeof step?.text === "string" ? step.text : ""))
			.filter(Boolean)
			.join("\n\n");
	}
	return "";
}

function compactToolEventValue(value: unknown): unknown {
	if (value === undefined) return undefined;
	try {
		const json = JSON.stringify(value);
		return json.length > 6000 ? `${json.slice(0, 6000)}...` : value;
	} catch {
		return String(value);
	}
}

function extractToolEvents(response: unknown): TokenizedStockContractLoopResult["toolEvents"] {
	if (!response || typeof response !== "object") return [];
	const steps = (response as { steps?: unknown }).steps;
	if (!Array.isArray(steps)) return [];
	const events: NonNullable<TokenizedStockContractLoopResult["toolEvents"]> = [];
	for (const step of steps) {
		if (!step || typeof step !== "object") continue;
		const row = step as Record<string, unknown>;
		for (const call of Array.isArray(row.toolCalls) ? row.toolCalls : []) {
			const item = call && typeof call === "object" ? call as Record<string, unknown> : {};
			events.push({
				toolName: String(item.toolName || item.name || "unknown"),
				status: "called",
				input: compactToolEventValue(item.input ?? item.args),
			});
		}
		for (const result of Array.isArray(row.toolResults) ? row.toolResults : []) {
			const item = result && typeof result === "object" ? result as Record<string, unknown> : {};
			events.push({
				toolName: String(item.toolName || item.name || "unknown"),
				status: "completed",
				output: compactToolEventValue(item.output ?? item.result),
			});
		}
	}
	return events;
}

async function loadLlmRuntimeOptions() {
	const maxSteps = Math.max(
		1,
		Math.min(
			20,
			Math.floor(
				await getRuntimeNumber(
					"TOKENIZED_STOCK_CONTRACT_LLM_MAX_STEPS",
					Number.parseFloat(
						process.env.TOKENIZED_STOCK_CONTRACT_LLM_MAX_STEPS || "8",
					) || 8,
				),
			),
		),
	);
	const maxOutputTokens = Math.max(
		500,
		Math.min(
			8000,
			Math.floor(
				await getRuntimeNumber(
					"TOKENIZED_STOCK_CONTRACT_LLM_MAX_OUTPUT_TOKENS",
					Number.parseFloat(
						process.env.TOKENIZED_STOCK_CONTRACT_LLM_MAX_OUTPUT_TOKENS || "1600",
					) || 1600,
				),
			),
		),
	);
	const temperature = Math.max(
		0,
		Math.min(
			1,
			await getRuntimeNumber(
				"TOKENIZED_STOCK_CONTRACT_LLM_TEMPERATURE",
				Number.parseFloat(
					process.env.TOKENIZED_STOCK_CONTRACT_LLM_TEMPERATURE || "0.1",
				) || 0.1,
			),
		),
	);
	const timeoutSeconds = Math.max(
		30,
		Math.min(
			600,
			await getRuntimeNumber(
				"TOKENIZED_STOCK_CONTRACT_LLM_TIMEOUT_SECONDS",
				Number.parseFloat(
					process.env.TOKENIZED_STOCK_CONTRACT_LLM_TIMEOUT_SECONDS || "180",
				) || 180,
			),
		),
	);
	return { maxSteps, maxOutputTokens, temperature, timeoutSeconds };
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

export function computeTokenizedStockContractSchedulerIntervalMs(
	session: TokenizedStockSessionInfo,
): number {
	const profile = getSessionRiskProfile(session);
	return Math.max(1, profile.llmIntervalMinutes) * 60 * 1000;
}

export function resolveTokenizedStockContractLoopDecision(input: {
	settings: Pick<TokenizedStockContractSettings, "enabled" | "watchlist">;
	session: TokenizedStockSessionInfo;
	universeTradableCount: number;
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
	if (!input.settings.watchlist.length) {
		return {
			shouldRun: false,
			reasonCode: "empty_watchlist",
			reason: "美股代币合约 watchlist 为空",
		};
	}
	if (input.universeTradableCount <= 0) {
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

function scheduleNextRun(delayMs?: number) {
	const generation = lifecycleGeneration;
	if (!started) return;
	clearLoopTimer();
	const session = classifyTokenizedStockSession();
	currentIntervalMs = Math.max(
		1000,
		Math.floor(delayMs ?? computeTokenizedStockContractSchedulerIntervalMs(session)),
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
	if (running) {
		lastResult = makeResult(
			"skipped",
			"already_running",
			"上一轮美股代币合约 LLM 决策仍在运行",
		);
		return lastResult;
	}

	const settings = await getTokenizedStockContractSettings();
	const session = classifyTokenizedStockSession();
	const sessionRisk = getSessionRiskProfile(session);
	const globalTradingLoopsEnabled = await isTradingLoopsEnabled().catch(() => false);
	if (generation !== lifecycleGeneration) return makeResult("skipped", "scheduler_stopped", "调度已停止或重新配置，取消尚未开始的决策");
	if (!settings.enabled || !globalTradingLoopsEnabled) stopTokenizedStockContractLoop();
	const firstDecision = resolveTokenizedStockContractLoopDecision({
		settings,
		session,
		universeTradableCount: settings.watchlist.length,
		running,
		globalTradingLoopsEnabled,
	});
	if (
		!firstDecision.shouldRun &&
		firstDecision.reasonCode !== "no_tradable_contracts"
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
		const decision = resolveTokenizedStockContractLoopDecision({
			settings,
			session,
			universeTradableCount: universe.tradable.length,
			running: false,
			globalTradingLoopsEnabled,
		});
		if (!decision.shouldRun) {
			lastResult = makeResult("skipped", decision.reasonCode, decision.reason);
			return lastResult;
		}

		const state = await getTokenizedStockContractState({
			tradesLimit: 20,
			refreshMarket: true,
		});
		const contextBySymbol = await getLatestTokenizedStockContextBySymbols(
			settings.watchlist.map((item) => item.symbol),
		);
		const prompt = buildTokenizedStockContractPrompt({
			reason,
			settings,
			session,
			sessionRisk,
			universe,
			state,
			contexts: Object.values(contextBySymbol),
		});
		const options = await loadLlmRuntimeOptions();
		const agent = await createTokenizedStockContractAgent();
		const abortController = new AbortController();
		const abortTimer = setTimeout(() => {
			abortController.abort(
				new Error(
					`美股代币合约 LLM 决策超时: ${options.timeoutSeconds}s`,
				),
			);
		}, options.timeoutSeconds * 1000);
		try {
			const response = await agent.generateText(prompt, {
				maxOutputTokens: options.maxOutputTokens,
				stopWhen: stepCountIs(options.maxSteps),
				temperature: options.temperature,
				abortSignal: abortController.signal,
			});
			const responseText = extractResponseText(response);
			const toolEvents = extractToolEvents(response);
			lastResult = makeResult(
				"success",
				"ready",
				"美股代币合约 LLM 决策完成",
				{
					responseText,
					toolEvents,
					promptChars: prompt.length,
				},
			);
			return lastResult;
		} finally {
			clearTimeout(abortTimer);
		}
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
