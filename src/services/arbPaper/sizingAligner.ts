/**
 * Cross-exchange Paper Arbitrage Sizing Aligner (M2.2a — v2 Section 7.1).
 *
 * Pure deterministic fixed-point (BigInt) alignment engine:
 * - Zero credentials, zero signing, zero mutation of account leverage or margin mode.
 * - `s_i = qtyStep_i * contractSize_i * underlyingScale_i` in exact Decimal arithmetic.
 * - Buy max protective limit floored to `priceTick`; sell min protective limit ceiled to `priceTick`;
 *   all constraints re-verified AFTER rounding.
 * - Separate conservative upper-bound price for short-leg notional & margin budgeting.
 * - Stage 1: Global exact match via BigInt LCM (solves `11 vs 10, max 176 -> 110/110 (0% residual)`).
 * - Stage 2: Bounded integer search with explicit `unproven_feasible` on search budget exhaustion.
 * - Single shared residual limit evaluator for preview, send, and fill verification.
 */

import {
	absDec,
	addDec,
	alignDecimals,
	ceilToStep,
	cmpDec,
	type Decimal,
	averagePrice,
	takerFeeUsdt,
	decimalToNumber,
	divCeilBigInt,
	divDecCeilInt,
	divDecFloorInt,
	divFloorBigInt,
	floorToStep,
	formatDecimal,
	lcmBigInt,
	maxDec,
	minDec,
	mulDec,
	mulDecInt,
	normalizeDecimal,
	parseDecimal,
	subDec,
} from "./decimalMath";

export type ArbVenue = "binance" | "okx" | "gate";

export interface OrderbookLevel {
	price: string | number;
	/** Quantity in native leg units (base coins for Binance, contracts for OKX/Gate unless qtyUnit="base"). */
	qty: string | number;
	qtyUnit?: "native" | "base";
}

export interface VenueContractSpec {
	exchange: ArbVenue;
	/** Display / normalized economic underlying symbol, e.g. "BTC", "PEPE". */
	baseAsset: string;
	/** Must be "USDT" for linear USDT-M perpetuals. */
	quoteAsset: string;
	/** Must be true. */
	linear: boolean;
	/** Venue-native contract identifier, e.g. "BTCUSDT", "BTC-USDT-SWAP", "BTC_USDT". */
	contractId: string;
	/** Native order quantity unit. */
	nativeUnit: "base" | "contract";
	/** Base coins represented by 1 native unit (e.g. "1" for Binance, "0.01" for OKX BTC swap, "0.0001" for Gate BTC). */
	contractSize: string | number;
	/** Optional multiplier when economic underlying is scaled (e.g. 1000PEPE vs PEPE -> "1000", default "1"). */
	underlyingScale?: string | number;
	/** Minimum native quantity increment (lot size / step size). */
	qtyStep: string | number;
	/** Minimum native order quantity. */
	minQty: string | number;
	/** Maximum native order quantity per order. */
	maxQty: string | number;
	/** Minimum notional in USDT. */
	minNotionalUsdt: string | number;
	/** Price tick size in USDT. */
	priceTick: string | number;
	/** Metadata / rule revision identifier. */
	ruleVersion: string;
	/** Contract trading status. */
	status: "TRADING" | "MAINTENANCE" | "DELISTING" | "HALTED";
	/** Taker fee in bps (e.g. 5 = 0.05%). */
	takerFeeBps: number;
	/** Maker fee in bps (optional informational). */
	makerFeeBps?: number;
	/** Maintenance margin rate (e.g. 0.005 = 0.5%). */
	maintenanceMarginRate: number;
	/** Max allowed leverage for the risk tier. */
	maxLeverage: number;
	/** Max position notional allowed in current risk tier (USDT). */
	riskTierLimitUsdt: number;
	/** Independent available margin on this venue (USDT). */
	availableBalanceUsdt: number;
	/** Optional unsettled funding on this venue (negative deducts available margin; positive is never pre-credited). */
	unsettledFundingUsdt?: number;
	/** Current configured read-only leverage on this venue (never mutated by aligner). */
	leverage: number;
	/** Funding interval hours & next funding timestamp (ms), optional informational. */
	fundingIntervalHours?: number | null;
	nextFundingTimeMs?: number | null;
	fundingRate?: number | null;
}

export interface ResidualLimitConfig {
	/** Max allowed relative residual |qL - qS| / max(qL, qS) in percent (e.g. 1.0 = 1%). */
	maxRelativeResidualPct: number;
	/** Max allowed absolute residual |qL - qS| * conservativeRefPrice in USDT. */
	maxAbsoluteResidualUsdt: number;
}

export const DEFAULT_ARB_RESIDUAL_LIMITS: ResidualLimitConfig = {
	maxRelativeResidualPct: 1.0,
	maxAbsoluteResidualUsdt: 25.0,
};

export interface SizingAlignInput {
	economicSymbol: string;
	longSpec: VenueContractSpec;
	shortSpec: VenueContractSpec;
	/** Asks on the long venue (sorted ascending or unsorted; aligner sorts safely). */
	longAsks: OrderbookLevel[];
	/** Bids on the short venue (sorted descending or unsorted; aligner sorts safely). */
	shortBids: OrderbookLevel[];
	/** Optional best bid on long venue & best ask on short venue for conservative price bounds. */
	longBestBid?: string | number | null;
	shortBestAsk?: string | number | null;
	longMarkPrice?: string | number | null;
	shortMarkPrice?: string | number | null;
	/** Target notional per leg in USDT (upper bound). */
	targetNotionalUsdt: string | number;
	/** Slippage protection band in bps (applied symmetrically before tick floor/ceil). */
	slippageBps: number;
	/** Optional explicit conservative upper price for short-leg notional/margin budget. */
	shortConservativeUpperPrice?: string | number | null;
	/** Optional extra buffer bps for short-leg conservative upper price if not explicitly supplied (default max(2*slippageBps, 100)). */
	shortUpperBufferBps?: number;
	/** Unified residual limits shared across preview / send / fill. */
	residualLimits?: ResidualLimitConfig;
	/** Minimum required utilization ratio of max feasible matched base quantity (0..100, default 0). */
	minUtilizationPct?: number;
	/** Bounded integer search step cap before returning `unproven_feasible` (default 20_000). */
	maxSearchBudget?: number;
	/** Stress test price/multiplier shock percentage (default 5%). */
	stressShockPct?: number;
	/** Explicit quote timestamp & freshness max age for preview expiry. */
	observedAt?: number;
	previewTtlMs?: number;
}

export interface ResidualEvaluation {
	classification: "zero_quantity" | "within_limits" | "exceeds_limits";
	longBaseQty: string;
	shortBaseQty: string;
	absDiffBaseQty: string;
	relativeResidualPct: number | null;
	absoluteResidualUsdt: number;
	passedRelative: boolean;
	passedAbsolute: boolean;
	passed: boolean;
	limits: ResidualLimitConfig;
}

