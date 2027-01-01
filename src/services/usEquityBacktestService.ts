import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
	type IExchangeClient,
	createExchangeClient,
	createExchangeClientForExecutionMode,
} from "./exchangeClient";
import {
	type UsEquityPreMarketGateMode,
	type UsEquityQuantStrategyId,
	type UsEquityWeekendGuardMode,
	DEFAULT_RESTING_MAX_CONCURRENT,
	getTokenizedStockContractSettings,
	getUsEquitySector,
	normalizeTokenizedStockContract,
	parseEnabledQuantStrategies,
	parsePreMarketGateMode,
	resolveThreeEngineMarginCaps,
} from "./tokenizedStockContractConfig";
import {
	type UsEquityPreMarketFeaturePoint,
	type UsEquityPreMarketGateDecision,
	checkUsEquityPreMarketSymbolEntry,
	evaluateUsEquityPreMarketQuantGate,
	mergeUsEquityPreMarketGate,
} from "./usEquityPreMarketGate";
import {
	classifyTokenizedStockSession,
	getSessionRiskProfile,
	getUsEquityEasternDayKey,
	isUsEquityIntradayCloseWindow,
	isUsEquityOrbRangeWindow,
	isUsEquityPreWeekendWindow,
} from "./tokenizedStockContractSession";
import {
	type NormalizedEquityCandle,
	evaluateUsEquityQuantSignals,
	filterEquityCandlesBySession,
	normalizeEquityCandles,
} from "./usEquityQuantEngine";
import {
	type ExternalUsEquitySma200Map,
	type RthDailyBar,
	US_EQUITY_CROSS_PROXY_MIN_COOLDOWN_MINUTES,
	US_EQUITY_CRYPTO_PROXY_BASES,
	US_EQUITY_IBS_CORE_BASES,
	buildCrossSectionalQuantSignal,
	buildRthDailyBarsFromCandles,
	computeCausalBtcResidualZScore,
	computeCrossSectionalMomentumPlan,
	evaluateCryptoProxyZScoreExit,
	evaluateCryptoProxyZScoreSignal,
	evaluateIbsRsi2DailySignal,
	evaluateIbsRsi2Exit,
	loadExternalUsEquitySma200Map,
	resolveThreeEngineTargetNotional,
} from "./usEquityThreeEngines";
import { XSEC_RANKS_PER_SIDE, xsecBatch } from "./xsecExecution";

export type UsEquityBacktestExecutionStyle = "market" | "gtx";

export interface UsEquityBacktestInput {
	symbols?: string[];
	days?: number;
	budgetUsdt?: number;
	riskPercent?: number;
	maxLeverage?: number;
	stopAtrMult?: number;
	takeProfitRMultiple?: number;
	breakevenRMultiple?: number;
	maxHoldingHours?: number;
	maxConcurrentPositions?: number;
	restingMaxConcurrent?: number;
	maxSectorPositions?: number;
	folds?: number;
	executionStyle?: UsEquityBacktestExecutionStyle;
	gtxTtlMinutes?: number;
	require4hAlignment?: boolean;
	postSlCooldownMinutes?: number;
	enabledStrategies?: UsEquityQuantStrategyId[];
	weekendGuardMode?: UsEquityWeekendGuardMode;
	preMarketGateMode?: UsEquityPreMarketGateMode;
	allowOvernightEntries?: boolean;
	feeBpsPerSide?: number;
	slippageBpsPerSide?: number;
	fundingBpsPer8h?: number;
	label?: string;
	disableCache?: boolean;
	enableCache?: boolean;
	client?: Pick<IExchangeClient, "getFuturesCandles">;
}

export interface UsEquityBacktestTrade {
	symbol: string;
	sector: string;
	strategy: UsEquityQuantStrategyId;
	side: "long" | "short";
	executionStyle: UsEquityBacktestExecutionStyle;
	entryTime: string;
	exitTime: string;
	entryPrice: number;
	exitPrice: number;
	stopLoss: number;
	takeProfit: number;
	marginUsdt: number;
	notionalUsdt: number;
	grossPnlUsdt: number;
	feeUsdt: number;
	fundingUsdt?: number;
	netPnlUsdt: number;
	rMultiple: number;
	holdingHours: number;
	foldIndex: number;
	exitReason:
		| "stop_loss"
		| "breakeven_stop"
		| "take_profit"
		| "signal_exit"
		| "max_holding"
		| "weekend_guard"
		| "intraday_eod"
		| "end_of_test";
}

export interface UsEquityBacktestGroupMetric {
	key: string;
	label: string;
	trades: number;
	wins: number;
	winRatePct: number;
	netPnlUsdt: number;
	profitFactor: number;
	avgR: number;
}

export interface UsEquityBacktestFoldStat {
	fold: number;
	startAt: string;
	endAt: string;
	spyReturnPct: number;
	qqqReturnPct: number;
	marketRegime: "bull" | "range" | "bear";
	trades: number;
	wins: number;
	winRatePct: number;
	netPnlUsdt: number;
	profitFactor: number;
}

export interface UsEquityBacktestParams {
	symbols: string[];
	days: number;
	budgetUsdt: number;
	riskPercent: number;
	maxLeverage: number;
	stopAtrMult: number;
	takeProfitRMultiple: number;
	breakevenRMultiple: number;
	maxHoldingHours: number;
	maxConcurrentPositions: number;
	restingMaxConcurrent?: number;
	maxSectorPositions: number;
	folds: number;
	executionStyle: UsEquityBacktestExecutionStyle;
	gtxTtlMinutes: number;
	require4hAlignment: boolean;
	postSlCooldownMinutes: number;
	enabledStrategies: UsEquityQuantStrategyId[];
	weekendGuardMode: UsEquityWeekendGuardMode;
	preMarketGateMode: UsEquityPreMarketGateMode;
	allowOvernightEntries: boolean;
	feeBpsPerSide: number;
	slippageBpsPerSide: number;
	fundingBpsPer8h: number;
	label: string;
}

export interface UsEquityBacktestResult {
	id: string;
	generatedAt: string;
	durationMs: number;
	params: UsEquityBacktestParams;
	dataWindow: {
		startAt: string;
		endAt: string;
		interval: "15m" | "1h";
		spyReturnPct: number;
		qqqReturnPct: number;
		cachedSymbols: number;
		fetchedSymbols: number;
	};
	summary: {
		initialEquity: number;
		finalEquity: number;
		totalTrades: number;
		wins: number;
		losses: number;
		winRatePct: number;
		profitFactor: number;
		netPnlUsdt: number;
		returnPct: number;
		maxDrawdownUsdt: number;
		maxDrawdownPct: number;
		maxConsecutiveLosses: number;
		calmarRatio: number;
		positiveFolds: number;
		totalFolds: number;
		avgWinUsdt: number;
		avgLossUsdt: number;
		longTrades: number;
		longPnlUsdt: number;
		shortTrades: number;
		shortPnlUsdt: number;
		totalFeesUsdt: number;
		totalFundingUsdt?: number;
		avgHoldingHours: number;
		expectancyR: number;
		barsEvaluated: number;
		gtxIndeterminate?: number;
		gtxPlaced: number;
		gtxFilled: number;
		gtxFillRatePct: number;
		preMarketBlockedCount?: number;
		preMarketScaledCount?: number;
	};
	folds: UsEquityBacktestFoldStat[];
	byStrategy: UsEquityBacktestGroupMetric[];
	bySymbol: UsEquityBacktestGroupMetric[];
	bySector: UsEquityBacktestGroupMetric[];
	equityCurve: Array<{ time: string; t: number; equity: number; drawdownPct: number }>;
	trades: UsEquityBacktestTrade[];
	/** 全量成交（仅内存中供严谨度检验 / PSR / 导出使用，落库前剥离避免体积膨胀） */
	allTrades?: UsEquityBacktestTrade[];
	warnings: string[];
}

const CACHE_DIR = path.resolve(process.cwd(), ".voltagent", "us-equity-lab-cache");
const MAKER_FEE_BPS = 2;

function clamp(v: number, min: number, max: number): number {
	if (!Number.isFinite(v)) return min;
	return Math.max(min, Math.min(max, v));
}

type BenchmarkTrend = "bullish" | "bearish" | "neutral" | "unknown";

interface BenchmarkTrendPoint {
	t: number;
	trend: BenchmarkTrend;
}

function buildBenchmarkTrendSeries(bars: NormalizedEquityCandle[]): BenchmarkTrendPoint[] {
	if (bars.length < 50) return [];
	const k20 = 2 / 21;
	const k50 = 2 / 51;
	let e20 = bars.slice(0, 20).reduce((s, b) => s + b.c, 0) / 20;
	for (let i = 20; i < 50; i++) e20 = bars[i].c * k20 + e20 * (1 - k20);
	let e50 = bars.slice(0, 50).reduce((s, b) => s + b.c, 0) / 50;

	const out: BenchmarkTrendPoint[] = [];
	const classify = (last: number): BenchmarkTrend => {
		const gap = (e20 - e50) / e50;
		if (gap > 0.002 && last >= e20) return "bullish";
		if (gap < -0.002 && last <= e20) return "bearish";
		return "neutral";
	};
	out.push({ t: bars[49].t, trend: classify(bars[49].c) });
	for (let i = 50; i < bars.length; i++) {
		const c = bars[i].c;
		e20 = c * k20 + e20 * (1 - k20);
		e50 = c * k50 + e50 * (1 - k50);
		out.push({ t: bars[i].t, trend: classify(c) });
	}
	return out;
}

function computeReturnInWindow(bars: NormalizedEquityCandle[], startMs: number, endMs: number): number {
	let first: number | null = null;
	let last: number | null = null;
	for (const b of bars) {
		if (b.t < startMs) continue;
		if (b.t > endMs) break;
		if (first === null) first = b.o;
		last = b.c;
	}
	if (first && last && first > 0) {
		return Number((((last - first) / first) * 100).toFixed(2));
	}
	return 0;
}

interface PreMarketSeriesPoint extends UsEquityPreMarketFeaturePoint {
	t: number;
}

