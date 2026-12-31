/**
 * Direction-Normalized Dual-Leg Risk Guard & Excess-Leg-Only ADL Remediation Planner (v2 Section 8.5).
 *
 * Critical Invariants:
 * 1. NEVER mixes incompatible venue risk metric directions!
 *    - Binance/Gate `marginRatioPct`: higher = riskier (e.g. >= 80% critical).
 *    - OKX `mgnRatio` (= adjEq / mmr): LOWER = riskier (`mgnRatio <= 1.0` triggers liquidation;
 *      only when denominator valid > 0 is it mapped to `normalizedMaintUsagePct = 100 / mgnRatio` for display).
 * 2. Liquidation price empty / <= 0 / stale -> strictly reported as `status: "unknown"` (NEVER infinite safety distance).
 * 3. ADL / abnormal reduction remediation:
 *    - Example: 100 vs 100 becomes 60 vs 100 -> excess leg has +40 delta.
 *    - Plans reduction ONLY on the verified excess leg (`40`), NEVER reduces both legs and NEVER chases missing leg!
 *    - Subtracts already in-flight reducing orders; floors to step size; classifies sub-minimum remainder as `dust_below_min_qty`.
 */

import {
	absDec,
	cmpDec,
	decimalToNumber,
	divDecFloorInt,
	formatDecimal,
	maxDec,
	mulDec,
	mulDecInt,
	parseDecimal,
	subDec,
} from "../services/arbPaper/decimalMath";
import type { ArbVenue } from "../services/arbPaper/sizingAligner";

export type RiskTierLevel = "normal" | "warn" | "reduce_required" | "emergency_takeover" | "unknown";

export interface RawVenueRiskInput {
	exchange: ArbVenue;
	observedAt: number;
	maxAgeMs?: number;
	rawMarginMetric: number | null;
	rawMarginMetricName: "marginRatioPct" | "mgnRatio" | "mmrPct";
	rawDirection: "higher_is_riskier" | "lower_is_riskier";
	markPrice: number | null;
	liquidationPrice: number | null;
	positionSide: "LONG" | "SHORT";
}

export interface NormalizedVenueRiskAssessment {
	exchange: ArbVenue;
	observedAt: number;
	stale: boolean;
	rawMarginMetric: number | null;
	rawMarginMetricName: string;
	rawDirection: "higher_is_riskier" | "lower_is_riskier";
	/** Direction-normalized maintenance margin usage percentage (higher = riskier), null when denominator invalid/unknown. */
	normalizedMaintUsagePct: number | null;
	liquidationDistanceStatus: "known" | "unknown";
	liquidationDistancePct: number | null;
	riskLevel: RiskTierLevel;
	reasons: string[];
}

/**
 * Normalize per-venue margin risk and liquidation distance without ever conflating OKX's inverted `mgnRatio`
 * with Binance/Gate's higher-is-riskier percentages (v2 Section 8.5).
 */
