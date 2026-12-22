import { z } from "zod";
import { createHash } from "node:crypto";
import { calculateEntrySizing } from "../services/entryRiskSizing";
import { floorOrderQuantity, meetsMinimumNotional } from "../utils/orderUtils";

const money = z.number().positive().max(1e9);
export const portfolioPolicy = z.strictObject({
	mode: z.enum(["legacy", "shadow", "execute"]),
	resting: z.boolean().optional(),
	controlledA: z.boolean().optional(),
	waitRecheck: z.boolean().optional(),
	counterfactualRecall: z.boolean().optional(),
	trigger: z.enum(["periodic", "event", "hybrid"]).optional(),
	riskPercent: z.number().min(0.01).max(2),
	costBps: z.number().min(1).max(200),
	maxSpreadBps: z.number().positive().max(100),
	tradeLoss: money,
	accountLoss: money,
	aiLoss: money,
	dailyLoss: money,
	groupLoss: money,
	strategyLoss: money,
	grossLimit: money,
	sideLimit: money,
	symbolLimit: money,
	marginLimit: money,
	leverage: z.number().int().min(1).max(3),
	ttlSeconds: z.number().int().min(15).max(300),
});
export type Policy = z.infer<typeof portfolioPolicy>;
// Defaults never activate either model calls or trading.
export const defaults: Policy = {
	mode: "legacy",
	riskPercent: 0.2,
	costBps: 24,
	maxSpreadBps: 10,
	tradeLoss: 1,
	accountLoss: 5,
	aiLoss: 2,
	dailyLoss: 5,
	groupLoss: 2,
	strategyLoss: 2,
	grossLimit: 500,
	sideLimit: 300,
	symbolLimit: 100,
	marginLimit: 25,
	leverage: 1,
	ttlSeconds: 90,
};
export const digest = (v: unknown) =>
	createHash("sha256").update(JSON.stringify(v)).digest("hex");
export type Side = "long" | "short";
export type Exposure = {
	symbol: string;
	side: Side;
	notional: number;
	risk: number;
	owner: string;
	strategy: string;
};
export type Account = {
	basis: string;
	asOf: number;
	equity: number;
	wallet: number;
	available: number;
	dailyLoss: number;
	remainingLoss: number | null;
	blocked: boolean;
	warn: boolean;
	maxPositions: number;
	aiSlots: number;
	aiLeverage: number;
	held: number;
	reserved: number;
	aiHeld: number;
	aiReserved: number;
};
export type Quote = {
	entry: number;
	stop: number;
	side: Side;
	symbol: string;
	capacity: number;
	step: number;
	min: number;
	max: number;
	multiplier: number;
	minNotional: number;
	spreadBps: number;
};
export type Stance = "pause" | "defensive" | "normal";

export function summarize(exposures: Exposure[]) {
	const totals = {
		long: 0,
		short: 0,
		gross: 0,
		net: 0,
		risk: 0,
		aiRisk: 0,
		strategyRisk: 0,
	};
	for (const p of exposures) {
		if (
			![p.risk, p.notional].every((x) => Number.isFinite(x) && x >= 0) ||
			!["long", "short"].includes(p.side)
		)
			throw Error("invalid_exposure");
		totals[p.side] += p.notional;
		totals.risk += p.risk;
		if (p.owner === "ai" || p.owner === "scanner" || p.owner === "unknown") totals.aiRisk += p.risk;
		if (p.strategy === "portfolio") totals.strategyRisk += p.risk;
	}
	totals.gross = totals.long + totals.short;
	totals.net = totals.long - totals.short;
	return totals;
}

