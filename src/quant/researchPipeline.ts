import { statSync } from "node:fs";
import type { OhlcvCandle } from "../backtesting/intelligentBacktest";
import {
	collectLatestBacktestCandles,
	fetchAndSaveBacktestData,
	getDefaultBacktestCsvPath,
	loadCandlesFromCsvFile,
	repairBacktestCsvData,
} from "../backtesting/backtestDataService";
import { assertNoLegacyBacktestCsv } from "../backtesting/backtestPaths";
import { sendNotification } from "../services/notificationService";
import { createLogger } from "../utils/loggerUtils";
import {
	initQuantResearchStorage,
	listQuantResearch,
	startQuantResearch,
} from "./researchService";
import {
	QUANT_RESEARCH_POLICY,
	QUANT_RESEARCH_PROTOCOL,
	prepareResearchDataset,
} from "./researchReplay";
import {
	initRuleRegistry,
	registerRuleVersion,
	startRuleShadow,
} from "./ruleRegistry";
import { verifyRuleShadow } from "./ruleShadowVerification";
import { loadQuantConfig, quantDb as db } from "./storage";
import { quantTimeframeMs } from "./timeframe";

const logger = createLogger({ name: "quant-research-pipeline", level: "info" });

export interface QuantResearchPipelineConfig {
	enabled: boolean;
	intervalMinutes: number;
	windowBars: number;
	maxConcurrentShadows: number;
	symbolCooldownMinutes: number;
	symbols: string[];
	autoRegister: boolean;
	autoStartShadow: boolean;
	autoVerifyShadow: boolean;
	maxDataStaleHours: number;
}

export interface QuantResearchSymbolEligibility {
	symbol: string;
	timeframe: "1m" | "5m" | "15m";
	eligible: boolean;
	reason:
		| "ready_first_run"
		| "ready_new_oos_window"
		| "waiting_independent_oos_window"
		| "cooldown"
		| "active_shadow"
		| "research_in_progress";
	lastSourceThrough: number | null;
	nextEligibleAt: number | null;
	lastAttemptAt: number | null;
	lastAttemptStatus: string | null;
	hasActiveShadow: boolean;
}

export interface QuantResearchPipelineCycleResult {
	startedAt: string;
	completedAt: string;
	timeframe: "1m" | "5m" | "15m";
	registeredVersions: Array<{ researchId: string; versionId: string; symbol: string }>;
	startedShadows: Array<{ versionId: string; runId: string; symbol: string }>;
	verifiedShadows: Array<{
		runId: string;
		versionId: string;
		symbol: string;
		verified: boolean;
		eligibleForExecutionValidation: boolean;
		reason: string;
	}>;
	queuedResearch: {
		id: string;
		symbol: string;
		timeframe: "1m" | "5m" | "15m";
		bars: number;
		from: number;
		validationFrom: number;
		through: number;
	} | null;
	skipped: Array<{ symbol: string; reason: string }>;
	errors: string[];
	activeShadows: number;
	maxConcurrentShadows: number;
}

export interface QuantResearchPipelineDeps {
	now?: () => number;
	loadQuantConfig?: typeof loadQuantConfig;
	listResearch?: typeof listQuantResearch;
	startResearch?: typeof startQuantResearch;
	registerVersion?: typeof registerRuleVersion;
	startShadow?: typeof startRuleShadow;
	verifyShadow?: typeof verifyRuleShadow;
	ensureCandles?: (
		symbol: string,
		timeframe: "1m" | "5m" | "15m",
		windowBars: number,
		maxDataStaleHours: number,
		nowMs: number,
	) => Promise<OhlcvCandle[]>;
	notify?: (title: string, message: string, level?: "info" | "warning" | "error") => Promise<void>;
}

const DEFAULT_FALLBACK_SYMBOLS = ["BTC", "ETH", "SOL", "XRP", "DOGE", "ADA", "ZEC", "BCH", "HYPE", "ASTER"];
const MAX_HARD_SHADOW_SLOTS = 5;
const SYMBOL_PATTERN = /^[A-Z0-9]{2,20}$/;
const preStartCooldowns = new Map<string, { at: number; reason: string }>();