function buildPreMarketFeatureSeries(bars: NormalizedEquityCandle[]): PreMarketSeriesPoint[] {
	if (bars.length < 50) return [];
	const k120 = 2 / 121;
	const k50 = 2 / 51;
	let e50 = bars.slice(0, 50).reduce((s, b) => s + b.c, 0) / 50;
	let e120 = bars.length >= 120 ? bars.slice(0, 120).reduce((s, b) => s + b.c, 0) / 120 : e50;
	const trArr: number[] = new Array(bars.length).fill(0);
	for (let i = 1; i < bars.length; i++) {
		trArr[i] = Math.max(
			bars[i].h - bars[i].l,
			Math.abs(bars[i].h - bars[i - 1].c),
			Math.abs(bars[i].l - bars[i - 1].c),
		);
	}
	let trWinSum = 0;
	for (let i = 1; i < Math.min(21, bars.length); i++) trWinSum += trArr[i];
	const out: PreMarketSeriesPoint[] = [];
	for (let i = 50; i < bars.length; i++) {
		const c = bars[i].c;
		e50 = c * k50 + e50 * (1 - k50);
		if (i === 120) {
			e120 = bars.slice(0, 120).reduce((s, b) => s + b.c, 0) / 120;
		} else if (i > 120) {
			e120 = c * k120 + e120 * (1 - k120);
		}
		// rolling 20h true range sum
		let atrPct20h = 0;
		if (i >= 20) {
			let s = 0;
			for (let j = i - 19; j <= i; j++) s += trArr[j];
			atrPct20h = c > 0 ? s / 20 / c : 0;
		} else if (i > 0) {
			atrPct20h = c > 0 ? trWinSum / i / c : 0;
		}
		const refC = i >= 120 ? bars[i - 120].c : bars[0].c;
		const ret5d = refC > 0 ? (c - refC) / refC : 0;
		out.push({
			t: bars[i].t,
			close: c,
			ema120: i >= 120 ? e120 : e50,
			ret5d,
			atrPct20h,
		});
	}
	return out;
}

const yieldToEventLoop = () => new Promise<void>((resolve) => setImmediate(resolve));

function readCachedCandles(contract: string, interval: "15m" | "1h"): NormalizedEquityCandle[] {
	try {
		const file = path.join(CACHE_DIR, `${contract.replace(/[^A-Z0-9_]/gi, "")}_${interval}.json`);
		if (!fs.existsSync(file)) return [];
		const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
		if (!Array.isArray(parsed)) return [];
		return normalizeEquityCandles(parsed);
	} catch {
		return [];
	}
}

function writeCachedCandles(
	contract: string,
	interval: "15m" | "1h",
	bars: NormalizedEquityCandle[],
): void {
	try {
		fs.mkdirSync(CACHE_DIR, { recursive: true });
		const file = path.join(CACHE_DIR, `${contract.replace(/[^A-Z0-9_]/gi, "")}_${interval}.json`);
		const maxStore = interval === "15m" ? 18_500 : 5_000;
		const trimmed = bars.length > maxStore ? bars.slice(-maxStore) : bars;
		fs.writeFileSync(file, JSON.stringify(trimmed), "utf8");
	} catch {
		// Disk cache is best-effort
	}
}

async function fetchPaginatedCandles(
	client: Pick<IExchangeClient, "getFuturesCandles">,
	contract: string,
	interval: "15m" | "1h",
	targetBars: number,
	useDiskCache: boolean,
): Promise<{ bars: NormalizedEquityCandle[]; fromCache: boolean }> {
	const barMs = interval === "15m" ? 900_000 : 3_600_000;
	const nowMs = Date.now();
	const desiredStartMs = nowMs - targetBars * barMs;
	const byTime = new Map<number, NormalizedEquityCandle>();

	let cached: NormalizedEquityCandle[] = [];
	if (useDiskCache) {
		cached = readCachedCandles(contract, interval).filter(b => b.t + barMs <= nowMs);
		for (const b of cached) byTime.set(b.t, b);
	}

	const cacheCoversHead = cached.length > 0 && cached[0].t <= desiredStartMs + barMs * 4;
	const cacheCoversTail =
		cached.length > 0 && nowMs - cached[cached.length - 1].t <= barMs * 2;
	if (useDiskCache && cacheCoversHead && cacheCoversTail && byTime.size >= targetBars * 0.85) {
		return { bars: cached, fromCache: true };
	}

	const pageSize = 1000;
	const maxPages = Math.min(20, Math.max(1, Math.ceil(targetBars / pageSize) + 1));

	// 1. Fetch tail (latest bars up to now)
	let fetchedAny = false;
	if (!cacheCoversTail) {
		let endTime: number | undefined;
		let prevEarliest = Number.POSITIVE_INFINITY;
		const stopAtMs = cached.length ? cached[cached.length - 1].t : desiredStartMs;
		for (let page = 0; page < maxPages; page++) {
			const raw = await client
				.getFuturesCandles(contract, interval, pageSize, 2, endTime ? { endTime } : undefined)
				.catch(() => []);
			const normalized = normalizeEquityCandles(raw);
			if (!normalized.length) break;
			fetchedAny = true;
			for (const b of normalized) if (b.t + barMs <= nowMs) byTime.set(b.t, b);
			const earliest = normalized[0].t;
			if (!(earliest < prevEarliest)) break;
			prevEarliest = earliest;
			if (earliest <= stopAtMs || byTime.size >= targetBars + 100 || normalized.length < 500) break;
			endTime = earliest - 1;
			await yieldToEventLoop();
		}
	}

	// 2. Backfill head if cache didn't reach far enough into the past
	if (!cacheCoversHead && byTime.size < targetBars) {
		let sorted = [...byTime.values()].sort((a, b) => a.t - b.t);
		let endTime = sorted.length ? sorted[0].t - 1 : undefined;
		let prevEarliest = sorted.length ? sorted[0].t : Number.POSITIVE_INFINITY;
		for (let page = 0; page < maxPages; page++) {
			if (byTime.size >= targetBars + 50) break;
			const raw = await client
				.getFuturesCandles(contract, interval, pageSize, 2, endTime ? { endTime } : undefined)
				.catch(() => []);
			const normalized = normalizeEquityCandles(raw);
			if (!normalized.length) break;
			fetchedAny = true;
			for (const b of normalized) if (b.t + barMs <= nowMs) byTime.set(b.t, b);
			const earliest = normalized[0].t;
			if (!(earliest < prevEarliest)) break;
			prevEarliest = earliest;
			if (earliest <= desiredStartMs || normalized.length < 500) break;
			endTime = earliest - 1;
			await yieldToEventLoop();
		}
	}

	const merged = [...byTime.values()].sort((a, b) => a.t - b.t);
	if (useDiskCache && fetchedAny && merged.length > 0) {
		writeCachedCandles(contract, interval, merged);
	}
	return { bars: merged, fromCache: !fetchedAny && cached.length > 0 };
}

function summarizeGroups(
	trades: UsEquityBacktestTrade[],
	keyFn: (tr: UsEquityBacktestTrade) => { key: string; label: string },
): UsEquityBacktestGroupMetric[] {
	const map = new Map<string, { label: string; rows: UsEquityBacktestTrade[] }>();
	for (const tr of trades) {
		const { key, label } = keyFn(tr);
		const entry = map.get(key) || { label, rows: [] };
		entry.rows.push(tr);
		map.set(key, entry);
	}
	return [...map.entries()]
		.map(([key, { label, rows }]) => {
			const wins = rows.filter((r) => r.netPnlUsdt > 0).length;
			const grossWin = rows.filter((r) => r.netPnlUsdt > 0).reduce((s, r) => s + r.netPnlUsdt, 0);
			const grossLoss = Math.abs(
				rows.filter((r) => r.netPnlUsdt < 0).reduce((s, r) => s + r.netPnlUsdt, 0),
			);
			const netPnl = rows.reduce((s, r) => s + r.netPnlUsdt, 0);
			const avgR = rows.reduce((s, r) => s + r.rMultiple, 0) / Math.max(1, rows.length);
			return {
				key,
				label,
				trades: rows.length,
				wins,
				winRatePct: Number(((wins / Math.max(1, rows.length)) * 100).toFixed(1)),
				netPnlUsdt: Number(netPnl.toFixed(2)),
				profitFactor:
					grossLoss > 0
						? Number((grossWin / grossLoss).toFixed(2))
						: grossWin > 0
							? 99
							: 0,
				avgR: Number(avgR.toFixed(2)),
			};
		})
		.sort((a, b) => b.netPnlUsdt - a.netPnlUsdt);
}

export function validateUsEquityBacktestInput(
	input: UsEquityBacktestInput = {},
	defaults?: {
		watchlist?: string[];
		budgetUsdt?: number;
		riskPercent?: number;
		maxLeverage?: number;
		stopAtrMult?: number;
		takeProfitRMultiple?: number;
		breakevenRMultiple?: number;
		maxHoldingHours?: number;
		maxConcurrentPositions?: number;
		restingMaxConcurrent?: number;
		maxSectorPositions?: number;
		enabledStrategies?: UsEquityQuantStrategyId[];
		weekendGuardMode?: UsEquityWeekendGuardMode;
		preMarketGateMode?: UsEquityPreMarketGateMode;
		allowOvernightEntries?: boolean;
	},
): UsEquityBacktestParams {
	const rawSymbols = Array.isArray(input.symbols)
		? input.symbols
		: typeof (input as any).symbols === "string"
			? String((input as any).symbols).split(/[,;\s]+/)
			: defaults?.watchlist || [];
	const normalizedSymbols = Array.from(
		new Set(
			rawSymbols
				.map((s) => normalizeTokenizedStockContract(String(s || "")).symbol)
				.filter(Boolean),
		),
	).slice(0, 16);
	const symbols = normalizedSymbols.length
		? normalizedSymbols
		: ["MSTRUSDT", "COINUSDT", "MSFTUSDT", "TSLAUSDT", "QQQUSDT", "NVDAUSDT"];

	const enabledStrategies = parseEnabledQuantStrategies(
		input.enabledStrategies || defaults?.enabledStrategies || ["xsec_momentum", "ibs_rsi2_daily", "crypto_proxy_zscore"],
	);
	const executionStyle: UsEquityBacktestExecutionStyle =
		input.executionStyle === "gtx" ? "gtx" : "market";
	const weekendGuardMode: UsEquityWeekendGuardMode =
		input.weekendGuardMode === "close_before_weekend" ||
		input.weekendGuardMode === "allow" ||
		input.weekendGuardMode === "block_new"
			? input.weekendGuardMode
			: defaults?.weekendGuardMode || "block_new";

	return {
		symbols,
		days: Math.round(clamp(Number(input.days ?? 45), 5, 320)),
		budgetUsdt: Number(clamp(Number(input.budgetUsdt ?? (defaults?.budgetUsdt || 300)), 50, 1_000_000).toFixed(2)),
		riskPercent: Number(clamp(Number(input.riskPercent ?? (defaults?.riskPercent ?? 1.0)), 0.1, 3.0).toFixed(2)),
		maxLeverage: Number(clamp(Number(input.maxLeverage ?? (defaults?.maxLeverage ?? 2)), 1, 5).toFixed(1)),
		stopAtrMult: Number(clamp(Number(input.stopAtrMult ?? (defaults?.stopAtrMult ?? 1.8)), 1.0, 5.0).toFixed(2)),
		takeProfitRMultiple: Number(
			clamp(Number(input.takeProfitRMultiple ?? (defaults?.takeProfitRMultiple ?? 2.2)), 1.0, 6.0).toFixed(2),
		),
		breakevenRMultiple: Number(
			clamp(Number(input.breakevenRMultiple ?? (defaults?.breakevenRMultiple ?? 1.2)), 0, 5.0).toFixed(2),
		),
		maxHoldingHours: Math.round(clamp(Number(input.maxHoldingHours ?? (defaults?.maxHoldingHours ?? 72)), 4, 480)),
		maxConcurrentPositions: Math.round(
			clamp(Number(input.maxConcurrentPositions ?? (defaults?.maxConcurrentPositions ?? 3)), 1, 10),
		),
		restingMaxConcurrent: Math.round(
			clamp(Number(input.restingMaxConcurrent ?? defaults?.restingMaxConcurrent ?? DEFAULT_RESTING_MAX_CONCURRENT), 1, 8),
		),
		maxSectorPositions: Math.round(
			clamp(Number(input.maxSectorPositions ?? (defaults?.maxSectorPositions ?? 2)), 1, 6),
		),
		folds: Math.round(clamp(Number(input.folds ?? 3), 2, 6)),
		executionStyle,
		gtxTtlMinutes: Math.round(clamp(Number(input.gtxTtlMinutes ?? 90), 30, 240)),
		require4hAlignment: Boolean(input.require4hAlignment ?? false),
		postSlCooldownMinutes: Math.round(clamp(Number(input.postSlCooldownMinutes ?? 0), 0, 240)),
		enabledStrategies,
		weekendGuardMode,
		preMarketGateMode:
			input.preMarketGateMode !== undefined
				? parsePreMarketGateMode(input.preMarketGateMode)
				: defaults?.preMarketGateMode || "off",
		allowOvernightEntries:
			input.allowOvernightEntries !== undefined
				? Boolean(input.allowOvernightEntries)
				: Boolean(defaults?.allowOvernightEntries ?? false),
		feeBpsPerSide: Number(clamp(Number(input.feeBpsPerSide ?? 4), 0, 30).toFixed(1)),
		slippageBpsPerSide: Number(clamp(Number(input.slippageBpsPerSide ?? 2), 0, 30).toFixed(1)),
		fundingBpsPer8h: Number(clamp(Number(input.fundingBpsPer8h ?? 1.0), -20, 20).toFixed(2)),
		label: String(input.label || "").trim().slice(0, 64),
	};
}

