import { proxyMessages, proxyStopBlock, readProxyStops } from "./equityProxyCooldown";
import { XSEC_RANKS_PER_SIDE, balancedXsecSize, completeXsec, priceXsec, repriceXsecPassiveRetry, xsecBatch, matchesXsecBatch, xsecPeerMargin, xsecBalance, xsecEntryBlock, unmatchedXsecOrder, type XsecLeg } from "./xsecExecution";
import {verifiedEquity} from "./tokenizedStockContractUniverse";
import {alignedProxy,createEquitySupply,fullSample,publishSupply,tradingWindow,type SupplyReport} from "../marketDiscovery/equitySupply";
import {withConsumer} from "../marketDiscovery/cost";
import {MAX_EXCHANGE_CLOCK_SKEW_MS} from "../marketDiscovery/quality";
import { equityUniverse } from "../marketDiscovery/universeService";
import { readPolicy } from "../system/instrumentPolicy";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { createClient } from "../database/runtimeClient";
import { completePortfolio } from "../portfolio/completion";
import { inspectEntryAccount, withEntryAccount } from "./accountSafety";
import { quantEnvironment } from "../quant/environment";
import { quantCorrelation } from "../quant/correlation";
import { alignOrderPrice, floorOrderQuantity, meetsMinimumNotional, readContractQuantityRules } from "../utils/orderUtils";
import { createLogger } from "../utils/loggerUtils";
import {
	type IExchangeClient,
	createExchangeClient,
	createExchangeClientForExecutionMode,
} from "./exchangeClient";
import {
	type TokenizedStockContextSnapshot,
	getLatestTokenizedStockContextBySymbols,
} from "./tokenizedStockContextService";
import {
	type TokenizedStockContractSettings,
	type UsEquityDecisionMode,
	getTokenizedStockContractSettings,
	occupiedEquityContracts,
	getUsEquitySector,
	resolveThreeEngineMarginCaps,
} from "./tokenizedStockContractConfig";
import {
	type TokenizedStockSessionInfo,
	type TokenizedStockSessionRiskProfile,
	classifyTokenizedStockSession,
	getSessionRiskProfile,
	getUsEquityEasternDayKey,
	isUsEquityPreWeekendWindow,
} from "./tokenizedStockContractSession";
import { isExternalObserveOnlyPosition } from "./externalPositionPolicy";
import { equityRestingTimings } from "./equityRestingTimings";
import {
	type ExecutionClient,
	type TokenizedStockRestingOrder,
	type TokenizedStockContractPosition,
	type TokenizedStockContractSide,
	cancelTokenizedStockRestingOrder,
	canPlannerCancelRestingOrder,
	executeTokenizedStockContractClose,
	executeTokenizedStockContractOpen,
	getTokenizedStockContractState,
	isTokenizedStockAutoManagePaused,
	listTokenizedStockRestingOrders,
	placeTokenizedStockRestingOrder,
	syncTokenizedStockPositionProtections,
	syncTokenizedStockRestingOrders,
} from "./tokenizedStockContractTradingService";
import {
	type TokenizedStockUniverseResult,
	getTokenizedStockContractUniverse,
} from "./tokenizedStockContractUniverse";
import {
	type NormalizedEquityCandle,
	type UsEquityQuantSignal,
	type UsEquityStrategyCheckDiagnostic,
	dropUnclosedEquityCandles,
	evaluateUsEquityQuantSignals,
	filterEquityCandlesBySession,
	normalizeEquityCandles,
} from "./usEquityQuantEngine";
import {
	type ExternalUsEquitySma200Map,
	type RthDailyBar,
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
	isUsEquityClosingWindow,
	loadExternalUsEquitySma200Map,
	resolveThreeEngineTargetNotional,
} from "./usEquityThreeEngines";
import {
	type UsEquityPreMarketGateDecision,
	checkUsEquityPreMarketSymbolEntry,
	resolveUsEquityPreMarketGate,
} from "./usEquityPreMarketGate";

const logger = createLogger({
	name: "us-equity-portfolio-planner",
	level: "info",
});

const dbClient = createClient({
	url: process.env.DATABASE_URL || "file:./.voltagent/trading.db",
});

let cycleTableReady: Promise<void> | null = null;

export interface UsEquityBenchmarkMetric {
	symbol: string;
	available: boolean;
	price: number | null;
	return4h: number | null;
	return24h: number | null;
	ema20: number | null;
	ema50: number | null;
	trend: "bullish" | "bearish" | "neutral" | "unknown";
}

export interface UsEquityHoldingReview {
	positionId: string;
	symbol: string;
	contract: string;
	side: TokenizedStockContractSide;
	leverage: number;
	quantity: number;
	entryPrice: number;
	markPrice: number;
	indexPrice: number | null;
	marginUsdt: number;
	notionalUsdt: number;
	unrealizedPnl: number;
	pnlPct: number;
	stopLoss: number | null;
	takeProfit: number | null;
	nativeStopOrderId: string | null;
	protected: boolean;
	holdingHours: number;
	maxHoldingHours: number | null;
	openedAt: string;
	executionMode: string;
	strategy?: string;
	autoManagePaused?: boolean;
	externalObserveOnly?: boolean;
}

export interface UsEquityCandidateBudget {
	ok: boolean;
	reason?: string;
	leverage: number;
	marginUsdt: number;
	notionalUsdt: number;
	quantity: number;
	riskUsd: number;
}

export interface UsEquityWaitTarget {
	symbol: string;
	side: TokenizedStockContractSide;
	targetLow: number;
	targetHigh: number;
	reason: string;
	expiresAt?: string;
}

export interface UsEquityCandidateMetric {
	xsecBatchSymbols?: string[];
	xsecQuote?: { signalRefPrice: number; liveBid: number; liveAsk: number; deviationBps: number;
		stopLoss: number; takeProfit: number; valid: boolean };
	symbol: string;
	contract: string;
	baseSymbol: string;
	sector: { id: string; label: string };
	side: TokenizedStockContractSide;
	price: number;
	bid: number;
	ask: number;
	spreadBps: number;
	depthUsdt: number;
	markPrice: number | null;
	indexPrice: number | null;
	indexDeviationBps: number | null;
	fundingRate: number | null;
	quoteVolume24h: number | null;
	changePercent24h: number | null;
	ema20: number | null;
	ema50: number | null;
	ema20DistPct: number | null;
	sessionVwap: number | null;
	vwapDistAtr: number | null;
	atr14: number | null;
	atrPct: number | null;
	return4h: number | null;
	return24h: number | null;
	relativeStrengthVsQqq: number | null;
	stopLoss: number;
	takeProfit: number;
	score: number;
	quantSignal: UsEquityQuantSignal | null;
	quantDiagnostics: UsEquityStrategyCheckDiagnostic[];
	correlatedMembers: string[];
	recheckTriggered?: boolean;
	budget: UsEquityCandidateBudget;
	context: {
		overallBias: string;
		eventRiskLevel: string;
		trendDirection: string;
		newsDirection: string;
		confidence: number | null;
		keyEvents: string[];
	} | null;
}

export interface UsEquityRestingOrderReview {
	id: string;
	orderId: string | null;
	symbol: string;
	contract: string;
	side: TokenizedStockContractSide;
	limitPrice: number;
	currentPrice: number | null;
	distancePct: number | null;
	quantity: number;
	leverage: number;
	marginUsdt: number;
	stopLoss: number;
	takeProfit: number | null;
	invalidationPrice: number;
	runawayPrice: number;
	strategy: string | null;
	expiresAt: string;
	remainingMinutes: number;
	canCancel?: boolean;
	executionMode: string;
	status: string;
}

export interface UsEquityPortfolioSnapshot {
	discovery?:SupplyReport;
	xsecTargets?: XsecLeg[];
	xsecCapacity?: ReturnType<typeof xsecCapacity>;
	cycleId: string;
	asOf: number;
	asOfIso: string;
	environment: string;
	executionMode: TokenizedStockContractSettings["executionMode"];
	decisionMode: UsEquityDecisionMode;
	session: TokenizedStockSessionInfo;
	sessionRisk: TokenizedStockSessionRiskProfile;
	benchmarks: {
		spy: UsEquityBenchmarkMetric;
		qqq: UsEquityBenchmarkMetric;
	};
	preMarketGate?: UsEquityPreMarketGateDecision | null;
	account: {
		budgetUsdt: number;
		usedMarginUsdt: number;
		remainingMarginUsdt: number;
		openCount: number;
		restingCount: number;
		maxConcurrentPositions: number;
		maxSectorPositions: number;
		maxLeverage: number;
		riskPercent: number;
		restingLimitEnabled: boolean;
		restingMaxConcurrent: number;
		restingMaxTtlMinutes: number;
		restingMaxDistancePct: number;
		availableCashUsdt: number | null;
	};
	holdings: UsEquityHoldingReview[];
	restingOrders: UsEquityRestingOrderReview[];
	candidates: UsEquityCandidateMetric[];
	strategyExits?: UsEquityPlanExit[];
	activeWaitTarget?: UsEquityWaitTarget | null;
	excluded: Array<{ symbol: string; reason: string }>;
	blocks: string[];
}

export interface UsEquityPlanSelect {
	symbol: string;
	side: TokenizedStockContractSide;
	confidence: number;
	strategy?: string;
	execution?: "market" | "limit";
	limitPrice?: number;
	ttlMinutes?: number;
	invalidationPrice?: number;
	thesis: string;
	invalidation: string;
}

export interface UsEquityPlanOrderReview {
	orderId: string;
	action: "keep" | "cancel";
	reason: string;
}

export interface UsEquityPlanExit {
	positionId: string;
	action: "close" | "reduce";
	percent: number;
	reason: string;
}

export interface UsEquityPortfolioPlan {
	mode: "hold" | "enter" | "manage" | "wait";
	select?: UsEquityPlanSelect;
	waitTarget?: UsEquityWaitTarget;
	orderReviews?: UsEquityPlanOrderReview[];
	exits: UsEquityPlanExit[];
	rationale: string;
	waitFor: string;
}

export interface UsEquityAdjudicatedPlan {
	plan: UsEquityPortfolioPlan;
	source: "llm" | "quant_direct" | "baseline_fallback";
	rejectedReasons: string[];
}

import { equityStatus } from "./receiptSync";
export interface UsEquityCycleActionReceipt {
	entryCheckMs?: number;
	entryBlock?: string;
 state?:string; intentId?:string;
	type: "open" | "close" | "place_limit" | "cancel_limit" | "protection";
	symbol: string;
	positionId?: string;
	side?: TokenizedStockContractSide;
	success: boolean;
	dryRun?: boolean;
	message: string;
	orderId?: string;
}

export interface UsEquityPortfolioCycleRecord {
	id: string;
	environment: string;
	executionMode: string;
	session: string;
	status: "executed" | "partial" | "reconciling" | "resting" | "expired" | "cancelled" | "unfilled" | "rejected" | "wait" | "hold" | "blocked" | "failed";
	model: string;
	usage: Record<string, unknown> | null;
	snapshot: UsEquityPortfolioSnapshot | null;
	baseline: UsEquityPortfolioPlan | null;
	proposal: UsEquityAdjudicatedPlan | null;
	actions: UsEquityCycleActionReceipt[];
	reason: string;
	asOf: string;
	updatedAt: string;
}

const rawPlanSchema = z.object({
	mode: z.enum(["hold", "enter", "manage", "wait"]).default("hold"),
	select: z
		.object({
			symbol: z.string().min(1),
			side: z.enum(["long", "short"]),
			confidence: z.number().min(0).max(1),
			execution: z.enum(["market", "limit"]).optional().default("market"),
			limitPrice: z.number().positive().optional(),
			ttlMinutes: z.number().min(10).max(720).optional(),
			invalidationPrice: z.number().positive().optional(),
			thesis: z.string().optional().default(""),
			invalidation: z.string().optional().default(""),
		})
		.optional(),
	waitTarget: z
		.object({
			symbol: z.string().min(1),
			side: z.enum(["long", "short"]),
			targetLow: z.number().positive(),
			targetHigh: z.number().positive(),
			reason: z.string().optional().default(""),
		})
		.optional(),
	orderReviews: z
		.array(
			z.object({
				orderId: z.string().min(1),
				action: z.enum(["keep", "cancel"]).default("keep"),
				reason: z.string().optional().default(""),
			}),
		)
		.optional()
		.default([]),
	exits: z
		.array(
			z.object({
				positionId: z.string().min(1),
				action: z.enum(["close", "reduce"]).default("close"),
				percent: z.number().min(10).max(100).optional().default(100),
				reason: z.string().optional().default(""),
			}),
		)
		.optional()
		.default([]),
	rationale: z.string().optional().default(""),
	waitFor: z.string().optional().default(""),
});

function num(value: unknown, fallback = 0): number {
	const n = Number(value);
	return Number.isFinite(n) ? n : fallback;
}

function optNum(value: unknown): number | null {
	if (value === null || value === undefined || value === "") return null;
	const n = Number(value);
	return Number.isFinite(n) ? n : null;
}

function clipText(value: unknown, maxLen: number): string {
	const s = String(value ?? "").replace(/\s+/g, " ").trim();
	return s.length > maxLen ? `${s.slice(0, maxLen - 1)}…` : s;
}

function normalizeCandleRows(rawCandles: unknown[]): Array<{ t: number; o: number; h: number; l: number; c: number; v: number }> {
	return (Array.isArray(rawCandles) ? rawCandles : [])
		.map((row) => {
			if (Array.isArray(row)) {
				return {
					t: num(row[0]),
					o: num(row[1]),
					h: num(row[2]),
					l: num(row[3]),
					c: num(row[4]),
					v: num(row[5]),
				};
			}
			const r = row && typeof row === "object" ? (row as Record<string, unknown>) : {};
			return {
				t: num(r.t ?? r.time ?? r.timestamp),
				o: num(r.o ?? r.open),
				h: num(r.h ?? r.high),
				l: num(r.l ?? r.low),
				c: num(r.c ?? r.close),
				v: num(r.v ?? r.volume),
			};
		})
		.filter((c) => c.o > 0 && c.h > 0 && c.l > 0 && c.c > 0)
		.sort((a, b) => a.t - b.t);
}

function computeEma(values: number[], period: number): number | null {
	if (values.length < period) return null;
	const k = 2 / (period + 1);
	let ema = values.slice(0, period).reduce((a, b) => a + b, 0) / period;
	for (let i = period; i < values.length; i++) {
		ema = values[i] * k + ema * (1 - k);
	}
	return Number.isFinite(ema) ? ema : null;
}

function computeAtr14(bars: Array<{ h: number; l: number; c: number }>): number | null {
	if (bars.length < 15) return null;
	const trs: number[] = [];
	for (let i = 1; i < bars.length; i++) {
		const prevClose = bars[i - 1].c;
		const tr = Math.max(
			bars[i].h - bars[i].l,
			Math.abs(bars[i].h - prevClose),
			Math.abs(bars[i].l - prevClose),
		);
		if (Number.isFinite(tr) && tr >= 0) trs.push(tr);
	}
	if (trs.length < 14) return null;
	const slice = trs.slice(-14);
	return slice.reduce((a, b) => a + b, 0) / slice.length;
}

function parseBookLevels(raw: unknown): Array<{ price: number; size: number }> {
	if (!Array.isArray(raw)) return [];
	const out: Array<{ price: number; size: number }> = [];
	for (const row of raw) {
		if (Array.isArray(row)) {
			const price = num(row[0]);
			const size = Math.abs(num(row[1]));
			if (price > 0 && size > 0) out.push({ price, size });
		} else if (row && typeof row === "object") {
			const r = row as Record<string, unknown>;
			const price = num(r.price ?? r.p);
			const size = Math.abs(num(r.size ?? r.s ?? r.amount ?? r.quantity ?? r.q));
			if (price > 0 && size > 0) out.push({ price, size });
		}
	}
	return out;
}

async function loadBenchmarkWithBars(
	client: Pick<IExchangeClient,"getFuturesCandles">,
	symbol: string,
	contract: string,
	nowMs: number = Date.now(),
): Promise<{ metric: UsEquityBenchmarkMetric; bars1h: NormalizedEquityCandle[] }> {
	try {
		const rawCandles = await client.getFuturesCandles(contract, "1h", 180);
		const closed1h = dropUnclosedEquityCandles(normalizeEquityCandles(rawCandles), 3_600_000, nowMs);
		const normalized1h = filterEquityCandlesBySession(closed1h);
		const bars = closed1h;
		if (bars.length < 25) {
			return {
				metric: {
					symbol,
					available: false,
					price: bars.length ? bars[bars.length - 1].c : null,
					return4h: null,
					return24h: null,
					ema20: null,
					ema50: null,
					trend: "unknown",
				},
				bars1h: normalized1h,
			};
		}
		const closes = bars.map((b) => b.c);
		const last = closes[closes.length - 1];
		const c4 = closes[Math.max(0, closes.length - 5)];
		const c24 = closes[Math.max(0, closes.length - 25)];
		const return4h = c4 > 0 ? (last - c4) / c4 : null;
		const return24h = c24 > 0 ? (last - c24) / c24 : null;
		const ema20 = computeEma(closes, 20);
		const ema50 = computeEma(closes, 50);
		let trend: UsEquityBenchmarkMetric["trend"] = "neutral";
		if (ema20 !== null && ema50 !== null) {
			const gap = (ema20 - ema50) / ema50;
			if (gap > 0.002 && last >= ema20) trend = "bullish";
			else if (gap < -0.002 && last <= ema20) trend = "bearish";
		}
		return {
			metric: {
				symbol,
				available: true,
				price: Number(last.toFixed(4)),
				return4h: return4h !== null ? Number(return4h.toFixed(5)) : null,
				return24h: return24h !== null ? Number(return24h.toFixed(5)) : null,
				ema20: ema20 !== null ? Number(ema20.toFixed(4)) : null,
				ema50: ema50 !== null ? Number(ema50.toFixed(4)) : null,
				trend,
			},
			bars1h: normalized1h,
		};
	} catch {
		return {
			metric: {
				symbol,
				available: false,
				price: null,
				return4h: null,
				return24h: null,
				ema20: null,
				ema50: null,
				trend: "unknown",
			},
			bars1h: [],
		};
	}
}