function recordPreStartCooldown(symbol: string, nowMs: number, reason: string) {
	preStartCooldowns.delete(symbol);
	preStartCooldowns.set(symbol, { at: nowMs, reason });
	if (preStartCooldowns.size > 256) {
		const oldest = preStartCooldowns.keys().next().value;
		if (oldest !== undefined) preStartCooldowns.delete(oldest);
	}
}

export function clearPipelinePreStartCooldowns() {
	preStartCooldowns.clear();
}

export function normalizePipelineSymbols(raw: string | string[] | undefined): string[] {
	const items = Array.isArray(raw)
		? raw
		: String(raw ?? "")
				.split(/[,\s;]+/)
				.map((s) => s.trim());
	const seen = new Set<string>();
	const out: string[] = [];
	for (const item of items) {
		const cleaned = item.toUpperCase().replace(/[-_]?USDT$/, "");
		if (SYMBOL_PATTERN.test(cleaned) && !seen.has(cleaned)) {
			seen.add(cleaned);
			out.push(cleaned);
		}
	}
	return out;
}

export function warmupBarsForTimeframe(timeframe: "1m" | "5m" | "15m"): number {
	const duration = quantTimeframeMs(timeframe);
	if (timeframe === "1m") return 80;
	// 50 full hourly bars plus alignment slack (up to perHour - 1 bars)
	const perHour = Math.round(3600000 / duration);
	return 50 * perHour + (perHour - 1);
}

export function validationBarsForWindow(timeframe: "1m" | "5m" | "15m", windowBars: number): number {
	const warmup = warmupBarsForTimeframe(timeframe);
	const clamped = Math.max(800, Math.min(10000, Math.floor(windowBars)));
	const usable = Math.max(200, clamped - warmup);
	const trainBars = Math.floor(usable * QUANT_RESEARCH_POLICY.trainFraction);
	return Math.max(1, usable - trainBars);
}

/**
 * Extract the longest strictly contiguous, timeframe-aligned, closed OHLCV tail.
 */
export function extractContiguousClosedTail(
	input: OhlcvCandle[],
	timeframe: "1m" | "5m" | "15m",
	now = Date.now(),
): OhlcvCandle[] {
	const duration = quantTimeframeMs(timeframe);
	const dedup = new Map<number, OhlcvCandle>();
	for (const r of input || []) {
		if (
			!r ||
			![r.timestamp, r.open, r.high, r.low, r.close, r.volume].every(
				(n) => typeof n === "number" && Number.isFinite(n),
			)
		) {
			continue;
		}
		if (r.timestamp <= 0 || r.timestamp % duration !== 0) continue;
		if (r.timestamp + duration > now) continue;
		if (
			Math.min(r.open, r.high, r.low, r.close) <= 0 ||
			r.volume < 0 ||
			r.high < Math.max(r.open, r.close) ||
			r.low > Math.min(r.open, r.close)
		) {
			continue;
		}
		dedup.set(r.timestamp, {
			timestamp: r.timestamp,
			open: r.open,
			high: r.high,
			low: r.low,
			close: r.close,
			volume: r.volume,
		});
	}
	const sorted = [...dedup.values()].sort((a, b) => a.timestamp - b.timestamp);
	if (!sorted.length) return [];
	let startIdx = sorted.length - 1;
	while (startIdx > 0 && sorted[startIdx].timestamp - sorted[startIdx - 1].timestamp === duration) {
		startIdx--;
	}
	return sorted.slice(startIdx);
}

/**
 * Select a contiguous closed slice whose holdout validation segment [validationFrom, through)
 * is strictly non-overlapping with any prior research window (validationFrom >= lastSourceThrough).
 */
