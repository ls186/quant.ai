/**
 * M3.2 Autonomous Cross-Exchange Arbitrage Strategy Engine & Governance Controller (v2 Section 9 — Audit Hardened).
 *
 * Non-Negotiable Institutional Safety Boundaries:
 * 1. Disabled by default (`autoEnabled = false`, `strategyMode = "shadow"`, `autoNewRiskAuthorized = false`,
 *    and `"live"` caps strictly `0`).
 * 2. Strictly READ-ONLY toward M2.2b runtime boundaries: NEVER modifies account bindings, financial hard caps,
 *    protective limit widths, M2.2b halt state, or recovery evidence.
 * 3. Fail-closed runtime schema & finite-number validation on EVERY rule, candidate, exit input, and shadow sample
 *    (eliminates NaN / undefined / negative fail-open bypasses and malformed-input HTTP 500s).
 * 4. Separate per-venue discrete funding cashflow simulation (NEVER offsets one exchange's outflow with another
 *    exchange's inflow!) + separate per-venue post-reservation margin checks + strictest `min(rule, runtimeHardCap)`.
 * 5. Strictly tighten-only AI veto (disabled by default; explicit `approve` enum required; blocks enlargement;
 *    wrapped with TTL timeout; NEVER rescues deterministic rejection; NEVER invoked on Tier 1/2 exits).
 * 6. Deterministic 4-Tier Exit Priority Arbiter (`Tier 1 > Tier 2 > Tier 3 > Tier 4`); unknown/NaN metrics fail-closed
 *    to Tier 1; Tier 3 NEVER masks unrealized price loss with earned funding; Tier 4 NEVER stacks rotation quota.
 * 7. Cryptographically independent `principalSigningSecret` (NEVER derived from public `instanceId`), finite TTL
 *    (`<= 24h`), strict rule-subset scope, instant revocation (auto-reverting to shadow when last principal revoked),
 *    and serialized atomic write transactions (`runGovernanceWriteTx`) on ALL governance mutations.
 * 8. Three strictly independent sequential recovery levels (`resume_monitor` -> `allow_manual_derisk` ->
 *    `allow_auto_new_risk`), all reset on freeze/kill while leaving M2.2b operator de-risk unconditionally open.
 */

import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import type { Client, Transaction } from "@libsql/client";
import type { ArbVenue, SizingAlignInput } from "../services/arbPaper/sizingAligner";
import { ArbExecError, type ArbExecutionEngine } from "./executionEngine";
import type { RiskTierLevel } from "./riskGuard";
import { constantTimeEqualText } from "./stepUpAuth";
import {
	ARB_CONFIRM_PHRASES,
	type ArbAutoPrincipalAction,
	type ArbAutoPrincipalRecord,
	type ArbAutoRecoveryAuthState,
	type ArbAutoRecoveryLevel,
	type ArbAutoStrategyMode,
	type ArbAutoStrategyState,
	type ArbExecMode,
	type ArbExitArbitrationDecision,
	type ArbHighRiskAction,
	type ArbPositionStatus,
	type ArbRiskLimitsConfig,
	type FrozenArbStrategyRule,
} from "./types";

const MAX_PRINCIPAL_TTL_MS = 24 * 60 * 60 * 1000;
const MIN_PRINCIPAL_TTL_MS = 60 * 1000;
const MAX_SETTLEMENT_EVENTS_PER_LEG = 64;
const VALID_VENUES = new Set<ArbVenue>(["binance", "okx", "gate"]);
const VALID_RISK_TIERS = new Set<RiskTierLevel>(["normal", "warn", "reduce_required", "emergency_takeover", "unknown"]);
const VALID_POSITION_STATUSES = new Set<ArbPositionStatus>([
	"RESERVED",
	"OPENING",
	"RECONCILING_UNKNOWN",
	"CANCELLED_VERIFIED",
	"IMBALANCED",
	"HEDGED_ACTIVE",
	"REDUCING",
	"CLOSING",
	"FLAT_PENDING_ACCOUNTING",
	"CLOSED_RECONCILED",
]);

type SqlExec = Pick<Client, "execute"> | Pick<Transaction, "execute">;

function sha256Hex(payload: unknown): string {
	return createHash("sha256").update(JSON.stringify(payload), "utf8").digest("hex");
}

function isFiniteNonNeg(v: unknown): v is number {
	return typeof v === "number" && Number.isFinite(v) && v >= 0;
}

function isFinitePos(v: unknown): v is number {
	return typeof v === "number" && Number.isFinite(v) && v > 0;
}

function isFiniteNum(v: unknown): v is number {
	return typeof v === "number" && Number.isFinite(v);
}

/**
 * Exhaustive runtime schema + numeric-bound validation for `FrozenArbStrategyRule` (P0-1).
 * Rejects omitted fields, NaN/Infinity, negative caps, wildcards, and invalid enum values (fail-closed!).
 */
export function validateFrozenStrategyRule(rule: unknown): { ok: true } | { ok: false; reasons: string[] } {
	const reasons: string[] = [];
	if (!rule || typeof rule !== "object" || Array.isArray(rule)) {
		return { ok: false, reasons: ["invalid_rule_object"] };
	}
	const r = rule as Record<string, unknown>;
	if (typeof r.ruleVersion !== "string" || !r.ruleVersion.trim() || r.ruleVersion.length > 64) {
		reasons.push("invalid_rule_version");
	}
	if (typeof r.reviewedBy !== "string" || !r.reviewedBy.trim()) reasons.push("invalid_reviewed_by");
	if (typeof r.reviewedAt !== "string" || !r.reviewedAt.trim()) reasons.push("invalid_reviewed_at");
	if (typeof r.holdoutWindowLabel !== "string" || !r.holdoutWindowLabel.trim()) reasons.push("invalid_holdout_label");
	if (!Number.isInteger(r.parameterTrialsCount) || Number(r.parameterTrialsCount) < 1) {
		reasons.push("invalid_parameter_trials_count");
	}
	if (!Array.isArray(r.allowedExchanges) || r.allowedExchanges.length < 2 || r.allowedExchanges.length > 3) {
		reasons.push("invalid_allowed_exchanges");
	} else if (
		r.allowedExchanges.some((x) => typeof x !== "string" || !VALID_VENUES.has(x as ArbVenue))
		|| new Set(r.allowedExchanges).size < 2
	) {
		reasons.push("invalid_allowed_exchanges_entry");
	}
	if (!Array.isArray(r.allowedSymbols) || r.allowedSymbols.length === 0 || r.allowedSymbols.length > 100) {
		reasons.push("invalid_allowed_symbols");
	} else if (r.allowedSymbols.some((s) => typeof s !== "string" || !s.trim() || s.trim() === "*" || !/^[A-Za-z0-9_-]{1,24}$/.test(s.trim()))) {
		reasons.push("invalid_allowed_symbols_entry");
	}

	if (!isFinitePos(r.maxDataAgeMs) || r.maxDataAgeMs > 60_000) reasons.push("invalid_max_data_age_ms");
	if (!isFiniteNonNeg(r.minContinuityMinutes)) reasons.push("invalid_min_continuity_minutes");
	if (!isFiniteNonNeg(r.maxDataGapMs)) reasons.push("invalid_max_data_gap_ms");
	if (!isFinitePos(r.minLegDepthUsdt)) reasons.push("invalid_min_leg_depth_usdt");
	if (!isFiniteNonNeg(r.maxSpreadBps) || r.maxSpreadBps > 500) reasons.push("invalid_max_spread_bps");
	if (!isFiniteNonNeg(r.maxRoundTripFeeBps) || r.maxRoundTripFeeBps > 500) reasons.push("invalid_max_round_trip_fee_bps");
	if (!isFiniteNum(r.minExpectedNetEdgeBps) || r.minExpectedNetEdgeBps < 0) reasons.push("invalid_min_expected_net_edge_bps");
	if (!isFiniteNonNeg(r.maxUpfrontFundingOutflowUsdt)) reasons.push("invalid_max_upfront_funding_outflow_usdt");
	if (!isFinitePos(r.maxPerVenueMarginUsagePct) || r.maxPerVenueMarginUsagePct > 90) reasons.push("invalid_max_per_venue_margin_usage_pct");
	if (!isFiniteNonNeg(r.maxAssetGroupNotionalUsdt)) reasons.push("invalid_max_asset_group_notional_usdt");
	if (!isFiniteNonNeg(r.maxNotionalPerLegUsdt)) reasons.push("invalid_max_notional_per_leg_usdt");
	if (!isFiniteNonNeg(r.maxActivePositions) || !Number.isInteger(r.maxActivePositions)) reasons.push("invalid_max_active_positions");
	if (!isFiniteNonNeg(r.maxDailyLossUsdt)) reasons.push("invalid_max_daily_loss_usdt");
	if (!isFiniteNonNeg(r.minEgressHeadroomPct) || r.minEgressHeadroomPct > 100) reasons.push("invalid_min_egress_headroom_pct");
	if (!isFiniteNonNeg(r.maxStressLossUsdt)) reasons.push("invalid_max_stress_loss_usdt");
	if (!isFiniteNonNeg(r.maxUnrealizedPriceLossUsdt)) reasons.push("invalid_max_unrealized_price_loss_usdt");
	if (!isFinitePos(r.maxBasisDivergenceBps)) reasons.push("invalid_max_basis_divergence_bps");
	if (!isFiniteNum(r.minHoldNetEdgeBps)) reasons.push("invalid_min_hold_net_edge_bps");
	if (!isFiniteNonNeg(r.targetExitNetPnlUsdt)) reasons.push("invalid_target_exit_net_pnl_usdt");
	if (typeof r.aiVetoEnabled !== "boolean") reasons.push("invalid_ai_veto_enabled");
	if (!isFinitePos(r.aiVetoTtlMs) || r.aiVetoTtlMs > 120_000) reasons.push("invalid_ai_veto_ttl_ms");
	if (r.aiMissingPolicy !== "reject_new_risk" && r.aiMissingPolicy !== "fallback_deterministic") {
		reasons.push("invalid_ai_missing_policy");
	}

	return reasons.length === 0 ? { ok: true } : { ok: false, reasons };
}

function canonicalRuleFields(rule: Omit<FrozenArbStrategyRule, "frozenHash">) {
	return {
		ruleVersion: rule.ruleVersion,
		reviewedBy: rule.reviewedBy,
		reviewedAt: rule.reviewedAt,
		holdoutWindowLabel: rule.holdoutWindowLabel,
		parameterTrialsCount: rule.parameterTrialsCount,
		allowedExchanges: [...rule.allowedExchanges].sort(),
		allowedSymbols: [...rule.allowedSymbols].map((s) => s.toUpperCase()).sort(),
		maxDataAgeMs: rule.maxDataAgeMs,
		minContinuityMinutes: rule.minContinuityMinutes,
		maxDataGapMs: rule.maxDataGapMs,
		minLegDepthUsdt: rule.minLegDepthUsdt,
		maxSpreadBps: rule.maxSpreadBps,
		maxRoundTripFeeBps: rule.maxRoundTripFeeBps,
		minExpectedNetEdgeBps: rule.minExpectedNetEdgeBps,
		maxUpfrontFundingOutflowUsdt: rule.maxUpfrontFundingOutflowUsdt,
		maxPerVenueMarginUsagePct: rule.maxPerVenueMarginUsagePct,
		maxAssetGroupNotionalUsdt: rule.maxAssetGroupNotionalUsdt,
		maxNotionalPerLegUsdt: rule.maxNotionalPerLegUsdt,
		maxActivePositions: rule.maxActivePositions,
		maxDailyLossUsdt: rule.maxDailyLossUsdt,
		minEgressHeadroomPct: rule.minEgressHeadroomPct,
		maxStressLossUsdt: rule.maxStressLossUsdt,
		maxUnrealizedPriceLossUsdt: rule.maxUnrealizedPriceLossUsdt,
		maxBasisDivergenceBps: rule.maxBasisDivergenceBps,
		minHoldNetEdgeBps: rule.minHoldNetEdgeBps,
		targetExitNetPnlUsdt: rule.targetExitNetPnlUsdt,
		aiVetoEnabled: rule.aiVetoEnabled,
		aiVetoTtlMs: rule.aiVetoTtlMs,
		aiMissingPolicy: rule.aiMissingPolicy,
	};
}

export function computeFrozenRuleHash(rule: Omit<FrozenArbStrategyRule, "frozenHash">): string {
	return sha256Hex(canonicalRuleFields(rule));
}

export function freezeStrategyRule(rule: Omit<FrozenArbStrategyRule, "frozenHash">): FrozenArbStrategyRule {
	const normalized: Omit<FrozenArbStrategyRule, "frozenHash"> = {
		...rule,
		allowedExchanges: Array.isArray(rule.allowedExchanges) ? [...new Set(rule.allowedExchanges)] : [],
		allowedSymbols: Array.isArray(rule.allowedSymbols)
			? [...new Set(rule.allowedSymbols.map((s) => String(s).trim().toUpperCase()).filter(Boolean))]
			: [],
	};
	const check = validateFrozenStrategyRule(normalized);
	if (!check.ok) {
		throw new ArbExecError(`策略规则参数无效: ${check.reasons.join(", ")}`, 422, "invalid_frozen_strategy_rule");
	}
	return {
		...normalized,
		frozenHash: computeFrozenRuleHash(normalized),
	};
}

/**
 * Verify BOTH exhaustive field validity AND SHA-256 frozen hash integrity (P0-1: zero omitted-field / NaN bypass!).
 */
export function verifyFrozenRuleIntegrity(rule: FrozenArbStrategyRule): boolean {
	if (!rule || typeof rule !== "object" || typeof rule.frozenHash !== "string" || rule.frozenHash.length !== 64) {
		return false;
	}
	if (!validateFrozenStrategyRule(rule).ok) return false;
	const expected = computeFrozenRuleHash(rule);
	return constantTimeEqualText(rule.frozenHash, expected);
}

/**
 * Default frozen strategy rule per environment.
 * Live and off environments strictly start at ZERO capacity caps (`0`) and `aiVetoEnabled = false`.
 */
export function buildDefaultFrozenStrategyRule(environment: ArbExecMode): FrozenArbStrategyRule {
	const zeroCapped = environment === "off" || environment === "live";
	return freezeStrategyRule({
		ruleVersion: `arb_auto_${environment}_v1.0.0`,
		reviewedBy: "system_safe_default",
		reviewedAt: "2026-12-31T00:00:00.000Z",
		holdoutWindowLabel: "unverified_default_holdout",
		parameterTrialsCount: 1,
		allowedExchanges: ["binance", "okx", "gate"],
		allowedSymbols: ["BTC", "ETH", "SOL"],
		maxDataAgeMs: 5_000,
		minContinuityMinutes: 30,
		maxDataGapMs: 15_000,
		minLegDepthUsdt: 25_000,
		maxSpreadBps: 15,
		maxRoundTripFeeBps: 20,
		minExpectedNetEdgeBps: 8,
		maxUpfrontFundingOutflowUsdt: zeroCapped ? 0 : 10,
		maxPerVenueMarginUsagePct: 40,
		maxAssetGroupNotionalUsdt: zeroCapped ? 0 : 600,
		maxNotionalPerLegUsdt: zeroCapped ? 0 : 300,
		maxActivePositions: zeroCapped ? 0 : 2,
		maxDailyLossUsdt: zeroCapped ? 0 : 30,
		minEgressHeadroomPct: 25,
		maxStressLossUsdt: zeroCapped ? 0 : 15,
		maxUnrealizedPriceLossUsdt: zeroCapped ? 0 : 8,
		maxBasisDivergenceBps: 80,
		minHoldNetEdgeBps: 2,
		targetExitNetPnlUsdt: zeroCapped ? 0 : 6,
		aiVetoEnabled: false,
		aiVetoTtlMs: 15_000,
		aiMissingPolicy: "reject_new_risk",
	});
}