interface SimPosition {
	symbol: string;
	sectorId: string;
	sectorLabel: string;
	strategy: UsEquityQuantStrategyId;
	side: "long" | "short";
	executionStyle: UsEquityBacktestExecutionStyle;
	entryTime: number;
	entryDayKey?: string;
	entryPrice: number;
	initialStop: number;
	currentStop: number;
	takeProfit: number;
	breakevenMoved: boolean;
	marginUsdt: number;
	notionalUsdt: number;
	quantity: number;
	riskUsd: number;
	entryFeeBps: number;
	entrySlipBps: number;
}

interface SimPendingOrder {
	allocation: Pick<SimPosition, "marginUsdt" | "notionalUsdt" | "quantity" | "riskUsd">;
	symbol: string;
	sectorId: string;
	sectorLabel: string;
	strategy: UsEquityQuantStrategyId;
	side: "long" | "short";
	limitPrice: number;
	stopLoss: number;
	takeProfit: number;
	invalidationPrice: number;
	createdAt: number;
	expiresAt: number;
	sizeMultiplier: number;
}

// The order is submitted at the signal close. A partial candle cannot prove
// when its high/low occurred. Use smaller completed bars or their opening print.
export function matchEquityMaker(
	order: Pick<SimPendingOrder, "side" | "limitPrice" | "createdAt" | "expiresAt">,
	bar: Pick<NormalizedEquityCandle, "o" | "l" | "h" | "t">,
	stepMs: number,
	quarters: ReadonlyMap<number, Pick<NormalizedEquityCandle, "o" | "l" | "h">>,
) {
	const crosses = (price: number) => order.side === "long" ? price <= order.limitPrice : price >= order.limitPrice;
	if (bar.t < order.createdAt || bar.t >= order.expiresAt) return "expired";
	if (crosses(bar.o)) return bar.t === order.createdAt ? "crossed" : "filled";
	const touched = (b: Pick<NormalizedEquityCandle, "l" | "h">) => crosses(order.side === "long" ? b.l : b.h);
	if (bar.t + stepMs <= order.expiresAt) return touched(bar) ? "filled" : "waiting";
	if (!touched(bar)) return "expired";
	const quarter = 900_000;
	for (let t = bar.t; t < order.expiresAt; t += quarter) {
		const b = quarters.get(t);
		if (!b) return "unknown";
		if (t > bar.t && crosses(b.o)) return "filled";
		if (t + quarter > order.expiresAt) return touched(b) ? "unknown" : "expired";
		if (touched(b)) return "filled";
	}
	return "expired";
}

interface SymbolSeriesState {
	dailyBarMs: number;
	quarters: Map<number, NormalizedEquityCandle>;
	lastStep?: number;
	symbol: string;
	baseSymbol: string;
	sectorId: string;
	sectorLabel: string;
	bars1h: NormalizedEquityCandle[];
	bars15m: NormalizedEquityCandle[];
	weekday1h: NormalizedEquityCandle[];
	weekday15m: NormalizedEquityCandle[];
	rthDaily: RthDailyBar[];
	stepMap: Map<number, NormalizedEquityCandle>;
	ptrW1h: number;
	ptrW15m: number;
	ptrRaw1h: number;
	ptrDaily: number;
	pmSeries: PreMarketSeriesPoint[];
	ptrPm: number;
	lastEvaluated4hBarTime: number;
	lastEvaluatedCross1hTime: number;
	orbDayKey: string;
	orbHigh: number;
	orbLow: number;
	orbBars: number;
	orbTradedDay: boolean;
	vwapDayKey: string;
	vwapPvSum: number;
	vwapVolSum: number;
	todVolHist: Map<number, number[]>;
	currentBarTodRvol: number | null;
}