export function selectIndependentResearchSlice(
	input: OhlcvCandle[],
	timeframe: "1m" | "5m" | "15m",
	windowBars: number,
	lastSourceThrough: number | null,
	now = Date.now(),
):
	| {
			ok: true;
			candles: OhlcvCandle[];
			from: number;
			validationFrom: number;
			through: number;
	  }
	| {
			ok: false;
			reason: "insufficient_contiguous_candles" | "waiting_independent_oos_window";
			availableBars: number;
			nextEligibleAt: number | null;
	  } {
	const duration = quantTimeframeMs(timeframe);
	const tail = extractContiguousClosedTail(input, timeframe, now);
	const clampedTarget = Math.max(800, Math.min(10000, Math.floor(windowBars)));
	if (tail.length < 800) {
		return {
			ok: false,
			reason: "insufficient_contiguous_candles",
			availableBars: tail.length,
			nextEligibleAt: null,
		};
	}

	const slice = tail.slice(-Math.min(tail.length, clampedTarget));
	const dataset = prepareResearchDataset(slice, timeframe, now);
	const validationFrom = dataset.candles[dataset.splitIndex].timestamp;
	const through = dataset.candles[dataset.candles.length - 1].timestamp + duration;

	if (lastSourceThrough === null || validationFrom >= lastSourceThrough) {
		return {
			ok: true,
			candles: dataset.candles,
			from: dataset.candles[0].timestamp,
			validationFrom,
			through,
		};
	}

	const neededValidationBars = slice.length - dataset.splitIndex;
	const nextEligibleAt = lastSourceThrough + neededValidationBars * duration;
	return {
		ok: false,
		reason: "waiting_independent_oos_window",
		availableBars: tail.length,
		nextEligibleAt,
	};
}

function readCsvTailIfValid(
	filePath: string,
	timeframe: "1m" | "5m" | "15m",
	now: number,
): OhlcvCandle[] {
	try {
		assertNoLegacyBacktestCsv(filePath);
		const stat = statSync(filePath);
		if (!stat.isFile() || stat.size > 20 * 1024 * 1024) return [];
		return extractContiguousClosedTail(loadCandlesFromCsvFile(filePath), timeframe, now);
	} catch {
		return [];
	}
}

export async function ensureResearchCandles(
	symbol: string,
	timeframe: "1m" | "5m" | "15m",
	windowBars: number,
	maxDataStaleHours: number,
	nowMs = Date.now(),
): Promise<OhlcvCandle[]> {
	const duration = quantTimeframeMs(timeframe);
	const clampedTarget = Math.max(800, Math.min(10000, Math.floor(windowBars)));
	const staleMs = Math.max(duration * 2, Math.floor(maxDataStaleHours * 3600000));
	const csvPath = getDefaultBacktestCsvPath(`${symbol}_USDT`, timeframe);

	let tail = readCsvTailIfValid(csvPath, timeframe, nowMs);
	const latestEnd = tail.length ? tail[tail.length - 1].timestamp + duration : 0;
	const freshEnough = latestEnd > 0 && nowMs - latestEnd <= staleMs;
	if (tail.length >= clampedTarget && freshEnough) {
		return tail.slice(-clampedTarget);
	}

	const fetchLimit = Math.min(5000, clampedTarget + 16);
	if (tail.length >= 200) {
		try {
			await collectLatestBacktestCandles({
				symbol: `${symbol}_USDT`,
				timeframe,
				limit: fetchLimit,
				savePath: csvPath,
				mergeExisting: true,
			});
			tail = readCsvTailIfValid(csvPath, timeframe, nowMs);
		} catch (error) {
			logger.warn({ symbol, timeframe, error: String(error) }, "增量更新量化研究 K 线失败，尝试补全历史");
		}
	}

	if (tail.length < clampedTarget) {
		try {
			await repairBacktestCsvData({
				symbol: `${symbol}_USDT`,
				timeframe,
				limit: fetchLimit,
				savePath: csvPath,
				mergeExisting: true,
				maxBatches: 12,
			});
			tail = readCsvTailIfValid(csvPath, timeframe, nowMs);
		} catch (error) {
			logger.warn({ symbol, timeframe, error: String(error) }, "修复量化研究 K 线失败，尝试全新拉取");
		}
	}

	if (tail.length < clampedTarget) {
		try {
			await fetchAndSaveBacktestData({
				symbol: `${symbol}_USDT`,
				timeframe,
				limit: fetchLimit,
				savePath: csvPath,
				mergeExisting: true,
				minLimit: 200,
				minRequiredCandles: 200,
			});
			tail = readCsvTailIfValid(csvPath, timeframe, nowMs);
		} catch (error) {
			if (tail.length < 800) throw error;
			logger.warn({ symbol, timeframe, availableBars: tail.length, error: String(error) }, "补全目标窗口 K 线失败，使用现有连续尾部数据");
		}
	}

	return tail;
}