// =========================================================================
// DISCRETE ASYNCHRONOUS SETTLEMENT CASHFLOW (PER-VENUE ISOLATED!) & STRESS MATRIX
// =========================================================================

export interface DiscreteSettlementInput {
	notionalPerLegUsdt: number;
	/** Positive rate means longs pay shorts; negative rate means shorts pay longs. */
	longFundingRatePerPeriod: number;
	shortFundingRatePerPeriod: number;
	/** Explicit upcoming discrete settlement timestamps (ms) within the planned hold horizon. */
	longSettlementTimesMs: number[];
	shortSettlementTimesMs: number[];
}

export interface DiscreteCashflowResult {
	totalNetFundingUsdt: number;
	longNetFundingUsdt: number;
	shortNetFundingUsdt: number;
	/** Worst cumulative funding outflow on the LONG venue account alone (NEVER offset by short venue inflow! P0-3). */
	worstLongVenueOutflowUsdt: number;
	/** Worst cumulative funding outflow on the SHORT venue account alone (NEVER offset by long venue inflow! P0-3). */
	worstShortVenueOutflowUsdt: number;
	/** Conservative worst upfront funding outflow across per-venue isolated troughs and combined trajectory (USDT >= 0). */
	worstUpfrontOutflowUsdt: number;
	events: Array<{
		timestampMs: number;
		leg: "long" | "short";
		cashflowUsdt: number;
		venueCumulativeUsdt: number;
		combinedCumulativeUsdt: number;
	}>;
}

/**
 * Simulate discrete asynchronous cross-venue funding cashflows event-by-event (v2 Section 9.1 #1, P0-3).
 * Tracks `longCum` and `shortCum` SEPARATELY because margin accounts on different exchanges are NOT fungible!
 */
export function computeDiscreteFundingCashflow(input: DiscreteSettlementInput): DiscreteCashflowResult {
	const notional = isFiniteNonNeg(input.notionalPerLegUsdt) ? input.notionalPerLegUsdt : 0;
	const longRate = isFiniteNum(input.longFundingRatePerPeriod) ? input.longFundingRatePerPeriod : 0;
	const shortRate = isFiniteNum(input.shortFundingRatePerPeriod) ? input.shortFundingRatePerPeriod : 0;
	const longTimes = Array.isArray(input.longSettlementTimesMs) ? input.longSettlementTimesMs.slice(0, MAX_SETTLEMENT_EVENTS_PER_LEG) : [];
	const shortTimes = Array.isArray(input.shortSettlementTimesMs) ? input.shortSettlementTimesMs.slice(0, MAX_SETTLEMENT_EVENTS_PER_LEG) : [];

	const rawEvents: Array<{ timestampMs: number; leg: "long" | "short"; cashflowUsdt: number }> = [];
	for (const ts of longTimes) {
		if (!isFiniteNum(ts)) continue;
		rawEvents.push({ timestampMs: ts, leg: "long", cashflowUsdt: -notional * longRate });
	}
	for (const ts of shortTimes) {
		if (!isFiniteNum(ts)) continue;
		rawEvents.push({ timestampMs: ts, leg: "short", cashflowUsdt: notional * shortRate });
	}
	rawEvents.sort((a, b) => (a.timestampMs - b.timestampMs) || (a.cashflowUsdt - b.cashflowUsdt));

	let combinedCum = 0;
	let minCombinedCum = 0;
	let longCum = 0;
	let minLongCum = 0;
	let shortCum = 0;
	let minShortCum = 0;
	const events: DiscreteCashflowResult["events"] = [];

	for (const ev of rawEvents) {
		combinedCum += ev.cashflowUsdt;
		if (combinedCum < minCombinedCum) minCombinedCum = combinedCum;
		let venueCum: number;
		if (ev.leg === "long") {
			longCum += ev.cashflowUsdt;
			if (longCum < minLongCum) minLongCum = longCum;
			venueCum = longCum;
		} else {
			shortCum += ev.cashflowUsdt;
			if (shortCum < minShortCum) minShortCum = shortCum;
			venueCum = shortCum;
		}
		events.push({
			timestampMs: ev.timestampMs,
			leg: ev.leg,
			cashflowUsdt: Number(ev.cashflowUsdt.toFixed(6)),
			venueCumulativeUsdt: Number(venueCum.toFixed(6)),
			combinedCumulativeUsdt: Number(combinedCum.toFixed(6)),
		});
	}

	const worstLongOut = Number(Math.abs(Math.min(0, minLongCum)).toFixed(6));
	const worstShortOut = Number(Math.abs(Math.min(0, minShortCum)).toFixed(6));
	const worstCombinedOut = Number(Math.abs(Math.min(0, minCombinedCum)).toFixed(6));
	// P0-3: An inflow on Venue B NEVER covers an outflow on Venue A!
	const worstUpfront = Math.max(worstLongOut, worstShortOut, worstCombinedOut);

	return {
		totalNetFundingUsdt: Number(combinedCum.toFixed(6)),
		longNetFundingUsdt: Number(longCum.toFixed(6)),
		shortNetFundingUsdt: Number(shortCum.toFixed(6)),
		worstLongVenueOutflowUsdt: worstLongOut,
		worstShortVenueOutflowUsdt: worstShortOut,
		worstUpfrontOutflowUsdt: Number(worstUpfront.toFixed(6)),
		events,
	};
}

export interface ScenarioStressInput {
	notionalPerLegUsdt: number;
	roundTripFeeBps: number;
	entryBasisBps: number;
	expectedNetFundingUsdt: number;
	stressBasisDivergenceBps?: number;
	stressLatencySlippageBps?: number;
	oneSideDisconnectMoveBps?: number;
}

export interface ScenarioStressResult {
	scenarios: Record<
		"flat" | "converge" | "diverge" | "funding_zero_or_invert" | "latency_slippage" | "one_side_disconnect",
		number
	>;
	worstScenarioName: string;
	worstScenarioLossUsdt: number;
	passed: boolean;
}

/**
 * Evaluate the 6 mandatory risk scenarios from v2 Section 9.1 #3 (P0-2 hardened against negative fees & NaN).
 */
export function computeScenarioStressMatrix(input: ScenarioStressInput, maxStressLossUsdt: number): ScenarioStressResult {
	const inputsValid = isFiniteNonNeg(input.notionalPerLegUsdt)
		&& isFiniteNonNeg(input.roundTripFeeBps)
		&& isFiniteNum(input.entryBasisBps)
		&& isFiniteNum(input.expectedNetFundingUsdt)
		&& isFiniteNonNeg(maxStressLossUsdt);
	if (!inputsValid) {
		return {
			scenarios: {
				flat: -Infinity,
				converge: -Infinity,
				diverge: -Infinity,
				funding_zero_or_invert: -Infinity,
				latency_slippage: -Infinity,
				one_side_disconnect: -Infinity,
			},
			worstScenarioName: "invalid_stress_inputs",
			worstScenarioLossUsdt: Infinity,
			passed: false,
		};
	}

	const N = input.notionalPerLegUsdt;
	const feeCost = (N * input.roundTripFeeBps) / 10_000;
	const divBps = Math.max(10, isFinitePos(input.stressBasisDivergenceBps) ? input.stressBasisDivergenceBps : 60);
	const latSlipBps = Math.max(5, isFinitePos(input.stressLatencySlippageBps) ? input.stressLatencySlippageBps : 25);
	const discMoveBps = Math.max(20, isFinitePos(input.oneSideDisconnectMoveBps) ? input.oneSideDisconnectMoveBps : 120);

	const scenarios = {
		flat: Number((input.expectedNetFundingUsdt - feeCost).toFixed(6)),
		converge: Number((input.expectedNetFundingUsdt + (N * Math.max(0, input.entryBasisBps)) / 10_000 - feeCost).toFixed(6)),
		diverge: Number((input.expectedNetFundingUsdt - (N * divBps) / 10_000 - feeCost).toFixed(6)),
		funding_zero_or_invert: Number((-Math.abs(input.expectedNetFundingUsdt) * 0.5 - feeCost).toFixed(6)),
		latency_slippage: Number((input.expectedNetFundingUsdt - (N * latSlipBps) / 10_000 - feeCost * 1.25).toFixed(6)),
		one_side_disconnect: Number((-(N * discMoveBps) / 10_000 - feeCost).toFixed(6)),
	};

	let worstName = "flat";
	let worstVal = Infinity;
	for (const [name, val] of Object.entries(scenarios)) {
		if (!Number.isFinite(val)) {
			return { scenarios, worstScenarioName: name, worstScenarioLossUsdt: Infinity, passed: false };
		}
		if (val < worstVal) {
			worstVal = val;
			worstName = name;
		}
	}
	const worstLoss = worstVal < 0 ? Number(Math.abs(worstVal).toFixed(6)) : 0;
	return {
		scenarios,
		worstScenarioName: worstName,
		worstScenarioLossUsdt: worstLoss,
		passed: maxStressLossUsdt > 0 && Number.isFinite(worstLoss) && worstLoss <= maxStressLossUsdt,
	};
}

// =========================================================================
// DETERMINISTIC ADMISSION CHAIN + TIGHTEN-ONLY AI VETO (v2 Section 9.1)
// =========================================================================

export interface ArbAutoCandidateInput {
	economicSymbol: string;
	assetGroup?: string;
	longExchange: ArbVenue;
	shortExchange: ArbVenue;
	/** Requested notional per leg (USDT), will be clamped by min(strategyCap, runtimeHardCap). */
	requestedNotionalPerLegUsdt: number;
	observedAtMs: number;
	continuityMinutes: number;
	maxObservedDataGapMs: number;
	longContractStatus: string;
	shortContractStatus: string;
	delistingRisk?: boolean;
	longDepthUsdt: number;
	shortDepthUsdt: number;
	longSpreadBps: number;
	shortSpreadBps: number;
	roundTripFeeBps: number;
	entryBasisBps: number;
	longFundingRatePerPeriod: number;
	shortFundingRatePerPeriod: number;
	longSettlementTimesMs: number[];
	shortSettlementTimesMs: number[];
	/** Per-venue separate margin accounts (NEVER assumed cross-venue fungible!). */
	longAvailableMarginUsdt: number;
	shortAvailableMarginUsdt: number;
	longInitialMarginRequiredUsdt: number;
	shortInitialMarginRequiredUsdt: number;
	longCurrentMarginUsagePct: number;
	shortCurrentMarginUsagePct: number;
	/** Optional total per-venue equity for exact post-reservation margin usage check (falls back conservatively to availableMargin). */
	longAccountEquityUsdt?: number;
	shortAccountEquityUsdt?: number;
	/** Current active portfolio state for concentration & count gates. */
	currentActivePositionsCount: number;
	currentAssetGroupNotionalUsdt: number;
	currentDailyLossUsdt: number;
	/** Remaining egress quota percentages per venue (0..100). */
	longEgressHeadroomPct: number;
	shortEgressHeadroomPct: number;
	/** Private streams healthy for BOTH venues. */
	privateStreamsHealthy: boolean;
	/** Optional sizing input if the controller is permitted to dispatch into M2.2b. */
	sizingInput?: SizingAlignInput;
}

export interface ArbAutoAiVetoVerdict {
	modelVersion: string;
	inputHash: string;
	evaluatedAtMs: number;
	decision: "approve" | "tighten" | "veto";
	/** Only values in (0, 1) are accepted for tighten; values > 1 are strictly rejected! */
	sizeMultiplier?: number;
	reason: string;
}

export type ArbAutoAiVetoEvaluator = (input: {
	ruleVersion: string;
	inputHash: string;
	candidate: ArbAutoCandidateInput;
	deterministicNotionalUsdt: number;
	expectedNetEdgeBps: number;
}) => Promise<ArbAutoAiVetoVerdict>;

export interface ArbAutoAdmissionResult {
	admitted: boolean;
	ruleVersion: string;
	effectiveNotionalPerLegUsdt: number;
	effectiveLimits: {
		maxNotionalPerLegUsdt: number;
		maxActivePositions: number;
		maxDailyLossUsdt: number;
	};
	expectedNetEdgeBps: number;
	discreteCashflow: DiscreteCashflowResult;
	stressMatrix: ScenarioStressResult;
	aiVetoAudit: {
		enabled: boolean;
		invoked: boolean;
		modelVersion: string | null;
		inputHash: string | null;
		evaluatedAtMs: number | null;
		ttlMs: number;
		missingPolicy: FrozenArbStrategyRule["aiMissingPolicy"];
		rawDecision: string | null;
		appliedDecision: "skipped" | "approve" | "tighten" | "veto" | "missing_rejected" | "loosening_blocked";
		appliedMultiplier: number;
		reason: string | null;
	};
	reasonCodes: string[];
}

/**
 * Fail-closed strictest cap computation: any non-finite or negative value yields `0` (P0-1).
 */
export function computeEffectiveLimits(rule: FrozenArbStrategyRule, runtimeLimits: ArbRiskLimitsConfig) {
	const safeMin = (a: unknown, b: unknown): number => {
		if (!isFiniteNonNeg(a) || !isFiniteNonNeg(b)) return 0;
		return Math.max(0, Math.min(a, b));
	};
	return {
		maxNotionalPerLegUsdt: safeMin(rule?.maxNotionalPerLegUsdt, runtimeLimits?.maxNotionalPerLegUsdt),
		maxActivePositions: Math.floor(safeMin(rule?.maxActivePositions, runtimeLimits?.maxActivePositions)),
		maxDailyLossUsdt: safeMin(rule?.maxDailyLossUsdt, runtimeLimits?.maxDailyLossUsdt),
	};
}

/**
 * Runtime structural validator for `ArbAutoCandidateInput` (P0-2: prevents HTTP 500 & NaN/negative fail-open).
 */