async function ensureCycleTable(): Promise<void> {
	if (!cycleTableReady) {
		cycleTableReady = dbClient
			.executeMultiple(`
CREATE TABLE IF NOT EXISTS tokenized_stock_contract_cycles (
  id TEXT PRIMARY KEY,
  environment TEXT NOT NULL,
  execution_mode TEXT NOT NULL,
  session TEXT NOT NULL,
  status TEXT NOT NULL,
  model TEXT NOT NULL DEFAULT '',
  usage_json TEXT,
  snapshot_json TEXT,
  baseline_json TEXT,
  proposal_json TEXT,
  actions_json TEXT NOT NULL DEFAULT '[]',
  reason TEXT NOT NULL DEFAULT '',
  as_of TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_tokenized_stock_contract_cycles_as_of
  ON tokenized_stock_contract_cycles(as_of DESC);
`)
			.then(() => undefined)
			.catch((err) => {
				cycleTableReady = null;
				throw err;
			});
	}
	await cycleTableReady;
}

export async function saveUsEquityCycleRecord(record: UsEquityPortfolioCycleRecord): Promise<void> {
	await ensureCycleTable();
	await dbClient.execute({
		sql: `INSERT OR REPLACE INTO tokenized_stock_contract_cycles
		      (id, environment, execution_mode, session, status, model, usage_json, snapshot_json, baseline_json, proposal_json, actions_json, reason, as_of, updated_at)
		      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		args: [
			record.id,
			record.environment,
			record.executionMode,
			record.session,
			record.status,
			record.model,
			record.usage ? JSON.stringify(record.usage) : null,
			record.snapshot ? JSON.stringify(record.snapshot) : null,
			record.baseline ? JSON.stringify(record.baseline) : null,
			record.proposal ? JSON.stringify(record.proposal) : null,
			JSON.stringify(record.actions || []),
			record.reason,
			record.asOf,
			record.updatedAt,
		],
	});
}

function safeParseJson<T>(raw: unknown, fallback: T): T {
	if (typeof raw !== "string" || !raw.trim()) return fallback;
	try {
		return JSON.parse(raw) as T;
	} catch {
		return fallback;
	}
}

function mapCycleRow(row: Record<string, unknown>): UsEquityPortfolioCycleRecord {
	return {
		id: String(row.id || ""),
		environment: String(row.environment || ""),
		executionMode: String(row.execution_mode || "dry_run"),
		session: String(row.session || "closed"),
		status: (String(row.status || "hold") as UsEquityPortfolioCycleRecord["status"]),
		model: String(row.model || ""),
		usage: safeParseJson<Record<string, unknown> | null>(row.usage_json, null),
		snapshot: safeParseJson<UsEquityPortfolioSnapshot | null>(row.snapshot_json, null),
		baseline: safeParseJson<UsEquityPortfolioPlan | null>(row.baseline_json, null),
		proposal: safeParseJson<UsEquityAdjudicatedPlan | null>(row.proposal_json, null),
		actions: safeParseJson<UsEquityCycleActionReceipt[]>(row.actions_json, []),
		reason: String(row.reason || ""),
		asOf: String(row.as_of || ""),
		updatedAt: String(row.updated_at || ""),
	};
}

export async function listTokenizedStockCycles(limit = 20): Promise<UsEquityPortfolioCycleRecord[]> {
	await ensureCycleTable();
	const safeLimit = Math.max(1, Math.min(50, Math.floor(limit || 20)));
	const res = await dbClient.execute({
		sql: "SELECT * FROM tokenized_stock_contract_cycles ORDER BY as_of DESC LIMIT ?",
		args: [safeLimit],
	});
	return (res.rows as unknown as Record<string, unknown>[]).map(mapCycleRow);
}

export async function listTokenizedStockCyclesPaged(options: {
	page?: number;
	pageSize?: number;
} = {}): Promise<{
	items: UsEquityPortfolioCycleRecord[];
	total: number;
	page: number;
	pageSize: number;
	totalPages: number;
}> {
	await ensureCycleTable();
	const pageSize = Math.max(1, Math.min(50, Math.floor(options.pageSize || 6)));
	const countRes = await dbClient.execute("SELECT COUNT(*) AS cnt FROM tokenized_stock_contract_cycles");
	const total = Number((countRes.rows[0] as any)?.cnt || 0);
	const totalPages = Math.max(1, Math.ceil(total / pageSize));
	const page = Math.max(1, Math.min(totalPages, Math.floor(options.page || 1)));
	const offset = (page - 1) * pageSize;
	const res = await dbClient.execute({
		sql: "SELECT * FROM tokenized_stock_contract_cycles ORDER BY as_of DESC LIMIT ? OFFSET ?",
		args: [pageSize, offset],
	});
	return {
		items: (res.rows as unknown as Record<string, unknown>[]).map(mapCycleRow),
		total,
		page,
		pageSize,
		totalPages,
	};
}

async function readOrbTradedSymbolsToday(
	etDayKey: string,
	executionMode: string,
	nowMs: number,
): Promise<Set<string>> {
	const traded = new Set<string>();
	if (!etDayKey) return traded;
	try {
		const sinceIso = new Date(nowMs - 28 * 3_600_000).toISOString();
		const res = await dbClient.execute({
			sql: `SELECT symbol, timestamp, metadata_json FROM tokenized_stock_contract_trades
			      WHERE type = 'open' AND source LIKE '%orb_30m_regular%' AND timestamp >= ?`,
			args: [sinceIso],
		});
		for (const row of res.rows || []) {
			const metaRaw = String((row as any).metadata_json || "");
			if (executionMode !== "dry_run" && metaRaw.includes('"dry_run"')) continue;
			const tsMs = Date.parse(String((row as any).timestamp || ""));
			if (!Number.isFinite(tsMs)) continue;
			if (getUsEquityEasternDayKey(new Date(tsMs)) === etDayKey) {
				const sym = String((row as any).symbol || "").trim().toUpperCase();
				if (sym) traded.add(sym);
			}
		}
	} catch {}
	return traded;
}

async function readXSecLastRebalanceDay(): Promise<string> {
	try {
		const res = await dbClient.execute({
			sql: "SELECT value FROM system_config WHERE key = 'us_equity:xsec_last_rebalance_day' LIMIT 1",
			args: [],
		});
		return String((res.rows[0] as any)?.value || "").trim();
	} catch {
		return "";
	}
}

async function writeXSecLastRebalanceDay(dayKey: string): Promise<void> {
	try {
		await dbClient.execute({
			sql: `INSERT INTO system_config (key, value, updated_at) VALUES ('us_equity:xsec_last_rebalance_day', ?, ?)
			      ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
			args: [dayKey, new Date().toISOString()],
		});
	} catch {
		logger.warn("横截面再平衡日期写入失败");
	}
}

function countTradingDaysSince(rthBars: RthDailyBar[], lastDayKey: string): number {
	if (!lastDayKey) return 999;
	return rthBars.filter((b) => b.dayKey > lastDayKey).length;
}

function resolveStrategyMaxHoldingHours(strategy: string | undefined, defaultHours: number): number {
	if (strategy === "xsec_momentum") return Math.max(defaultHours, 360);
	if (strategy === "ibs_rsi2_daily") return Math.max(defaultHours, 168);
	if (strategy === "crypto_proxy_zscore") return 96;
	if (strategy === "orb_30m_regular") return Math.min(defaultHours, 24);
	return defaultHours;
}

function inferHoldingStrategy(pos: { source?: string; metadata?: Record<string, unknown> }): string {
	const metaStrat = String(pos.metadata?.strategy || pos.metadata?.strategyId || "").trim().toLowerCase();
	if (metaStrat) return metaStrat;
	const src = String(pos.source || "").toLowerCase();
	if (src.includes("xsec_momentum")) return "xsec_momentum";
	if (src.includes("ibs_rsi2_daily")) return "ibs_rsi2_daily";
	if (src.includes("crypto_proxy_zscore")) return "crypto_proxy_zscore";
	if (src.includes("orb_30m_regular")) return "orb_30m_regular";
	if (src.includes("midterm_4h_trend")) return "midterm_4h_trend";
	return "";
}

// Use the same shared caps as final order admission. Count all strategies,
// including managed/observed positions and orders awaiting reconciliation.
function xsecCapacity(settings: TokenizedStockContractSettings, sizeMultiplier: number,
	positions: TokenizedStockContractPosition[], orders: Pick<TokenizedStockRestingOrder, "contract" | "marginUsdt" | "strategy">[],
	rankedCount: number, availableCash: number | null) {
	const { maxConcurrentPositions } = settings;
	const targetCount = balancedXsecSize(maxConcurrentPositions, rankedCount);
	const caps = resolveThreeEngineMarginCaps({
		strategy:"xsec_momentum", maxSymbolMarginPct:settings.maxSymbolMarginPct,
		maxTotalMarginPct:settings.maxTotalMarginPct, sessionSizeMultiplier:sizeMultiplier,
	});
	const remainingPositionSlots = Math.max(0, maxConcurrentPositions - occupiedEquityContracts(positions, orders).size);
	const remainingOrderSlots = settings.restingLimitEnabled
		? Math.max(0, settings.restingMaxConcurrent - orders.length) : null;
	const used = [...positions, ...orders].reduce((sum, p) => sum + p.marginUsdt, 0);
	const remaining = Math.max(0, settings.budgetUsdt * caps.totalMarginPct - used);
	const cash = settings.executionMode !== "dry_run" && availableCash !== null ? availableCash : remaining;
	const managed = positions.filter(p => inferHoldingStrategy(p) === "xsec_momentum");
	const otherCount = occupiedEquityContracts(
		positions.filter(p => inferHoldingStrategy(p) !== "xsec_momentum"),
		orders.filter(o => o.strategy !== "xsec_momentum"),
	).size;
	const targetSlots = Math.max(0, maxConcurrentPositions - otherCount);
	return {
		maxConcurrentPositions, remainingPositionSlots, remainingOrderSlots,
		slots: Math.min(remainingPositionSlots, remainingOrderSlots ?? remainingPositionSlots),
		remainingMarginUsdt: remaining,
		availableMarginUsdt: Math.max(0, Math.min(remaining, cash)),
		symbolMarginCapUsdt: settings.budgetUsdt * caps.symbolMarginPct,
		heldLongs: managed.filter(p=>p.side === "long").length,
		heldShorts: managed.filter(p=>p.side === "short").length,
		targetCount,
		targetShortfall: Math.max(0, targetCount - targetSlots),
		maxBalancedTargetLegs: balancedXsecSize(targetSlots, targetCount),
	};
}

function xsecFills(positions: TokenizedStockContractPosition[], mode: string, environment: string) {
	const managed = positions.filter(p => inferHoldingStrategy(p) === "xsec_momentum");
	if (managed.some(p => isExternalObserveOnlyPosition(p) || isTokenizedStockAutoManagePaused(p) ||
		(mode !== "dry_run" && (p.metadata?.executionMode !== mode || p.metadata.executionEnvironment !== environment ||
			!p.nativeStopOrderId || !(Number(p.stopLoss) > 0))))) return null;
	return managed.map(p => ({symbol:p.symbol, side:p.side, quantity:p.quantity,
		requested:Number(p.metadata?.requestedEntryQuantity)}));
}

// Settlement only. Never expose a prior ranking to the entry planner. A final
// GTX fill can arrive after the last closing-window decision but before expiry.
export async function xsecSettlementTargets(snapshot: UsEquityPortfolioSnapshot): Promise<XsecLeg[]> {
	if (snapshot.executionMode === "dry_run") return [];
	if (snapshot.xsecTargets?.length) return snapshot.xsecTargets;
	const report = snapshot.discovery;
	if (report?.mode !== "authorized" || report.xsec !== "outside_window") return [];
	const { day, close } = tradingWindow(snapshot.asOf);
	const minutes = classifyTokenizedStockSession(new Date(snapshot.asOf)).minutesOfDay;
	if (!close || minutes < close || report.window.day !== day) return [];
	if (await readXSecLastRebalanceDay() === day) return [];
	const end = snapshot.asOf - snapshot.asOf % 60000 - (minutes - close) * 60000;
	const begin = end - 45 * 60000;
	await ensureCycleTable();
	// Check the latest cycle even if it failed to rank. Skipping it would allow
	// an earlier complete sample to mask missing data or a changed policy.
	const { rows } = await dbClient.execute({
		sql: `SELECT snapshot_json FROM tokenized_stock_contract_cycles
		      WHERE as_of >= ? AND as_of < ? ORDER BY as_of DESC, rowid DESC LIMIT 1`,
		args: [new Date(begin).toISOString(), new Date(end).toISOString()],
	});
	const last = safeParseJson<UsEquityPortfolioSnapshot | null>(rows[0]?.snapshot_json, null);
	const prior = last?.discovery;
	if (!last || !(last.asOf >= begin && last.asOf < end) || last.environment !== snapshot.environment ||
		last.executionMode !== snapshot.executionMode || prior?.mode !== "authorized" || prior.xsec !== "ranked" ||
		prior.scope !== report.scope || prior.revision !== report.revision ||
		!prior.window?.closing || prior.window.day !== day || prior.window.close !== close) return [];
	const targets = last.xsecTargets;
	return Array.isArray(targets) && targets.length === XSEC_RANKS_PER_SIDE * 2 &&
		targets.every(t => t?.symbol && (t.side === "long" || t.side === "short")) ? targets : [];
}