async function defaultNotify(title: string, message: string, level: "info" | "warning" | "error" = "info") {
	try {
		await sendNotification({
			type: "system",
			level: level === "warning" ? "warn" : level,
			title,
			message,
		});
	} catch (error) {
		logger.warn({ title, error: String(error) }, "量化研究流水线通知发送失败");
	}
}

async function querySymbolState(symbols: string[]) {
	await initQuantResearchStorage();
	await initRuleRegistry();
	const lastWindowRows = await db.execute(
		"SELECT symbol, MAX(source_through) AS last_through FROM quant_research_windows GROUP BY symbol",
	);
	const lastWindowBySymbol = new Map<string, number>();
	for (const row of lastWindowRows.rows) {
		const sym = String(row.symbol || "").toUpperCase();
		const through = Number(row.last_through);
		if (sym && Number.isFinite(through)) lastWindowBySymbol.set(sym, through);
	}

	const attemptRows = await db.execute(
		`SELECT r.symbol, r.status, r.updated_at
		 FROM quant_rule_research r
		 JOIN (SELECT symbol, MAX(updated_at) AS max_updated FROM quant_rule_research GROUP BY symbol) latest
		   ON latest.symbol = r.symbol AND latest.max_updated = r.updated_at`,
	);
	const lastAttemptBySymbol = new Map<string, { status: string; updatedAt: number }>();
	for (const row of attemptRows.rows) {
		const sym = String(row.symbol || "").toUpperCase();
		if (sym) {
			lastAttemptBySymbol.set(sym, {
				status: String(row.status || ""),
				updatedAt: Number(row.updated_at || 0),
			});
		}
	}

	const activeResearchRows = await db.execute(
		"SELECT id, symbol, status FROM quant_rule_research WHERE status IN ('queued','generating','validating')",
	);
	const activeResearchSymbols = new Set(activeResearchRows.rows.map((r) => String(r.symbol || "").toUpperCase()));

	const activeShadowRows = await db.execute(
		`SELECT r.id, r.version_id, r.status, v.payload
		 FROM quant_rule_shadow_runs r
		 JOIN quant_rule_versions v ON v.id = r.version_id
		 WHERE r.status IN ('running','stopping')`,
	);
	const activeShadowSymbols = new Set<string>();
	for (const row of activeShadowRows.rows) {
		try {
			const payload = JSON.parse(String(row.payload || "{}"));
			if (payload.symbol) activeShadowSymbols.add(String(payload.symbol).toUpperCase());
		} catch {}
	}

	return {
		symbols,
		lastWindowBySymbol,
		lastAttemptBySymbol,
		activeResearchCount: activeResearchRows.rows.length,
		activeResearchSymbols,
		activeShadowCount: activeShadowRows.rows.length,
		activeShadowSymbols,
	};
}

export async function resolveTargetPipelineSymbols(
	config: QuantResearchPipelineConfig,
	deps: Pick<QuantResearchPipelineDeps, "loadQuantConfig"> = {},
): Promise<{ symbols: string[]; timeframe: "1m" | "5m" | "15m" }> {
	const quantConfig = await (deps.loadQuantConfig ?? loadQuantConfig)();
	const explicit = normalizePipelineSymbols(config.symbols);
	if (explicit.length > 0) {
		return { symbols: explicit, timeframe: quantConfig.timeframe };
	}
	const configured = normalizePipelineSymbols(
		(quantConfig as { symbols?: string[] }).symbols ?? DEFAULT_FALLBACK_SYMBOLS,
	);
	return {
		symbols: configured.length > 0 ? configured : DEFAULT_FALLBACK_SYMBOLS,
		timeframe: quantConfig.timeframe,
	};
}

