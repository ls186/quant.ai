import { shadowSymbolSideCooldown, symbolSideCooldownPolicy } from './utils/symbolSideCooldown';
import { scannerMarketSource } from "../services/scannerMarketSource";
import { recordScalpDiagnostic } from "./scalpDiagnostics";
import { randomUUID } from "node:crypto";
import { simulatePaperSignal } from "../services/paperTradingService";
import { hasFreshScalpEntryBar, SCALP_BAR_MS } from "./scalpEntryCadence";
import { createLogger } from "../utils/loggerUtils";
import {
	type Grade,
	type ScalpQuantExecutionMode,
	normalizeScalpQuantExecutionMode,
} from "./config";
import {
	ScalpQuantRankingCoordinator,
	type ScalpQuantRankingItem,
} from "./scalpQuantRankingCoordinator";
import type { FilterResult, Signal, SignalCandidate } from "./types";
import { scannerEventBus } from "./utils/eventBus";
import { recordScannerGateEvent } from "./utils/gateEvents";
import {
	type SignalDirection,
	directionFromFilterMetadata,
	normalizeSignalDirection,
} from "./utils/signalDirection";
import { estimateScalpEdge } from "./scalpQuantEdge";
import { AGGRESSIVE_FLOW, directionPaysFunding, isInFundingBlackout } from "../quant/microstructure";

const logger = createLogger({ name: "scalp-quant-lane", level: "info" });

export interface ScalpQuantConfigLike {
	enabled?: boolean;
	minScore?: number;
	maxSpreadPct?: number;
	maxSpreadBps?: number;
	minDepthNotional10Bps?: number;
	minEdgeBps?: number;
	fundingBlackoutMinutes?: number;
	maxPayingFundingRate?: number;
	strategyFamilies?: string | string[];
	minDirectionEvidence?: number;
	allowStrongPriceDirectionEvidence?: boolean;
	cooldownMs?: number;
	shortBackoffMs?: number;
	maxPerMinute?: number;
	topN?: number;
	rankingWindowMs?: number;
	executionMode?: ScalpQuantExecutionMode | string;
	aggressiveDirectExplorationEnabled?: boolean;
}

export type ScalpStrategyFamily =
	| "momentum_breakout"
	| "lob_momentum"
	| "range_reversion"
	| "funding_aware_filter";

export type ScalpMarketRegime =
	| "breakout"
	| "trend_up"
	| "trend_down"
	| "range"
	| "high_volatility"
	| "low_liquidity"
	| "unclear";

export interface ScalpQuantEvaluation {
	passed: boolean;
	reasonCode: string;
	reason: string;
	score: number;
	grade: Grade;
	direction?: SignalDirection;
	strategyFamily?: ScalpStrategyFamily;
	regime?: ScalpMarketRegime;
	evidenceCount: number;
	spreadPct?: number;
	spreadBps?: number;
	depthNotional10Bps?: number;
	costBps?: number;
	edgeBps?: number;
	fundingRate?: number;
	nextFundingTime?: number;
	exitProfileId?: string;
	details: Record<string, unknown>;
}

export interface ScalpQuantProcessResult {
	evaluated: number;
	passed: number;
	emitted: number;
	blocked: number;
}

export type ScalpQuantOpenOutcomeKind =
	| "opened"
	| "rejected"
	| "ranking_rejected"
	| "forwarded"
	| "llm_opened";

export interface ScalpQuantOpenOutcome {
	signalId: string;
	symbol: string;
	direction: "long" | "short";
	outcome: ScalpQuantOpenOutcomeKind;
	reasonCode: string;
}

export interface ScalpQuantRuntimeStats {
	totalCandidates: number;
	passed: number;
	emitted: number;
	directOpenAttempts: number;
	orders: number;
	config: {
		minScore: number;
		cooldownMs: number;
		shortBackoffMs: number;
		maxPerMinute: number;
		topN: number;
		rankingWindowMs: number;
		executionMode: ScalpQuantExecutionMode;
		aggressiveDirectExplorationEnabled: boolean;
	};
	blocked: number;
	blockedByReason: Record<string, number>;
	recentSignals: Array<{
		id: string;
		symbol: string;
		direction?: SignalDirection;
		score: number;
		grade: Grade;
		reasonCode: string;
		createdAt: string;
	}>;
}

const DEFAULT_MIN_SCORE = 82;
const DEFAULT_MAX_SPREAD_BPS = 3;
const DEFAULT_MIN_DEPTH_NOTIONAL_10BPS = 100_000;
const DEFAULT_MIN_EDGE_BPS = 25;
const DEFAULT_FUNDING_BLACKOUT_MINUTES = 5;
const DEFAULT_MAX_PAYING_FUNDING_RATE = 0.0008;
const DEFAULT_STRATEGY_FAMILIES: ScalpStrategyFamily[] = [
	"momentum_breakout",
	"lob_momentum",
];
const DEFAULT_MIN_DIRECTION_EVIDENCE = 2;
const DEFAULT_COOLDOWN_MS = 300_000;
const DEFAULT_SHORT_BACKOFF_MS = 20_000;
const DEFAULT_MAX_PER_MINUTE = 2;
const DEFAULT_TOP_N = 1;
const PAPER_EXPLORATION_MIN_SCORE = 68;
const AGGRESSIVE_DIRECT_EXPLORATION_MIN_SCORE = 76;
const AGGRESSIVE_DIRECT_EXPLORATION_MAX_SPREAD_BPS = 6;
const AGGRESSIVE_DIRECT_EXPLORATION_MIN_EDGE_BPS = 2;
const SCALP_GATE_DEDUP_WINDOW_MS = 60_000;
const SHORT_CYCLE_CONFIRM_MIN_PRICE_CHANGE_PCT = 0.08;
const SHORT_CYCLE_CONFIRM_STRONG_PRICE_CHANGE_PCT = 0.25;
const SHORT_CYCLE_CONFIRM_MIN_VOLUME_RATIO = 1.2;
function fifteenMinuteStructureMinPriceChangePct() {
  const value = Number(process.env.SCANNER_SCALP_15M_STRUCTURE_MIN_PRICE_CHANGE_PCT || "0.2");
  return Number.isFinite(value) && value > 0 ? value : 0.2;
}
const SHORT_TIMEFRAMES = new Set(["1m", "3m", "5m"]);
const MOMENTUM_FILTERS = new Set([
	"scalp_15m_structure",
	"momentum_surge",
	"breakout",
	"bollinger_squeeze_breakout",
	"macd_cross",
]);

interface ScalpQuantRankPayload {
	candidate: SignalCandidate;
	evaluation: ScalpQuantEvaluation;
	executionMode: ScalpQuantExecutionMode;
	cooldownMs: number;
	shortBackoffMs: number;
	maxPerMinute: number;
	processResult: ScalpQuantProcessResult;
}

let testNowValue: number | null = null;

function nowMs(): number {
	return testNowValue ?? Date.now();
}

const calibrationCaptures=new WeakMap<SignalCandidate,Record<string,unknown>>();
const committedCooldownMap = new Map<string, number>();
const emittedEntryBars = new Map<string, number>();
const shortBackoffMap = new Map<string, number>();
const pendingOpenAttempts = new Map<string, string>();
const rankingCoordinator =
	new ScalpQuantRankingCoordinator<ScalpQuantRankPayload>();
const gateDedupMap = new Map<string, number>();
const rateWindow = { start: nowMs(), count: 0 };
const runtimeStats: ScalpQuantRuntimeStats = {
	totalCandidates: 0,
	passed: 0,
	emitted: 0,
	directOpenAttempts: 0,
	orders: 0,
	config: {
		minScore: DEFAULT_MIN_SCORE,
		cooldownMs: DEFAULT_COOLDOWN_MS,
		shortBackoffMs: DEFAULT_SHORT_BACKOFF_MS,
		maxPerMinute: DEFAULT_MAX_PER_MINUTE,
		topN: DEFAULT_TOP_N,
		rankingWindowMs: 5_000,
		executionMode: "shadow",
		aggressiveDirectExplorationEnabled: false,
	},
	blocked: 0,
	blockedByReason: {},
	recentSignals: [],
};

function clamp(value: number, min: number, max: number): number {
	return Math.max(min, Math.min(max, value));
}

function asRecord(value: unknown): Record<string, unknown> {
	return value && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: {};
}

function toNumber(value: unknown): number | undefined {
	const parsed = Number(value);
	return Number.isFinite(parsed) ? parsed : undefined;
}

function normalizePositiveNumber(value: unknown, fallback: number): number {
	const parsed = toNumber(value);
	return parsed !== undefined && parsed > 0 ? parsed : fallback;
}

