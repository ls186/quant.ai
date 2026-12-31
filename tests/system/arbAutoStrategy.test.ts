/**
 * Batch 08 (M3.2) Autonomous Arbitrage Strategy & Governance Safety Regression Suite:
 * - Safe defaults: `autoEnabled = false`, `strategyMode = "shadow"`, `autoNewRiskAuthorized = false`, `live` caps = `0`
 * - Frozen rule tamper detection (`frozenHash`), venue/symbol allowlist, delisting block, data staleness/gaps
 * - Discrete asynchronous settlement schedule simulation & worst single-leg upfront funding outflow budget rejection
 * - Separate per-venue margin accounts (NEVER assumed fungible across venues) & strictest `min(rule, runtimeHardCap)`
 * - 6-scenario stress matrix enforcement
 * - Strictly tighten-only AI veto hook (disabled by default; blocks enlargement/loosening; never flips reject -> admit;
 *   never called on Tier 1/2 exits; missing/stale follows conservative policy)
 * - Deterministic 4-Tier Exit Priority Arbiter:
 *   Tier 1 (untrusted/unknown/WS gap) > Tier 2 (ADL/liq/loss/exposure/delisting) > Tier 3 (basis/decay/unrealized price
 *   loss NEVER masked by earned funding!) > Tier 4 (wait or rotate ONLY after old position CLOSED_RECONCILED & released!)
 * - Independent automated principal identity (own scope, finite expiry <= 24h, instant revocation; cannot reuse operator
 *   step-up token or operator plan; cannot access binding_save / confirmRecovery / resolveConflict)
 * - Three independent recovery authorization levels (resume_monitor != allow_manual_derisk != allow_auto_new_risk)
 * - Shadow / out-of-sample holdout evaluator (rejects lookahead / non-monotonic timestamps; never auto-promotes to live)
 * - End-to-end HMAC server & main proxy read-only gate (`/auto/kill` & `/auto/evaluate` allowed, config/principal/recovery 403)
 */

import assert from "node:assert/strict";
import { createClient } from "@libsql/client";
import { createArbProxyRoutes } from "../../src/api/arbProxyRoutes";
import {
	applyTightenOnlyAiVeto,
	type ArbAutoCandidateInput,
	ArbAutoStrategyController,
	arbitrateArbExitPriority,
	buildDefaultFrozenStrategyRule,
	computeDiscreteFundingCashflow,
	computeEffectiveLimits,
	computeFrozenRuleHash,
	computeScenarioStressMatrix,
	evaluateAutoAdmissionDeterministic,
	evaluateStrategyShadowHoldout,
	freezeStrategyRule,
	validateFrozenStrategyRule,
	verifyFrozenRuleIntegrity,
} from "../../src/arbExec/autoStrategy";
import { openIsolatedArbDb } from "../../src/arbExec/db";
import { ArbExecError, ArbExecutionEngine } from "../../src/arbExec/executionEngine";
import { ArbPrivateStreamPool } from "../../src/arbExec/privateStreamPool";
import { createArbExecServerApp } from "../../src/arbExec/server";
import { StepUpAuthService } from "../../src/arbExec/stepUpAuth";
import {
	ARB_CONFIRM_PHRASES,
	type ArbAccountProofInput,
	defaultRiskLimitsForMode,
} from "../../src/arbExec/types";
import type { ArbVenueTransport, VenueProtocolPayload } from "../../src/arbExec/venueAdapters";
import type { SizingAlignInput, VenueContractSpec } from "../../src/services/arbPaper/sizingAligner";

function makeSpec(overrides: Partial<VenueContractSpec> = {}): VenueContractSpec {
	return {
		exchange: "binance",
		baseAsset: "SOL",
		quoteAsset: "USDT",
		linear: true,
		contractId: "SOLUSDT",
		nativeUnit: "base",
		contractSize: "1",
		underlyingScale: "1",
		qtyStep: "1",
		minQty: "1",
		maxQty: "10000",
		minNotionalUsdt: "5",
		priceTick: "0.01",
		ruleVersion: "r1",
		status: "TRADING",
		takerFeeBps: 5,
		maintenanceMarginRate: 0.005,
		maxLeverage: 20,
		riskTierLimitUsdt: 100_000,
		availableBalanceUsdt: 5_000,
		unsettledFundingUsdt: 0,
		leverage: 5,
		...overrides,
	};
}

function makeSizingInput(nowMs: number, targetNotional = "210"): SizingAlignInput {
	return {
		economicSymbol: "SOL",
		longSpec: makeSpec({ exchange: "binance", contractId: "SOLUSDT", qtyStep: "1", minQty: "1" }),
		shortSpec: makeSpec({ exchange: "okx", contractId: "SOL-USDT-SWAP", nativeUnit: "contract", contractSize: "1", qtyStep: "1", minQty: "1" }),
		longAsks: [{ price: "100", qty: "500", qtyUnit: "base" }],
		shortBids: [{ price: "100.1", qty: "500", qtyUnit: "base" }],
		targetNotionalUsdt: targetNotional,
		slippageBps: 20,
		observedAt: nowMs,
	};
}

function makeValidCandidate(nowMs: number, overrides: Partial<ArbAutoCandidateInput> = {}): ArbAutoCandidateInput {
	return {
		economicSymbol: "SOL",
		assetGroup: "L1",
		longExchange: "binance",
		shortExchange: "okx",
		requestedNotionalPerLegUsdt: 210,
		observedAtMs: nowMs,
		continuityMinutes: 60,
		maxObservedDataGapMs: 2_000,
		longContractStatus: "TRADING",
		shortContractStatus: "TRADING",
		delistingRisk: false,
		longDepthUsdt: 100_000,
		shortDepthUsdt: 100_000,
		longSpreadBps: 3,
		shortSpreadBps: 4,
		roundTripFeeBps: 12,
		entryBasisBps: 10,
		// Long pays 0.0001 (1 bps), Short receives 0.0030 (30 bps) -> net +29 bps > fee + spread + min edge
		longFundingRatePerPeriod: 0.0001,
		shortFundingRatePerPeriod: 0.0030,
		longSettlementTimesMs: [nowMs + 8 * 3_600_000],
		shortSettlementTimesMs: [nowMs + 4 * 3_600_000, nowMs + 8 * 3_600_000],
		longAvailableMarginUsdt: 2_000,
		shortAvailableMarginUsdt: 2_000,
		longInitialMarginRequiredUsdt: 60,
		shortInitialMarginRequiredUsdt: 60,
		longCurrentMarginUsagePct: 10,
		shortCurrentMarginUsagePct: 10,
		currentActivePositionsCount: 0,
		currentAssetGroupNotionalUsdt: 0,
		currentDailyLossUsdt: 0,
		longEgressHeadroomPct: 80,
		shortEgressHeadroomPct: 80,
		privateStreamsHealthy: true,
		...overrides,
	};
}

function makeValidTestnetProof(exchange: "binance" | "okx" | "gate", nowMs: number): ArbAccountProofInput {
	const endpoints = {
		binance: "https://demo-fapi.binance.com",
		okx: "https://www.okx.com",
		gate: "https://fx-api-testnet.gateio.ws",
	};
	return {
		exchange,
		network: "testnet",
		accountAlias: `${exchange}-arb-auto`,
		keyFingerprint: `fp_${exchange}_auto_abcdef123456`,
		tradingUid: `uid_${exchange}_auto_77`,
		mainUid: `uid_${exchange}_main_01`,
		marginDomain: `margin_${exchange}_auto_77`,
		endpointUrl: endpoints[exchange],
		isSimulatedHeader: exchange === "okx",
		permissions: {
			futuresTrade: true,
			readOnly: false,
			enableWithdrawals: false,
			enableInternalTransfer: false,
		},
		positionMode: "hedge",
		marginMode: "cross",
		sharesCollateralWithMain: false,
		proofSource: "testnet_endpoint_check",
		credentialGeneration: 1,
		verifiedAt: nowMs,
	};
}