export async function inspectQuantResearchEligibility(
	config: QuantResearchPipelineConfig,
	deps: Pick<QuantResearchPipelineDeps, "now" | "loadQuantConfig"> = {},
): Promise<{
	timeframe: "1m" | "5m" | "15m";
	activeResearchCount: number;
	activeShadowCount: number;
	maxConcurrentShadows: number;
	symbols: QuantResearchSymbolEligibility[];
}> {
	const now = (deps.now ?? Date.now)();
	const { symbols, timeframe } = await resolveTargetPipelineSymbols(config, deps);
	const state = await querySymbolState(symbols);
	const duration = quantTimeframeMs(timeframe);
	const latestClosedBarEnd = Math.floor(now / duration) * duration;
	const requiredNewBars = validationBarsForWindow(timeframe, config.windowBars);
	const cooldownMs = Math.max(0, config.symbolCooldownMinutes) * 60000;
	const maxShadows = Math.max(1, Math.min(MAX_HARD_SHADOW_SLOTS, Math.floor(config.maxConcurrentShadows)));

	const items: QuantResearchSymbolEligibility[] = symbols.map((symbol) => {
		const lastSourceThrough = state.lastWindowBySymbol.get(symbol) ?? null;
		const lastAttempt = state.lastAttemptBySymbol.get(symbol) ?? null;
		const preStartFailure = preStartCooldowns.get(symbol) ?? null;
		const effectiveLastAttempt =
			preStartFailure && (!lastAttempt || preStartFailure.at > lastAttempt.updatedAt)
				? { status: preStartFailure.reason, updatedAt: preStartFailure.at }
				: lastAttempt;
		const hasActiveShadow = state.activeShadowSymbols.has(symbol);

		if (state.activeResearchSymbols.has(symbol)) {
			return {
				symbol,
				timeframe,
				eligible: false,
				reason: "research_in_progress",
				lastSourceThrough,
				nextEligibleAt: null,
				lastAttemptAt: effectiveLastAttempt?.updatedAt ?? null,
				lastAttemptStatus: effectiveLastAttempt?.status ?? null,
				hasActiveShadow,
			};
		}

		if (hasActiveShadow) {
			return {
				symbol,
				timeframe,
				eligible: false,
				reason: "active_shadow",
				lastSourceThrough,
				nextEligibleAt: null,
				lastAttemptAt: effectiveLastAttempt?.updatedAt ?? null,
				lastAttemptStatus: effectiveLastAttempt?.status ?? null,
				hasActiveShadow,
			};
		}

		if (effectiveLastAttempt && cooldownMs > 0 && now - effectiveLastAttempt.updatedAt < cooldownMs) {
			return {
				symbol,
				timeframe,
				eligible: false,
				reason: "cooldown",
				lastSourceThrough,
				nextEligibleAt: effectiveLastAttempt.updatedAt + cooldownMs,
				lastAttemptAt: effectiveLastAttempt.updatedAt,
				lastAttemptStatus: effectiveLastAttempt.status,
				hasActiveShadow,
			};
		}

		if (lastSourceThrough === null) {
			return {
				symbol,
				timeframe,
				eligible: true,
				reason: "ready_first_run",
				lastSourceThrough: null,
				nextEligibleAt: now,
				lastAttemptAt: lastAttempt?.updatedAt ?? null,
				lastAttemptStatus: lastAttempt?.status ?? null,
				hasActiveShadow,
			};
		}

		const nextIndependentAt = lastSourceThrough + requiredNewBars * duration;
		if (latestClosedBarEnd >= nextIndependentAt) {
			return {
				symbol,
				timeframe,
				eligible: true,
				reason: "ready_new_oos_window",
				lastSourceThrough,
				nextEligibleAt: nextIndependentAt,
				lastAttemptAt: lastAttempt?.updatedAt ?? null,
				lastAttemptStatus: lastAttempt?.status ?? null,
				hasActiveShadow,
			};
		}

		return {
			symbol,
			timeframe,
			eligible: false,
			reason: "waiting_independent_oos_window",
			lastSourceThrough,
			nextEligibleAt: nextIndependentAt,
			lastAttemptAt: lastAttempt?.updatedAt ?? null,
			lastAttemptStatus: lastAttempt?.status ?? null,
			hasActiveShadow,
		};
	});

	return {
		timeframe,
		activeResearchCount: state.activeResearchCount,
		activeShadowCount: state.activeShadowCount,
		maxConcurrentShadows: maxShadows,
		symbols: items,
	};
}

/**
 * Stage A: Automatically register OOS-validated research proposals into immutable rule versions,
 * and start shadow comparison runs (never places real orders, respects concurrency ceiling).
 */