export function validateCandidateInput(raw: unknown): { ok: true; candidate: ArbAutoCandidateInput } | { ok: false; reasons: string[] } {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
		return { ok: false, reasons: ["invalid_candidate_object"] };
	}
	const c = raw as Record<string, unknown>;
	const reasons: string[] = [];
	if (typeof c.economicSymbol !== "string" || !c.economicSymbol.trim()) reasons.push("invalid_economic_symbol");
	if (typeof c.longExchange !== "string" || !VALID_VENUES.has(c.longExchange as ArbVenue)) reasons.push("invalid_long_exchange");
	if (typeof c.shortExchange !== "string" || !VALID_VENUES.has(c.shortExchange as ArbVenue)) reasons.push("invalid_short_exchange");
	if (!isFinitePos(c.requestedNotionalPerLegUsdt)) reasons.push("requested_notional_non_positive");
	if (!isFiniteNum(c.observedAtMs)) reasons.push("market_data_stale_or_clock_skew");
	if (!isFiniteNonNeg(c.continuityMinutes)) reasons.push("data_continuity_below_minimum");
	if (!isFiniteNonNeg(c.maxObservedDataGapMs)) reasons.push("data_gap_exceeds_limit");
	if (typeof c.longContractStatus !== "string" || typeof c.shortContractStatus !== "string") reasons.push("contract_not_trading");
	if (!isFiniteNonNeg(c.longDepthUsdt)) reasons.push("long_depth_insufficient");
	if (!isFiniteNonNeg(c.shortDepthUsdt)) reasons.push("short_depth_insufficient");
	if (!isFiniteNonNeg(c.longSpreadBps)) reasons.push("long_spread_too_wide");
	if (!isFiniteNonNeg(c.shortSpreadBps)) reasons.push("short_spread_too_wide");
	if (!isFiniteNonNeg(c.roundTripFeeBps)) reasons.push("round_trip_fee_exceeds_cap");
	if (!isFiniteNum(c.entryBasisBps)) reasons.push("invalid_entry_basis_bps");
	if (!isFiniteNum(c.longFundingRatePerPeriod) || !isFiniteNum(c.shortFundingRatePerPeriod)) {
		reasons.push("invalid_funding_rate_input");
	}
	const validScheduleArr = (arr: unknown) =>
		Array.isArray(arr)
		&& arr.length <= MAX_SETTLEMENT_EVENTS_PER_LEG
		&& arr.every((ts) => isFiniteNum(ts));
	if (!validScheduleArr(c.longSettlementTimesMs) || !validScheduleArr(c.shortSettlementTimesMs)) {
		reasons.push("missing_discrete_settlement_schedule");
	}
	if (!isFiniteNonNeg(c.longAvailableMarginUsdt)) reasons.push("long_venue_separate_margin_insufficient");
	if (!isFiniteNonNeg(c.shortAvailableMarginUsdt)) reasons.push("short_venue_separate_margin_insufficient");
	if (!isFiniteNonNeg(c.longInitialMarginRequiredUsdt)) reasons.push("invalid_long_initial_margin");
	if (!isFiniteNonNeg(c.shortInitialMarginRequiredUsdt)) reasons.push("invalid_short_initial_margin");
	if (!isFiniteNonNeg(c.longCurrentMarginUsagePct) || c.longCurrentMarginUsagePct > 100) reasons.push("long_venue_margin_usage_cap_exceeded");
	if (!isFiniteNonNeg(c.shortCurrentMarginUsagePct) || c.shortCurrentMarginUsagePct > 100) reasons.push("short_venue_margin_usage_cap_exceeded");
	if (c.longAccountEquityUsdt !== undefined && !isFinitePos(c.longAccountEquityUsdt)) reasons.push("invalid_long_account_equity");
	if (c.shortAccountEquityUsdt !== undefined && !isFinitePos(c.shortAccountEquityUsdt)) reasons.push("invalid_short_account_equity");
	if (!isFiniteNonNeg(c.currentActivePositionsCount) || !Number.isInteger(c.currentActivePositionsCount)) reasons.push("invalid_active_positions_count");
	if (!isFiniteNonNeg(c.currentAssetGroupNotionalUsdt)) reasons.push("invalid_asset_group_notional");
	if (!isFiniteNonNeg(c.currentDailyLossUsdt)) reasons.push("invalid_daily_loss_input");
	if (!isFiniteNonNeg(c.longEgressHeadroomPct) || c.longEgressHeadroomPct > 100) reasons.push("egress_headroom_below_protection_floor");
	if (!isFiniteNonNeg(c.shortEgressHeadroomPct) || c.shortEgressHeadroomPct > 100) reasons.push("egress_headroom_below_protection_floor");
	if (typeof c.privateStreamsHealthy !== "boolean") reasons.push("private_streams_unhealthy");

	return reasons.length === 0
		? { ok: true, candidate: raw as ArbAutoCandidateInput }
		: { ok: false, reasons: [...new Set(reasons)] };
}

/**
 * Evaluate deterministic admission gates strictly according to v2 Section 9.1 #1–#3 (P0-1/P0-2/P0-3 hardened).
 */
export function evaluateAutoAdmissionDeterministic(
	rule: FrozenArbStrategyRule,
	runtimeLimits: ArbRiskLimitsConfig,
	candidate: ArbAutoCandidateInput,
	nowMs = Date.now(),
): ArbAutoAdmissionResult {
	const reasons: string[] = [];
	const effectiveLimits = computeEffectiveLimits(rule, runtimeLimits);
	const emptyCashflow: DiscreteCashflowResult = {
		totalNetFundingUsdt: 0,
		longNetFundingUsdt: 0,
		shortNetFundingUsdt: 0,
		worstLongVenueOutflowUsdt: 0,
		worstShortVenueOutflowUsdt: 0,
		worstUpfrontOutflowUsdt: 0,
		events: [],
	};
	const failStress = computeScenarioStressMatrix(
		{ notionalPerLegUsdt: -1, roundTripFeeBps: -1, entryBasisBps: 0, expectedNetFundingUsdt: 0 },
		0,
	);
	const baseAudit = {
		enabled: Boolean(rule?.aiVetoEnabled),
		invoked: false,
		modelVersion: null,
		inputHash: null,
		evaluatedAtMs: null,
		ttlMs: isFinitePos(rule?.aiVetoTtlMs) ? rule.aiVetoTtlMs : 15_000,
		missingPolicy: (rule?.aiMissingPolicy === "fallback_deterministic" ? "fallback_deterministic" : "reject_new_risk") as FrozenArbStrategyRule["aiMissingPolicy"],
		rawDecision: null,
		appliedDecision: "skipped" as const,
		appliedMultiplier: 1,
		reason: null,
	};

	// 1. Frozen rule schema + hash integrity (fail-closed before any numeric comparison!)
	if (!verifyFrozenRuleIntegrity(rule)) {
		reasons.push("frozen_rule_hash_mismatch");
		return {
			admitted: false,
			ruleVersion: typeof rule?.ruleVersion === "string" ? rule.ruleVersion : "invalid_rule",
			effectiveNotionalPerLegUsdt: 0,
			effectiveLimits,
			expectedNetEdgeBps: 0,
			discreteCashflow: emptyCashflow,
			stressMatrix: failStress,
			aiVetoAudit: baseAudit,
			reasonCodes: reasons,
		};
	}

	// 2. Candidate full schema + finite/non-negative validation (P0-2: zero NaN/negative bypass!)
	const candCheck = validateCandidateInput(candidate);
	if (!candCheck.ok) {
		return {
			admitted: false,
			ruleVersion: rule.ruleVersion,
			effectiveNotionalPerLegUsdt: 0,
			effectiveLimits,
			expectedNetEdgeBps: 0,
			discreteCashflow: emptyCashflow,
			stressMatrix: failStress,
			aiVetoAudit: baseAudit,
			reasonCodes: candCheck.reasons,
		};
	}
	const c = candCheck.candidate;

	if (effectiveLimits.maxNotionalPerLegUsdt <= 0 || effectiveLimits.maxActivePositions <= 0 || effectiveLimits.maxDailyLossUsdt <= 0) {
		reasons.push("effective_hard_limits_zero");
	}

	// 3. Venue & symbol allowlist + delisting / trading status
	const sym = c.economicSymbol.trim().toUpperCase();
	if (!rule.allowedSymbols.map((s) => s.toUpperCase()).includes(sym)) {
		reasons.push(`symbol_not_in_allowlist:${sym}`);
	}
	if (c.longExchange === c.shortExchange) {
		reasons.push("same_venue_not_allowed");
	}
	if (!rule.allowedExchanges.includes(c.longExchange) || !rule.allowedExchanges.includes(c.shortExchange)) {
		reasons.push("venue_not_in_allowlist");
	}
	if (c.delistingRisk) {
		reasons.push("contract_delisting_risk_blocked");
	}
	if (c.longContractStatus !== "TRADING" || c.shortContractStatus !== "TRADING") {
		reasons.push("contract_not_trading");
	}

	// 4. Data trustworthiness, continuity, gaps & private streams
	const dataAgeMs = nowMs - c.observedAtMs;
	if (!Number.isFinite(dataAgeMs) || dataAgeMs < -5_000 || dataAgeMs > rule.maxDataAgeMs) {
		reasons.push("market_data_stale_or_clock_skew");
	}
	if (c.continuityMinutes < rule.minContinuityMinutes) {
		reasons.push("data_continuity_below_minimum");
	}
	if (c.maxObservedDataGapMs > rule.maxDataGapMs) {
		reasons.push("data_gap_exceeds_limit");
	}
	if (!c.privateStreamsHealthy) {
		reasons.push("private_streams_unhealthy");
	}

	// 5. Size clamping to strictest cap
	const clampedNotional = Math.max(0, Math.min(c.requestedNotionalPerLegUsdt, effectiveLimits.maxNotionalPerLegUsdt));

	// 6. Liquidity, spread & fee gates
	if (c.longDepthUsdt < rule.minLegDepthUsdt) reasons.push("long_depth_insufficient");
	if (c.shortDepthUsdt < rule.minLegDepthUsdt) reasons.push("short_depth_insufficient");
	if (c.longSpreadBps > rule.maxSpreadBps) reasons.push("long_spread_too_wide");
	if (c.shortSpreadBps > rule.maxSpreadBps) reasons.push("short_spread_too_wide");
	if (c.roundTripFeeBps > rule.maxRoundTripFeeBps) reasons.push("round_trip_fee_exceeds_cap");

	// 7. Per-venue isolated discrete asynchronous funding cashflow & worst single-venue upfront outflow (P0-3!)
	if (c.longSettlementTimesMs.length === 0 && c.shortSettlementTimesMs.length === 0) {
		reasons.push("missing_discrete_settlement_schedule");
	}
	const discreteCashflow = computeDiscreteFundingCashflow({
		notionalPerLegUsdt: clampedNotional,
		longFundingRatePerPeriod: c.longFundingRatePerPeriod,
		shortFundingRatePerPeriod: c.shortFundingRatePerPeriod,
		longSettlementTimesMs: c.longSettlementTimesMs,
		shortSettlementTimesMs: c.shortSettlementTimesMs,
	});
	const grossFundingEdgeBps = clampedNotional > 0 ? (discreteCashflow.totalNetFundingUsdt / clampedNotional) * 10_000 : 0;
	const expectedNetEdgeBps = Number((grossFundingEdgeBps - c.roundTripFeeBps - (c.longSpreadBps + c.shortSpreadBps) * 0.5).toFixed(4));
	if (!Number.isFinite(expectedNetEdgeBps) || expectedNetEdgeBps < rule.minExpectedNetEdgeBps) {
		reasons.push(`expected_net_edge_below_min:${expectedNetEdgeBps}<${rule.minExpectedNetEdgeBps}`);
	}
	if (discreteCashflow.worstUpfrontOutflowUsdt > rule.maxUpfrontFundingOutflowUsdt) {
		reasons.push(`upfront_funding_outflow_exceeds_budget:${discreteCashflow.worstUpfrontOutflowUsdt}>${rule.maxUpfrontFundingOutflowUsdt}`);
	}

	// 8. Separate per-venue margin (using each venue's OWN worst funding outflow!), post-reservation usage %, concentration, active count, daily loss & egress headroom
	const scaleRatio = c.requestedNotionalPerLegUsdt > 0 ? Math.min(1, clampedNotional / c.requestedNotionalPerLegUsdt) : 0;
	const reqLongMargin = c.longInitialMarginRequiredUsdt * scaleRatio + discreteCashflow.worstLongVenueOutflowUsdt;
	const reqShortMargin = c.shortInitialMarginRequiredUsdt * scaleRatio + discreteCashflow.worstShortVenueOutflowUsdt;
	if (c.longAvailableMarginUsdt < reqLongMargin) {
		reasons.push("long_venue_separate_margin_insufficient");
	}
	if (c.shortAvailableMarginUsdt < reqShortMargin) {
		reasons.push("short_venue_separate_margin_insufficient");
	}
	// Post-reservation margin usage check per venue (P0-3)
	const longEquityBase = c.longAccountEquityUsdt ?? Math.max(c.longAvailableMarginUsdt, 1);
	const shortEquityBase = c.shortAccountEquityUsdt ?? Math.max(c.shortAvailableMarginUsdt, 1);
	const longPostUsagePct = c.longCurrentMarginUsagePct + (reqLongMargin / longEquityBase) * 100;
	const shortPostUsagePct = c.shortCurrentMarginUsagePct + (reqShortMargin / shortEquityBase) * 100;
	if (c.longCurrentMarginUsagePct > rule.maxPerVenueMarginUsagePct || longPostUsagePct > rule.maxPerVenueMarginUsagePct) {
		reasons.push("long_venue_margin_usage_cap_exceeded");
	}
	if (c.shortCurrentMarginUsagePct > rule.maxPerVenueMarginUsagePct || shortPostUsagePct > rule.maxPerVenueMarginUsagePct) {
		reasons.push("short_venue_margin_usage_cap_exceeded");
	}
	if (c.currentActivePositionsCount >= effectiveLimits.maxActivePositions) {
		reasons.push("effective_max_active_positions_reached");
	}
	if (c.currentAssetGroupNotionalUsdt + clampedNotional * 2 > rule.maxAssetGroupNotionalUsdt) {
		reasons.push("asset_group_concentration_cap_exceeded");
	}
	if (c.currentDailyLossUsdt >= effectiveLimits.maxDailyLossUsdt) {
		reasons.push("effective_daily_loss_cap_reached");
	}
	if (c.longEgressHeadroomPct < rule.minEgressHeadroomPct || c.shortEgressHeadroomPct < rule.minEgressHeadroomPct) {
		reasons.push("egress_headroom_below_protection_floor");
	}

	// 9. Six-scenario stress matrix
	const stressMatrix = computeScenarioStressMatrix({
		notionalPerLegUsdt: clampedNotional,
		roundTripFeeBps: c.roundTripFeeBps,
		entryBasisBps: c.entryBasisBps,
		expectedNetFundingUsdt: discreteCashflow.totalNetFundingUsdt,
	}, rule.maxStressLossUsdt);
	if (!stressMatrix.passed) {
		reasons.push(`stress_loss_exceeds_cap:${stressMatrix.worstScenarioName}:${stressMatrix.worstScenarioLossUsdt}>${rule.maxStressLossUsdt}`);
	}

	return {
		admitted: reasons.length === 0,
		ruleVersion: rule.ruleVersion,
		effectiveNotionalPerLegUsdt: reasons.length === 0 ? Number(clampedNotional.toFixed(4)) : 0,
		effectiveLimits,
		expectedNetEdgeBps,
		discreteCashflow,
		stressMatrix,
		aiVetoAudit: baseAudit,
		reasonCodes: reasons,
	};
}