export async function captureUsEquityPortfolioSnapshot(options: {
	client?: IExchangeClient;
	settings?: TokenizedStockContractSettings;
	universe?: TokenizedStockUniverseResult;
	nowMs?: number;
} = {}): Promise<UsEquityPortfolioSnapshot> {
	const nowMs = options.nowMs ?? Date.now();
	const startedAt=Date.now();
	const asOfIso = new Date(nowMs).toISOString();
	const cycleId = `eqc_${nowMs.toString(36)}_${randomUUID().slice(0, 8)}`;
	const settings = options.settings || (await getTokenizedStockContractSettings());
	const session = classifyTokenizedStockSession(new Date(nowMs));
	const sessionRisk = getSessionRiskProfile(session);
	const client =
		options.client ||
		(settings.executionMode === "dry_run"
			? createExchangeClient()
			: createExchangeClientForExecutionMode(settings.executionMode));
	const universe =
		options.universe || (await getTokenizedStockContractUniverse({ client }));
	const activeOrders = await listTokenizedStockRestingOrders({ activeOnly: true }).catch(() => null);
	const state = await getTokenizedStockContractState({ tradesLimit: 20, refreshMarket: false });
	const activeRestingRaw = activeOrders ?? [];
	const excluded: Array<{ symbol: string; reason: string }> = universe.blocked.map((b) => ({
		symbol: b.symbol,
		reason: b.reasonCode,
	}));
	// Entry scope is independent of the positions and orders we must still review.
	const policy = await readPolicy("tokenized_equity_derivative", settings.executionMode).catch(() => null);
	const authorized=policy?.equityDiscoveryMode==="authorized";
	const env=quantEnvironment();
	const window=tradingWindow(nowMs);
	const closing=authorized?window.closing:isUsEquityClosingWindow(session);
	const network=settings.executionMode==="dry_run"?env.network:settings.executionMode;
	const directoryOk=universe.exchange==="binance"&&env.exchange==="binance"&&network===env.network&&universe.directoryStatus==="available";
	const selection=equityUniverse(policy,universe.tradable,item=>!authorized||(
		directoryOk&&settings.enabled&&verifiedEquity(item.raw)&&item.raw.network===network&&
		item.symbol===item.raw.symbol&&item.contract===item.baseSymbol+"_USDT"&&item.symbol===item.baseSymbol+"USDT"&&
		settings.watchlist.some(w=>w.contract===item.contract)));
	const {entries:entryContracts,expected}=selection;
	excluded.push(...selection.excluded);
	const entrySymbols = entryContracts.map(item => item.symbol);
	const contexts = await getLatestTokenizedStockContextBySymbols(
		entrySymbols,
	).catch(() => ({} as Record<string, TokenizedStockContextSnapshot>));

	const hasIbsStrategy = settings.enabledStrategies.includes("ibs_rsi2_daily");
	const hasXSecStrategy = settings.enabledStrategies.includes("xsec_momentum");
	const hasCrossProxyStrategy = settings.enabledStrategies.includes("crypto_proxy_zscore");
	const manageProxy = state.positions.some(pos => inferHoldingStrategy(pos) === "crypto_proxy_zscore");
	const needLong1hHistory = hasIbsStrategy || hasXSecStrategy || hasCrossProxyStrategy;

	const supply=authorized?createEquitySupply(client,nowMs,entryContracts.map(i=>i.contract),needLong1hHistory,closing&&hasXSecStrategy):undefined;
	const historyClient:Pick<IExchangeClient,"getFuturesCandles">=supply?{
		getFuturesCandles:(contract,tf="1h",limit=180)=>supply.bars(contract,tf,limit,"equityContext")
	}:client;
	const tickerFor=(contract:string)=>supply?supply.ticker(contract):client.getFuturesTicker(contract);
	const needIntraday=settings.enabledStrategies.some(s=>!["ibs_rsi2_daily","crypto_proxy_zscore","xsec_momentum"].includes(s));
	const needProxy=manageProxy||(hasCrossProxyStrategy&&(!authorized||entryContracts.some(r=>US_EQUITY_CRYPTO_PROXY_BASES.has(r.baseSymbol))));
	let proxyState=needProxy?"pending":"unused";
	// Dry-run and other-network snapshots cannot establish evidence for this execution owner.
	const accountRead = settings.executionMode !== "dry_run" && env.network === network && env.exchange === "binance"
		? inspectEntryAccount(dbClient, () => client.getFuturesAccount()).then(result => result.account)
		: client.getFuturesAccount();
	const [accountInfo, [spyLoaded, qqqLoaded, externalSma200Map, btcCandlesRaw, xsecLastRebalanceDay]] =
		await withEntryAccount(accountRead.catch(() => null), () => Promise.all([
		loadBenchmarkWithBars(historyClient, "SPYUSDT", "SPY_USDT", nowMs),
		loadBenchmarkWithBars(historyClient, "QQQUSDT", "QQQ_USDT", nowMs),
		hasIbsStrategy&&(!authorized||closing)&&entrySymbols.length>0
			? loadExternalUsEquitySma200Map(entrySymbols, { nowMs })
			: Promise.resolve({} as ExternalUsEquitySma200Map),
		needProxy
			? historyClient.getFuturesCandles("BTC_USDT", "1h", 240).catch(() => [])
			: Promise.resolve([]),
		hasXSecStrategy ? readXSecLastRebalanceDay() : Promise.resolve(""),
	]));
	const spy = spyLoaded.metric;
	const qqq = qqqLoaded.metric;
	const btcClosed1h = hasCrossProxyStrategy || manageProxy
		? dropUnclosedEquityCandles(normalizeEquityCandles(btcCandlesRaw), 3_600_000, nowMs)
		: [];

	const etDayKey = getUsEquityEasternDayKey(new Date(nowMs));
	const orbTradedToday = await readOrbTradedSymbolsToday(etDayKey, settings.executionMode, nowMs);
	const crossProxyCooldownSet = hasCrossProxyStrategy
		? await readProxyStops(dbClient, settings.executionMode, env.id, nowMs)
		: new Set<string>();
	const preMarketGate = await resolveUsEquityPreMarketGate({
		dayKey: etDayKey,
		mode: settings.preMarketGateMode,
		aiEnabled: settings.preMarketAiAdvisorEnabled && entryContracts.length>0,
		spyBars1h: spyLoaded.bars1h,
		qqqBars1h: qqqLoaded.bars1h,
		watchlistSymbols: entrySymbols,
		contexts,
	});

	const availableCashUsdt = optNum(accountInfo?.available);
	const blocks: string[] = [];
	if (!activeOrders) blocks.push("resting_orders_unavailable");
	if(!entryContracts.length)blocks.push("no_eligible_contracts");
	if (!settings.enabled) blocks.push("module_disabled");
	if (!sessionRisk.allowNewEntries && !hasCrossProxyStrategy) blocks.push(`session_${session.session}`);
	if (session.session === "overnight" && !settings.allowOvernightEntries && !hasCrossProxyStrategy) {
		blocks.push("overnight_entries_disabled");
	}
	if (settings.weekendGuardMode !== "allow" && isUsEquityPreWeekendWindow(session) && !hasCrossProxyStrategy) {
		blocks.push("pre_weekend_guard");
	}
	if (preMarketGate.mode !== "off" && preMarketGate.effectiveRiskScale <= 0 && !hasXSecStrategy && !hasIbsStrategy && !hasCrossProxyStrategy) {
		blocks.push("premarket_gate_paused");
	}
	if (settings.executionMode === "live" && !settings.liveEnabled) blocks.push("live_gate_closed");

	// Read active wait-recheck target from most recent cycle (valid within 4 hours)
	const recentCycles = await listTokenizedStockCycles(5).catch(() => []);
	let activeWaitTarget: UsEquityWaitTarget | null = null;
	const latestWait = recentCycles[0]?.proposal?.plan?.waitTarget;
	if (latestWait && entrySymbols.includes(latestWait.symbol)) {
		const expMs = latestWait.expiresAt ? Date.parse(latestWait.expiresAt) : Date.parse(recentCycles[0].asOf) + 4 * 3_600_000;
		if (Number.isFinite(expMs) && expMs > nowMs) {
			activeWaitTarget = latestWait;
		}
	}

	const holdings: UsEquityHoldingReview[] = [];
	let usedMarginUsdt = 0;
	for (const pos of state.positions) {
		usedMarginUsdt += pos.marginUsdt;
		const ticker = await tickerFor(pos.contract).catch(() => null);
		const liveMark = num(ticker?.markPrice ?? ticker?.last ?? ticker?.price, pos.markPrice || pos.entryPrice);
		const indexPrice = optNum(ticker?.indexPrice ?? ticker?.index_price);
		const mult = Math.max(0, num(pos.metadata?.quantoMultiplier, 1)) || 1;
		const dir = pos.side === "long" ? 1 : -1;
		const unrealizedPnl = (liveMark - pos.entryPrice) * pos.quantity * mult * dir;
		const pnlPct = pos.marginUsdt > 0 ? (unrealizedPnl / pos.marginUsdt) * 100 : 0;
		const openedMs = Date.parse(pos.openedAt);
		const holdingHours = Number.isFinite(openedMs) ? Math.max(0, (nowMs - openedMs) / 3_600_000) : 0;
		const mode = String(pos.metadata?.executionMode || "dry_run");
		holdings.push({
			positionId: pos.positionId,
			symbol: pos.symbol,
			contract: pos.contract,
			side: pos.side,
			leverage: pos.leverage,
			quantity: pos.quantity,
			entryPrice: pos.entryPrice,
			markPrice: liveMark,
			indexPrice,
			marginUsdt: pos.marginUsdt,
			notionalUsdt: pos.notionalUsdt,
			unrealizedPnl: Number(unrealizedPnl.toFixed(4)),
			pnlPct: Number(pnlPct.toFixed(2)),
			stopLoss: pos.stopLoss ?? null,
			takeProfit: pos.takeProfit ?? null,
			nativeStopOrderId: pos.nativeStopOrderId ?? null,
			protected: mode === "dry_run" ? Boolean(pos.stopLoss) : Boolean(pos.stopLoss && pos.nativeStopOrderId),
			holdingHours: Number(holdingHours.toFixed(2)),
			maxHoldingHours: pos.maxHoldingHours ?? settings.maxHoldingHours,
			openedAt: pos.openedAt,
			executionMode: mode,
			strategy: inferHoldingStrategy(pos) || undefined,
			autoManagePaused: isTokenizedStockAutoManagePaused(pos),
			externalObserveOnly: isExternalObserveOnlyPosition(pos),
		});
	}

	const restingOrders: UsEquityRestingOrderReview[] = [];
	for (const ro of activeRestingRaw) {
		usedMarginUsdt += ro.marginUsdt;
		const ticker = await tickerFor(ro.contract).catch(() => null);
		const currentPrice = optNum(ticker?.last ?? ticker?.markPrice ?? ticker?.price);
		const distancePct =
			currentPrice && currentPrice > 0
				? Number((Math.abs(currentPrice - ro.limitPrice) / currentPrice * 100).toFixed(2))
				: null;
		const expMs = Date.parse(ro.expiresAt);
		const remainingMinutes = Number.isFinite(expMs) ? Math.max(0, Math.round((expMs - nowMs) / 60_000)) : 0;
		restingOrders.push({
			id: ro.id,
			orderId: ro.orderId,
			symbol: ro.symbol,
			contract: ro.contract,
			side: ro.side,
			limitPrice: ro.limitPrice,
			currentPrice,
			distancePct,
			quantity: ro.quantity,
			leverage: ro.leverage,
			marginUsdt: ro.marginUsdt,
			stopLoss: ro.stopLoss,
			takeProfit: ro.takeProfit,
			invalidationPrice: ro.invalidationPrice,
			runawayPrice: ro.runawayPrice,
			strategy: ro.strategy,
			expiresAt: ro.expiresAt,
			remainingMinutes,
			canCancel: ro.executionMode === settings.executionMode && (ro.executionMode === "dry_run" || ro.environment === env.id) &&
				canPlannerCancelRestingOrder(ro),
			executionMode: ro.executionMode,
			status: ro.status,
		});
	}

	const heldContracts = occupiedEquityContracts(holdings);
	const restingContracts = occupiedEquityContracts(restingOrders);
	const occupiedCount = new Set([...heldContracts, ...restingContracts]).size;
	const openSectorCounts = new Map<string, number>();
	for (const h of holdings) {
		const sec = getUsEquitySector(h.symbol);
		openSectorCounts.set(sec.id, (openSectorCounts.get(sec.id) || 0) + 1);
	}
	for (const r of restingOrders) {
		const sec = getUsEquitySector(r.symbol);
		openSectorCounts.set(sec.id, (openSectorCounts.get(sec.id) || 0) + 1);
	}
	const remainingTotalMargin = Math.max(0, settings.budgetUsdt * settings.maxTotalMarginPct - usedMarginUsdt);
	const maxDeviationPct = Math.max(
		0.005,
		Number.parseFloat(process.env.TOKENIZED_STOCK_CONTRACT_MAX_PRICE_DEVIATION_PCT || "0.05") || 0.05,
	);
	const managementHistory = new Set(state.positions.filter(pos =>
		["ibs_rsi2_daily", "crypto_proxy_zscore"].includes(inferHoldingStrategy(pos)),
	).map(pos => pos.contract));
	const hourlySeriesByBase = new Map<string, unknown[]>();
	if (holdings.length > 0) {
		await Promise.all(
			holdings.map(async (h) => {
				const hCandles = await historyClient.getFuturesCandles(h.contract, "1h", managementHistory.has(h.contract) ? 650 : 80).catch(() => []);
				hourlySeriesByBase.set(h.contract.replace(/_USDT$/, ""), hCandles);
			}),
		);
	}

	const candidates: UsEquityCandidateMetric[] = [];
	const strategyExits: UsEquityPlanExit[] = [];
	const rthDailyBySymbol: Record<string, RthDailyBar[]> = {};
	const closed1hBySymbol = new Map<string, NormalizedEquityCandle[]>();
	const tickBySymbol: Record<string, number> = {};
	const metadata=new Map<string,Awaited<ReturnType<IExchangeClient["getContractInfo"]>>>();

	// Bounded 4-way concurrent prefetch across entry contracts to prevent linear latency
	// growth when the US equity universe scales, while keeping evaluation order deterministic.
	const EQUITY_FETCH_CONCURRENCY = 4;
	const prefetchedMarket = new Map<
		string,
		{
			data?: [any, any, any, any, any, any];
			error?: unknown;
		}
	>();
	for (let i = 0; i < entryContracts.length; i += EQUITY_FETCH_CONCURRENCY) {
		const chunk = entryContracts.slice(i, i + EQUITY_FETCH_CONCURRENCY);
		await Promise.all(
			chunk.map(async (item) => {
				try {
					const candle1hLimit = needLong1hHistory ? 650 : 180;
					const holdingHistory = managementHistory.has(item.contract) ? hourlySeriesByBase.get(item.baseSymbol) : undefined;
					const data = await Promise.all([
						tickerFor(item.contract),
						withConsumer("equityStrategy", () => client.getOrderBook(item.contract, 10)),
						holdingHistory?.length ? holdingHistory : supply ? supply.bars(item.contract, "1h", candle1hLimit) : client.getFuturesCandles(item.contract, "1h", candle1hLimit),
						supply ? (needIntraday ? supply.bars(item.contract, "15m", 600).catch(() => []) : []) : client.getFuturesCandles(item.contract, "15m", 600).catch(() => []),
						client.getContractInfo(item.contract).catch(() => null),
						supply && closing && (hasXSecStrategy || (hasIbsStrategy && US_EQUITY_IBS_CORE_BASES.has(item.baseSymbol))) ? supply.daily(item.contract).catch(() => []) : [],
					]);
					prefetchedMarket.set(item.symbol, { data });
				} catch (error) {
					prefetchedMarket.set(item.symbol, { error });
				}
			}),
		);
	}

	for (const item of entryContracts) {
		try {
			const prefetched = prefetchedMarket.get(item.symbol);
			if (prefetched?.error) throw prefetched.error;
			const [ticker, orderBook, rawCandles1h, rawCandles15m, info, daily] = prefetched!.data!;
			hourlySeriesByBase.set(item.baseSymbol, Array.isArray(rawCandles1h) ? rawCandles1h : []);
			if(info)metadata.set(item.contract,info);
			const rules = readContractQuantityRules(info || item.raw, "market");
			if(supply){
				const quoteAt=Number(orderBook?.exchangeTimestamp);
				const received=options.nowMs===undefined?Date.now():nowMs+(Date.now()-startedAt);
				if(!Number.isSafeInteger(quoteAt)||quoteAt>received+MAX_EXCHANGE_CLOCK_SKEW_MS||received-quoteAt>=30000){
					excluded.push({symbol:item.symbol,reason:"stale_quote"});continue;
				}
			}
			const tick = num(info?.priceTick ?? info?.tickSize ?? (item.raw as any)?.tickSize, 0.01);
			tickBySymbol[item.symbol] = tick;
			const minNotional = num(info?.minNotional ?? (item.raw as any)?.minNotional, 5);
			const bids = parseBookLevels((orderBook as any)?.bids);
			const asks = parseBookLevels((orderBook as any)?.asks);
			const bid = bids[0]?.price || 0;
			const ask = asks[0]?.price || 0;
			const price = num(ticker?.last ?? ticker?.markPrice ?? ticker?.price, bid && ask ? (bid + ask) / 2 : 0);
			if (!(price > 0) || !(bid > 0) || !(ask > 0) || ask < bid) {
				excluded.push({ symbol: item.symbol, reason: "invalid_quote" });
				continue;
			}
			const mid = (bid + ask) / 2;
			const spreadBps = ((ask - bid) / mid) * 10_000;
			const depthUsdt = [...bids, ...asks].reduce((s, lvl) => s + lvl.price * lvl.size * rules.multiplier, 0);
			const markPrice = optNum(ticker?.markPrice ?? ticker?.mark_price);
			const indexPrice = optNum(ticker?.indexPrice ?? ticker?.index_price);
			const indexDeviationBps =
				indexPrice && indexPrice > 0 ? ((price - indexPrice) / indexPrice) * 10_000 : null;
			const fundingRate = optNum(ticker?.fundingRate ?? ticker?.funding_rate);
			const quoteVolume24h = optNum(ticker?.quoteVolume24h ?? ticker?.quoteVolume);
			const changePercent24h = optNum(ticker?.changePercent24h ?? ticker?.priceChangePercent);

			if(supply&&(!rawCandles1h.length||rawCandles1h.at(-1)?.t!==Math.floor(nowMs/3600000)*3600000-3600000)){
				excluded.push({symbol:item.symbol,reason:"stale_hourly"});continue;
			}
			const bars = normalizeCandleRows(rawCandles1h);
			const closes = bars.map((b) => b.c);
			const ema20 = computeEma(closes, 20);
			const ema50 = computeEma(closes, 50);
			const atr14 = computeAtr14(bars) ?? price * 0.015;
			const atrPct = price > 0 ? (atr14 / price) * 100 : null;
			const c4 = closes.length >= 5 ? closes[closes.length - 5] : 0;
			const c24 = closes.length >= 25 ? closes[closes.length - 25] : 0;
			const return4h = c4 > 0 ? (price - c4) / c4 : null;
			const return24h = c24 > 0 ? (price - c24) / c24 : null;
			const relativeStrengthVsQqq =
				return24h !== null && qqq.return24h !== null ? return24h - qqq.return24h : null;

			const ctx = contexts[item.symbol] || null;
			const sector = getUsEquitySector(item.symbol);

			// 严格剔除尚未收盘的最后一根 15m 与 1h K 线，避免盘中暴跌/急拉半截 K 线误触发追单
			const closed15m = dropUnclosedEquityCandles(
				normalizeEquityCandles(Array.isArray(rawCandles15m) ? rawCandles15m : []),
				900_000,
				nowMs,
			);
			const closed1h = dropUnclosedEquityCandles(
				normalizeEquityCandles(Array.isArray(rawCandles1h) ? rawCandles1h : []),
				3_600_000,
				nowMs,
			);
			closed1hBySymbol.set(item.symbol, closed1h);
			const rthDaily = supply?daily:
				hasIbsStrategy || hasXSecStrategy
					? buildRthDailyBarsFromCandles(closed1h, 4)
					: [];
			if (rthDaily.length > 0) rthDailyBySymbol[item.symbol] = rthDaily;

			const enabledLegacyStrategies = settings.enabledStrategies.filter(
				(s) =>
					s !== "ibs_rsi2_daily" &&
					s !== "xsec_momentum" &&
					s !== "crypto_proxy_zscore" &&
					(s !== "orb_30m_regular" || !orbTradedToday.has(item.symbol)),
			);

			// Run multi-strategy US Equity Quant Engine (legacy 4 strategies + new IBS/CrossProxy)
			const quantEval =
				enabledLegacyStrategies.length > 0
					? evaluateUsEquityQuantSignals({
							symbol: item.symbol,
							candles15m: closed15m,
							candles1h: closed1h,
							enabledStrategies: enabledLegacyStrategies,
							stopAtrMult: settings.stopAtrMult,
							takeProfitRMultiple: settings.takeProfitRMultiple,
							tickSize: tick,
							nowMs,
							session,
							benchmarkTrend: { spy: spy.trend, qqq: qqq.trend },
							spreadBps,
						})
					: {
							bestSignal: null as UsEquityQuantSignal | null,
							diagnostics: [] as UsEquityStrategyCheckDiagnostic[],
							features: { sessionVwap: null, vwapDistAtr: null, filteredBars15m: 0, filteredBars1h: closed1h.length },
						};

			let quantSignal: UsEquityQuantSignal | null = quantEval.bestSignal;
			if (hasIbsStrategy && US_EQUITY_IBS_CORE_BASES.has(item.baseSymbol)) {
				const ibsEval = evaluateIbsRsi2DailySignal({
					symbol: item.symbol,
					rthDailyBars: rthDaily,
					bypassClosingWindow:authorized&&closing,
					session,
					tickSize: tick,
					externalSma200Map,
					stopAtrMult: Math.max(2.0, settings.stopAtrMult),
				});
				quantEval.diagnostics.push({
					strategy: "ibs_rsi2_daily",
					enabled: true,
					triggered: Boolean(ibsEval.signal),
					side: ibsEval.signal?.side,
					score: ibsEval.signal?.score,
					reason: ibsEval.reason,
				});
				if (ibsEval.signal && (!quantSignal || ibsEval.signal.score > quantSignal.score)) {
					quantSignal = ibsEval.signal;
				}
			}
			if (hasCrossProxyStrategy && US_EQUITY_CRYPTO_PROXY_BASES.has(item.baseSymbol)) {
				const aligned=alignedProxy(closed1h,btcClosed1h,nowMs);
				proxyState=aligned?"aligned":"misaligned";
				const zEval = authorized&&!aligned?{signal:null,reason:"proxy_time_mismatch"}:evaluateCryptoProxyZScoreSignal({
					symbol: item.symbol,
					stockCandles1h: closed1h,
					btcCandles1h: btcClosed1h,
					tickSize: tick,
					winHours: 168,
					entryZ: 2.4,
					stopZ: 4.0,
				});
				const blocked = zEval.signal && proxyStopBlock(crossProxyCooldownSet, item.symbol, zEval.signal.side);
				const effectiveZSignal = blocked ? null : zEval.signal;
				quantEval.diagnostics.push({
					strategy: "crypto_proxy_zscore",
					enabled: true,
					triggered: Boolean(effectiveZSignal),
					side: effectiveZSignal?.side,
					score: effectiveZSignal?.score,
					reason: blocked ? proxyMessages[blocked] : zEval.reason,
				});
				if (effectiveZSignal && (!quantSignal || effectiveZSignal.score > quantSignal.score)) {
					quantSignal = effectiveZSignal;
				}
			}
			if (orbTradedToday.has(item.symbol) && settings.enabledStrategies.includes("orb_30m_regular")) {
				quantEval.diagnostics.push({
					strategy: "orb_30m_regular",
					enabled: true,
					triggered: false,
					reason: "当日该标的已执行过 1 次 ORB，按日内单次上限跳过重复入场",
				});
			}

			// Reconcile closed-bar quantSignal against live market price and orderbook:
			// 1. Invalidate stale signals whose stopLoss has already been breached by live price.
			// 2. Refresh or clear stale suggestedLimitPrice that is no longer passive on the live book
			//    so the LLM is never nudged into submitting an invalid Post-Only limit price.
			if (quantSignal) {
				const stopBreached =
					(quantSignal.side === "long" && price <= quantSignal.stopLoss) ||
					(quantSignal.side === "short" && price >= quantSignal.stopLoss);
				if (stopBreached) {
					quantEval.diagnostics.push({
						strategy: quantSignal.strategy,
						enabled: true,
						triggered: false,
						side: quantSignal.side,
						reason: `现价 ${price.toFixed(4)} 已穿破信号止损位 ${quantSignal.stopLoss.toFixed(4)}，跳过过期信号`,
					});
					quantSignal = null;
				} else if (typeof quantSignal.suggestedLimitPrice === "number" && quantSignal.suggestedLimitPrice > 0) {
					const limitStop = quantSignal.limitStopLoss ?? quantSignal.stopLoss;
					const maxRestDist =
						quantSignal.strategy === "midterm_4h_trend"
							? Math.max(settings.restingMaxDistancePct || 3.0, 4.5)
							: settings.restingMaxDistancePct || 3.0;
					const isPassiveOnLiveBook = (lim: number) =>
						lim > 0 &&
						(quantSignal!.side === "long"
							? lim < ask && lim > limitStop && bid > 0 && ((bid - lim) / bid) * 100 <= maxRestDist
							: lim > bid && lim < limitStop && ask > 0 && ((lim - ask) / ask) * 100 <= maxRestDist);
					if (!isPassiveOnLiveBook(quantSignal.suggestedLimitPrice)) {
						const isThreeEngine =
							quantSignal.strategy === "xsec_momentum" ||
							quantSignal.strategy === "ibs_rsi2_daily" ||
							quantSignal.strategy === "crypto_proxy_zscore";
						const refreshedLimit = isThreeEngine
							? quantSignal.side === "long"
								? alignOrderPrice(Math.min(bid, ask - tick), tick, "down")
								: alignOrderPrice(Math.max(ask, bid + tick), tick, "up")
							: undefined;
						quantSignal = {
							...quantSignal,
							suggestedLimitPrice:
								refreshedLimit !== undefined && isPassiveOnLiveBook(refreshedLimit)
									? refreshedLimit
									: undefined,
						};
					}
				}
			}

			// Deterministic direction & stops (prefer verified quantSignal when present;
			// never allow stale context overallBias to flip a verified quantSignal to the opposite side)
			let side: TokenizedStockContractSide = quantSignal?.side ?? "long";
			if (!quantSignal) {
				if (ema20 !== null && ema50 !== null) {
					side = ema20 >= ema50 ? "long" : "short";
				} else if (return4h !== null) {
					side = return4h >= 0 ? "long" : "short";
				}
				if (ctx?.overallBias === "short_only") side = "short";
				if (ctx?.overallBias === "long_only") side = "long";
			}

			const stopDistance = Math.max(atr14 * settings.stopAtrMult, price * 0.008);
			const rawStop = side === "long" ? price - stopDistance : price + stopDistance;
			const rawTp =
				side === "long"
					? price + stopDistance * settings.takeProfitRMultiple
					: price - stopDistance * settings.takeProfitRMultiple;
			const stopLoss =
				quantSignal && quantSignal.side === side
					? quantSignal.stopLoss
					: alignOrderPrice(rawStop, tick, side === "long" ? "down" : "up");
			const takeProfit =
				quantSignal && quantSignal.side === side
					? quantSignal.takeProfit
					: alignOrderPrice(rawTp, tick, side === "long" ? "up" : "down");

			// Correlation against open equity holdings (reusing src/quant/correlation.ts)
			let correlatedMembers: string[] = [];
			if (holdings.length > 0) {
				const corr = await quantCorrelation(
					{ symbol: item.baseSymbol, side },
					holdings.map((h) => ({
						symbol: h.contract.replace(/_USDT$/, ""),
						side: h.side,
						notional: h.notionalUsdt,
						risk: h.stopLoss ? Math.abs(h.entryPrice - h.stopLoss) * h.quantity : h.marginUsdt,
					})),
					async (s) => hourlySeriesByBase.get(s) ?? [],
					nowMs,
				).catch(() => null);
				if (corr && corr.members.length > 1) {
					correlatedMembers = corr.members
						.map((m) => m.symbol)
						.filter((sym) => sym !== item.baseSymbol);
				}
			}

			// Check wait-recheck trigger
			// Do not let a strategy-less wait target reauthorize a stopped proxy.
			const proxyWaitBlock = !quantSignal && hasCrossProxyStrategy && US_EQUITY_CRYPTO_PROXY_BASES.has(item.baseSymbol)
				? proxyStopBlock(crossProxyCooldownSet, item.symbol, side) : undefined;
			const recheckTriggered = Boolean(
				!proxyWaitBlock && activeWaitTarget &&
					activeWaitTarget.symbol === item.symbol &&
					activeWaitTarget.side === side &&
					price >= Math.min(activeWaitTarget.targetLow, activeWaitTarget.targetHigh) &&
					price <= Math.max(activeWaitTarget.targetLow, activeWaitTarget.targetHigh),
			);

			// Route A Pre-Market Regime & Event Gate check (shared 1:1 with Backtest Lab)
			const stockBars1hWeekday = filterEquityCandlesBySession(closed1h);
			const preMarketCheck = checkUsEquityPreMarketSymbolEntry({
				gate: preMarketGate,
				symbol: item.symbol,
				side,
				stockBars1h: stockBars1hWeekday,
			});
			const gateRiskMult = preMarketCheck.allowed ? preMarketCheck.riskScale : 0;

			// Deterministic risk-based sizing (aligned 1:1 with Backtest Lab for 3-engine strategies)
			const targetRiskUsd =
				settings.budgetUsdt *
				(settings.riskPercent / 100) *
				sessionRisk.sizeMultiplier *
				gateRiskMult;
			const stopPct = Math.abs(price - stopLoss) / price;
			const leverage = Math.max(1, Math.min(settings.maxLeverage, 2));
			const stratId = quantSignal?.strategy;
			const stratMarginCaps = resolveThreeEngineMarginCaps({
				strategy: stratId,
				maxSymbolMarginPct: settings.maxSymbolMarginPct,
				maxTotalMarginPct: settings.maxTotalMarginPct,
				sessionSizeMultiplier: sessionRisk.sizeMultiplier,
			});
			const effectiveSymMarginCap = settings.budgetUsdt * stratMarginCaps.symbolMarginPct;
			const effectiveRemainingTotalMargin = Math.max(
				0,
				settings.budgetUsdt * stratMarginCaps.totalMarginPct - usedMarginUsdt,
			);
			const maxMarginAllowed = Math.min(
				effectiveSymMarginCap * Math.max(0.1, gateRiskMult || 1),
				effectiveRemainingTotalMargin,
			);
			const maxNotionalByMargin = maxMarginAllowed * leverage;
			const riskBasedNotional =
				stratId === "ibs_rsi2_daily" || stratId === "crypto_proxy_zscore"
					? resolveThreeEngineTargetNotional({
							strategy: stratId,
							baseCapital: settings.budgetUsdt,
							riskPercent: settings.riskPercent,
							stopPct,
							sizeMultiplier: stratId === "crypto_proxy_zscore" ? 1 : Math.max(0.5, sessionRisk.sizeMultiplier),
							maxSymbolNotional: effectiveSymMarginCap * leverage,
						})
					: stopPct > 0
						? targetRiskUsd / stopPct
						: 0;
			const desiredNotional = Math.min(riskBasedNotional, maxNotionalByMargin);
			const rawQty = desiredNotional > 0 ? desiredNotional / (price * rules.multiplier) : 0;
			const quantity = floorOrderQuantity(rawQty, rules.step, rules.max);
			const finalNotional = quantity * price * rules.multiplier;
			const finalMargin = finalNotional / leverage;
			const actualRiskUsd = finalNotional * stopPct;

			const isCrossProxySig = quantSignal?.strategy === "crypto_proxy_zscore";
			const isEventSymbolBlocked = !preMarketCheck.allowed && preMarketCheck.reasonCode === "premarket_event_symbol_blocked";
			let budgetReason: string | undefined;
			if(authorized&&window.blocked&&!isCrossProxySig)budgetReason="calendar_closed_or_unknown";
			else if (!sessionRisk.allowNewEntries && !isCrossProxySig) budgetReason = "session_closed";
			else if (session.session === "overnight" && !settings.allowOvernightEntries && !isCrossProxySig) budgetReason = "overnight_entries_disabled";
			else if (settings.weekendGuardMode !== "allow" && isUsEquityPreWeekendWindow(session) && !isCrossProxySig) budgetReason = "pre_weekend_guard";
			else if (isEventSymbolBlocked) budgetReason = "premarket_event_symbol_blocked";
			else if (!preMarketCheck.allowed && !isCrossProxySig && quantSignal?.strategy !== "ibs_rsi2_daily") budgetReason = preMarketCheck.reasonCode || "premarket_gate_paused";
			else if (heldContracts.has(item.contract)) budgetReason = "already_held";
			else if (restingContracts.has(item.contract)) budgetReason = "already_resting";
			else if (proxyWaitBlock) budgetReason = proxyWaitBlock;
			else if (occupiedCount >= settings.maxConcurrentPositions) budgetReason = "max_concurrent_positions";
			else if ((openSectorCounts.get(sector.id) || 0) >= settings.maxSectorPositions) budgetReason = "sector_limit_exceeded";
			else if (ctx?.overallBias === "no_new_position") budgetReason = "context_no_new_position";
			else if (ctx?.eventRiskLevel === "high") budgetReason = "context_event_risk_high";
			else if (spreadBps > sessionRisk.maxSpreadBps) budgetReason = "spread_too_wide";
			else if (
				sessionRisk.referencePolicy === "hard_block" &&
				(!indexPrice || Math.abs(price - indexPrice) / indexPrice > maxDeviationPct)
			) {
				budgetReason = !indexPrice ? "reference_required" : "reference_deviation_too_wide";
			} else if (!(quantity >= rules.min) || !meetsMinimumNotional(quantity * rules.multiplier, price, minNotional)) {
				budgetReason = "below_min_notional";
			} else if (depthUsdt < finalNotional * sessionRisk.depthMultiplier) {
				budgetReason = "depth_insufficient";
			} else if (
				settings.executionMode !== "dry_run" &&
				availableCashUsdt !== null &&
				availableCashUsdt < finalMargin
			) {
				budgetReason = "insufficient_available_cash";
			}

			const ema20DistPct =
				ema20 !== null && ema20 > 0
					? Number(
							(
								((side === "long" ? price - ema20 : ema20 - price) / ema20) *
								100
							).toFixed(3),
						)
					: null;
			// 远离 1H EMA20 超过 2.0% 时施加超涨/超跌惩罚，杜绝“跌越深分越高”诱导地板追空
			const overextensionPenalty =
				ema20DistPct !== null && ema20DistPct > 2.0 ? (ema20DistPct - 2.0) * 3.5 : 0;

			const momentumScore =
				((return4h ?? 0) * (side === "long" ? 1 : -1) * 100) +
				((relativeStrengthVsQqq ?? 0) * (side === "long" ? 1 : -1) * 60) -
				spreadBps * 0.08 -
				overextensionPenalty +
				(quantSignal ? quantSignal.score * 0.15 : 0) +
				(recheckTriggered ? 4 : 0);

			candidates.push({
				symbol: item.symbol,
				contract: item.contract,
				baseSymbol: item.baseSymbol,
				sector,
				side,
				price: Number(price.toFixed(4)),
				bid: Number(bid.toFixed(4)),
				ask: Number(ask.toFixed(4)),
				spreadBps: Number(spreadBps.toFixed(2)),
				depthUsdt: Number(depthUsdt.toFixed(2)),
				markPrice: markPrice !== null ? Number(markPrice.toFixed(4)) : null,
				indexPrice: indexPrice !== null ? Number(indexPrice.toFixed(4)) : null,
				indexDeviationBps: indexDeviationBps !== null ? Number(indexDeviationBps.toFixed(2)) : null,
				fundingRate: fundingRate !== null ? Number(fundingRate.toFixed(6)) : null,
				quoteVolume24h: quoteVolume24h !== null ? Number(quoteVolume24h.toFixed(2)) : null,
				changePercent24h: changePercent24h !== null ? Number(changePercent24h.toFixed(2)) : null,
				ema20: ema20 !== null ? Number(ema20.toFixed(4)) : null,
				ema50: ema50 !== null ? Number(ema50.toFixed(4)) : null,
				ema20DistPct,
				sessionVwap: quantEval.features.sessionVwap,
				vwapDistAtr: quantEval.features.vwapDistAtr,
				atr14: Number(atr14.toFixed(4)),
				atrPct: atrPct !== null ? Number(atrPct.toFixed(3)) : null,
				return4h: return4h !== null ? Number(return4h.toFixed(5)) : null,
				return24h: return24h !== null ? Number(return24h.toFixed(5)) : null,
				relativeStrengthVsQqq:
					relativeStrengthVsQqq !== null ? Number(relativeStrengthVsQqq.toFixed(5)) : null,
				stopLoss,
				takeProfit,
				score: Number(momentumScore.toFixed(3)),
				quantSignal,
				quantDiagnostics: quantEval.diagnostics,
				correlatedMembers,
				recheckTriggered,
				budget: {
					ok: !budgetReason,
					reason: budgetReason,
					leverage,
					marginUsdt: Number(finalMargin.toFixed(4)),
					notionalUsdt: Number(finalNotional.toFixed(4)),
					quantity,
					riskUsd: Number(actualRiskUsd.toFixed(4)),
				},
				context: ctx
					? {
							overallBias: ctx.overallBias,
							eventRiskLevel: ctx.eventRiskLevel,
							trendDirection: ctx.trendDirection,
							newsDirection: ctx.newsDirection,
							confidence: ctx.confidence,
							keyEvents: ctx.keyEvents.slice(0, 3),
						}
					: null,
			});
		} catch (err) {
			excluded.push({
				symbol: item.symbol,
				reason: err instanceof Error ? err.message : String(err),
			});
		}
	}

	// 3B. 横截面波动率调整动量 L3/S3（需聚合全池 RTH 日线后统一排名，并在美东尾盘 10 交易日再平衡）
	let capacity: ReturnType<typeof xsecCapacity> | undefined;
	const xsecTargets: XsecLeg[] = [];
	const xsecOpenPositions = state.positions.filter((p) => inferHoldingStrategy(p) === "xsec_momentum");
	const sampleDaily = Object.values(rthDailyBySymbol)[0] || [];
	const xsecDaysSinceLast = countTradingDaysSince(sampleDaily, xsecLastRebalanceDay);
	const skipFridayXSecRebalance = settings.weekendGuardMode !== "allow" && session.dayOfWeek === 5;
	// 新上市不满 35 自然日（无法凑齐 22 个完整 RTH 交易日）的合约自动隔离出 XSec 排名样本，避免新股入池拖垮全盘再平衡；
	// 已成熟标的若出现历史缺失仍按 incomplete 严格阻断，防止残缺数据破坏多空排名。
	const YOUNG_LISTING_MS = 35 * 86_400_000;
	const youngListingSymbols = new Set<string>();
	for (const item of entryContracts) {
		const rawListed = Number(item.raw?.listedAt ?? item.raw?.onboardDate ?? 0);
		if (Number.isFinite(rawListed) && rawListed > 0 && nowMs - rawListed < YOUNG_LISTING_MS) {
			youngListingSymbols.add(item.symbol);
		}
	}
	const evaluated = candidates.map((c) => c.symbol);
	const xsecExpected = expected.filter((sym) => !youngListingSymbols.has(sym));
	const evaluatedMature = evaluated.filter((sym) => !youngListingSymbols.has(sym));
	const rthDailyForXsec: Record<string, RthDailyBar[]> = {};
	for (const [sym, bars] of Object.entries(rthDailyBySymbol)) {
		if (!youngListingSymbols.has(sym)) rthDailyForXsec[sym] = bars;
	}
	const complete = xsecExpected.length > 0 && fullSample(xsecExpected, rthDailyForXsec, evaluatedMature);
	const xsecInWindow = hasXSecStrategy && closing && !skipFridayXSecRebalance;
	const xsecRebalanceDue =
		xsecInWindow && (xsecDaysSinceLast >= 10 || xsecLastRebalanceDay === etDayKey || xsecOpenPositions.length === 0);

	let xsec=!hasXSecStrategy?"disabled":!xsecInWindow?"outside_window":authorized&&!complete?"incomplete":!xsecRebalanceDue?"not_due":"insufficient";
	const rebalanceExits=new Set<string>();
	if (xsecRebalanceDue && (!authorized||complete)) {
		// Keep the L3/S3 ranking, sizing and exit universe independent of entry slots.
		const topK = XSEC_RANKS_PER_SIDE;
		const xsecPlan = computeCrossSectionalMomentumPlan({
			rthDailyBySymbol: rthDailyForXsec,
			tickBySymbol,
			lookbackDays: 20,
			topK,
			stopAtrMult: Math.max(3.0, settings.stopAtrMult),
		});
		if (xsecPlan && (!authorized||xsecPlan.rankings.length===xsecExpected.length)) {
			xsec="ranked";
			const targetList = [...xsecPlan.longTargets, ...xsecPlan.shortTargets];
			capacity = xsecCapacity(settings, sessionRisk.sizeMultiplier, state.positions, activeRestingRaw,
				targetList.length, availableCashUsdt);
			const confirmed = activeOrders && xsecFills(state.positions, settings.executionMode, env.id);
			const pending = activeRestingRaw.filter(o => o.strategy === "xsec_momentum");
			const ranked = new Set(xsecPlan.rankings.map(row => row.symbol));
			const targetKeySet = new Set(targetList.map((t) => `${t.symbol}:${t.side}`));
			// 先将不再属于新 Top-K/Bottom-K 的旧 xsec 持仓列入退出清单（不触碰手动/外部仓/暂停托管仓）
			for (const pos of xsecOpenPositions) {
				if (isTokenizedStockAutoManagePaused(pos) || isExternalObserveOnlyPosition(pos)) continue;
				// Missing permission or history is not evidence of a rank change.
				if (!ranked.has(pos.symbol)) continue;
				if (!targetKeySet.has(`${pos.symbol}:${pos.side}`)) {
					rebalanceExits.add(pos.positionId);
					strategyExits.push({
						positionId: pos.positionId,
						action: "close",
						percent: 100,
						reason: `横截面动量 10日再平衡：${pos.symbol}(${pos.side}) 移出 Top${topK}/Bottom${topK} 目标池`,
					});
				}
			}
			// 将目标池中尚未持仓的标的注入候选信号（按多空对称目标敞口重算定仓并豁免单板块截断）
			const xsecSideCount = Math.max(1, xsecPlan.longTargets.length);
			for (const daily of targetList) {
				xsecTargets.push({symbol: daily.symbol, side: daily.side});
				const cand = candidates.find(c => c.symbol === daily.symbol);
				if (!cand) continue;
				const target = priceXsec(daily, cand, tickBySymbol[daily.symbol], settings.restingMaxDistancePct, settings.restingLimitEnabled);
				const book = daily.side === "long" ? cand.bid : cand.ask;
				cand.xsecQuote = {
					signalRefPrice: daily.price, liveBid: cand.bid, liveAsk: cand.ask,
					deviationBps: (book / daily.price - 1) * 10000,
					stopLoss: daily.stopLoss, takeProfit: daily.takeProfit, valid: !!target,
				};
				if (!target) {
					cand.quantDiagnostics.push({ strategy: "xsec_momentum", enabled: true, triggered: false,
						side: daily.side, score: 0, reason: "横截面实时盘口或保护价校验未通过" });
					continue;
				}
				const xsig = buildCrossSectionalQuantSignal(target, 20);
				cand.quantDiagnostics.push({
					strategy: "xsec_momentum",
					enabled: true,
					triggered: true,
					side: target.side,
					score: xsig.score,
					reason: xsig.reason,
				});
				if (!cand.quantSignal || xsig.score >= cand.quantSignal.score) {
					cand.side = target.side;
					cand.stopLoss = target.stopLoss;
					cand.takeProfit = target.takeProfit;
					cand.quantSignal = xsig;
					cand.score = Number((cand.score + xsig.score * 0.25).toFixed(3));
					const xStopPct = Math.abs(target.price - target.stopLoss) / target.price;
					const relWeight = Math.max(0.6, Math.min(1.5, target.invVolWeight * xsecSideCount));
					const xLeverage = Math.max(1, Math.min(settings.maxLeverage, 2));
					const xSymCapNotional = capacity.symbolMarginCapUsdt * xLeverage;
					const xRemainingTotalMargin = capacity.remainingMarginUsdt;
					const xDesired = Math.min(
						resolveThreeEngineTargetNotional({
							strategy: "xsec_momentum",
							baseCapital: settings.budgetUsdt,
							riskPercent: settings.riskPercent,
							stopPct: xStopPct,
							sizeMultiplier: relWeight,
							maxSymbolNotional: xSymCapNotional,
							sideCount: xsecSideCount,
						}),
						xRemainingTotalMargin * xLeverage,
					);
					const xContractInfo = supply?metadata.get(cand.contract):await client.getContractInfo?.(cand.contract).catch(() => null);
					const xRules = readContractQuantityRules(xContractInfo, settings.restingLimitEnabled ? "limit" : "market");
					const xMinNotional = Math.max(5, Number(xContractInfo?.minNotional || 5));
					const xQty = floorOrderQuantity(
						xDesired / (target.price * xRules.multiplier),
						xRules.step,
						xRules.max,
					);
					const xFinalNotional = xQty * target.price * xRules.multiplier;
					const xFinalMargin = xFinalNotional / xLeverage;
					if (xQty >= xRules.min && xFinalNotional >= xMinNotional) {
						cand.budget.leverage = xLeverage;
						cand.budget.quantity = xQty;
						cand.budget.notionalUsdt = Number(xFinalNotional.toFixed(4));
						cand.budget.marginUsdt = Number(xFinalMargin.toFixed(4));
						cand.budget.riskUsd = Number((xFinalNotional * xStopPct).toFixed(4));
					}
					const xRelaxableReasons = new Set([
						"equity_proxy_stop_cooldown",
						"equity_proxy_cooldown_unavailable",
						"premarket_gate_paused",
						"premarket_macro_bias_blocked",
						"premarket_stock_htf_blocked",
						"sector_limit_exceeded",
						"below_min_notional",
					]);
					if (!cand.budget.reason || xRelaxableReasons.has(cand.budget.reason)) {
						// 重新校验所有不可豁免的硬性流动性/事件/偏离/名义/现金风控，避免提前短路放行脏候选
						let xHardBlock: string | undefined;
						if (heldContracts.has(cand.contract)) xHardBlock = "already_held";
						else if (restingContracts.has(cand.contract)) xHardBlock = "already_resting";
						else if (!capacity.remainingPositionSlots) xHardBlock = "max_concurrent_positions";
						else if (cand.context?.overallBias === "no_new_position") {
							xHardBlock = "context_no_new_position";
						} else if (cand.context?.eventRiskLevel === "high") {
							xHardBlock = "context_event_risk_high";
						} else if (cand.spreadBps > sessionRisk.maxSpreadBps) {
							xHardBlock = "spread_too_wide";
						} else if (
							sessionRisk.referencePolicy === "hard_block" &&
							(!cand.indexPrice || Math.abs(cand.price - cand.indexPrice) / cand.indexPrice > maxDeviationPct)
						) {
							xHardBlock = !cand.indexPrice ? "reference_required" : "reference_deviation_too_wide";
						} else if (!(xQty >= xRules.min) || !meetsMinimumNotional(xQty * xRules.multiplier, target.price, xMinNotional)) {
							xHardBlock = "below_min_notional";
						} else if (cand.depthUsdt < xFinalNotional * sessionRisk.depthMultiplier) {
							xHardBlock = "depth_insufficient";
						} else if (
							settings.executionMode !== "dry_run" &&
							availableCashUsdt !== null &&
							availableCashUsdt < xFinalMargin
						) {
							xHardBlock = "insufficient_available_cash";
						}
						xHardBlock ??= confirmed ? xsecEntryBlock(targetList, confirmed, pending, target.side)
							: "xsec_holdings_changed";
						cand.budget.ok = !xHardBlock;
						cand.budget.reason = xHardBlock;
					}
				}
			}
		}
	}

	// 3C. 已有三引擎持仓的主动止盈 / 回归退出检查（IBS 破前高/5日、CrossProxy |Z|<=0.3/4.0/96h）
	for (const pos of state.positions) {
		if (isTokenizedStockAutoManagePaused(pos) || isExternalObserveOnlyPosition(pos)) continue;
		if (strategyExits.some((e) => e.positionId === pos.positionId)) continue;
		const strat = inferHoldingStrategy(pos);
		const openedMs = Date.parse(pos.openedAt);
		const holdingHours = Number.isFinite(openedMs) ? Math.max(0, (nowMs - openedMs) / 3_600_000) : 0;

		if (!managementHistory.has(pos.contract)) continue;
		// Never add management-only series to the cross-sectional ranking sample.
		const history = closed1hBySymbol.get(pos.symbol) ?? dropUnclosedEquityCandles(
			normalizeEquityCandles(hourlySeriesByBase.get(pos.contract.replace(/_USDT$/, "")) ?? []),
			3_600_000,
			nowMs,
		);
		if (strat === "ibs_rsi2_daily" && closing) {
			const bars = rthDailyBySymbol[pos.symbol] ?? (supply?await supply.daily(pos.contract).catch(()=>[]):buildRthDailyBarsFromCandles(history, 4));
			const ibsExit = evaluateIbsRsi2Exit({
				rthDailyBars: bars,
				entryDayKey: getUsEquityEasternDayKey(new Date(Number.isFinite(openedMs) ? openedMs : nowMs)),
				holdingHours,
			});
			if (ibsExit.shouldExit) {
				strategyExits.push({
					positionId: pos.positionId,
					action: "close",
					percent: 100,
					reason: ibsExit.detail || "IBS 均值回归止盈/到期平仓",
				});
			}
		} else if (strat === "crypto_proxy_zscore") {
			const s1h = history;
			if(authorized)proxyState=alignedProxy(s1h,btcClosed1h,nowMs)?"aligned":"misaligned";
			const stats = (!authorized||proxyState==="aligned")&&s1h.length >= 169 && btcClosed1h.length >= 169
				? computeCausalBtcResidualZScore(s1h, btcClosed1h, 168)
				: null;
			const zExit = evaluateCryptoProxyZScoreExit({
				side: pos.side,
				stats,
				holdingHours,
			});
			if (zExit.shouldExit) {
				strategyExits.push({
					positionId: pos.positionId,
					action: "close",
					percent: 100,
					reason: zExit.detail || "BTC 跨市场残差回归/超时平仓",
				});
			}
		}
	}

	candidates.sort(
		(a, b) =>
			Number(b.budget.ok) - Number(a.budget.ok) ||
			Number(Boolean(b.quantSignal)) - Number(Boolean(a.quantSignal)) ||
			b.score - a.score,
	);

	if (capacity) {
		const eligible = candidates.filter(c => c.budget.ok && c.xsecQuote?.valid && c.quantSignal?.strategy === "xsec_momentum");
		for (const leader of eligible) {
			const batch = xsecBatch(leader, eligible.filter(c=>c !== leader), xsecOpenPositions,
				capacity.slots, capacity.availableMarginUsdt);
			if (batch.length) leader.xsecBatchSymbols = batch.map(c=>c.symbol);
			else {
				leader.budget.ok = false;
				leader.budget.reason = "xsec_capacity_or_pair_unavailable";
			}
		}
	}

	const discovery:SupplyReport|undefined=policy&&policy.equityDiscoveryMode!=="off"?{
		mode:policy.equityDiscoveryMode??"off",scope:policy.scope,revision:policy.revision,at:nowMs,
		directory:universe.directoryStatus??"unavailable",eligible:entrySymbols,evaluated,
		missing:expected.filter(s=>!evaluated.includes(s)||(xsec==="incomplete"&&!(rthDailyBySymbol[s]?.length>=22))),
		xsec,window,proxy:proxyState,reads:supply?.stats,rebalanceExits:[...rebalanceExits],
		pausedRebalanceIds:authorized&&(!directoryOk||xsec==="incomplete"||xsec==="insufficient")?xsecOpenPositions.map(p=>p.positionId):[]
	}:undefined;
	if(discovery)publishSupply(discovery);
	return {
		discovery, xsecTargets, ...(capacity ? {xsecCapacity:capacity} : {}),
		cycleId,
		asOf: nowMs,
		asOfIso,
		environment: quantEnvironment().id,
		executionMode: settings.executionMode,
		decisionMode: settings.decisionMode,
		session,
		sessionRisk,
		benchmarks: { spy, qqq },
		preMarketGate,
		account: {
			budgetUsdt: settings.budgetUsdt,
			usedMarginUsdt: Number(usedMarginUsdt.toFixed(4)),
			remainingMarginUsdt: Number(remainingTotalMargin.toFixed(4)),
			openCount: holdings.length,
			restingCount: restingOrders.length,
			maxConcurrentPositions: settings.maxConcurrentPositions,
			maxSectorPositions: settings.maxSectorPositions,
			maxLeverage: settings.maxLeverage,
			riskPercent: settings.riskPercent,
			restingLimitEnabled: settings.restingLimitEnabled,
			restingMaxConcurrent: settings.restingMaxConcurrent,
			restingMaxTtlMinutes: settings.restingMaxTtlMinutes,
			restingMaxDistancePct: settings.restingMaxDistancePct,
			availableCashUsdt,
		},
		holdings,
		restingOrders,
		candidates,
		strategyExits,
		activeWaitTarget,
		excluded,
		blocks,
	};
}