export async function reconcileCompletedResearchToShadow(
	config: QuantResearchPipelineConfig,
	deps: QuantResearchPipelineDeps = {},
): Promise<{
	registeredVersions: QuantResearchPipelineCycleResult["registeredVersions"];
	startedShadows: QuantResearchPipelineCycleResult["startedShadows"];
	activeShadows: number;
	errors: string[];
}> {
	await initQuantResearchStorage();
	await initRuleRegistry();
	const register = deps.registerVersion ?? registerRuleVersion;
	const startShadow = deps.startShadow ?? startRuleShadow;
	const notify = deps.notify ?? defaultNotify;
	const registeredVersions: QuantResearchPipelineCycleResult["registeredVersions"] = [];
	const startedShadows: QuantResearchPipelineCycleResult["startedShadows"] = [];
	const errors: string[] = [];

	if (config.autoRegister) {
		const completed = await db.execute(
			`SELECT r.id, r.symbol, r.report_json, r.snapshot_json
			 FROM quant_rule_research r
			 LEFT JOIN quant_rule_versions v ON v.research_id = r.id
			 WHERE r.status = 'completed' AND v.id IS NULL
			 ORDER BY r.created_at DESC LIMIT 30`,
		);
		for (const row of completed.rows) {
			try {
				const report = row.report_json ? JSON.parse(String(row.report_json)) : null;
				const snapshot = row.snapshot_json ? JSON.parse(String(row.snapshot_json)) : null;
				if (
					report?.protocol !== QUANT_RESEARCH_PROTOCOL ||
					report?.conclusion !== "needs_shadow_validation" ||
					snapshot?.dataUse?.independent !== true
				) {
					continue;
				}
				const result = await register(String(row.id));
				const symbol = String(row.symbol || "");
				registeredVersions.push({ researchId: String(row.id), versionId: result.id, symbol });
				logger.info({ researchId: row.id, versionId: result.id, symbol }, "OOS 验证通过，已自动注册不可变规则候选版本");
			} catch (error) {
				const msg = `注册研究 ${row.id} 失败: ${error instanceof Error ? error.message : String(error)}`;
				errors.push(msg);
				logger.warn({ researchId: row.id, error: String(error) }, msg);
			}
		}
	}

	const activeRows = await db.execute(
		`SELECT r.id, r.version_id, v.payload
		 FROM quant_rule_shadow_runs r
		 JOIN quant_rule_versions v ON v.id = r.version_id
		 WHERE r.status IN ('running','stopping')`,
	);
	let activeShadows = activeRows.rows.length;
	const activeSymbols = new Set<string>();
	for (const row of activeRows.rows) {
		try {
			const payload = JSON.parse(String(row.payload || "{}"));
			if (payload.symbol) activeSymbols.add(String(payload.symbol).toUpperCase());
		} catch {}
	}
	const maxShadows = Math.max(1, Math.min(MAX_HARD_SHADOW_SLOTS, Math.floor(config.maxConcurrentShadows)));

	if (config.autoStartShadow && activeShadows < maxShadows) {
		const unrunVersions = await db.execute(
			`SELECT v.id, v.payload
			 FROM quant_rule_versions v
			 WHERE NOT EXISTS (SELECT 1 FROM quant_rule_shadow_runs r WHERE r.version_id = v.id)
			 ORDER BY v.created_at DESC LIMIT 20`,
		);
		for (const row of unrunVersions.rows) {
			if (activeShadows >= maxShadows) break;
			let symbol = "";
			let proposalName = "";
			try {
				const payload = JSON.parse(String(row.payload || "{}"));
				symbol = String(payload.symbol || "").toUpperCase();
				proposalName = String(payload.proposal?.name || "");
			} catch {}
			if (!symbol || activeSymbols.has(symbol)) continue;
			try {
				const run = await startShadow(String(row.id));
				activeShadows++;
				activeSymbols.add(symbol);
				startedShadows.push({ versionId: String(row.id), runId: run.id, symbol });
				logger.info({ versionId: row.id, runId: run.id, symbol }, "已自动启动规则影子对照（不下单）");
				await notify(
					`量化规则候选已进入影子验证 (${symbol})`,
					`版本 ${String(row.id).slice(0, 16)}（${proposalName || "候选规则"}）已通过独立样本外 OOS 验证，自动启动实时影子对照（不下单，待 7 天/20 笔观察完成）。`,
					"info",
				);
			} catch (error) {
				const msg = `启动影子试验 ${row.id} 失败: ${error instanceof Error ? error.message : String(error)}`;
				errors.push(msg);
				logger.warn({ versionId: row.id, error: String(error) }, msg);
			}
		}
	}

	return { registeredVersions, startedShadows, activeShadows, errors };
}