export function allocate(
	policy: Policy,
	a: Account,
	book: Exposure[],
	q: Quote,
	groupUsed: number,
	stance: Stance,
	riskScale = 1,
) {
	const totals = summarize(book);
	const deny = (reason: string) => ({ ok: false as const, reason });
	if (a.blocked || stance === "pause") return deny("paused");
	if (
		![
			a.maxPositions,
			a.held,
			a.reserved,
			a.aiSlots,
			a.aiHeld,
			a.aiReserved,
			a.aiLeverage,
		].every((v) => Number.isSafeInteger(v) && v >= 0) ||
		![
			a.dailyLoss,
			a.available,
			groupUsed,
			q.spreadBps,
			a.remainingLoss ?? 0,
		].every((v) => Number.isFinite(v) && v >= 0) ||
		![
			a.equity,
			q.capacity,
			q.step,
			q.min,
			q.max,
			q.multiplier,
			q.minNotional,
		].every((v) => Number.isFinite(v) && v > 0)
	)
		return deny("invalid_budget");
	if (a.held + a.reserved >= a.maxPositions) return deny("account_slots");
	if (a.aiHeld + a.aiReserved >= a.aiSlots) return deny("ai_slots");
	if (book.some((p) => p.symbol === q.symbol)) return deny("symbol_occupied");
	if (q.spreadBps > policy.maxSpreadBps) return deny("spread");
	const leverage = Math.min(policy.leverage, a.aiLeverage);
	if (leverage < 1) return deny("leverage");
	const boundedRiskScale =
		Number.isFinite(riskScale) ? Math.max(0.5, Math.min(1, riskScale)) : 1;
	const scale = (a.warn || stance === "defensive" ? 0.5 : 1) * boundedRiskScale;
	const rooms = {
		trade: policy.tradeLoss * scale,
		account: policy.accountLoss - totals.risk,
		ai: policy.aiLoss - totals.aiRisk,
		// Account-wide open risk across all channels is already capped by `account` (and `safety`).
		// Keep `daily` scoped to realized daily loss + AI/scanner open risk so non-AI 4H swing
		// positions do not starve Portfolio AI down to near-zero budget when realized dailyLoss is 0.
		daily: policy.dailyLoss - a.dailyLoss - totals.aiRisk,
		group: policy.groupLoss - groupUsed,
		strategy: policy.strategyLoss - totals.strategyRisk,
		...(a.remainingLoss === null
			? {}
			: { safety: a.remainingLoss - totals.risk }),
	};
	const margins = {
		available: a.available,
		margin: policy.marginLimit,
		gross: (policy.grossLimit - totals.gross) / leverage,
		side: (policy.sideLimit - totals[q.side]) / leverage,
		symbol: policy.symbolLimit / leverage,
		liquidity: q.capacity / leverage,
	};
	for (const [key, value] of Object.entries({ ...rooms, ...margins }))
		if (!(value > 0)) return deny(key);
	const caps = (limits: Record<string, number>) =>
		Object.entries(limits).map(([reason, value]) => ({ reason, value }));
	const costBps = policy.costBps + q.spreadBps;
	const sizing = calculateEntrySizing({
		equity: a.equity,
		riskPercent: policy.riskPercent * scale,
		entryPrice: q.entry,
		stopPrice: q.stop,
		side: q.side,
		costBps,
		leverage,
		riskCaps: caps(rooms),
		marginCaps: caps(margins),
	});
	const quantity = floorOrderQuantity(
		sizing.notional / (q.entry * q.multiplier),
		q.step,
		q.max,
	);
	if (
		!(quantity >= q.min) ||
		!meetsMinimumNotional(quantity * q.multiplier, q.entry, q.minNotional)
	)
		return deny("minimum_order");
	const notional = quantity * q.multiplier * q.entry;
	const risk =
		notional * (Math.abs(q.entry - q.stop) / q.entry + costBps / 10000);
	if (
		!Number.isFinite(risk) ||
		risk > sizing.approvedRiskUsdt + 1e-9 ||
		notional > sizing.notional + 1e-9
	)
		return deny("rounding");
	return {
		ok: true as const,
		quantity,
		notional,
		leverage,
		margin: notional / leverage,
		risk,
		approved: sizing.approvedRiskUsdt,
		rooms,
		margins,
		limits: sizing.steps,
	};
}

export type AddScaleSlice = {
	quantity: number;
	notional: number;
	margin: number;
	risk: number;
};