export interface DepthWalkSummary {
	availableBaseQty: string;
	filledBaseQty: string;
	levelsWithinLimit: number;
	levelsUsed: number;
	vwapPrice: string | null;
	worstFillPrice: string | null;
	fullyCovered: boolean;
}

export interface LegAlignmentResult {
	exchange: ArbVenue;
	side: "BUY" | "SELL";
	positionSide: "LONG" | "SHORT";
	contractId: string;
	ruleVersion: string;
	nativeUnit: "base" | "contract";
	contractSize: string;
	underlyingScale: string;
	qtyStep: string;
	baseStep: string;
	integerSteps: string;
	nativeQty: string;
	baseQty: string;
	rawLimitPrice: string;
	protectiveLimitPrice: string;
	budgetPrice: string;
	budgetNotionalUsdt: number;
	estimatedVwapPrice: string | null;
	estimatedNotionalUsdt: number;
	estimatedFeeUsdt: number;
	requiredInitialMarginUsdt: number;
	maintenanceMarginUsdt: number;
	availableMarginUsdt: number;
	marginUtilizationPct: number;
	riskTierLimitUsdt: number;
	leverage: number;
	depth: DepthWalkSummary;
	feasibleStepRange: { minSteps: string; maxSteps: string };
}

export interface WorstCaseExposureSummary {
	conservativeRefPrice: string;
	shortConservativeUpperPrice: string;
	hedgedBaseQty: string;
	residualBaseQty: string;
	relativeResidualPct: number;
	absoluteResidualUsdt: number;
	netExposureRangeUsdt: { minUsdt: number; maxUsdt: number };
	worstSingleLegNakedUsdt: number;
	worstInFlightCombinedNotionalUsdt: number;
	stressShockPct: number;
	stressAdverseResidualUsdt: number;
	utilizationPct: number;
}

export interface SizingAlignResult {
	status: "feasible_exact" | "feasible_bounded" | "infeasible" | "unproven_feasible";
	feasible: boolean;
	economicSymbol: string;
	searchStats: {
		mode: "exact_lcm" | "bounded_search" | "none";
		iterationsChecked: number;
		maxSearchBudget: number;
		exhaustive: boolean;
		exactMatchAvailableIgnoringUtilization: boolean;
		exactMatchCandidate?: {
			longSteps: string;
			shortSteps: string;
			baseQty: string;
			utilizationPct: number;
		} | null;
	};
	blockingReasons: string[];
	warnings: string[];
	longLeg: LegAlignmentResult | null;
	shortLeg: LegAlignmentResult | null;
	residual: ResidualEvaluation | null;
	worstCase: WorstCaseExposureSummary | null;
	fundingSchedule: {
		longExchange: ArbVenue;
		shortExchange: ArbVenue;
		longIntervalHours: number | null;
		shortIntervalHours: number | null;
		longNextFundingTimeMs: number | null;
		shortNextFundingTimeMs: number | null;
		longFundingRate: number | null;
		shortFundingRate: number | null;
		synchronized: boolean | null;
	};
	residualLimits: ResidualLimitConfig;
	observedAt: number;
	expiresAt: number;
}

/**
 * Unified residual checker shared across preview, order submission, and fill reconciliation
 * (v2 Section 7.1 #4: never allow 1.0% at preview and 1.5% at fill).
 */
export function evaluateResidualLimits(
	qL: Decimal,
	qS: Decimal,
	conservativeRefPrice: Decimal,
	limits: ResidualLimitConfig = DEFAULT_ARB_RESIDUAL_LIMITS,
): ResidualEvaluation {
	const zero = parseDecimal(0);
	if (qL.value <= 0n && qS.value <= 0n) {
		return {
			classification: "zero_quantity",
			longBaseQty: "0",
			shortBaseQty: "0",
			absDiffBaseQty: "0",
			relativeResidualPct: null,
			absoluteResidualUsdt: 0,
			passedRelative: false,
			passedAbsolute: false,
			passed: false,
			limits: { ...limits },
		};
	}
	const diff = absDec(subDec(qL, qS));
	const maxQ = maxDec(qL, qS);
	const relRatio = maxQ.value > 0n
		? decimalToNumber(diff) / decimalToNumber(maxQ)
		: 1;
	const relativeResidualPct = Number((relRatio * 100).toFixed(6));
	const absUsdtDec = mulDec(diff, conservativeRefPrice);
	const absoluteResidualUsdt = Number(decimalToNumber(absUsdtDec).toFixed(6));

	// Exact rational check for relative residual: diff / maxQ <= maxRelPct / 100
	const maxRelDec = parseDecimal(Math.max(0, limits.maxRelativeResidualPct));
	const hundred = parseDecimal(100);
	const lhsRel = mulDec(diff, hundred);
	const rhsRel = mulDec(maxQ, maxRelDec);
	const passedRelative = maxQ.value > 0n && cmpDec(lhsRel, rhsRel) <= 0;

	const maxAbsDec = parseDecimal(Math.max(0, limits.maxAbsoluteResidualUsdt));
	const passedAbsolute = cmpDec(absUsdtDec, maxAbsDec) <= 0;
	const passed = passedRelative && passedAbsolute;

	return {
		classification: passed ? "within_limits" : "exceeds_limits",
		longBaseQty: formatDecimal(qL),
		shortBaseQty: formatDecimal(qS),
		absDiffBaseQty: formatDecimal(diff),
		relativeResidualPct,
		absoluteResidualUsdt,
		passedRelative,
		passedAbsolute,
		passed,
		limits: { ...limits },
	};
}

interface NormalizedBookLevel {
	price: Decimal;
	baseQty: Decimal;
}

function normalizeLevels(
	levels: OrderbookLevel[],
	spec: VenueContractSpec,
	side: "asks" | "bids",
): NormalizedBookLevel[] {
	const unitToBase = mulDec(parseDecimal(spec.contractSize), parseDecimal(spec.underlyingScale ?? 1));
	const out: NormalizedBookLevel[] = [];
	for (const lv of levels || []) {
		try {
			const price = parseDecimal(lv.price);
			const qty = parseDecimal(lv.qty);
			if (price.value <= 0n || qty.value <= 0n) continue;
			const baseQty = lv.qtyUnit === "base" ? qty : mulDec(qty, unitToBase);
			if (baseQty.value <= 0n) continue;
			out.push({ price, baseQty });
		} catch {
			// Skip malformed level
		}
	}
	out.sort((a, b) => (side === "asks" ? cmpDec(a.price, b.price) : cmpDec(b.price, a.price)));
	return out;
}