async function testDeterministicAdmissionAsyncFundingStressAndAiVeto() {
	const now = Date.now();

	// 1. Live default rule strictly has ZERO capacity caps & AI veto disabled!
	const liveRule = buildDefaultFrozenStrategyRule("live");
	assert.equal(verifyFrozenRuleIntegrity(liveRule), true);
	assert.equal(liveRule.maxNotionalPerLegUsdt, 0);
	assert.equal(liveRule.maxActivePositions, 0);
	assert.equal(liveRule.maxDailyLossUsdt, 0);
	assert.equal(liveRule.aiVetoEnabled, false);
	const liveEval = evaluateAutoAdmissionDeterministic(liveRule, defaultRiskLimitsForMode("live"), makeValidCandidate(now), now);
	assert.equal(liveEval.admitted, false);
	assert.ok(liveEval.reasonCodes.includes("effective_hard_limits_zero"));

	// 2. Tampered frozen rule hash MUST be rejected immediately
	const rule = buildDefaultFrozenStrategyRule("testnet");
	const runtimeLimits = defaultRiskLimitsForMode("testnet");
	const tampered = { ...rule, minExpectedNetEdgeBps: -100 }; // hash no longer matches!
	assert.equal(verifyFrozenRuleIntegrity(tampered), false);
	const tamperedRes = evaluateAutoAdmissionDeterministic(tampered, runtimeLimits, makeValidCandidate(now), now);
	assert.equal(tamperedRes.admitted, false);
	assert.ok(tamperedRes.reasonCodes.includes("frozen_rule_hash_mismatch"));

	// 3. Valid candidate passes deterministic admission & clamps to min(rule, runtimeHardCap)
	const strictRuntime = { ...runtimeLimits, maxNotionalPerLegUsdt: 180 };
	const okRes = evaluateAutoAdmissionDeterministic(rule, strictRuntime, makeValidCandidate(now, { requestedNotionalPerLegUsdt: 250 }), now);
	assert.equal(okRes.admitted, true);
	assert.equal(okRes.effectiveNotionalPerLegUsdt, 180, "Must take min(strategyCap, runtimeHardCap)!");

	// 4. Asynchronous discrete settlement schedule: even when TOTAL funding is positive (+20 USDT),
	//    an upfront single-leg payment at T+1h (-15 USDT) exceeding `maxUpfrontFundingOutflowUsdt` (10 USDT) MUST reject!
	const asyncCashflow = computeDiscreteFundingCashflow({
		notionalPerLegUsdt: 300,
		longFundingRatePerPeriod: 0.05, // long pays 15 USDT at T+1h
		shortFundingRatePerPeriod: 0.12, // short receives 36 USDT at T+8h
		longSettlementTimesMs: [now + 3_600_000],
		shortSettlementTimesMs: [now + 8 * 3_600_000],
	});
	assert.equal(asyncCashflow.totalNetFundingUsdt, 21);
	assert.equal(asyncCashflow.worstUpfrontOutflowUsdt, 15);
	const upfrontBlocked = evaluateAutoAdmissionDeterministic(
		rule,
		runtimeLimits,
		makeValidCandidate(now, {
			requestedNotionalPerLegUsdt: 300,
			longFundingRatePerPeriod: 0.05,
			shortFundingRatePerPeriod: 0.12,
			longSettlementTimesMs: [now + 3_600_000],
			shortSettlementTimesMs: [now + 8 * 3_600_000],
		}),
		now,
	);
	assert.equal(upfrontBlocked.admitted, false);
	assert.ok(upfrontBlocked.reasonCodes.some((r) => r.startsWith("upfront_funding_outflow_exceeds_budget:")));

	// 5. Separate per-venue margin accounts: HUGE balance on long venue (50,000 USDT) NEVER compensates
	//    insufficient margin on short venue (20 USDT < 60 USDT required)!
	const splitMarginBlocked = evaluateAutoAdmissionDeterministic(
		rule,
		runtimeLimits,
		makeValidCandidate(now, {
			longAvailableMarginUsdt: 50_000,
			shortAvailableMarginUsdt: 20,
			shortInitialMarginRequiredUsdt: 60,
		}),
		now,
	);
	assert.equal(splitMarginBlocked.admitted, false);
	assert.ok(splitMarginBlocked.reasonCodes.includes("short_venue_separate_margin_insufficient"));

	// 6. Delisting risk, non-allowlist symbol, stale data, and stress cap breach all hard-reject
	const delistRes = evaluateAutoAdmissionDeterministic(rule, runtimeLimits, makeValidCandidate(now, { delistingRisk: true, economicSymbol: "MEME" }), now);
	assert.equal(delistRes.admitted, false);
	assert.ok(delistRes.reasonCodes.includes("contract_delisting_risk_blocked"));
	assert.ok(delistRes.reasonCodes.some((r) => r.startsWith("symbol_not_in_allowlist:")));

	const stressMat = computeScenarioStressMatrix({
		notionalPerLegUsdt: 1_000,
		roundTripFeeBps: 15,
		entryBasisBps: 5,
		expectedNetFundingUsdt: 2,
	}, 5);
	assert.equal(stressMat.passed, false);
	assert.equal(stressMat.worstScenarioName, "one_side_disconnect");

	// 7. Strictly Tighten-Only AI Veto Hook:
	const aiRule = freezeStrategyRule({
		...rule,
		aiVetoEnabled: true,
		aiVetoTtlMs: 10_000,
		aiMissingPolicy: "reject_new_risk",
	});
	const cand = makeValidCandidate(now);
	const baseDet = evaluateAutoAdmissionDeterministic(aiRule, runtimeLimits, cand, now);
	assert.equal(baseDet.admitted, true);

	// 7a. AI CANNOT flip deterministic reject -> admit!
	let aiCalledOnReject = false;
	const detRejected = evaluateAutoAdmissionDeterministic(aiRule, runtimeLimits, makeValidCandidate(now, { delistingRisk: true }), now);
	const afterReject = await applyTightenOnlyAiVeto(detRejected, aiRule, cand, async ({ inputHash }) => {
		aiCalledOnReject = true;
		return { modelVersion: "v1", inputHash, evaluatedAtMs: now, decision: "approve", reason: "try_rescue" };
	}, now);
	assert.equal(aiCalledOnReject, false, "AI veto MUST NOT even be called after deterministic rejection!");
	assert.equal(afterReject.admitted, false);

	// 7b. AI attempting to enlarge size (`sizeMultiplier = 1.5`) MUST be blocked (`ai_attempted_loosening_blocked`)!
	const enlargeAttempt = await applyTightenOnlyAiVeto(baseDet, aiRule, cand, async ({ inputHash }) => ({
		modelVersion: "v1",
		inputHash,
		evaluatedAtMs: now,
		decision: "tighten",
		sizeMultiplier: 1.5,
		reason: "upsize_attempt",
	}), now);
	assert.equal(enlargeAttempt.admitted, false);
	assert.equal(enlargeAttempt.aiVetoAudit.appliedDecision, "loosening_blocked");
	assert.ok(enlargeAttempt.reasonCodes.includes("ai_attempted_loosening_blocked"));

	// 7c. AI valid tighten (`sizeMultiplier = 0.5`) shrinks notional safely
	const tightened = await applyTightenOnlyAiVeto(baseDet, aiRule, cand, async ({ inputHash }) => ({
		modelVersion: "v1",
		inputHash,
		evaluatedAtMs: now,
		decision: "tighten",
		sizeMultiplier: 0.5,
		reason: "macro_event_caution",
	}), now);
	assert.equal(tightened.admitted, true);
	assert.equal(tightened.effectiveNotionalPerLegUsdt, Number((baseDet.effectiveNotionalPerLegUsdt * 0.5).toFixed(4)));

	// 7d. AI veto blocks entry
	const vetoed = await applyTightenOnlyAiVeto(baseDet, aiRule, cand, async ({ inputHash }) => ({
		modelVersion: "v1",
		inputHash,
		evaluatedAtMs: now,
		decision: "veto",
		reason: "funding_regime_reversal",
	}), now);
	assert.equal(vetoed.admitted, false);
	assert.equal(vetoed.aiVetoAudit.appliedDecision, "veto");

	// 7e. AI timeout/stale verdict obeys `reject_new_risk` conservative missing policy
	const staleAi = await applyTightenOnlyAiVeto(baseDet, aiRule, cand, async ({ inputHash }) => ({
		modelVersion: "v1",
		inputHash,
		evaluatedAtMs: now - 30_000, // expired TTL!
		decision: "approve",
		reason: "stale",
	}), now);
	assert.equal(staleAi.admitted, false);
	assert.equal(staleAi.aiVetoAudit.appliedDecision, "missing_rejected");
}