function normalizePositiveInt(value: unknown, fallback: number): number {
	const parsed = Math.floor(Number(value));
	return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function normalizeBool(value: unknown, fallback = false): boolean {
	if (typeof value === "boolean") return value;
	if (typeof value === "number") return value !== 0;
	const normalized = String(value ?? "")
		.trim()
		.toLowerCase();
	if (["true", "1", "yes", "on"].includes(normalized)) return true;
	if (["false", "0", "no", "off"].includes(normalized)) return false;
	return fallback;
}

function bumpBlocked(reasonCode: string) {
	runtimeStats.blocked += 1;
	runtimeStats.blockedByReason[reasonCode] =
		(runtimeStats.blockedByReason[reasonCode] || 0) + 1;
}

function gradeFromScalpQuantScore(score: number): Grade {
	if (score >= 92) return "S";
	if (score >= 82) return "A";
	if (score >= 68) return "B";
	return "C";
}

function getFilterTimeframe(result: FilterResult): string | undefined {
	const metadata = asRecord(result.metadata);
	const timeframe = String(metadata.timeframe || metadata.timeWindow || "")
		.trim()
		.toLowerCase();
	return timeframe || undefined;
}

function normalizeLegacySpreadPctToBps(value: number): number {
	// orderBookStats 里旧字段 spreadPct 表示“百分数”，例如 0.02 = 2bps。
	return value * 100;
}

function normalizeMaxSpreadBps(config: ScalpQuantConfigLike): number {
	const direct = toNumber(config.maxSpreadBps);
	if (direct !== undefined && direct > 0) return direct;
	const legacy = toNumber(config.maxSpreadPct);
	if (legacy !== undefined && legacy > 0) return normalizeLegacySpreadPctToBps(legacy);
	return DEFAULT_MAX_SPREAD_BPS;
}

function getSpreadBps(candidate: SignalCandidate): number | undefined {
	const market = candidate.marketData || {};
	const spreads: number[] = [];
	if (
		Number.isFinite(Number(market.bid)) &&
		Number.isFinite(Number(market.ask))
	) {
		const bid = Number(market.bid);
		const ask = Number(market.ask);
		const mid = (bid + ask) / 2;
		if (bid > 0 && ask > 0 && mid > 0)
			spreads.push((Math.abs(ask - bid) / mid) * 10_000);
	}
	for (const result of candidate.filterResults || []) {
		const meta = asRecord(result.metadata);
		const spreadBps = toNumber(meta.spreadBps);
		if (spreadBps !== undefined) spreads.push(spreadBps);
		const spreadPct = toNumber(meta.spreadPct);
		if (spreadPct !== undefined)
			spreads.push(normalizeLegacySpreadPctToBps(spreadPct));
	}
	return spreads.length > 0 ? Math.max(...spreads) : undefined;
}

function spreadBpsToFraction(spreadBps?: number): number | undefined {
	return spreadBps === undefined ? undefined : spreadBps / 10_000;
}

function getDepthNotional10Bps(candidate: SignalCandidate): number | undefined {
	for (const result of candidate.filterResults || []) {
		const meta = asRecord(result.metadata);
		const depth10 = toNumber(meta.depthNotional10Bps);
		if (depth10 !== undefined) return depth10;
		const depth = toNumber(meta.depthNotional);
		if (depth !== undefined) return depth;
	}
	return undefined;
}

function collectDirectionalEvidence(candidate: SignalCandidate): {
	long: FilterResult[];
	short: FilterResult[];
	momentumConfirmed: boolean;
	shortTimeframeConfirmed: boolean;
	orderBookConfirmed: boolean;
} {
	const long: FilterResult[] = [];
	const short: FilterResult[] = [];
	let momentumConfirmed = false;
	let shortTimeframeConfirmed = false;
	let orderBookConfirmed = false;

	for (const result of candidate.filterResults || []) {
		if (!result?.matched) continue;
		const direction = directionFromFilterMetadata(
			result.filterId,
			result.metadata,
		);
		if (direction === "long") long.push(result);
		if (direction === "short") short.push(result);
		const filterId = String(result.filterId || "");
		if (direction && MOMENTUM_FILTERS.has(filterId)) momentumConfirmed = true;
		if (direction && filterId === "orderbook_imbalance")
			orderBookConfirmed = true;
		const timeframe = getFilterTimeframe(result);
		if (timeframe && SHORT_TIMEFRAMES.has(timeframe))
			shortTimeframeConfirmed = true;
	}

	return {
		long,
		short,
		momentumConfirmed,
		shortTimeframeConfirmed,
		orderBookConfirmed,
	};
}

function normalizeRatio(value: number): number {
	return value > 1 && value <= 100 ? value / 100 : value;
}

function readFirstNumber(
	record: Record<string, unknown>,
	keys: string[],
): number | undefined {
	for (const key of keys) {
		const value = toNumber(record[key]);
		if (value !== undefined) return value;
	}
	return undefined;
}

function candidateMicrostructureRecords(
	candidate: SignalCandidate,
): Record<string, unknown>[] {
	return [
		asRecord(candidate.marketData),
		...(candidate.filterResults || []).map((result) => asRecord(result.metadata)),
	];
}

function directionMatchesPriceChange(
	value: number | undefined,
	direction: SignalDirection,
	minAbsPct = SHORT_CYCLE_CONFIRM_MIN_PRICE_CHANGE_PCT,
): boolean {
	if (value === undefined || Math.abs(value) < minAbsPct) return false;
	return direction === "long" ? value > 0 : value < 0;
}

interface ShortCycleVolumeDiagnostics {
	ratio?: number;
	source?: string;
	volume1m?: number;
	volumeAvg1m?: number;
}

function readShortCycleVolumeDiagnostics(
	candidate: SignalCandidate,
): ShortCycleVolumeDiagnostics {
	if (candidate.marketData.volumeSource === "closed_1m_candles") {
		const market = candidate.marketData;
		const closedAt = Number(market.volumeClosedAtMs);
		if (!Number.isFinite(closedAt) || nowMs() < closedAt || nowMs() - closedAt >= 60_000) return {};
		const ratio = toNumber(market.volumeRatio1m);
		return { ratio: ratio !== undefined && ratio >= 0 ? ratio : undefined,
			source: "closed_1m_candles", volume1m: market.volume1m, volumeAvg1m: market.volumeAvg1m };
	}
	for (const record of candidateMicrostructureRecords(candidate)) {
		for (const key of [
			"volumeRatio1m",
			"volumeRatio5m",
			"realtimeVolumeRatio",
			"volumeRatio",
		]) {
			const direct = toNumber(record[key]);
			if (direct !== undefined && direct > 0) {
				return { ratio: direct, source: key };
			}
		}

		const volume1m = readFirstNumber(record, ["volume1m", "currentVolume"]);
		const avg1m = readFirstNumber(record, [
			"volumeAvg1m",
			"avgVolume1m",
			"avgVolume",
		]);
		if (volume1m !== undefined && avg1m !== undefined && avg1m > 0) {
			return {
				ratio: volume1m / avg1m,
				source: "volume1m/volumeAvg1m",
				volume1m,
				volumeAvg1m: avg1m,
			};
		}
	}
	return {};
}

interface ShortCycleMarketDirectionConfirmation {
	confirmed: boolean;
	reasonCode:
		| "confirmed"
		| "no_short_cycle_price"
		| "short_cycle_price_conflict"
		| "short_cycle_price_too_weak"
		| "short_cycle_volume_missing"
		| "short_cycle_volume_too_low";
	priceChanges: {
		oneMinute?: number;
		threeMinute?: number;
		fiveMinute?: number;
	};
	matchingCount: number;
	conflicting: boolean;
	volumeRatio?: number;
	volumeSource?: string;
	volume1m?: number;
	volumeAvg1m?: number;
	strongPriceDirectionConfirmed: boolean;
	minAbsPriceChangePct: number;
	strongPriceChangePct: number;
	minVolumeRatio: number;
}

function getShortCycleMarketDirectionConfirmation(
	candidate: SignalCandidate,
	direction: SignalDirection,
): ShortCycleMarketDirectionConfirmation {
	const market = asRecord(candidate.marketData);
	const oneMinute = toNumber(market.priceChange1m);
	const threeMinute = toNumber(market.priceChange3m);
	const fiveMinute = toNumber(market.priceChange5m);
	const shortChanges = [
		oneMinute,
		threeMinute,
		fiveMinute,
	].filter((value): value is number => value !== undefined);
	const base = {
		priceChanges: {
			oneMinute,
			threeMinute,
			fiveMinute,
		},
		strongPriceDirectionConfirmed: false,
		minAbsPriceChangePct: SHORT_CYCLE_CONFIRM_MIN_PRICE_CHANGE_PCT,
		strongPriceChangePct: SHORT_CYCLE_CONFIRM_STRONG_PRICE_CHANGE_PCT,
		minVolumeRatio: SHORT_CYCLE_CONFIRM_MIN_VOLUME_RATIO,
	};
	if (shortChanges.length === 0) {
		return {
			...base,
			confirmed: false,
			reasonCode: "no_short_cycle_price",
			matchingCount: 0,
			conflicting: false,
		};
	}

	const matching = shortChanges.filter((value) =>
		directionMatchesPriceChange(value, direction),
	);
	const conflicting = shortChanges.some((value) =>
		directionMatchesPriceChange(value, direction === "long" ? "short" : "long"),
	);
	if (conflicting) {
		return {
			...base,
			confirmed: false,
			reasonCode: "short_cycle_price_conflict",
			matchingCount: matching.length,
			conflicting,
		};
	}

	const hasEnoughPriceConfirmation = matching.length >= 1;
	const strongPriceDirectionConfirmed =
		matching.length >= 2 ||
		matching.some(
			(value) => Math.abs(value) >= SHORT_CYCLE_CONFIRM_STRONG_PRICE_CHANGE_PCT,
		);
	if (!hasEnoughPriceConfirmation) {
		return {
			...base,
			confirmed: false,
			reasonCode: "short_cycle_price_too_weak",
			matchingCount: matching.length,
			conflicting,
		};
	}

	const volumeDiagnostics = readShortCycleVolumeDiagnostics(candidate);
	const volumeRatio = volumeDiagnostics.ratio;
	if (volumeRatio === undefined) {
		return {
			...base,
			confirmed: false,
			reasonCode: "short_cycle_volume_missing",
			matchingCount: matching.length,
			conflicting,
			volumeSource: volumeDiagnostics.source,
			strongPriceDirectionConfirmed,
		};
	}
	if (volumeRatio < SHORT_CYCLE_CONFIRM_MIN_VOLUME_RATIO) {
		return {
			...base,
			confirmed: false,
			reasonCode: "short_cycle_volume_too_low",
			matchingCount: matching.length,
			conflicting,
			volumeRatio,
			volumeSource: volumeDiagnostics.source,
			volume1m: volumeDiagnostics.volume1m,
			volumeAvg1m: volumeDiagnostics.volumeAvg1m,
			strongPriceDirectionConfirmed,
		};
	}
	return {
		...base,
		confirmed: true,
		strongPriceDirectionConfirmed,
		reasonCode: "confirmed",
		matchingCount: matching.length,
		conflicting,
		volumeRatio,
		volumeSource: volumeDiagnostics.source,
		volume1m: volumeDiagnostics.volume1m,
		volumeAvg1m: volumeDiagnostics.volumeAvg1m,
	};
}

function hasExecutionDirectionEvidence(results: FilterResult[]): boolean {
	return results.some((result) => {
		const filterId = String(result.filterId || "");
		const timeframe = getFilterTimeframe(result);
		return (
			filterId === "orderbook_imbalance" ||
			(timeframe !== undefined && SHORT_TIMEFRAMES.has(timeframe))
		);
	});
}

function hasAggressiveFlowConfirmation(
	candidate: SignalCandidate,
	direction: SignalDirection,
): boolean {
	for (const record of candidateMicrostructureRecords(candidate)) {
		const explicitDirection = normalizeSignalDirection(
			record.orderFlowDirection ?? record.aggressiveFlowDirection,
		);
		if (explicitDirection === direction) return true;

		const buySellRatio = readFirstNumber(record, [
			"takerBuySellRatio",
			"buySellRatio",
			"activeBuySellRatio",
			"aggressiveBuySellRatio",
		]);
		if (buySellRatio !== undefined && buySellRatio > 0) {
			if (direction === "long" && buySellRatio >= AGGRESSIVE_FLOW.buySellRatio) return true;
			if (direction === "short" && buySellRatio <= 1 / AGGRESSIVE_FLOW.buySellRatio) return true;
		}

		const buyRatioRaw = readFirstNumber(record, [
			"takerBuyRatio",
			"aggressiveBuyRatio",
			"buyRatio",
			"takerBuyVolumeRatio",
		]);
		if (buyRatioRaw !== undefined) {
			const buyRatio = normalizeRatio(buyRatioRaw);
			if (direction === "long" && buyRatio >= AGGRESSIVE_FLOW.buyShare) return true;
			if (direction === "short" && buyRatio <= AGGRESSIVE_FLOW.sellShare) return true;
		}

		const sellRatioRaw = readFirstNumber(record, [
			"takerSellRatio",
			"aggressiveSellRatio",
			"sellRatio",
			"takerSellVolumeRatio",
		]);
		if (sellRatioRaw !== undefined) {
			const sellRatio = normalizeRatio(sellRatioRaw);
			if (direction === "long" && sellRatio <= AGGRESSIVE_FLOW.sellShare) return true;
			if (direction === "short" && sellRatio >= AGGRESSIVE_FLOW.buyShare) return true;
		}

		const buyVolume =
			readFirstNumber(record, ["takerBuyVolume", "aggressiveBuyVolume"]) || 0;
		const sellVolume =
			readFirstNumber(record, ["takerSellVolume", "aggressiveSellVolume"]) || 0;
		if (buyVolume > 0 && sellVolume > 0) {
			const volumeRatio = buyVolume / sellVolume;
			if (direction === "long" && volumeRatio >= AGGRESSIVE_FLOW.buySellRatio) return true;
			if (direction === "short" && volumeRatio <= 1 / AGGRESSIVE_FLOW.buySellRatio) return true;
		}
	}
	return false;
}

function priceMomentumMatchesDirection(
	candidate: SignalCandidate,
	direction: SignalDirection,
): boolean {
	const oneMinute = toNumber(candidate.marketData?.priceChange1m) || 0;
	const fiveMinute = toNumber(candidate.marketData?.priceChange5m) || 0;
	const signed =
		Math.abs(oneMinute) >= Math.abs(fiveMinute) ? oneMinute : fiveMinute;
	return direction === "long" ? signed > 0 : signed < 0;
}

function hasFifteenMinuteStructureConfirmation(
	candidate: SignalCandidate,
	directionalResults: FilterResult[],
	direction: SignalDirection,
): boolean {
	const FIFTEEN_MINUTE_STRUCTURE_MIN_PRICE_CHANGE_PCT = fifteenMinuteStructureMinPriceChangePct();
	const priceChange15m = toNumber(candidate.marketData?.priceChange15m);
	if (candidate.marketData?.scalpBarClosedAtMs !== undefined) {
		return directionMatchesPriceChange(Number(candidate.marketData.scalpBarPriceChangePct), direction,
			FIFTEEN_MINUTE_STRUCTURE_MIN_PRICE_CHANGE_PCT);
	}
	const priceStructureConfirmed =
		priceChange15m !== undefined &&
		directionMatchesPriceChange(
			priceChange15m,
			direction,
			FIFTEEN_MINUTE_STRUCTURE_MIN_PRICE_CHANGE_PCT,
		);
	const priceStructureOpposed =
		priceChange15m !== undefined &&
		directionMatchesPriceChange(
			priceChange15m,
			direction === "long" ? "short" : "long",
			FIFTEEN_MINUTE_STRUCTURE_MIN_PRICE_CHANGE_PCT,
		);
	if (priceStructureOpposed) return false;
	const filterStructureConfirmed = directionalResults.some(
		(result) => getFilterTimeframe(result) === "15m",
	);
	return priceStructureConfirmed || filterStructureConfirmed;
}

function isScalpStrategyFamily(value: string): value is ScalpStrategyFamily {
	return (
		value === "momentum_breakout" ||
		value === "lob_momentum" ||
		value === "range_reversion" ||
		value === "funding_aware_filter"
	);
}

function normalizeStrategyFamilies(
	value: ScalpQuantConfigLike["strategyFamilies"],
): Set<ScalpStrategyFamily> {
	if (value === undefined || value === null) return new Set(DEFAULT_STRATEGY_FAMILIES);
	const raw = Array.isArray(value)
		? value
		: String(value)
				.split(",")
				.map((item) => item.trim());
	const families = raw
		.map((item) => String(item || "").trim().toLowerCase())
		.filter(isScalpStrategyFamily);
	return new Set(families);
}

function readExplicitStrategyFamily(
	candidate: SignalCandidate,
): ScalpStrategyFamily | undefined {
	const market = asRecord(candidate.marketData);
	const marketFamily = String(market.strategyFamily || "")
		.trim()
		.toLowerCase();
	if (isScalpStrategyFamily(marketFamily)) return marketFamily;
	for (const result of candidate.filterResults || []) {
		const family = String(asRecord(result.metadata).strategyFamily || "")
			.trim()
			.toLowerCase();
		if (isScalpStrategyFamily(family)) return family;
	}
	return undefined;
}

function hasMatchedBreakoutFilter(candidate: SignalCandidate): boolean {
	return (candidate.filterResults || []).some(
		(result) =>
			result.matched && String(result.filterId || "").includes("breakout"),
	);
}

function detectMarketRegime(
	candidate: SignalCandidate,
	spreadBps?: number,
): ScalpMarketRegime {
	const oneMinute = toNumber(candidate.marketData?.priceChange1m) || 0;
	const fiveMinute = toNumber(candidate.marketData?.priceChange5m) || 0;
	const fifteenMinute = toNumber(candidate.marketData?.priceChange15m) || 0;
	const oneHour = toNumber(candidate.marketData?.priceChange1h) || 0;
	const volume1m = toNumber(candidate.marketData?.volume1m) || 0;
	const volumeAvg1m = toNumber(candidate.marketData?.volumeAvg1m) || 0;
	const volumeRatio = volumeAvg1m > 0 ? volume1m / volumeAvg1m : 1;
	const hasBreakout = hasMatchedBreakoutFilter(candidate);

	if (spreadBps !== undefined && spreadBps > DEFAULT_MAX_SPREAD_BPS * 2)
		return "low_liquidity";
	if (
		hasBreakout ||
		(Math.abs(fiveMinute) >= 0.5 && volumeRatio >= 1.4)
	)
		return "breakout";
	if (fifteenMinute >= 0.8 || oneHour >= 1.8) return "trend_up";
	if (fifteenMinute <= -0.8 || oneHour <= -1.8) return "trend_down";
	if (
		Math.max(
			Math.abs(oneMinute),
			Math.abs(fiveMinute),
			Math.abs(fifteenMinute),
			Math.abs(oneHour),
		) >= 4
	)
		return "high_volatility";
	if (Math.abs(fifteenMinute) <= 0.6 && Math.abs(oneHour) <= 1.2)
		return "range";
	return "unclear";
}

function detectStrategyFamily(
	candidate: SignalCandidate,
	evidence: ReturnType<typeof collectDirectionalEvidence>,
	regime: ScalpMarketRegime,
): ScalpStrategyFamily {
	const explicit = readExplicitStrategyFamily(candidate);
	if (explicit) return explicit;
	if (
		regime === "range" &&
		(candidate.filterResults || []).some(
			(result) =>
				result.matched &&
				["rsi_extreme", "bollinger_reversion", "range_reversion"].includes(
					String(result.filterId || ""),
				),
		)
	)
		return "range_reversion";
	if (evidence.momentumConfirmed || regime === "breakout")
		return "momentum_breakout";
	if (evidence.orderBookConfirmed) return "lob_momentum";
	return "funding_aware_filter";
}

function getExitProfileId(strategyFamily: ScalpStrategyFamily): string {
	switch (strategyFamily) {
		case "lob_momentum":
			return "scalp_lob_fast";
		case "range_reversion":
			return "scalp_range_narrow";
		case "funding_aware_filter":
			return "scalp_funding_guarded";
		case "momentum_breakout":
		default:
			return "scalp_momentum_atr";
	}
}

function getFundingRate(candidate: SignalCandidate): number | undefined {
	const market = asRecord(candidate.marketData);
	const direct =
		toNumber(market.fundingRate) ??
		toNumber(market.funding_rate) ??
		toNumber(market.lastFundingRate);
	if (direct !== undefined) return direct;
	for (const result of candidate.filterResults || []) {
		const meta = asRecord(result.metadata);
		const value =
			toNumber(meta.fundingRate) ??
			toNumber(meta.funding_rate) ??
			toNumber(meta.lastFundingRate);
		if (value !== undefined) return value;
	}
	return undefined;
}

function getNextFundingTime(candidate: SignalCandidate): number | undefined {
	const market = asRecord(candidate.marketData);
	const direct = market.nextFundingTime ?? market.nextFundingAt;
	const directMs = toNumber(direct);
	if (directMs !== undefined) return directMs;
	const directDate = Date.parse(String(direct || ""));
	if (Number.isFinite(directDate)) return directDate;
	for (const result of candidate.filterResults || []) {
		const meta = asRecord(result.metadata);
		const value = meta.nextFundingTime ?? meta.nextFundingAt;
		const parsed = toNumber(value);
		if (parsed !== undefined) return parsed;
		const date = Date.parse(String(value || ""));
		if (Number.isFinite(date)) return date;
	}
	return undefined;
}

function getTakerFeeBps(): number {
	const feeRate =
		toNumber(process.env.SCALP_TAKER_FEE_RATE) ??
		toNumber(process.env.PAPER_TRADING_FEE_RATE) ??
		0.0005;
	return Math.max(0, feeRate) * 2 * 10_000;
}

function failEvaluation(
	reasonCode: string,
	reason: string,
	details: Record<string, unknown> = {},
): ScalpQuantEvaluation {
	return {
		passed: false,
		reasonCode,
		reason,
		score: 0,
		grade: "C",
		evidenceCount: 0,
		details,
	};
}

export function evaluateScalpQuantCandidate(
	candidate: SignalCandidate,
	config: ScalpQuantConfigLike = {},
): ScalpQuantEvaluation {
	const minScore = normalizePositiveNumber(config.minScore, DEFAULT_MIN_SCORE);
	const maxSpreadBps = normalizeMaxSpreadBps(config);
	const minDepthNotional10Bps = normalizePositiveNumber(
		config.minDepthNotional10Bps,
		DEFAULT_MIN_DEPTH_NOTIONAL_10BPS,
	);
	const minEdgeBps = normalizePositiveNumber(
		config.minEdgeBps,
		DEFAULT_MIN_EDGE_BPS,
	);
	const rawFundingBlackoutMinutes = toNumber(config.fundingBlackoutMinutes);
	const fundingBlackoutMinutes =
		rawFundingBlackoutMinutes !== undefined && rawFundingBlackoutMinutes >= 0
			? rawFundingBlackoutMinutes
			: DEFAULT_FUNDING_BLACKOUT_MINUTES;
	const maxPayingFundingRate = normalizePositiveNumber(
		config.maxPayingFundingRate,
		DEFAULT_MAX_PAYING_FUNDING_RATE,
	);
	const allowedStrategyFamilies = normalizeStrategyFamilies(
		config.strategyFamilies,
	);
	const minDirectionEvidence = Math.max(
		1,
		Math.floor(
			normalizePositiveNumber(
				config.minDirectionEvidence,
				DEFAULT_MIN_DIRECTION_EVIDENCE,
			),
		),
	);

	const evidence = collectDirectionalEvidence(candidate);
	const hasDirectionConflict =
		evidence.long.length > 0 && evidence.short.length > 0;
	const nonRsiLongEvidence = evidence.long.filter(
		(result) => result.filterId !== "rsi_extreme",
	);
	const nonRsiShortEvidence = evidence.short.filter(
		(result) => result.filterId !== "rsi_extreme",
	);
	let resolvedConflictDirection: SignalDirection | undefined;
	if (
		hasDirectionConflict &&
		nonRsiLongEvidence.length > 0 &&
		nonRsiShortEvidence.length === 0
	) {
		resolvedConflictDirection = "long";
	} else if (
		hasDirectionConflict &&
		nonRsiShortEvidence.length > 0 &&
		nonRsiLongEvidence.length === 0
	) {
		resolvedConflictDirection = "short";
	}
	let resolvedConflictConfirmation:
		| ShortCycleMarketDirectionConfirmation
		| undefined;
	if (
		hasDirectionConflict &&
		!resolvedConflictDirection &&
		normalizeBool(config.allowStrongPriceDirectionEvidence)
	) {
		for (const candidateDirection of ["long", "short"] as const) {
			const opposingDirection = candidateDirection === "long" ? "short" : "long";
			const directionalEvidence = evidence[candidateDirection];
			const opposingEvidence = evidence[opposingDirection];
			const confirmation = getShortCycleMarketDirectionConfirmation(
				candidate,
				candidateDirection,
			);
			if (
				confirmation.matchingCount >= 2 &&
				confirmation.strongPriceDirectionConfirmed &&
				!hasExecutionDirectionEvidence(opposingEvidence) &&
				!hasAggressiveFlowConfirmation(candidate, opposingDirection)
			) {
				resolvedConflictDirection = candidateDirection;
				resolvedConflictConfirmation = confirmation;
				break;
			}
		}
	}
	if (hasDirectionConflict && !resolvedConflictDirection) {
		return failEvaluation(
			"scalp_quant_direction_conflict",
			"短线量化方向证据冲突",
			{ long: evidence.long.length, short: evidence.short.length },
		);
	}

	const direction =
		resolvedConflictDirection ??
		(evidence.long.length > 0
			? "long"
			: evidence.short.length > 0
				? "short"
				: normalizeSignalDirection(candidate.marketData?.priceChange1m));
	const directionalResults =
		direction === "long" ? evidence.long : evidence.short;
	const directionalMomentumConfirmed = directionalResults.some((result) =>
		MOMENTUM_FILTERS.has(String(result.filterId || "")),
	);
	const directionalShortTimeframeConfirmed = directionalResults.some(
		(result) => {
			const timeframe = getFilterTimeframe(result);
			return timeframe !== undefined && SHORT_TIMEFRAMES.has(timeframe);
		},
	);
	const directionalOrderBookConfirmed = directionalResults.some(
		(result) => String(result.filterId || "") === "orderbook_imbalance",
	);
	const directionalEvidence = {
		...evidence,
		momentumConfirmed: directionalMomentumConfirmed,
		shortTimeframeConfirmed: directionalShortTimeframeConfirmed,
		orderBookConfirmed: directionalOrderBookConfirmed,
	};
	const shortCycleMarketConfirmation = direction
		? resolvedConflictConfirmation ??
			getShortCycleMarketDirectionConfirmation(candidate, direction)
		: undefined;
	const marketShortCycleConfirmed =
		!!direction &&
		directionalResults.length > 0 &&
		shortCycleMarketConfirmation?.confirmed === true;
	const strongPriceDirectionConfirmed =
		!!direction &&
		directionalResults.length > 0 &&
		normalizeBool(config.allowStrongPriceDirectionEvidence) &&
		shortCycleMarketConfirmation?.strongPriceDirectionConfirmed === true;
	const aggressiveFlowConfirmed = direction
		? hasAggressiveFlowConfirmation(candidate, direction)
		: false;
	const microstructureConfirmed =
		directionalOrderBookConfirmed || aggressiveFlowConfirmed;
	const effectiveDirectionEvidenceCount =
		directionalResults.length +
		(marketShortCycleConfirmed ||
		strongPriceDirectionConfirmed ||
		aggressiveFlowConfirmed
			? 1
			: 0);
	const shortCycleConfirmed =
		directionalShortTimeframeConfirmed ||
		marketShortCycleConfirmed ||
		strongPriceDirectionConfirmed;
	if (!direction || effectiveDirectionEvidenceCount < minDirectionEvidence) {
		return {
			...failEvaluation(
				"scalp_quant_insufficient_direction_evidence",
				"短线量化方向证据不足",
				{
					direction,
					evidenceCount: directionalResults.length,
					effectiveEvidenceCount: effectiveDirectionEvidenceCount,
					marketShortCycleConfirmed,
					shortTimeframeConfirmed: directionalShortTimeframeConfirmed,
					momentumConfirmed: directionalMomentumConfirmed,
					orderBookConfirmed: directionalOrderBookConfirmed,
					shortCycleMarketConfirmation,
					minDirectionEvidence,
				},
			),
			direction,
			evidenceCount: effectiveDirectionEvidenceCount,
		};
	}

	const spreadBps = getSpreadBps(candidate);
	const spreadPct = spreadBpsToFraction(spreadBps);
	const depthNotional10Bps = getDepthNotional10Bps(candidate);
	const regime = detectMarketRegime(candidate, spreadBps);
	const strategyFamily = detectStrategyFamily(
		candidate,
		directionalEvidence,
		regime,
	);
	const exitProfileId = getExitProfileId(strategyFamily);
	const fifteenMinuteStructureConfirmed = hasFifteenMinuteStructureConfirmation(
		candidate,
		directionalResults,
		direction,
	);

	if (spreadBps !== undefined && spreadBps > maxSpreadBps) {
		return {
			...failEvaluation("scalp_quant_spread_too_wide", "短线量化价差过大", {
				spreadPct,
				spreadBps,
				maxSpreadBps,
			}),
			direction,
			strategyFamily,
			regime,
			spreadPct,
			spreadBps,
			exitProfileId,
			evidenceCount: directionalResults.length,
		};
	}

	if (
		depthNotional10Bps !== undefined &&
		depthNotional10Bps < minDepthNotional10Bps
	) {
		return {
			...failEvaluation("scalp_quant_depth_too_thin", "短线量化深度不足", {
				depthNotional10Bps,
				minDepthNotional10Bps,
			}),
			direction,
			strategyFamily,
			regime,
			spreadPct,
			spreadBps,
			depthNotional10Bps,
			exitProfileId,
			evidenceCount: directionalResults.length,
		};
	}

	if (strategyFamily === "range_reversion" && regime !== "range") {
		return {
			...failEvaluation(
				"scalp_quant_range_regime_required",
				"均值回归策略族只允许在 range regime 放行",
				{ strategyFamily, regime },
			),
			direction,
			strategyFamily,
			regime,
			spreadPct,
			spreadBps,
			depthNotional10Bps,
			exitProfileId,
			evidenceCount: directionalResults.length,
		};
	}

	if (!allowedStrategyFamilies.has(strategyFamily)) {
		return {
			...failEvaluation(
				"scalp_quant_strategy_family_disabled",
				"短线策略族未纳入当前放行白名单",
				{
					strategyFamily,
					allowedStrategyFamilies: Array.from(allowedStrategyFamilies),
				},
			),
			direction,
			strategyFamily,
			regime,
			spreadPct,
			spreadBps,
			depthNotional10Bps,
			exitProfileId,
			evidenceCount: directionalResults.length,
		};
	}

	if (
		strategyFamily === "momentum_breakout" &&
		!fifteenMinuteStructureConfirmed
	) {
		return {
			...failEvaluation(
				"scalp_quant_15m_structure_required",
				"动量突破短线缺少15m同向结构确认",
				{
					strategyFamily,
					regime,
					priceChange15m: toNumber(candidate.marketData?.priceChange15m),
					scalpBarPriceChangePct: candidate.marketData?.scalpBarPriceChangePct,
					scalpBarClosedAtMs: candidate.marketData?.scalpBarClosedAtMs,
				},
			),
			direction,
			strategyFamily,
			regime,
			spreadPct,
			spreadBps,
			depthNotional10Bps,
			exitProfileId,
			evidenceCount: directionalResults.length,
		};
	}

	const entryTimingConfirmed = shortCycleConfirmed || microstructureConfirmed;

	const explicitBreakoutFilter = hasMatchedBreakoutFilter(candidate);
	if (
		strategyFamily === "momentum_breakout" &&
		regime === "breakout" &&
		explicitBreakoutFilter &&
		!entryTimingConfirmed
	) {
		return {
			...failEvaluation(
				"scalp_quant_breakout_confirmation_missing",
				"15m突破结构缺少短周期或盘口择时确认",
				{
					strategyFamily,
					regime,
					fifteenMinuteStructureConfirmed,
					shortTimeframeConfirmed: directionalShortTimeframeConfirmed,
					marketShortCycleConfirmed,
					shortCycleConfirmed,
					shortCycleMarketConfirmation,
					orderBookConfirmed: directionalOrderBookConfirmed,
					aggressiveFlowConfirmed,
				},
			),
			direction,
			strategyFamily,
			regime,
			spreadPct,
			spreadBps,
			depthNotional10Bps,
			exitProfileId,
			evidenceCount: directionalResults.length,
		};
	}

	if (strategyFamily === "lob_momentum" && !directionalOrderBookConfirmed) {
		return {
			...failEvaluation(
				"scalp_quant_lob_depth_not_confirmed",
				"盘口短打缺少订单簿方向证据",
				{ strategyFamily },
			),
			direction,
			strategyFamily,
			regime,
			spreadPct,
			spreadBps,
			depthNotional10Bps,
			exitProfileId,
			evidenceCount: directionalResults.length,
		};
	}

	const fundingRate = getFundingRate(candidate);
	const nextFundingTime = getNextFundingTime(candidate);
	const paysFunding = directionPaysFunding(direction, fundingRate);
	if (
		paysFunding &&
		fundingRate !== undefined &&
		Math.abs(fundingRate) >= maxPayingFundingRate &&
		isInFundingBlackout(nextFundingTime, fundingBlackoutMinutes, nowMs())
	) {
		return {
			...failEvaluation(
				"scalp_quant_funding_blackout",
				"临近资金费率结算且方向需要支付高资金费",
				{
					fundingRate,
					nextFundingTime,
					fundingBlackoutMinutes,
					maxPayingFundingRate,
				},
			),
			direction,
			strategyFamily,
			regime,
			spreadPct,
			spreadBps,
			depthNotional10Bps,
			fundingRate,
			nextFundingTime,
			exitProfileId,
			evidenceCount: directionalResults.length,
		};
	}

	const rsi = toNumber(candidate.marketData?.rsi);
	const rsiMetadata = asRecord(
		candidate.filterResults.find(
			(result) => result.filterId === "rsi_extreme",
		)?.metadata,
	);
	const rsiBuyZone = toNumber(rsiMetadata.rsiBuyZone);
	const rsiSellZone = toNumber(rsiMetadata.rsiSellZone);
	if (
		strategyFamily !== "range_reversion" &&
		direction === "short" &&
		rsi !== undefined &&
		rsiBuyZone !== undefined &&
		rsi <= rsiBuyZone
	) {
		return {
			...failEvaluation(
				"scalp_quant_rsi_oversold_short",
				"RSI极端超卖保护，短线量化不反向做空",
				{ rsi, rsiBuyZone },
			),
			direction,
			strategyFamily,
			regime,
			spreadPct,
			spreadBps,
			depthNotional10Bps,
			fundingRate,
			nextFundingTime,
			exitProfileId,
			evidenceCount: directionalResults.length,
		};
	}
	if (
		strategyFamily !== "range_reversion" &&
		direction === "long" &&
		rsi !== undefined &&
		rsiSellZone !== undefined &&
		rsi >= rsiSellZone
	) {
		return {
			...failEvaluation(
				"scalp_quant_rsi_overbought_long",
				"RSI极端超买保护，短线量化不反向做多",
				{ rsi, rsiSellZone },
			),
			direction,
			strategyFamily,
			regime,
			spreadPct,
			spreadBps,
			depthNotional10Bps,
			fundingRate,
			nextFundingTime,
			exitProfileId,
			evidenceCount: directionalResults.length,
		};
	}

	const momentumConfirmed =
		directionalMomentumConfirmed ||
		priceMomentumMatchesDirection(candidate, direction);
	if (strategyFamily !== "range_reversion" && !momentumConfirmed) {
		return {
			...failEvaluation(
				"scalp_quant_momentum_not_confirmed",
				"短线量化缺少动量或突破确认",
				{ direction },
			),
			direction,
			strategyFamily,
			regime,
			spreadPct,
			spreadBps,
			depthNotional10Bps,
			fundingRate,
			nextFundingTime,
			exitProfileId,
			evidenceCount: directionalResults.length,
		};
	}

	if (
		strategyFamily === "momentum_breakout" &&
		!shortCycleConfirmed &&
		!directionalOrderBookConfirmed &&
		!aggressiveFlowConfirmed
	) {
		return {
			...failEvaluation(
				"scalp_quant_breakout_confirmation_missing",
				"突破短打缺少 1m/3m/5m 方向、盘口或主动成交确认",
				{
					strategyFamily,
					regime,
					shortTimeframeConfirmed: directionalShortTimeframeConfirmed,
					marketShortCycleConfirmed,
					shortCycleConfirmed,
					shortCycleMarketConfirmation,
					orderBookConfirmed: directionalOrderBookConfirmed,
					aggressiveFlowConfirmed,
				},
			),
			direction,
			strategyFamily,
			regime,
			spreadPct,
			spreadBps,
			depthNotional10Bps,
			fundingRate,
			nextFundingTime,
			exitProfileId,
			evidenceCount: directionalResults.length,
		};
	}

	const edge = estimateScalpEdge({
		direction,
		strategyFamily,
		priceChangePct: {
			oneMinute: toNumber(candidate.marketData?.priceChange1m),
			threeMinute: toNumber(candidate.marketData?.priceChange3m),
			fiveMinute: toNumber(candidate.marketData?.priceChange5m),
			fifteenMinute: toNumber(candidate.marketData?.scalpBarPriceChangePct ?? candidate.marketData?.priceChange15m),
		},
		spreadBps,
		depthNotional10Bps,
		minDepthNotional10Bps,
		takerFeeRate: getTakerFeeBps() / (2 * 10_000),
		fundingRate,
		paysFunding,
	});
	if (!edge.complete) {
		return {
			...failEvaluation(
				edge.reasonCode,
				"短线 edge 所需盘口数据不完整",
				{ edge },
			),
			direction,
			strategyFamily,
			regime,
			spreadPct,
			spreadBps,
			depthNotional10Bps,
			fundingRate,
			nextFundingTime,
			exitProfileId,
			evidenceCount: directionalResults.length,
		};
	}
	const expectedMoveBps = edge.expectedMoveBps;
	const costBps = edge.costBps;
	const edgeBps = Number(edge.edgeBps.toFixed(4));
	const effectiveMinEdgeBps = minEdgeBps;
	if (edgeBps < effectiveMinEdgeBps) {
		return {
			...failEvaluation(
				"scalp_quant_edge_too_low",
				"扣除手续费、价差、滑点和资金费率风险后的短线 edge 不足",
				{
					expectedMoveBps,
					costBps,
					edgeBps,
					configuredMinEdgeBps: minEdgeBps,
					effectiveMinEdgeBps,
					edgeComponents: edge.components,
					spreadBps,
					fundingRate,
				},
			),
			direction,
			strategyFamily,
			regime,
			spreadPct,
			spreadBps,
			depthNotional10Bps,
			costBps,
			edgeBps,
			fundingRate,
			nextFundingTime,
			exitProfileId,
			evidenceCount: directionalResults.length,
		};
	}

	const counterTrendMomentum =
		(direction === "long" && regime === "trend_down") ||
		(direction === "short" && regime === "trend_up");
	if (strategyFamily === "momentum_breakout" && counterTrendMomentum) {
		return {
			...failEvaluation(
				"scalp_quant_momentum_counter_trend_blocked",
				"趋势反向不放行动量突破短打",
				{
					strategyFamily,
					regime,
					direction,
					edgeBps,
					effectiveMinEdgeBps,
				},
			),
			direction,
			strategyFamily,
			regime,
			spreadPct,
			spreadBps,
			depthNotional10Bps,
			costBps,
			edgeBps,
			fundingRate,
			nextFundingTime,
			exitProfileId,
			evidenceCount: directionalResults.length,
		};
	}

	const avgScore =
		directionalResults.reduce((sum, item) => sum + Number(item.score || 0), 0) /
		Math.max(1, directionalResults.length);
	const shortTimeframeBonus = shortCycleConfirmed ? 4 : 0;
	const spreadBonus =
		spreadBps === undefined
			? 0
			: clamp((1 - spreadBps / maxSpreadBps) * 6, 0, 6);
	const depthBonus =
		depthNotional10Bps === undefined
			? 0
			: clamp((depthNotional10Bps / minDepthNotional10Bps - 1) * 3, 0, 6);
	const momentumBonus = momentumConfirmed ? 5 : 0;
	const edgeBonus = clamp(edgeBps / Math.max(1, effectiveMinEdgeBps), 0, 6);
	const score = clamp(
		avgScore +
			shortTimeframeBonus +
			spreadBonus +
			depthBonus +
			momentumBonus +
			edgeBonus,
		0,
		100,
	);
	const grade = gradeFromScalpQuantScore(score);

	if (score < minScore) {
		return {
			passed: false,
			reasonCode: "scalp_quant_score_below_min",
			reason: `短线量化评分不足：${score.toFixed(1)} < ${minScore}`,
			score,
			grade,
			direction,
			strategyFamily,
			regime,
			evidenceCount: effectiveDirectionEvidenceCount,
			spreadPct,
			spreadBps,
			depthNotional10Bps,
			costBps,
			edgeBps,
			fundingRate,
			nextFundingTime,
			exitProfileId,
			details: {
				minScore,
				strategyFamily,
				regime,
				edgeBps,
				costBps,
				configuredMinEdgeBps: minEdgeBps,
				effectiveMinEdgeBps,
				rawDirectionalEvidenceCount: directionalResults.length,
				effectiveDirectionEvidenceCount,
				marketShortCycleConfirmed,
				fifteenMinuteStructureConfirmed,
				shortCycleConfirmed,
				shortCycleMarketConfirmation,
			},
		};
	}

	return {
		passed: true,
		reasonCode: "scalp_quant_pass",
		reason: `短线量化通过：${direction} score=${score.toFixed(1)}`,
		score,
		grade,
		direction,
		strategyFamily,
		regime,
		evidenceCount: effectiveDirectionEvidenceCount,
		spreadPct,
		spreadBps,
		depthNotional10Bps,
		costBps,
		edgeBps,
		fundingRate,
		nextFundingTime,
		exitProfileId,
		details: {
			minScore,
			maxSpreadBps,
			configuredMinEdgeBps: minEdgeBps,
			effectiveMinEdgeBps,
			edgeComponents: edge.components,
			strategyFamily,
			regime,
			costBps,
			edgeBps,
			spreadBps,
			fundingRate,
			nextFundingTime,
			exitProfileId,
			momentumConfirmed,
			aggressiveFlowConfirmed,
			shortTimeframeConfirmed: directionalShortTimeframeConfirmed,
			marketShortCycleConfirmed,
			fifteenMinuteStructureConfirmed,
			entryTimingConfirmed,
			strongPriceDirectionConfirmed,
			directionConflictResolved: hasDirectionConflict,
			shortCycleConfirmed,
			shortCycleMarketConfirmation,
			rawDirectionalEvidenceCount: directionalResults.length,
			effectiveDirectionEvidenceCount,
		},
	};
}

export function buildScalpQuantSignal(
	candidate: SignalCandidate,
	evaluation: ScalpQuantEvaluation,
): Signal | null {
	if (!evaluation.passed || !evaluation.direction) return null;
	const triggerPrice = Number(candidate.marketData?.price || 0) || undefined;
	const id = `scalp_quant_${candidate.symbol}_${candidate.timestamp}_${evaluation.direction}_${randomUUID()}`;
	return {
		id,
		symbol: candidate.symbol,
		timestamp: candidate.timestamp,
		score: evaluation.score,
		grade: evaluation.grade,
		filters: (candidate.filterResults || [])
			.filter((result) => result.matched && result.filterId)
			.map((result) => String(result.filterId)),
		marketData: candidate.marketData,
		triggerPrice,
		direction: evaluation.direction,
		metadata: {
			source: "scalp_quant",
			direction: evaluation.direction,
			riskProfile: "scalp",
			timeHorizon: "scalp",
			timeframe: "15m",
			marketDataSource: scannerMarketSource(),
			entryBarClosedAtMs: candidate.marketData?.scalpBarClosedAtMs,
			entryBarPriceChangePct: candidate.marketData?.scalpBarPriceChangePct,
			trigger_price: triggerPrice,
			strategyFamily: evaluation.strategyFamily,
			regime: evaluation.regime,
			edgeBps: evaluation.edgeBps,
			costBps: evaluation.costBps,
			spreadBps: evaluation.spreadBps,
			depthNotional10Bps: evaluation.depthNotional10Bps,
			fundingRate: evaluation.fundingRate,
			nextFundingTime: evaluation.nextFundingTime,
			exitProfileId: evaluation.exitProfileId,
			_scalpQuant: {
				route: "scalp_quant",
				reasonCode: evaluation.reasonCode,
				reason: evaluation.reason,
				score: evaluation.score,
				grade: evaluation.grade,
				evidenceCount: evaluation.evidenceCount,
				spreadPct: evaluation.spreadPct,
				spreadBps: evaluation.spreadBps,
				depthNotional10Bps: evaluation.depthNotional10Bps,
				strategyFamily: evaluation.strategyFamily,
				regime: evaluation.regime,
				costBps: evaluation.costBps,
				edgeBps: evaluation.edgeBps,
				fundingRate: evaluation.fundingRate,
				nextFundingTime: evaluation.nextFundingTime,
				exitProfileId: evaluation.exitProfileId,
				details: evaluation.details,
			},
		},
	};
}

function recordScalpQuantGate(params: {
	candidate: SignalCandidate;
	evaluation: ScalpQuantEvaluation;
	action: "pass" | "block" | "rate_limit" | "dedup";
	reasonCode?: string;
	reason?: string;
	signalId?: string;
}) {
	const reasonCode = params.reasonCode || params.evaluation.reasonCode;
	const isPreExecutionRejection =
		reasonCode === "scalp_quant_short_backoff" ||
		reasonCode === "scalp_quant_ranking_not_selected";
	if (params.action === "block") {
		const key = [
			params.candidate.symbol,
			params.evaluation.direction || "-",
			reasonCode,
			...(reasonCode === "scalp_quant_ranking_not_selected" && params.signalId
				? [params.signalId]
				: []),
		].join("|");
		const now = nowMs();
		const lastRecordedAt = gateDedupMap.get(key) || 0;
		if (lastRecordedAt > 0 && now - lastRecordedAt < SCALP_GATE_DEDUP_WINDOW_MS) {
			return;
		}
		gateDedupMap.set(key, now);
	}
	void recordScannerGateEvent({
		signalId: params.signalId || String(calibrationCaptures.get(params.candidate)?.signalId || "") || undefined,
		stage: isPreExecutionRejection ? "bridge" : "scalp_quant",
		gateId: "scalp_quant_lane",
		action: params.action,
		reasonCode,
		riskFamilies:
			params.action === "pass"
				? []
				: isPreExecutionRejection
					? ["execution_policy"]
				: reasonCode.includes("spread") || reasonCode.includes("depth")
					? ["liquidity"]
					: reasonCode.includes("rsi") || reasonCode.includes("direction")
						? ["direction_conflict"]
						: ["signal_quality"],
		originalGrade: params.evaluation.grade,
		effectiveGrade: params.evaluation.grade,
		symbol: params.candidate.symbol,
		side: params.evaluation.direction,
		score: params.evaluation.score,
		metadata: {
			marketDataSource: scannerMarketSource(),
			reason: params.reason || params.evaluation.reason,
      gateShadow:calibrationCaptures.get(params.candidate),
			evidenceCount: params.evaluation.evidenceCount,
			spreadPct: params.evaluation.spreadPct,
			spreadBps: params.evaluation.spreadBps,
			depthNotional10Bps: params.evaluation.depthNotional10Bps,
			strategyFamily: params.evaluation.strategyFamily,
			regime: params.evaluation.regime,
			edgeBps: params.evaluation.edgeBps,
			costBps: params.evaluation.costBps,
			fundingRate: params.evaluation.fundingRate,
			nextFundingTime: params.evaluation.nextFundingTime,
			exitProfileId: params.evaluation.exitProfileId,
			details: params.evaluation.details,
		},
	});
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function recordScalpQuantShadowTrade(
	candidate: SignalCandidate,
	evaluation: ScalpQuantEvaluation,
	signal: Signal,
) {
	if (evaluation.direction !== "long" && evaluation.direction !== "short")
		return;
	const price = Number(signal.triggerPrice || candidate.marketData?.price || 0);
	if (!Number.isFinite(price) || price <= 0) return;
	void simulatePaperSignal({
		symbol: candidate.symbol,
		side: evaluation.direction,
		price,
		source: "scanner:executable_candidate",
		route: "scanner:scalp_quant_candidate",
		grade: evaluation.grade,
		rankScore: evaluation.score,
		reason: evaluation.reason,
		metadata: {
			source: "scalp_quant",
			signalId: signal.id,
			riskProfile: "scalp",
			timeHorizon: "scalp",
			reasonCode: evaluation.reasonCode,
			evidenceCount: evaluation.evidenceCount,
			spreadPct: evaluation.spreadPct,
			spreadBps: evaluation.spreadBps,
			depthNotional10Bps: evaluation.depthNotional10Bps,
			strategyFamily: evaluation.strategyFamily,
			regime: evaluation.regime,
			edgeBps: evaluation.edgeBps,
			costBps: evaluation.costBps,
			fundingRate: evaluation.fundingRate,
			nextFundingTime: evaluation.nextFundingTime,
			exitProfileId: evaluation.exitProfileId,
			details: evaluation.details,
			filters: signal.filters,
			marketDataSource: scannerMarketSource(),
			entryBarClosedAtMs: candidate.marketData?.scalpBarClosedAtMs,
		},
	}).catch((error) => {
		logger.warn(
			`短线量化影子交易记录失败：${candidate.symbol} ${errorMessage(error)}`,
		);
	});
}

export function resetScalpQuantRuntimeState() {
	rankingCoordinator.reset();
	committedCooldownMap.clear();
	emittedEntryBars.clear();
	shortBackoffMap.clear();
	pendingOpenAttempts.clear();
	gateDedupMap.clear();
	testNowValue = null;
	rateWindow.start = nowMs();
	rateWindow.count = 0;
	runtimeStats.totalCandidates = 0;
	runtimeStats.passed = 0;
	runtimeStats.emitted = 0;
	runtimeStats.directOpenAttempts = 0;
	runtimeStats.orders = 0;
	runtimeStats.config = {
		minScore: DEFAULT_MIN_SCORE,
		cooldownMs: DEFAULT_COOLDOWN_MS,
		shortBackoffMs: DEFAULT_SHORT_BACKOFF_MS,
		maxPerMinute: DEFAULT_MAX_PER_MINUTE,
		topN: DEFAULT_TOP_N,
		rankingWindowMs: 5_000,
		executionMode: "shadow",
		aggressiveDirectExplorationEnabled: false,
	};
	runtimeStats.blocked = 0;
	runtimeStats.blockedByReason = {};
	runtimeStats.recentSignals = [];
}

export function recordScalpQuantDirectOpenResult(
	result: ScalpQuantOpenOutcome,
): void;
/** @deprecated 中文说明：仅保留旧调用的编译兼容，生产 Bridge 禁止使用无身份结果。 */
export function recordScalpQuantDirectOpenResult(opened: boolean): void;
export function recordScalpQuantDirectOpenResult(
	result: ScalpQuantOpenOutcome | boolean,
): void {
	if (typeof result === "boolean") {
		runtimeStats.directOpenAttempts += 1;
		if (result) runtimeStats.orders += 1;
		return;
	}
	const key = `${result.symbol}|${result.direction}`;
	if (pendingOpenAttempts.get(key) !== result.signalId) return;

	pendingOpenAttempts.delete(key);
	if (result.outcome === "forwarded") {
		emittedEntryBars.delete(key);
		shortBackoffMap.set(key, nowMs());
		return;
	}
	if (result.outcome !== "llm_opened") {
		runtimeStats.directOpenAttempts += 1;
	}
	if (result.outcome === "opened" || result.outcome === "llm_opened") {
		runtimeStats.orders += 1;
		committedCooldownMap.set(key, nowMs());
		shortBackoffMap.delete(key);
		void recordScannerGateEvent({
			signalId: result.signalId,
			stage: "bridge",
			gateId: "scalp_quant_open_outcome",
			action: "pass",
			reasonCode: "scalp_quant_open_committed_cooldown",
			riskFamilies: ["execution_policy"],
			symbol: result.symbol,
			side: result.direction,
			metadata: {
				outcome: result.outcome,
				sourceReasonCode: result.reasonCode,
			},
		});
		return;
	}
	shortBackoffMap.set(key, nowMs());
	emittedEntryBars.delete(key); // 已明确拒绝的尝试可按短退避重评，不能重放未知成交。
}

function advanceScalpQuantTestClock(deltaMs: number): number {
	const delta = Number(deltaMs);
	testNowValue =
		(testNowValue ?? Date.now()) + (Number.isFinite(delta) ? delta : 0);
	return testNowValue;
}

export const __scalpQuantLaneTesting = {
	flushRankingWindow: () => rankingCoordinator.flushNow(),
	getPendingRankingCount: () => rankingCoordinator.getPendingCount(),
	advanceNow: (deltaMs: number) => advanceScalpQuantTestClock(deltaMs),
	clearCooldowns: () => {
		committedCooldownMap.clear();
		shortBackoffMap.clear();
	},
};

export function getScalpQuantRuntimeStats(): ScalpQuantRuntimeStats {
	return {
		...runtimeStats,
		config: { ...runtimeStats.config },
		blockedByReason: { ...runtimeStats.blockedByReason },
		recentSignals: runtimeStats.recentSignals.slice(),
	};
}

interface ScalpQuantExplorationOutcome {
	evaluation?: ScalpQuantEvaluation;
	attempt: Record<string, unknown>;
	attemptKey:
		| "paperExplorationAttempt"
		| "aggressiveDirectExplorationAttempt";
}

function buildExplorationEvaluation(
	candidate: SignalCandidate,
	strictEvaluation: ScalpQuantEvaluation,
	config: ScalpQuantConfigLike,
	executionMode: ScalpQuantExecutionMode,
): ScalpQuantExplorationOutcome | undefined {
	const paperExploration = executionMode === "paper";
	const aggressiveDirectExploration =
		executionMode === "direct" &&
		normalizeBool(config.aggressiveDirectExplorationEnabled);
	if (!paperExploration && !aggressiveDirectExploration) return undefined;
	const relaxableDirectReasons = new Set([
		"scalp_quant_insufficient_direction_evidence",
		"scalp_quant_spread_too_wide",
		"scalp_quant_edge_too_low",
		"scalp_quant_score_below_min",
		"scalp_quant_strategy_family_disabled",
	]);
	if (
		paperExploration &&
		strictEvaluation.reasonCode !== "scalp_quant_insufficient_direction_evidence"
	) {
		return undefined;
	}
	if (
		aggressiveDirectExploration &&
		!relaxableDirectReasons.has(strictEvaluation.reasonCode)
	)
		return undefined;
	const effectiveEvidenceCount =
		toNumber(strictEvaluation.details.effectiveEvidenceCount) ??
		strictEvaluation.evidenceCount;
	if (
		strictEvaluation.reasonCode ===
			"scalp_quant_insufficient_direction_evidence" &&
		effectiveEvidenceCount !== 1
	)
		return undefined;

	const configuredMinScore = normalizePositiveNumber(
		config.minScore,
		DEFAULT_MIN_SCORE,
	);
	const explorationMinScore = paperExploration
		? Math.min(configuredMinScore, PAPER_EXPLORATION_MIN_SCORE)
		: Math.min(configuredMinScore, AGGRESSIVE_DIRECT_EXPLORATION_MIN_SCORE);
	const explorationFamilies = normalizeStrategyFamilies(config.strategyFamilies);
	if (aggressiveDirectExploration) explorationFamilies.add("range_reversion");
	const relaxed = evaluateScalpQuantCandidate(candidate, {
		...config,
		minDirectionEvidence:
			strictEvaluation.reasonCode ===
			"scalp_quant_insufficient_direction_evidence"
				? 1
				: config.minDirectionEvidence,
		allowStrongPriceDirectionEvidence: aggressiveDirectExploration,
		minScore: explorationMinScore,
		maxSpreadBps: aggressiveDirectExploration
			? Math.max(
					normalizeMaxSpreadBps(config),
					AGGRESSIVE_DIRECT_EXPLORATION_MAX_SPREAD_BPS,
				)
			: config.maxSpreadBps,
		minEdgeBps: aggressiveDirectExploration
			? Math.min(
					normalizePositiveNumber(config.minEdgeBps, DEFAULT_MIN_EDGE_BPS),
					AGGRESSIVE_DIRECT_EXPLORATION_MIN_EDGE_BPS,
				)
			: config.minEdgeBps,
		strategyFamilies: Array.from(explorationFamilies),
	});
	const attempt = {
		attempted: true,
		mode: executionMode,
		passed: relaxed.passed,
		reasonCode: relaxed.reasonCode,
		reason: relaxed.reason,
		score: relaxed.score,
		grade: relaxed.grade,
		configuredMinScore,
		explorationMinScore,
		aggressiveDirectExploration,
		explorationMaxSpreadBps: aggressiveDirectExploration
			? AGGRESSIVE_DIRECT_EXPLORATION_MAX_SPREAD_BPS
			: normalizeMaxSpreadBps(config),
		explorationMinEdgeBps: aggressiveDirectExploration
			? AGGRESSIVE_DIRECT_EXPLORATION_MIN_EDGE_BPS
			: normalizePositiveNumber(config.minEdgeBps, DEFAULT_MIN_EDGE_BPS),
		strictReasonCode: strictEvaluation.reasonCode,
		strictEffectiveEvidenceCount: effectiveEvidenceCount,
		details: relaxed.details,
	};
	const attemptKey = paperExploration
		? "paperExplorationAttempt"
		: "aggressiveDirectExplorationAttempt";
	if (!relaxed.passed) return { attempt, attemptKey };

	if (aggressiveDirectExploration && relaxed.score < explorationMinScore) {
		return {
			attempt: {
				...attempt,
				passed: false,
				reasonCode: "scalp_quant_aggressive_direct_score_below_min",
				reason: `进攻直开探索评分不足：${relaxed.score.toFixed(1)} < ${explorationMinScore}`,
			},
			attemptKey,
		};
	}

	return {
		attemptKey,
		attempt,
		evaluation: {
			...relaxed,
			reasonCode: paperExploration
				? "scalp_quant_paper_exploration"
				: "scalp_quant_aggressive_direct_exploration",
			reason: paperExploration
				? `paper 探索样本：严格门槛因方向证据不足拦截，采样门槛 score=${relaxed.score.toFixed(1)}`
				: `测试网受控直开探索：严格门槛 ${strictEvaluation.reasonCode}，采样门槛 score=${relaxed.score.toFixed(1)}`,
			details: {
				...relaxed.details,
				...(paperExploration
					? {
							paperExploration: true,
							paperExplorationAttempt: attempt,
						}
					: {
							aggressiveDirectExploration: true,
							aggressiveDirectExplorationAttempt: attempt,
						}),
				strictReasonCode: strictEvaluation.reasonCode,
				strictReason: strictEvaluation.reason,
				strictMinDirectionEvidence:
					strictEvaluation.details.minDirectionEvidence,
				strictEffectiveEvidenceCount: effectiveEvidenceCount,
				strictConfiguredMinScore: configuredMinScore,
				explorationMinScore,
				strictShortCycleMarketConfirmation:
					strictEvaluation.details.shortCycleMarketConfirmation,
			},
		},
	};
}

function blockRankedScalpQuantCandidate(
	payload: ScalpQuantRankPayload,
	params: {
		action: "block" | "rate_limit" | "dedup";
		reasonCode: string;
		reason: string;
		signalId?: string;
	},
): void {
	payload.processResult.blocked += 1;
	bumpBlocked(params.reasonCode);
	recordScalpQuantGate({
		candidate: payload.candidate,
		evaluation: payload.evaluation,
		action: params.action,
		reasonCode: params.reasonCode,
		reason: params.reason,
		signalId: params.signalId,
	});
}

function emitRankedScalpQuantCandidate(payload: ScalpQuantRankPayload): void {
	const { candidate, evaluation } = payload;
  const signal = buildScalpQuantSignal(candidate, evaluation);
  if (!signal) return;
	const now = nowMs();
  const policy=symbolSideCooldownPolicy;
  const unified=policy.mode==='unified';
  const cooldownCandidate=signal.direction ? {id:signal.id,symbol:signal.symbol,side:signal.direction,score:signal.score,grade:signal.grade} : undefined;
  // Later rate/backoff/bar gates can still drop the signal, so the window starts only once it is emitted.
  const comparison=policy.mode!=='legacy' && cooldownCandidate ? shadowSymbolSideCooldown.assess(cooldownCandidate,now,policy.cooldownMs,policy.minScoreDelta,false) : undefined;
  const commitCooldown=()=>{if(comparison?.eligible && cooldownCandidate) shadowSymbolSideCooldown.commit(cooldownCandidate,now);};
  const capture={signalId:signal.id,price:candidate.marketData.price,observedAt:candidate.timestamp,source:candidate.marketData.priceSource,
    rules:comparison?{unifiedCooldown:comparison}:{}};
  if(comparison) calibrationCaptures.set(candidate,capture);
  signal.metadata.gateShadow=capture;
  signal.metadata.unifiedCooldownAdmission=unified && comparison?.eligible===true;
  if(unified && !comparison?.eligible) {
    blockRankedScalpQuantCandidate(payload,{action:'dedup',reasonCode:'symbol_side_cooldown',reason:'统一同币同向冷却',signalId:signal.id});return;
  }
	if (now - rateWindow.start >= 60_000) {
		rateWindow.start = now;
		rateWindow.count = 0;
	}
	const key = `${candidate.symbol}|${evaluation.direction}`;
	const committedAt = committedCooldownMap.get(key) || 0;
  if(comparison) Object.assign(comparison,{legacyEligible:!(committedAt>0 && now-committedAt<payload.cooldownMs)});
	if (!unified && committedAt > 0 && now - committedAt < payload.cooldownMs) {
		// Shadow counterfactual: only the legacy cooldown blocked a candidate the unified window would admit.
		commitCooldown();
		blockRankedScalpQuantCandidate(payload, {
			action: "dedup",
			reasonCode: "scalp_quant_cooldown",
			reason: "短线量化同币同向完整冷却中",
		});
		return;
	}
	const backedOffAt = shortBackoffMap.get(key) || 0;
	if (backedOffAt > 0 && now - backedOffAt < payload.shortBackoffMs) {
		blockRankedScalpQuantCandidate(payload, {
			action: "dedup",
			reasonCode: "scalp_quant_short_backoff",
			reason: "短线量化下游拒绝后的短退避中",
		});
		return;
	}
	if (
		payload.executionMode === "direct" &&
		pendingOpenAttempts.has(key)
	) {
		blockRankedScalpQuantCandidate(payload, {
			action: "dedup",
			reasonCode: "scalp_quant_open_attempt_pending",
			reason: "同币同向已有未完成的直开尝试",
		});
		return;
	}
	if (rateWindow.count >= payload.maxPerMinute) {
		blockRankedScalpQuantCandidate(payload, {
			action: "rate_limit",
			reasonCode: "scalp_quant_rate_limited",
			reason: `短线量化每分钟上限 ${payload.maxPerMinute} 已触达`,
		});
		return;
	}

	const entryBar = Number(candidate.marketData?.scalpBarClosedAtMs);
	if (!hasFreshScalpEntryBar(candidate, now) || emittedEntryBars.get(key) === entryBar) {
		blockRankedScalpQuantCandidate(payload, { action: "dedup",
			reasonCode: hasFreshScalpEntryBar(candidate, now) ? "scalp_quant_entry_bar_duplicate" : "scalp_quant_closed_bar_missing",
			reason: "已收盘15m入场信号过期、缺失或同币同向本根已发射" });
		return;
	}
	recordScalpQuantGate({
		candidate,
		evaluation,
		action: "pass",
		reasonCode: "scalp_quant_ranking_selected",
		reason: "短线量化跨批次排序入选",
		signalId: signal.id,
	});
	rateWindow.count += 1;
	for (const [oldKey, oldBar] of emittedEntryBars) {
		if (oldBar < now - SCALP_BAR_MS) emittedEntryBars.delete(oldKey);
	}
	emittedEntryBars.set(key, entryBar);
	commitCooldown();
	if (payload.executionMode === "direct") {
		pendingOpenAttempts.set(key, signal.id);
	}
	runtimeStats.emitted += 1;
	payload.processResult.emitted += 1;
	runtimeStats.recentSignals.unshift({
		id: signal.id,
		symbol: signal.symbol,
		direction: signal.direction,
		score: signal.score,
		grade: signal.grade,
		reasonCode: evaluation.reasonCode,
		createdAt: new Date(now).toISOString(),
	});
	runtimeStats.recentSignals.splice(30);
	recordScalpQuantGate({
		candidate,
		evaluation,
		action: "pass",
		reasonCode: "scalp_quant_signal_emitted",
		reason: "短线量化入选直开候选",
		signalId: signal.id,
	});
	if (payload.executionMode !== "shadow") {
		recordScalpQuantShadowTrade(candidate, evaluation, signal);
	}
	scannerEventBus.emit("scanner:scalp_quant_signal", signal);
}

function flushScalpQuantRanking(params: {
	selected: ScalpQuantRankingItem<ScalpQuantRankPayload>[];
	rejected: ScalpQuantRankingItem<ScalpQuantRankPayload>[];
}): void {
	for (const item of params.rejected) {
		blockRankedScalpQuantCandidate(item.payload, {
			action: "block",
			reasonCode: "scalp_quant_ranking_not_selected",
			reason: "短线量化排序窗口未入选",
			signalId: item.id,
		});
	}
	for (const item of params.selected) {
		emitRankedScalpQuantCandidate(item.payload);
	}
}

export function processScalpQuantCandidates(
	candidates: SignalCandidate[],
	config: ScalpQuantConfigLike = {},
): ScalpQuantProcessResult {
	const topN = normalizePositiveInt(config.topN, DEFAULT_TOP_N);
	const cooldownMs = normalizePositiveInt(
		config.cooldownMs,
		DEFAULT_COOLDOWN_MS,
	);
	const shortBackoffMs = normalizePositiveInt(
		config.shortBackoffMs,
		DEFAULT_SHORT_BACKOFF_MS,
	);
	const maxPerMinute = normalizePositiveInt(
		config.maxPerMinute,
		DEFAULT_MAX_PER_MINUTE,
	);
	const rankingWindowMs = normalizePositiveInt(config.rankingWindowMs, 5_000);
	const executionMode = normalizeScalpQuantExecutionMode(config.executionMode);
	runtimeStats.config = {
		minScore: normalizePositiveNumber(config.minScore, DEFAULT_MIN_SCORE),
		cooldownMs,
		shortBackoffMs,
		maxPerMinute,
		topN,
		rankingWindowMs,
		executionMode,
		aggressiveDirectExplorationEnabled: normalizeBool(
			config.aggressiveDirectExplorationEnabled,
		),
	};
	if (
		config.enabled === false ||
		!Array.isArray(candidates) ||
		candidates.length === 0
	) {
		return { evaluated: 0, passed: 0, emitted: 0, blocked: 0 };
	}

	const evaluated = candidates.map((candidate) => {
		if (!hasFreshScalpEntryBar(candidate, nowMs())) {
			const evaluation = failEvaluation("scalp_quant_closed_bar_missing", "缺少新鲜的已收盘15m K线，等待数据后重评");
			recordScalpDiagnostic(candidate, config, evaluation);
			return { candidate, evaluation };
		}
		const strictEvaluation = evaluateScalpQuantCandidate(candidate, config);
		recordScalpDiagnostic(candidate, config, strictEvaluation);
		const explorationOutcome = buildExplorationEvaluation(
			candidate,
			strictEvaluation,
			config,
			executionMode,
		);
		return {
			candidate,
			evaluation:
				explorationOutcome?.evaluation ||
				(explorationOutcome?.attempt
					? {
							...strictEvaluation,
							details: {
								...strictEvaluation.details,
								[explorationOutcome.attemptKey]:
									explorationOutcome.attempt,
							},
						}
					: strictEvaluation),
		};
	});
	const passed = evaluated.filter((item) => item.evaluation.passed);
	const processResult: ScalpQuantProcessResult = {
		evaluated: evaluated.length,
		passed: passed.length,
		emitted: 0,
		blocked: 0,
	};

	for (const item of evaluated) {
		runtimeStats.totalCandidates += 1;
		if (!item.evaluation.passed) {
			processResult.blocked += 1;
			bumpBlocked(item.evaluation.reasonCode);
			recordScalpQuantGate({
				candidate: item.candidate,
				evaluation: item.evaluation,
				action: "block",
			});
			continue;
		}
		runtimeStats.passed += 1;
		recordScalpQuantGate({
			candidate: item.candidate,
			evaluation: item.evaluation,
			action: "pass",
		});
	}

	if (passed.length > 0) {
		const queuedAt = nowMs();
		const rankItems = passed.map(
			(item): ScalpQuantRankingItem<ScalpQuantRankPayload> => ({
				id: `scalp_quant_rank_${randomUUID()}`,
				symbol: item.candidate.symbol,
				direction: item.evaluation.direction as "long" | "short",
				score: item.evaluation.score,
				grade: item.evaluation.grade,
				edgeBps: item.evaluation.edgeBps,
				spreadBps: item.evaluation.spreadBps,
				queuedAt,
				payload: {
					candidate: item.candidate,
					evaluation: item.evaluation,
					executionMode,
					cooldownMs,
					shortBackoffMs,
					maxPerMinute,
					processResult,
				},
			}),
		);
		rankingCoordinator.enqueue(rankItems, {
			windowMs: rankingWindowMs,
			topN,
			onFlush: flushScalpQuantRanking,
		});
	}

	return processResult;
}