function sumDepthWithinLimit(
	levels: NormalizedBookLevel[],
	limitPrice: Decimal,
	side: "BUY" | "SELL",
): { totalBase: Decimal; levelsWithinLimit: number } {
	let total = parseDecimal(0);
	let count = 0;
	for (const lv of levels) {
		const ok = side === "BUY" ? cmpDec(lv.price, limitPrice) <= 0 : cmpDec(lv.price, limitPrice) >= 0;
		if (!ok) break;
		total = addDec(total, lv.baseQty);
		count++;
	}
	return { totalBase: total, levelsWithinLimit: count };
}

function walkDepthForQty(
	levels: NormalizedBookLevel[],
	limitPrice: Decimal,
	side: "BUY" | "SELL",
	targetBaseQty: Decimal,
): DepthWalkSummary & { notional: Decimal } {
	const { totalBase, levelsWithinLimit } = sumDepthWithinLimit(levels, limitPrice, side);
	if (targetBaseQty.value <= 0n) {
		return {
			availableBaseQty: formatDecimal(totalBase),
			filledBaseQty: "0",
			notional: parseDecimal(0),
			levelsWithinLimit,
			levelsUsed: 0,
			vwapPrice: null,
			worstFillPrice: null,
			fullyCovered: false,
		};
	}
	let remaining = targetBaseQty;
	let filled = parseDecimal(0);
	let notional = parseDecimal(0);
	let levelsUsed = 0;
	let worstFillPrice: Decimal | null = null;
	for (const lv of levels) {
		const ok = side === "BUY" ? cmpDec(lv.price, limitPrice) <= 0 : cmpDec(lv.price, limitPrice) >= 0;
		if (!ok || remaining.value <= 0n) break;
		const take = minDec(remaining, lv.baseQty);
		if (take.value > 0n) {
			filled = addDec(filled, take);
			notional = addDec(notional, mulDec(take, lv.price));
			remaining = subDec(remaining, take);
			levelsUsed++;
			worstFillPrice = lv.price;
		}
	}
	const fullyCovered = remaining.value === 0n && cmpDec(filled, targetBaseQty) === 0;
	return {
		notional,
		availableBaseQty: formatDecimal(totalBase),
		filledBaseQty: formatDecimal(filled),
		levelsWithinLimit,
		levelsUsed,
		vwapPrice: averagePrice(notional, filled),
		worstFillPrice: worstFillPrice ? formatDecimal(worstFillPrice) : null,
		fullyCovered,
	};
}

export function paperDepthNotional(input: SizingAlignInput, leg: LegAlignmentResult, quantity: Decimal): Decimal {
	const levels = leg.side === "BUY"
		? normalizeLevels(input.longAsks, input.longSpec, "asks")
		: normalizeLevels(input.shortBids, input.shortSpec, "bids");
	return walkDepthForQty(levels, parseDecimal(leg.protectiveLimitPrice), leg.side, quantity).notional;
}

interface LegConstraintBounds {
	baseStep: Decimal;
	qtyStep: Decimal;
	minSteps: bigint;
	maxSteps: bigint;
	rawLimitPrice: Decimal;
	protectiveLimitPrice: Decimal;
	budgetPrice: Decimal;
	minNotionalCheckPrice: Decimal;
	effectiveAvailableMargin: Decimal;
	availableDepthBase: Decimal;
	levelsWithinLimit: number;
	blockingReasons: string[];
}