/**
 * Apply optional strictly tighten-only AI veto after deterministic admission passes (v2 Section 9.1 #4, P1-1).
 * - NEVER flips deterministic reject -> admit!
 * - Explicit enum allowlist (`approve` | `tighten` | `veto`); unknown values fail-closed via missingPolicy!
 * - Bounded by `rule.aiVetoTtlMs` timeout so hanging evaluators never stall admission!
 * - NEVER enlarges size (`sizeMultiplier > 1` or non-unit `approve` multiplier blocked)!
 */
export async function applyTightenOnlyAiVeto(
	deterministic: ArbAutoAdmissionResult,
	rule: FrozenArbStrategyRule,
	candidate: ArbAutoCandidateInput,
	evaluator: ArbAutoAiVetoEvaluator | undefined,
	nowMs = Date.now(),
): Promise<ArbAutoAdmissionResult> {
	if (!deterministic.admitted || !rule.aiVetoEnabled) {
		return deterministic;
	}
	const inputHash = sha256Hex({
		ruleVersion: rule.ruleVersion,
		symbol: candidate.economicSymbol,
		longExchange: candidate.longExchange,
		shortExchange: candidate.shortExchange,
		notional: deterministic.effectiveNotionalPerLegUsdt,
		netEdgeBps: deterministic.expectedNetEdgeBps,
		observedAtMs: candidate.observedAtMs,
	});

	const handleMissing = (reason: string): ArbAutoAdmissionResult => {
		// Fail-closed unless explicitly configured as `"fallback_deterministic"`
		const reject = rule.aiMissingPolicy !== "fallback_deterministic";
		return {
			...deterministic,
			admitted: !reject,
			effectiveNotionalPerLegUsdt: reject ? 0 : deterministic.effectiveNotionalPerLegUsdt,
			aiVetoAudit: {
				...deterministic.aiVetoAudit,
				invoked: Boolean(evaluator),
				inputHash,
				appliedDecision: reject ? "missing_rejected" : "approve",
				appliedMultiplier: reject ? 0 : 1,
				reason,
			},
			reasonCodes: reject ? [...deterministic.reasonCodes, `ai_veto_missing_rejected:${reason}`] : deterministic.reasonCodes,
		};
	};

	if (!evaluator) {
		return handleMissing("ai_veto_evaluator_unconfigured");
	}

	// Enforce explicit evaluator timeout bounded by aiVetoTtlMs (P1-1)
	let verdict: ArbAutoAiVetoVerdict;
	const timeoutMs = Math.max(50, Math.min(120_000, rule.aiVetoTtlMs));
	let timer: ReturnType<typeof setTimeout> | null = null;
	try {
		verdict = await Promise.race([
			evaluator({
				ruleVersion: rule.ruleVersion,
				inputHash,
				candidate,
				deterministicNotionalUsdt: deterministic.effectiveNotionalPerLegUsdt,
				expectedNetEdgeBps: deterministic.expectedNetEdgeBps,
			}),
			new Promise<never>((_, rejectTimeout) => {
				timer = setTimeout(() => rejectTimeout(new Error("ai_veto_timeout")), timeoutMs);
			}),
		]);
	} catch (err) {
		return handleMissing(err instanceof Error ? `evaluator_error:${err.message.slice(0, 64)}` : "evaluator_error");
	} finally {
		if (timer) clearTimeout(timer);
	}

	// Verify verdict freshness, TTL & input binding
	if (
		!verdict
		|| typeof verdict !== "object"
		|| verdict.inputHash !== inputHash
		|| !isFiniteNum(verdict.evaluatedAtMs)
		|| nowMs - verdict.evaluatedAtMs > rule.aiVetoTtlMs
		|| verdict.evaluatedAtMs > nowMs + 5_000
	) {
		return handleMissing("ai_verdict_stale_or_hash_mismatch");
	}

	if (verdict.decision === "veto") {
		return {
			...deterministic,
			admitted: false,
			effectiveNotionalPerLegUsdt: 0,
			aiVetoAudit: {
				enabled: true,
				invoked: true,
				modelVersion: String(verdict.modelVersion || "unknown"),
				inputHash,
				evaluatedAtMs: verdict.evaluatedAtMs,
				ttlMs: rule.aiVetoTtlMs,
				missingPolicy: rule.aiMissingPolicy,
				rawDecision: verdict.decision,
				appliedDecision: "veto",
				appliedMultiplier: 0,
				reason: String(verdict.reason || ""),
			},
			reasonCodes: [...deterministic.reasonCodes, "ai_veto_rejected"],
		};
	}

	if (verdict.decision === "tighten") {
		const mult = verdict.sizeMultiplier;
		if (mult === undefined || !Number.isFinite(mult) || mult <= 0 || mult >= 1) {
			return {
				...deterministic,
				admitted: false,
				effectiveNotionalPerLegUsdt: 0,
				aiVetoAudit: {
					enabled: true,
					invoked: true,
					modelVersion: String(verdict.modelVersion || "unknown"),
					inputHash,
					evaluatedAtMs: verdict.evaluatedAtMs,
					ttlMs: rule.aiVetoTtlMs,
					missingPolicy: rule.aiMissingPolicy,
					rawDecision: `${verdict.decision}:${String(mult)}`,
					appliedDecision: "loosening_blocked",
					appliedMultiplier: 0,
					reason: "ai_cannot_enlarge_or_emit_invalid_multiplier",
				},
				reasonCodes: [...deterministic.reasonCodes, "ai_attempted_loosening_blocked"],
			};
		}
		return {
			...deterministic,
			admitted: true,
			effectiveNotionalPerLegUsdt: Number((deterministic.effectiveNotionalPerLegUsdt * mult).toFixed(4)),
			aiVetoAudit: {
				enabled: true,
				invoked: true,
				modelVersion: String(verdict.modelVersion || "unknown"),
				inputHash,
				evaluatedAtMs: verdict.evaluatedAtMs,
				ttlMs: rule.aiVetoTtlMs,
				missingPolicy: rule.aiMissingPolicy,
				rawDecision: verdict.decision,
				appliedDecision: "tighten",
				appliedMultiplier: mult,
				reason: String(verdict.reason || ""),
			},
		};
	}

	// Explicit enum match ONLY for `approve` (P1-1: unknown decision NEVER falls through!)
	if (verdict.decision !== "approve") {
		return handleMissing(`unknown_ai_decision:${String(verdict.decision)}`);
	}
	if (verdict.sizeMultiplier !== undefined && verdict.sizeMultiplier !== 1) {
		return {
			...deterministic,
			admitted: false,
			effectiveNotionalPerLegUsdt: 0,
			aiVetoAudit: {
				enabled: true,
				invoked: true,
				modelVersion: String(verdict.modelVersion || "unknown"),
				inputHash,
				evaluatedAtMs: verdict.evaluatedAtMs,
				ttlMs: rule.aiVetoTtlMs,
				missingPolicy: rule.aiMissingPolicy,
				rawDecision: `approve:${String(verdict.sizeMultiplier)}`,
				appliedDecision: "loosening_blocked",
				appliedMultiplier: 0,
				reason: "ai_approve_non_unit_multiplier_blocked",
			},
			reasonCodes: [...deterministic.reasonCodes, "ai_attempted_loosening_blocked"],
		};
	}

	return {
		...deterministic,
		aiVetoAudit: {
			enabled: true,
			invoked: true,
			modelVersion: String(verdict.modelVersion || "unknown"),
			inputHash,
			evaluatedAtMs: verdict.evaluatedAtMs,
			ttlMs: rule.aiVetoTtlMs,
			missingPolicy: rule.aiMissingPolicy,
			rawDecision: verdict.decision,
			appliedDecision: "approve",
			appliedMultiplier: 1,
			reason: String(verdict.reason || ""),
		},
	};
}

// =========================================================================
// 4-TIER EXIT PRIORITY ARBITER (v2 Section 9.2 — FAIL-CLOSED ON UNKNOWN/NaN)
// =========================================================================

export interface ArbExitArbitrationInput {
	positionStatus: ArbPositionStatus;
	/** Tier 1 signals */
	accountIdentityUntrusted: boolean;
	privateStreamGapOrStale: boolean;
	riskMetricsStale: boolean;
	/** Tier 2 signals */
	adlOrImbalanced: boolean;
	hasClearExcessLegToReduce: boolean;
	longRiskLevel: RiskTierLevel;
	shortRiskLevel: RiskTierLevel;
	dailyLossExceeded: boolean;
	exposureCapExceeded: boolean;
	delistingRisk: boolean;
	autoDeRiskFeasible: boolean;
	/** Tier 3 signals */
	unrealizedPricePnlUsdt: number;
	earnedFundingUsdt: number;
	estimatedCloseCostUsdt: number;
	basisDivergenceBps: number;
	expectedNextNetEdgeBps: number;
	/** Tier 4 signals */
	rotationRequested: boolean;
	oldPositionActiveSlotReleased: boolean;
}

/**
 * Deterministic 4-Tier Exit Priority Arbiter strictly following v2 Section 9.2 (P0-2 hardened):
 * - Any unknown enum, invalid rule, or non-finite numeric metric immediately fails-closed to Tier 1!
 * - Tier 1 > Tier 2 > Tier 3 > Tier 4.
 * - Tier 3 NEVER allows earned funding to mask unrealized mark-to-market price losses!
 * - Tier 4 NEVER allows rotation to stack unverified quotas before `CLOSED_RECONCILED` & slot release!
 */
export function arbitrateArbExitPriority(
	input: ArbExitArbitrationInput,
	rule: FrozenArbStrategyRule,
): ArbExitArbitrationDecision {
	// === TIER 1 (HIGHEST): Untrusted identity, unknown/malformed state, WS gap, stale/NaN risk ===
	const t1Reasons: string[] = [];
	if (!verifyFrozenRuleIntegrity(rule)) t1Reasons.push("frozen_rule_hash_mismatch");
	if (!input || typeof input !== "object" || Array.isArray(input)) {
		t1Reasons.push("risk_metrics_stale_or_unknown");
	} else {
		if (input.accountIdentityUntrusted) t1Reasons.push("account_identity_untrusted");
		if (!VALID_POSITION_STATUSES.has(input.positionStatus) || input.positionStatus === "RECONCILING_UNKNOWN") {
			t1Reasons.push("position_reconciling_unknown");
		}
		if (input.privateStreamGapOrStale) t1Reasons.push("private_stream_gap_or_stale");
		const badRiskEnum = !VALID_RISK_TIERS.has(input.longRiskLevel)
			|| !VALID_RISK_TIERS.has(input.shortRiskLevel)
			|| input.longRiskLevel === "unknown"
			|| input.shortRiskLevel === "unknown";
		const badNumericMetrics = !isFiniteNum(input.unrealizedPricePnlUsdt)
			|| !isFiniteNum(input.earnedFundingUsdt)
			|| !isFiniteNonNeg(input.estimatedCloseCostUsdt)
			|| !isFiniteNum(input.basisDivergenceBps)
			|| !isFiniteNum(input.expectedNextNetEdgeBps);
		if (input.riskMetricsStale || badRiskEnum || badNumericMetrics) {
			t1Reasons.push("risk_metrics_stale_or_unknown");
		}
	}
	if (t1Reasons.length > 0) {
		return {
			tier: "tier1_untrusted_state",
			priorityRank: 1,
			action: "freeze_and_reconcile",
			blockNewRisk: true,
			aiVetoAllowed: false,
			fundingMaskingPrevented: false,
			reasonCodes: [...new Set(t1Reasons)],
			summary: "状态或身份证据不可信：立即停止增险并执行证据核验，保留受控减险与人工接管",
		};
	}

	// === TIER 2 (EMERGENCY): ADL, liquidation risk, daily loss / exposure cap, delisting ===
	const t2Reasons: string[] = [];
	const severeRisk = (lvl: RiskTierLevel) => lvl === "emergency_takeover" || lvl === "reduce_required";
	if (input.adlOrImbalanced || input.positionStatus === "IMBALANCED") t2Reasons.push("adl_or_leg_imbalance");
	if (severeRisk(input.longRiskLevel) || severeRisk(input.shortRiskLevel)) t2Reasons.push("liquidation_or_margin_risk_critical");
	if (input.dailyLossExceeded) t2Reasons.push("daily_loss_cap_exceeded");
	if (input.exposureCapExceeded) t2Reasons.push("exposure_cap_exceeded");
	if (input.delistingRisk) t2Reasons.push("contract_delisting_emergency");

	if (t2Reasons.length > 0) {
		const needsFullExit = input.delistingRisk
			|| input.dailyLossExceeded
			|| input.longRiskLevel === "emergency_takeover"
			|| input.shortRiskLevel === "emergency_takeover";
		if (!input.autoDeRiskFeasible) {
			return {
				tier: "tier2_emergency_derisk",
				priorityRank: 2,
				action: "escalate_manual_takeover",
				blockNewRisk: true,
				aiVetoAllowed: false,
				fundingMaskingPrevented: false,
				reasonCodes: [...t2Reasons, "auto_derisk_infeasible_escalate"],
				summary: "紧急风控触发且无法安全自动减险：立即冻结增险并升级人工接管",
			};
		}
		if (!needsFullExit && (input.adlOrImbalanced || input.positionStatus === "IMBALANCED") && input.hasClearExcessLegToReduce) {
			return {
				tier: "tier2_emergency_derisk",
				priorityRank: 2,
				action: "emergency_reduce_excess",
				blockNewRisk: true,
				aiVetoAllowed: false,
				fundingMaskingPrevented: false,
				reasonCodes: t2Reasons,
				summary: "紧急单腿失衡：优先对已证实超额腿执行单边保护限价减险",
			};
		}
		return {
			tier: "tier2_emergency_derisk",
			priorityRank: 2,
			action: "emergency_close_all",
			blockNewRisk: true,
			aiVetoAllowed: false,
			fundingMaskingPrevented: false,
			reasonCodes: t2Reasons,
			summary: "紧急风控触发（强平/亏损/退市）：优先执行全额保护限价平仓退出",
		};
	}

	// === TIER 3 (ROUTINE): Unrealized price loss (NEVER masked by funding!), basis divergence, edge decay, exit target ===
	const t3Reasons: string[] = [];
	let fundingMaskingPrevented = false;
	const netExitPnlUsdt = input.unrealizedPricePnlUsdt + input.earnedFundingUsdt - input.estimatedCloseCostUsdt;

	if (rule.maxUnrealizedPriceLossUsdt > 0 && input.unrealizedPricePnlUsdt <= -rule.maxUnrealizedPriceLossUsdt) {
		t3Reasons.push("unrealized_price_loss_breached_funding_mask_forbidden");
		if (netExitPnlUsdt >= 0) {
			fundingMaskingPrevented = true;
		}
	}
	if (Math.abs(input.basisDivergenceBps) >= rule.maxBasisDivergenceBps) {
		t3Reasons.push("basis_divergence_exceeds_threshold");
	}
	if (input.expectedNextNetEdgeBps <= rule.minHoldNetEdgeBps) {
		t3Reasons.push("net_funding_edge_decayed_or_inverted");
	}
	if (rule.targetExitNetPnlUsdt > 0 && netExitPnlUsdt >= rule.targetExitNetPnlUsdt) {
		t3Reasons.push("exit_net_pnl_target_reached");
	}
	if (t3Reasons.length > 0) {
		return {
			tier: "tier3_routine_exit",
			priorityRank: 3,
			action: "routine_close_exit",
			blockNewRisk: false,
			aiVetoAllowed: false,
			fundingMaskingPrevented,
			reasonCodes: t3Reasons,
			summary: fundingMaskingPrevented
				? "常规离场触发：未平价差亏损突破红线（严禁以已赚资金费掩盖）"
				: "常规离场触发：基差发散、净费率衰减/倒挂或达到退出目标",
		};
	}

	// === TIER 4 (LOWEST): Wait for settlement or rotate ONLY after old position fully released ===
	if (input.rotationRequested) {
		if (input.positionStatus !== "CLOSED_RECONCILED" || !input.oldPositionActiveSlotReleased) {
			return {
				tier: "tier4_wait_or_rotate",
				priorityRank: 4,
				action: "hold_wait_release_before_rotate",
				blockNewRisk: true,
				aiVetoAllowed: false,
				fundingMaskingPrevented: false,
				reasonCodes: ["cannot_stack_unverified_rotation_quota"],
				summary: "换仓受限：须先确认旧仓已核清结案且额度释放，禁止滚动叠加未证实额度",
			};
		}
		return {
			tier: "tier4_wait_or_rotate",
			priorityRank: 4,
			action: "eligible_for_independent_recheck",
			blockNewRisk: false,
			aiVetoAllowed: false,
			fundingMaskingPrevented: false,
			reasonCodes: ["old_position_reconciled_slot_released"],
			summary: "旧仓已核清且额度已释放，可对新候选发起独立复核",
		};
	}

	return {
		tier: "tier4_wait_or_rotate",
		priorityRank: 4,
		action: "hold_wait_settlement",
		blockNewRisk: false,
		aiVetoAllowed: false,
		fundingMaskingPrevented: false,
		reasonCodes: ["healthy_hold_wait_next_settlement"],
		summary: "各层风控正常，继续持有等待下一次离散资金费结算",
	};
}

