/**
 * Batch 06 (M3.1b & M2.2a) Deterministic Verification Suite:
 * - Cross-Exchange Paper Arbitrage Sizing Aligner (BigInt LCM + bounded search + brute-force oracle)
 * - Deterministic Seeded Paper Fill Simulator, 4 Risk Scenarios, Isolated Paper DB & Routes
 * - Tiered Historical Replay (R0-R3), Paginated Verified Public Readers, Independent Per-Venue Margin Accounts,
 *   Same-ms Boundary Bounds, and Real Node `worker_threads` Isolation & Cancellation.
 */

import assert from "node:assert/strict";
import { createClient } from "@libsql/client";
import { createArbPaperRoutes } from "../../src/api/arbPaperRoutes";
import { createBoardResearchRoutes } from "../../src/api/boardResearchRoutes";
import {
	alignCrossExchangeSizing,
	DEFAULT_ARB_RESIDUAL_LIMITS,
	evaluateResidualLimits,
	type OrderbookLevel,
	type SizingAlignInput,
	type VenueContractSpec,
} from "../../src/services/arbPaper/sizingAligner";
import {
	absDec,
	cmpDec,
	decimalToNumber,
	maxDec,
	minDec,
	mulDec,
	mulDecInt,
	parseDecimal,
	subDec,
} from "../../src/services/arbPaper/decimalMath";
import {
	buildPaperArbPreview,
	getPaperArbRun,
	savePaperArbRun,
	simulatePaperArbExecution,
} from "../../src/services/arbPaper/simulator";
import {
	computeHistoricalReplayCore,
	executeManifestHistoricalReplay,
	fetchVerifiedResearchFundingHistory,
	fetchVerifiedResearchHourlyKlines,
	type HistoricalReplayComputeInput,
	runHistoricalReplayInWorker,
} from "../../src/services/marketBoards/historicalReplay";
import { registerImmutableManifest } from "../../src/services/marketBoards/researchRegistry";
import { executeBoardResearchRun, validateWeightedManifestPool } from "../../src/services/marketBoards/researchRuns";
import type { BoardResearchManifest } from "../../src/services/marketBoards/types";

function makeSpec(overrides: Partial<VenueContractSpec> = {}): VenueContractSpec {
	return {
		exchange: "binance",
		baseAsset: "TST",
		quoteAsset: "USDT",
		linear: true,
		contractId: "TSTUSDT",
		nativeUnit: "base",
		contractSize: "1",
		underlyingScale: "1",
		qtyStep: "1",
		minQty: "1",
		maxQty: "100000",
		minNotionalUsdt: "1",
		priceTick: "0.01",
		ruleVersion: "v1",
		status: "TRADING",
		takerFeeBps: 5,
		makerFeeBps: 2,
		maintenanceMarginRate: 0.005,
		maxLeverage: 20,
		riskTierLimitUsdt: 1_000_000,
		availableBalanceUsdt: 100_000,
		unsettledFundingUsdt: 0,
		leverage: 5,
		fundingIntervalHours: 8,
		nextFundingTimeMs: Date.now() + 3_600_000,
		fundingRate: 0.0002,
		...overrides,
	};
}

/**
 * Small-scale brute-force oracle for cross-checking `alignCrossExchangeSizing`.
 * Enumerates every integer pair (nL, nS) inside the feasible bounds reported by the aligner
 * and verifies that no better legal pair exists under the identical constraints and objective.
 */
function bruteForceBestPair(
	minL: number,
	maxL: number,
	minS: number,
	maxS: number,
	stepL: string,
	stepS: string,
	conservativeRefPrice: string,
	maxRelPct: number,
	maxAbsUsdt: number,
	minUtilizationPct: number,
): { nL: number; nS: number; relPct: number } | null {
	const sL = parseDecimal(stepL);
	const sS = parseDecimal(stepS);
	const refP = parseDecimal(conservativeRefPrice);
	const maxBaseL = mulDecInt(sL, BigInt(maxL));
	const maxBaseS = mulDecInt(sS, BigInt(maxS));
	const denom = minDec(maxBaseL, maxBaseS);
	const minUtil = parseDecimal(minUtilizationPct);
	const hundred = parseDecimal(100);

	let best: { nL: number; nS: number; diff: ReturnType<typeof parseDecimal>; maxQ: ReturnType<typeof parseDecimal>; minQ: ReturnType<typeof parseDecimal>; relPct: number } | null = null;

	for (let nL = minL; nL <= maxL; nL++) {
		const qL = mulDecInt(sL, BigInt(nL));
		for (let nS = minS; nS <= maxS; nS++) {
			const qS = mulDecInt(sS, BigInt(nS));
			const hedged = minDec(qL, qS);
			if (minUtilizationPct > 0 && cmpDec(mulDec(hedged, hundred), mulDec(denom, minUtil)) < 0) continue;
			const evalRes = evaluateResidualLimits(qL, qS, refP, {
				maxRelativeResidualPct: maxRelPct,
				maxAbsoluteResidualUsdt: maxAbsUsdt,
			});
			if (!evalRes.passed) continue;
			const diff = absDec(subDec(qL, qS));
			const maxQ = maxDec(qL, qS);
			const cand = { nL, nS, diff, maxQ, minQ: hedged, relPct: evalRes.relativeResidualPct ?? 0 };
			if (!best) {
				best = cand;
			} else {
				const lhsRel = mulDec(cand.diff, best.maxQ);
				const rhsRel = mulDec(best.diff, cand.maxQ);
				const cmpRel = cmpDec(lhsRel, rhsRel);
				const better = cmpRel < 0
					|| (cmpRel === 0 && cmpDec(cand.diff, best.diff) < 0)
					|| (cmpRel === 0 && cmpDec(cand.diff, best.diff) === 0 && cmpDec(cand.minQ, best.minQ) > 0)
					|| (cmpRel === 0 && cmpDec(cand.diff, best.diff) === 0 && cmpDec(cand.minQ, best.minQ) === 0 && cand.nL > best.nL);
				if (better) best = cand;
			}
		}
	}
	return best ? { nL: best.nL, nS: best.nS, relPct: best.relPct } : null;
}