function computeLegBounds(
	spec: VenueContractSpec,
	side: "BUY" | "SELL",
	levels: NormalizedBookLevel[],
	targetNotional: Decimal,
	slippageBps: number,
	explicitBudgetPrice: Decimal | null,
	shortUpperBufferBps: number,
	altBestCounterPrice: Decimal | null,
	markPrice: Decimal | null,
	legTag: "long" | "short",
): LegConstraintBounds {
	const blockingReasons: string[] = [];
	const qtyStep = parseDecimal(spec.qtyStep);
	const contractSize = parseDecimal(spec.contractSize);
	const underlyingScale = parseDecimal(spec.underlyingScale ?? 1);
	const baseStep = mulDec(mulDec(qtyStep, contractSize), underlyingScale);
	const priceTick = parseDecimal(spec.priceTick);
	const minQty = parseDecimal(spec.minQty);
	const maxQty = parseDecimal(spec.maxQty);
	const minNotional = parseDecimal(spec.minNotionalUsdt);

	if (spec.status !== "TRADING") {
		blockingReasons.push(`${legTag}_contract_not_trading:${spec.status}`);
	}
	if (!spec.linear || String(spec.quoteAsset).toUpperCase() !== "USDT") {
		blockingReasons.push(`${legTag}_non_linear_or_non_usdt`);
	}
	if (qtyStep.value <= 0n || contractSize.value <= 0n || underlyingScale.value <= 0n || priceTick.value <= 0n) {
		blockingReasons.push(`${legTag}_invalid_contract_precision`);
	}
	if (!Number.isFinite(spec.leverage) || spec.leverage <= 0 || spec.leverage > spec.maxLeverage) {
		blockingReasons.push(`${legTag}_leverage_invalid_or_exceeds_tier`);
	}
	if (levels.length === 0) {
		blockingReasons.push(`${legTag}_orderbook_empty`);
	}

	const bestPrice = levels[0]?.price ?? parseDecimal(0);
	const zero = parseDecimal(0);
	if (bestPrice.value <= 0n) {
		return {
			baseStep,
			qtyStep,
			minSteps: 1n,
			maxSteps: 0n,
			rawLimitPrice: zero,
			protectiveLimitPrice: zero,
			budgetPrice: zero,
			minNotionalCheckPrice: zero,
			effectiveAvailableMargin: zero,
			availableDepthBase: zero,
			levelsWithinLimit: 0,
			blockingReasons,
		};
	}

	const bpsFactor = parseDecimal(Math.max(0, slippageBps));
	const tenThousand = parseDecimal(10000);

	// Detect crossed orderbook when counter top-of-book is supplied (P1-1)
	if (altBestCounterPrice && altBestCounterPrice.value > 0n) {
		if (side === "BUY" && cmpDec(altBestCounterPrice, bestPrice) >= 0) {
			blockingReasons.push(`${legTag}_crossed_orderbook`);
		}
		if (side === "SELL" && cmpDec(altBestCounterPrice, bestPrice) <= 0) {
			blockingReasons.push(`${legTag}_crossed_orderbook`);
		}
	}

	// Exact fixed-point calculation for rawLimitPrice: bestPrice * (10000 ± slip) / 10000
	// BUY max protective limit = floor(bestAsk * (1 + slip), priceTick)
	// SELL min protective limit = ceil(bestBid * (1 - slip), priceTick)
	const slipMultiplierNum = side === "BUY" ? addDec(tenThousand, bpsFactor) : subDec(tenThousand, bpsFactor);
	const exactRawScaled = mulDec(bestPrice, slipMultiplierNum);
	const exactRawLimit = normalizeDecimal({ value: exactRawScaled.value, scale: exactRawScaled.scale + 4 });
	const protectiveLimitPrice = side === "BUY"
		? floorToStep(exactRawLimit, priceTick)
		: ceilToStep(exactRawLimit, priceTick);

	if (protectiveLimitPrice.value <= 0n) {
		blockingReasons.push(`${legTag}_protective_limit_non_positive`);
	}

	// Re-verify depth AFTER tick rounding (v2 Section 7.1 #2)
	const { totalBase: availableDepthBase, levelsWithinLimit } = sumDepthWithinLimit(levels, protectiveLimitPrice, side);
	if (availableDepthBase.value <= 0n || levelsWithinLimit === 0) {
		blockingReasons.push(`${legTag}_insufficient_depth_within_limit`);
	}

	// Budget price:
	// - For BUY: protectiveLimitPrice is the exact upper execution bound.
	// - For SELL: sell protective floor CANNOT cap notional/margin if filled higher; require conservative upper bound
	//   that dominates protectiveLimitPrice, bestPrice, bestAsk, markPrice, AND explicitBudgetPrice (P0-5).
	let budgetPrice: Decimal;
	if (side === "BUY") {
		budgetPrice = protectiveLimitPrice;
	} else {
		const bufNum = addDec(tenThousand, parseDecimal(Math.max(0, shortUpperBufferBps)));
		const bufferedScaled = mulDec(bestPrice, bufNum);
		const buffered = normalizeDecimal({ value: bufferedScaled.value, scale: bufferedScaled.scale + 4 });
		budgetPrice = maxDec(bestPrice, protectiveLimitPrice);
		if (explicitBudgetPrice && explicitBudgetPrice.value > 0n) {
			budgetPrice = maxDec(budgetPrice, explicitBudgetPrice);
		} else {
			budgetPrice = maxDec(budgetPrice, buffered);
		}
		if (altBestCounterPrice && altBestCounterPrice.value > 0n) {
			budgetPrice = maxDec(budgetPrice, altBestCounterPrice);
		}
		if (markPrice && markPrice.value > 0n) {
			budgetPrice = maxDec(budgetPrice, markPrice);
		}
	}

	// Min-notional check price: conservative low bound that exchange order validation / fill could see
	const minNotionalCheckPrice = side === "BUY"
		? minDec(bestPrice, protectiveLimitPrice)
		: protectiveLimitPrice;

	// Effective available margin (only subtract negative unsettled funding; never pre-credit positive unsettled funding)
	const unsettledPenalty = typeof spec.unsettledFundingUsdt === "number" && Number.isFinite(spec.unsettledFundingUsdt) && spec.unsettledFundingUsdt < 0
		? Math.abs(spec.unsettledFundingUsdt)
		: 0;
	const availNum = Math.max(0, (Number.isFinite(spec.availableBalanceUsdt) ? spec.availableBalanceUsdt : 0) - unsettledPenalty);
	const effectiveAvailableMargin = parseDecimal(availNum);
	if (effectiveAvailableMargin.value <= 0n) {
		blockingReasons.push(`${legTag}_insufficient_margin`);
	}

	// Compute integer step lower bound `minSteps`
	let minSteps = 1n;
	if (minQty.value > 0n && qtyStep.value > 0n) {
		const byMinQty = divDecCeilInt(minQty, qtyStep);
		if (byMinQty > minSteps) minSteps = byMinQty;
	}
	if (minNotional.value > 0n && baseStep.value > 0n && minNotionalCheckPrice.value > 0n) {
		const stepMinNotional = mulDec(baseStep, minNotionalCheckPrice);
		if (stepMinNotional.value > 0n) {
			const byMinNot = divDecCeilInt(minNotional, stepMinNotional);
			if (byMinNot > minSteps) minSteps = byMinNot;
		}
	}

	// Compute integer step upper bound `maxSteps`
	let maxSteps = maxQty.value > 0n && qtyStep.value > 0n ? divDecFloorInt(maxQty, qtyStep) : 0n;

	// Target notional cap using budgetPrice
	if (targetNotional.value > 0n && baseStep.value > 0n && budgetPrice.value > 0n) {
		const stepBudgetNotional = mulDec(baseStep, budgetPrice);
		const byTarget = divDecFloorInt(targetNotional, stepBudgetNotional);
		if (byTarget < maxSteps) maxSteps = byTarget;
	} else {
		maxSteps = 0n;
	}

	// Risk tier notional cap (independent per venue; check independently so target cap never hides risk-tier failure)
	const riskTierCap = parseDecimal(Math.max(0, spec.riskTierLimitUsdt));
	if (baseStep.value > 0n && budgetPrice.value > 0n) {
		const stepBudgetNotional = mulDec(baseStep, budgetPrice);
		const byRiskTier = divDecFloorInt(riskTierCap, stepBudgetNotional);
		if (byRiskTier < minSteps && !blockingReasons.includes(`${legTag}_risk_tier_limit_exceeded`)) {
			blockingReasons.push(`${legTag}_risk_tier_limit_exceeded`);
		}
		if (byRiskTier < maxSteps) maxSteps = byRiskTier;
	}

	// Independent venue margin + round-trip taker fee + maintenance safety buffer check
	// Pure BigInt rational math (zero float `1/leverage` truncation for e.g. leverage=3):
	//   notional * (1 + leverage * (2*takerFeeRate + 0.25*mmr)) <= effectiveAvailableMargin * leverage
	if (spec.leverage > 0 && baseStep.value > 0n && budgetPrice.value > 0n) {
		const levDec = parseDecimal(spec.leverage);
		const takerFeeBpsDec = parseDecimal(Math.max(0, spec.takerFeeBps));
		const takerFeeRateDec = normalizeDecimal({ value: takerFeeBpsDec.value, scale: takerFeeBpsDec.scale + 4 });
		const mmrDec = parseDecimal(Math.max(0, spec.maintenanceMarginRate));
		const extraRatePerNotional = addDec(
			mulDec(parseDecimal(2), takerFeeRateDec),
			mulDec(parseDecimal("0.25"), mmrDec),
		);
		const denomFactor = addDec(parseDecimal(1), mulDec(levDec, extraRatePerNotional));
		const availTimesLev = mulDec(effectiveAvailableMargin, levDec);
		const stepCostScaled = mulDec(mulDec(baseStep, budgetPrice), denomFactor);
		if (stepCostScaled.value > 0n) {
			const byMargin = divDecFloorInt(availTimesLev, stepCostScaled);
			if (byMargin < minSteps && !blockingReasons.includes(`${legTag}_insufficient_margin`)) {
				blockingReasons.push(`${legTag}_insufficient_margin`);
			}
			if (byMargin < maxSteps) maxSteps = byMargin;
		}
	}

	// Orderbook depth within protective limit (checked independently against minSteps)
	if (baseStep.value > 0n) {
		const byDepth = divDecFloorInt(availableDepthBase, baseStep);
		if (byDepth < minSteps && !blockingReasons.includes(`${legTag}_insufficient_depth_within_limit`)) {
			blockingReasons.push(`${legTag}_insufficient_depth_within_limit`);
		}
		if (byDepth < maxSteps) maxSteps = byDepth;
	}

	if (maxSteps < minSteps && blockingReasons.length === 0) {
		blockingReasons.push(`${legTag}_min_exceeds_max_feasible_steps`);
	}

	return {
		baseStep,
		qtyStep,
		minSteps,
		maxSteps,
		rawLimitPrice: exactRawLimit,
		protectiveLimitPrice,
		budgetPrice,
		minNotionalCheckPrice,
		effectiveAvailableMargin,
		availableDepthBase,
		levelsWithinLimit,
		blockingReasons,
	};
}