// =========================================================================
// SHADOW / OUT-OF-SAMPLE HOLDOUT EVALUATOR (v2 Section 10.2 Batch 08)
// =========================================================================

export interface ShadowHoldoutSample {
	sampleId: string;
	timestampMs: number;
	candidate: ArbAutoCandidateInput;
	realizedPostEntryNetPnlUsdt: number;
	realizedFundingUsdt: number;
	realizedFeeAndSlippageUsdt: number;
}

export interface ShadowHoldoutSliceMetrics {
	totalSamples: number;
	admittedCount: number;
	rejectedCount: number;
	totalNetPnlUsdt: number;
	totalFundingUsdt: number;
	totalFeeAndSlippageUsdt: number;
	winRatePct: number;
	maxDrawdownUsdt: number;
	worstStressLossUsdt: number;
	topRejectionReasons: Record<string, number>;
}

export interface ShadowHoldoutReport {
	ruleVersion: string;
	frozenHash: string;
	holdoutSplitAtMs: number;
	inSample: ShadowHoldoutSliceMetrics;
	holdout: ShadowHoldoutSliceMetrics;
	promotionEligible: boolean;
	promotionBlockingReasons: string[];
	requiresIndependentSecurityReview: true;
	autoPromotedToLive: false;
}

/**
 * Run deterministic, non-mutating shadow evaluation across frozen in-sample & holdout slices (P0-2 hardened).
 */
export function evaluateStrategyShadowHoldout(params: {
	rule: FrozenArbStrategyRule;
	runtimeLimits: ArbRiskLimitsConfig;
	holdoutSplitAtMs: number;
	samples: ShadowHoldoutSample[];
	minHoldoutAdmittedSamples?: number;
}): ShadowHoldoutReport {
	if (!verifyFrozenRuleIntegrity(params.rule)) {
		throw new ArbExecError("策略规则冻结指纹无效，拒绝运行影子留出评估", 422, "frozen_rule_hash_mismatch");
	}
	if (!isFiniteNum(params.holdoutSplitAtMs)) {
		throw new ArbExecError("holdoutSplitAtMs 必须为有效时间戳", 400, "invalid_holdout_split");
	}
	if (!Array.isArray(params.samples) || params.samples.length === 0) {
		throw new ArbExecError("samples 必须为非空数组", 400, "invalid_shadow_samples");
	}
	if (params.minHoldoutAdmittedSamples !== undefined && (!Number.isInteger(params.minHoldoutAdmittedSamples) || params.minHoldoutAdmittedSamples < 1)) {
		throw new ArbExecError("minHoldoutAdmittedSamples 必须为正整数", 400, "invalid_min_holdout_samples");
	}

	let prevTs = -Infinity;
	for (const s of params.samples) {
		if (!s || typeof s !== "object" || Array.isArray(s)) {
			throw new ArbExecError("影子样本项格式无效", 400, "invalid_shadow_sample_item");
		}
		if (!isFiniteNum(s.timestampMs) || s.timestampMs < prevTs) {
			throw new ArbExecError("影子样本时间戳非单调递增，存在前视污染风险", 422, "shadow_samples_non_monotonic");
		}
		if (!s.candidate || typeof s.candidate !== "object" || Array.isArray(s.candidate)) {
			throw new ArbExecError("影子样本缺少合法 candidate 对象", 400, "invalid_shadow_sample_candidate");
		}
		if (!isFiniteNum(s.candidate.observedAtMs) || s.candidate.observedAtMs > s.timestampMs) {
			throw new ArbExecError("候选观测时间无效或晚于决策时间点，拒绝前视污染样本", 422, "shadow_lookahead_detected");
		}
		if (!isFiniteNum(s.realizedPostEntryNetPnlUsdt) || !isFiniteNum(s.realizedFundingUsdt) || !isFiniteNum(s.realizedFeeAndSlippageUsdt)) {
			throw new ArbExecError("影子样本收益/资金费/成本字段必须为有限数值", 400, "invalid_shadow_sample_numbers");
		}
		prevTs = s.timestampMs;
	}

	const makeSlice = (): ShadowHoldoutSliceMetrics => ({
		totalSamples: 0,
		admittedCount: 0,
		rejectedCount: 0,
		totalNetPnlUsdt: 0,
		totalFundingUsdt: 0,
		totalFeeAndSlippageUsdt: 0,
		winRatePct: 0,
		maxDrawdownUsdt: 0,
		worstStressLossUsdt: 0,
		topRejectionReasons: {},
	});

	const inSample = makeSlice();
	const holdout = makeSlice();
	const track = {
		inSample: { wins: 0, eq: 0, peak: 0 },
		holdout: { wins: 0, eq: 0, peak: 0 },
	};

	for (const s of params.samples) {
		const isHoldout = s.timestampMs >= params.holdoutSplitAtMs;
		const bucket = isHoldout ? holdout : inSample;
		const tr = isHoldout ? track.holdout : track.inSample;
		bucket.totalSamples += 1;

		const evalRes = evaluateAutoAdmissionDeterministic(params.rule, params.runtimeLimits, s.candidate, s.timestampMs);
		if (evalRes.admitted) {
			bucket.admittedCount += 1;
			bucket.totalNetPnlUsdt = Number((bucket.totalNetPnlUsdt + s.realizedPostEntryNetPnlUsdt).toFixed(6));
			bucket.totalFundingUsdt = Number((bucket.totalFundingUsdt + s.realizedFundingUsdt).toFixed(6));
			bucket.totalFeeAndSlippageUsdt = Number((bucket.totalFeeAndSlippageUsdt + s.realizedFeeAndSlippageUsdt).toFixed(6));
			if (s.realizedPostEntryNetPnlUsdt > 0) tr.wins += 1;
			tr.eq += s.realizedPostEntryNetPnlUsdt;
			if (tr.eq > tr.peak) tr.peak = tr.eq;
			const dd = tr.peak - tr.eq;
			if (dd > bucket.maxDrawdownUsdt) bucket.maxDrawdownUsdt = Number(dd.toFixed(6));
			if (evalRes.stressMatrix.worstScenarioLossUsdt > bucket.worstStressLossUsdt) {
				bucket.worstStressLossUsdt = evalRes.stressMatrix.worstScenarioLossUsdt;
			}
		} else {
			bucket.rejectedCount += 1;
			for (const rc of evalRes.reasonCodes) {
				bucket.topRejectionReasons[rc] = (bucket.topRejectionReasons[rc] ?? 0) + 1;
			}
		}
	}

	inSample.winRatePct = inSample.admittedCount > 0 ? Number(((track.inSample.wins / inSample.admittedCount) * 100).toFixed(2)) : 0;
	holdout.winRatePct = holdout.admittedCount > 0 ? Number(((track.holdout.wins / holdout.admittedCount) * 100).toFixed(2)) : 0;

	const minHoldout = Math.max(1, params.minHoldoutAdmittedSamples ?? 3);
	const blockers: string[] = [];
	if (holdout.admittedCount < minHoldout) blockers.push(`insufficient_holdout_samples:${holdout.admittedCount}<${minHoldout}`);
	if (holdout.totalNetPnlUsdt <= 0) blockers.push(`holdout_net_pnl_non_positive:${holdout.totalNetPnlUsdt}`);
	if (holdout.maxDrawdownUsdt > params.rule.maxDailyLossUsdt && params.rule.maxDailyLossUsdt > 0) {
		blockers.push(`holdout_drawdown_exceeds_daily_cap:${holdout.maxDrawdownUsdt}`);
	}

	return {
		ruleVersion: params.rule.ruleVersion,
		frozenHash: params.rule.frozenHash,
		holdoutSplitAtMs: params.holdoutSplitAtMs,
		inSample,
		holdout,
		promotionEligible: blockers.length === 0,
		promotionBlockingReasons: blockers,
		requiresIndependentSecurityReview: true,
		autoPromotedToLive: false,
	};
}

// =========================================================================
// STATEFUL M3.2 GOVERNANCE & AUTOMATION CONTROLLER (STRICTLY READ-ONLY TO M2.2b)
// =========================================================================

export interface ArbAutoStrategyControllerOptions {
	engine: ArbExecutionEngine;
	/** Independent high-entropy signing secret (>= 32 chars). NEVER derived from public instanceId! (P0-5) */
	principalSigningSecret?: string;
	aiVetoEvaluator?: ArbAutoAiVetoEvaluator;
	initialRule?: FrozenArbStrategyRule;
	nowMs?: () => number;
}

export class ArbAutoStrategyController {
	private readonly engine: ArbExecutionEngine;
	private readonly principalSigningSecret: string;
	private readonly aiVetoEvaluator?: ArbAutoAiVetoEvaluator;
	private readonly defaultRule: FrozenArbStrategyRule;
	private readonly nowFn: () => number;

	constructor(options: ArbAutoStrategyControllerOptions) {
		this.engine = options.engine;
		// P0-5: NEVER derive principalSigningSecret from public `instanceId` + `mode`!
		const configuredSecret = String(options.principalSigningSecret ?? process.env.ARB_AUTO_PRINCIPAL_SECRET ?? "").trim();
		this.principalSigningSecret = configuredSecret.length >= 32 ? configuredSecret : "";
		this.aiVetoEvaluator = options.aiVetoEvaluator;
		this.defaultRule = options.initialRule ?? buildDefaultFrozenStrategyRule(options.engine.mode);
		if (!verifyFrozenRuleIntegrity(this.defaultRule)) {
			throw new ArbExecError("默认冻结策略规则校验失败", 503, "invalid_default_strategy_rule");
		}
		this.nowFn = options.nowMs ?? Date.now;

		// Register our strict principal verifier onto M2.2b engine (open/reduce/close ONLY!)
		this.engine.registerAutoPrincipalVerifier(async (tx, req) => {
			await this.verifyPrincipalInTx(tx, req);
		});
	}

	private requirePrincipalSecret(): string {
		if (this.principalSigningSecret.length < 32) {
			throw new ArbExecError(
				"未配置独立高熵自动主体签名密钥 (ARB_AUTO_PRINCIPAL_SECRET >= 32 字符)，禁止签发或验证自动主体",
				503,
				"auto_principal_secret_not_configured",
			);
		}
		return this.principalSigningSecret;
	}

	private async ensureStateRowWithExec(exec: SqlExec, nowMs: number): Promise<void> {
		const res = await exec.execute({
			sql: "SELECT environment FROM arb_auto_strategy_state WHERE environment = ?",
			args: [this.engine.mode],
		});
		if (res.rows.length > 0) return;
		const nowIso = new Date(nowMs).toISOString();
		// P1-2: All 3 independent recovery authorization levels start at `0` on clean boot (strict Level A -> B -> C!)
		// Note: M2.2b operator step-up de-risk remains unconditionally open regardless of M3.2 flags.
		await exec.execute({
			sql: `INSERT OR IGNORE INTO arb_auto_strategy_state (
				environment, auto_enabled, strategy_mode, frozen_reason, rule_json,
				monitor_authorized, manual_derisk_authorized, auto_new_risk_authorized,
				last_monitor_authorized_at, last_manual_derisk_authorized_at, last_auto_new_risk_authorized_at,
				updated_at
			) VALUES (?, 0, 'shadow', 'default_disabled_on_boot', ?, 0, 0, 0, NULL, NULL, NULL, ?)`,
			args: [this.engine.mode, JSON.stringify(this.defaultRule), nowIso],
		});
	}

	private async readStateWithExec(exec: SqlExec, nowMs: number): Promise<ArbAutoStrategyState> {
		await this.ensureStateRowWithExec(exec, nowMs);
		const res = await exec.execute({
			sql: "SELECT * FROM arb_auto_strategy_state WHERE environment = ?",
			args: [this.engine.mode],
		});
		const row = res.rows[0]!;
		const rule = JSON.parse(String(row.rule_json)) as FrozenArbStrategyRule;
		const principals = await this.listPrincipalsWithExec(exec);
		return {
			environment: this.engine.mode,
			autoEnabled: Number(row.auto_enabled) === 1,
			strategyMode: String(row.strategy_mode) as ArbAutoStrategyMode,
			frozenReason: row.frozen_reason != null ? String(row.frozen_reason) : null,
			rule,
			recoveryAuth: {
				monitorAuthorized: Number(row.monitor_authorized) === 1,
				manualDeriskAuthorized: Number(row.manual_derisk_authorized) === 1,
				autoNewRiskAuthorized: Number(row.auto_new_risk_authorized) === 1,
				lastMonitorAuthorizedAt: row.last_monitor_authorized_at != null ? String(row.last_monitor_authorized_at) : null,
				lastManualDeriskAuthorizedAt: row.last_manual_derisk_authorized_at != null ? String(row.last_manual_derisk_authorized_at) : null,
				lastAutoNewRiskAuthorizedAt: row.last_auto_new_risk_authorized_at != null ? String(row.last_auto_new_risk_authorized_at) : null,
			},
			effectiveLimits: computeEffectiveLimits(rule, this.engine.riskLimits),
			activePrincipals: principals.filter((p) => p.revokedAt === null && p.expiresAt > nowMs),
			updatedAt: String(row.updated_at),
		};
	}

