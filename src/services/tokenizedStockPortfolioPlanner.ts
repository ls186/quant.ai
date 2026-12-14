import { randomUUID } from "node:crypto";
import { z } from "zod";
import { createClient } from "../database/runtimeClient";
import { completePortfolio } from "../portfolio/completion";
import { quantEnvironment } from "../quant/environment";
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
	getTokenizedStockContractSettings,
} from "./tokenizedStockContractConfig";
import {
	type TokenizedStockSessionInfo,
	type TokenizedStockSessionRiskProfile,
	classifyTokenizedStockSession,
	getSessionRiskProfile,
} from "./tokenizedStockContractSession";
import {
	type ExecutionClient,
	type TokenizedStockContractPosition,
	type TokenizedStockContractSide,
	executeTokenizedStockContractClose,
	executeTokenizedStockContractOpen,
	getTokenizedStockContractState,
	syncTokenizedStockPositionProtections,
} from "./tokenizedStockContractTradingService";
import {
	type TokenizedStockUniverseResult,
	getTokenizedStockContractUniverse,
} from "./tokenizedStockContractUniverse";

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

export interface UsEquityCandidateMetric {
	symbol: string;
	contract: string;
	baseSymbol: string;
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
	atr14: number | null;
	atrPct: number | null;
	return4h: number | null;
	return24h: number | null;
	relativeStrengthVsQqq: number | null;
	stopLoss: number;
	takeProfit: number;
	score: number;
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

export interface UsEquityPortfolioSnapshot {
	cycleId: string;
	asOf: number;
	asOfIso: string;
	environment: string;
	executionMode: TokenizedStockContractSettings["executionMode"];
	session: TokenizedStockSessionInfo;
	sessionRisk: TokenizedStockSessionRiskProfile;
	benchmarks: {
		spy: UsEquityBenchmarkMetric;
		qqq: UsEquityBenchmarkMetric;
	};
	account: {
		budgetUsdt: number;
		usedMarginUsdt: number;
		remainingMarginUsdt: number;
		openCount: number;
		maxConcurrentPositions: number;
		maxLeverage: number;
		riskPercent: number;
		availableCashUsdt: number | null;
	};
	holdings: UsEquityHoldingReview[];
	candidates: UsEquityCandidateMetric[];
	excluded: Array<{ symbol: string; reason: string }>;
	blocks: string[];
}

export interface UsEquityPlanSelect {
	symbol: string;
	side: TokenizedStockContractSide;
	confidence: number;
	thesis: string;
	invalidation: string;
}

export interface UsEquityPlanExit {
	positionId: string;
	action: "close" | "reduce";
	percent: number;
	reason: string;
}

export interface UsEquityPortfolioPlan {
	mode: "hold" | "enter" | "manage";
	select?: UsEquityPlanSelect;
	exits: UsEquityPlanExit[];
	rationale: string;
	waitFor: string;
}

export interface UsEquityAdjudicatedPlan {
	plan: UsEquityPortfolioPlan;
	source: "llm" | "baseline_fallback";
	rejectedReasons: string[];
}

export interface UsEquityCycleActionReceipt {
	type: "open" | "close" | "protection";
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
	status: "executed" | "hold" | "blocked" | "failed";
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
	mode: z.enum(["hold", "enter", "manage"]).default("hold"),
	select: z
		.object({
			symbol: z.string().min(1),
			side: z.enum(["long", "short"]),
			confidence: z.number().min(0).max(1),
			thesis: z.string().optional().default(""),
			invalidation: z.string().optional().default(""),
		})
		.optional(),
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

async function loadBenchmark(
	client: IExchangeClient,
	symbol: string,
	contract: string,
): Promise<UsEquityBenchmarkMetric> {
	try {
		const rawCandles = await client.getFuturesCandles(contract, "1h", 64);
		const bars = normalizeCandleRows(rawCandles);
		if (bars.length < 25) {
			return {
				symbol,
				available: false,
				price: bars.length ? bars[bars.length - 1].c : null,
				return4h: null,
				return24h: null,
				ema20: null,
				ema50: null,
				trend: "unknown",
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
			symbol,
			available: true,
			price: Number(last.toFixed(4)),
			return4h: return4h !== null ? Number(return4h.toFixed(5)) : null,
			return24h: return24h !== null ? Number(return24h.toFixed(5)) : null,
			ema20: ema20 !== null ? Number(ema20.toFixed(4)) : null,
			ema50: ema50 !== null ? Number(ema50.toFixed(4)) : null,
			trend,
		};
	} catch {
		return {
			symbol,
			available: false,
			price: null,
			return4h: null,
			return24h: null,
			ema20: null,
			ema50: null,
			trend: "unknown",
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

export async function listTokenizedStockCycles(limit = 20): Promise<UsEquityPortfolioCycleRecord[]> {
	await ensureCycleTable();
	const safeLimit = Math.max(1, Math.min(50, Math.floor(limit || 20)));
	const res = await dbClient.execute({
		sql: "SELECT * FROM tokenized_stock_contract_cycles ORDER BY as_of DESC LIMIT ?",
		args: [safeLimit],
	});
	return (res.rows as unknown as Record<string, unknown>[]).map((row) => ({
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
	}));
}

export async function captureUsEquityPortfolioSnapshot(options: {
	client?: IExchangeClient;
	settings?: TokenizedStockContractSettings;
	universe?: TokenizedStockUniverseResult;
	nowMs?: number;
} = {}): Promise<UsEquityPortfolioSnapshot> {
	const nowMs = options.nowMs ?? Date.now();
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
	const state = await getTokenizedStockContractState({ tradesLimit: 20, refreshMarket: false });
	const contexts = await getLatestTokenizedStockContextBySymbols(
		settings.watchlist.map((w) => w.symbol),
	).catch(() => ({} as Record<string, TokenizedStockContextSnapshot>));

	const [spy, qqq, accountInfo] = await Promise.all([
		loadBenchmark(client, "SPYUSDT", "SPY_USDT"),
		loadBenchmark(client, "QQQUSDT", "QQQ_USDT"),
		client.getFuturesAccount().catch(() => null),
	]);

	const availableCashUsdt = optNum(accountInfo?.available);
	const blocks: string[] = [];
	if (!settings.enabled) blocks.push("module_disabled");
	if (!sessionRisk.allowNewEntries) blocks.push(`session_${session.session}`);
	if (settings.executionMode === "live" && !settings.liveEnabled) blocks.push("live_gate_closed");

	const holdings: UsEquityHoldingReview[] = [];
	let usedMarginUsdt = 0;
	for (const pos of state.positions) {
		usedMarginUsdt += pos.marginUsdt;
		const ticker = await client.getFuturesTicker(pos.contract).catch(() => null);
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
		});
	}

	const heldContracts = new Set(holdings.map((h) => h.contract));
	const remainingTotalMargin = Math.max(0, settings.budgetUsdt * settings.maxTotalMarginPct - usedMarginUsdt);
	const symbolMarginCap = settings.budgetUsdt * settings.maxSymbolMarginPct * sessionRisk.sizeMultiplier;
	const maxDeviationPct = Math.max(
		0.005,
		Number.parseFloat(process.env.TOKENIZED_STOCK_CONTRACT_MAX_PRICE_DEVIATION_PCT || "0.05") || 0.05,
	);

	const candidates: UsEquityCandidateMetric[] = [];
	const excluded: Array<{ symbol: string; reason: string }> = universe.blocked.map((b) => ({
		symbol: b.symbol,
		reason: b.reasonCode,
	}));

	for (const item of universe.tradable) {
		try {
			const [ticker, orderBook, rawCandles, info] = await Promise.all([
				client.getFuturesTicker(item.contract),
				client.getOrderBook(item.contract, 10),
				client.getFuturesCandles(item.contract, "1h", 80),
				client.getContractInfo(item.contract).catch(() => null),
			]);
			const rules = readContractQuantityRules(info || item.raw, "market");
			const tick = num(info?.priceTick ?? info?.tickSize ?? (item.raw as any)?.tickSize, 0.01);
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

			const bars = normalizeCandleRows(rawCandles);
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

			// Deterministic direction & stops
			let side: TokenizedStockContractSide = "long";
			if (ema20 !== null && ema50 !== null) {
				side = ema20 >= ema50 ? "long" : "short";
			} else if (return4h !== null) {
				side = return4h >= 0 ? "long" : "short";
			}
			if (ctx?.overallBias === "short_only") side = "short";
			if (ctx?.overallBias === "long_only") side = "long";

			const stopDistance = Math.max(atr14 * settings.stopAtrMult, price * 0.008);
			const rawStop = side === "long" ? price - stopDistance : price + stopDistance;
			const rawTp =
				side === "long"
					? price + stopDistance * settings.takeProfitRMultiple
					: price - stopDistance * settings.takeProfitRMultiple;
			const stopLoss = alignOrderPrice(rawStop, tick, side === "long" ? "down" : "up");
			const takeProfit = alignOrderPrice(rawTp, tick, side === "long" ? "up" : "down");

			// Deterministic risk-based sizing
			const targetRiskUsd = settings.budgetUsdt * (settings.riskPercent / 100) * sessionRisk.sizeMultiplier;
			const stopPct = Math.abs(price - stopLoss) / price;
			const leverage = Math.max(1, Math.min(settings.maxLeverage, 2));
			const riskBasedNotional = stopPct > 0 ? targetRiskUsd / stopPct : 0;
			const maxMarginAllowed = Math.min(symbolMarginCap, remainingTotalMargin);
			const maxNotionalByMargin = maxMarginAllowed * leverage;
			const desiredNotional = Math.min(riskBasedNotional, maxNotionalByMargin);
			const rawQty = desiredNotional > 0 ? desiredNotional / (price * rules.multiplier) : 0;
			const quantity = floorOrderQuantity(rawQty, rules.step, rules.max);
			const finalNotional = quantity * price * rules.multiplier;
			const finalMargin = finalNotional / leverage;
			const actualRiskUsd = finalNotional * stopPct;

			let budgetReason: string | undefined;
			if (!sessionRisk.allowNewEntries) budgetReason = "session_closed";
			else if (heldContracts.has(item.contract)) budgetReason = "already_held";
			else if (holdings.length >= settings.maxConcurrentPositions) budgetReason = "max_concurrent_positions";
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

			const momentumScore =
				((return4h ?? 0) * (side === "long" ? 1 : -1) * 100) +
				((relativeStrengthVsQqq ?? 0) * (side === "long" ? 1 : -1) * 60) -
				spreadBps * 0.08;

			candidates.push({
				symbol: item.symbol,
				contract: item.contract,
				baseSymbol: item.baseSymbol,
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
				atr14: Number(atr14.toFixed(4)),
				atrPct: atrPct !== null ? Number(atrPct.toFixed(3)) : null,
				return4h: return4h !== null ? Number(return4h.toFixed(5)) : null,
				return24h: return24h !== null ? Number(return24h.toFixed(5)) : null,
				relativeStrengthVsQqq:
					relativeStrengthVsQqq !== null ? Number(relativeStrengthVsQqq.toFixed(5)) : null,
				stopLoss,
				takeProfit,
				score: Number(momentumScore.toFixed(3)),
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

	candidates.sort((a, b) => Number(b.budget.ok) - Number(a.budget.ok) || b.score - a.score);

	return {
		cycleId,
		asOf: nowMs,
		asOfIso,
		environment: quantEnvironment().id,
		executionMode: settings.executionMode,
		session,
		sessionRisk,
		benchmarks: { spy, qqq },
		account: {
			budgetUsdt: settings.budgetUsdt,
			usedMarginUsdt: Number(usedMarginUsdt.toFixed(4)),
			remainingMarginUsdt: Number(remainingTotalMargin.toFixed(4)),
			openCount: holdings.length,
			maxConcurrentPositions: settings.maxConcurrentPositions,
			maxLeverage: settings.maxLeverage,
			riskPercent: settings.riskPercent,
			availableCashUsdt,
		},
		holdings,
		candidates,
		excluded,
		blocks,
	};
}

export function baselineUsEquityPlan(snapshot: UsEquityPortfolioSnapshot): UsEquityPortfolioPlan {
	if (snapshot.blocks.length > 0) {
		return {
			mode: "hold",
			exits: [],
			rationale: `存在前置阻断项 (${snapshot.blocks.join(", ")})，本轮保持观望。`,
			waitFor: "等待美东可交易时段开启且阻断项消除后再评估。",
		};
	}
	const eligible = snapshot.candidates.filter((c) => c.budget.ok);
	if (!eligible.length) {
		return {
			mode: "hold",
			exits: [],
			rationale: "当前无满足流动性、标指偏离与仓位预算硬门槛的美股候选，本轮观望。",
			waitFor: "等待点差收敛、标指偏离回落或持仓槽位释放。",
		};
	}
	const best = eligible[0];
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

function buildUsEquityPortfolioPrompt(snapshot: UsEquityPortfolioSnapshot): string {
	const compact = {
		asOf: snapshot.asOfIso,
		executionMode: snapshot.executionMode,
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
		blocks: snapshot.blocks,
		holdings: snapshot.holdings.map((h) => ({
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
		candidates: snapshot.candidates.slice(0, 12).map((c) => ({
			symbol: c.symbol,
			side: c.side,
			price: c.price,
			indexPrice: c.indexPrice,
			indexDeviationBps: c.indexDeviationBps,
			spreadBps: c.spreadBps,
			fundingRate: c.fundingRate,
			return4h: c.return4h,
			return24h: c.return24h,
			rsVsQqq: c.relativeStrengthVsQqq,
			atrPct: c.atrPct,
			stopLoss: c.stopLoss,
			takeProfit: c.takeProfit,
			score: c.score,
			budgetOk: c.budget.ok,
			budgetReason: c.budget.reason || null,
			marginUsdt: c.budget.marginUsdt,
			leverage: c.budget.leverage,
			context: c.context,
		})),
	};
	return `你是币安美股 USDT 永续合约（TRADIFI_PERPETUAL / EQUITY）组合决策员。
请严格基于下列结构化快照，只输出一个 JSON 对象，禁止输出任何 Markdown 或解释文字。

硬规则：
1. 参考基准是美股 SPYUSDT 与 QQQUSDT，不参考加密货币大盘。
2. 只能从 candidates 中选择 budgetOk=true 的标的，且每轮最多新开 1 个标的；不满足胜率/盈亏比时必须返回 mode="hold"。
3. 开仓方向 side、止损价、止盈价、杠杆与仓位已由代码按风险预算锁定，你只需评估是否入场（select）或管理/退出已有持仓（exits）。
4. confidence 必须在 0~1 之间，且开仓时必须 >= session.minConfidence (${snapshot.sessionRisk.minConfidence})。
5. 若 blocks 非空或 allowNewEntries=false，严禁输出 select。
6. rationale 不超过 140 字，waitFor 不超过 100 字，使用简洁中文。

输出 JSON 模板：
{
  "mode": "hold",
  "exits": [],
  "rationale": "简洁中文理由",
  "waitFor": "下一轮重点观察的条件"
}
若决定入场，附加 select：
{
  "mode": "enter",
  "select": {
    "symbol": "NVDAUSDT",
    "side": "long",
    "confidence": 0.78,
    "thesis": "入场核心依据",
    "invalidation": "失效条件"
  },
  "exits": [],
  "rationale": "...",
  "waitFor": "..."
}
若决定平仓或减仓已有持仓，在 exits 中填入：
[{ "positionId": "tsc_xxx", "action": "close", "percent": 100, "reason": "趋势破坏" }]

当前快照：
${JSON.stringify(compact)}`;
}

function stripEmptyFields(raw: unknown): Record<string, unknown> {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
	const obj = { ...(raw as Record<string, unknown>) };
	if (obj.select === null || obj.select === "" || (typeof obj.select === "object" && !Object.keys(obj.select as object).length)) {
		delete obj.select;
	}
	if (obj.exits === null) {
		obj.exits = [];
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
	const validExits: UsEquityPlanExit[] = [];
	for (const ex of data.exits) {
		if (!holdingsById.has(ex.positionId)) {
			rejectedReasons.push(`unknown_exit_position:${ex.positionId}`);
			continue;
		}
		validExits.push({
			positionId: ex.positionId,
			action: ex.action,
			percent: ex.action === "close" ? 100 : Math.max(10, Math.min(100, Math.round(ex.percent))),
			reason: clipText(ex.reason || "模型组合调仓退出", 120),
		});
	}

	let validSelect: UsEquityPlanSelect | undefined;
	if (data.select) {
		const sym = data.select.symbol.trim().toUpperCase().replace("_USDT", "USDT");
		const candidate = snapshot.candidates.find((c) => c.symbol === sym);
		if (snapshot.blocks.length > 0) {
			rejectedReasons.push(`blocked:${snapshot.blocks.join(",")}`);
		} else if (!snapshot.sessionRisk.allowNewEntries) {
			rejectedReasons.push("session_disallows_new_entries");
		} else if (!candidate) {
			rejectedReasons.push(`unknown_candidate:${sym}`);
		} else if (!candidate.budget.ok) {
			rejectedReasons.push(`candidate_budget_blocked:${candidate.budget.reason || "ineligible"}`);
		} else if (candidate.side !== data.select.side) {
			rejectedReasons.push(`side_mismatch:${data.select.side}_expected_${candidate.side}`);
		} else if (data.select.confidence < snapshot.sessionRisk.minConfidence) {
			rejectedReasons.push(
				`confidence_below_threshold:${data.select.confidence.toFixed(2)}<${snapshot.sessionRisk.minConfidence.toFixed(2)}`,
			);
		} else if (
			snapshot.account.openCount - validExits.filter((e) => e.action === "close").length >=
			snapshot.account.maxConcurrentPositions
		) {
			rejectedReasons.push("max_concurrent_positions");
		} else {
			validSelect = {
				symbol: candidate.symbol,
				side: candidate.side,
				confidence: Number(data.select.confidence.toFixed(3)),
				thesis: clipText(data.select.thesis || `${candidate.symbol} 趋势入场`, 140),
				invalidation: clipText(
					data.select.invalidation || `触及止损价 ${candidate.stopLoss}`,
					100,
				),
			};
		}
	}

	const finalMode: UsEquityPortfolioPlan["mode"] = validSelect
		? "enter"
		: validExits.length > 0
			? "manage"
			: "hold";

	return {
		plan: {
			mode: finalMode,
			...(validSelect ? { select: validSelect } : {}),
			exits: validExits,
			rationale: clipText(
				data.rationale ||
					(validSelect
						? `选择 ${validSelect.symbol} (${validSelect.side})`
						: validExits.length
							? `执行 ${validExits.length} 笔持仓退出/减仓`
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
	reason?: string;
	client?: IExchangeClient;
	llmCompleter?: (
		prompt: string,
		expiresAt: number,
	) => Promise<{ text: string; model: string; usage: Record<string, unknown> }>;
	nowMs?: number;
} = {}): Promise<UsEquityPortfolioCycleRecord> {
	const nowMs = options.nowMs ?? Date.now();
	const actions: UsEquityCycleActionReceipt[] = [];
	const settings = await getTokenizedStockContractSettings();

	// First run deterministic exit/protection check on open positions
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

	const snapshot = await captureUsEquityPortfolioSnapshot({
		client: options.client,
		settings,
		nowMs,
	});
	const baseline = baselineUsEquityPlan(snapshot);

	let model = "deterministic";
	let usage: Record<string, unknown> | null = null;
	let proposal: UsEquityAdjudicatedPlan;

	// If hard-blocked AND no holdings to manage, skip paid LLM call cleanly
	if (snapshot.blocks.length > 0 && snapshot.holdings.length === 0) {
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

	try {
		const prompt = buildUsEquityPortfolioPrompt(snapshot);
		const completer = options.llmCompleter || completePortfolio;
		const llmResp = await completer(prompt, Date.now() + 55_000);
		model = llmResp.model || "unknown";
		usage = (llmResp.usage as Record<string, unknown>) || null;
		proposal = adjudicateUsEquityPlan(snapshot, llmResp.text);
	} catch (error) {
		logger.warn(`美股永续单次结构化决策调用 LLM 失败，回退确定性基线: ${String(error)}`);
		proposal = {
			plan: {
				mode: "hold",
				exits: [],
				rationale: `LLM 调用异常 (${error instanceof Error ? error.message : String(error)})，安全回退观望。`,
				waitFor: "等待下一轮调度重试。",
			},
			source: "baseline_fallback",
			rejectedReasons: ["llm_call_failed"],
		};
	}

	// Execute exits first
	for (const ex of proposal.plan.exits) {
		const holding = snapshot.holdings.find((h) => h.positionId === ex.positionId);
		if (!holding) continue;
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
			orderId: res.trade?.orderId,
		});
	}

	// Execute select if approved
	if (proposal.plan.select) {
		const candidate = snapshot.candidates.find((c) => c.symbol === proposal.plan.select!.symbol);
		if (candidate && candidate.budget.ok) {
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
					maxHoldingHours: settings.maxHoldingHours,
					session: snapshot.session,
					market: {
						price: candidate.price,
						bid: candidate.bid,
						ask: candidate.ask,
						depthUsdt: candidate.depthUsdt,
						referencePrice: candidate.indexPrice ?? undefined,
						referenceStale: false,
					},
					source: "us_equity_portfolio_planner",
					llmDecisionId: snapshot.cycleId,
					idempotencyKey: `eq-open-${snapshot.cycleId}-${candidate.symbol}`,
				},
				options.client ? { client: options.client as ExecutionClient } : {},
			);
			actions.push({
				type: "open",
				symbol: candidate.symbol,
				positionId: res.position?.positionId,
				side: candidate.side,
				success: res.success,
				dryRun: res.dryRun,
				message: res.message,
				orderId: (res.order as any)?.id ? String((res.order as any).id) : undefined,
			});
		}
	}

	const executedTradeCount = actions.filter((a) => a.type !== "protection" && a.success).length;
	const failedTradeCount = actions.filter((a) => a.type !== "protection" && !a.success).length;
	const status: UsEquityPortfolioCycleRecord["status"] =
		executedTradeCount > 0
			? "executed"
			: failedTradeCount > 0
				? "failed"
				: snapshot.blocks.length > 0
					? "blocked"
					: "hold";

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
		reason: proposal.plan.rationale,
		asOf: snapshot.asOfIso,
		updatedAt: new Date().toISOString(),
	};
	await saveUsEquityCycleRecord(record);
	return record;
}