interface CandidateSolution {
	nL: bigint;
	nS: bigint;
	qL: Decimal;
	qS: Decimal;
	diff: Decimal;
	maxQ: Decimal;
	minQ: Decimal;
}

/** Deterministic comparator: minimize relative residual, then absolute residual, then maximize hedged size. */
function isBetterCandidate(a: CandidateSolution, b: CandidateSolution): boolean {
	// Compare relative residual exactly: a.diff / a.maxQ vs b.diff / b.maxQ  <=> a.diff * b.maxQ vs b.diff * a.maxQ
	const lhsRel = mulDec(a.diff, b.maxQ);
	const rhsRel = mulDec(b.diff, a.maxQ);
	const cmpRel = cmpDec(lhsRel, rhsRel);
	if (cmpRel !== 0) return cmpRel < 0;

	const cmpAbs = cmpDec(a.diff, b.diff);
	if (cmpAbs !== 0) return cmpAbs < 0;

	const cmpHedged = cmpDec(a.minQ, b.minQ);
	if (cmpHedged !== 0) return cmpHedged > 0;

	return a.nL > b.nL;
}

function buildLegResult(
	spec: VenueContractSpec,
	side: "BUY" | "SELL",
	levels: NormalizedBookLevel[],
	bounds: LegConstraintBounds,
	steps: bigint,
): LegAlignmentResult {
	const nativeQty = mulDecInt(bounds.qtyStep, steps);
	const baseQty = mulDecInt(bounds.baseStep, steps);
	const { notional, ...depth } = walkDepthForQty(levels, bounds.protectiveLimitPrice, side, baseQty);
	const budgetNotionalUsdt = Number(decimalToNumber(mulDec(baseQty, bounds.budgetPrice)).toFixed(6));
	const estimatedNotionalUsdt = Number(decimalToNumber(notional).toFixed(6));
	const estimatedFeeUsdt = takerFeeUsdt(notional, spec.takerFeeBps);
	const requiredInitialMarginUsdt = Number((budgetNotionalUsdt / spec.leverage).toFixed(6));
	const maintenanceMarginUsdt = Number((budgetNotionalUsdt * Math.max(0, spec.maintenanceMarginRate)).toFixed(6));
	const availNum = decimalToNumber(bounds.effectiveAvailableMargin);
	const marginUtilizationPct = availNum > 0
		? Number(((requiredInitialMarginUsdt + estimatedFeeUsdt * 2) / availNum * 100).toFixed(3))
		: 100;

	return {
		exchange: spec.exchange,
		side,
		positionSide: side === "BUY" ? "LONG" : "SHORT",
		contractId: spec.contractId,
		ruleVersion: spec.ruleVersion,
		nativeUnit: spec.nativeUnit,
		contractSize: formatDecimal(parseDecimal(spec.contractSize)),
		underlyingScale: formatDecimal(parseDecimal(spec.underlyingScale ?? 1)),
		qtyStep: formatDecimal(bounds.qtyStep),
		baseStep: formatDecimal(bounds.baseStep),
		integerSteps: steps.toString(),
		nativeQty: formatDecimal(nativeQty),
		baseQty: formatDecimal(baseQty),
		rawLimitPrice: formatDecimal(bounds.rawLimitPrice),
		protectiveLimitPrice: formatDecimal(bounds.protectiveLimitPrice),
		budgetPrice: formatDecimal(bounds.budgetPrice),
		budgetNotionalUsdt,
		estimatedVwapPrice: depth.vwapPrice,
		estimatedNotionalUsdt,
		estimatedFeeUsdt,
		requiredInitialMarginUsdt,
		maintenanceMarginUsdt,
		availableMarginUsdt: Number(availNum.toFixed(6)),
		marginUtilizationPct,
		riskTierLimitUsdt: spec.riskTierLimitUsdt,
		leverage: spec.leverage,
		depth,
		feasibleStepRange: {
			minSteps: bounds.minSteps.toString(),
			maxSteps: bounds.maxSteps.toString(),
		},
	};
}

/** After a terminal long fill, re-evaluate only the unsubmitted short leg.
 * Never increase authorized steps or round a hedge above the verified long quantity. */
export function sizeConfirmedHedge(
	input: SizingAlignInput, approved: LegAlignmentResult, confirmedLong: string, conservativeRefPrice: string,
) {
	const qty = parseDecimal(confirmedLong);
	if (qty.value <= 0n || !input.residualLimits) return null;
	const levels = normalizeLevels(input.shortBids, input.shortSpec, "bids");
	const bounds = computeLegBounds(
		input.shortSpec, "SELL", levels, parseDecimal(input.targetNotionalUsdt), input.slippageBps,
		input.shortConservativeUpperPrice == null ? null : parseDecimal(input.shortConservativeUpperPrice),
		input.shortUpperBufferBps ?? Math.max(input.slippageBps * 2, 100),
		input.shortBestAsk == null ? null : parseDecimal(input.shortBestAsk),
		input.shortMarkPrice == null ? null : parseDecimal(input.shortMarkPrice), "short",
	);
	if (bounds.blockingReasons.length || bounds.baseStep.value <= 0n ||
		cmpDec(bounds.protectiveLimitPrice, parseDecimal(approved.protectiveLimitPrice)) !== 0 ||
		cmpDec(bounds.budgetPrice, parseDecimal(approved.budgetPrice)) > 0) return null;
	let steps = divDecFloorInt(qty, bounds.baseStep);
	if (steps > BigInt(approved.integerSteps)) steps = BigInt(approved.integerSteps);
	if (steps > bounds.maxSteps) steps = bounds.maxSteps;
	if (steps < bounds.minSteps || steps <= 0n) return null;
	const base = mulDecInt(bounds.baseStep, steps);
	const residual = evaluateResidualLimits(qty, base, maxDec(bounds.budgetPrice, parseDecimal(conservativeRefPrice)), input.residualLimits);
	if (!residual.passed) return null;
	return { base: formatDecimal(base), native: formatDecimal(mulDecInt(bounds.qtyStep, steps)) };
}

/**
 * Solve cross-exchange arbitrage sizing alignment using exact BigInt LCM + bounded integer search.
 */