async function testCounterexampleAndBruteForceOracle() {
	// 1. Canonical v2 Section 7.1 counterexample: step 11 vs 10, max qty 176, minUtilization = 0 -> exact 110/110 (0% residual)
	const counterexampleInput: SizingAlignInput = {
		economicSymbol: "CTR",
		longSpec: makeSpec({
			exchange: "binance",
			baseAsset: "CTR",
			qtyStep: "11",
			minQty: "11",
			maxQty: "176",
			priceTick: "0.01",
		}),
		shortSpec: makeSpec({
			exchange: "okx",
			baseAsset: "CTR",
			contractId: "CTR-USDT-SWAP",
			nativeUnit: "contract",
			contractSize: "10",
			qtyStep: "1",
			minQty: "1",
			maxQty: "17",
			priceTick: "0.01",
		}),
		longAsks: [{ price: "1.00", qty: "1000", qtyUnit: "base" }],
		shortBids: [{ price: "1.00", qty: "1000", qtyUnit: "base" }],
		targetNotionalUsdt: "176",
		slippageBps: 0,
		shortConservativeUpperPrice: "1.00",
		residualLimits: { maxRelativeResidualPct: 1.0, maxAbsoluteResidualUsdt: 25 },
		minUtilizationPct: 0,
	};
	const ceRes = alignCrossExchangeSizing(counterexampleInput);
	assert.equal(ceRes.status, "feasible_exact");
	assert.equal(ceRes.feasible, true);
	assert.equal(ceRes.longLeg?.baseQty, "110");
	assert.equal(ceRes.shortLeg?.baseQty, "110");
	assert.equal(ceRes.residual?.relativeResidualPct, 0);
	assert.equal(ceRes.residual?.absoluteResidualUsdt, 0);

	// 1b. Same counterexample with minUtilizationPct = 80% -> exact 110/110 (64.7% of 170) is excluded;
	// verify explicit constraint disclosure AND bounded search finds 143/140 (2.0979%) when residual allows 2.5%,
	// and rejects with explicit exact_match_excluded_by_min_utilization when residual limit stays strict at 1.0%!
	const ceHighUtilStrict = alignCrossExchangeSizing({
		...counterexampleInput,
		minUtilizationPct: 80,
		residualLimits: { maxRelativeResidualPct: 1.0, maxAbsoluteResidualUsdt: 25 },
	});
	assert.equal(ceHighUtilStrict.status, "infeasible");
	assert.ok(ceHighUtilStrict.blockingReasons.includes("exact_match_excluded_by_min_utilization"));
	assert.equal(ceHighUtilStrict.searchStats.exactMatchCandidate?.baseQty, "110");

	const ceHighUtilRelaxed = alignCrossExchangeSizing({
		...counterexampleInput,
		minUtilizationPct: 80,
		residualLimits: { maxRelativeResidualPct: 2.5, maxAbsoluteResidualUsdt: 25 },
	});
	assert.equal(ceHighUtilRelaxed.status, "feasible_bounded");
	assert.ok(ceHighUtilRelaxed.warnings.includes("exact_match_excluded_by_min_utilization"));
	const oracleCe = bruteForceBestPair(1, 16, 1, 17, "11", "10", "1.00", 2.5, 25, 80);
	assert.ok(oracleCe);
	assert.equal(Number(ceHighUtilRelaxed.longLeg?.integerSteps), oracleCe.nL);
	assert.equal(Number(ceHighUtilRelaxed.shortLeg?.integerSteps), oracleCe.nS);

	// 2. Small-scale brute-force oracle matrix across tricky edge cases
	const cases: Array<{
		name: string;
		input: SizingAlignInput;
	}> = [
		{
			name: "coprime_7_vs_13",
			input: {
				economicSymbol: "CP",
				longSpec: makeSpec({ baseAsset: "CP", qtyStep: "7", minQty: "7", maxQty: "210" }),
				shortSpec: makeSpec({ exchange: "gate", baseAsset: "CP", nativeUnit: "contract", contractSize: "13", qtyStep: "1", minQty: "1", maxQty: "16" }),
				longAsks: [{ price: "2.00", qty: "1000", qtyUnit: "base" }],
				shortBids: [{ price: "2.00", qty: "1000", qtyUnit: "base" }],
				targetNotionalUsdt: "420",
				slippageBps: 0,
				shortConservativeUpperPrice: "2.00",
				residualLimits: { maxRelativeResidualPct: 2.0, maxAbsoluteResidualUsdt: 20 },
				minUtilizationPct: 0,
			},
		},
		{
			name: "fractional_contracts_0.01_vs_0.03",
			input: {
				economicSymbol: "ETH",
				longSpec: makeSpec({ baseAsset: "ETH", qtyStep: "0.01", minQty: "0.01", maxQty: "2", minNotionalUsdt: "10" }),
				shortSpec: makeSpec({ exchange: "okx", baseAsset: "ETH", nativeUnit: "contract", contractSize: "0.1", qtyStep: "0.3", minQty: "0.3", maxQty: "20", minNotionalUsdt: "10" }),
				longAsks: [{ price: "2500", qty: "50", qtyUnit: "base" }],
				shortBids: [{ price: "2501", qty: "50", qtyUnit: "base" }],
				targetNotionalUsdt: "1000",
				slippageBps: 10,
				shortConservativeUpperPrice: "2520",
				residualLimits: { maxRelativeResidualPct: 1.0, maxAbsoluteResidualUsdt: 50 },
				minUtilizationPct: 20,
			},
		},
		{
			name: "micro_denomination_1000PEPE_vs_PEPE",
			input: {
				economicSymbol: "PEPE",
				longSpec: makeSpec({ baseAsset: "PEPE", contractId: "1000PEPEUSDT", contractSize: "1", underlyingScale: "1000", qtyStep: "1", minQty: "1", maxQty: "50000", priceTick: "0.0000001" }),
				shortSpec: makeSpec({ exchange: "gate", baseAsset: "PEPE", contractId: "PEPE_USDT", nativeUnit: "contract", contractSize: "700", underlyingScale: "1", qtyStep: "1", minQty: "1", maxQty: "50000", priceTick: "0.0000001" }),
				longAsks: [{ price: "0.00001", qty: "20000000", qtyUnit: "base" }],
				shortBids: [{ price: "0.00001", qty: "20000000", qtyUnit: "base" }],
				targetNotionalUsdt: "100",
				slippageBps: 0,
				shortConservativeUpperPrice: "0.00001",
				residualLimits: { maxRelativeResidualPct: 1.0, maxAbsoluteResidualUsdt: 5 },
				minUtilizationPct: 0,
			},
		},
		{
			name: "coprime_no_exact_bounded_match",
			input: {
				economicSymbol: "NOEX",
				longSpec: makeSpec({ baseAsset: "NOEX", qtyStep: "17", minQty: "17", maxQty: "200" }),
				shortSpec: makeSpec({ exchange: "okx", baseAsset: "NOEX", nativeUnit: "contract", contractSize: "19", qtyStep: "1", minQty: "1", maxQty: "10" }),
				longAsks: [{ price: "1.00", qty: "500", qtyUnit: "base" }],
				shortBids: [{ price: "1.00", qty: "500", qtyUnit: "base" }],
				targetNotionalUsdt: "195",
				slippageBps: 0,
				shortConservativeUpperPrice: "1.00",
				residualLimits: { maxRelativeResidualPct: 3.0, maxAbsoluteResidualUsdt: 10 },
				minUtilizationPct: 50,
			},
		},
		{
			name: "strict_infeasible_small",
			input: {
				economicSymbol: "INF",
				longSpec: makeSpec({ baseAsset: "INF", qtyStep: "17", minQty: "17", maxQty: "68" }),
				shortSpec: makeSpec({ exchange: "gate", baseAsset: "INF", nativeUnit: "contract", contractSize: "23", qtyStep: "1", minQty: "1", maxQty: "3" }),
				longAsks: [{ price: "10", qty: "500", qtyUnit: "base" }],
				shortBids: [{ price: "10", qty: "500", qtyUnit: "base" }],
				targetNotionalUsdt: "700",
				slippageBps: 0,
				shortConservativeUpperPrice: "10",
				residualLimits: { maxRelativeResidualPct: 0.5, maxAbsoluteResidualUsdt: 10 },
				minUtilizationPct: 0,
			},
		},
	];

	for (const c of cases) {
		const res = alignCrossExchangeSizing(c.input);
		if (res.feasible && res.longLeg && res.shortLeg && res.worstCase) {
			const minL = Number(res.longLeg.feasibleStepRange.minSteps);
			const maxL = Number(res.longLeg.feasibleStepRange.maxSteps);
			const minS = Number(res.shortLeg.feasibleStepRange.minSteps);
			const maxS = Number(res.shortLeg.feasibleStepRange.maxSteps);
			if ((maxL - minL + 1) * (maxS - minS + 1) <= 500_000) {
				const oracle = bruteForceBestPair(
					minL,
					maxL,
					minS,
					maxS,
					res.longLeg.baseStep,
					res.shortLeg.baseStep,
					res.worstCase.conservativeRefPrice,
					res.residualLimits.maxRelativeResidualPct,
					res.residualLimits.maxAbsoluteResidualUsdt,
					c.input.minUtilizationPct ?? 0,
				);
				assert.ok(oracle, `${c.name}: oracle should also find solution`);
				assert.equal(
					Number(res.longLeg.integerSteps),
					oracle.nL,
					`${c.name}: longSteps mismatch (got ${res.longLeg.integerSteps}, oracle ${oracle.nL})`,
				);
				assert.equal(
					Number(res.shortLeg.integerSteps),
					oracle.nS,
					`${c.name}: shortSteps mismatch (got ${res.shortLeg.integerSteps}, oracle ${oracle.nS})`,
				);
			}
		} else if (c.name === "strict_infeasible_small") {
			assert.equal(res.status, "infeasible");
			const oracle = bruteForceBestPair(1, 4, 1, 3, "17", "23", "10", 0.5, 10, 0);
			assert.equal(oracle, null);
		}
	}
}