	async getState(): Promise<ArbAutoStrategyState> {
		return this.readStateWithExec(this.engine.dbHandle.client, this.nowFn());
	}

	private async listPrincipalsWithExec(exec: SqlExec): Promise<ArbAutoPrincipalRecord[]> {
		const res = await exec.execute({
			sql: "SELECT * FROM arb_auto_principals WHERE environment = ? ORDER BY issued_at DESC LIMIT 50",
			args: [this.engine.mode],
		});
		return res.rows.map((r) => ({
			principalId: String(r.principal_id),
			environment: String(r.environment) as ArbExecMode,
			ruleVersion: String(r.rule_version),
			allowedActions: JSON.parse(String(r.allowed_actions_json || "[]")),
			allowedSymbols: JSON.parse(String(r.allowed_symbols_json || "[]")),
			allowedExchanges: JSON.parse(String(r.allowed_exchanges_json || "[]")),
			issuedBy: String(r.issued_by),
			issuedAt: Number(r.issued_at),
			expiresAt: Number(r.expires_at),
			revokedAt: r.revoked_at != null ? Number(r.revoked_at) : null,
			revokedBy: r.revoked_by != null ? String(r.revoked_by) : null,
		}));
	}

	async listPrincipals(): Promise<ArbAutoPrincipalRecord[]> {
		return this.listPrincipalsWithExec(this.engine.dbHandle.client);
	}

	async listDecisions(limit = 50): Promise<Array<Record<string, unknown>>> {
		const res = await this.engine.dbHandle.client.execute({
			sql: "SELECT * FROM arb_auto_decisions WHERE environment = ? ORDER BY rowid DESC LIMIT ?",
			args: [this.engine.mode, Math.max(1, Math.min(200, limit))],
		});
		return res.rows.map((r) => ({
			decisionId: String(r.decision_id),
			decisionKind: String(r.decision_kind),
			economicSymbol: String(r.economic_symbol),
			longExchange: r.long_exchange != null ? String(r.long_exchange) : null,
			shortExchange: r.short_exchange != null ? String(r.short_exchange) : null,
			positionId: r.position_id != null ? String(r.position_id) : null,
			ruleVersion: String(r.rule_version),
			strategyMode: String(r.strategy_mode),
			decisionOutcome: String(r.decision_outcome),
			exitTier: r.exit_tier != null ? String(r.exit_tier) : null,
			reasonCodes: JSON.parse(String(r.reason_codes_json || "[]")),
			detail: JSON.parse(String(r.detail_json || "{}")),
			createdAt: String(r.created_at),
		}));
	}

	async listShadowRuns(limit = 20): Promise<Array<Record<string, unknown>>> {
		const res = await this.engine.dbHandle.client.execute({
			sql: "SELECT * FROM arb_auto_shadow_runs WHERE environment = ? ORDER BY rowid DESC LIMIT ?",
			args: [this.engine.mode, Math.max(1, Math.min(100, limit))],
		});
		return res.rows.map((r) => ({
			runId: String(r.run_id),
			ruleVersion: String(r.rule_version),
			holdoutSplitMs: Number(r.holdout_split_ms),
			promotionEligible: Number(r.promotion_eligible) === 1,
			summary: JSON.parse(String(r.summary_json || "{}")),
			createdAt: String(r.created_at),
		}));
	}

	private assertPhrase(action: ArbHighRiskAction, phrase: string | undefined): void {
		const expected = ARB_CONFIRM_PHRASES[action];
		if (!phrase || !constantTimeEqualText(phrase.trim(), expected)) {
			throw new ArbExecError(`高危动作必须逐字输入中文确认短语「${expected}」`, 400, "confirm_phrase_mismatch");
		}
	}

	// =========================================================================
	// ATOMIC SERIALIZED GOVERNANCE MUTATIONS (P0-4, P1-2, P1-3, P1-4, P2-3)
	// =========================================================================

	async killAutoStrategy(params: {
		operatorId: string;
		reason: string;
		stepUpToken?: string;
		confirmPhrase?: string;
		systemAuto?: boolean;
		/** Reset all 3 M3.2 recovery authorization levels (default true on explicit kill/Tier1; M2.2b operator de-risk stays open). */
		resetAllRecoveryLevels?: boolean;
	}): Promise<ArbAutoStrategyState> {
		if (!params.systemAuto) {
			this.assertPhrase("auto_kill", params.confirmPhrase);
		}
		const resetAll = params.resetAllRecoveryLevels !== false;
		const cleanReason = String(params.reason || "operator_auto_kill").slice(0, 160);

		return this.engine.runGovernanceWriteTx(async (tx, now) => {
			const current = await this.readStateWithExec(tx, now);
			if (!params.systemAuto) {
				await this.engine.stepUpAuth.verifyAndConsumeToken(tx, params.stepUpToken || "", {
					operatorId: params.operatorId,
					action: "auto_kill",
				});
			}
			const nowIso = new Date(now).toISOString();
			// P1-2: Explicit freeze resets all 3 M3.2 recovery levels so re-enable MUST step through Level A -> B -> C!
			await tx.execute({
				sql: `UPDATE arb_auto_strategy_state
					SET auto_enabled = 0,
						strategy_mode = 'shadow',
						frozen_reason = ?,
						monitor_authorized = CASE WHEN ? = 1 THEN 0 ELSE monitor_authorized END,
						manual_derisk_authorized = CASE WHEN ? = 1 THEN 0 ELSE manual_derisk_authorized END,
						auto_new_risk_authorized = 0,
						updated_at = ?
					WHERE environment = ?`,
				args: [cleanReason, resetAll ? 1 : 0, resetAll ? 1 : 0, nowIso, this.engine.mode],
			});
			await this.appendDecisionAuditWithExec(tx, now, {
				decisionKind: "governance_kill",
				economicSymbol: "*",
				ruleVersion: current.rule.ruleVersion,
				strategyMode: "shadow",
				decisionOutcome: "frozen",
				reasonCodes: [cleanReason],
				detail: { actor: params.operatorId, systemAuto: Boolean(params.systemAuto), resetAllRecoveryLevels: resetAll },
			});
			return this.readStateWithExec(tx, now);
		});
	}

	async updateConfig(params: {
		operatorId: string;
		stepUpToken: string;
		confirmPhrase: string;
		autoEnabled?: boolean;
		strategyMode?: ArbAutoStrategyMode;
		rule?: FrozenArbStrategyRule;
	}): Promise<ArbAutoStrategyState> {
		this.assertPhrase("auto_config", params.confirmPhrase);
		if (params.strategyMode !== undefined && !["off", "shadow", "active"].includes(params.strategyMode)) {
			throw new ArbExecError("strategyMode 仅支持 off / shadow / active", 400, "invalid_strategy_mode");
		}
		if (params.rule !== undefined) {
			const schemaCheck = validateFrozenStrategyRule(params.rule);
			if (!schemaCheck.ok || !verifyFrozenRuleIntegrity(params.rule)) {
				throw new ArbExecError(
					`策略规则校验或冻结指纹失败: ${schemaCheck.ok ? "frozen_rule_hash_mismatch" : schemaCheck.reasons.join(", ")}`,
					422,
					"frozen_rule_hash_mismatch",
				);
			}
		}

		// P0-4: Entire read + check + step-up consume + update + audit inside ONE atomic serialized write tx!
		return this.engine.runGovernanceWriteTx(async (tx, now) => {
			const current = await this.readStateWithExec(tx, now);
			const nextRule = params.rule ?? current.rule;
			if (!verifyFrozenRuleIntegrity(nextRule)) {
				throw new ArbExecError("策略规则冻结指纹校验失败，禁止保存未冻结规则", 422, "frozen_rule_hash_mismatch");
			}
			const ruleChanged = nextRule.frozenHash !== current.rule.frozenHash || nextRule.ruleVersion !== current.rule.ruleVersion;
			const nextMode = params.strategyMode ?? current.strategyMode;
			const nextEnabled = params.autoEnabled ?? current.autoEnabled;
			const eff = computeEffectiveLimits(nextRule, this.engine.riskLimits);

			if (nextEnabled && nextMode === "active") {
				if (this.engine.mode === "off" || this.engine.mode === "paper") {
					throw new ArbExecError(`底层执行模式 (${this.engine.mode}) 禁止开启自动实单策略`, 403, "base_mode_disallows_auto_active");
				}
				if (eff.maxNotionalPerLegUsdt <= 0 || eff.maxActivePositions <= 0 || eff.maxDailyLossUsdt <= 0) {
					throw new ArbExecError("有效风控上限为 0（例如 live 默认零限额），禁止启用自动增险", 403, "effective_hard_limits_zero");
				}
				if (ruleChanged || !current.recoveryAuth.autoNewRiskAuthorized) {
					throw new ArbExecError("规则变更或未完成第三级恢复授权（重新开放自动新增风险），禁止直接启用 active 模式", 403, "auto_new_risk_not_authorized");
				}
				const haltRow = await tx.execute({
					sql: "SELECT event_type FROM arb_halt_events WHERE environment = ? ORDER BY rowid DESC LIMIT 1",
					args: [this.engine.mode],
				});
				if (haltRow.rows[0] && String(haltRow.rows[0].event_type) !== "RECOVERY_CONFIRMED") {
					throw new ArbExecError("底层 M2.2b 仍处于熔断状态，禁止启用 active 自动模式", 409, "base_engine_halted");
				}
				const hasMatchingOpenPrincipal = current.activePrincipals.some(
					(p) => p.ruleVersion === nextRule.ruleVersion && p.allowedActions.includes("open"),
				);
				if (!hasMatchingOpenPrincipal) {
					throw new ArbExecError("缺少匹配当前规则版本且具备 open 权限的有效自动主体，禁止启用 active 模式", 409, "no_matching_open_principal");
				}
			}

			await this.engine.stepUpAuth.verifyAndConsumeToken(tx, params.stepUpToken, {
				operatorId: params.operatorId,
				action: "auto_config",
				targetScope: nextRule.ruleVersion,
			});

			const nowIso = new Date(now).toISOString();
			await tx.execute({
				sql: `UPDATE arb_auto_strategy_state
					SET auto_enabled = ?, strategy_mode = ?, rule_json = ?,
						auto_new_risk_authorized = CASE WHEN ? = 1 THEN 0 ELSE auto_new_risk_authorized END,
						frozen_reason = CASE WHEN ? = 1 AND ? = 'active' THEN NULL ELSE frozen_reason END,
						updated_at = ?
					WHERE environment = ?`,
				args: [nextEnabled ? 1 : 0, nextMode, JSON.stringify(nextRule), ruleChanged ? 1 : 0, nextEnabled ? 1 : 0, nextMode, nowIso, this.engine.mode],
			});

			// P1-4: Immutable governance audit for config changes
			await this.appendDecisionAuditWithExec(tx, now, {
				decisionKind: "governance_config",
				economicSymbol: "*",
				ruleVersion: nextRule.ruleVersion,
				strategyMode: nextMode,
				decisionOutcome: "config_updated",
				reasonCodes: [ruleChanged ? "rule_version_updated_level_c_reset" : "strategy_config_updated"],
				detail: {
					actor: params.operatorId,
					prevRuleVersion: current.rule.ruleVersion,
					nextRuleVersion: nextRule.ruleVersion,
					autoEnabled: nextEnabled,
					strategyMode: nextMode,
				},
			});
			return this.readStateWithExec(tx, now);
		});
	}

	// =========================================================================
	// INDEPENDENT AUTOMATED PRINCIPAL IDENTITY (v2 Section 9.1 #5, P0-4/P0-5/P1-3/P1-4/P2-3)
	// =========================================================================