export function baselineUsEquityPlan(snapshot: UsEquityPortfolioSnapshot): UsEquityPortfolioPlan {
	const autoExits = Array.isArray(snapshot.strategyExits) ? snapshot.strategyExits : [];
	if (snapshot.blocks.length > 0 && autoExits.length === 0) {
		return {
			mode: "hold",
			exits: [],
			rationale: `存在前置阻断项 (${snapshot.blocks.join(", ")})，本轮保持观望。`,
			waitFor: "等待美东可交易时段开启且阻断项消除后再评估。",
		};
	}
	const eligible = snapshot.blocks.length === 0 ? snapshot.candidates.filter((c) => c.budget.ok) : [];
	if (!eligible.length) {
		if (autoExits.length > 0) {
			return {
				mode: "manage",
				exits: autoExits,
				rationale: `策略主动退出触发 (${autoExits.length} 笔)：${autoExits.map((e) => e.reason).join("；")}`,
				waitFor: "平仓完成后等待下一轮策略信号。",
			};
		}
		return {
			mode: "hold",
			exits: [],
			rationale: "当前无满足流动性、标指偏离与仓位预算硬门槛的美股候选，本轮观望。",
			waitFor: "等待点差收敛、标指偏离回落或持仓槽位释放。",
		};
	}
	const best = eligible[0];
	if (best.quantSignal) {
		const canRest =
			snapshot.account.restingLimitEnabled &&
			snapshot.account.restingCount < snapshot.account.restingMaxConcurrent;
		const suggested = best.quantSignal.suggestedLimitPrice;
		const effectiveLimitStop = best.quantSignal.limitStopLoss ?? best.stopLoss;
		const isOrb = best.quantSignal.strategy === "orb_30m_regular";
		const isMidterm = best.quantSignal.strategy === "midterm_4h_trend";
		const isThreeEngine =
			best.quantSignal.strategy === "xsec_momentum" ||
			best.quantSignal.strategy === "ibs_rsi2_daily" ||
			best.quantSignal.strategy === "crypto_proxy_zscore";
		const maxRestDist = isMidterm
			? Math.max(snapshot.account.restingMaxDistancePct, 4.5)
			: snapshot.account.restingMaxDistancePct;
		const minRestDist = isOrb || isThreeEngine ? 0.01 : 0.08;
		const useLimit =
			canRest &&
			(isMidterm || isOrb || isThreeEngine) &&
			typeof suggested === "number" &&
			suggested > 0 &&
			((best.side === "long" &&
				suggested < best.ask &&
				suggested > effectiveLimitStop &&
				((best.bid - suggested) / best.bid) * 100 >= minRestDist &&
				((best.bid - suggested) / best.bid) * 100 <= maxRestDist) ||
				(best.side === "short" &&
					suggested > best.bid &&
					suggested < effectiveLimitStop &&
					((suggested - best.ask) / best.ask) * 100 >= minRestDist &&
					((suggested - best.ask) / best.ask) * 100 <= maxRestDist));
		const limitTtlMinutes = isOrb
			? Math.max(15, Math.min(180, snapshot.account.restingMaxTtlMinutes || 45))
			: isThreeEngine
				? Math.max(20, Math.min(60, snapshot.account.restingMaxTtlMinutes || 30))
				: Math.max(snapshot.account.restingMaxTtlMinutes, 240);
		return {
			mode: "enter",
			select: {
				symbol: best.symbol,
				side: best.side,
				strategy: best.quantSignal.strategy,
				execution: useLimit ? "limit" : "market",
				...(useLimit
					? {
							limitPrice: suggested,
							ttlMinutes: limitTtlMinutes,
							invalidationPrice: effectiveLimitStop,
						}
					: {}),
				confidence: Math.min(0.88, Math.max(snapshot.sessionRisk.minConfidence, best.quantSignal.score / 100)),
				thesis: `${best.quantSignal.strategy}: ${best.quantSignal.reason}`,
				invalidation: `触及止损位 ${useLimit ? effectiveLimitStop : best.stopLoss}`,
			},
			exits: autoExits,
			rationale: useLimit
				? `${best.quantSignal.strategy} 命中 ${best.symbol} (${best.side})，挂出 Post-Only(GTX) 限价单 @ ${suggested}（TTL ${limitTtlMinutes}m，止损 ${effectiveLimitStop}）。`
				: `量化策略 ${best.quantSignal.strategy} 命中 ${best.symbol} (${best.side})，盈亏比 ${best.quantSignal.rewardRisk}R，止损 ${best.stopLoss}。`,
			waitFor: useLimit
				? "等待被动限价单成交（成交后自动安装原生止损）或失效撤单。"
				: "跟踪币安原生止损、策略主动止盈与周期再平衡。",
		};
	}
	if (autoExits.length > 0) {
		return {
			mode: "manage",
			exits: autoExits,
			rationale: `策略主动退出触发 (${autoExits.length} 笔)：${autoExits.map((e) => e.reason).join("；")}`,
			waitFor: "平仓完成后等待下一轮策略信号。",
		};
	}
	if (snapshot.decisionMode === "quant_only" || (snapshot.decisionMode === "quant_ai" && !best.recheckTriggered)) {
		return {
			mode: "hold",
			exits: [],
			rationale:
				snapshot.decisionMode === "quant_only"
					? "纯量化模式下当前无策略信号触发，保持观望。"
					: "量化+AI 模式下当前无量化策略信号或等待区触发，保持观望（禁止无信号追单）。",
			waitFor: "等待已启用量化策略信号触发或回踩至目标观察区间。",
		};
	}
	if (best.score < 0.8) {
		return {
			mode: "hold",
			exits: [],
			rationale: `领先候选 ${best.symbol} 动量得分 ${best.score} 偏弱，继续观望。`,
			waitFor: `等待 ${best.symbol} 相对 QQQ 走强或趋势确立。`,
		};
	}
	return {
		mode: "enter",
		select: {
			symbol: best.symbol,
			side: best.side,
			confidence: Math.min(0.85, Math.max(snapshot.sessionRisk.minConfidence, 0.72)),
			thesis: `${best.symbol} ${best.side} 顺应小时结构，相对 QQQ 表现占优`,
			invalidation: `跌破/突破止损位 ${best.stopLoss}`,
		},
		exits: [],
		rationale: `基线选择 ${best.symbol} (${best.side})，止损 ${best.stopLoss}，目标 ${best.takeProfit}。`,
		waitFor: "跟踪币安原生止损与目标止盈触发情况。",
	};
}