export function alignCrossExchangeSizing(input: SizingAlignInput): SizingAlignResult {
	const observedAt = input.observedAt ?? Date.now();
	const previewTtlMs = Math.max(1_000, Math.min(60_000, input.previewTtlMs ?? 15_000));
	const expiresAt = observedAt + previewTtlMs;
	const residualLimits: ResidualLimitConfig = {
		maxRelativeResidualPct: Math.max(0, input.residualLimits?.maxRelativeResidualPct ?? DEFAULT_ARB_RESIDUAL_LIMITS.maxRelativeResidualPct),
		maxAbsoluteResidualUsdt: Math.max(0, input.residualLimits?.maxAbsoluteResidualUsdt ?? DEFAULT_ARB_RESIDUAL_LIMITS.maxAbsoluteResidualUsdt),
	};
	const minUtilizationPct = Math.max(0, Math.min(100, input.minUtilizationPct ?? 0));
	const maxSearchBudget = Math.max(1, Math.min(200_000, Math.floor(input.maxSearchBudget ?? 20_000)));
	const stressShockPct = Math.max(0.5, Math.min(50, input.stressShockPct ?? 5));
	const shortUpperBufferBps = input.shortUpperBufferBps ?? Math.max(Math.max(0, input.slippageBps) * 2, 100);

	const blockingReasons: string[] = [];
	const warnings: string[] = [];

	const longBaseNorm = String(input.longSpec.baseAsset || "").trim().toUpperCase();
	const shortBaseNorm = String(input.shortSpec.baseAsset || "").trim().toUpperCase();
	if (!longBaseNorm || !shortBaseNorm || longBaseNorm !== shortBaseNorm) {
		blockingReasons.push("economic_underlying_mismatch");
	}
	if (input.longSpec.exchange === input.shortSpec.exchange) {
		warnings.push("same_venue_long_short_paper_check");
	}

	const longAsks = normalizeLevels(input.longAsks, input.longSpec, "asks");
	const shortBids = normalizeLevels(input.shortBids, input.shortSpec, "bids");

	// Economic price scale consistency guard (P1-1: prevents mixing 1000PEPE quote price with PEPE quote price)
	if (longAsks.length > 0 && shortBids.length > 0) {
		const pL = longAsks[0].price;
		const pS = shortBids[0].price;
		const maxP = maxDec(pL, pS);
		const minP = minDec(pL, pS);
		if (minP.value > 0n && cmpDec(maxP, mulDec(minP, parseDecimal(2))) > 0) {
			blockingReasons.push("leg_price_scale_mismatch");
		}
	}

	const targetNotional = parseDecimal(input.targetNotionalUsdt);
	if (targetNotional.value <= 0n) {
		blockingReasons.push("target_notional_non_positive");
	}

	const longBestBid = input.longBestBid != null ? parseDecimal(input.longBestBid) : null;
	const shortBestAsk = input.shortBestAsk != null ? parseDecimal(input.shortBestAsk) : null;
	const longMark = input.longMarkPrice != null ? parseDecimal(input.longMarkPrice) : null;
	const shortMark = input.shortMarkPrice != null ? parseDecimal(input.shortMarkPrice) : null;
	const explicitShortUpper = input.shortConservativeUpperPrice != null ? parseDecimal(input.shortConservativeUpperPrice) : null;

	const longBounds = computeLegBounds(
		input.longSpec,
		"BUY",
		longAsks,
		targetNotional,
		input.slippageBps,
		null,
		shortUpperBufferBps,
		longBestBid,
		longMark,
		"long",
	);
	const shortBounds = computeLegBounds(
		input.shortSpec,
		"SELL",
		shortBids,
		targetNotional,
		input.slippageBps,
		explicitShortUpper,
		shortUpperBufferBps,
		shortBestAsk,
		shortMark,
		"short",
	);

	for (const r of [...longBounds.blockingReasons, ...shortBounds.blockingReasons]) {
		if (!blockingReasons.includes(r)) blockingReasons.push(r);
	}

	const fundingSchedule = {
		longExchange: input.longSpec.exchange,
		shortExchange: input.shortSpec.exchange,
		longIntervalHours: input.longSpec.fundingIntervalHours ?? null,
		shortIntervalHours: input.shortSpec.fundingIntervalHours ?? null,
		longNextFundingTimeMs: input.longSpec.nextFundingTimeMs ?? null,
		shortNextFundingTimeMs: input.shortSpec.nextFundingTimeMs ?? null,
		longFundingRate: input.longSpec.fundingRate ?? null,
		shortFundingRate: input.shortSpec.fundingRate ?? null,
		synchronized:
			input.longSpec.nextFundingTimeMs != null && input.shortSpec.nextFundingTimeMs != null
				? Math.abs(input.longSpec.nextFundingTimeMs - input.shortSpec.nextFundingTimeMs) <= 60_000
				: null,
	};

	const emptySearchStats = {
		mode: "none" as const,
		iterationsChecked: 0,
		maxSearchBudget,
		exhaustive: true,
		exactMatchAvailableIgnoringUtilization: false,
		exactMatchCandidate: null,
	};

	if (blockingReasons.length > 0 || longBounds.maxSteps < longBounds.minSteps || shortBounds.maxSteps < shortBounds.minSteps) {
		return {
			status: "infeasible",
			feasible: false,
			economicSymbol: input.economicSymbol,
			searchStats: emptySearchStats,
			blockingReasons,
			warnings,
			longLeg: null,
			shortLeg: null,
			residual: null,
			worstCase: null,
			fundingSchedule,
			residualLimits,
			observedAt,
			expiresAt,
		};
	}

	// Conservative reference price = max(long protective buy limit, short conservative upper price)
	const conservativeRefPrice = maxDec(longBounds.budgetPrice, shortBounds.budgetPrice);

	// Utilization denominator: max matched base size achievable under per-leg constraints
	const maxLongBase = mulDecInt(longBounds.baseStep, longBounds.maxSteps);
	const maxShortBase = mulDecInt(shortBounds.baseStep, shortBounds.maxSteps);
	const utilizationDenom = minDec(maxLongBase, maxShortBase);
	const minUtilDec = parseDecimal(minUtilizationPct);
	const hundred = parseDecimal(100);

	const meetsUtilization = (hedgedBase: Decimal): boolean => {
		if (minUtilizationPct <= 0) return true;
		if (utilizationDenom.value <= 0n) return false;
		// hedgedBase * 100 >= utilizationDenom * minUtilPct
		return cmpDec(mulDec(hedgedBase, hundred), mulDec(utilizationDenom, minUtilDec)) >= 0;
	};

	const utilizationPctOf = (hedgedBase: Decimal): number => {
		if (utilizationDenom.value <= 0n) return 0;
		return Number(((decimalToNumber(hedgedBase) / decimalToNumber(utilizationDenom)) * 100).toFixed(4));
	};

	// Helper: post-rounding full re-verification of a candidate (nL, nS)
	const verifyCandidate = (nL: bigint, nS: bigint): CandidateSolution | null => {
		if (nL < longBounds.minSteps || nL > longBounds.maxSteps) return null;
		if (nS < shortBounds.minSteps || nS > shortBounds.maxSteps) return null;
		const qL = mulDecInt(longBounds.baseStep, nL);
		const qS = mulDecInt(shortBounds.baseStep, nS);
		if (qL.value <= 0n || qS.value <= 0n) return null;
		const hedged = minDec(qL, qS);
		if (!meetsUtilization(hedged)) return null;
		const resEval = evaluateResidualLimits(qL, qS, conservativeRefPrice, residualLimits);
		if (!resEval.passed) return null;
		// Re-verify post-rounding orderbook depth & minNotional
		if (cmpDec(qL, longBounds.availableDepthBase) > 0 || cmpDec(qS, shortBounds.availableDepthBase) > 0) return null;
		return {
			nL,
			nS,
			qL,
			qS,
			diff: absDec(subDec(qL, qS)),
			maxQ: maxDec(qL, qS),
			minQ: hedged,
		};
	};

	// =========================================================================
	// STAGE 1: GLOBAL EXACT MATCH VIA BIGINT LCM
	// =========================================================================
	const { aVal: aL, bVal: aS } = alignDecimals(longBounds.baseStep, shortBounds.baseStep);
	const commonMultiple = lcmBigInt(aL, aS);
	const kL = commonMultiple / aL;
	const kS = commonMultiple / aS;

	const mMaxL = divFloorBigInt(longBounds.maxSteps, kL);
	const mMaxS = divFloorBigInt(shortBounds.maxSteps, kS);
	const mMax = mMaxL < mMaxS ? mMaxL : mMaxS;

	const mMinL = divCeilBigInt(longBounds.minSteps, kL);
	const mMinS = divCeilBigInt(shortBounds.minSteps, kS);
	const mMin = mMinL > mMinS ? mMinL : mMinS;

	let exactMatchCandidate: SizingAlignResult["searchStats"]["exactMatchCandidate"] = null;
	let exactMatchAvailableIgnoringUtilization = false;

	if (mMax >= 1n && mMax >= mMin) {
		const exactNL = mMax * kL;
		const exactNS = mMax * kS;
		const exactBase = mulDecInt(longBounds.baseStep, exactNL);
		const exactUtil = utilizationPctOf(exactBase);
		exactMatchAvailableIgnoringUtilization = true;
		exactMatchCandidate = {
			longSteps: exactNL.toString(),
			shortSteps: exactNS.toString(),
			baseQty: formatDecimal(exactBase),
			utilizationPct: exactUtil,
		};

		const verifiedExact = verifyCandidate(exactNL, exactNS);
		if (verifiedExact) {
			return finalizeFeasibleResult(
				"feasible_exact",
				input,
				longAsks,
				shortBids,
				longBounds,
				shortBounds,
				conservativeRefPrice,
				residualLimits,
				stressShockPct,
				utilizationPctOf(verifiedExact.minQ),
				fundingSchedule,
				observedAt,
				expiresAt,
				verifiedExact,
				warnings,
				{
					mode: "exact_lcm",
					iterationsChecked: 1,
					maxSearchBudget,
					exhaustive: true,
					exactMatchAvailableIgnoringUtilization: true,
					exactMatchCandidate,
				},
			);
		}
		if (!meetsUtilization(exactBase)) {
			warnings.push("exact_match_excluded_by_min_utilization");
		}
	}

	// =========================================================================
	// STAGE 2: BOUNDED INTEGER SEARCH (WITH UTILIZATION-NARROWED BOUNDS & `unproven_feasible` GUARD)
	// =========================================================================
	// Narrow lower bounds using `minUtilizationPct` BEFORE checking search budget (P1-2)
	let effMinL = longBounds.minSteps;
	let effMinS = shortBounds.minSteps;
	if (minUtilizationPct > 0 && utilizationDenom.value > 0n) {
		const minHedgedScaled = mulDec(utilizationDenom, minUtilDec);
		const minHedgedBase = normalizeDecimal({ value: minHedgedScaled.value, scale: minHedgedScaled.scale + 2 });
		const utilMinL = divDecCeilInt(minHedgedBase, longBounds.baseStep);
		const utilMinS = divDecCeilInt(minHedgedBase, shortBounds.baseStep);
		if (utilMinL > effMinL) effMinL = utilMinL;
		if (utilMinS > effMinS) effMinS = utilMinS;
	}

	if (effMinL > longBounds.maxSteps || effMinS > shortBounds.maxSteps) {
		if (exactMatchAvailableIgnoringUtilization && minUtilizationPct > 0) {
			blockingReasons.push("exact_match_excluded_by_min_utilization");
		}
		blockingReasons.push("no_integer_pair_within_residual_and_utilization_limits");
		return {
			status: "infeasible",
			feasible: false,
			economicSymbol: input.economicSymbol,
			searchStats: {
				mode: "bounded_search",
				iterationsChecked: 0,
				maxSearchBudget,
				exhaustive: true,
				exactMatchAvailableIgnoringUtilization,
				exactMatchCandidate,
			},
			blockingReasons,
			warnings,
			longLeg: null,
			shortLeg: null,
			residual: null,
			worstCase: null,
			fundingSchedule,
			residualLimits,
			observedAt,
			expiresAt,
		};
	}

	const spanL = longBounds.maxSteps - effMinL + 1n;
	const spanS = shortBounds.maxSteps - effMinS + 1n;
	const iterateLong = spanL <= spanS;
	const outerMin = iterateLong ? effMinL : effMinS;
	const outerMax = iterateLong ? longBounds.maxSteps : shortBounds.maxSteps;
	const outerSpan = iterateLong ? spanL : spanS;
	const innerMin = iterateLong ? effMinS : effMinL;
	const innerMax = iterateLong ? shortBounds.maxSteps : longBounds.maxSteps;
	const outerStep = iterateLong ? longBounds.baseStep : shortBounds.baseStep;
	const innerStep = iterateLong ? shortBounds.baseStep : longBounds.baseStep;

	const budgetBig = BigInt(maxSearchBudget);
	const exhaustive = outerSpan <= budgetBig;
	let iterationsChecked = 0;
	let best: CandidateSolution | null = null;

	const testOuter = (nOuter: bigint) => {
		iterationsChecked++;
		const qOuter = mulDecInt(outerStep, nOuter);
		const floorInner = divDecFloorInt(qOuter, innerStep);
		const ceilInner = divDecCeilInt(qOuter, innerStep);

		const probeInners = new Set<bigint>();
		for (const cand of [floorInner, ceilInner, innerMin, innerMax]) {
			const clamped = cand < innerMin ? innerMin : (cand > innerMax ? innerMax : cand);
			probeInners.add(clamped);
		}
		for (const nInner of probeInners) {
			const nL = iterateLong ? nOuter : nInner;
			const nS = iterateLong ? nInner : nOuter;
			const verified = verifyCandidate(nL, nS);
			if (verified && (!best || isBetterCandidate(verified, best))) {
				best = verified;
			}
		}
	};

	if (exhaustive) {
		for (let n = outerMax; n >= outerMin; n--) {
			testOuter(n);
		}
	} else {
		// Budget-capped deterministic sweep: top window + evenly spaced grid + bottom window
		const tailCap = BigInt(Math.min(500, Math.floor(maxSearchBudget / 4)));
		const visited = new Set<bigint>();
		const probe = (n: bigint) => {
			if (visited.has(n) || iterationsChecked >= maxSearchBudget) return;
			visited.add(n);
			testOuter(n);
		};
		// Top (highest utilization)
		for (let i = 0n; i < tailCap && outerMax - i >= outerMin; i++) {
			probe(outerMax - i);
		}
		// Bottom
		for (let i = 0n; i < tailCap && outerMin + i <= outerMax; i++) {
			probe(outerMin + i);
		}
		// Uniform stride across remaining budget
		const remaining = maxSearchBudget - iterationsChecked;
		if (remaining > 0) {
			const remBig = BigInt(remaining);
			const stride = outerSpan / remBig;
			const stepBig = stride > 1n ? stride : 1n;
			for (let n = outerMax; n >= outerMin && iterationsChecked < maxSearchBudget; n -= stepBig) {
				probe(n);
			}
		}
	}

	if (best) {
		if (!exhaustive) warnings.push("bounded_search_budget_reached_suboptimal_possible");
		return finalizeFeasibleResult(
			"feasible_bounded",
			input,
			longAsks,
			shortBids,
			longBounds,
			shortBounds,
			conservativeRefPrice,
			residualLimits,
			stressShockPct,
			utilizationPctOf((best as CandidateSolution).minQ),
			fundingSchedule,
			observedAt,
			expiresAt,
			best,
			warnings,
			{
				mode: "bounded_search",
				iterationsChecked,
				maxSearchBudget,
				exhaustive,
				exactMatchAvailableIgnoringUtilization,
				exactMatchCandidate,
			},
		);
	}

	if (!exhaustive) {
		blockingReasons.push("search_budget_exhausted_unproven_feasible");
		if (exactMatchAvailableIgnoringUtilization && minUtilizationPct > 0) {
			blockingReasons.push("exact_match_excluded_by_min_utilization");
		}
		return {
			status: "unproven_feasible",
			feasible: false,
			economicSymbol: input.economicSymbol,
			searchStats: {
				mode: "bounded_search",
				iterationsChecked,
				maxSearchBudget,
				exhaustive: false,
				exactMatchAvailableIgnoringUtilization,
				exactMatchCandidate,
			},
			blockingReasons,
			warnings,
			longLeg: null,
			shortLeg: null,
			residual: null,
			worstCase: null,
			fundingSchedule,
			residualLimits,
			observedAt,
			expiresAt,
		};
	}

	if (exactMatchAvailableIgnoringUtilization && minUtilizationPct > 0) {
		blockingReasons.push("exact_match_excluded_by_min_utilization");
	}
	blockingReasons.push("no_integer_pair_within_residual_and_utilization_limits");

	return {
		status: "infeasible",
		feasible: false,
		economicSymbol: input.economicSymbol,
		searchStats: {
			mode: "bounded_search",
			iterationsChecked,
			maxSearchBudget,
			exhaustive: true,
			exactMatchAvailableIgnoringUtilization,
			exactMatchCandidate,
		},
		blockingReasons,
		warnings,
		longLeg: null,
		shortLeg: null,
		residual: null,
		worstCase: null,
		fundingSchedule,
		residualLimits,
		observedAt,
		expiresAt,
	};
}