	async issuePrincipal(params: {
		operatorId: string;
		stepUpToken: string;
		confirmPhrase: string;
		allowedActions: ArbAutoPrincipalAction[];
		allowedSymbols: string[];
		allowedExchanges: ArbVenue[];
		ttlMs?: number;
	}): Promise<{ principal: ArbAutoPrincipalRecord; principalToken: string }> {
		const secret = this.requirePrincipalSecret();
		this.assertPhrase("auto_principal_issue", params.confirmPhrase);

		// P1-3: Validate ttlMs, actions, symbols, exchanges STRICTLY BEFORE consuming stepUpToken!
		const rawTtl = params.ttlMs === undefined ? 4 * 3_600_000 : Number(params.ttlMs);
		if (!Number.isFinite(rawTtl) || rawTtl < MIN_PRINCIPAL_TTL_MS || rawTtl > MAX_PRINCIPAL_TTL_MS) {
			throw new ArbExecError(
				`自动主体有效期 ttlMs 必须为有限数且介于 ${MIN_PRINCIPAL_TTL_MS}ms 与 ${MAX_PRINCIPAL_TTL_MS}ms 之间`,
				400,
				"invalid_principal_ttl",
			);
		}
		if (!Array.isArray(params.allowedActions) || params.allowedActions.length === 0 || params.allowedActions.length > 10) {
			throw new ArbExecError("allowedActions 参数格式无效", 400, "invalid_principal_actions");
		}
		const validActions = [...new Set(params.allowedActions.filter((a) => a === "open" || a === "reduce" || a === "close"))];
		if (validActions.length === 0 || validActions.length !== new Set(params.allowedActions).size) {
			throw new ArbExecError("自动主体仅允许绑定受限交易动作 (open/reduce/close)", 400, "invalid_principal_actions");
		}
		if (!Array.isArray(params.allowedSymbols) || params.allowedSymbols.length === 0 || params.allowedSymbols.length > 50) {
			throw new ArbExecError("自动主体必须绑定 1–50 个明确标的白名单", 400, "invalid_principal_symbols");
		}
		const validSymbols = [...new Set(params.allowedSymbols.map((s) => String(s).trim().toUpperCase()).filter(Boolean))];
		if (validSymbols.length === 0 || validSymbols.some((s) => s === "*" || !/^[A-Za-z0-9_-]{1,24}$/.test(s))) {
			throw new ArbExecError("自动主体标的白名单禁止使用通配符 * 或非法符号", 400, "invalid_principal_symbols");
		}
		if (!Array.isArray(params.allowedExchanges) || params.allowedExchanges.length < 2 || params.allowedExchanges.length > 3) {
			throw new ArbExecError("自动主体必须绑定 2–3 个合法交易所白名单", 400, "invalid_principal_exchanges");
		}
		const validExchanges = [...new Set(params.allowedExchanges.filter((e) => VALID_VENUES.has(e)))];
		if (validExchanges.length < 2 || validExchanges.length !== new Set(params.allowedExchanges).size) {
			throw new ArbExecError("自动主体交易所白名单包含非法交易所", 400, "invalid_principal_exchanges");
		}

		return this.engine.runGovernanceWriteTx(async (tx, now) => {
			const state = await this.readStateWithExec(tx, now);
			if (!verifyFrozenRuleIntegrity(state.rule)) {
				throw new ArbExecError("当前策略规则冻结指纹无效，禁止签发自动主体", 422, "frozen_rule_hash_mismatch");
			}
			// P1-3: Principal scope MUST be a strict subset of frozen rule allowlists!
			const ruleSymSet = new Set(state.rule.allowedSymbols.map((s) => s.toUpperCase()));
			const ruleExSet = new Set(state.rule.allowedExchanges);
			if (validSymbols.some((s) => !ruleSymSet.has(s))) {
				throw new ArbExecError("自动主体标的白名单超出当前冻结策略规则范围", 400, "principal_symbols_exceed_rule_allowlist");
			}
			if (validExchanges.some((e) => !ruleExSet.has(e))) {
				throw new ArbExecError("自动主体交易所白名单超出当前冻结策略规则范围", 400, "principal_exchanges_exceed_rule_allowlist");
			}

			await this.engine.stepUpAuth.verifyAndConsumeToken(tx, params.stepUpToken, {
				operatorId: params.operatorId,
				action: "auto_principal_issue",
				targetScope: state.rule.ruleVersion,
			});

			const ttlMs = Math.floor(rawTtl);
			const principalId = `ap_${randomUUID().replace(/-/g, "").slice(0, 14)}`;
			const nonce = randomBytes(16).toString("hex");
			const payloadB64 = Buffer.from(JSON.stringify({
				principalId,
				environment: this.engine.mode,
				ruleVersion: state.rule.ruleVersion,
				issuedAt: now,
				expiresAt: now + ttlMs,
				nonce,
			}), "utf8").toString("base64url");
			const sig = createHmac("sha256", secret).update(payloadB64).digest("base64url");
			const principalToken = `${payloadB64}.${sig}`;
			const tokenHash = createHash("sha256").update(principalToken, "utf8").digest("hex");

			await tx.execute({
				sql: `INSERT INTO arb_auto_principals (
					principal_id, environment, rule_version, allowed_actions_json, allowed_symbols_json,
					allowed_exchanges_json, token_hash, issued_by, issued_at, expires_at, revoked_at, revoked_by
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL)`,
				args: [
					principalId,
					this.engine.mode,
					state.rule.ruleVersion,
					JSON.stringify(validActions),
					JSON.stringify(validSymbols),
					JSON.stringify(validExchanges),
					tokenHash,
					params.operatorId,
					now,
					now + ttlMs,
				],
			});

			// P1-4: Redacted immutable audit (NEVER persists principalToken!)
			await this.appendDecisionAuditWithExec(tx, now, {
				decisionKind: "governance_principal_issue",
				economicSymbol: "*",
				ruleVersion: state.rule.ruleVersion,
				strategyMode: state.strategyMode,
				decisionOutcome: "principal_issued",
				reasonCodes: ["auto_principal_issued"],
				detail: {
					actor: params.operatorId,
					principalId,
					allowedActions: validActions,
					allowedSymbols: validSymbols,
					allowedExchanges: validExchanges,
					expiresAt: now + ttlMs,
				},
			});

			return {
				principalToken,
				principal: {
					principalId,
					environment: this.engine.mode,
					ruleVersion: state.rule.ruleVersion,
					allowedActions: validActions,
					allowedSymbols: validSymbols,
					allowedExchanges: validExchanges,
					issuedBy: params.operatorId,
					issuedAt: now,
					expiresAt: now + ttlMs,
					revokedAt: null,
					revokedBy: null,
				},
			};
		});
	}

	async revokePrincipal(params: {
		operatorId: string;
		principalId: string;
		stepUpToken: string;
		confirmPhrase: string;
	}): Promise<{ revoked: true; principalId: string; revertedToShadow: boolean }> {
		this.assertPhrase("auto_principal_revoke", params.confirmPhrase);
		const pid = String(params.principalId || "").trim();
		if (!pid) {
			throw new ArbExecError("缺少待吊销自动主体 principalId", 400, "invalid_principal_id");
		}

		// P0-4, P1-4, P2-3: Atomic write tx verifying existence BEFORE consuming stepUpToken,
		// revoking principal, auto-reverting to shadow if 0 matching active principals remain, and auditing!
		return this.engine.runGovernanceWriteTx(async (tx, now) => {
			const existingRes = await tx.execute({
				sql: "SELECT principal_id, rule_version FROM arb_auto_principals WHERE principal_id = ? AND environment = ? AND revoked_at IS NULL",
				args: [pid, this.engine.mode],
			});
			if (existingRes.rows.length === 0) {
				throw new ArbExecError("自动主体不存在或已被吊销", 404, "principal_not_found_or_revoked");
			}

			await this.engine.stepUpAuth.verifyAndConsumeToken(tx, params.stepUpToken, {
				operatorId: params.operatorId,
				action: "auto_principal_revoke",
				targetScope: pid,
			});

			await tx.execute({
				sql: `UPDATE arb_auto_principals
					SET revoked_at = ?, revoked_by = ?
					WHERE principal_id = ? AND environment = ? AND revoked_at IS NULL`,
				args: [now, params.operatorId, pid, this.engine.mode],
			});

			const state = await this.readStateWithExec(tx, now);
			const remainingMatching = state.activePrincipals.filter(
				(p) => p.ruleVersion === state.rule.ruleVersion && p.allowedActions.includes("open"),
			);
			let revertedToShadow = false;
			if (remainingMatching.length === 0) {
				const nowIso = new Date(now).toISOString();
				await tx.execute({
					sql: `UPDATE arb_auto_strategy_state
						SET auto_enabled = 0,
							strategy_mode = 'shadow',
							auto_new_risk_authorized = 0,
							frozen_reason = 'no_active_auto_principal',
							updated_at = ?
						WHERE environment = ?`,
					args: [nowIso, this.engine.mode],
				});
				revertedToShadow = true;
			}

			await this.appendDecisionAuditWithExec(tx, now, {
				decisionKind: "governance_principal_revoke",
				economicSymbol: "*",
				ruleVersion: state.rule.ruleVersion,
				strategyMode: revertedToShadow ? "shadow" : state.strategyMode,
				decisionOutcome: "principal_revoked",
				reasonCodes: revertedToShadow ? ["auto_principal_revoked", "no_active_auto_principal"] : ["auto_principal_revoked"],
				detail: { actor: params.operatorId, principalId: pid, revertedToShadow },
			});
			return { revoked: true, principalId: pid, revertedToShadow };
		});
	}

	/**
	 * Verify an automated principal token INSIDE M2.2b's atomic write transaction (P0-4 & P0-5 hardened).
	 * Enforces cryptographic signature, expiry, revocation, rule integrity, scope, recovery level,
	 * AND strictest `min(strategyRule, runtimeHardCap)` caps atomically!
	 */
	private async verifyPrincipalInTx(
		tx: Transaction,
		req: {
			token: string;
			principalId: string;
			action: ArbAutoPrincipalAction;
			targetScope: string;
			exchanges: ArbVenue[];
			nowMs: number;
			proposedNotionalPerLegUsdt?: number;
			activePositionsCountInTx?: number;
			currentDailyLossUsdt?: number;
		},
	): Promise<void> {
		const secret = this.requirePrincipalSecret();
		const parts = String(req.token || "").split(".");
		if (parts.length !== 2 || !parts[0] || !parts[1]) {
			throw new ArbExecError("自动主体令牌格式无效", 401, "invalid_auto_principal_token");
		}
		const [payloadB64, sig] = parts;
		const expectedSig = createHmac("sha256", secret).update(payloadB64).digest("base64url");
		const a = Buffer.from(sig, "utf8");
		const b = Buffer.from(expectedSig, "utf8");
		if (a.length !== b.length || !timingSafeEqual(a, b)) {
			throw new ArbExecError("自动主体令牌签名无效", 401, "invalid_auto_principal_signature");
		}
		let claims: { principalId?: string; environment?: string; ruleVersion?: string; expiresAt?: number };
		try {
			claims = JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf8"));
		} catch {
			throw new ArbExecError("自动主体令牌载荷无效", 401, "invalid_auto_principal_payload");
		}
		if (claims.principalId !== req.principalId || claims.environment !== this.engine.mode) {
			throw new ArbExecError("自动主体标识或环境不匹配", 403, "auto_principal_id_mismatch");
		}

		const tokenHash = createHash("sha256").update(req.token, "utf8").digest("hex");
		const rowRes = await tx.execute({
			sql: "SELECT * FROM arb_auto_principals WHERE principal_id = ? AND environment = ?",
			args: [req.principalId, this.engine.mode],
		});
		const row = rowRes.rows[0];
		if (!row || !constantTimeEqualText(String(row.token_hash), tokenHash)) {
			throw new ArbExecError("自动主体未登记或哈希不匹配", 401, "auto_principal_unregistered");
		}
		if (row.revoked_at != null) {
			throw new ArbExecError("自动主体已被吊销，禁止继续使用", 403, "auto_principal_revoked");
		}
		if (req.nowMs > Number(row.expires_at)) {
			throw new ArbExecError("自动主体授权已过期，须重新评审签发", 401, "auto_principal_expired");
		}

		const stateRes = await tx.execute({
			sql: "SELECT * FROM arb_auto_strategy_state WHERE environment = ?",
			args: [this.engine.mode],
		});
		const st = stateRes.rows[0];
		if (!st) {
			throw new ArbExecError("自动策略状态未初始化", 403, "auto_state_uninitialized");
		}
		const currentRule = JSON.parse(String(st.rule_json)) as FrozenArbStrategyRule;
		if (!verifyFrozenRuleIntegrity(currentRule)) {
			throw new ArbExecError("当前冻结策略规则完整性异常，拒绝自动执行", 403, "frozen_rule_hash_mismatch");
		}
		if (String(row.rule_version) !== currentRule.ruleVersion) {
			throw new ArbExecError("自动主体绑定的规则版本已过期，禁止执行", 403, "auto_principal_rule_version_mismatch");
		}

		const allowedActions = JSON.parse(String(row.allowed_actions_json || "[]")) as string[];
		const allowedSymbols = JSON.parse(String(row.allowed_symbols_json || "[]")) as string[];
		const allowedExchanges = JSON.parse(String(row.allowed_exchanges_json || "[]")) as string[];

		if (!allowedActions.includes(req.action)) {
			throw new ArbExecError(`自动主体未获动作权限: ${req.action}`, 403, "auto_principal_action_denied");
		}
		if (!allowedSymbols.includes(req.targetScope.toUpperCase())) {
			throw new ArbExecError(`自动主体未获标的权限: ${req.targetScope}`, 403, "auto_principal_symbol_denied");
		}
		for (const ex of req.exchanges) {
			if (!allowedExchanges.includes(ex)) {
				throw new ArbExecError(`自动主体未获交易所权限: ${ex}`, 403, "auto_principal_exchange_denied");
			}
		}

		// Multi-level recovery authorization & strategy-layer `min(rule, runtime)` atomic enforcement (P0-4!)
		if (req.action === "open") {
			if (Number(st.auto_enabled) !== 1 || String(st.strategy_mode) !== "active") {
				throw new ArbExecError("自动策略未处于 active 启用态，禁止自动增险", 403, "auto_strategy_not_active");
			}
			if (Number(st.monitor_authorized) !== 1 || Number(st.manual_derisk_authorized) !== 1 || Number(st.auto_new_risk_authorized) !== 1) {
				throw new ArbExecError("尚未完成全部三级独立恢复授权，禁止自动新增风险", 403, "auto_new_risk_not_authorized");
			}
			const eff = computeEffectiveLimits(currentRule, this.engine.riskLimits);
			if (eff.maxNotionalPerLegUsdt <= 0 || eff.maxActivePositions <= 0 || eff.maxDailyLossUsdt <= 0) {
				throw new ArbExecError("策略与硬风控有效上限为 0，禁止自动增险", 403, "effective_hard_limits_zero");
			}
			if (req.activePositionsCountInTx !== undefined && req.activePositionsCountInTx >= eff.maxActivePositions) {
				throw new ArbExecError(`策略有效活跃组合上限已满 (${eff.maxActivePositions})`, 409, "effective_max_active_positions_reached");
			}
			if (req.proposedNotionalPerLegUsdt !== undefined && req.proposedNotionalPerLegUsdt > eff.maxNotionalPerLegUsdt * 1.005) {
				throw new ArbExecError(
					`单腿名义 (${req.proposedNotionalPerLegUsdt.toFixed(2)}) 超出策略有效上限 (${eff.maxNotionalPerLegUsdt})`,
					409,
					"effective_notional_cap_exceeded",
				);
			}
			if (req.currentDailyLossUsdt !== undefined && req.currentDailyLossUsdt >= eff.maxDailyLossUsdt) {
				throw new ArbExecError(`当日亏损已达策略有效止损上限 (${eff.maxDailyLossUsdt})`, 403, "effective_daily_loss_cap_reached");
			}
		} else {
			// reduce / close require BOTH Level A (monitor) AND Level B (derisk channel)
			if (Number(st.monitor_authorized) !== 1 || Number(st.manual_derisk_authorized) !== 1) {
				throw new ArbExecError("自动策略监控或减险授权未开启，拒绝自动减险", 403, "auto_derisk_not_authorized");
			}
		}
	}

	// =========================================================================
	// THREE-LEVEL INDEPENDENT RECOVERY AUTHORIZATION (v2 Section 9.2, P0-4 & P1-2)
	// =========================================================================