export function buildUsEquityPortfolioPrompt(snapshot: UsEquityPortfolioSnapshot): string {
	// Keep every peer visible even if it fell outside the normal shortlist.
	const shortlist = snapshot.candidates.slice(0, 12);
	const peers = new Set(shortlist.flatMap(c => c.xsecBatchSymbols ?? []));
	shortlist.push(...snapshot.candidates.slice(12).filter(c=>peers.has(c.symbol)));
	const compact = {
		asOf: snapshot.asOfIso,
		executionMode: snapshot.executionMode,
		decisionMode: snapshot.decisionMode,
		session: {
			code: snapshot.session.session,
			label: snapshot.session.label,
			allowNewEntries: snapshot.sessionRisk.allowNewEntries,
			minConfidence: snapshot.sessionRisk.minConfidence,
			maxSpreadBps: snapshot.sessionRisk.maxSpreadBps,
			sizeMultiplier: snapshot.sessionRisk.sizeMultiplier,
		},
		benchmarks: snapshot.benchmarks,
		account: snapshot.account,
		xsecCapacity: snapshot.xsecCapacity,
		blocks: snapshot.blocks,
		mandatoryStrategyExits: snapshot.strategyExits || [],
		activeWaitTarget: snapshot.activeWaitTarget || null,
		holdings: snapshot.holdings
			.filter((h) => !h.externalObserveOnly && !h.autoManagePaused)
			.map((h) => ({
				positionId: h.positionId,
				symbol: h.symbol,
				side: h.side,
				entryPrice: h.entryPrice,
				markPrice: h.markPrice,
				pnlPct: h.pnlPct,
				stopLoss: h.stopLoss,
				takeProfit: h.takeProfit,
				holdingHours: h.holdingHours,
				maxHoldingHours: h.maxHoldingHours,
			})),
		restingOrders: snapshot.restingOrders.map((r) => ({
			orderId: r.id,
			symbol: r.symbol,
			side: r.side,
			limitPrice: r.limitPrice,
			currentPrice: r.currentPrice,
			distancePct: r.distancePct,
			stopLoss: r.stopLoss,
			takeProfit: r.takeProfit,
			remainingMinutes: r.remainingMinutes,
			canCancel: r.canCancel === true,
			strategy: r.strategy,
		})),
		candidates: shortlist.map((c) => ({
			symbol: c.symbol,
			sector: c.sector.label,
			side: c.side,
			price: c.price,
			bid: c.bid,
			ask: c.ask,
			indexPrice: c.indexPrice,
			indexDeviationBps: c.indexDeviationBps,
			spreadBps: c.spreadBps,
			fundingRate: c.fundingRate,
			return4h: c.return4h,
			return24h: c.return24h,
			rsVsQqq: c.relativeStrengthVsQqq,
			ema20: c.ema20,
			ema20DistPct: c.ema20DistPct,
			sessionVwap: c.sessionVwap,
			vwapDistAtr: c.vwapDistAtr,
			atrPct: c.atrPct,
			stopLoss: c.stopLoss,
			takeProfit: c.takeProfit,
			score: c.score,
			quantSignal: c.quantSignal
				? (() => {
						const limitStop = c.quantSignal.limitStopLoss ?? c.stopLoss;
						const maxDist =
							c.quantSignal.strategy === "midterm_4h_trend"
								? Math.max(snapshot.account.restingMaxDistancePct || 3.0, 4.5)
								: snapshot.account.restingMaxDistancePct || 3.0;
						const rawSuggested = Number(c.quantSignal.suggestedLimitPrice || 0);
						const passiveSuggested =
							rawSuggested > 0 &&
							(c.side === "long"
								? rawSuggested < c.ask &&
									rawSuggested > limitStop &&
									c.bid > 0 &&
									((c.bid - rawSuggested) / c.bid) * 100 <= maxDist
								: rawSuggested > c.bid &&
									rawSuggested < limitStop &&
									c.ask > 0 &&
									((rawSuggested - c.ask) / c.ask) * 100 <= maxDist)
								? rawSuggested
								: null;
						return {
							strategy: c.quantSignal.strategy,
							suggestedLimitPrice: passiveSuggested,
							score: c.quantSignal.score,
							rewardRisk: c.quantSignal.rewardRisk,
							edgeBps: c.quantSignal.edgeBps,
							reason: c.quantSignal.reason,
						};
					})()
				: null,
			correlatedMembers: c.correlatedMembers,
			recheckTriggered: c.recheckTriggered || false,
			budgetOk: c.budget.ok,
			xsecBatchSymbols: c.xsecBatchSymbols,
			budgetReason: c.budget.reason || null,
			marginUsdt: c.budget.marginUsdt,
			leverage: c.budget.leverage,
			context: c.context,
		})),
	};
	return `你是币安美股 USDT 永续合约（TRADIFI_PERPETUAL / EQUITY）组合决策员。
请严格基于下列结构化快照，只输出一个 JSON 对象，禁止输出任何 Markdown 或解释文字。

硬规则：
1. 参考基准是美股 SPYUSDT 与 QQQUSDT（COIN 跨市场残差策略参考 BTCUSDT 168h 因果残差）。
2. 只能从 candidates 中选择 budgetOk=true 的标的，当前核心三引擎为：横截面动量 L3/S3（xsec_momentum，选中领衔标的即授权本轮多空对称组合建仓）、蓝筹恐慌回归（ibs_rsi2_daily）、BTC 跨市场残差（crypto_proxy_zscore）。当 decisionMode="quant_ai" 时，**严禁**对 quantSignal=null 且 recheckTriggered=false 的标的开仓（AI 仅负责对已触发三引擎信号做财报/事件/结构终审、选择执行方式或否决观望）；严禁在远离 sessionVwap 或 ema20（ema20DistPct > 3%）处无信号追涨杀跌。
${snapshot.xsecCapacity ? "   - 横截面专用规则：所有策略共用 account.maxConcurrentPositions，持仓与活动开仓挂单按合约去重，每条新腿占一个名额，拟撤单或平仓不能提前释放名额。xsec_momentum 仅豁免板块数量限制，剩余名额和保证金以 xsecCapacity 为准，仍受共享资金与挂单上限限制。仅可选择 budgetOk=true 且有 xsecBatchSymbols 的领衔标的，系统仅执行该批已核算的配对或补腿。targetShortfall 表示持仓槽位缺口，maxBalancedTargetLegs 表示当前可容纳的多空平衡腿数上限，不要求单轮完成全组合。保留风险否决权。\n" : ""}3. 开仓方向 side、止损价、止盈价、杠杆与仓位已由代码按风险预算和板块上限锁定，你只需评估：
   - 立即市价入场（select, execution="market"）
   - 若 account.restingLimitEnabled=true 且候选的 quantSignal 提供了合理的被动盘口价位（suggestedLimitPrice），**优先**使用 select.execution="limit" 挂 Post-Only(GTX) 被动限价单（做多 < ask 且 > stopLoss，做空 > bid 且 < stopLoss，距盘口 ≤ ${snapshot.account.restingMaxDistancePct}%，ttlMinutes 默认 ${snapshot.account.restingMaxTtlMinutes} 分钟），减少 Taker 滑点；对于 xsec_momentum，挂单方式会同步应用到本轮其余多空目标腿
   - 持仓和活动开仓挂单按合约去重后共享 maxConcurrentPositions，限价挂单另受 restingMaxConcurrent 限制。已满时不得抢占名额、先减去拟撤单或拟平仓数量，也不得改为市价绕过上限。
   - 仅当 restingOrders 中 canCancel=true 且原入场依据已失效时，才可在 orderReviews 中输出 { "orderId": "...", "action": "cancel", "reason": "失效依据" }。不得为新信号撤销仍有效的挂单，撤单或成交确认后在新快照中重新判断名额。
   - 仅当出现强制策略退出（mandatoryStrategyExits）或重大财报/停牌等事件风险时才退出已有三引擎波段仓位（exits），避免情绪化提前破坏 10 日动量或 IBS 回归结构。
4. confidence 必须在 0~1 之间，且开仓/挂单时必须 >= session.minConfidence (${snapshot.sessionRisk.minConfidence})。
5. 若 blocks 非空或 allowNewEntries=false，严禁输出 select。
6. 若认为结构不错但不适合立刻挂单，可返回 mode="wait" 并提供 waitTarget；否则返回 mode="hold"。
7. rationale 不超过 140 字，waitFor 不超过 100 字，使用简洁中文。

输出 JSON 模板：
{
  "mode": "hold",
  "orderReviews": [],
  "exits": [],
  "rationale": "简洁中文理由",
  "waitFor": "下一轮重点观察的条件"
}
市价入场示例：
{
  "mode": "enter",
  "select": { "symbol": "NVDAUSDT", "side": "long", "execution": "market", "confidence": 0.78, "thesis": "...", "invalidation": "..." },
  "exits": [],
  "rationale": "...",
  "waitFor": "..."
}
被动限价挂单(GTX)示例：
{
  "mode": "enter",
  "select": { "symbol": "NVDAUSDT", "side": "long", "execution": "limit", "limitPrice": 124.8, "ttlMinutes": 90, "confidence": 0.80, "thesis": "回踩1H均线挂Maker单", "invalidation": "跌破止损" },
  "exits": [],
  "rationale": "...",
  "waitFor": "..."
}
等待回调示例：
{
  "mode": "wait",
  "waitTarget": { "symbol": "NVDAUSDT", "side": "long", "targetLow": 124.5, "targetHigh": 125.8, "reason": "等待回踩小时均线" },
  "exits": [],
  "rationale": "...",
  "waitFor": "..."
}

当前快照：
${JSON.stringify(compact)}`;
}