/**
 * Stage B: Automatically verify completed shadow runs (deterministic replay + funding + quantity audit)
 * and notify operators when a candidate is ready for human review (never auto-activates live trading).
 */
export async function reconcileCompletedShadowVerifications(
	config: QuantResearchPipelineConfig,
	deps: QuantResearchPipelineDeps = {},
): Promise<{
	verifiedShadows: QuantResearchPipelineCycleResult["verifiedShadows"];
	errors: string[];
}> {
	await initRuleRegistry();
	const verifiedShadows: QuantResearchPipelineCycleResult["verifiedShadows"] = [];
	const errors: string[] = [];
	if (!config.autoVerifyShadow) return { verifiedShadows, errors };

	const verify = deps.verifyShadow ?? verifyRuleShadow;
	const notify = deps.notify ?? defaultNotify;

	const completedRuns = await db.execute(
		`SELECT r.id, r.version_id, r.state_json, v.payload
		 FROM quant_rule_shadow_runs r
		 JOIN quant_rule_versions v ON v.id = r.version_id
		 WHERE r.status = 'completed'
		 ORDER BY r.ended_at DESC LIMIT 20`,
	);

	for (const row of completedRuns.rows) {
		let proofProtocol = 3;
		let symbol = "";
		try {
			const state = JSON.parse(String(row.state_json || "{}"));
			const proto = Number(state.protocol);
			if (![2, 3, 4, 5].includes(proto)) continue;
			proofProtocol = proto === 5 ? 5 : proto === 4 ? 4 : 3;
			const payload = JSON.parse(String(row.payload || "{}"));
			symbol = String(payload.symbol || "").toUpperCase();
		} catch {
			continue;
		}
		const existing = await db.execute({
			sql: "SELECT 1 FROM quant_rule_shadow_verifications WHERE run_id = ? AND protocol = ? LIMIT 1",
			args: [row.id, proofProtocol],
		});
		if (existing.rows.length > 0) continue;

		try {
			const { verification } = await verify(String(row.id));
			verifiedShadows.push({
				runId: String(row.id),
				versionId: String(row.version_id),
				symbol,
				verified: Boolean(verification.verified),
				eligibleForExecutionValidation: Boolean(verification.eligibleForExecutionValidation),
				reason: String(verification.reason || ""),
			});
			logger.info(
				{
					runId: row.id,
					versionId: row.version_id,
					symbol,
					eligible: verification.eligibleForExecutionValidation,
				},
				"已完成影子试验逐笔与资金费自动复核",
			);
			await notify(
				`量化规则影子复核完成 (${symbol})`,
				`版本 ${String(row.version_id).slice(0, 16)} 影子试验已完成逐笔、数量约束与资金费复核：${verification.reason}（系统不会自动启用实盘，请在「AI 规则研究与验证」页面人工复核）。`,
				verification.eligibleForExecutionValidation ? "info" : "warning",
			);
			// Verify at most one completed shadow run per cycle to keep event-loop overhead bounded.
			break;
		} catch (error) {
			const msg = `复核影子试验 ${row.id} 失败: ${error instanceof Error ? error.message : String(error)}`;
			errors.push(msg);
			logger.warn({ runId: row.id, error: String(error) }, msg);
		}
	}

	return { verifiedShadows, errors };
}

/**
 * Execute one full automated pipeline cycle:
 *  Stage A: Completed OOS research -> register immutable version -> start shadow trial
 *  Stage B: Completed shadow trial -> deterministic replay + funding verification
 *  Stage C: Pick next eligible symbol (strict independent OOS) -> refresh CSV -> startQuantResearch
 */