function testFourTierExitPriorityArbiter() {
	const rule = buildDefaultFrozenStrategyRule("testnet");
	const healthyBase = {
		positionStatus: "HEDGED_ACTIVE" as const,
		accountIdentityUntrusted: false,
		privateStreamGapOrStale: false,
		riskMetricsStale: false,
		adlOrImbalanced: false,
		hasClearExcessLegToReduce: false,
		longRiskLevel: "normal" as const,
		shortRiskLevel: "normal" as const,
		dailyLossExceeded: false,
		exposureCapExceeded: false,
		delistingRisk: false,
		autoDeRiskFeasible: true,
		unrealizedPricePnlUsdt: 0,
		earnedFundingUsdt: 2,
		estimatedCloseCostUsdt: 0.5,
		basisDivergenceBps: 5,
		expectedNextNetEdgeBps: 15,
		rotationRequested: false,
		oldPositionActiveSlotReleased: false,
	};

	// Tier 1 overrides Tier 2 + Tier 3 + Tier 4 simultaneously!
	const t1 = arbitrateArbExitPriority({
		...healthyBase,
		privateStreamGapOrStale: true,
		adlOrImbalanced: true,
		basisDivergenceBps: 200,
		rotationRequested: true,
	}, rule);
	assert.equal(t1.tier, "tier1_untrusted_state");
	assert.equal(t1.priorityRank, 1);
	assert.equal(t1.action, "freeze_and_reconcile");
	assert.equal(t1.aiVetoAllowed, false);

	// Tier 2 ADL with clear excess leg -> emergency_reduce_excess (overrides Tier 3/4, NO AI veto!)
	const t2Adl = arbitrateArbExitPriority({
		...healthyBase,
		positionStatus: "IMBALANCED",
		adlOrImbalanced: true,
		hasClearExcessLegToReduce: true,
		rotationRequested: true,
	}, rule);
	assert.equal(t2Adl.tier, "tier2_emergency_derisk");
	assert.equal(t2Adl.action, "emergency_reduce_excess");
	assert.equal(t2Adl.aiVetoAllowed, false);

	// Tier 2 infeasible auto de-risk -> escalate_manual_takeover
	const t2Esc = arbitrateArbExitPriority({
		...healthyBase,
		longRiskLevel: "emergency_takeover",
		autoDeRiskFeasible: false,
	}, rule);
	assert.equal(t2Esc.tier, "tier2_emergency_derisk");
	assert.equal(t2Esc.action, "escalate_manual_takeover");

	// Tier 3 CRITICAL INVARIANT: Earned funding (+25 USDT) MUST NEVER mask unrealized price loss (-12 USDT <= -8 USDT limit)!
	const t3NoMask = arbitrateArbExitPriority({
		...healthyBase,
		unrealizedPricePnlUsdt: -12,
		earnedFundingUsdt: 25, // Combined PnL is +12.5 USDT positive, yet price loss breached -8 USDT!
		estimatedCloseCostUsdt: 0.5,
	}, rule);
	assert.equal(t3NoMask.tier, "tier3_routine_exit");
	assert.equal(t3NoMask.action, "routine_close_exit");
	assert.equal(t3NoMask.fundingMaskingPrevented, true);
	assert.ok(t3NoMask.reasonCodes.includes("unrealized_price_loss_breached_funding_mask_forbidden"));

	// Tier 4 Rotation Guard: CANNOT stack quota while old position is still open / active slot unreleased!
	const t4BlockedRotate = arbitrateArbExitPriority({
		...healthyBase,
		rotationRequested: true,
		oldPositionActiveSlotReleased: false,
	}, rule);
	assert.equal(t4BlockedRotate.tier, "tier4_wait_or_rotate");
	assert.equal(t4BlockedRotate.action, "hold_wait_release_before_rotate");
	assert.equal(t4BlockedRotate.blockNewRisk, true);

	// Tier 4 Rotation allowed ONLY after CLOSED_RECONCILED + active slot released
	const t4AllowedRotate = arbitrateArbExitPriority({
		...healthyBase,
		positionStatus: "CLOSED_RECONCILED",
		rotationRequested: true,
		oldPositionActiveSlotReleased: true,
	}, rule);
	assert.equal(t4AllowedRotate.tier, "tier4_wait_or_rotate");
	assert.equal(t4AllowedRotate.action, "eligible_for_independent_recheck");
	assert.equal(t4AllowedRotate.blockNewRisk, false);
}

function testShadowHoldoutEvaluator() {
	const baseTs = Date.now() - 10 * 3_600_000;
	const rule = buildDefaultFrozenStrategyRule("testnet");
	const limits = defaultRiskLimitsForMode("testnet");
	const splitTs = baseTs + 4 * 3_600_000;

	const samples = [0, 1, 2, 4, 5, 6, 7].map((h, idx) => {
		const ts = baseTs + h * 3_600_000;
		return {
			sampleId: `s_${idx}`,
			timestampMs: ts,
			candidate: makeValidCandidate(ts, { observedAtMs: ts - 1_000 }),
			realizedPostEntryNetPnlUsdt: idx === 1 ? -1.5 : 3.2,
			realizedFundingUsdt: 4.0,
			realizedFeeAndSlippageUsdt: 0.8,
		};
	});

	const report = evaluateStrategyShadowHoldout({
		rule,
		runtimeLimits: limits,
		holdoutSplitAtMs: splitTs,
		samples,
		minHoldoutAdmittedSamples: 3,
	});
	assert.equal(report.inSample.admittedCount, 3);
	assert.equal(report.holdout.admittedCount, 4);
	assert.equal(report.promotionEligible, true);
	assert.equal(report.requiresIndependentSecurityReview, true);
	assert.equal(report.autoPromotedToLive, false, "Shadow report MUST NEVER auto-promote to live!");

	// Lookahead contamination (`observedAtMs > timestampMs`) MUST throw 422!
	assert.throws(
		() => evaluateStrategyShadowHoldout({
			rule,
			runtimeLimits: limits,
			holdoutSplitAtMs: splitTs,
			samples: [{
				sampleId: "lookahead",
				timestampMs: baseTs,
				candidate: makeValidCandidate(baseTs, { observedAtMs: baseTs + 5_000 }),
				realizedPostEntryNetPnlUsdt: 10,
				realizedFundingUsdt: 10,
				realizedFeeAndSlippageUsdt: 0,
			}],
		}),
		(err: unknown) => err instanceof ArbExecError && err.status === 422 && err.code === "shadow_lookahead_detected",
	);
}