function stripEmptyFields(raw: unknown): Record<string, unknown> {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
	const obj = { ...(raw as Record<string, unknown>) };
	if (obj.select === null || obj.select === "" || (typeof obj.select === "object" && !Object.keys(obj.select as object).length)) {
		delete obj.select;
	}
	if (obj.waitTarget === null || obj.waitTarget === "" || (typeof obj.waitTarget === "object" && !Object.keys(obj.waitTarget as object).length)) {
		delete obj.waitTarget;
	}
	if (obj.exits === null) {
		obj.exits = [];
	}
	if (obj.orderReviews === null) {
		obj.orderReviews = [];
	}
	return obj;
}

function extractJsonObjectFromText(text: string): Record<string, unknown> | null {
	const cleaned = String(text || "").match(/```(?:json)?\s*([\s\S]*?)```/i)?.[1] || String(text || "");
	const start = cleaned.indexOf("{");
	const end = cleaned.lastIndexOf("}");
	if (start < 0 || end <= start) return null;
	try {
		const parsed = JSON.parse(cleaned.slice(start, end + 1));
		return parsed && typeof parsed === "object" && !Array.isArray(parsed)
			? (parsed as Record<string, unknown>)
			: null;
	} catch {
		return null;
	}
}

export function adjudicateUsEquityPlan(
	snapshot: UsEquityPortfolioSnapshot,
	rawInput: unknown,
): UsEquityAdjudicatedPlan {
	const rejectedReasons: string[] = [];
	const normalizedRaw =
		typeof rawInput === "string"
			? extractJsonObjectFromText(rawInput)
			: rawInput && typeof rawInput === "object"
				? (rawInput as Record<string, unknown>)
				: null;

	if (!normalizedRaw) {
		return {
			plan: baselineUsEquityPlan(snapshot),
			source: "baseline_fallback",
			rejectedReasons: ["invalid_json_output"],
		};
	}

	const parsed = rawPlanSchema.safeParse(stripEmptyFields(normalizedRaw));
	if (!parsed.success) {
		return {
			plan: baselineUsEquityPlan(snapshot),
			source: "baseline_fallback",
			rejectedReasons: [`schema_invalid:${parsed.error.issues[0]?.message || "unknown"}`],
		};
	}

	const data = parsed.data;
	const holdingsById = new Map(snapshot.holdings.map((h) => [h.positionId, h]));
	const restingById = new Map((snapshot.restingOrders || []).map((r) => [r.id, r]));
	const validOrderReviews: UsEquityPlanOrderReview[] = [];
	for (const rev of data.orderReviews || []) {
		if (!restingById.has(rev.orderId)) {
			rejectedReasons.push(`unknown_resting_order:${rev.orderId}`);
			continue;
		}
		if (rev.action === "cancel" && (!restingById.get(rev.orderId)?.canCancel || !rev.reason.trim())) {
			rejectedReasons.push("resting_cancel_not_allowed");
			continue;
		}
		if (validOrderReviews.some(r => r.orderId === rev.orderId)) continue;
		validOrderReviews.push({
			orderId: rev.orderId,
			action: rev.action,
			reason: clipText(rev.reason || "模型审查美股挂单", 120),
		});
	}

	const validExits: UsEquityPlanExit[] = [];
	const exitIds = new Set<string>();
	// 确定性三引擎策略退出（xsec 10日再平衡 / IBS 破前高 / crypto_proxy 回归）在任何模式下都必须强制生效
	for (const se of snapshot.strategyExits || []) {
		const targetHolding = holdingsById.get(se.positionId);
		if (!targetHolding || targetHolding.externalObserveOnly || targetHolding.autoManagePaused) continue;
		if (exitIds.has(se.positionId)) continue;
		exitIds.add(se.positionId);
		validExits.push({
			positionId: se.positionId,
			action: se.action,
			percent: se.action === "close" ? 100 : Math.max(10, Math.min(100, Math.round(se.percent))),
			reason: clipText(se.reason || "量化三引擎策略退出", 120),
		});
	}
	for (const ex of data.exits) {
		const targetHolding = holdingsById.get(ex.positionId);
		if (!targetHolding) {
			rejectedReasons.push(`unknown_exit_position:${ex.positionId}`);
			continue;
		}
		if(snapshot.discovery?.pausedRebalanceIds?.includes(ex.positionId)){
			rejectedReasons.push("incomplete_rebalance:"+ex.positionId);
			continue;
		}
		if (targetHolding.externalObserveOnly || targetHolding.autoManagePaused) {
			rejectedReasons.push(`protected_or_paused_exit_blocked:${ex.positionId}`);
			continue;
		}
		if (exitIds.has(ex.positionId)) continue;
		exitIds.add(ex.positionId);
		validExits.push({
			positionId: ex.positionId,
			action: ex.action,
			percent: ex.action === "close" ? 100 : Math.max(10, Math.min(100, Math.round(ex.percent))),
			reason: clipText(ex.reason || "模型组合调仓退出", 120),
		});
	}

	const hasCancellation = validOrderReviews.some(r => r.action === "cancel");
	const restingCount = Math.max(snapshot.account.restingCount || 0, snapshot.restingOrders?.length || 0);
	// A proposed cancellation or exit does not release a contract until it is confirmed.
	const occupiedCount = occupiedEquityContracts(snapshot.holdings, snapshot.restingOrders || []).size
		+ Math.max(0, snapshot.account.openCount - snapshot.holdings.length)
		+ Math.max(0, (snapshot.account.restingCount || 0) - (snapshot.restingOrders?.length || 0));

	let validSelect: UsEquityPlanSelect | undefined;
	if (data.select) {
		const sym = data.select.symbol.trim().toUpperCase().replace("_USDT", "USDT");
		const candidate = snapshot.candidates.find((c) => c.symbol === sym);
		const orbSuggestedLimit =
			candidate?.quantSignal?.strategy === "orb_30m_regular" &&
			Number(candidate.quantSignal.suggestedLimitPrice) > 0
				? Number(candidate.quantSignal.suggestedLimitPrice)
				: 0;
		const orbSuggestedIsPassive =
			orbSuggestedLimit > 0 &&
			Boolean(
				candidate &&
					((candidate.side === "long" && orbSuggestedLimit < candidate.ask) ||
						(candidate.side === "short" && orbSuggestedLimit > candidate.bid)),
			);
		const enforceOrbGtx =
			Boolean(snapshot.account.restingLimitEnabled && orbSuggestedIsPassive) &&
			restingCount < snapshot.account.restingMaxConcurrent;
		const xsecMaker = candidate?.quantSignal?.strategy === "xsec_momentum" && snapshot.account.restingLimitEnabled;
		const wantsLimit = xsecMaker ||
			(data.select.execution === "limit" || enforceOrbGtx) && !candidate?.quantSignal?.preferMarketExecution;
		if (snapshot.blocks.length > 0) {
			rejectedReasons.push(`blocked:${snapshot.blocks.join(",")}`);
		} else if (!snapshot.sessionRisk.allowNewEntries && candidate?.quantSignal?.strategy !== "crypto_proxy_zscore") {
			rejectedReasons.push("session_disallows_new_entries");
		} else if (!candidate) {
			rejectedReasons.push(`unknown_candidate:${sym}`);
		} else if (!candidate.budget.ok) {
			rejectedReasons.push(`candidate_budget_blocked:${candidate.budget.reason || "ineligible"}`);
		} else if (
			snapshot.decisionMode === "quant_ai" &&
			!candidate.quantSignal &&
			!candidate.recheckTriggered
		) {
			rejectedReasons.push("quant_ai_requires_quant_signal");
		} else if (
			candidate.quantSignal &&
			candidate.quantSignal.side !== candidate.side
		) {
			rejectedReasons.push(`quant_signal_side_conflict:${candidate.quantSignal.side}_vs_${candidate.side}`);
		} else if (candidate.side !== data.select.side) {
			rejectedReasons.push(`side_mismatch:${data.select.side}_expected_${candidate.side}`);
		} else if (data.select.confidence < snapshot.sessionRisk.minConfidence) {
			rejectedReasons.push(
				`confidence_below_threshold:${data.select.confidence.toFixed(2)}<${snapshot.sessionRisk.minConfidence.toFixed(2)}`,
			);
		} else if (
			occupiedCount + (candidate.xsecBatchSymbols?.length || 1) > snapshot.account.maxConcurrentPositions
		) {
			rejectedReasons.push("max_concurrent_positions");
		} else if (wantsLimit) {
			const limitStop = candidate.quantSignal?.limitStopLoss ?? candidate.stopLoss;
			const maxDist =
				candidate.quantSignal?.strategy === "midterm_4h_trend"
					? Math.max(snapshot.account.restingMaxDistancePct || 3.0, 4.5)
					: snapshot.account.restingMaxDistancePct || 3.0;
			const isPassiveValid = (px: number) =>
				px > 0 &&
				(candidate.side === "long"
					? px < candidate.ask && px > limitStop && ((candidate.bid - px) / candidate.bid) * 100 <= maxDist
					: px > candidate.bid && px < limitStop && ((px - candidate.ask) / candidate.ask) * 100 <= maxDist);
			const rawLim = Number(data.select.limitPrice || 0);
			const lim = xsecMaker ? Number(candidate.quantSignal?.suggestedLimitPrice) :
				rawLim > 0 && (!enforceOrbGtx || isPassiveValid(rawLim))
					? rawLim
					: orbSuggestedLimit > 0
						? orbSuggestedLimit
						: rawLim;
			const distPct =
				candidate.side === "long"
					? ((candidate.bid - lim) / candidate.bid) * 100
					: ((lim - candidate.ask) / candidate.ask) * 100;
			if (!snapshot.account.restingLimitEnabled) {
				rejectedReasons.push("resting_limit_disabled");
			} else if (restingCount + (candidate.xsecBatchSymbols?.length || 1) > snapshot.account.restingMaxConcurrent) {
				rejectedReasons.push("max_concurrent_resting_orders");
			} else if (
				!(lim > 0) ||
				(candidate.side === "long" && (lim >= candidate.ask || lim <= limitStop)) ||
				(candidate.side === "short" && (lim <= candidate.bid || lim >= limitStop))
			) {
				rejectedReasons.push("invalid_passive_limit_price");
			} else if (distPct > maxDist) {
				rejectedReasons.push("limit_too_far");
			} else {
				const defaultTtl =
					candidate.quantSignal?.strategy === "orb_30m_regular"
						? Math.max(15, Math.min(180, snapshot.account.restingMaxTtlMinutes || 45))
						: snapshot.account.restingMaxTtlMinutes || 120;
				validSelect = {
					symbol: candidate.symbol,
					side: candidate.side,
					strategy: candidate.quantSignal?.strategy,
					execution: "limit",
					limitPrice: xsecMaker ? lim : Number(lim.toFixed(4)),
					ttlMinutes: data.select.ttlMinutes
						? Math.max(10, Math.min(720, Math.round(data.select.ttlMinutes)))
						: defaultTtl,
					invalidationPrice: xsecMaker ? limitStop :
						data.select.invalidationPrice && data.select.invalidationPrice > 0
							? Number(data.select.invalidationPrice.toFixed(4))
							: limitStop,
					confidence: Number(data.select.confidence.toFixed(3)),
					thesis: clipText(data.select.thesis || `${candidate.symbol} 限价回测挂单`, 140),
					invalidation: clipText(
						data.select.invalidation || `触及止损价 ${limitStop}`,
						100,
					),
				};
			}
		} else {
			validSelect = {
				symbol: candidate.symbol,
				side: candidate.side,
				strategy: candidate.quantSignal?.strategy,
				execution: "market",
				confidence: Number(data.select.confidence.toFixed(3)),
				thesis: clipText(data.select.thesis || `${candidate.symbol} 趋势入场`, 140),
				invalidation: clipText(
					data.select.invalidation || `触及止损价 ${candidate.stopLoss}`,
					100,
				),
			};
		}
	}

	let validWaitTarget: UsEquityWaitTarget | undefined;
	if (!validSelect && data.waitTarget) {
		const sym = data.waitTarget.symbol.trim().toUpperCase().replace("_USDT", "USDT");
		const candidate = snapshot.candidates.find((c) => c.symbol === sym);
		if (candidate) {
			validWaitTarget = {
				symbol: candidate.symbol,
				side: data.waitTarget.side,
				targetLow: Number(Math.min(data.waitTarget.targetLow, data.waitTarget.targetHigh).toFixed(4)),
				targetHigh: Number(Math.max(data.waitTarget.targetLow, data.waitTarget.targetHigh).toFixed(4)),
				reason: clipText(data.waitTarget.reason || "等待回调至目标区间后复评", 100),
				expiresAt: new Date(snapshot.asOf + 4 * 3_600_000).toISOString(),
			};
		}
	}

	const finalMode: UsEquityPortfolioPlan["mode"] = validSelect
		? "enter"
		: validExits.length > 0 || hasCancellation
			? "manage"
			: validWaitTarget
				? "wait"
				: "hold";

	return {
		plan: {
			mode: finalMode,
			...(validSelect ? { select: validSelect } : {}),
			...(validWaitTarget ? { waitTarget: validWaitTarget } : {}),
			...(validOrderReviews.length ? { orderReviews: validOrderReviews } : {}),
			exits: validExits,
			rationale: clipText(
				data.rationale ||
					(validSelect
						? `选择 ${validSelect.symbol} (${validSelect.side})`
						: validExits.length
							? `执行 ${validExits.length} 笔持仓退出/减仓`
							: validWaitTarget
								? `等待 ${validWaitTarget.symbol} 回调至 ${validWaitTarget.targetLow}-${validWaitTarget.targetHigh}`
								: "本轮维持观望"),
				160,
			),
			waitFor: clipText(data.waitFor || "继续跟踪美东时段动量与标指偏离。", 120),
		},
		source: "llm",
		rejectedReasons,
	};
}