export function assessVenueRisk(input: RawVenueRiskInput, nowMs = Date.now()): NormalizedVenueRiskAssessment {
	const maxAgeMs = Math.max(1_000, input.maxAgeMs ?? 15_000);
	const stale = !Number.isFinite(input.observedAt) || nowMs - input.observedAt > maxAgeMs || input.observedAt > nowMs + 5_000;
	const reasons: string[] = [];

	if (stale) reasons.push("risk_metrics_stale");

	let normalizedUsagePct: number | null = null;
	if (input.rawMarginMetric !== null && Number.isFinite(input.rawMarginMetric)) {
		if (input.rawDirection === "lower_is_riskier") {
			// OKX `mgnRatio = adjEq / mmr`: must be strictly > 0; lower means closer to liquidation (1.0 = 100% usage)
			if (input.rawMarginMetric > 0) {
				normalizedUsagePct = Number((100 / input.rawMarginMetric).toFixed(4));
			} else {
				reasons.push("invalid_non_positive_lower_is_riskier_ratio");
			}
		} else {
			if (input.rawMarginMetric >= 0) {
				normalizedUsagePct = Number(input.rawMarginMetric.toFixed(4));
			} else {
				reasons.push("invalid_negative_margin_ratio");
			}
		}
	} else {
		reasons.push("margin_metric_unavailable");
	}

	let liqStatus: "known" | "unknown" = "unknown";
	let liqDistPct: number | null = null;
	if (
		!stale
		&& input.liquidationPrice !== null && Number.isFinite(input.liquidationPrice) && input.liquidationPrice > 0
		&& input.markPrice !== null && Number.isFinite(input.markPrice) && input.markPrice > 0
	) {
		const rawDist = input.positionSide === "LONG"
			? ((input.markPrice - input.liquidationPrice) / input.markPrice) * 100
			: ((input.liquidationPrice - input.markPrice) / input.markPrice) * 100;
		liqStatus = "known";
		liqDistPct = Number(rawDist.toFixed(4));
		if (liqDistPct <= 0) reasons.push("mark_crossed_liquidation_price");
	} else {
		reasons.push("liquidation_price_unknown");
	}

	// Prioritize critical emergency signals (OKX mgnRatio <= 0 OR mark close to/past liqPrice) BEFORE falling back to `unknown` (P1-7)
	const okxInsolvent = !stale && input.rawDirection === "lower_is_riskier" && input.rawMarginMetric !== null && Number.isFinite(input.rawMarginMetric) && input.rawMarginMetric <= 0;
	const criticalLiqProximity = !stale && liqDistPct !== null && liqDistPct <= 2.5;

	let riskLevel: RiskTierLevel;
	if (okxInsolvent || criticalLiqProximity || (!stale && normalizedUsagePct !== null && normalizedUsagePct >= 85)) {
		riskLevel = "emergency_takeover";
		reasons.push("critical_margin_or_liquidation_proximity");
	} else if (stale || normalizedUsagePct === null) {
		riskLevel = "unknown";
	} else if (normalizedUsagePct >= 70 || (liqDistPct !== null && liqDistPct <= 5.0)) {
		riskLevel = "reduce_required";
		reasons.push("elevated_margin_usage_reduce_required");
	} else if (normalizedUsagePct >= 50 || (liqDistPct !== null && liqDistPct <= 10.0)) {
		riskLevel = "warn";
		reasons.push("margin_usage_warning_stop_new_risk");
	} else {
		riskLevel = "normal";
	}

	return {
		exchange: input.exchange,
		observedAt: input.observedAt,
		stale,
		rawMarginMetric: input.rawMarginMetric,
		rawMarginMetricName: input.rawMarginMetricName,
		rawDirection: input.rawDirection,
		normalizedMaintUsagePct: normalizedUsagePct,
		liquidationDistanceStatus: liqStatus,
		liquidationDistancePct: liqDistPct,
		riskLevel,
		reasons,
	};
}

// ============================================================================
// EXCESS-LEG-ONLY ADL / IMBALANCE REMEDIATION PLANNER (v2 Section 8.5)
// ============================================================================

export interface ExcessLegRemediationInput {
	longExchange: ArbVenue;
	shortExchange: ArbVenue;
	/** Verified current LONG position size in base units */
	longConfirmedBaseQty: string;
	/** Verified current SHORT position size in base units */
	shortConfirmedBaseQty: string;
	/** Already in-flight REDUCE base quantity on LONG leg */
	longInFlightReduceBaseQty?: string;
	/** Already in-flight REDUCE base quantity on SHORT leg */
	shortInFlightReduceBaseQty?: string;
	/** True if any risk-increasing order outcome is currently unknown/unverified */
	hasUnknownRiskIncreasingOrder: boolean;
	longBaseStep: string;
	longMinBaseQty: string;
	shortBaseStep: string;
	shortMinBaseQty: string;
	longMinNotionalUsdt: string;
	shortMinNotionalUsdt: string;
	referencePrice: string;
}

export interface ExcessLegRemediationPlan {
	action: "balanced_no_action" | "reduce_excess_leg" | "dust_below_min_qty" | "freeze_escalate_unknown";
	/** Only the SINGLE excess leg that needs reduction (NEVER both legs!). */
	targetLeg: "long" | "short" | null;
	targetExchange: ArbVenue | null;
	/** Exact safe reduction quantity (floored to step size; guaranteed never to flip or enlarge net exposure). */
	reduceBaseQty: string;
	/** Remainder after planned reduction (e.g. sub-minimum dust left for operator accounting). */
	remainingImbalanceBaseQty: string;
	reason: string;
}

/**
 * Plan excess-leg-only remediation after ADL, partial fill, or abnormal reduction.
 * Canonical example: 100 LONG vs 60 SHORT -> reduces ONLY LONG by 40 (never reduces both legs!).
 */