export type HoldingAddOption = {
	entry: number;
	newStop: number;
	leverage: number;
	layer: number;
	maxLayers: number;
	groupUsed: number;
	scales: {
		quarter?: AddScaleSlice;
		half?: AddScaleSlice;
	};
};

/**
 * Deterministic bounded-autonomy sizing for pyramiding onto an existing profitable Portfolio AI holding.
 * Caps each add layer at <= 50% of current position size, <= 0.5x single-trade risk budget,
 * and enforces account/AI/daily/group/strategy/symbol/margin ceilings without consuming a new slot.
 */
export function allocateAddition(
	policy: Policy,
	a: Account,
	book: Exposure[],
	holding: {
		symbol: string;
		side: Side;
		quantity: number;
		notional: number;
		leverage: number;
		addCount: number;
	},
	q: Quote,
	groupUsed: number,
	maxLayers = 2,
	riskScale = 1,
): HoldingAddOption | null {
	if (a.blocked || a.warn || holding.addCount >= maxLayers) return null;
	if (q.spreadBps > policy.maxSpreadBps) return null;
	const leverage = Math.round(holding.leverage);
	if (
		!Number.isInteger(leverage) ||
		leverage < 1 ||
		leverage > Math.min(policy.leverage, a.aiLeverage)
	) {
		return null;
	}
	const addRiskDist =
		holding.side === "long" ? q.entry - q.stop : q.stop - q.entry;
	if (!(addRiskDist > 0) || !(holding.quantity > 0) || !(q.entry > 0)) {
		return null;
	}
	const totals = summarize(book);
	const boundedRiskScale =
		Number.isFinite(riskScale) ? Math.max(0.5, Math.min(1, riskScale)) : 1;
	const rooms: Record<string, number> = {
		trade: policy.tradeLoss * 0.5 * boundedRiskScale,
		account: policy.accountLoss - totals.risk,
		ai: policy.aiLoss - totals.aiRisk,
		daily: policy.dailyLoss - a.dailyLoss - totals.aiRisk,
		group: policy.groupLoss - groupUsed,
		strategy: policy.strategyLoss - totals.strategyRisk,
		...(a.remainingLoss === null
			? {}
			: { safety: a.remainingLoss - totals.risk }),
	};
	const margins: Record<string, number> = {
		available: a.available,
		margin: policy.marginLimit - holding.notional / leverage,
		gross: (policy.grossLimit - totals.gross) / leverage,
		side: (policy.sideLimit - totals[holding.side]) / leverage,
		symbol: (policy.symbolLimit - holding.notional) / leverage,
		liquidity: q.capacity / leverage,
	};
	for (const value of [...Object.values(rooms), ...Object.values(margins)]) {
		if (!Number.isFinite(value) || !(value > 0)) return null;
	}
	const caps = (limits: Record<string, number>) =>
		Object.entries(limits).map(([reason, value]) => ({ reason, value }));
	const costBps = policy.costBps + q.spreadBps;
	const sizing = calculateEntrySizing({
		equity: a.equity,
		riskPercent: policy.riskPercent * 0.5 * boundedRiskScale,
		entryPrice: q.entry,
		stopPrice: q.stop,
		side: holding.side,
		costBps,
		leverage,
		riskCaps: caps(rooms),
		marginCaps: caps(margins),
	});
	const budgetMaxQty = sizing.notional / (q.entry * q.multiplier);
	const makeSlice = (targetQty: number): AddScaleSlice | undefined => {
		const qty = floorOrderQuantity(
			Math.min(targetQty, budgetMaxQty),
			q.step,
			q.max,
		);
		if (
			!(qty >= q.min) ||
			!meetsMinimumNotional(qty * q.multiplier, q.entry, q.minNotional)
		) {
			return undefined;
		}
		const notional = Number((qty * q.multiplier * q.entry).toFixed(4));
		const risk = Number(
			(notional * (addRiskDist / q.entry + costBps / 10000)).toFixed(4),
		);
		if (
			!Number.isFinite(risk) ||
			risk > sizing.approvedRiskUsdt + 1e-6 ||
			notional > sizing.notional + 1e-6
		) {
			return undefined;
		}
		return {
			quantity: qty,
			notional,
			margin: Number((notional / leverage).toFixed(4)),
			risk,
		};
	};
	const quarter = makeSlice(holding.quantity * 0.25);
	const half = makeSlice(holding.quantity * 0.5);
	if (!quarter && !half) return null;
	return {
		entry: q.entry,
		newStop: q.stop,
		leverage,
		layer: holding.addCount + 1,
		maxLayers,
		groupUsed: Number(groupUsed.toFixed(4)),
		scales: {
			...(quarter ? { quarter } : {}),
			...(half && (!quarter || half.quantity > quarter.quantity) ? { half } : {}),
		},
	};
}