export async function runUsEquityPortfolioCycle(options: {
	supply?:{universe:TokenizedStockUniverseResult;scope:string;revision:number};
	reason?: string;
	client?: IExchangeClient;
	llmCompleter?: (
		prompt: string,
		expiresAt: number,
	) => Promise<{ text: string; model: string; usage: Record<string, unknown> }>;
	nowMs?: number;
} = {}): Promise<UsEquityPortfolioCycleRecord> {
	const nowMs = options.nowMs ?? Date.now();
	const simulationStartedAt = Date.now();
	const actions: UsEquityCycleActionReceipt[] = [];
	const settings = await getTokenizedStockContractSettings();

	// First sync resting limit orders and run deterministic exit/protection check on open positions
	const restingSync = await syncTokenizedStockRestingOrders({
		client: options.client as ExecutionClient | undefined,
		nowMs,
	}).catch(() => ({ checked: 0, settled: 0, cancelled: 0, actions: [] }));
	for (const ra of restingSync.actions) {
		actions.push({
			type: ra.action === "filled" || ra.action === "partially_filled" ? "open" : "cancel_limit",
			symbol: ra.symbol,
			orderId: ra.id,intentId:ra.id,state:ra.action==="error"?"reconciling":ra.action,
			success: ra.action !== "error" && ra.action !== "rejected",
			message: ra.detail,
		});
	}

	const protectionActions = await syncTokenizedStockPositionProtections({
		client: options.client as ExecutionClient | undefined,
		nowMs,
	}).catch(() => []);
	for (const p of protectionActions) {
		actions.push({
			type: "protection",
			symbol: p.symbol,
			positionId: p.positionId,
			success: p.action !== "error",
			message: p.detail,
		});
	}

	const bound=options.supply;
	const currentPolicy=bound?await readPolicy("tokenized_equity_derivative",settings.executionMode).catch(()=>null):null;
	const directoryAge=bound?Date.now()-Date.parse(bound.universe.generatedAt):Infinity;
	const snapshot = await captureUsEquityPortfolioSnapshot({
		universe:bound&&directoryAge>=0&&directoryAge<30000&&currentPolicy?.scope===bound.scope&&currentPolicy.revision===bound.revision?bound.universe:undefined,
		client: options.client,
		settings,
		nowMs:options.nowMs,
	});
	const baseline = baselineUsEquityPlan(snapshot);

	let model = "deterministic";
	let usage: Record<string, unknown> | null = null;
	let proposal: UsEquityAdjudicatedPlan;

	// If hard-blocked AND no holdings/resting orders to manage, skip paid LLM call cleanly
	if (snapshot.blocks.length > 0 && snapshot.holdings.length === 0 && snapshot.restingOrders.length === 0) {
		proposal = {
			plan: baseline,
			source: "baseline_fallback",
			rejectedReasons: [...snapshot.blocks],
		};
		const record: UsEquityPortfolioCycleRecord = {
			id: snapshot.cycleId,
			environment: snapshot.environment,
			executionMode: snapshot.executionMode,
			session: snapshot.session.session,
			status: "blocked",
			model,
			usage,
			snapshot,
			baseline,
			proposal,
			actions,
			reason: baseline.rationale,
			asOf: snapshot.asOfIso,
			updatedAt: new Date().toISOString(),
		};
		await saveUsEquityCycleRecord(record);
		return record;
	}

	// Mode 1: quant_only bypasses paid LLM and executes deterministic top quant signal directly
	const hasActionableQuantCandidate = snapshot.candidates.some(
		(c) => c.budget.ok && (Boolean(c.quantSignal) || Boolean(c.recheckTriggered)),
	);
	const managedHoldings = snapshot.holdings.filter((h) => !h.externalObserveOnly && !h.autoManagePaused);
	const allManagedHoldingsCalmThreeEngine =
		managedHoldings.length > 0 &&
		managedHoldings.every((h) => {
			const strat = h.strategy || "";
			const isThreeEngine =
				strat === "xsec_momentum" || strat === "ibs_rsi2_daily" || strat === "crypto_proxy_zscore";
			if (!isThreeEngine) return false;
			if (h.maxHoldingHours && h.holdingHours >= h.maxHoldingHours * 0.9) return false;
			const ctx = snapshot.candidates.find((c) => c.symbol === h.symbol)?.context;
			if (ctx?.eventRiskLevel === "high" || ctx?.overallBias === "no_new_position") return false;
			return true;
		});
	if (settings.decisionMode === "quant_only") {
		model = "us_equity_quant_only";
		proposal = {
			plan: baseline,
			source: "quant_direct",
			rejectedReasons: [],
		};
	} else if (
		settings.decisionMode === "quant_ai" &&
		!hasActionableQuantCandidate &&
		(snapshot.strategyExits || []).length === 0 &&
		snapshot.restingOrders.length === 0 &&
		(managedHoldings.length === 0 || allManagedHoldingsCalmThreeEngine)
	) {
		// 量化+AI 模式下无任何量化信号、无挂单且在持仓均为健康三引擎波段仓（无到期/高危事件预警）：
		// 零 Token 静默托管，避免持仓期间高频空跑付费 LLM 及情绪化提前平仓
		model = managedHoldings.length > 0 ? "us_equity_three_engine_hold" : "us_equity_quant_gate_hold";
		proposal = {
			plan: baseline,
			source: "quant_direct",
			rejectedReasons: [],
		};
	} else {
		try {
			const prompt = buildUsEquityPortfolioPrompt(snapshot);
			const completer = options.llmCompleter || completePortfolio;
			const llmResp = await completer(prompt, Date.now() + 55_000);
			model = llmResp.model || "unknown";
			usage = (llmResp.usage as Record<string, unknown>) || null;
			proposal = adjudicateUsEquityPlan(snapshot, llmResp.text);
		} catch (error) {
			logger.warn(`美股永续单次结构化决策调用 LLM 失败，回退确定性基线: ${String(error)}`);
			const safeStrategyExits = (snapshot.strategyExits || []).filter((se) => {
				const h = snapshot.holdings.find((item) => item.positionId === se.positionId);
				return Boolean(h && !h.externalObserveOnly && !h.autoManagePaused);
			});
			proposal = {
				plan: {
					mode: safeStrategyExits.length > 0 ? "manage" : "hold",
					exits: safeStrategyExits,
					rationale: `LLM 调用异常 (${error instanceof Error ? error.message : String(error)})${safeStrategyExits.length > 0 ? `，已保留 ${safeStrategyExits.length} 笔三引擎确定性退出` : "，安全回退观望"}。`,
					waitFor: "等待下一轮调度重试。",
				},
				source: "baseline_fallback",
				rejectedReasons: ["llm_call_failed"],
			};
		}
	}

	const validSupply=async()=>{
		const report=snapshot.discovery;
		if(report?.mode!=="authorized")return true;
		const p=await readPolicy("tokenized_equity_derivative").catch(()=>null);
		const latest=await getTokenizedStockContractSettings().catch(()=>null);
		if(options.nowMs===undefined&&report.window.closing&&!tradingWindow(Date.now()).closing)return false;
		if(!latest?.enabled||latest.executionMode!==settings.executionMode||JSON.stringify(latest.enabledStrategies)!==JSON.stringify(settings.enabledStrategies))return false;
		return p?.scope===report.scope&&p.revision===report.revision&&p.equityDiscoveryMode==="authorized";
	};
	// A cancellation can race a fill. A stale model decision cannot spend its proceeds.
	let cancellationChangedBook = false;
	for (const rev of proposal.plan.orderReviews || []) {
		if (rev.action !== "cancel") continue;
		const resting = snapshot.restingOrders.find((r) => r.id === rev.orderId);
		if (!resting?.canCancel || !resting.orderId) continue;
		const res = await cancelTokenizedStockRestingOrder(
			{ id: resting.id, reason: `planner_cancel:${rev.reason || "review"}` },
			{ client: options.client as ExecutionClient | undefined, nowMs, plannerReview: {
				contract: resting.contract, orderId: resting.orderId, executionMode: snapshot.executionMode,
			} },
		);
		if (!res.success || res.state !== "cancelled" || res.cancelledCount !== 1 || res.settledCount !== 0)
			cancellationChangedBook = true;
		actions.push({
			type: "cancel_limit",
			symbol: resting.symbol,
			side: resting.side,
			orderId: resting.orderId || resting.id, intentId:resting.id, state:res.state || (res.settledCount?"filled":res.cancelledCount?"cancelled":"unfilled"),
			success: res.success,
			message: res.message,
		});
	}

	// Execute exits first (hard guard: never close external observe-only or paused positions)
	for (const ex of proposal.plan.exits) {
		if(snapshot.discovery?.rebalanceExits.includes(ex.positionId)&&!await validSupply()){
			proposal.rejectedReasons.push("policy_changed:rebalance");continue;
		}
		const holding = snapshot.holdings.find((h) => h.positionId === ex.positionId);
		if (!holding || holding.externalObserveOnly || holding.autoManagePaused) continue;
		const res = await executeTokenizedStockContractClose(
			{
				positionId: ex.positionId,
				percent: ex.percent,
				price: holding.markPrice,
				source: "us_equity_portfolio_planner",
				llmDecisionId: snapshot.cycleId,
				idempotencyKey: `eq-exit-${snapshot.cycleId}-${ex.positionId}`,
			},
			options.client ? { client: options.client as ExecutionClient } : {},
		);
		actions.push({
			type: "close",
			symbol: holding.symbol,
			positionId: ex.positionId,
			side: holding.side,
			success: res.success,
			dryRun: res.dryRun,
			message: res.message,
			orderId: res.trade?.orderId, state:res.state, intentId:res.intentId,
		});
	}

	// Execute select if approved (market or Post-Only GTX limit)
	if (proposal.plan.select && (cancellationChangedBook || !await validSupply())) {
		proposal.rejectedReasons.push(cancellationChangedBook ? "resting_cancel_recheck" : "policy_changed:select");
		delete proposal.plan.select;
		proposal.plan.mode=proposal.plan.exits.length?"manage":"hold";
	}
	let batch: UsEquityCandidateMetric[] = [];
	let openingXsecPairs = false;
	if (proposal.plan.select?.strategy === "xsec_momentum") {
		const select = proposal.plan.select;
		// Orders may have filled or been cancelled during model review. Read pending
		// orders first so a fill cannot disappear between the two local reads.
		const orders = await listTokenizedStockRestingOrders({activeOnly:true}).catch(() => null);
		const current = await getTokenizedStockContractState({tradesLimit:1, refreshMarket:false}).catch(() => null);
		const confirmed = current && xsecFills(current.positions, settings.executionMode, snapshot.environment);
		const targets = snapshot.xsecTargets ?? [];
		const block = confirmed && orders && targets.length
			? xsecEntryBlock(targets, confirmed, orders.filter(o => o.strategy === "xsec_momentum"), select.side)
			: "xsec_holdings_changed";
		const occupied = [...(current?.positions ?? []), ...(orders ?? [])];
		const eligible = snapshot.candidates.filter(c => c.budget.ok && c.xsecQuote?.valid &&
			c.quantSignal?.strategy === "xsec_momentum" && c.side === c.quantSignal.side &&
			targets.some(t => t.symbol === c.symbol && t.side === c.side) && !occupied.some(o => o.symbol === c.symbol));
		const leader = eligible.find(c => c.symbol === select.symbol && c.side === select.side);
		const capacity = current && orders && xsecCapacity(settings, snapshot.sessionRisk.sizeMultiplier,
			current.positions, orders, targets.length, snapshot.account.availableCashUsdt);
		if (!block && confirmed && capacity && leader && (!settings.restingLimitEnabled || (select.execution === "limit" &&
			select.limitPrice === leader.quantSignal?.suggestedLimitPrice))) {
			batch = xsecBatch(leader, eligible.filter(c => c !== leader), confirmed, capacity.slots, capacity.availableMarginUsdt);
			if (!matchesXsecBatch(batch, leader.xsecBatchSymbols)) batch = [];
			openingXsecPairs = xsecBalance(confirmed) === 0;
		}
		if (!batch.length) {
			proposal.rejectedReasons.push(block ?? "xsec_capacity_or_pair_unavailable");
			delete proposal.plan.select;
			proposal.plan.mode = proposal.plan.exits.length ? "manage" : "hold";
		}
	}
	if (proposal.plan.select) {
		const candidate = snapshot.candidates.find((c) => c.symbol === proposal.plan.select!.symbol);
		if (candidate && candidate.budget.ok) {
			const entryStart = actions.length;
			let pairFirst: TokenizedStockRestingOrder | undefined;
			const timing: Pick<UsEquityCycleActionReceipt, "entryCheckMs" | "entryBlock"> = {};
			const entryWindow = {
				asOf: snapshot.asOf,
				simulationStartedAt: options.nowMs === undefined ? undefined : simulationStartedAt,
				onChecked(ms: number, reason: string | null) {
					timing.entryCheckMs = ms;
					if (reason) timing.entryBlock = reason;
				},
			};
			const orderSource =
				proposal.source === "quant_direct"
					? `us_equity_quant:${proposal.plan.select.strategy || "rule"}`
					: proposal.plan.select.strategy
						? `us_equity_quant_ai:${proposal.plan.select.strategy}`
						: "us_equity_portfolio_planner";
			const placeXsecRestingWithPassiveRetry = async (
				leg: UsEquityCandidateMetric,
				placeInput: Parameters<typeof placeTokenizedStockRestingOrder>[0],
				placeOpts: Parameters<typeof placeTokenizedStockRestingOrder>[1],
			) => {
				const firstRes = await placeTokenizedStockRestingOrder(placeInput, placeOpts);
				if (
					firstRes.success ||
					placeInput.strategy !== "xsec_momentum" ||
					!leg.xsecQuote?.valid ||
					(firstRes.reasonCode !== "post_only_would_cross" && firstRes.reasonCode !== "post_only_rejected")
				) {
					return firstRes;
				}
				const quoteClient = (options.client as ExecutionClient | undefined) ??
					(settings.executionMode !== "dry_run" ? createExchangeClientForExecutionMode(settings.executionMode) : undefined);
				if (!quoteClient) return firstRes;
				const [bookRaw, infoRaw] = await Promise.all([
					quoteClient.getOrderBook?.(leg.contract, 5).catch(() => null),
					quoteClient.getContractInfo?.(leg.contract).catch(() => null),
				]);
				const bookObj = bookRaw as any;
				let bid = Number(bookObj?.bids?.[0]?.p ?? bookObj?.bids?.[0]?.[0]);
				let ask = Number(bookObj?.asks?.[0]?.p ?? bookObj?.asks?.[0]?.[0]);
				let price = bid > 0 && ask >= bid ? (bid + ask) / 2 : 0;
				if (!(bid > 0 && ask > bid)) {
					const tk = (await quoteClient.getFuturesTicker?.(leg.contract).catch(() => null)) as any;
					bid = Number(tk?.bid ?? tk?.highestBid ?? tk?.bidPrice);
					ask = Number(tk?.ask ?? tk?.lowestAsk ?? tk?.askPrice);
					price = Number(tk?.price ?? tk?.last ?? tk?.markPrice ?? (bid > 0 && ask >= bid ? (bid + ask) / 2 : 0));
				}
				const tick = Number((infoRaw as any)?.priceTick ?? (infoRaw as any)?.tickSize ?? (infoRaw as any)?.price_tick ?? (infoRaw as any)?.orderPriceRound);
				if (!(bid > 0 && ask > bid && price > 0 && tick > 0)) return firstRes;
				const repriced = repriceXsecPassiveRetry(
					{
						price: leg.xsecQuote.signalRefPrice,
						side: leg.side,
						stopLoss: leg.xsecQuote.stopLoss,
						takeProfit: leg.xsecQuote.takeProfit,
					},
					{ bid, ask, price },
					tick,
					settings.restingMaxDistancePct,
					1,
				);
				if (!repriced) return firstRes;
				logger.info(
					{
						symbol: leg.symbol,
						side: leg.side,
						oldLimit: placeInput.limitPrice,
						newLimit: repriced.suggestedLimitPrice,
						reasonCode: firstRes.reasonCode,
					},
					"美股横截面 GTX 被动拒单，按最新盘口退避 1 tick 重挂一次",
				);
				return placeTokenizedStockRestingOrder(
					{
						...placeInput,
						limitPrice: repriced.suggestedLimitPrice,
						stopLoss: repriced.stopLoss,
						takeProfit: repriced.takeProfit,
						invalidationPrice: repriced.stopLoss,
						market: {
							...placeInput.market,
							price,
							bid,
							ask,
						},
					},
					placeOpts,
				);
			};
			if (proposal.plan.select.execution === "limit" && proposal.plan.select.limitPrice) {
				const restingStopLoss = candidate.quantSignal?.limitStopLoss ?? candidate.stopLoss;
				const restingTakeProfit = candidate.quantSignal?.limitTakeProfit ?? candidate.takeProfit;
				const res = await placeXsecRestingWithPassiveRetry(
					candidate,
					{
						symbol: candidate.symbol,
						side: candidate.side,
						limitPrice: proposal.plan.select.limitPrice,
						xsecBounds: candidate.xsecQuote,
						stopLoss: restingStopLoss,
						takeProfit: restingTakeProfit,
						leverage: candidate.budget.leverage,
						marginUsdt: candidate.budget.marginUsdt,
						confidence: proposal.plan.select.confidence,
						ttlMinutes: proposal.plan.select.ttlMinutes,
						invalidationPrice: proposal.plan.select.invalidationPrice ?? restingStopLoss,
						maxHoldingHours: resolveStrategyMaxHoldingHours(proposal.plan.select.strategy, settings.maxHoldingHours),
						session: snapshot.session,
						market: {
							price: candidate.price,
							bid: candidate.bid,
							ask: candidate.ask,
							depthUsdt: candidate.depthUsdt,
							referencePrice: candidate.indexPrice ?? undefined,
							referenceStale: false,
						},
						strategy: proposal.plan.select.strategy,
						source: `${orderSource}:gtx`,
						llmDecisionId: snapshot.cycleId,
						intentNote: proposal.plan.select.thesis,
					},
					{ client: options.client as ExecutionClient | undefined, nowMs, entryWindow, peerMarginUsdt: xsecPeerMargin(batch, 0, openingXsecPairs) },
				);
				if (openingXsecPairs) pairFirst = res.order;
				actions.push({
					...timing,
					type: "place_limit",
					symbol: candidate.symbol,
					side: candidate.side,
					success: res.success,
					dryRun: res.dryRun,
					message: res.message,
					orderId: res.order?.orderId || res.order?.id, state:res.state || (res.success?"open":"rejected"), intentId:res.intentId || res.order?.id,
				});
			} else {
				const res = await executeTokenizedStockContractOpen(
					{
						symbol: candidate.symbol,
						side: candidate.side,
						leverage: candidate.budget.leverage,
						marginUsdt: candidate.budget.marginUsdt,
						confidence: proposal.plan.select.confidence,
						stopLoss: candidate.stopLoss,
						takeProfit: candidate.takeProfit,
						riskUsd: candidate.budget.riskUsd,
						xsecBounds: candidate.xsecQuote,
						atrPct: candidate.atrPct ?? undefined,
						maxHoldingHours: resolveStrategyMaxHoldingHours(proposal.plan.select.strategy, settings.maxHoldingHours),
						session: snapshot.session,
						market: {
							price: candidate.price,
							bid: candidate.bid,
							ask: candidate.ask,
							depthUsdt: candidate.depthUsdt,
							referencePrice: candidate.indexPrice ?? undefined,
							referenceStale: false,
						},
						strategy: proposal.plan.select.strategy,
						source: orderSource,
						llmDecisionId: snapshot.cycleId,
						idempotencyKey: `eq-open-${snapshot.cycleId}-${candidate.symbol}`,
					},
					{ client: options.client as ExecutionClient | undefined, entryWindow, peerMarginUsdt: xsecPeerMargin(batch, 0, openingXsecPairs) },
				);
				actions.push({
					...timing,
					type: "open",
					symbol: candidate.symbol,
					positionId: res.position?.positionId,
					side: candidate.side,
					success: res.success,
					dryRun: res.dryRun,
					message: res.message,
					state:res.state, intentId:res.intentId, orderId: (res.order as any)?.id ? String((res.order as any).id) : undefined,
				});
			}
			// 若本次为横截面动量再平衡，继续建仓本轮其余多空目标腿，避免单轮只开 1 条腿破坏 L3/S3 市场中性
			if (proposal.plan.select.strategy === "xsec_momentum") {
				for (let index = 1; index < batch.length; index++) {
					const extra = batch[index];
					const prior = actions[actions.length - 1];
					if (!prior?.success || prior.state === "partially_filled") break;
					if(!await validSupply())break;
					delete timing.entryBlock;
					delete timing.entryCheckMs;
					if (proposal.plan.select.execution === "limit") {
						const extraLimitPrice = extra.quantSignal?.suggestedLimitPrice;
						if (!extraLimitPrice) break;
						const extraStop = extra.quantSignal?.limitStopLoss ?? extra.stopLoss;
						const extraTp = extra.quantSignal?.limitTakeProfit ?? extra.takeProfit;
						const extraRes = await placeXsecRestingWithPassiveRetry(
							extra,
							{
								symbol: extra.symbol,
								side: extra.side,
								limitPrice: extraLimitPrice,
								xsecBounds: extra.xsecQuote,
								stopLoss: extraStop,
								takeProfit: extraTp,
								leverage: extra.budget.leverage,
								marginUsdt: extra.budget.marginUsdt,
								confidence: proposal.plan.select.confidence,
								ttlMinutes: proposal.plan.select.ttlMinutes ?? settings.restingMaxTtlMinutes,
								invalidationPrice: extraStop,
								maxHoldingHours: resolveStrategyMaxHoldingHours("xsec_momentum", settings.maxHoldingHours),
								session: snapshot.session,
								market: {
									price: extra.price,
									bid: extra.bid,
									ask: extra.ask,
									depthUsdt: extra.depthUsdt,
									referencePrice: extra.indexPrice ?? undefined,
									referenceStale: false,
								},
								strategy: "xsec_momentum",
								source: `${orderSource}:gtx`,
								llmDecisionId: snapshot.cycleId,
								intentNote: proposal.plan.select.thesis,
							},
							{ client: options.client as ExecutionClient | undefined, nowMs, entryWindow, peerMarginUsdt: xsecPeerMargin(batch, index, openingXsecPairs) },
						);
						if (openingXsecPairs) {
							if (index % 2 === 0) pairFirst = extraRes.order;
							else if (pairFirst && extraRes.order) equityRestingTimings.pair(pairFirst, extraRes.order);
						}
						actions.push({
							...timing,
							type: "place_limit",
							symbol: extra.symbol,
							side: extra.side,
							success: extraRes.success,
							dryRun: extraRes.dryRun,
							message: extraRes.message,
							orderId: extraRes.order?.orderId || extraRes.order?.id,
							state: extraRes.state || (extraRes.success ? "open" : "rejected"),
							intentId: extraRes.intentId || extraRes.order?.id,
						});
						continue;
					}
					const extraRes = await executeTokenizedStockContractOpen(
						{
							symbol: extra.symbol,
							side: extra.side,
							leverage: extra.budget.leverage,
							marginUsdt: extra.budget.marginUsdt,
							confidence: proposal.plan.select.confidence,
							stopLoss: extra.stopLoss,
							takeProfit: extra.takeProfit,
							riskUsd: extra.budget.riskUsd,
							xsecBounds: extra.xsecQuote,
							atrPct: extra.atrPct ?? undefined,
							maxHoldingHours: resolveStrategyMaxHoldingHours("xsec_momentum", settings.maxHoldingHours),
							session: snapshot.session,
							market: {
								price: extra.price,
								bid: extra.bid,
								ask: extra.ask,
								depthUsdt: extra.depthUsdt,
								referencePrice: extra.indexPrice ?? undefined,
								referenceStale: false,
							},
							strategy: "xsec_momentum",
							source: orderSource,
							llmDecisionId: snapshot.cycleId,
							idempotencyKey: `eq-open-${snapshot.cycleId}-${extra.symbol}`,
						},
						{ client: options.client as ExecutionClient | undefined, entryWindow, peerMarginUsdt: xsecPeerMargin(batch, index, openingXsecPairs) },
					);
					actions.push({
						...timing,
						type: "open",
						symbol: extra.symbol,
						positionId: extraRes.position?.positionId,
						side: extra.side,
						success: extraRes.success,
						dryRun: extraRes.dryRun,
						message: extraRes.message,
						state:extraRes.state, intentId:extraRes.intentId, orderId: (extraRes.order as any)?.id ? String((extraRes.order as any).id) : undefined,
					});
				}
				const orphan = openingXsecPairs ? unmatchedXsecOrder(actions.slice(entryStart)) : undefined;
				if (orphan?.intentId) {
					// Cancel only this cycle's unmatched entry. Cancellation may reveal
					// a fill, so use the existing settlement and native protection path.
					const result = await cancelTokenizedStockRestingOrder(
						{id:orphan.intentId, reason:"xsec_peer_unavailable"},
						{client:options.client as ExecutionClient | undefined, nowMs:options.nowMs},
					).catch(() => null);
					proposal.rejectedReasons.push("xsec_peer_unavailable");
					actions.push({
						type:"cancel_limit", symbol:orphan.symbol, side:orphan.side, intentId:orphan.intentId,
						orderId:orphan.orderId, success:result?.success ?? false, state:result?.state ?? "reconciling",
						message:result?.message ?? "配对挂单撤销结果待核验",
					});
				}
			}
		}
	}

	// A later cycle can confirm resting fills even if no new entry was selected.
	const targetLegs = balancedXsecSize(settings.maxConcurrentPositions, XSEC_RANKS_PER_SIDE * 2);
	const canSettle = targetLegs > 0 && settings.executionMode !== "dry_run" && settings.enabledStrategies.includes("xsec_momentum") &&
		(snapshot.xsecTargets?.length || snapshot.holdings.filter(h => h.strategy === "xsec_momentum").length === targetLegs);
	const settlementTargets = canSettle ? await xsecSettlementTargets(snapshot).catch(() => []) : [];
	if (settlementTargets.length) {
		const pending = await listTokenizedStockRestingOrders({activeOnly: true}).catch(() => null);
		const current = await getTokenizedStockContractState({tradesLimit: 1, refreshMarket: false}).catch(() => null);
		const positions = current && xsecFills(current.positions,settings.executionMode,snapshot.environment);
		if (positions && pending && !pending.some(o => o.strategy === "xsec_momentum") &&
			completeXsec(settlementTargets, positions, settings.maxConcurrentPositions) && await validSupply()) {
			await writeXSecLastRebalanceDay(getUsEquityEasternDayKey(new Date(nowMs)));
		}
	}

	const entryBlock = actions.find(a => a.entryBlock)?.entryBlock;
	const status=equityStatus(actions) || (snapshot.blocks.length ? "blocked" : proposal.plan.mode==="wait"?"wait":"hold");

    const record: UsEquityPortfolioCycleRecord = {
		id: snapshot.cycleId,
		environment: snapshot.environment,
		executionMode: snapshot.executionMode,
		session: snapshot.session.session,
		status,
		model,
		usage,
		snapshot,
		baseline,
		proposal,
		actions,
		reason: entryBlock || proposal.plan.rationale,
		asOf: snapshot.asOfIso,
		updatedAt: new Date().toISOString(),
	};
	await saveUsEquityCycleRecord(record);
	return record;
}