async function testGovernancePrincipalsMultiLevelRecoveryAndProxy() {
	let clock = Date.now();
	const dbHandle = await openIsolatedArbDb({ environment: "testnet", filePath: ":memory:", lockTtlMs: 3_600_000, nowMs: () => clock });
	const mainDb = createClient({ url: ":memory:" });
	const stepUp = new StepUpAuthService({ adminPassword: "ArbSuperSecret2026!", nowMs: () => clock });
	const streamPool = new ArbPrivateStreamPool(() => clock);
	const ipcSecret = "m32-ipc-secret-at-least-32-chars-ok!";
	const dispatchedPayloads: VenueProtocolPayload[] = [];

	const transport: ArbVenueTransport = {
		async submitOrder(payload) {
			dispatchedPayloads.push(payload);
			return {
				kind: "ACKED_OR_FILLED",
				exchangeOrderId: `auto_ord_${payload.exchange}_${dispatchedPayloads.length}`,
				status: "FILLED",
				filledBaseQty: payload.body.quantity ? String(payload.body.quantity) : String(payload.body.sz ?? "2"),
				avgFillPrice: "100",
				feeUsdt: 0.1,
				fills: [{
					exchangeFillId: `auto_fill_${payload.exchange}_${dispatchedPayloads.length}`,
					fillBaseQty: payload.body.quantity ? String(payload.body.quantity) : String(payload.body.sz ?? "2"),
					fillPrice: "100",
					feeUsdt: 0.1,
					fillTimeMs: clock,
				}],
			};
		},
		async queryOrder() {
			return { kind: "FOUND", status: "FILLED", filledBaseQty: "2" };
		},
		async cancelOrder() {
			return { accepted: true };
		},
		async fetchAccountSnapshot(params) {
			return {
				exchange: params.exchange,
				network: params.network,
				observedAt: clock,
				positions: [],
				openOrderIds: [],
				openConditionalOrderIds: [],
				riskMetrics: {
					availableBalanceUsdt: 5000,
					equityUsdt: 5000,
					maintenanceMarginUsdt: 10,
					rawMarginMetric: params.exchange === "okx" ? 5.0 : 10,
					rawMarginMetricName: params.exchange === "okx" ? "mgnRatio" : "marginRatioPct",
					rawDirection: params.exchange === "okx" ? "lower_is_riskier" : "higher_is_riskier",
				},
			};
		},
		async fetchFundingBills() {
			return [];
		},
	};

	const engine = new ArbExecutionEngine({
		db: dbHandle,
		mode: "testnet",
		transport,
		stepUpAuth: stepUp,
		streamPool,
		nowMs: () => clock,
	});
	const controller = new ArbAutoStrategyController({
		engine,
		principalSigningSecret: "high-entropy-test-principal-signing-secret-64chars-ok!!",
		nowMs: () => clock,
	});

	const tok = (action: Parameters<typeof stepUp.issueStepUpToken>[0]["action"], targetScope = "*") =>
		stepUp.issueStepUpToken({ password: "ArbSuperSecret2026!", operatorId: "admin", action, targetScope }).token;

	// 1. Default state is strictly disabled (`autoEnabled=false`, `strategyMode="shadow"`, ALL 3 recovery auth levels false!)
	const initSt = await controller.getState();
	assert.equal(initSt.autoEnabled, false);
	assert.equal(initSt.strategyMode, "shadow");
	assert.equal(initSt.recoveryAuth.monitorAuthorized, false);
	assert.equal(initSt.recoveryAuth.manualDeriskAuthorized, false);
	assert.equal(initSt.recoveryAuth.autoNewRiskAuthorized, false);

	// 1b. P1-2: Cannot skip Level A to authorize Level B!
	await assert.rejects(
		() => controller.authorizeRecoveryLevel({
			operatorId: "admin",
			level: "allow_manual_derisk",
			stepUpToken: tok("auto_recovery_manual_derisk"),
			confirmPhrase: ARB_CONFIRM_PHRASES.auto_recovery_manual_derisk,
		}),
		(err: unknown) => err instanceof ArbExecError && err.code === "prior_recovery_levels_required",
	);

	// 2. Bind isolated accounts & reconcile streams on M2.2b (via operator step-up, NEVER via M3.2!)
	const bnBind = await engine.saveAccountBinding({
		operatorId: "admin",
		stepUpToken: tok("binding_save", "binance"),
		confirmPhrase: ARB_CONFIRM_PHRASES.binding_save,
		proof: makeValidTestnetProof("binance", clock),
	});
	const okxBind = await engine.saveAccountBinding({
		operatorId: "admin",
		stepUpToken: tok("binding_save", "okx"),
		confirmPhrase: ARB_CONFIRM_PHRASES.binding_save,
		proof: makeValidTestnetProof("okx", clock),
	});
	streamPool.markConnected(bnBind.record.identityKey, true);
	streamPool.markConnected(okxBind.record.identityKey, true);
	streamPool.confirmRestReconciled(bnBind.record.identityKey);
	streamPool.confirmRestReconciled(okxBind.record.identityKey);

	// 3. In default shadow mode, `evaluateAndMaybeOpen` records audit but NEVER dispatches orders!
	const shadowAttempt = await controller.evaluateAndMaybeOpen({
		candidate: makeValidCandidate(clock, { sizingInput: makeSizingInput(clock) }),
	});
	assert.equal(shadowAttempt.evaluation.admitted, true);
	assert.equal(shadowAttempt.dispatched, false);
	assert.equal(dispatchedPayloads.length, 0);

	// 4. Authorize Level A + Level B first, then verify CANNOT authorize Level C BEFORE issuing a matching `open` principal!
	await controller.authorizeRecoveryLevel({
		operatorId: "admin",
		level: "resume_monitor",
		stepUpToken: tok("auto_recovery_monitor"),
		confirmPhrase: ARB_CONFIRM_PHRASES.auto_recovery_monitor,
	});
	await controller.authorizeRecoveryLevel({
		operatorId: "admin",
		level: "allow_manual_derisk",
		stepUpToken: tok("auto_recovery_manual_derisk"),
		confirmPhrase: ARB_CONFIRM_PHRASES.auto_recovery_manual_derisk,
	});
	await assert.rejects(
		() => controller.authorizeRecoveryLevel({
			operatorId: "admin",
			level: "allow_auto_new_risk",
			stepUpToken: tok("auto_recovery_new_risk"),
			confirmPhrase: ARB_CONFIRM_PHRASES.auto_recovery_new_risk,
		}),
		(err: unknown) => err instanceof ArbExecError && err.code === "no_active_auto_principal",
	);

	// 5. Issue independent automated principal (finite TTL, scoped to SOL & binance/okx)
	const issued = await controller.issuePrincipal({
		operatorId: "admin",
		stepUpToken: tok("auto_principal_issue", initSt.rule.ruleVersion),
		confirmPhrase: ARB_CONFIRM_PHRASES.auto_principal_issue,
		allowedActions: ["open", "reduce", "close"],
		allowedSymbols: ["SOL"],
		allowedExchanges: ["binance", "okx"],
		ttlMs: 3_600_000,
	});
	assert.ok(issued.principal.principalId.startsWith("ap_"));

	// 6. Cannot enable `active` mode BEFORE Level C recovery authorization!
	await assert.rejects(
		() => controller.updateConfig({
			operatorId: "admin",
			stepUpToken: tok("auto_config", initSt.rule.ruleVersion),
			confirmPhrase: ARB_CONFIRM_PHRASES.auto_config,
			autoEnabled: true,
			strategyMode: "active",
		}),
		(err: unknown) => err instanceof ArbExecError && err.code === "auto_new_risk_not_authorized",
	);

	// 7. Complete Level C recovery authorization
	const lvlC = await controller.authorizeRecoveryLevel({
		operatorId: "admin",
		level: "allow_auto_new_risk",
		stepUpToken: tok("auto_recovery_new_risk"),
		confirmPhrase: ARB_CONFIRM_PHRASES.auto_recovery_new_risk,
	});
	assert.equal(lvlC.recoveryAuth.autoNewRiskAuthorized, true);

	// 8. Enable active mode & dispatch via independent automated principal (NEVER reuses operator stepUpToken!)
	await controller.updateConfig({
		operatorId: "admin",
		stepUpToken: tok("auto_config", initSt.rule.ruleVersion),
		confirmPhrase: ARB_CONFIRM_PHRASES.auto_config,
		autoEnabled: true,
		strategyMode: "active",
	});

	// 8a. Automated principal CANNOT consume an operator-created plan!
	const operatorPlan = await engine.createExecutionPlan({
		operatorId: issued.principal.principalId,
		role: "operator",
		sizingInput: makeSizingInput(clock),
	});
	await assert.rejects(
		() => engine.submitOpenPosition({
			operatorId: issued.principal.principalId,
			idempotencyKey: "idem_cross_role_bad",
			planToken: operatorPlan.planToken,
			autoPrincipalToken: issued.principalToken,
		}),
		(err: unknown) => err instanceof ArbExecError && err.code === "auto_cannot_consume_operator_plan",
	);

	// 8b. Valid automated dispatch executes cleanly through M2.2b state machine!
	const autoOpen = await controller.evaluateAndMaybeOpen({
		candidate: makeValidCandidate(clock, { sizingInput: makeSizingInput(clock, "210") }),
		principalId: issued.principal.principalId,
		principalToken: issued.principalToken,
		idempotencyKey: "idem_auto_open_ok_1",
	});
	assert.equal(autoOpen.dispatched, true);
	assert.equal(autoOpen.executionResult?.positionStatus, "HEDGED_ACTIVE");
	assert.equal(dispatchedPayloads.length, 2);

	// 9. Revoking last active automated principal IMMEDIATELY blocks subsequent actions AND auto-reverts to shadow (P2-3)!
	const revRes = await controller.revokePrincipal({
		operatorId: "admin",
		principalId: issued.principal.principalId,
		stepUpToken: tok("auto_principal_revoke", issued.principal.principalId),
		confirmPhrase: ARB_CONFIRM_PHRASES.auto_principal_revoke,
	});
	assert.equal(revRes.revertedToShadow, true);
	const stAfterRev = await controller.getState();
	assert.equal(stAfterRev.autoEnabled, false);
	assert.equal(stAfterRev.strategyMode, "shadow");
	assert.equal(stAfterRev.recoveryAuth.autoNewRiskAuthorized, false);
	assert.equal(stAfterRev.frozenReason, "no_active_auto_principal");
	await assert.rejects(
		() => engine.submitClosePosition({
			operatorId: issued.principal.principalId,
			idempotencyKey: "idem_auto_close_revoked",
			positionId: autoOpen.executionResult!.positionId,
			autoPrincipalToken: issued.principalToken,
			longCloseLimitPrice: "99.0",
			shortCloseLimitPrice: "101.0",
		}),
		(err: unknown) => err instanceof ArbExecError && err.code === "auto_principal_revoked",
	);

	// 10. Tier 2 exit arbitration auto-freezes M3.2 without touching M2.2b halt state directly!
	const exitRes = await controller.evaluateAndRecordExit({
		economicSymbol: "SOL",
		positionId: autoOpen.executionResult!.positionId,
		longExchange: "binance",
		shortExchange: "okx",
		exitInput: {
			positionStatus: "IMBALANCED",
			accountIdentityUntrusted: false,
			privateStreamGapOrStale: false,
			riskMetricsStale: false,
			adlOrImbalanced: true,
			hasClearExcessLegToReduce: true,
			longRiskLevel: "normal",
			shortRiskLevel: "normal",
			dailyLossExceeded: false,
			exposureCapExceeded: false,
			delistingRisk: false,
			autoDeRiskFeasible: true,
			unrealizedPricePnlUsdt: 0,
			earnedFundingUsdt: 1,
			estimatedCloseCostUsdt: 0.2,
			basisDivergenceBps: 5,
			expectedNextNetEdgeBps: 10,
			rotationRequested: false,
			oldPositionActiveSlotReleased: false,
		},
	});
	assert.equal(exitRes.decision.tier, "tier2_emergency_derisk");
	const stAfterExit = await controller.getState();
	assert.equal(stAfterExit.autoEnabled, false);
	assert.equal(stAfterExit.recoveryAuth.autoNewRiskAuthorized, false);
	assert.equal((await engine.getHaltState()).halted, false, "M3.2 freeze must NOT mutate M2.2b halt ledger unexpectedly!");

	// 11. Immutability trigger on `arb_auto_decisions`: UPDATE & DELETE MUST abort!
	await assert.rejects(
		() => dbHandle.client.execute("DELETE FROM arb_auto_decisions"),
		/immutable_audit_ledger/,
	);

	// 12. End-to-end HMAC server + main proxy readonly & offline gates
	const execApp = createArbExecServerApp({ engine, autoController: controller, ipcSecret, nowMs: () => clock });
	const roProxy = createArbProxyRoutes(() => undefined, {
		ipcSecret,
		directHandler: (req) => execApp.fetch(req),
		resolveActor: () => "admin",
		isConfigReadOnly: () => true,
	});
	// Readonly allows GET /auto/status, GET /auto/decisions, POST /auto/evaluate, emergency POST /auto/kill + step-up auto_kill
	assert.equal((await roProxy.request("/api/arb/auto/status")).status, 200);
	assert.equal((await roProxy.request("/api/arb/auto/decisions")).status, 200);
	assert.equal((await roProxy.request("/api/arb/auto/evaluate", {
		method: "POST",
		body: JSON.stringify({ candidate: makeValidCandidate(clock) }),
	})).status, 200);
	assert.equal((await roProxy.request("/api/arb/auth/step-up", {
		method: "POST",
		body: JSON.stringify({ action: "auto_kill", targetScope: "*", password: "ArbSuperSecret2026!" }),
	})).status, 200);
	// Readonly BLOCKS /auto/config, /auto/principal/issue, /auto/principal/revoke, /auto/recovery/authorize, /auto/shadow-simulate
	assert.equal((await roProxy.request("/api/arb/auto/config", { method: "POST", body: "{}" })).status, 403);
	assert.equal((await roProxy.request("/api/arb/auto/principal/issue", { method: "POST", body: "{}" })).status, 403);
	assert.equal((await roProxy.request("/api/arb/auto/principal/revoke", { method: "POST", body: "{}" })).status, 403);
	assert.equal((await roProxy.request("/api/arb/auto/recovery/authorize", { method: "POST", body: "{}" })).status, 403);
	assert.equal((await roProxy.request("/api/arb/auto/shadow-simulate", { method: "POST", body: "{}" })).status, 403);

	// Offline proxy returns safe disabled auto status
	const offProxy = createArbProxyRoutes(() => undefined);
	const offAuto = await offProxy.request("/api/arb/auto/status");
	assert.equal(offAuto.status, 200);
	const offAutoJson = (await offAuto.json()) as { data: { autoEnabled: boolean; strategyMode: string; effectiveLimits: { maxNotionalPerLegUsdt: number } } };
	assert.equal(offAutoJson.data.autoEnabled, false);
	assert.equal(offAutoJson.data.strategyMode, "off");
	assert.equal(offAutoJson.data.effectiveLimits.maxNotionalPerLegUsdt, 0);

	// Main trading DB untouched (0 tables!)
	const mainTables = await mainDb.execute("SELECT name FROM sqlite_master WHERE type='table'");
	assert.equal(mainTables.rows.length, 0);

	await dbHandle.close();
}