// Wide fallback take-profit multiple (in R = |entry - stop|) mounted as exchange-native TAKE_PROFIT
// for Portfolio AI positions so extreme spikes or restarts lock profits while trailing/AI reviews lead normal exits.
export const PORTFOLIO_FALLBACK_TP_RR = 3;

export function computePortfolioFallbackTakeProfit(
	side: Side,
	entry: number,
	stop: number,
	rrMultiple = PORTFOLIO_FALLBACK_TP_RR,
): number | undefined {
	if (
		!Number.isFinite(entry) ||
		!Number.isFinite(stop) ||
		!Number.isFinite(rrMultiple) ||
		!(entry > 0) ||
		!(stop > 0) ||
		!(rrMultiple > 0)
	) {
		return undefined;
	}
	const riskDistance = side === "long" ? entry - stop : stop - entry;
	if (!(riskDistance > 0)) return undefined;
	const rawTarget =
		side === "long"
			? entry + riskDistance * rrMultiple
			: Math.max(entry - riskDistance * rrMultiple, entry * 0.1);
	const rounded = Number(rawTarget.toPrecision(10));
	if (!Number.isFinite(rounded) || !(rounded > 0)) return undefined;
	if (side === "long" ? !(rounded > entry) : !(rounded < entry)) return undefined;
	return rounded;
}

/** Index/dominance contracts excluded from Portfolio AI cross-sectional relative-strength entries. */
export const PORTFOLIO_EXCLUDED_INDEX_SYMBOLS = new Set<string>(["BTCDOM"]);

export type HigherTimeframeExhaustion = {
	rsi4h: number;
	rangePos10d: number;
	windowHours: number;
};

export type HtfExhaustionTier = "ok" | "caution_gtx_only" | "blocked";

export const PORTFOLIO_HTF_CAUTION_SCORE_MULT = 0.5;

/**
 * Two-tier higher-timeframe exhaustion guard using 4H Wilder RSI14 + 10-day range percentile:
 * - blocked: extreme oversold bottom (short: rsi4h <= 25 or (rsi4h <= 30 && rangePos10d <= 0.15))
 *            or extreme overbought top (long: rsi4h >= 75 or (rsi4h >= 70 && rangePos10d >= 0.85))
 * - caution_gtx_only: stretched near multi-day top/bottom (short: rsi4h <= 35 && rangePos10d <= 0.20;
 *            long: rsi4h >= 65 && rangePos10d >= 0.80) -> forbid IOC chase & attenuate score
 */
export function classifyHtfExhaustion(
	side: Side,
	htf: HigherTimeframeExhaustion | undefined,
): HtfExhaustionTier {
	if (
		!htf ||
		!Number.isFinite(htf.rsi4h) ||
		!Number.isFinite(htf.rangePos10d)
	) {
		return "ok";
	}
	const { rsi4h, rangePos10d } = htf;
	if (side === "short") {
		if (rsi4h <= 25 || (rsi4h <= 30 && rangePos10d <= 0.15)) return "blocked";
		if (rsi4h <= 35 && rangePos10d <= 0.2) return "caution_gtx_only";
		return "ok";
	}
	if (rsi4h >= 75 || (rsi4h >= 70 && rangePos10d >= 0.85)) return "blocked";
	if (rsi4h >= 65 && rangePos10d >= 0.8) return "caution_gtx_only";
	return "ok";
}