export interface UsEquityPerformanceSummary {
	totalCycles: number;
	executedCycles: number;
	waitCycles: number;
	holdCycles: number;
	blockedCycles: number;
	failedCycles: number;
	abstentionRatePct: number;
	closedTrades: number;
	activeRestingCount: number;
	activeWaitTarget: UsEquityWaitTarget | null;
	latestQuantSignals: Array<{
		symbol: string;
		sector: string;
		side: TokenizedStockContractSide;
		strategy: string | null;
		score: number;
		price: number;
		stopLoss: number;
		takeProfit: number;
		budgetOk: boolean;
		budgetReason: string | null;
		reason: string;
	}>;
}

export async function getUsEquityPerformanceSummary(): Promise<UsEquityPerformanceSummary> {
	const [cycles, state, activeResting] = await Promise.all([
		listTokenizedStockCycles(50).catch(() => []),
		getTokenizedStockContractState({ tradesLimit: 200, refreshMarket: false }).catch(() => ({
			positions: [],
			trades: [],
			generatedAt: new Date().toISOString(),
		})),
		listTokenizedStockRestingOrders({ activeOnly: true }).catch(() => []),
	]);
	const counts = { expired:0,cancelled:0,unfilled:0,rejected:0,partial:0,reconciling:0,resting:0,executed: 0, wait: 0, hold: 0, blocked: 0, failed: 0 };
	for (const c of cycles) {
		if (c.status in counts) counts[c.status as keyof typeof counts] += 1;
	}
	const totalCycles = cycles.length;
	const abstained = counts.hold + counts.wait + counts.blocked;
	const abstentionRatePct = totalCycles > 0 ? Number(((abstained / totalCycles) * 100).toFixed(1)) : 0;
	const closedTrades = state.trades.filter((t) => t.type === "close").length;

	const latest = cycles[0];
	const activeWaitTarget =
		latest?.proposal?.plan?.waitTarget &&
		(!latest.proposal.plan.waitTarget.expiresAt ||
			Date.parse(latest.proposal.plan.waitTarget.expiresAt) > Date.now())
			? latest.proposal.plan.waitTarget
			: null;

	const latestQuantSignals = (latest?.snapshot?.candidates || []).map((c) => ({
		symbol: c.symbol,
		sector: c.sector?.label || getUsEquitySector(c.symbol).label,
		side: c.side,
		strategy: c.quantSignal?.strategy || null,
		score: c.quantSignal ? c.quantSignal.score : c.score,
		price: c.price,
		stopLoss: c.stopLoss,
		takeProfit: c.takeProfit,
		budgetOk: c.budget.ok,
		budgetReason: c.budget.reason || null,
		reason:
			c.quantSignal?.reason ||
			c.quantDiagnostics?.find((d) => !d.triggered)?.reason ||
			"观望",
	}));

	return {
		totalCycles,
		executedCycles: counts.executed,
		waitCycles: counts.wait,
		holdCycles: counts.hold,
		blockedCycles: counts.blocked,
		failedCycles: counts.failed,
		abstentionRatePct,
		closedTrades,
		activeRestingCount: activeResting.length,
		activeWaitTarget,
		latestQuantSignals,
	};
}

export async function getUsEquityPreMarketGateStatus(options: {
	forceRefresh?: boolean;
} = {}): Promise<UsEquityPreMarketGateDecision> {
	const nowMs = Date.now();
	const settings = await getTokenizedStockContractSettings();
	const client =
		settings.executionMode === "dry_run"
			? createExchangeClient()
			: createExchangeClientForExecutionMode(settings.executionMode);
	const [spyLoaded, qqqLoaded, contexts] = await Promise.all([
		loadBenchmarkWithBars(client, "SPYUSDT", "SPY_USDT", nowMs),
		loadBenchmarkWithBars(client, "QQQUSDT", "QQQ_USDT", nowMs),
		getLatestTokenizedStockContextBySymbols(settings.watchlist.map((w) => w.symbol)).catch(
			() => ({} as Record<string, TokenizedStockContextSnapshot>),
		),
	]);
	return resolveUsEquityPreMarketGate({
		dayKey: getUsEquityEasternDayKey(new Date(nowMs)),
		mode: settings.preMarketGateMode,
		aiEnabled: settings.preMarketAiAdvisorEnabled,
		spyBars1h: spyLoaded.bars1h,
		qqqBars1h: qqqLoaded.bars1h,
		watchlistSymbols: settings.watchlist.map((w) => w.symbol),
		contexts,
		forceRefresh: options.forceRefresh,
	});
}