export function planExcessLegRemediation(input: ExcessLegRemediationInput): ExcessLegRemediationPlan {
	if (input.hasUnknownRiskIncreasingOrder) {
		return {
			action: "freeze_escalate_unknown",
			targetLeg: null,
			targetExchange: null,
			reduceBaseQty: "0",
			remainingImbalanceBaseQty: "0",
			reason: "存在状态不明的增险在途委托，禁止自动补偿，须先撤清并核验后升级人工",
		};
	}

	const qL = parseDecimal(input.longConfirmedBaseQty);
	const qS = parseDecimal(input.shortConfirmedBaseQty);
	const inFlightL = parseDecimal(input.longInFlightReduceBaseQty ?? "0");
	const inFlightS = parseDecimal(input.shortInFlightReduceBaseQty ?? "0");
	const zero = parseDecimal(0);

	// Effective post-in-flight conservative quantities
	const effL = maxDec(zero, subDec(qL, inFlightL));
	const effS = maxDec(zero, subDec(qS, inFlightS));
	const cmp = cmpDec(effL, effS);

	if (cmp === 0) {
		return {
			action: "balanced_no_action",
			targetLeg: null,
			targetExchange: null,
			reduceBaseQty: "0",
			remainingImbalanceBaseQty: "0",
			reason: "双腿已证实敞口（计入在途减仓后）已平衡",
		};
	}

	const targetLeg: "long" | "short" = cmp > 0 ? "long" : "short";
	const targetExchange = targetLeg === "long" ? input.longExchange : input.shortExchange;
	const rawExcess = absDec(subDec(effL, effS));
	const step = parseDecimal(targetLeg === "long" ? input.longBaseStep : input.shortBaseStep);
	const minQty = parseDecimal(targetLeg === "long" ? input.longMinBaseQty : input.shortMinBaseQty);
	const minNotional = parseDecimal(targetLeg === "long" ? input.longMinNotionalUsdt : input.shortMinNotionalUsdt);
	const refPrice = parseDecimal(input.referencePrice);

	if (step.value <= 0n) {
		return {
			action: "freeze_escalate_unknown",
			targetLeg,
			targetExchange,
			reduceBaseQty: "0",
			remainingImbalanceBaseQty: formatDecimal(rawExcess),
			reason: "超额腿步长规则无效，升级人工处理",
		};
	}

	// Floor to integer step so reduction NEVER overshoots and flips exposure direction
	const steps = divDecFloorInt(rawExcess, step);
	const plannedReduce = steps > 0n ? mulDecInt(step, steps) : zero;
	const plannedNotional = mulDec(plannedReduce, refPrice);

	const meetsMinQty = plannedReduce.value > 0n && cmpDec(plannedReduce, minQty) >= 0;
	const meetsMinNotional = cmpDec(plannedNotional, minNotional) >= 0;

	if (!meetsMinQty || !meetsMinNotional) {
		return {
			action: "dust_below_min_qty",
			targetLeg,
			targetExchange,
			reduceBaseQty: "0",
			remainingImbalanceBaseQty: formatDecimal(rawExcess),
			reason: `超额腿残余 ${formatDecimal(rawExcess)} 低于最小下单量或最小名义，单独挂账人工处理`,
		};
	}

	const remaining = subDec(rawExcess, plannedReduce);
	return {
		action: "reduce_excess_leg",
		targetLeg,
		targetExchange,
		reduceBaseQty: formatDecimal(plannedReduce),
		remainingImbalanceBaseQty: formatDecimal(remaining),
		reason: `仅对已证实超额腿 (${targetExchange} ${targetLeg.toUpperCase()}) 减仓 ${formatDecimal(plannedReduce)}（剩余不可分残余 ${formatDecimal(remaining)}，绝不双腿同减）`,
	};
}

/** Compute naked exposure metrics (amount, duration, and risk-time integral) per v2 Section 8.5. */
export function computeNakedRiskIntegral(nakedUsdt: number, durationMs: number): {
	nakedUsdt: number;
	durationSec: number;
	usdtSeconds: number;
} {
	const safeUsdt = Math.max(0, Number.isFinite(nakedUsdt) ? nakedUsdt : 0);
	const safeSec = Math.max(0, Number.isFinite(durationMs) ? durationMs / 1000 : 0);
	return {
		nakedUsdt: Number(safeUsdt.toFixed(4)),
		durationSec: Number(safeSec.toFixed(3)),
		usdtSeconds: Number((safeUsdt * safeSec).toFixed(4)),
	};
}

export function decimalQtyToNumber(qty: string): number {
	return decimalToNumber(parseDecimal(qty || "0"));
}