async function testRoundingBudgetDepthMarginAndUnproven() {
	// 1. Price tick rounding: BUY floors to priceTick, SELL ceils to priceTick; crossing book rejects!
	const tickCross = alignCrossExchangeSizing({
		economicSymbol: "TICK",
		longSpec: makeSpec({ baseAsset: "TICK", priceTick: "1.00" }),
		shortSpec: makeSpec({ exchange: "okx", baseAsset: "TICK", priceTick: "1.00" }),
		// Best ask is 100.40 with 10 bps slip -> raw buy limit 100.5004 -> floored to 100.00 (< 100.40 -> 0 depth!)
		longAsks: [{ price: "100.40", qty: "100", qtyUnit: "base" }],
		shortBids: [{ price: "100.60", qty: "100", qtyUnit: "base" }],
		targetNotionalUsdt: "1000",
		slippageBps: 10,
	});
	assert.equal(tickCross.feasible, false);
	assert.ok(tickCross.blockingReasons.includes("long_insufficient_depth_within_limit"));
	assert.ok(tickCross.blockingReasons.includes("short_insufficient_depth_within_limit"));

	// 2. Short conservative upper price bounds notional even when sell floor is much lower
	const shortUpperBound = alignCrossExchangeSizing({
		economicSymbol: "SHB",
		longSpec: makeSpec({ baseAsset: "SHB", qtyStep: "1", priceTick: "0.01" }),
		shortSpec: makeSpec({ exchange: "okx", baseAsset: "SHB", qtyStep: "1", priceTick: "0.01" }),
		longAsks: [{ price: "100", qty: "1000", qtyUnit: "base" }],
		shortBids: [{ price: "100", qty: "1000", qtyUnit: "base" }],
		targetNotionalUsdt: "1000",
		slippageBps: 50, // sell floor = 99.50
		shortConservativeUpperPrice: "125", // conservative upper price caps short leg at floor(1000 / 125) = 8!
	});
	assert.equal(shortUpperBound.feasible, true);
	assert.equal(shortUpperBound.shortLeg?.baseQty, "8");
	assert.equal(shortUpperBound.longLeg?.baseQty, "8");
	assert.equal(shortUpperBound.shortLeg?.budgetPrice, "125");

	// 3. Independent per-venue margin check: long has 50,000 USDT but short has only 50 USDT -> must cap/reject without touching leverage
	const lowShortMargin = alignCrossExchangeSizing({
		economicSymbol: "MRG",
		longSpec: makeSpec({ baseAsset: "MRG", availableBalanceUsdt: 50_000, leverage: 5, minNotionalUsdt: "500" }),
		shortSpec: makeSpec({ exchange: "gate", baseAsset: "MRG", availableBalanceUsdt: 50, leverage: 5, minNotionalUsdt: "500" }),
		longAsks: [{ price: "100", qty: "1000", qtyUnit: "base" }],
		shortBids: [{ price: "100", qty: "1000", qtyUnit: "base" }],
		targetNotionalUsdt: "2000",
		slippageBps: 10,
	});
	assert.equal(lowShortMargin.feasible, false);
	assert.ok(lowShortMargin.blockingReasons.includes("short_insufficient_margin"));

	// 4. Level-by-level depth VWAP strictly ignores levels outside protective limit
	const book: OrderbookLevel[] = [
		{ price: "100.00", qty: "3", qtyUnit: "base" },
		{ price: "100.05", qty: "4", qtyUnit: "base" },
		{ price: "105.00", qty: "1000", qtyUnit: "base" }, // outside 10 bps buy limit (100.10)
	];
	const depthRes = alignCrossExchangeSizing({
		economicSymbol: "DEP",
		longSpec: makeSpec({ baseAsset: "DEP", qtyStep: "1", priceTick: "0.01" }),
		shortSpec: makeSpec({ exchange: "okx", baseAsset: "DEP", qtyStep: "1", priceTick: "0.01" }),
		longAsks: book,
		shortBids: [{ price: "100.20", qty: "500", qtyUnit: "base" }],
		targetNotionalUsdt: "5000",
		slippageBps: 10,
	});
	assert.equal(depthRes.feasible, true);
	assert.equal(depthRes.longLeg?.baseQty, "7");
	assert.equal(depthRes.longLeg?.depth.levelsWithinLimit, 2);
	assert.equal(depthRes.longLeg?.depth.levelsUsed, 2);
	assert.ok(Number(depthRes.longLeg?.estimatedVwapPrice) > 100.0 && Number(depthRes.longLeg?.estimatedVwapPrice) < 100.05);

	// 5. Budget exhaustion returns explicit `unproven_feasible` (NEVER falsely claims `infeasible`)
	const unproven = alignCrossExchangeSizing({
		economicSymbol: "BIG",
		longSpec: makeSpec({ baseAsset: "BIG", qtyStep: "99991", minQty: "99991", maxQty: "99991000000", priceTick: "0.00001" }),
		shortSpec: makeSpec({ exchange: "okx", baseAsset: "BIG", qtyStep: "99989", minQty: "99989", maxQty: "99989000000", priceTick: "0.00001" }),
		longAsks: [{ price: "0.0001", qty: "100000000000", qtyUnit: "base" }],
		shortBids: [{ price: "0.0001", qty: "100000000000", qtyUnit: "base" }],
		targetNotionalUsdt: "1000000",
		slippageBps: 0,
		shortConservativeUpperPrice: "0.0001",
		residualLimits: { maxRelativeResidualPct: 0.00001, maxAbsoluteResidualUsdt: 0.00001 },
		minUtilizationPct: 50,
		maxSearchBudget: 15,
	});
	assert.equal(unproven.status, "unproven_feasible");
	assert.equal(unproven.searchStats.exhaustive, false);
	assert.ok(unproven.blockingReasons.includes("search_budget_exhausted_unproven_feasible"));

	// 6. Unified residual evaluator: zero_quantity vs strict shared limit
	const zeroRes = evaluateResidualLimits(parseDecimal(0), parseDecimal(0), parseDecimal(100), DEFAULT_ARB_RESIDUAL_LIMITS);
	assert.equal(zeroRes.classification, "zero_quantity");
	assert.equal(zeroRes.passed, false);
	const over12Pct = evaluateResidualLimits(parseDecimal(100), parseDecimal(98.5), parseDecimal(10), {
		maxRelativeResidualPct: 1.0,
		maxAbsoluteResidualUsdt: 100,
	});
	assert.equal(over12Pct.classification, "exceeds_limits");
	assert.equal(over12Pct.passed, false);
}