export async function runQuantResearchPipelineCycle(
	config: QuantResearchPipelineConfig,
	options: { symbol?: string; reconcileOnly?: boolean } = {},
	deps: QuantResearchPipelineDeps = {},
): Promise<QuantResearchPipelineCycleResult> {
	const nowFn = deps.now ?? Date.now;
	const startedAt = new Date(nowFn()).toISOString();
	await initQuantResearchStorage();
	await initRuleRegistry();

	// Ensure stale/interrupted jobs are expired before checking active research count.
	await (deps.listResearch ?? listQuantResearch)();

	const stageA = await reconcileCompletedResearchToShadow(config, deps);
	const stageB = await reconcileCompletedShadowVerifications(config, deps);
	const errors = [...stageA.errors, ...stageB.errors];
	const skipped: Array<{ symbol: string; reason: string }> = [];
	let queuedResearch: QuantResearchPipelineCycleResult["queuedResearch"] = null;

	const eligibility = await inspectQuantResearchEligibility(config, deps);

	if (!options.reconcileOnly) {
		if (eligibility.activeResearchCount > 0) {
			skipped.push({ symbol: "*", reason: "research_already_running" });
		} else {
			let candidates = eligibility.symbols.filter((item) => item.eligible);
			if (options.symbol) {
				const requested = normalizePipelineSymbols([options.symbol])[0];
				candidates = requested ? candidates.filter((item) => item.symbol === requested) : [];
				if (!candidates.length && requested) {
					const found = eligibility.symbols.find((item) => item.symbol === requested);
					skipped.push({
						symbol: requested,
						reason: found ? found.reason : "symbol_not_in_universe",
					});
				}
			} else {
				// Prioritize never-researched symbols first, then oldest OOS window.
				candidates.sort((a, b) => {
					const aVal = a.lastSourceThrough ?? 0;
					const bVal = b.lastSourceThrough ?? 0;
					return aVal - bVal;
				});
			}

			const ensureCandlesFn = deps.ensureCandles ?? ensureResearchCandles;
			const startResearchFn = deps.startResearch ?? startQuantResearch;

			for (const candidate of candidates) {
				try {
					const nowMs = nowFn();
					const candles = await ensureCandlesFn(
						candidate.symbol,
						candidate.timeframe,
						config.windowBars,
						config.maxDataStaleHours,
						nowMs,
					);
					const slice = selectIndependentResearchSlice(
						candles,
						candidate.timeframe,
						config.windowBars,
						candidate.lastSourceThrough,
						nowMs,
					);
					if (!slice.ok) {
						if (slice.reason === "insufficient_contiguous_candles") {
							recordPreStartCooldown(candidate.symbol, nowMs, slice.reason);
						}
						skipped.push({
							symbol: candidate.symbol,
							reason: `${slice.reason}(bars=${slice.availableBars})`,
						});
						continue;
					}
					const started = await startResearchFn(
						{ symbol: candidate.symbol },
						{ loadCandles: async () => slice.candles },
					);
					preStartCooldowns.delete(candidate.symbol);
					queuedResearch = {
						id: started.id,
						symbol: candidate.symbol,
						timeframe: candidate.timeframe,
						bars: slice.candles.length,
						from: slice.from,
						validationFrom: slice.validationFrom,
						through: slice.through,
					};
					logger.info(
						{
							researchId: started.id,
							symbol: candidate.symbol,
							timeframe: candidate.timeframe,
							bars: slice.candles.length,
						},
						"量化自动研究流水线已发起新一轮独立 OOS 研究",
					);
					break;
				} catch (error) {
					const msg = `发起 ${candidate.symbol} 研究失败: ${error instanceof Error ? error.message : String(error)}`;
					recordPreStartCooldown(candidate.symbol, nowFn(), "start_failed");
					errors.push(msg);
					skipped.push({ symbol: candidate.symbol, reason: "start_failed" });
					logger.warn({ symbol: candidate.symbol, error: String(error) }, msg);
				}
			}
		}
	}

	return {
		startedAt,
		completedAt: new Date(nowFn()).toISOString(),
		timeframe: eligibility.timeframe,
		registeredVersions: stageA.registeredVersions,
		startedShadows: stageA.startedShadows,
		verifiedShadows: stageB.verifiedShadows,
		queuedResearch,
		skipped,
		errors,
		activeShadows: stageA.activeShadows,
		maxConcurrentShadows: eligibility.maxConcurrentShadows,
	};
}