function finalizeFeasibleResult(
	status: "feasible_exact" | "feasible_bounded",
	input: SizingAlignInput,
	longAsks: NormalizedBookLevel[],
	shortBids: NormalizedBookLevel[],
	longBounds: LegConstraintBounds,
	shortBounds: LegConstraintBounds,
	conservativeRefPrice: Decimal,
	residualLimits: ResidualLimitConfig,
	stressShockPct: number,
	utilizationPct: number,
	fundingSchedule: SizingAlignResult["fundingSchedule"],
	observedAt: number,
	expiresAt: number,
	sol: CandidateSolution,
	warnings: string[],
	searchStats: SizingAlignResult["searchStats"],
): SizingAlignResult {
	const longLeg = buildLegResult(input.longSpec, "BUY", longAsks, longBounds, sol.nL);
	const shortLeg = buildLegResult(input.shortSpec, "SELL", shortBids, shortBounds, sol.nS);
	const residual = evaluateResidualLimits(sol.qL, sol.qS, conservativeRefPrice, residualLimits);

	const signedDiffBase = decimalToNumber(subDec(sol.qL, sol.qS));
	const refPriceNum = decimalToNumber(conservativeRefPrice);
	const longBudgetNotional = longLeg.budgetNotionalUsdt;
	const shortBudgetNotional = shortLeg.budgetNotionalUsdt;
	const shockMult = 1 + stressShockPct / 100;
	const shockLow = Math.max(0, 1 - stressShockPct / 100);
	const netAtLow = signedDiffBase * refPriceNum * shockLow;
	const netAtHigh = signedDiffBase * refPriceNum * shockMult;

	const worstCase: WorstCaseExposureSummary = {
		conservativeRefPrice: formatDecimal(conservativeRefPrice),
		shortConservativeUpperPrice: formatDecimal(shortBounds.budgetPrice),
		hedgedBaseQty: formatDecimal(sol.minQ),
		residualBaseQty: formatDecimal(sol.diff),
		relativeResidualPct: residual.relativeResidualPct ?? 0,
		absoluteResidualUsdt: residual.absoluteResidualUsdt,
		netExposureRangeUsdt: {
			minUsdt: Number(Math.min(netAtLow, netAtHigh).toFixed(4)),
			maxUsdt: Number(Math.max(netAtLow, netAtHigh).toFixed(4)),
		},
		worstSingleLegNakedUsdt: Number(Math.max(longBudgetNotional, shortBudgetNotional).toFixed(4)),
		worstInFlightCombinedNotionalUsdt: Number((longBudgetNotional + shortBudgetNotional).toFixed(4)),
		stressShockPct,
		stressAdverseResidualUsdt: Number((Math.abs(signedDiffBase) * refPriceNum * shockMult).toFixed(4)),
		utilizationPct,
	};

	return {
		status,
		feasible: true,
		economicSymbol: input.economicSymbol,
		searchStats,
		blockingReasons: [],
		warnings,
		longLeg,
		shortLeg,
		residual,
		worstCase,
		fundingSchedule,
		residualLimits,
		observedAt,
		expiresAt,
	};
}