async function testPaperSimulatorRoutesAndIsolation() {
	const input: SizingAlignInput = {
		economicSymbol: "BTC",
		longSpec: makeSpec({ exchange: "binance", baseAsset: "BTC", qtyStep: "0.001", minQty: "0.001", priceTick: "0.1" }),
		shortSpec: makeSpec({ exchange: "okx", baseAsset: "BTC", nativeUnit: "contract", contractSize: "0.01", qtyStep: "0.1", minQty: "0.1", priceTick: "0.1" }),
		longAsks: [{ price: "50000", qty: "10", qtyUnit: "base" }],
		shortBids: [{ price: "50020", qty: "10", qtyUnit: "base" }],
		targetNotionalUsdt: "2000",
		slippageBps: 15,
	};

	const preview = buildPaperArbPreview(input);
	assert.equal(preview.planOrigin, "paper_only");
	assert.equal(preview.executable, false);
	assert.equal(preview.riskScenarios.length, 4);
	assert.deepEqual(
		preview.riskScenarios.map((s) => s.scenarioId),
		["single_leg_filled", "asymmetric_partial_fill", "one_venue_frozen", "both_closed_funding_pending"],
	);

	// Deterministic seeded replay: identical inputs + identical seed => identical receipts
	const runA = simulatePaperArbExecution(input, { seed: 20261231, nowMs: 1_767_139_200_000 });
	const runB = simulatePaperArbExecution(input, { seed: 20261231, nowMs: 1_767_139_200_000 });
	const runC = simulatePaperArbExecution(input, { seed: 999999, nowMs: 1_767_139_200_000 });
	assert.equal(runA.runId, runB.runId);
	assert.deepEqual(runA.longFill, runB.longFill);
	assert.deepEqual(runA.shortFill, runB.shortFill);
	assert.equal(runA.outcome, runB.outcome);
	assert.notEqual(runA.longFill?.latencyMs, runC.longFill?.latencyMs);

	// Isolated paper DB + principal isolation + read-only gating + 413/403
	const paperDb = createClient({ url: ":memory:" });
	const mainDb = createClient({ url: ":memory:" });
	let readOnly = false;
	const app = createArbPaperRoutes(() => undefined, {
		paperDb,
		isConfigReadOnly: () => readOnly,
		resolvePrincipalKey: (c) => c.req.header("x-principal") || "pA",
	});

	// 1. Read-only mode blocks /simulate (403) while /preview stays available (200)
	readOnly = true;
	const prevResp = await app.request("/preview", {
		method: "POST",
		headers: { "Content-Type": "application/json", "x-principal": "pA" },
		body: JSON.stringify(input),
	});
	assert.equal(prevResp.status, 200);
	const prevJson = await prevResp.json() as any;
	assert.equal(prevJson.data.planOrigin, "paper_only");
	assert.equal(prevJson.data.executable, false);

	const blockedSim = await app.request("/simulate", {
		method: "POST",
		headers: { "Content-Type": "application/json", "x-principal": "pA" },
		body: JSON.stringify({ ...input, seed: 42 }),
	});
	assert.equal(blockedSim.status, 403);

	// 2. Writable mode persists ONLY in paperDb; mainDb stays completely untouched; principal B gets 404
	readOnly = false;
	const simResp = await app.request("/simulate", {
		method: "POST",
		headers: { "Content-Type": "application/json", "x-principal": "pA" },
		body: JSON.stringify({ ...input, seed: 42 }),
	});
	assert.equal(simResp.status, 201);
	const simJson = await simResp.json() as any;
	const runId = simJson.data.runId as string;

	const ownGet = await app.request(`/runs/${runId}`, { headers: { "x-principal": "pA" } });
	assert.equal(ownGet.status, 200);
	const crossGet = await app.request(`/runs/${runId}`, { headers: { "x-principal": "pB" } });
	assert.equal(crossGet.status, 404);

	// Main DB has zero tables created
	const mainTables = await mainDb.execute("SELECT name FROM sqlite_master WHERE type='table'");
	assert.equal(mainTables.rows.length, 0);

	// Oversized body -> 413; live execute/apply -> 403
	const hugeResp = await app.request("/preview", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ symbol: "BTC", pad: "x".repeat(40_000) }),
	});
	assert.equal(hugeResp.status, 413);
	assert.equal((await app.request("/execute", { method: "POST" })).status, 403);
	assert.equal((await app.request("/apply", { method: "POST" })).status, 403);

	// Direct save/get sanity + composite PK cross-principal isolation on identical (runId) (P0-2)
	const saved = await savePaperArbRun(paperDb, "directA", runA);
	await savePaperArbRun(paperDb, "directB", runA);
	const loadedA = await getPaperArbRun(paperDb, "directA", saved.runId);
	const loadedB = await getPaperArbRun(paperDb, "directB", saved.runId);
	assert.equal(loadedA?.runId, saved.runId, "Principal A record must NOT be overwritten by Principal B with same runId");
	assert.equal(loadedB?.runId, saved.runId);

	// P0-1 micro-price coin (>= 9 decimals): conservativeRefPrice MUST NOT truncate to 0!
	const microInput: SizingAlignInput = {
		economicSymbol: "MICRO",
		longSpec: makeSpec({ exchange: "binance", baseAsset: "MICRO", qtyStep: "1000000000", minQty: "1000000000", maxQty: "100000000000", priceTick: "0.000000001", minNotionalUsdt: "1" }),
		shortSpec: makeSpec({ exchange: "okx", baseAsset: "MICRO", qtyStep: "1100000000", minQty: "1100000000", maxQty: "110000000000", priceTick: "0.000000001", minNotionalUsdt: "1" }),
		longAsks: [{ price: "0.000000009", qty: "100000000000", qtyUnit: "base" }],
		shortBids: [{ price: "0.000000009", qty: "100000000000", qtyUnit: "base" }],
		targetNotionalUsdt: "100",
		slippageBps: 0,
		shortConservativeUpperPrice: "0.000000009",
		residualLimits: { maxRelativeResidualPct: 20, maxAbsoluteResidualUsdt: 0.5 },
	};
	const microPrev = buildPaperArbPreview(microInput);
	assert.equal(microPrev.alignment.feasible, true);
	assert.equal(microPrev.alignment.worstCase?.conservativeRefPrice, "0.000000009");
	const microSim = simulatePaperArbExecution(microInput, { seed: 7, nowMs: 1_767_139_200_000 });
	assert.equal(microSim.alignment.worstCase?.conservativeRefPrice, "0.000000009");
	for (const leg of [microPrev.alignment.longLeg, microPrev.alignment.shortLeg]) {
	assert.ok(leg);
		assert.equal(leg.estimatedNotionalUsdt, 99);
		assert.equal(leg.estimatedVwapPrice, "0.000000009");
		assert.equal(leg.estimatedFeeUsdt, 0.0495);
	}
	for (const fill of [microSim.longFill, microSim.shortFill]) {
	assert.ok(fill);
		assert.equal(fill.avgFillPrice, "0.000000009");
		assert.equal(fill.filledNotionalUsdt, 99);
		assert.equal(fill.feeUsdt, 0.0495);
	}
	const partial = simulatePaperArbExecution(microInput, { seed: 7, bookStressFactor: 0.95 });
	assert.ok(partial.longFill && partial.shortFill);
	assert.equal(partial.longFill.filledBaseQty, "5000000000");
	assert.equal(partial.longFill.filledNotionalUsdt, 45);
	assert.equal(partial.shortFill.filledNotionalUsdt, 39.6);
	assert.equal(partial.shortFill.feeUsdt, 0.0198);

	// P0-5: low explicit shortConservativeUpperPrice cannot undercut shortBestAsk / markPrice; pure BigInt lev=3 margin
	const lowExplicit = alignCrossExchangeSizing({
		economicSymbol: "SHUP",
		longSpec: makeSpec({ baseAsset: "SHUP", qtyStep: "1", priceTick: "0.01", leverage: 3, availableBalanceUsdt: 333.33, takerFeeBps: 0, maintenanceMarginRate: 0 }),
		shortSpec: makeSpec({ exchange: "okx", baseAsset: "SHUP", qtyStep: "1", priceTick: "0.01", leverage: 3, availableBalanceUsdt: 5000, takerFeeBps: 0, maintenanceMarginRate: 0 }),
		longAsks: [{ price: "100", qty: "100", qtyUnit: "base" }],
		shortBids: [{ price: "100", qty: "100", qtyUnit: "base" }],
		shortBestAsk: "101",
		shortMarkPrice: "120",
		shortConservativeUpperPrice: "50", // lowball attempt must be dominated by markPrice=120!
		targetNotionalUsdt: "1200",
		slippageBps: 0,
	});
	assert.equal(lowExplicit.feasible, true);
	assert.equal(lowExplicit.shortLeg?.budgetPrice, "120");
	// lev=3, avail=333.33 => max notional = 999.99 < 1000 => pure BigInt MUST cap at 9 steps (900), NOT 10!
	assert.equal(lowExplicit.longLeg?.baseQty, "9");

	// P1-1: economic price scale mismatch & crossed orderbook rejection
	const scaleMismatch = alignCrossExchangeSizing({
		economicSymbol: "PEPE",
		longSpec: makeSpec({ baseAsset: "PEPE", priceTick: "0.0000001" }),
		shortSpec: makeSpec({ exchange: "gate", baseAsset: "PEPE", priceTick: "0.0000001" }),
		longAsks: [{ price: "0.01", qty: "1000", qtyUnit: "base" }],
		shortBids: [{ price: "0.00001", qty: "1000000", qtyUnit: "base" }],
		targetNotionalUsdt: "100",
		slippageBps: 10,
	});
	assert.equal(scaleMismatch.feasible, false);
	assert.ok(scaleMismatch.blockingReasons.includes("leg_price_scale_mismatch"));

	const crossedBook = alignCrossExchangeSizing({
		economicSymbol: "XBK",
		longSpec: makeSpec({ baseAsset: "XBK" }),
		shortSpec: makeSpec({ exchange: "okx", baseAsset: "XBK" }),
		longAsks: [{ price: "100", qty: "50", qtyUnit: "base" }],
		longBestBid: "101", // bid > ask => crossed!
		shortBids: [{ price: "100", qty: "50", qtyUnit: "base" }],
		targetNotionalUsdt: "500",
		slippageBps: 10,
	});
	assert.equal(crossedBook.feasible, false);
	assert.ok(crossedBook.blockingReasons.includes("long_crossed_orderbook"));

	// P1-4: Mode A malformed spec -> 422 (never 500), paired /runs/:id/execute -> 403
	const badModeA = await app.request("/preview", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ longSpec: { exchange: "binance" }, shortSpec: { exchange: "okx" } }),
	});
	assert.equal(badModeA.status, 422);
	assert.equal((await app.request("/runs/pr_123/apply", { method: "POST" })).status, 403);
	assert.equal((await app.request("/runs/pr_123/execute", { method: "POST" })).status, 403);
}