	async authorizeRecoveryLevel(params: {
		operatorId: string;
		level: ArbAutoRecoveryLevel;
		stepUpToken: string;
		confirmPhrase: string;
		rootCauseNote?: string;
	}): Promise<ArbAutoStrategyState> {
		const actionMap: Record<ArbAutoRecoveryLevel, ArbHighRiskAction> = {
			resume_monitor: "auto_recovery_monitor",
			allow_manual_derisk: "auto_recovery_manual_derisk",
			allow_auto_new_risk: "auto_recovery_new_risk",
		};
		const action = actionMap[params.level];
		if (!action) {
			throw new ArbExecError("不支持的分级恢复授权级别", 400, "invalid_recovery_level");
		}
		this.assertPhrase(action, params.confirmPhrase);

		// Pre-check read-only M2.2b readiness outside tx, then re-verify critical invariants INSIDE atomic write tx!
		if (params.level === "allow_auto_new_risk") {
			const readiness = await this.engine.evaluateRecoveryReadiness();
			if (!readiness.eligible) {
				throw new ArbExecError(
					`底层核验未通过，禁止开放自动新增风险: ${readiness.blockingReasons.join(", ")}`,
					409,
					"base_recovery_readiness_blocked",
				);
			}
		}

		return this.engine.runGovernanceWriteTx(async (tx, now) => {
			const state = await this.readStateWithExec(tx, now);
			if (params.level === "allow_manual_derisk") {
				if (!state.recoveryAuth.monitorAuthorized) {
					throw new ArbExecError("须先完成第一级（恢复只读监控）授权，方可开启第二级（允许人工减险通道）", 409, "prior_recovery_levels_required");
				}
			} else if (params.level === "allow_auto_new_risk") {
				if (this.engine.mode === "off" || this.engine.mode === "paper") {
					throw new ArbExecError(`底层执行模式 (${this.engine.mode}) 禁止开放自动新增风险`, 403, "base_mode_disallows_auto_active");
				}
				if (!verifyFrozenRuleIntegrity(state.rule)) {
					throw new ArbExecError("策略规则冻结指纹无效，禁止开放自动新增风险", 422, "frozen_rule_hash_mismatch");
				}
				if (!state.recoveryAuth.monitorAuthorized || !state.recoveryAuth.manualDeriskAuthorized) {
					throw new ArbExecError("须先完成第一级（恢复监控）与第二级（允许人工减险）授权", 409, "prior_recovery_levels_required");
				}
				// Re-check M2.2b halt state INSIDE the atomic write tx (eliminates TOCTOU!)
				const haltRow = await tx.execute({
					sql: "SELECT event_type FROM arb_halt_events WHERE environment = ? ORDER BY rowid DESC LIMIT 1",
					args: [this.engine.mode],
				});
				if (haltRow.rows[0] && String(haltRow.rows[0].event_type) !== "RECOVERY_CONFIRMED") {
					throw new ArbExecError("底层 M2.2b 仍处于熔断状态，禁止开放自动新增风险", 409, "base_engine_halted");
				}
				const eff = computeEffectiveLimits(state.rule, this.engine.riskLimits);
				if (eff.maxNotionalPerLegUsdt <= 0 || eff.maxActivePositions <= 0 || eff.maxDailyLossUsdt <= 0) {
					throw new ArbExecError("当前环境有效风控上限为 0，禁止开放自动新增风险", 403, "effective_hard_limits_zero");
				}
				const matchingOpenPrincipal = state.activePrincipals.some(
					(p) => p.ruleVersion === state.rule.ruleVersion && p.allowedActions.includes("open"),
				);
				if (!matchingOpenPrincipal) {
					throw new ArbExecError("尚无匹配当前规则版本且具备 open 权限的有效独立自动主体，禁止开放自动新增风险", 409, "no_active_auto_principal");
				}
			}

			await this.engine.stepUpAuth.verifyAndConsumeToken(tx, params.stepUpToken, {
				operatorId: params.operatorId,
				action,
			});

			const nowIso = new Date(now).toISOString();
			if (params.level === "resume_monitor") {
				await tx.execute({
					sql: `UPDATE arb_auto_strategy_state
						SET monitor_authorized = 1, last_monitor_authorized_at = ?, updated_at = ?
						WHERE environment = ?`,
					args: [nowIso, nowIso, this.engine.mode],
				});
			} else if (params.level === "allow_manual_derisk") {
				await tx.execute({
					sql: `UPDATE arb_auto_strategy_state
						SET manual_derisk_authorized = 1, last_manual_derisk_authorized_at = ?, updated_at = ?
						WHERE environment = ?`,
					args: [nowIso, nowIso, this.engine.mode],
				});
			} else {
				await tx.execute({
					sql: `UPDATE arb_auto_strategy_state
						SET auto_new_risk_authorized = 1, last_auto_new_risk_authorized_at = ?, updated_at = ?
						WHERE environment = ?`,
					args: [nowIso, nowIso, this.engine.mode],
				});
			}

			await this.appendDecisionAuditWithExec(tx, now, {
				decisionKind: "governance_recovery_auth",
				economicSymbol: "*",
				ruleVersion: state.rule.ruleVersion,
				strategyMode: state.strategyMode,
				decisionOutcome: params.level,
				reasonCodes: [params.rootCauseNote || params.level],
				detail: { actor: params.operatorId, level: params.level },
			});
			return this.readStateWithExec(tx, now);
		});
	}

	// =========================================================================
	// EVALUATION, SHADOW RUN ARCHIVAL & CONTROLLED AUTO DISPATCH
	// =========================================================================

	async evaluateCandidateReadOnly(candidate: ArbAutoCandidateInput): Promise<ArbAutoAdmissionResult> {
		const state = await this.getState();
		const det = evaluateAutoAdmissionDeterministic(state.rule, this.engine.riskLimits, candidate, this.nowFn());
		return applyTightenOnlyAiVeto(det, state.rule, candidate, this.aiVetoEvaluator, this.nowFn());
	}

	async runAndArchiveShadowHoldout(params: {
		holdoutSplitAtMs: number;
		samples: ShadowHoldoutSample[];
		minHoldoutAdmittedSamples?: number;
	}): Promise<{ runId: string; report: ShadowHoldoutReport }> {
		// P1-4: Enforce single-writer lease before writing shadow run archive!
		await this.engine.dbHandle.assertWriterEpoch();
		const state = await this.getState();
		const report = evaluateStrategyShadowHoldout({
			rule: state.rule,
			runtimeLimits: this.engine.riskLimits,
			holdoutSplitAtMs: params.holdoutSplitAtMs,
			samples: params.samples,
			minHoldoutAdmittedSamples: params.minHoldoutAdmittedSamples,
		});
		const runId = `sr_${randomUUID().replace(/-/g, "").slice(0, 14)}`;
		await this.engine.dbHandle.client.execute({
			sql: `INSERT INTO arb_auto_shadow_runs (
				run_id, environment, rule_version, holdout_split_ms, promotion_eligible, summary_json, created_at
			) VALUES (?, ?, ?, ?, ?, ?, ?)`,
			args: [
				runId,
				this.engine.mode,
				report.ruleVersion,
				report.holdoutSplitAtMs,
				report.promotionEligible ? 1 : 0,
				JSON.stringify(report),
				new Date(this.nowFn()).toISOString(),
			],
		});
		return { runId, report };
	}

	/**
	 * Evaluate a candidate (reconciling live M2.2b active positions & daily loss conservatively!) and —
	 * ONLY when active + authorized + valid principal + sizingInput matches candidate — dispatch via M2.2b.
	 */
	async evaluateAndMaybeOpen(params: {
		candidate: ArbAutoCandidateInput;
		principalId?: string;
		principalToken?: string;
		idempotencyKey?: string;
	}): Promise<{
		decisionId: string;
		evaluation: ArbAutoAdmissionResult;
		dispatched: boolean;
		executionResult: Awaited<ReturnType<ArbExecutionEngine["submitOpenPosition"]>> | null;
		skipReason: string | null;
	}> {
		const state = await this.getState();
		// P0-4: Never trust lower caller-supplied active count / daily loss — take conservative max(caller, M2.2b live)!
		const liveActivePositions = (await this.engine.listActivePositions()).length;
		const liveDailyLossUsdt = await this.engine.computeDailyLossUsdt();
		const reconciledCandidate: ArbAutoCandidateInput = {
			...params.candidate,
			currentActivePositionsCount: Math.max(
				isFiniteNonNeg(params.candidate.currentActivePositionsCount) ? params.candidate.currentActivePositionsCount : 0,
				liveActivePositions,
			),
			currentDailyLossUsdt: Math.max(
				isFiniteNonNeg(params.candidate.currentDailyLossUsdt) ? params.candidate.currentDailyLossUsdt : 0,
				liveDailyLossUsdt,
			),
		};

		const evaluation = await this.evaluateCandidateReadOnly(reconciledCandidate);

		let dispatched = false;
		let executionResult: Awaited<ReturnType<ArbExecutionEngine["submitOpenPosition"]>> | null = null;
		let skipReason: string | null = null;
		let dispatchError: unknown = null;

		try {
			if (!evaluation.admitted) {
				skipReason = evaluation.reasonCodes[0] || "admission_rejected";
			} else if (!state.autoEnabled || state.strategyMode !== "active") {
				skipReason = `strategy_mode_${state.strategyMode}_or_disabled`;
			} else if (!state.recoveryAuth.monitorAuthorized || !state.recoveryAuth.manualDeriskAuthorized || !state.recoveryAuth.autoNewRiskAuthorized) {
				skipReason = "auto_new_risk_not_authorized";
			} else if (!params.principalId || !params.principalToken) {
				skipReason = "missing_automated_principal";
			} else if (!params.candidate.sizingInput) {
				skipReason = "missing_sizing_input_for_dispatch";
			} else {
				// P0-4: Strictly verify sizingInput matches candidate symbol & BOTH exchanges before dispatch!
				const si = params.candidate.sizingInput;
				if (
					String(si.economicSymbol || "").trim().toUpperCase() !== reconciledCandidate.economicSymbol.trim().toUpperCase()
					|| si.longSpec?.exchange !== reconciledCandidate.longExchange
					|| si.shortSpec?.exchange !== reconciledCandidate.shortExchange
				) {
					throw new ArbExecError("sizingInput 与候选标的或双腿交易所不一致，拒绝下发", 422, "sizing_candidate_mismatch");
				}
				// A strategy can nominate a direction and budget only. The engine obtains independent execution inputs.
				const plan = await this.engine.createExecutionPlan({
					operatorId: params.principalId,
					role: "auto_strategy",
					request: {
						economicSymbol: reconciledCandidate.economicSymbol.trim().toUpperCase(),
						longExchange: reconciledCandidate.longExchange,
						shortExchange: reconciledCandidate.shortExchange,
						targetNotionalUsdt: String(evaluation.effectiveNotionalPerLegUsdt),
					},
				});
				executionResult = await this.engine.submitOpenPosition({
					operatorId: params.principalId,
					idempotencyKey: params.idempotencyKey || `auto_open_${randomUUID().replace(/-/g, "").slice(0, 14)}`,
					planToken: plan.planToken,
					autoPrincipalToken: params.principalToken,
				});
				dispatched = true;
			}
		} catch (err) {
			dispatchError = err;
			skipReason = err instanceof ArbExecError ? err.code : "dispatch_failed";
		}

		// P0-4: ALWAYS persist immutable decision audit even when dispatch throws!
		const decisionId = await this.appendDecisionAuditWithExec(this.engine.dbHandle.client, this.nowFn(), {
			decisionKind: "entry_evaluation",
			economicSymbol: String(reconciledCandidate.economicSymbol || "*").toUpperCase(),
			longExchange: reconciledCandidate.longExchange,
			shortExchange: reconciledCandidate.shortExchange,
			positionId: executionResult?.positionId ?? null,
			ruleVersion: state.rule.ruleVersion,
			strategyMode: state.strategyMode,
			decisionOutcome: dispatched ? "dispatched_open" : (dispatchError ? "dispatch_failed" : (evaluation.admitted ? "shadow_admitted" : "rejected")),
			reasonCodes: evaluation.reasonCodes.length > 0 ? evaluation.reasonCodes : (skipReason ? [skipReason] : ["admitted"]),
			detail: {
				effectiveNotionalPerLegUsdt: evaluation.effectiveNotionalPerLegUsdt,
				expectedNetEdgeBps: evaluation.expectedNetEdgeBps,
				worstLongVenueOutflowUsdt: evaluation.discreteCashflow.worstLongVenueOutflowUsdt,
				worstShortVenueOutflowUsdt: evaluation.discreteCashflow.worstShortVenueOutflowUsdt,
				worstUpfrontOutflowUsdt: evaluation.discreteCashflow.worstUpfrontOutflowUsdt,
				worstStressLossUsdt: evaluation.stressMatrix.worstScenarioLossUsdt,
				aiVeto: evaluation.aiVetoAudit,
				skipReason,
			},
		});

		if (dispatchError) throw dispatchError;
		return { decisionId, evaluation, dispatched, executionResult, skipReason };
	}

	/**
	 * Evaluate 4-tier exit priority and record immutable audit (NEVER invokes AI veto on Tier 1/2!).
	 */
	async evaluateAndRecordExit(params: {
		economicSymbol: string;
		positionId: string;
		longExchange: ArbVenue;
		shortExchange: ArbVenue;
		exitInput: ArbExitArbitrationInput;
	}): Promise<{ decisionId: string; decision: ArbExitArbitrationDecision }> {
		const state = await this.getState();
		const decision = arbitrateArbExitPriority(params.exitInput, state.rule);
		if (decision.tier === "tier1_untrusted_state" || decision.tier === "tier2_emergency_derisk") {
			// Auto-freeze M3.2 immediately without mutating M2.2b halt state; Tier 1 resets all 3 M3.2 recovery levels!
			await this.killAutoStrategy({
				operatorId: "auto_exit_arbiter",
				reason: `${decision.tier}:${decision.reasonCodes[0] || decision.action}`,
				systemAuto: true,
				resetAllRecoveryLevels: decision.tier === "tier1_untrusted_state",
			});
		}
		const decisionId = await this.appendDecisionAuditWithExec(this.engine.dbHandle.client, this.nowFn(), {
			decisionKind: "exit_arbitration",
			economicSymbol: params.economicSymbol.toUpperCase(),
			longExchange: params.longExchange,
			shortExchange: params.shortExchange,
			positionId: params.positionId,
			ruleVersion: state.rule.ruleVersion,
			strategyMode: state.strategyMode,
			decisionOutcome: decision.action,
			exitTier: decision.tier,
			reasonCodes: decision.reasonCodes,
			detail: {
				priorityRank: decision.priorityRank,
				blockNewRisk: decision.blockNewRisk,
				aiVetoAllowed: decision.aiVetoAllowed,
				fundingMaskingPrevented: decision.fundingMaskingPrevented,
				summary: decision.summary,
			},
		});
		return { decisionId, decision };
	}

	private async appendDecisionAuditWithExec(
		exec: SqlExec,
		nowMs: number,
		entry: {
			decisionKind: string;
			economicSymbol: string;
			longExchange?: ArbVenue | null;
			shortExchange?: ArbVenue | null;
			positionId?: string | null;
			ruleVersion: string;
			strategyMode: ArbAutoStrategyMode;
			decisionOutcome: string;
			exitTier?: string | null;
			reasonCodes: string[];
			detail: Record<string, unknown>;
		},
	): Promise<string> {
		const decisionId = `adec_${randomUUID().replace(/-/g, "").slice(0, 14)}`;
		await exec.execute({
			sql: `INSERT INTO arb_auto_decisions (
				decision_id, environment, decision_kind, economic_symbol, long_exchange, short_exchange,
				position_id, rule_version, strategy_mode, decision_outcome, exit_tier,
				reason_codes_json, detail_json, created_at
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			args: [
				decisionId,
				this.engine.mode,
				entry.decisionKind,
				entry.economicSymbol,
				entry.longExchange ?? null,
				entry.shortExchange ?? null,
				entry.positionId ?? null,
				entry.ruleVersion,
				entry.strategyMode,
				entry.decisionOutcome,
				entry.exitTier ?? null,
				JSON.stringify(entry.reasonCodes),
				JSON.stringify(entry.detail),
				new Date(nowMs).toISOString(),
			],
		});
		return decisionId;
	}
}