export async function runUsEquityBacktest(
	input: UsEquityBacktestInput = {},
): Promise<UsEquityBacktestResult> {
	const startedAt = Date.now();
	const settings = await getTokenizedStockContractSettings();
	const params = validateUsEquityBacktestInput(input, {
		watchlist: settings.watchlist.map((w) => w.symbol),
		budgetUsdt: settings.budgetUsdt || 300,
		riskPercent: settings.riskPercent,
		maxLeverage: settings.maxLeverage,
		stopAtrMult: settings.stopAtrMult,
		takeProfitRMultiple: settings.takeProfitRMultiple,
		breakevenRMultiple: settings.breakevenRMultiple,
		maxHoldingHours: settings.maxHoldingHours,
		maxConcurrentPositions: settings.maxConcurrentPositions,
		restingMaxConcurrent: settings.restingMaxConcurrent,
		maxSectorPositions: settings.maxSectorPositions,
		enabledStrategies: settings.enabledStrategies,
		weekendGuardMode: settings.weekendGuardMode,
		preMarketGateMode: settings.preMarketGateMode,
		allowOvernightEntries: settings.allowOvernightEntries,
	});

	const useDiskCache = input.disableCache !== true && (!input.client || input.enableCache === true);
	const client =
		input.client ||
		(settings.executionMode === "dry_run"
			? createExchangeClient()
			: createExchangeClientForExecutionMode(settings.executionMode));

	const has15mStrategy =
		params.enabledStrategies.includes("trend_pullback") ||
		params.enabledStrategies.includes("volatility_breakout") ||
		params.enabledStrategies.includes("orb_30m_regular");
	const hasIbsStrategy = params.enabledStrategies.includes("ibs_rsi2_daily");
	const hasXSecStrategy = params.enabledStrategies.includes("xsec_momentum");
	const hasCrossProxyStrategy = params.enabledStrategies.includes("crypto_proxy_zscore");
	const hasThreeEngineStrategy = hasIbsStrategy || hasXSecStrategy || hasCrossProxyStrategy;
	const target1h = Math.max(hasXSecStrategy || hasCrossProxyStrategy ? 720 : 300, params.days * 24 + 480);
	const needSubBars = params.executionStyle === "gtx" && params.gtxTtlMinutes % 60 !== 0;
	const target15m = has15mStrategy || needSubBars ? Math.max(400, params.days * 96 + 140) : 0;
	const warnings: string[] = [];

	const [spyFetched, qqqFetched, btcFetched, externalSma200Map] = await Promise.all([
		fetchPaginatedCandles(client, "SPY_USDT", "1h", target1h, useDiskCache),
		fetchPaginatedCandles(client, "QQQ_USDT", "1h", target1h, useDiskCache),
		hasCrossProxyStrategy
			? fetchPaginatedCandles(client, "BTC_USDT", "1h", target1h, useDiskCache).catch(() => ({
					bars: [] as NormalizedEquityCandle[],
					fromCache: false,
				}))
			: Promise.resolve({ bars: [] as NormalizedEquityCandle[], fromCache: true }),
		hasIbsStrategy
			? loadExternalUsEquitySma200Map(params.symbols, {
					disableNetwork: Boolean(input.client && !input.enableCache),
				})
			: Promise.resolve({} as ExternalUsEquitySma200Map),
	]);
	const spyBars = spyFetched.bars;
	const qqqBars = qqqFetched.bars;
	const btcBars1h = btcFetched.bars;
	const spyTrendSeries = buildBenchmarkTrendSeries(spyBars);
	const qqqTrendSeries = buildBenchmarkTrendSeries(qqqBars);
	const spyWeekday1h = filterEquityCandlesBySession(spyBars, "weekday_only", 30);
	const qqqWeekday1h = filterEquityCandlesBySession(qqqBars, "weekday_only", 30);
	const spyPmSeries = buildPreMarketFeatureSeries(spyWeekday1h);
	const qqqPmSeries = buildPreMarketFeatureSeries(qqqWeekday1h);

	let cachedSymbols = 0;
	let fetchedSymbols = 0;
	const seriesStates: SymbolSeriesState[] = [];

	// 3 路受控并发拉取各标的历史 K 线（显著缩短 14 股首次拉取耗时且避免触发交易所限频）
	const fetchedBySymbol: Array<{
		sym: string;
		norm: ReturnType<typeof normalizeTokenizedStockContract>;
		sector: ReturnType<typeof getUsEquitySector>;
		res1h: { bars: NormalizedEquityCandle[]; fromCache: boolean };
		res15m: { bars: NormalizedEquityCandle[]; fromCache: boolean };
	}> = new Array(params.symbols.length);
	const fetchConcurrency = 3;
	let nextFetchIdx = 0;
	await Promise.all(
		Array.from({ length: Math.min(fetchConcurrency, params.symbols.length) }, async () => {
			while (nextFetchIdx < params.symbols.length) {
				const idx = nextFetchIdx++;
				const sym = params.symbols[idx];
				const norm = normalizeTokenizedStockContract(sym);
				const sector = getUsEquitySector(sym);
				const [res1h, res15m] = await Promise.all([
					fetchPaginatedCandles(client, norm.contract, "1h", target1h, useDiskCache),
					has15mStrategy || needSubBars
						? fetchPaginatedCandles(client, norm.contract, "15m", target15m, useDiskCache)
						: Promise.resolve({ bars: [] as NormalizedEquityCandle[], fromCache: true }),
				]);
				fetchedBySymbol[idx] = { sym, norm, sector, res1h, res15m };
			}
		}),
	);

	for (const item of fetchedBySymbol) {
		if (!item) continue;
		const { sym, norm, sector, res1h, res15m } = item;
		if (res1h.fromCache && (!target15m || res15m.fromCache)) cachedSymbols += 1;
		else fetchedSymbols += 1;

		if (res1h.bars.length < 70) {
			warnings.push(`${sym}: 1h 历史 K 线不足 (${res1h.bars.length} 根)，已跳过`);
			continue;
		}
		const weekday1h = filterEquityCandlesBySession(res1h.bars, "weekday_only", 30);
		const weekday15m = res15m.bars.length
			? filterEquityCandlesBySession(res15m.bars, "weekday_only", 30)
			: [];
		const rthDaily =
			hasIbsStrategy || hasXSecStrategy
				? buildRthDailyBarsFromCandles(has15mStrategy && res15m.bars.length >= 200 ? res15m.bars : res1h.bars, has15mStrategy && res15m.bars.length >= 200 ? 12 : 4)
				: [];
		seriesStates.push({
			symbol: sym,
			baseSymbol: norm.baseSymbol,
			sectorId: sector.id,
			sectorLabel: sector.label,
			bars1h: res1h.bars,
			bars15m: res15m.bars,
			quarters: new Map(res15m.bars.map(b => [b.t, b])),
			dailyBarMs: has15mStrategy && res15m.bars.length >= 200 ? 900_000 : 3_600_000,
			weekday1h,
			weekday15m,
			rthDaily,
			stepMap: new Map(),
			ptrW1h: 0,
			ptrW15m: 0,
			ptrRaw1h: 0,
			ptrDaily: 0,
			pmSeries: buildPreMarketFeatureSeries(weekday1h),
			ptrPm: 0,
			lastEvaluated4hBarTime: 0,
			lastEvaluatedCross1hTime: 0,
			orbDayKey: "",
			orbHigh: 0,
			orbLow: Number.POSITIVE_INFINITY,
			orbBars: 0,
			orbTradedDay: false,
			vwapDayKey: "",
			vwapPvSum: 0,
			vwapVolSum: 0,
			todVolHist: new Map<number, number[]>(),
			currentBarTodRvol: null,
		});
	}

	// 决定全局步进粒度：只要启用了 15m 策略且有标的具备足够 15m 数据，就以 15m 为统一时间轴
	const use15mStep =
		has15mStrategy && seriesStates.some((st) => st.bars15m.length >= 80);
	const stepMs = use15mStep ? 15 * 60_000 : 3_600_000;

	const timeSet = new Set<number>();
	let latestBarTime = 0;
	for (const st of seriesStates) {
		const stepBars = use15mStep ? st.bars15m : st.bars1h;
		for (const b of stepBars) {
			st.lastStep = b.t;
			st.stepMap.set(b.t, b);
			timeSet.add(b.t);
			if (b.t > latestBarTime) latestBarTime = b.t;
		}
	}

	const allTimes = [...timeSet].sort((a, b) => a - b);
	const windowStartMs = latestBarTime > 0 ? latestBarTime - params.days * 86_400_000 : 0;
	const minWarmupIndex = Math.min(allTimes.length, use15mStep ? 100 : 120);
	let startIndex = minWarmupIndex;
	for (let k = minWarmupIndex; k < allTimes.length; k++) {
		if (allTimes[k] >= windowStartMs) {
			startIndex = k;
			break;
		}
	}
	const timeline = allTimes.slice(startIndex);
	const actualStartMs = timeline[0] ?? windowStartMs;
	const actualEndMs = (timeline[timeline.length - 1] ?? latestBarTime) + stepMs;
	const totalSpanMs = Math.max(1, actualEndMs - actualStartMs);

	const foldIndexAt = (ts: number): number => {
		const ratio = (ts - actualStartMs) / totalSpanMs;
		return Math.max(0, Math.min(params.folds - 1, Math.floor(ratio * params.folds)));
	};

	const openPositions = new Map<string, SimPosition>();
	// Reserve the budget at signal close without reading another symbol's future PnL.
	const awaitingOpen = new Set<string>();
	const pendingOrders = new Map<string, SimPendingOrder>();
	const cooldownUntil = new Map<string, number>();
	const trades: UsEquityBacktestTrade[] = [];

	let equity = params.budgetUsdt;
	let peakEquity = params.budgetUsdt;
	let maxDrawdownUsdt = 0;
	let maxDrawdownPct = 0;
	let barsEvaluated = 0;
	let gtxIndeterminate = 0;
	let gtxPlaced = 0;
	let gtxFilled = 0;
	let preMarketBlockedCount = 0;
	let preMarketScaledCount = 0;
	const dailyGateCache = new Map<string, UsEquityPreMarketGateDecision>();

	const equityCurve: Array<{ time: string; t: number; equity: number; drawdownPct: number }> = [
		{
			time: new Date(actualStartMs || Date.now()).toISOString(),
			t: actualStartMs || Date.now(),
			equity: Number(equity.toFixed(2)),
			drawdownPct: 0,
		},
	];

	const recordEquityPoint = (ts: number) => {
		if (equity > peakEquity) peakEquity = equity;
		const ddUsdt = Math.max(0, peakEquity - equity);
		const ddPct = peakEquity > 0 ? (ddUsdt / peakEquity) * 100 : 0;
		if (ddUsdt > maxDrawdownUsdt) maxDrawdownUsdt = ddUsdt;
		if (ddPct > maxDrawdownPct) maxDrawdownPct = ddPct;
		equityCurve.push({
			time: new Date(ts).toISOString(),
			t: ts,
			equity: Number(equity.toFixed(2)),
			drawdownPct: Number(ddPct.toFixed(2)),
		});
	};

	const totalUsedMargin = () => {
		let sum = 0;
		for (const p of openPositions.values()) sum += p.marginUsdt;
		for (const order of pendingOrders.values()) sum += order.allocation.marginUsdt;
		return sum;
	};

	const sectorCount = (sectorId: string) => {
		let count = 0;
		for (const p of openPositions.values()) if (p.sectorId === sectorId) count += 1;
		for (const o of pendingOrders.values()) if (o.sectorId === sectorId) count += 1;
		return count;
	};

	const effectiveMaxConcurrentPositions = params.maxConcurrentPositions;
	const maxResting = params.restingMaxConcurrent ?? settings.restingMaxConcurrent;

	const canAllocatePosition = (
		sectorId: string,
		entryPrice: number,
		stopLoss: number,
		sizeMultiplier: number,
		isPendingFill = false,
		strategy?: UsEquityQuantStrategyId,
		xsecSideCount = 3,
	): { marginUsdt: number; notionalUsdt: number; quantity: number; riskUsd: number } | null => {
		if (openPositions.size >= effectiveMaxConcurrentPositions) return null;
		// 横截面 L3/S3 本身为市场中性多空配对，豁免单板块上限截断（避免 7 只科技股被砍成不平衡单边）
		if (strategy !== "xsec_momentum") {
			const existingSector = isPendingFill ? sectorCount(sectorId) - 1 : sectorCount(sectorId);
			if (existingSector >= params.maxSectorPositions) return null;
		}

		const stopPct = Math.abs(entryPrice - stopLoss) / entryPrice;
		if (!(stopPct > 0.002)) return null;
		const baseCapital = Math.max(50, equity);
		const marginCaps = resolveThreeEngineMarginCaps({
			strategy,
			maxSymbolMarginPct: settings.maxSymbolMarginPct,
			maxTotalMarginPct: settings.maxTotalMarginPct,
			sessionSizeMultiplier: strategy === "xsec_momentum" ? 1 : sizeMultiplier,
		});
		const effSymMarginPct = marginCaps.symbolMarginPct;
		const effTotalMarginPct = hasXSecStrategy
			? Math.max(marginCaps.totalMarginPct, 0.7)
			: marginCaps.totalMarginPct;
		const targetRiskUsd = baseCapital * (params.riskPercent / 100) * sizeMultiplier;
		const maxSymbolNotional = baseCapital * effSymMarginPct * params.maxLeverage;
		const remainingMargin = Math.max(0, baseCapital * effTotalMarginPct - totalUsedMargin());
		const maxByRemainingNotional = remainingMargin * params.maxLeverage;
		const strategyDesiredNotional =
			strategy === "xsec_momentum" ||
			strategy === "ibs_rsi2_daily" ||
			strategy === "crypto_proxy_zscore"
				? resolveThreeEngineTargetNotional({
						strategy,
						baseCapital,
						riskPercent: params.riskPercent,
						stopPct,
						sizeMultiplier,
						maxSymbolNotional,
						sideCount: xsecSideCount,
					})
				: Math.min(targetRiskUsd / stopPct, maxSymbolNotional);
		const notionalUsdt = Math.min(strategyDesiredNotional, maxByRemainingNotional);
		if (notionalUsdt < 5) return null;
		const quantity = notionalUsdt / entryPrice;
		const marginUsdt = notionalUsdt / params.maxLeverage;
		const riskUsd = notionalUsdt * stopPct;
		return { marginUsdt, notionalUsdt, quantity, riskUsd };
	};

	let ptrSpy = 0;
	let ptrQqq = 0;
	let ptrSpyPm = 0;
	let ptrQqqPm = 0;
	let ptrBtc1h = 0;
	let xsecTradingDayCount = 0;
	let xsecLastSeenDayKey = "";
	let xsecLastRebalanceDayIdx = -999;
	let xsecEvaluatedDayKey = "";
	let ibsEvaluatedDayKey = "";

	for (let stepIdx = 0; stepIdx < timeline.length; stepIdx++) {
		if (stepIdx % 24 === 0) await yieldToEventLoop();
		const ts = timeline[stepIdx];
		const barCloseMs = ts + stepMs;
		const isLastStep = stepIdx === timeline.length - 1;

		while (ptrSpy < spyTrendSeries.length && spyTrendSeries[ptrSpy].t + 3_600_000 <= barCloseMs) {
			ptrSpy += 1;
		}
		while (ptrQqq < qqqTrendSeries.length && qqqTrendSeries[ptrQqq].t + 3_600_000 <= barCloseMs) {
			ptrQqq += 1;
		}
		while (ptrSpyPm < spyPmSeries.length && spyPmSeries[ptrSpyPm].t + 3_600_000 <= barCloseMs) {
			ptrSpyPm += 1;
		}
		while (ptrQqqPm < qqqPmSeries.length && qqqPmSeries[ptrQqqPm].t + 3_600_000 <= barCloseMs) {
			ptrQqqPm += 1;
		}
		while (ptrBtc1h < btcBars1h.length && btcBars1h[ptrBtc1h].t + 3_600_000 <= barCloseMs) {
			ptrBtc1h += 1;
		}
		const spyTrend: BenchmarkTrend = ptrSpy > 0 ? spyTrendSeries[ptrSpy - 1].trend : "unknown";
		const qqqTrend: BenchmarkTrend = ptrQqq > 0 ? qqqTrendSeries[ptrQqq - 1].trend : "unknown";
		const spyPmFeat = ptrSpyPm > 0 ? spyPmSeries[ptrSpyPm - 1] : null;
		const qqqPmFeat = ptrQqqPm > 0 ? qqqPmSeries[ptrQqqPm - 1] : null;

		const session = classifyTokenizedStockSession(new Date(ts));
		const sessionRisk = getSessionRiskProfile(session);
		const preWeekend = isUsEquityPreWeekendWindow(session);
		const intradayClose = isUsEquityIntradayCloseWindow(session);
		const needOrbState = params.enabledStrategies.includes("orb_30m_regular");
		const needDayKey = needOrbState || hasIbsStrategy || hasXSecStrategy || params.preMarketGateMode !== "off";
		const etDayKey = needDayKey ? getUsEquityEasternDayKey(new Date(ts)) : "";
		const isRthClosingStep =
			session.dayOfWeek >= 1 &&
			session.dayOfWeek <= 5 &&
			(use15mStep
				? session.minutesOfDay >= 15 * 60 + 30 && session.minutesOfDay < 16 * 60
				: session.minutesOfDay === 15 * 60);
		if (hasXSecStrategy && etDayKey && etDayKey !== xsecLastSeenDayKey && session.session === "regular") {
			xsecLastSeenDayKey = etDayKey;
			xsecTradingDayCount += 1;
		}
		const inOrbRangeWindow = needOrbState && isUsEquityOrbRangeWindow(session);

		// 预计算横截面再平衡目标（每 10 个美东交易日收盘窗计算一次；
		// 开启周五防跳空时若恰好落在周五，自动顺延至下一交易日（周一）收盘窗，避免 10 日周期永久锁死周五并被 16:00 ET preWeekend 撤销挂单）
		const skipFridayRebalance = params.weekendGuardMode !== "allow" && session.dayOfWeek === 5;
		const xsecDueRebalance =
			hasXSecStrategy &&
			isRthClosingStep &&
			!skipFridayRebalance &&
			etDayKey !== xsecEvaluatedDayKey &&
			xsecTradingDayCount - xsecLastRebalanceDayIdx >= 10;
		const xsecKeepSet = new Set<string>(); // `${symbol}:${side}`
		let xsecActivePlan: ReturnType<typeof computeCrossSectionalMomentumPlan> = null;
		if (xsecDueRebalance) {
			for (const st of seriesStates) {
				while (st.ptrDaily < st.rthDaily.length && st.rthDaily[st.ptrDaily].lastTs + st.dailyBarMs <= barCloseMs) {
					st.ptrDaily += 1;
				}
			}
			const dailyMap: Record<string, RthDailyBar[]> = {};
			for (const st of seriesStates) {
				if (st.ptrDaily > 0) dailyMap[st.symbol] = st.rthDaily.slice(0, st.ptrDaily);
			}
			xsecActivePlan = computeCrossSectionalMomentumPlan({
				rthDailyBySymbol: dailyMap,
				lookbackDays: 20,
				topK: XSEC_RANKS_PER_SIDE,
				stopAtrMult: Math.max(3.0, params.stopAtrMult),
			});
			if (xsecActivePlan) {
				xsecEvaluatedDayKey = etDayKey;
				xsecLastRebalanceDayIdx = xsecTradingDayCount;
				for (const t of [...xsecActivePlan.longTargets, ...xsecActivePlan.shortTargets]) {
					xsecKeepSet.add(`${t.symbol}:${t.side}`);
				}
			}
		}

		// 1. Manage open positions on this timestamp
		for (const st of seriesStates) {
			const bar = st.stepMap.get(ts);
			if (awaitingOpen.delete(st.symbol)) {
				const entry = openPositions.get(st.symbol)!;
				const dir = entry.side === "long" ? 1 : -1;
				const entryIsSwingThreeEngine =
					entry.strategy === "xsec_momentum" ||
					entry.strategy === "ibs_rsi2_daily" ||
					entry.strategy === "crypto_proxy_zscore";
				if (!bar || ts !== entry.entryTime || !(bar.o > 0) ||
					dir * (bar.o - entry.currentStop) <= 0 ||
					(!entryIsSwingThreeEngine && dir * (entry.takeProfit - bar.o) <= 0)) {
					openPositions.delete(st.symbol);
				} else {
					entry.entryPrice = bar.o;
					entry.quantity = entry.notionalUsdt / bar.o;
					entry.riskUsd = Math.abs(bar.o - entry.currentStop) * entry.quantity;
				}
			}
			if (!bar) continue;
			barsEvaluated += 1;

			if (needOrbState) {
				if (etDayKey !== st.orbDayKey) {
					st.orbDayKey = etDayKey;
					st.orbHigh = 0;
					st.orbLow = Number.POSITIVE_INFINITY;
					st.orbBars = 0;
					st.orbTradedDay = false;
				}
				if (inOrbRangeWindow) {
					st.orbHigh = Math.max(st.orbHigh, bar.h);
					st.orbLow = Math.min(st.orbLow, bar.l);
					st.orbBars += 1;
				}
				// Strictly causal Session VWAP (09:30 ET+) and Time-of-Day RVOL (past 10 trading days at same ET minute)
				if (session.session === "regular") {
					if (etDayKey !== st.vwapDayKey) {
						st.vwapDayKey = etDayKey;
						st.vwapPvSum = 0;
						st.vwapVolSum = 0;
					}
					const tp = (bar.h + bar.l + bar.c) / 3;
					st.vwapPvSum += tp * bar.v;
					st.vwapVolSum += bar.v;

					const todArr = st.todVolHist.get(session.minutesOfDay) || [];
					if (todArr.length >= 4) {
						const todAvg = todArr.reduce((a, b) => a + b, 0) / todArr.length;
						st.currentBarTodRvol = todAvg > 0 ? bar.v / todAvg : null;
					} else {
						st.currentBarTodRvol = null;
					}
					if (bar.v > 0) {
						todArr.push(bar.v);
						if (todArr.length > 10) todArr.shift();
						st.todVolHist.set(session.minutesOfDay, todArr);
					}
				} else {
					st.currentBarTodRvol = null;
				}
			}

			// Advance causal pointers for this symbol
			while (st.ptrW1h < st.weekday1h.length && st.weekday1h[st.ptrW1h].t + 3_600_000 <= barCloseMs) {
				st.ptrW1h += 1;
			}
			while (
				st.ptrW15m < st.weekday15m.length &&
				st.weekday15m[st.ptrW15m].t + 900_000 <= barCloseMs
			) {
				st.ptrW15m += 1;
			}
			while (st.ptrPm < st.pmSeries.length && st.pmSeries[st.ptrPm].t + 3_600_000 <= barCloseMs) {
				st.ptrPm += 1;
			}
			while (st.ptrRaw1h < st.bars1h.length && st.bars1h[st.ptrRaw1h].t + 3_600_000 <= barCloseMs) {
				st.ptrRaw1h += 1;
			}
			while (st.ptrDaily < st.rthDaily.length && st.rthDaily[st.ptrDaily].lastTs + st.dailyBarMs <= barCloseMs) {
				st.ptrDaily += 1;
			}

			const pos = openPositions.get(st.symbol);
			if (pos) {
				const dir = pos.side === "long" ? 1 : -1;
				const stopHit =
					pos.side === "long" ? bar.l <= pos.currentStop : bar.h >= pos.currentStop;
				const tpHit =
					pos.side === "long" ? bar.h >= pos.takeProfit : bar.l <= pos.takeProfit;
				const holdingHours = (barCloseMs - pos.entryTime) / 3_600_000;
				const isSwingThreeEngine =
					pos.strategy === "xsec_momentum" ||
					pos.strategy === "ibs_rsi2_daily" ||
					pos.strategy === "crypto_proxy_zscore";
				const weekendExit = !isSwingThreeEngine && params.weekendGuardMode === "close_before_weekend" && preWeekend;
				const orbIntradayExit = pos.strategy === "orb_30m_regular" && intradayClose;

				let threeEngineSignalExit = false;
				if (pos.strategy === "ibs_rsi2_daily" && isRthClosingStep && st.ptrDaily >= 2) {
					const ibsExit = evaluateIbsRsi2Exit({
						rthDailyBars: st.rthDaily.slice(0, st.ptrDaily),
						entryDayKey: pos.entryDayKey || getUsEquityEasternDayKey(new Date(pos.entryTime)),
						holdingHours,
					});
					if (ibsExit.shouldExit) threeEngineSignalExit = true;
				} else if (pos.strategy === "xsec_momentum" && xsecActivePlan && !xsecKeepSet.has(`${pos.symbol}:${pos.side}`)) {
					threeEngineSignalExit = true;
				} else if (pos.strategy === "crypto_proxy_zscore" && st.ptrRaw1h >= 169 && ptrBtc1h >= 169) {
					const stats = computeCausalBtcResidualZScore(
						st.bars1h.slice(Math.max(0, st.ptrRaw1h - 190), st.ptrRaw1h),
						btcBars1h.slice(Math.max(0, ptrBtc1h - 190), ptrBtc1h),
						168,
					);
					const zExit = evaluateCryptoProxyZScoreExit({
						side: pos.side,
						stats,
						holdingHours,
					});
					if (zExit.shouldExit) threeEngineSignalExit = true;
				}

				const strategyMaxHoldHours =
					pos.strategy === "xsec_momentum"
						? Math.max(params.maxHoldingHours, 360)
						: pos.strategy === "ibs_rsi2_daily"
							? Math.max(params.maxHoldingHours, 168)
							: pos.strategy === "crypto_proxy_zscore"
								? Math.min(params.maxHoldingHours, 96)
								: params.maxHoldingHours;

				let exitPrice: number | null = null;
				let exitReason: UsEquityBacktestTrade["exitReason"] | null = null;
				if (stopHit) {
					exitPrice = dir > 0 ? Math.min(bar.o, pos.currentStop) : Math.max(bar.o, pos.currentStop);
					exitReason = pos.breakevenMoved ? "breakeven_stop" : "stop_loss";
				} else if (threeEngineSignalExit) {
					exitPrice = bar.c;
					exitReason = "signal_exit";
				} else if (tpHit && !isSwingThreeEngine) {
					// 与实盘 tokenizedStockContractTradingService 对齐：三引擎由信号退出与风控止损控制，豁免固定 R 倍止盈截断
					exitPrice = pos.takeProfit;
					exitReason = "take_profit";
				} else if (orbIntradayExit) {
					exitPrice = bar.c;
					exitReason = "intraday_eod";
				} else if (weekendExit) {
					exitPrice = bar.c;
					exitReason = "weekend_guard";
				} else if (holdingHours >= strategyMaxHoldHours) {
					exitPrice = bar.c;
					exitReason = "max_holding";
				} else if (ts === st.lastStep) {
					exitPrice = bar.c;
					exitReason = "end_of_test";
				}

				if (exitPrice !== null && exitReason) {
					const grossPnl = (exitPrice - pos.entryPrice) * pos.quantity * dir;
					const feeUsdt = (pos.notionalUsdt * (pos.entryFeeBps + pos.entrySlipBps) +
						exitPrice * pos.quantity * (params.feeBpsPerSide + params.slippageBpsPerSide)) / 10_000;
					// 永续资金费估算：正向费率时多头支付(-)、空头收取(+)
					const fundingUsdt =
						params.fundingBpsPer8h !== 0 && holdingHours > 0
							? (-dir * pos.notionalUsdt * (params.fundingBpsPer8h / 10_000) * (holdingHours / 8))
							: 0;
					const netPnl = grossPnl - feeUsdt + fundingUsdt;
					const rMult = pos.riskUsd > 0 ? netPnl / pos.riskUsd : 0;
					equity += netPnl;
					trades.push({
						symbol: pos.symbol,
						sector: pos.sectorLabel,
						strategy: pos.strategy,
						side: pos.side,
						executionStyle: pos.executionStyle,
						entryTime: new Date(pos.entryTime).toISOString(),
						exitTime: new Date(barCloseMs).toISOString(),
						entryPrice: Number(pos.entryPrice.toFixed(4)),
						exitPrice: Number(exitPrice.toFixed(4)),
						stopLoss: Number(pos.initialStop.toFixed(4)),
						takeProfit: Number(pos.takeProfit.toFixed(4)),
						marginUsdt: Number(pos.marginUsdt.toFixed(2)),
						notionalUsdt: Number(pos.notionalUsdt.toFixed(2)),
						grossPnlUsdt: Number(grossPnl.toFixed(3)),
						feeUsdt: Number(feeUsdt.toFixed(3)),
						fundingUsdt: Number(fundingUsdt.toFixed(3)),
						netPnlUsdt: Number(netPnl.toFixed(3)),
						rMultiple: Number(rMult.toFixed(2)),
						holdingHours: Number(holdingHours.toFixed(1)),
						foldIndex: foldIndexAt(ts),
						exitReason,
					});
					openPositions.delete(st.symbol);
					const effectiveSlCooldownMin =
						pos.strategy === "crypto_proxy_zscore"
							? Math.max(params.postSlCooldownMinutes, US_EQUITY_CROSS_PROXY_MIN_COOLDOWN_MINUTES)
							: params.postSlCooldownMinutes;
					if (exitReason === "stop_loss" && effectiveSlCooldownMin > 0) {
						cooldownUntil.set(
							`${pos.symbol}:${pos.side}`,
							barCloseMs + effectiveSlCooldownMin * 60_000,
						);
					}
					recordEquityPoint(barCloseMs);
					continue;
				}

				// Move stop to breakeven if favorable peak hits breakevenRMultiple * R
				// 与实盘 tokenizedStockContractTradingService 对齐：三引擎豁免 1.2R 移保本止损
				if (!isSwingThreeEngine && !pos.breakevenMoved && params.breakevenRMultiple > 0) {
					const initialRiskDist = Math.abs(pos.entryPrice - pos.initialStop);
					const favorable =
						pos.side === "long" ? bar.h - pos.entryPrice : pos.entryPrice - bar.l;
					if (initialRiskDist > 0 && favorable >= initialRiskDist * params.breakevenRMultiple) {
						const buffer = pos.entryPrice * 0.0012;
						pos.currentStop =
							pos.side === "long" ? pos.entryPrice + buffer : pos.entryPrice - buffer;
						pos.breakevenMoved = true;
					}
				}
			}

			// 2. Check pending Post-Only GTX orders for fill / expiry / invalidation
			const pend = pendingOrders.get(st.symbol);
			if (pend) {
				const expired =
					ts >= pend.expiresAt ||
					(pend.strategy === "orb_30m_regular" && intradayClose) ||
					(pend.strategy !== "crypto_proxy_zscore" &&
						params.weekendGuardMode !== "allow" &&
						preWeekend) ||
					ts === st.lastStep;
				const invalidated =
					pend.side === "long"
						? bar.l <= pend.invalidationPrice
						: bar.h >= pend.invalidationPrice;
				const match = expired ? "expired" : matchEquityMaker(pend, bar, stepMs, st.quarters);
				if (match === "unknown") gtxIndeterminate++;
				if (match !== "filled" && (match !== "waiting" || invalidated || barCloseMs >= pend.expiresAt)) {
					pendingOrders.delete(st.symbol);
				} else if (match === "filled") {
					pendingOrders.delete(st.symbol);
					const alloc = pend.allocation;
					gtxFilled += 1;
					if (pend.strategy === "orb_30m_regular") st.orbTradedDay = true;
					// Conservative intrabar check: if same bar also pierces stopLoss after fill, close immediately at SL
					const instantStop =
						pend.side === "long"
							? bar.l <= pend.stopLoss
							: bar.h >= pend.stopLoss;
					const entryFeeBps = Math.min(params.feeBpsPerSide, MAKER_FEE_BPS);
					if (instantStop) {
						const dir = pend.side === "long" ? 1 : -1;
						const grossPnl = (pend.stopLoss - pend.limitPrice) * alloc.quantity * dir;
						const feeUsdt = (alloc.notionalUsdt * entryFeeBps +
							pend.stopLoss * alloc.quantity * (params.feeBpsPerSide + params.slippageBpsPerSide)) / 10_000;
						const netPnl = grossPnl - feeUsdt;
						equity += netPnl;
						trades.push({
							symbol: pend.symbol,
							sector: pend.sectorLabel,
							strategy: pend.strategy,
							side: pend.side,
							executionStyle: "gtx",
							entryTime: new Date(ts).toISOString(),
							exitTime: new Date(barCloseMs).toISOString(),
							entryPrice: Number(pend.limitPrice.toFixed(4)),
							exitPrice: Number(pend.stopLoss.toFixed(4)),
							stopLoss: Number(pend.stopLoss.toFixed(4)),
							takeProfit: Number(pend.takeProfit.toFixed(4)),
							marginUsdt: Number(alloc.marginUsdt.toFixed(2)),
							notionalUsdt: Number(alloc.notionalUsdt.toFixed(2)),
							grossPnlUsdt: Number(grossPnl.toFixed(3)),
							feeUsdt: Number(feeUsdt.toFixed(3)),
							fundingUsdt: 0,
							netPnlUsdt: Number(netPnl.toFixed(3)),
							rMultiple: Number((alloc.riskUsd > 0 ? netPnl / alloc.riskUsd : -1).toFixed(2)),
							holdingHours: Number((stepMs / 3_600_000).toFixed(1)),
							foldIndex: foldIndexAt(ts),
							exitReason: "stop_loss",
						});
						const effectiveInstantSlCd =
							pend.strategy === "crypto_proxy_zscore"
								? Math.max(params.postSlCooldownMinutes, US_EQUITY_CROSS_PROXY_MIN_COOLDOWN_MINUTES)
								: params.postSlCooldownMinutes;
						if (effectiveInstantSlCd > 0) {
							cooldownUntil.set(
								`${pend.symbol}:${pend.side}`,
								barCloseMs + effectiveInstantSlCd * 60_000,
							);
						}
						recordEquityPoint(barCloseMs);
					} else {
						openPositions.set(pend.symbol, {
							symbol: pend.symbol,
							sectorId: pend.sectorId,
							sectorLabel: pend.sectorLabel,
							strategy: pend.strategy,
							side: pend.side,
							executionStyle: "gtx",
							entryTime: ts,
							entryDayKey: etDayKey || getUsEquityEasternDayKey(new Date(ts)),
							entryPrice: pend.limitPrice,
							initialStop: pend.stopLoss,
							currentStop: pend.stopLoss,
							takeProfit: pend.takeProfit,
							breakevenMoved: false,
							marginUsdt: alloc.marginUsdt,
							notionalUsdt: alloc.notionalUsdt,
							quantity: alloc.quantity,
							riskUsd: alloc.riskUsd,
							entryFeeBps,
							entrySlipBps: 0,
						});
					}
				}
			}
		}

		// 3. Evaluate new entries across free symbols (ranked by signal score)
		const allowRegularOrCrossEntry =
			sessionRisk.allowNewEntries || hasCrossProxyStrategy;
		if (
			isLastStep ||
			!allowRegularOrCrossEntry ||
			(session.session === "overnight" && !params.allowOvernightEntries && !hasCrossProxyStrategy) ||
			(params.weekendGuardMode !== "allow" && preWeekend && !hasCrossProxyStrategy) ||
			openPositions.size + pendingOrders.size >= effectiveMaxConcurrentPositions
		) {
			continue;
		}

		let activeDayGate: UsEquityPreMarketGateDecision | null = null;
		if (params.preMarketGateMode !== "off") {
			activeDayGate = dailyGateCache.get(etDayKey) || null;
			if (!activeDayGate) {
				const quantSnap = evaluateUsEquityPreMarketQuantGate({
					dayKey: etDayKey,
					mode: params.preMarketGateMode,
					spyFeature: spyPmFeat,
					qqqFeature: qqqPmFeat,
				});
				activeDayGate = mergeUsEquityPreMarketGate({
					mode: params.preMarketGateMode,
					aiEnabled: false,
					quant: quantSnap,
					ai: null,
				});
				dailyGateCache.set(etDayKey, activeDayGate);
			}
			if (activeDayGate.effectiveRiskScale <= 0) {
				continue;
			}
		}

		const candidates: Array<{
			st: SymbolSeriesState;
			sig: NonNullable<ReturnType<typeof evaluateUsEquityQuantSignals>["bestSignal"]>;
			gateScale: number;
			customSizeMult?: number;
		}> = [];

		// 3A. 方案 B 三引擎信号采集（回测与实盘 100% 同源）
		if (xsecActivePlan) {
			const targets = [...xsecActivePlan.longTargets, ...xsecActivePlan.shortTargets];
			const sideCount = Math.max(1, xsecActivePlan.longTargets.length);
			for (const target of targets) {
				const st = seriesStates.find((s) => s.symbol === target.symbol);
				if (!st || openPositions.has(st.symbol) || pendingOrders.has(st.symbol)) continue;
				const sig = buildCrossSectionalQuantSignal(target, 20);
				// 按逆波动率权重相对等权缩放仓位，并保持在合理范围 [0.6, 1.5]
				const relWeight = clamp(target.invVolWeight * sideCount, 0.6, 1.5);
				candidates.push({ st, sig, gateScale: 1, customSizeMult: relWeight });
			}
		}

		if (hasIbsStrategy && isRthClosingStep && etDayKey !== ibsEvaluatedDayKey) {
			ibsEvaluatedDayKey = etDayKey;
			for (const st of seriesStates) {
				if (!US_EQUITY_IBS_CORE_BASES.has(st.baseSymbol)) continue;
				if (openPositions.has(st.symbol) || pendingOrders.has(st.symbol)) continue;
				if (st.ptrDaily < 16) continue;
				const ibsRes = evaluateIbsRsi2DailySignal({
					symbol: st.symbol,
					rthDailyBars: st.rthDaily.slice(0, st.ptrDaily),
					session,
					externalSma200Map,
					stopAtrMult: Math.max(2.0, params.stopAtrMult),
					bypassClosingWindow: true,
					excludeCurrentDaySma200: true,
				});
				if (ibsRes.signal) {
					candidates.push({ st, sig: ibsRes.signal, gateScale: 1 });
				}
			}
		}

		if (hasCrossProxyStrategy && ptrBtc1h >= 169) {
			const btcSlice = btcBars1h.slice(Math.max(0, ptrBtc1h - 190), ptrBtc1h);
			for (const st of seriesStates) {
				if (!US_EQUITY_CRYPTO_PROXY_BASES.has(st.baseSymbol)) continue;
				if (openPositions.has(st.symbol) || pendingOrders.has(st.symbol)) continue;
				if (st.ptrRaw1h < 169) continue;
				const latestRaw1h = st.bars1h[st.ptrRaw1h - 1].t;
				if (latestRaw1h <= st.lastEvaluatedCross1hTime) continue;
				st.lastEvaluatedCross1hTime = latestRaw1h;
				const zRes = evaluateCryptoProxyZScoreSignal({
					symbol: st.symbol,
					stockCandles1h: st.bars1h.slice(Math.max(0, st.ptrRaw1h - 190), st.ptrRaw1h),
					btcCandles1h: btcSlice,
					winHours: 168,
					entryZ: 2.4,
					stopZ: 4.0,
				});
				if (zRes.signal) {
					const cd = cooldownUntil.get(`${st.symbol}:${zRes.signal.side}`) || 0;
					if (ts >= cd) {
						candidates.push({ st, sig: zRes.signal, gateScale: 1 });
					}
				}
			}
		}

		const legacyEnabledStrategies = params.enabledStrategies.filter(
			(s) => s !== "xsec_momentum" && s !== "ibs_rsi2_daily" && s !== "crypto_proxy_zscore",
		);
		const allowLegacyOnStep =
			legacyEnabledStrategies.length > 0 &&
			sessionRisk.allowNewEntries &&
			!(session.session === "overnight" && !params.allowOvernightEntries) &&
			!(params.weekendGuardMode !== "allow" && preWeekend);

		for (const st of allowLegacyOnStep ? seriesStates : []) {
			if (!st.stepMap.has(ts)) continue;
			if (openPositions.has(st.symbol) || pendingOrders.has(st.symbol)) continue;
			if (st.ptrW1h < 52) continue;

			const latestClosed1hTime = st.weekday1h[st.ptrW1h - 1].t;
			const isNew1hClose = latestClosed1hTime > st.lastEvaluated4hBarTime;
			const strategiesForBar = (use15mStep
				? legacyEnabledStrategies.filter((s) => s !== "midterm_4h_trend" || isNew1hClose)
				: legacyEnabledStrategies
			).filter((s) => s !== "orb_30m_regular" || !st.orbTradedDay);
			if (!strategiesForBar.length) continue;
			if (isNew1hClose && strategiesForBar.includes("midterm_4h_trend")) {
				st.lastEvaluated4hBarTime = latestClosed1hTime;
			}

			const slice1h = st.weekday1h.slice(Math.max(0, st.ptrW1h - 180), st.ptrW1h);
			const slice15m = st.weekday15m.slice(Math.max(0, st.ptrW15m - 120), st.ptrW15m);
			const effectiveFeeBps =
				params.executionStyle === "gtx"
					? (Math.min(params.feeBpsPerSide, MAKER_FEE_BPS) + params.feeBpsPerSide) / 2
					: params.feeBpsPerSide;
			const effectiveSlipBps =
				params.executionStyle === "gtx" ? params.slippageBpsPerSide / 2 : params.slippageBpsPerSide;

			const quantEval = evaluateUsEquityQuantSignals({
				symbol: st.symbol,
				candles15m: slice15m,
				candles1h: slice1h,
				enabledStrategies: strategiesForBar,
				stopAtrMult: params.stopAtrMult,
				takeProfitRMultiple: params.takeProfitRMultiple,
				tickSize: 0.01,
				nowMs: barCloseMs,
				session,
				benchmarkTrend: { spy: spyTrend, qqq: qqqTrend },
				spreadBps: 2,
				feeBpsPerSide: effectiveFeeBps,
				slippageBpsPerSide: effectiveSlipBps,
				require4hAlignment: params.require4hAlignment,
				orbRange: needOrbState
					? { high: st.orbHigh, low: st.orbLow, bars: st.orbBars }
					: undefined,
				sessionVwap:
					needOrbState && st.vwapDayKey === etDayKey && st.vwapVolSum > 0
						? st.vwapPvSum / st.vwapVolSum
						: undefined,
				orbTodRvol: needOrbState ? st.currentBarTodRvol : undefined,
				preFiltered: true,
			});

			const sig = quantEval.bestSignal;
			if (!sig) continue;
			const cd = cooldownUntil.get(`${st.symbol}:${sig.side}`) || 0;
			if (ts < cd) continue;
			let gateScale = 1;
			if (activeDayGate) {
				const pmCheck = checkUsEquityPreMarketSymbolEntry({
					gate: activeDayGate,
					symbol: st.symbol,
					side: sig.side,
					stockFeature: st.ptrPm > 0 ? st.pmSeries[st.ptrPm - 1] : null,
				});
				if (!pmCheck.allowed) {
					preMarketBlockedCount += 1;
					continue;
				}
				gateScale = pmCheck.riskScale;
				if (gateScale < 0.99) preMarketScaledCount += 1;
			}
			candidates.push({ st, sig, gateScale });
		}

		candidates.sort((a, b) => b.sig.score - a.sig.score || (b.sig.edgeBps ?? 0) - (a.sig.edgeBps ?? 0));

		// Allocate one ranked batch at the first eligible xsec signal. Higher-scoring
		// strategies have already reserved their slots, including unfilled GTX orders.
		let xsecPlanned = false;
		for (let i = 0; i < candidates.length; i++) {
			if (openPositions.size + pendingOrders.size >= effectiveMaxConcurrentPositions) break;
			if (!xsecPlanned && candidates[i].sig.strategy === "xsec_momentum") {
				xsecPlanned = true;
				const remaining = candidates.slice(i);
				const eligible = remaining.filter(c => c.sig.strategy === "xsec_momentum" &&
					!openPositions.has(c.st.symbol) && !pendingOrders.has(c.st.symbol));
				const held = [...openPositions.values()].filter(p => p.strategy === "xsec_momentum");
				const freeContracts = effectiveMaxConcurrentPositions - openPositions.size - pendingOrders.size;
				const slots = params.executionStyle === "gtx" ? Math.min(freeContracts, maxResting - pendingOrders.size) : freeContracts;
				const entries = eligible.map(c => ({ symbol:c.st.symbol, side:c.sig.side, candidate:c }));
				let selected: typeof entries = [];
				if (![...pendingOrders.values()].some(p => p.strategy === "xsec_momentum")) {
					for (const leader of entries) {
						selected = xsecBatch(leader, entries.filter(c => c !== leader), held, slots);
						if (selected.length) break;
					}
				}
				candidates.splice(i, remaining.length, ...selected.map(c => c.candidate),
					...remaining.filter(c => c.sig.strategy !== "xsec_momentum"));
				if (i >= candidates.length) break;
			}
			const { st, sig, gateScale, customSizeMult } = candidates[i];
			if (openPositions.has(st.symbol) || pendingOrders.has(st.symbol)) continue;
			if (sig.strategy !== "xsec_momentum" && sectorCount(st.sectorId) >= params.maxSectorPositions) continue;
			const baseSessionMult =
				sig.strategy === "crypto_proxy_zscore" || sig.strategy === "xsec_momentum"
					? 1
					: Math.max(0.5, sessionRisk.sizeMultiplier);
			const effectiveSizeMult = baseSessionMult * gateScale * (customSizeMult ?? 1);

			if (params.executionStyle === "gtx" && !sig.preferMarketExecution) {
				if (pendingOrders.size >= maxResting) continue;
				const fallbackLimit =
					sig.side === "long"
						? Number((sig.entry * 0.9985).toFixed(4))
						: Number((sig.entry * 1.0015).toFixed(4));
				const limitPrice = sig.suggestedLimitPrice ?? fallbackLimit;
				const limitStop = sig.limitStopLoss ?? sig.stopLoss;
				const validLimit =
					(sig.side === "long" && limitPrice < sig.entry && limitPrice > limitStop) ||
					(sig.side === "short" && limitPrice > sig.entry && limitPrice < limitStop);
				if (!validLimit) continue;
				const stopDist = Math.abs(limitPrice - limitStop);
				const tpPrice =
					sig.limitTakeProfit ??
					(sig.side === "long"
						? limitPrice + stopDist * params.takeProfitRMultiple
						: limitPrice - stopDist * params.takeProfitRMultiple);
				const allocation = canAllocatePosition(st.sectorId, limitPrice, limitStop, effectiveSizeMult, false, sig.strategy);
				if (!allocation) continue;
				pendingOrders.set(st.symbol, {
					allocation,
					symbol: st.symbol,
					sectorId: st.sectorId,
					sectorLabel: st.sectorLabel,
					strategy: sig.strategy,
					side: sig.side,
					limitPrice,
					stopLoss: limitStop,
					takeProfit: Number(tpPrice.toFixed(4)),
					invalidationPrice: limitStop,
					createdAt: barCloseMs,
					expiresAt: barCloseMs + params.gtxTtlMinutes * 60_000,
					sizeMultiplier: effectiveSizeMult,
				});
				gtxPlaced += 1;
			} else {
				const alloc = canAllocatePosition(
					st.sectorId,
					sig.entry,
					sig.stopLoss,
					effectiveSizeMult,
					false,
					sig.strategy,
				);
				if (!alloc) continue;
				awaitingOpen.add(st.symbol);
				openPositions.set(st.symbol, {
					symbol: st.symbol,
					sectorId: st.sectorId,
					sectorLabel: st.sectorLabel,
					strategy: sig.strategy,
					side: sig.side,
					executionStyle: "market",
					entryTime: barCloseMs,
					entryDayKey: getUsEquityEasternDayKey(new Date(barCloseMs)),
					entryPrice: sig.entry,
					initialStop: sig.stopLoss,
					currentStop: sig.stopLoss,
					takeProfit: sig.takeProfit,
					breakevenMoved: false,
					marginUsdt: alloc.marginUsdt,
					notionalUsdt: alloc.notionalUsdt,
					quantity: alloc.quantity,
					riskUsd: alloc.riskUsd,
					entryFeeBps: params.feeBpsPerSide,
					entrySlipBps: params.slippageBpsPerSide,
				});
				if (sig.strategy === "orb_30m_regular") st.orbTradedDay = true;
			}
		}
	}

	trades.sort((a, b) => Date.parse(a.exitTime) - Date.parse(b.exitTime));

	// Compute summary metrics
	const totalTrades = trades.length;
	const winTrades = trades.filter((t) => t.netPnlUsdt > 0);
	const lossTrades = trades.filter((t) => t.netPnlUsdt <= 0);
	const wins = winTrades.length;
	const losses = lossTrades.length;
	const grossWin = winTrades.reduce((s, t) => s + t.netPnlUsdt, 0);
	const grossLoss = Math.abs(lossTrades.reduce((s, t) => s + t.netPnlUsdt, 0));
	const netPnlUsdt = trades.reduce((s, t) => s + t.netPnlUsdt, 0);
	const totalFeesUsdt = trades.reduce((s, t) => s + t.feeUsdt, 0);
	const totalFundingUsdt = trades.reduce((s, t) => s + (t.fundingUsdt ?? 0), 0);
	const avgHoldingHours =
		totalTrades > 0 ? trades.reduce((s, t) => s + t.holdingHours, 0) / totalTrades : 0;
	const expectancyR =
		totalTrades > 0 ? trades.reduce((s, t) => s + t.rMultiple, 0) / totalTrades : 0;
	const avgWinUsdt = wins > 0 ? grossWin / wins : 0;
	const avgLossUsdt = losses > 0 ? -grossLoss / losses : 0;
	const longRows = trades.filter((t) => t.side === "long");
	const shortRows = trades.filter((t) => t.side === "short");

	let maxConsecutiveLosses = 0;
	let curLosses = 0;
	for (const tr of trades) {
		if (tr.netPnlUsdt <= 0) {
			curLosses += 1;
			if (curLosses > maxConsecutiveLosses) maxConsecutiveLosses = curLosses;
		} else {
			curLosses = 0;
		}
	}

	// Build Walk-Forward fold stats
	const folds: UsEquityBacktestFoldStat[] = [];
	const foldSpanMs = totalSpanMs / params.folds;
	for (let f = 0; f < params.folds; f++) {
		const fStart = actualStartMs + Math.floor(f * foldSpanMs);
		const fEnd = f === params.folds - 1 ? actualEndMs : actualStartMs + Math.floor((f + 1) * foldSpanMs);
		const fRows = trades.filter((tr) => tr.foldIndex === f);
		const fWins = fRows.filter((r) => r.netPnlUsdt > 0).length;
		const fGrossWin = fRows.filter((r) => r.netPnlUsdt > 0).reduce((s, r) => s + r.netPnlUsdt, 0);
		const fGrossLoss = Math.abs(
			fRows.filter((r) => r.netPnlUsdt <= 0).reduce((s, r) => s + r.netPnlUsdt, 0),
		);
		const fNet = fRows.reduce((s, r) => s + r.netPnlUsdt, 0);
		const spyRet = computeReturnInWindow(spyBars, fStart, fEnd);
		const qqqRet = computeReturnInWindow(qqqBars, fStart, fEnd);
		const avgBench = (spyRet + qqqRet) / 2;
		const marketRegime: "bull" | "range" | "bear" =
			avgBench >= 2.0 ? "bull" : avgBench <= -2.0 ? "bear" : "range";
		folds.push({
			fold: f + 1,
			startAt: new Date(fStart).toISOString(),
			endAt: new Date(fEnd).toISOString(),
			spyReturnPct: spyRet,
			qqqReturnPct: qqqRet,
			marketRegime,
			trades: fRows.length,
			wins: fWins,
			winRatePct: fRows.length > 0 ? Number(((fWins / fRows.length) * 100).toFixed(1)) : 0,
			netPnlUsdt: Number(fNet.toFixed(2)),
			profitFactor:
				fGrossLoss > 0
					? Number((fGrossWin / fGrossLoss).toFixed(2))
					: fGrossWin > 0
						? 99
						: 0,
		});
	}
	const positiveFolds = folds.filter((f) => f.netPnlUsdt > 0).length;
	const returnPct = (netPnlUsdt / params.budgetUsdt) * 100;
	const annualizedReturn = returnPct * (365 / Math.max(1, params.days));
	const calmarRatio =
		maxDrawdownPct > 0.1
			? Number((annualizedReturn / maxDrawdownPct).toFixed(2))
			: returnPct > 0
				? 99
				: 0;

	const strategyLabels: Record<string, string> = {
		xsec_momentum: "横截面动量 (L3/S3)",
		ibs_rsi2_daily: "蓝筹恐慌回归 (IBS+RSI2)",
		crypto_proxy_zscore: "BTC 跨市场残差 (COIN)",
		orb_30m_regular: "开盘突破 (ORB 30m)",
		trend_pullback: "趋势回踩 (15m)",
		volatility_breakout: "波动突破 (15m)",
		midterm_4h_trend: "4H 波段趋势",
	};

	// Downsample equityCurve to at most 240 points for crisp SVG rendering
	const sampledCurve =
		equityCurve.length <= 240
			? equityCurve
			: equityCurve.filter(
					(_, idx) => idx === 0 || idx === equityCurve.length - 1 || idx % Math.ceil(equityCurve.length / 240) === 0,
				);

	const id = `eqbt_${Date.now().toString(36)}_${crypto.randomBytes(4).toString("hex")}`;
	return {
		id,
		generatedAt: new Date().toISOString(),
		durationMs: Date.now() - startedAt,
		params,
		dataWindow: {
			startAt: new Date(actualStartMs || Date.now()).toISOString(),
			endAt: new Date(actualEndMs || Date.now()).toISOString(),
			interval: use15mStep ? "15m" : "1h",
			spyReturnPct: computeReturnInWindow(spyBars, actualStartMs, actualEndMs),
			qqqReturnPct: computeReturnInWindow(qqqBars, actualStartMs, actualEndMs),
			cachedSymbols,
			fetchedSymbols,
		},
		summary: {
			initialEquity: Number(params.budgetUsdt.toFixed(2)),
			finalEquity: Number(equity.toFixed(2)),
			totalTrades,
			wins,
			losses,
			winRatePct: totalTrades > 0 ? Number(((wins / totalTrades) * 100).toFixed(1)) : 0,
			profitFactor:
				grossLoss > 0
					? Number((grossWin / grossLoss).toFixed(2))
					: grossWin > 0
						? 99
						: 0,
			netPnlUsdt: Number(netPnlUsdt.toFixed(2)),
			returnPct: Number(returnPct.toFixed(2)),
			maxDrawdownUsdt: Number(maxDrawdownUsdt.toFixed(2)),
			maxDrawdownPct: Number(maxDrawdownPct.toFixed(2)),
			maxConsecutiveLosses,
			calmarRatio,
			positiveFolds,
			totalFolds: folds.length,
			avgWinUsdt: Number(avgWinUsdt.toFixed(2)),
			avgLossUsdt: Number(avgLossUsdt.toFixed(2)),
			longTrades: longRows.length,
			longPnlUsdt: Number(longRows.reduce((s, r) => s + r.netPnlUsdt, 0).toFixed(2)),
			shortTrades: shortRows.length,
			shortPnlUsdt: Number(shortRows.reduce((s, r) => s + r.netPnlUsdt, 0).toFixed(2)),
			totalFeesUsdt: Number(totalFeesUsdt.toFixed(2)),
			totalFundingUsdt: Number(totalFundingUsdt.toFixed(2)),
			avgHoldingHours: Number(avgHoldingHours.toFixed(1)),
			expectancyR: Number(expectancyR.toFixed(2)),
			barsEvaluated,
			gtxIndeterminate,
			gtxPlaced,
			gtxFilled,
			gtxFillRatePct: gtxPlaced > 0 ? Number(((gtxFilled / gtxPlaced) * 100).toFixed(1)) : 0,
			preMarketBlockedCount,
			preMarketScaledCount,
		},
		folds,
		byStrategy: summarizeGroups(trades, (tr) => ({
			key: tr.strategy,
			label: strategyLabels[tr.strategy] || tr.strategy,
		})),
		bySymbol: summarizeGroups(trades, (tr) => ({
			key: tr.symbol,
			label: `${tr.symbol} (${tr.sector})`,
		})),
		bySector: summarizeGroups(trades, (tr) => ({
			key: tr.sector,
			label: tr.sector,
		})),
		equityCurve: sampledCurve,
		trades: trades.slice(-100).reverse(),
		allTrades: [...trades],
		warnings,
	};
}