async function testTieredHistoricalReplayAndWorker() {
	const dayMs = 86_400_000;
	const hourMs = 3_600_000;
	// Align to real system clock (rounded to whole hour) because `loadSettledFundingRates` enforces `Date.now() - 80d`
	const nowMs = Math.floor(Date.now() / hourMs) * hourMs;

	// 1. OKX 80-day limit enforcement -> marks incomplete (never silently loosens limit)
	const okxTooOld = await fetchVerifiedResearchFundingHistory(
		"okx",
		"BTC",
		nowMs - 85 * dayMs,
		nowMs,
		{
			nowMs,
			reserveBudget: () => true,
			fetcher: async () => ({ data: [] }),
		},
	);
	assert.equal(okxTooOld.meta.status, "incomplete");
	assert.ok(okxTooOld.meta.gaps.some((g) => g.includes("okx_exceeds_80d")));

	// 2. OKX missing `realizedRate` (only predicted `fundingRate`) -> rejected & marked incomplete (never falls back!)
	const okxNoRealized = await fetchVerifiedResearchFundingHistory(
		"okx",
		"BTC",
		nowMs - 2 * dayMs,
		nowMs,
		{
			nowMs,
			reserveBudget: () => true,
			fetcher: async () => ({
				data: [{ instId: "BTC-USDT-SWAP", fundingTime: String(nowMs - 8 * hourMs), fundingRate: "0.0005" }],
			}),
		},
	);
	assert.equal(okxNoRealized.meta.status, "incomplete");
	assert.equal(okxNoRealized.records.length, 0);

	// 3. Gate seconds -> milliseconds conversion retains raw seconds; empty array is NEVER complete proof
	const gateTsSec = Math.floor((nowMs - 8 * hourMs) / 1000);
	const gateGood = await fetchVerifiedResearchFundingHistory(
		"gate",
		"BTC",
		nowMs - 16 * hourMs,
		nowMs,
		{
			nowMs,
			reserveBudget: () => true,
			fetcher: async () => [{ t: gateTsSec, r: "0.0003" }],
		},
	);
	assert.equal(gateGood.meta.unit, "sec_to_ms");
	assert.equal(gateGood.records.length, 1);
	assert.equal(gateGood.records[0].timeMs, gateTsSec * 1000);
	assert.equal(gateGood.records[0].rawTimestamp, gateTsSec);

	const emptyBinance = await fetchVerifiedResearchFundingHistory(
		"binance",
		"BTC",
		nowMs - dayMs,
		nowMs,
		{
			nowMs,
			reserveBudget: () => true,
			fetcher: async () => [],
		},
	);
	assert.equal(emptyBinance.meta.status, "incomplete");
	assert.ok(emptyBinance.meta.gaps.includes("empty_funding_history_not_proof"));

	// 4. Separate per-venue margin accounts + same-ms boundary bounds + Worker thread parity
	const startMs = nowMs - 24 * hourMs;
	const endMs = nowMs;
	const hourlyPath = () => Array.from({ length: 24 }, (_, i) => i === 0
		? { timeMs: startMs, open: 100, high: 100, low: 80, close: 95 }
		: { timeMs: startMs + i * hourMs, open: i === 1 ? 95 : 100, high: 100, low: 94, close: 100 });
	const computeInput: HistoricalReplayComputeInput = {
		tier: "R1",
		replayKind: "cross_arb",
		startMs,
		endMs,
		lookbackDays: 1,
		initialBalancePerVenueUsdt: 150, // Small per-venue balance so a 20% crash liquidates LONG venue independently!
		maintenanceMarginRate: 0.01,
		feeBpsPerLeg: 5,
		stressShockBps: 100,
		entryTimestampMs: startMs,
		exitTimestampMs: endMs,
		weightsAudit: {
			longWeightPct: 50,
			shortWeightPct: 50,
			grossWeightPct: 100,
			netExposurePct: 0,
			cashPct: 0,
			overAllocated: false,
			excludedItems: [],
		},
		legs: [
			{
				symbol: "SOL",
				candidateKey: "cross:SOL:binance->okx:cross_arb",
				direction: "cross_arb",
				longExchange: "binance",
				shortExchange: "okx",
				weightPct: 100,
				notionalUsdt: 1000,
				longFunding: [
					{ timeMs: startMs, rawTimestamp: startMs, rate: -0.001, rateType: "Regular" }, // Same-ms as entry (+1 USDT ambiguous!)
					{ timeMs: startMs + 8 * hourMs, rawTimestamp: startMs + 8 * hourMs, rate: 0.0001, rateType: "Regular" },
				],
				shortFunding: [
					{ timeMs: startMs + 8 * hourMs, rawTimestamp: startMs + 8 * hourMs, rate: 0.0006, rateType: "Regular" },
				],
				// Price drops 20% mid-window: Binance LONG loses $200 (> $150 balance -> LIQUIDATED independently!)
				// while OKX SHORT gains $200 (combined net PnL stays ~0, proving per-venue margin isolation!)
				longCandles: hourlyPath(),
				shortCandles: hourlyPath(),
				seriesGaps: [],
			},
		],
		seriesAudits: [],
		globalGaps: [],
	};

	const syncRes = computeHistoricalReplayCore(computeInput, false);
	const workerRes = await runHistoricalReplayInWorker(computeInput);
	assert.equal(workerRes.executedInWorker, true);
	assert.equal(workerRes.sharedMarginPoolUsed, false);
	assert.equal(workerRes.canApplyToLive, false);
	// Bit-for-bit parity between sync core and worker thread (excluding executedInWorker flag)
	assert.deepEqual({ ...workerRes, executedInWorker: false }, syncRes);

	// Independent venue liquidation check: Binance liquidated AND truncated (rebound does NOT restore equity!), OKX NOT liquidated!
	const bnAcc = workerRes.venueMarginAccounts.find((a) => a.exchange === "binance");
	const okxAcc = workerRes.venueMarginAccounts.find((a) => a.exchange === "okx");
	assert.equal(bnAcc?.liquidationTriggered, true);
	assert.equal(bnAcc?.liquidationTruncated, true);
	assert.equal(bnAcc?.finalEquityUsdt, 0, "Liquidated Binance account must stay frozen at 0 instead of accruing rebound gains");
	assert.equal(okxAcc?.liquidationTriggered, false);
	assert.equal(workerRes.totals.anyVenueLiquidationTriggered, true);
	assert.equal(bnAcc?.liquidationAtMs, null, "the hourly low cannot establish an exact liquidation timestamp");
	assert.deepEqual(bnAcc?.liquidationWindowMs, { startMs, endMs: startMs + hourMs });
	const clippedInput = { ...computeInput, entryTimestampMs: startMs + 35 * 60_000, exitTimestampMs: endMs - 1 };
	const clipped = await runHistoricalReplayInWorker(clippedInput);
	assert.deepEqual(clipped.effectiveWindow, { startMs: startMs + hourMs, endMs: endMs - hourMs });
	assert.equal(clipped.totals.anyVenueLiquidationTriggered, false, "exclude the crash before entry and the candle in progress");
	assert.equal(clipped.totals.sameMsAmbiguousEventCount, 0);
	const skewed = computeHistoricalReplayCore({
		...computeInput, legs: [{ ...computeInput.legs[0], shortCandles: hourlyPath().filter((_, i) => i !== 6) }],
	}, false);
	assert.equal(skewed.totals.netTotalPnlUsdt, null);
	assert.equal(skewed.dataStatus, "incomplete");
	const nearMargin = computeHistoricalReplayCore({
		...computeInput,
		initialBalancePerVenueUsdt: 210,
		legs: [{ ...computeInput.legs[0], longFunding: [{
			timeMs: startMs + hourMs / 2, rawTimestamp: startMs + hourMs / 2, rate: -0.01, rateType: "Regular",
		}] }],
	}, false);
	assert.equal(nearMargin.hourlyStress?.earlyExtreme.liquidation, true);
	assert.equal(nearMargin.hourlyStress?.lateExtreme.liquidation, false);
	assert.ok(nearMargin.hourlyStress);
	assert.ok(nearMargin.hourlyStress.earlyExtreme.netPnlUsdt < nearMargin.hourlyStress.lateExtreme.netPnlUsdt);

	// Same-ms boundary bounds check on a non-liquidated run: conservative < optimistic
	const nonLiqRes = computeHistoricalReplayCore({ ...computeInput, initialBalancePerVenueUsdt: 2000 }, false);
	assert.equal(nonLiqRes.totals.anyVenueLiquidationTriggered, false);
	assert.equal(nonLiqRes.totals.sameMsAmbiguousEventCount, 1);
	assert.ok((nonLiqRes.totals.sameMsOptimisticNetPnlUsdt ?? 0) > (nonLiqRes.totals.sameMsConservativeNetPnlUsdt ?? 0));

	// P1-6: R1+ missing 1H candles must NOT fabricate netTotalPnlUsdt as 0!
	const missingCandlesR1 = computeHistoricalReplayCore({
		...computeInput,
		initialBalancePerVenueUsdt: 2000,
		legs: [{ ...computeInput.legs[0], longCandles: [] }],
	}, false);
	assert.equal(missingCandlesR1.totals.pricePnlComplete, false);
	assert.equal(missingCandlesR1.totals.pricePnlUsdt, null);
	assert.equal(missingCandlesR1.totals.netTotalPnlUsdt, null);

	// P0-3: OKX business error code 50011 with empty data[] MUST be marked incomplete; 1H kline single missing hour MUST be marked incomplete!
	const okxRateErr = await fetchVerifiedResearchFundingHistory("okx", "BTC", nowMs - dayMs, nowMs, {
		nowMs,
		reserveBudget: () => true,
		fetcher: async () => ({ code: "50011", msg: "Too Many Requests", data: [] }),
	});
	assert.equal(okxRateErr.meta.status, "incomplete");
	assert.ok(okxRateErr.meta.gaps.some((g) => g.includes("okx_api_error:50011")));

	const singleMissingHour = await fetchVerifiedResearchHourlyKlines("binance", "BTC", nowMs - 3 * hourMs, nowMs, {
		nowMs,
		reserveBudget: () => true,
		fetcher: async () => [
			[nowMs - 3 * hourMs, "100", "101", "99", "100", "10"],
			// missing nowMs - 2 * hourMs (1-hour gap -> diff = 2h > 1h!)
			[nowMs - 1 * hourMs, "100", "102", "99", "101", "10"],
			[nowMs, "101", "103", "100", "102", "10"],
		],
	});
	assert.equal(singleMissingHour.meta.status, "incomplete");
	assert.ok(singleMissingHour.meta.gaps.some((g) => g.startsWith("kline_missing_hours:")));
	const cutStart = nowMs - 3 * hourMs;
	const cutRows = [0, 1, 2, 3].map(i => [cutStart + i * hourMs, "100", "101", i % 3 ? "99" : "1", "100", "10"]);
	const trimmed = await fetchVerifiedResearchHourlyKlines("binance", "BTC", cutStart + 35 * 60_000, nowMs + 300_000, {
		nowMs: nowMs + 300_000, reserveBudget: () => true, fetcher: async () => cutRows,
	});
	assert.equal(trimmed.meta.status, "complete");
	assert.deepEqual(trimmed.records.map(r => r.timeMs), [cutStart + hourMs, cutStart + 2 * hourMs]);
	assert.equal((await fetchVerifiedResearchHourlyKlines("binance", "BTC", cutStart, nowMs, {
		nowMs, reserveBudget: () => true, fetcher: async () => cutRows.slice(1),
	})).meta.status, "incomplete", "one missing leading hour matters");
	assert.equal((await fetchVerifiedResearchHourlyKlines("okx", "BTC", cutStart, nowMs, {
		nowMs, reserveBudget: () => true, fetcher: async () => ({ code: "0", data: cutRows.slice(0, 3).map(r => [...r, "", "", "0"]) }),
	})).meta.status, "incomplete", "unconfirmed OKX hourly bars are not final");

	// Settled-rate-only bias disclosure check
	assert.ok(workerRes.biasDisclosures.some((d) => d.includes("settled_rate_only_no_lookahead_selection")));
	assert.ok(workerRes.biasDisclosures.some((d) => d.includes("post_hoc_selection_bias")));

	// 5. R2 missing depth archive marks incomplete; R3 separates forward simulation vs actual records
	const r2NoArchive = computeHistoricalReplayCore({ ...computeInput, tier: "R2" }, false);
	assert.equal(r2NoArchive.dataStatus, "incomplete");
	assert.ok(r2NoArchive.gaps.some((g) => g.includes("missing_r2_quote_depth_archive")));

	const r3Res = computeHistoricalReplayCore({
		...computeInput,
		tier: "R3",
		actualRecords: [
			{ recordId: "f1", timeMs: endMs, symbol: "SOL", netPnlUsdt: 12.5, feeUsdt: 1, fundingUsdt: 3, source: "forward_simulation" },
			{ recordId: "a1", timeMs: endMs, symbol: "SOL", netPnlUsdt: 9.2, feeUsdt: 1.2, fundingUsdt: 2.8, source: "actual_order_bill" },
		],
	}, false);
	assert.equal(r3Res.r3Comparison?.forwardSimulatedCount, 1);
	assert.equal(r3Res.r3Comparison?.actualRecordCount, 1);
	assert.equal(r3Res.r3Comparison?.forwardSimulatedNetPnlUsdt, 12.5);
	assert.equal(r3Res.r3Comparison?.actualNetPnlUsdt, 9.2);

	// 6. Worker abort cancellation immediately rejects with `cancelled`
	const ac = new AbortController();
	ac.abort();
	await assert.rejects(() => runHistoricalReplayInWorker(computeInput, { signal: ac.signal }), /cancelled/);

	// 7. End-to-end research route integration (`POST /runs` with `historical_replay` + `/apply` 403)
	const db = createClient({ url: ":memory:" });
	const mf = await registerImmutableManifest(db, {
		principalKey: "p1",
		environment: "test",
		scope: "binance",
		board: "gainers",
		viewMode: "curated",
		mode: "parity",
		assetClass: "crypto_perp",
		ruleVersion: "curated-v1",
		selectedAt: nowMs - 10_000,
		dataAvailableAt: nowMs - 9_000,
		candidates: [
			{ symbol: "BTC", candidateKey: "single:binance:crypto_perp:BTC", selectionId: null, scope: "binance", board: "gainers", assetClass: "crypto_perp", exchange: "binance", role: "core_long", weightPct: 60, observedAt: nowMs, price: 50000 },
			{ symbol: "DOGE", candidateKey: "single:binance:crypto_perp:DOGE", selectionId: null, scope: "binance", board: "gainers", assetClass: "crypto_perp", exchange: "binance", role: "watch", weightPct: 20, observedAt: nowMs, price: 0.2 },
		],
		comparisonGroup: { rawTopSymbols: ["BTC", "DOGE"], curatedTopSymbols: ["BTC"] },
	}, nowMs);

	const validated = validateWeightedManifestPool(mf as BoardResearchManifest);
	assert.equal(validated.active.length, 1);
	assert.equal(validated.cashPct, 40);
	assert.equal(validated.excluded.length, 1);

	const mockFetcher = async (url: string) => {
		if (url.includes("fundingRate")) {
			return [
				{ symbol: "BTCUSDT", fundingTime: nowMs - 16 * hourMs, fundingRate: "0.0001" },
				{ symbol: "BTCUSDT", fundingTime: nowMs - 8 * hourMs, fundingRate: "0.0002" },
			];
		}
		return [
			[nowMs - 24 * hourMs, "50000", "51000", "49500", "50500", "100"],
			[nowMs - 12 * hourMs, "50500", "51500", "50000", "51000", "120"],
			[nowMs, "51000", "52000", "50800", "51500", "150"],
		];
	};

	const { run, done } = await executeBoardResearchRun(
		db,
		{
			principalKey: "p1",
			manifestId: mf.manifestId,
			researchRunType: "historical_replay",
			replayTier: "R1",
			lookbackDays: 1,
		},
		{
			now: () => nowMs,
			replayFetcher: mockFetcher,
			replayReserveBudget: () => true,
		},
	);
	assert.equal(run.canApplyToLive, false);
	const completed = await done;
	assert.equal(completed.status, "completed");
	const hr = completed.historicalReplay as any;
	assert.equal(hr.replayTier, "R1");
	assert.equal(hr.executedInWorker, true);
	assert.equal(hr.weightsAudit.cashPct, 40);
	assert.equal(hr.weightsAudit.excludedItems.length, 1);

	// Route test: /runs/:id/apply MUST return 403
	const researchApp = createBoardResearchRoutes(db, () => undefined, {
		resolvePrincipalKey: () => "p1",
		isConfigReadOnly: () => false,
		runDeps: {
			now: () => nowMs,
			replayFetcher: mockFetcher,
			replayReserveBudget: () => true,
		},
	});
	const applyDenied = await researchApp.request(`/runs/${completed.runId}/apply`, { method: "POST" });
	assert.equal(applyDenied.status, 403);

	// P1-5: HTTP client MUST NOT be allowed to forge verified `actual_order_bill` records (403)
	const forgedR3 = await researchApp.request("/runs", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({
			manifestId: mf.manifestId,
			researchRunType: "historical_replay",
			replayTier: "R3",
			actualRecords: [{ recordId: "fake", timeMs: nowMs, symbol: "BTC", netPnlUsdt: 999, source: "actual_order_bill" }],
		}),
	});
	assert.equal(forgedR3.status, 403);

	// P1-5: Empty active pool (all watch/avoid) rejected with 422
	const allWatchMf = await registerImmutableManifest(db, {
		principalKey: "p1",
		environment: "test",
		scope: "binance",
		board: "gainers",
		viewMode: "curated",
		mode: "parity",
		assetClass: "crypto_perp",
		ruleVersion: "curated-v1",
		selectedAt: nowMs - 10_000,
		dataAvailableAt: nowMs - 9_000,
		candidates: [
			{ symbol: "DOGE", candidateKey: "single:binance:crypto_perp:DOGE", selectionId: null, scope: "binance", board: "gainers", assetClass: "crypto_perp", exchange: "binance", role: "watch", weightPct: 0, observedAt: nowMs, price: 0.2 },
		],
		comparisonGroup: { rawTopSymbols: ["DOGE"], curatedTopSymbols: [] },
	}, nowMs);
	const emptyPoolResp = await researchApp.request("/runs", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ manifestId: allWatchMf.manifestId, researchRunType: "historical_replay", replayTier: "R0" }),
	});
	assert.equal(emptyPoolResp.status, 422);

	// Also verify kline duplicate conflict marks incomplete
	const dupKline = await fetchVerifiedResearchHourlyKlines(
		"binance",
		"BTC",
		nowMs - 4 * hourMs,
		nowMs,
		{
			nowMs,
			reserveBudget: () => true,
			fetcher: async () => [
				[nowMs - 2 * hourMs, "100", "105", "99", "102", "10"],
				[nowMs - 2 * hourMs, "100", "105", "99", "109", "10"], // conflicting close!
			],
		},
	);
	assert.equal(dupKline.meta.status, "incomplete");
	assert.ok(dupKline.meta.gaps.includes("kline_duplicate_conflict"));

	// Direct manifest replay smoke
	const directReplay = await executeManifestHistoricalReplay(
		mf,
		{
			active: validated.active,
			weightsAudit: {
				longWeightPct: validated.longWeightPct,
				shortWeightPct: validated.shortWeightPct,
				grossWeightPct: validated.grossWeightPct,
				netExposurePct: validated.netExposurePct,
				cashPct: validated.cashPct,
				overAllocated: validated.overAllocated,
				excludedItems: validated.excluded,
			},
		},
		{
			tier: "R0",
			lookbackDays: 1,
			nowMs,
			fetcher: mockFetcher,
			reserveBudget: () => true,
		},
	);
	assert.equal(directReplay.replayTier, "R0");
	assert.equal(directReplay.totals.pricePnlUsdt, null);
}

async function main() {
	await testCounterexampleAndBruteForceOracle();
	await testRoundingBudgetDepthMarginAndUnproven();
	await testPaperSimulatorRoutesAndIsolation();
	await testTieredHistoricalReplayAndWorker();
	console.log("PASS arbPaperAndReplay.test.ts");
}

main().catch((err) => {
	console.error("FAIL arbPaperAndReplay.test.ts:", err);
	process.exit(1);
});