/**
 * Adversarial remediation tests covering Batch 08 Round 1 Audit (P0-1 through P0-5, P1-1 through P1-4, P2-3).
 */
async function testBatch08AuditHardening() {
	let clock = Date.now();
	const baseRule = buildDefaultFrozenStrategyRule("testnet");
	const runtimeLimits = defaultRiskLimitsForMode("testnet");

	// P0-1: Omitted fields in rule JSON (even with matching hash over truncated JSON!) MUST fail integrity & yield 0 effective limits!
	const truncated = { ...baseRule } as Record<string, unknown>;
	delete truncated.maxNotionalPerLegUsdt;
	truncated.frozenHash = computeFrozenRuleHash(truncated as never);
	assert.equal(verifyFrozenRuleIntegrity(truncated as never), false);
	const truncLimits = computeEffectiveLimits(truncated as never, defaultRiskLimitsForMode("live"));
	assert.equal(truncLimits.maxNotionalPerLegUsdt, 0, "Omitted rule cap MUST fail-closed to 0 (NEVER NaN)!");

	// P0-2: Negative spread/fee/asset-group notional & NaN funding rate MUST be hard-rejected (zero fail-open!)
	const negFeeRes = evaluateAutoAdmissionDeterministic(
		baseRule,
		runtimeLimits,
		makeValidCandidate(clock, { roundTripFeeBps: -50, longSpreadBps: -10, currentAssetGroupNotionalUsdt: -999_999 }),
		clock,
	);
	assert.equal(negFeeRes.admitted, false);
	assert.ok(negFeeRes.reasonCodes.includes("round_trip_fee_exceeds_cap"));

	const nanRateRes = evaluateAutoAdmissionDeterministic(
		baseRule,
		runtimeLimits,
		makeValidCandidate(clock, { longFundingRatePerPeriod: Number.NaN }),
		clock,
	);
	assert.equal(nanRateRes.admitted, false);
	assert.ok(nanRateRes.reasonCodes.includes("invalid_funding_rate_input"));

	// P0-2: Exit arbiter fail-closes to Tier 1 on unknown risk enum or NaN unrealized PnL!
	const badExit = arbitrateArbExitPriority({
		positionStatus: "HEDGED_ACTIVE",
		accountIdentityUntrusted: false,
		privateStreamGapOrStale: false,
		riskMetricsStale: false,
		adlOrImbalanced: false,
		hasClearExcessLegToReduce: false,
		longRiskLevel: "invalid_enum" as never,
		shortRiskLevel: "normal",
		dailyLossExceeded: false,
		exposureCapExceeded: false,
		delistingRisk: false,
		autoDeRiskFeasible: true,
		unrealizedPricePnlUsdt: Number.NaN,
		earnedFundingUsdt: 10,
		estimatedCloseCostUsdt: 0.2,
		basisDivergenceBps: 5,
		expectedNextNetEdgeBps: 10,
		rotationRequested: false,
		oldPositionActiveSlotReleased: false,
	}, baseRule);
	assert.equal(badExit.tier, "tier1_untrusted_state");
	assert.equal(badExit.action, "freeze_and_reconcile");

	// P0-3: Per-venue isolated funding cashflow — OKX T+4h inflow (+50) NEVER offsets Binance T+8h outflow (-50)!
	const isoCf = computeDiscreteFundingCashflow({
		notionalPerLegUsdt: 500,
		longFundingRatePerPeriod: 0.10, // Long venue pays -50 USDT at T+8h
		shortFundingRatePerPeriod: 0.10, // Short venue receives +50 USDT at T+4h
		longSettlementTimesMs: [clock + 8 * 3_600_000],
		shortSettlementTimesMs: [clock + 4 * 3_600_000],
	});
	assert.equal(isoCf.totalNetFundingUsdt, 0);
	assert.equal(isoCf.worstLongVenueOutflowUsdt, 50, "Long venue outflow MUST be tracked independently of short venue inflow!");
	assert.equal(isoCf.worstUpfrontOutflowUsdt, 50);

	// P1-1: AI Veto unknown decision enum & timeout MUST fail-closed under `reject_new_risk`!
	const aiRule = freezeStrategyRule({ ...baseRule, aiVetoEnabled: true, aiVetoTtlMs: 80, aiMissingPolicy: "reject_new_risk" });
	const detOk = evaluateAutoAdmissionDeterministic(aiRule, runtimeLimits, makeValidCandidate(clock), clock);
	assert.equal(detOk.admitted, true);
	const unkAi = await applyTightenOnlyAiVeto(detOk, aiRule, makeValidCandidate(clock), async ({ inputHash }) => ({
		modelVersion: "v1",
		inputHash,
		evaluatedAtMs: clock,
		decision: "enlarge" as never,
		reason: "unknown_decision",
	}), clock);
	assert.equal(unkAi.admitted, false);
	assert.equal(unkAi.aiVetoAudit.appliedDecision, "missing_rejected");

	const timeoutAi = await applyTightenOnlyAiVeto(detOk, aiRule, makeValidCandidate(clock), async ({ inputHash }) => {
		await new Promise((r) => setTimeout(r, 200));
		return { modelVersion: "v1", inputHash, evaluatedAtMs: clock, decision: "approve", reason: "too_slow" };
	}, clock);
	assert.equal(timeoutAi.admitted, false);
	assert.equal(timeoutAi.aiVetoAudit.appliedDecision, "missing_rejected");

	// P0-5, P1-3, P0-1/P0-2 HTTP 400 (never 500) & P0-4 strategy-cap enforcement in M2.2b tx:
	const dbNoSec = await openIsolatedArbDb({ environment: "testnet", filePath: ":memory:", lockTtlMs: 3_600_000, nowMs: () => clock });
	const stepUp = new StepUpAuthService({ adminPassword: "ArbSuperSecret2026!", nowMs: () => clock });
	const streamPool = new ArbPrivateStreamPool(() => clock);
	const noopTransport: ArbVenueTransport = {
		async submitOrder() { return { kind: "REJECTED_EXPLICIT", reason: "noop" }; },
		async queryOrder() { return { kind: "NOT_FOUND" }; },
		async cancelOrder() { return { accepted: true }; },
		async fetchAccountSnapshot(p) {
			return {
				exchange: p.exchange,
				network: p.network,
				observedAt: clock,
				positions: [],
				openOrderIds: [],
				openConditionalOrderIds: [],
				riskMetrics: { availableBalanceUsdt: 5000, equityUsdt: 5000, maintenanceMarginUsdt: 1, rawMarginMetric: 5, rawMarginMetricName: "mgnRatio", rawDirection: "lower_is_riskier" },
			};
		},
		async fetchFundingBills() { return []; },
	};
	const engNoSec = new ArbExecutionEngine({ db: dbNoSec, mode: "testnet", transport: noopTransport, stepUpAuth: stepUp, streamPool, nowMs: () => clock });
	// Without ARB_AUTO_PRINCIPAL_SECRET, issuing a principal MUST fail-closed with 503 (never derive from public instanceId!)
	const origEnvSec = process.env.ARB_AUTO_PRINCIPAL_SECRET;
	delete process.env.ARB_AUTO_PRINCIPAL_SECRET;
	const ctrlNoSec = new ArbAutoStrategyController({ engine: engNoSec, nowMs: () => clock });
	if (origEnvSec !== undefined) process.env.ARB_AUTO_PRINCIPAL_SECRET = origEnvSec;
	const tok = (action: Parameters<typeof stepUp.issueStepUpToken>[0]["action"], targetScope = "*") =>
		stepUp.issueStepUpToken({ password: "ArbSuperSecret2026!", operatorId: "admin", action, targetScope }).token;
	await assert.rejects(
		() => ctrlNoSec.issuePrincipal({
			operatorId: "admin",
			stepUpToken: tok("auto_principal_issue", baseRule.ruleVersion),
			confirmPhrase: ARB_CONFIRM_PHRASES.auto_principal_issue,
			allowedActions: ["open"],
			allowedSymbols: ["SOL"],
			allowedExchanges: ["binance", "okx"],
		}),
		(err: unknown) => err instanceof ArbExecError && err.status === 503 && err.code === "auto_principal_secret_not_configured",
	);

	// Malformed HTTP requests to /auto/config, /auto/evaluate, /auto/shadow-simulate, /auto/principal/issue -> 400 (NEVER 500!)
	const ipcSecret = "adv-m32-ipc-secret-32-chars-minimum!";
	const app = createArbExecServerApp({ engine: engNoSec, autoController: ctrlNoSec, ipcSecret, nowMs: () => clock });
	const rwProxy = createArbProxyRoutes(() => undefined, {
		ipcSecret,
		directHandler: (req) => app.fetch(req),
		resolveActor: () => "admin",
		isConfigReadOnly: () => false,
	});
	assert.equal((await rwProxy.request("/api/arb/auto/config", { method: "POST", body: JSON.stringify({ rule: {} }) })).status, 400);
	assert.equal((await rwProxy.request("/api/arb/auto/evaluate", { method: "POST", body: JSON.stringify({ candidate: {} }) })).status, 400);
	assert.equal((await rwProxy.request("/api/arb/auto/shadow-simulate", {
		method: "POST",
		body: JSON.stringify({ holdoutSplitAtMs: clock, samples: [{}], minHoldoutAdmittedSamples: "abc" }),
	})).status, 400);
	assert.equal((await rwProxy.request("/api/arb/auto/principal/issue", {
		method: "POST",
		body: JSON.stringify({ allowedActions: ["open"], allowedSymbols: ["*"], allowedExchanges: ["binance", "okx"], ttlMs: "abc" }),
	})).status, 400);

	// P0-4 & P1-3: Rule cap stricter than runtime hard cap (`rule.maxActivePositions=1 < runtime=3`) enforced INSIDE M2.2b atomic tx;
	// sizingInput mismatch fails cleanly AND still records immutable decision audit; wildcard/non-subset principal rejected before step-up consume!
	const dbCap = await openIsolatedArbDb({ environment: "testnet", filePath: ":memory:", lockTtlMs: 3_600_000, nowMs: () => clock });
	const spCap = new ArbPrivateStreamPool(() => clock);
	const fillTransport: ArbVenueTransport = {
		...noopTransport,
		async submitOrder(payload) {
			return {
				kind: "ACKED_OR_FILLED",
				exchangeOrderId: `cap_${payload.exchange}_${Math.random().toString(36).slice(2, 6)}`,
				status: "FILLED",
				filledBaseQty: "2",
				avgFillPrice: "100",
				feeUsdt: 0.1,
				fills: [{ exchangeFillId: `cap_f_${payload.exchange}_${Math.random().toString(36).slice(2, 6)}`, fillBaseQty: "2", fillPrice: "100", feeUsdt: 0.1, fillTimeMs: clock }],
			};
		},
	};
	const engCap = new ArbExecutionEngine({
		db: dbCap,
		mode: "testnet",
		transport: fillTransport,
		stepUpAuth: stepUp,
		streamPool: spCap,
		riskLimits: { maxActivePositions: 3, maxNotionalPerLegUsdt: 500, maxDailyLossUsdt: 100 },
		nowMs: () => clock,
	});
	const strictRule = freezeStrategyRule({ ...baseRule, ruleVersion: "arb_auto_strict_v1", maxActivePositions: 1, maxNotionalPerLegUsdt: 220 });
	const ctrlCap = new ArbAutoStrategyController({
		engine: engCap,
		principalSigningSecret: "high-entropy-cap-test-signing-secret-64-chars-ok!!",
		initialRule: strictRule,
		nowMs: () => clock,
	});
	const bnB = await engCap.saveAccountBinding({ operatorId: "admin", stepUpToken: tok("binding_save", "binance"), confirmPhrase: ARB_CONFIRM_PHRASES.binding_save, proof: makeValidTestnetProof("binance", clock) });
	const okxB = await engCap.saveAccountBinding({ operatorId: "admin", stepUpToken: tok("binding_save", "okx"), confirmPhrase: ARB_CONFIRM_PHRASES.binding_save, proof: makeValidTestnetProof("okx", clock) });
	spCap.markConnected(bnB.record.identityKey, true);
	spCap.markConnected(okxB.record.identityKey, true);
	spCap.confirmRestReconciled(bnB.record.identityKey);
	spCap.confirmRestReconciled(okxB.record.identityKey);

	// P1-3: Non-subset symbol rejected BEFORE consuming stepUpToken
	const unspentIssTok = tok("auto_principal_issue", strictRule.ruleVersion);
	await assert.rejects(
		() => ctrlCap.issuePrincipal({
			operatorId: "admin",
			stepUpToken: unspentIssTok,
			confirmPhrase: ARB_CONFIRM_PHRASES.auto_principal_issue,
			allowedActions: ["open"],
			allowedSymbols: ["DOGE"],
			allowedExchanges: ["binance", "okx"],
		}),
		(err: unknown) => err instanceof ArbExecError && err.code === "principal_symbols_exceed_rule_allowlist",
	);
	// Same token is still valid because validation failed BEFORE consuming it!
	const issCap = await ctrlCap.issuePrincipal({
		operatorId: "admin",
		stepUpToken: unspentIssTok,
		confirmPhrase: ARB_CONFIRM_PHRASES.auto_principal_issue,
		allowedActions: ["open", "reduce", "close"],
		allowedSymbols: ["SOL", "ETH"],
		allowedExchanges: ["binance", "okx"],
		ttlMs: 3_600_000,
	});
	await ctrlCap.authorizeRecoveryLevel({ operatorId: "admin", level: "resume_monitor", stepUpToken: tok("auto_recovery_monitor"), confirmPhrase: ARB_CONFIRM_PHRASES.auto_recovery_monitor });
	await ctrlCap.authorizeRecoveryLevel({ operatorId: "admin", level: "allow_manual_derisk", stepUpToken: tok("auto_recovery_manual_derisk"), confirmPhrase: ARB_CONFIRM_PHRASES.auto_recovery_manual_derisk });
	await ctrlCap.authorizeRecoveryLevel({ operatorId: "admin", level: "allow_auto_new_risk", stepUpToken: tok("auto_recovery_new_risk"), confirmPhrase: ARB_CONFIRM_PHRASES.auto_recovery_new_risk });
	await ctrlCap.updateConfig({ operatorId: "admin", stepUpToken: tok("auto_config", strictRule.ruleVersion), confirmPhrase: ARB_CONFIRM_PHRASES.auto_config, autoEnabled: true, strategyMode: "active" });

	// sizingInput symbol mismatch rejected AND failure audit persisted!
	const badSizing = makeSizingInput(clock, "210");
	badSizing.economicSymbol = "ETH";
	const decBeforeMismatch = (await ctrlCap.listDecisions()).length;
	await assert.rejects(
		() => ctrlCap.evaluateAndMaybeOpen({
			candidate: makeValidCandidate(clock, { economicSymbol: "SOL", sizingInput: badSizing }),
			principalId: issCap.principal.principalId,
			principalToken: issCap.principalToken,
		}),
		(err: unknown) => err instanceof ArbExecError && err.code === "sizing_candidate_mismatch",
	);
	assert.equal((await ctrlCap.listDecisions()).length, decBeforeMismatch + 1, "Failed dispatch MUST still persist immutable audit!");

	// Open 1 SOL position (fills rule.maxActivePositions = 1 while runtime.maxActivePositions = 3!)
	await ctrlCap.evaluateAndMaybeOpen({
		candidate: makeValidCandidate(clock, { economicSymbol: "SOL", sizingInput: makeSizingInput(clock, "210") }),
		principalId: issCap.principal.principalId,
		principalToken: issCap.principalToken,
	});
	// Direct bypass attempt for 2nd symbol (ETH) via `submitOpenPosition` MUST be blocked by `verifyPrincipalInTx` (`effective_max_active_positions_reached`)!
	const ethSizing = makeSizingInput(clock, "210");
	ethSizing.economicSymbol = "ETH";
	ethSizing.longSpec = makeSpec({ exchange: "binance", baseAsset: "ETH", contractId: "ETHUSDT" });
	ethSizing.shortSpec = makeSpec({ exchange: "okx", baseAsset: "ETH", contractId: "ETH-USDT-SWAP", nativeUnit: "contract" });
	const ethPlan = await engCap.createExecutionPlan({ operatorId: issCap.principal.principalId, role: "auto_strategy", sizingInput: ethSizing });
	await assert.rejects(
		() => engCap.submitOpenPosition({
			operatorId: issCap.principal.principalId,
			idempotencyKey: "idem_bypass_rule_cap_2",
			planToken: ethPlan.planToken,
			autoPrincipalToken: issCap.principalToken,
		}),
		(err: unknown) => err instanceof ArbExecError && err.status === 409 && err.code === "effective_max_active_positions_reached",
	);

	// P0-R2-1 & P2-R2-1 regression checks:
	// (a) Duplicate venues in allowedExchanges MUST be rejected by validateFrozenStrategyRule!
	const dupVenueCheck = validateFrozenStrategyRule({ ...baseRule, allowedExchanges: ["binance", "binance"] });
	assert.equal(dupVenueCheck.ok, false, "Duplicate venues in allowedExchanges MUST be rejected!");

	// (b) When M2.2b triggers HALT_TRIGGERED, BOTH authorizeRecoveryLevel("allow_auto_new_risk")
	//     AND updateConfig({ autoEnabled: true, strategyMode: "active" }) MUST fail-closed with 409 base_engine_halted!
	const dbHalt = await openIsolatedArbDb({ environment: "testnet", filePath: ":memory:", lockTtlMs: 3_600_000, nowMs: () => clock });
	const spHalt = new ArbPrivateStreamPool(() => clock);
	const engHalt = new ArbExecutionEngine({
		db: dbHalt,
		mode: "testnet",
		transport: noopTransport,
		stepUpAuth: stepUp,
		streamPool: spHalt,
		riskLimits: { maxActivePositions: 2, maxNotionalPerLegUsdt: 500, maxDailyLossUsdt: 100 },
		nowMs: () => clock,
	});
	const haltRule = freezeStrategyRule({ ...baseRule, ruleVersion: "arb_auto_halt_reg_v1" });
	const ctrlHalt = new ArbAutoStrategyController({
		engine: engHalt,
		principalSigningSecret: "high-entropy-halt-reg-signing-secret-64-chars-ok!",
		initialRule: haltRule,
		nowMs: () => clock,
	});
	const hBn = await engHalt.saveAccountBinding({ operatorId: "admin", stepUpToken: tok("binding_save", "binance"), confirmPhrase: ARB_CONFIRM_PHRASES.binding_save, proof: makeValidTestnetProof("binance", clock) });
	const hOkx = await engHalt.saveAccountBinding({ operatorId: "admin", stepUpToken: tok("binding_save", "okx"), confirmPhrase: ARB_CONFIRM_PHRASES.binding_save, proof: makeValidTestnetProof("okx", clock) });
	spHalt.markConnected(hBn.record.identityKey, true);
	spHalt.markConnected(hOkx.record.identityKey, true);
	spHalt.confirmRestReconciled(hBn.record.identityKey);
	spHalt.confirmRestReconciled(hOkx.record.identityKey);
	await ctrlHalt.issuePrincipal({
		operatorId: "admin",
		stepUpToken: tok("auto_principal_issue", haltRule.ruleVersion),
		confirmPhrase: ARB_CONFIRM_PHRASES.auto_principal_issue,
		allowedActions: ["open", "reduce", "close"],
		allowedSymbols: ["SOL"],
		allowedExchanges: ["binance", "okx"],
		ttlMs: 3_600_000,
	});
	await ctrlHalt.authorizeRecoveryLevel({ operatorId: "admin", level: "resume_monitor", stepUpToken: tok("auto_recovery_monitor"), confirmPhrase: ARB_CONFIRM_PHRASES.auto_recovery_monitor });
	await ctrlHalt.authorizeRecoveryLevel({ operatorId: "admin", level: "allow_manual_derisk", stepUpToken: tok("auto_recovery_manual_derisk"), confirmPhrase: ARB_CONFIRM_PHRASES.auto_recovery_manual_derisk });

	// Now trigger M2.2b halt (`event_type = 'HALT_TRIGGERED'`) with clean bindings/streams -> evaluateRecoveryReadiness() passes,
	// so ONLY the in-tx `arb_halt_events` check catches the active halt!
	await engHalt.triggerHalt({ operatorId: "system", reason: "test_r2_halt_gate", systemAuto: true });
	await assert.rejects(
		() => ctrlHalt.authorizeRecoveryLevel({
			operatorId: "admin",
			level: "allow_auto_new_risk",
			stepUpToken: tok("auto_recovery_new_risk"),
			confirmPhrase: ARB_CONFIRM_PHRASES.auto_recovery_new_risk,
		}),
		(err: unknown) => err instanceof ArbExecError && err.status === 409 && err.code === "base_engine_halted",
		"Level-C authorization MUST reject active M2.2b HALT_TRIGGERED with 409 base_engine_halted!",
	);

	// Confirm recovery, authorize Level C, then trigger halt again -> updateConfig(active) MUST reject with 409 base_engine_halted!
	const recVerify = await engHalt.verifyRecovery("admin");
	assert.equal(recVerify.eligible, true);
	assert.ok(recVerify.recoveryVerifyToken);
	await engHalt.confirmRecovery({
		operatorId: "admin",
		recoveryVerifyToken: recVerify.recoveryVerifyToken,
		stepUpToken: tok("recovery_confirm"),
		confirmPhrase: ARB_CONFIRM_PHRASES.recovery_confirm,
		rootCauseNote: "verified",
	});
	await ctrlHalt.authorizeRecoveryLevel({ operatorId: "admin", level: "allow_auto_new_risk", stepUpToken: tok("auto_recovery_new_risk"), confirmPhrase: ARB_CONFIRM_PHRASES.auto_recovery_new_risk });
	await engHalt.triggerHalt({ operatorId: "system", reason: "test_r2_halt_before_active", systemAuto: true });
	await assert.rejects(
		() => ctrlHalt.updateConfig({
			operatorId: "admin",
			stepUpToken: tok("auto_config", haltRule.ruleVersion),
			confirmPhrase: ARB_CONFIRM_PHRASES.auto_config,
			autoEnabled: true,
			strategyMode: "active",
		}),
		(err: unknown) => err instanceof ArbExecError && err.status === 409 && err.code === "base_engine_halted",
		"updateConfig(active) MUST reject active M2.2b HALT_TRIGGERED with 409 base_engine_halted!",
	);

	// Offline auto status consistency: manualDeriskAuthorized MUST be false (aligned with 0/0/0 boot)
	const offProxy = createArbProxyRoutes(() => undefined, { ipcSecret: "off-test-secret-32-chars-minimum!!" });
	const offAutoRes = await offProxy.request("/api/arb/auto/status");
	assert.equal(offAutoRes.status, 200);
	const offAutoJson = await offAutoRes.json() as { data: { recoveryAuth: { monitorAuthorized: boolean; manualDeriskAuthorized: boolean; autoNewRiskAuthorized: boolean } } };
	assert.equal(offAutoJson.data.recoveryAuth.monitorAuthorized, false);
	assert.equal(offAutoJson.data.recoveryAuth.manualDeriskAuthorized, false);
	assert.equal(offAutoJson.data.recoveryAuth.autoNewRiskAuthorized, false);

	await dbHalt.close();
	await dbCap.close();
	await dbNoSec.close();
}

async function main() {
	await testDeterministicAdmissionAsyncFundingStressAndAiVeto();
	testFourTierExitPriorityArbiter();
	testShadowHoldoutEvaluator();
	await testGovernancePrincipalsMultiLevelRecoveryAndProxy();
	await testBatch08AuditHardening();
	console.log("PASS arbAutoStrategy.test.ts");
}

main().catch((err) => {
	console.error("FAIL arbAutoStrategy.test.ts:", err);
	process.exit(1);
});
