import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient } from "@libsql/client";
import { bootstrapSchema } from "../../src/database/bootstrapSchema";
import { CREATE_TABLES_SQL } from "../../src/database/schema";
import { capturePortfolio } from "../../src/portfolio/capture";
import {
	type CounterfactualCandle,
	archiveExcessCounterfactualCases,
	evaluateCounterfactualChoice,
	featureSimilarity,
	retrieveCounterfactualCases,
	saveCounterfactualCase,
	settlePendingCounterfactualCases,
} from "../../src/portfolio/counterfactualCases";
import { baseline } from "../../src/portfolio/planner";
import { defaults } from "../../src/portfolio/policy";
import { evaluatePortfolio } from "../../src/portfolio/runtime";
import { initPortfolio, saveConfiguration } from "../../src/portfolio/store";

const db = createClient({
	url: `file:${join(mkdtempSync(join(tmpdir(), "portfolio-cf-")), "test.db").replaceAll("\\", "/")}`,
});

const dayMs = 24 * 3600_000;
const tDay1 = Date.UTC(2026, 3, 10, 12);
const tDay5 = tDay1 + 4 * dayMs;

const makeClient = (nowMs: number, solSlope = 0.06) => ({
	getPositions: async () => [],
	getPendingOrderRisk: async () => [],
	getFuturesAccount: async () => ({ total: 500, available: 450 }),
	getFuturesCandles: async (symbol: string) =>
		Array.from({ length: 80 }, (_, i) => {
			const c = 100 + (i - 79) * (symbol.startsWith("SOL") ? solSlope : 0.01);
			return {
				t: nowMs - (80 - i) * 3600_000,
				o: c,
				h: c + 1,
				l: c - 1,
				c,
				v: 100,
				tbv: 60,
			};
		}),
	getOrderBook: async () => ({
		bids: [{ p: 99.99, s: 10 }],
		asks: [{ p: 100, s: 10 }],
	}),
	getContractInfo: async () => ({
		priceTick: 0.01,
		lotSize: 0.001,
		orderSizeMin: 0.001,
		orderSizeMax: 100,
		quantoMultiplier: 1,
		minNotional: 5,
	}),
	getOpenInterest: async () => ({ openInterest: 50 }),
	getFundingRate: async () => ({ r: 0 }),
});

const origRestingEnv = process.env.LLM_RESTING_LIMIT_ORDER_ENABLED;
process.env.LLM_RESTING_LIMIT_ORDER_ENABLED = "true";

try {
	await db.executeMultiple(CREATE_TABLES_SQL);
	await bootstrapSchema(db);
	await initPortfolio(db);

	const config = await saveConfiguration(db, {
		...defaults,
		mode: "shadow",
		resting: true,
		counterfactualRecall: true,
	});

	const captureAt = (cycle: string, nowMs: number, solSlope = 0.06) =>
		capturePortfolio({
			db,
			client: makeClient(nowMs, solSlope) as unknown as Parameters<
				typeof capturePortfolio
			>[0]["client"],
			...config,
			cycle,
			allowed: ["ETH", "SOL", "BTC"],
			now: () => nowMs,
			eventRisk: async () => ({ blocked: false, reasons: [] }),
			risk: () =>
				({
					status: "verified",
					basis: "exchange_equity",
					currentEquity: 500,
					remainingLossCapacity: null,
					blockNew: false,
					warn: false,
					observedAt: new Date(nowMs).toISOString(),
				}) as unknown as ReturnType<
					NonNullable<Parameters<typeof capturePortfolio>[0]["risk"]>
				>,
		});

	// 1. Run a shadow cycle on Day 1 where SOL is selected (ioc) and ETH is waited.
	const snapDay1 = await captureAt("cf-day1", tDay1);
	const planDay1 = baseline(snapDay1);
	const solCand = snapDay1.candidates.find((c) => c.quote.symbol === "SOL");
	const ethCand = snapDay1.candidates.find((c) => c.quote.symbol === "ETH");
	assert(solCand && ethCand);

	for (const ch of planDay1.choices) {
		if (ch.candidateId === solCand.id) {
			ch.action = "select";
			ch.execution = "ioc";
			ch.reasonCode = "relative_strength";
			ch.rationale = "SOL leads 24h momentum with clean spread";
		} else if (ch.candidateId === ethCand.id) {
			ch.action = "wait";
			ch.ruleId = ethCand.ruleId;
			ch.waitFor = "pullback below 99.8";
			ch.reasonCode = "structure";
			ch.rationale = "ETH structure lags SOL";
		} else {
			ch.action = "reject";
			ch.reasonCode = "risk";
		}
	}
	planDay1.preferred = solCand.id;

	const evalDay1 = await evaluatePortfolio(db, snapDay1, {
		now: () => tDay1,
		assertCurrent: async () => {},
		complete: async () => ({
			text: JSON.stringify(planDay1),
			model: "fixture",
			usage: {},
		}),
	});
	assert.equal(evalDay1.reasonCode, "portfolio_shadow");

	// 2. Unit check: GTX vs IOC counterfactual executionDeltaR when maker fills then rallies vs misses.
	const gtxPlan = structuredClone(planDay1);
	const solGtxChoice = gtxPlan.choices.find(
		(c) => c.candidateId === solCand.id,
	);
	assert(solGtxChoice && solCand.makerPrice);
	solGtxChoice.execution = "gtx";

	const rallyNoPullback: CounterfactualCandle[] = Array.from(
		{ length: 6 },
		(_, i) => ({
			open: 100.5 + i * 1.2,
			high: 101.5 + i * 1.2,
			low: 100.2 + i * 1.2, // never pulls back to makerPrice (< 100)
			close: 101.2 + i * 1.2,
			timestampMs: tDay1 + (i + 1) * 3600_000,
		}),
	);
	const missedGtx = evaluateCounterfactualChoice({
		snapshot: snapDay1,
		proposal: gtxPlan,
		candidateId: solCand.id,
		futureCandles: rallyNoPullback,
	});
	assert(missedGtx);
	assert.equal(missedGtx.actionR, 0);
	assert(missedGtx.executionDeltaR !== null && missedGtx.executionDeltaR < 0);

	// 3. Batch settle Day 1 cycle: SOL stops out (-1R -> negative deltaR), ETH drops too (wait avoided loss -> positive deltaR).
	const stopOutBars = (baseMs: number): CounterfactualCandle[] => [
		{
			open: 100,
			high: 100.4,
			low: 95, // hits stop on both SOL and ETH
			close: 96,
			timestampMs: baseMs + 3600_000,
		},
		{
			open: 96,
			high: 97,
			low: 94,
			close: 95,
			timestampMs: baseMs + 2 * 3600_000,
		},
	];
	const settled = await settlePendingCounterfactualCases(db, {
		environment: snapDay1.environment,
		now: tDay1 + dayMs + 3600_000,
		horizonMs: dayMs,
		loadFutureCandles: async (_symbol, afterMs) => stopOutBars(afterMs),
	});
	assert.equal(settled.cyclesProcessed, 1);
	assert.equal(settled.casesSaved, 3);

	// Idempotent second run writes 0 new cases.
	const settledAgain = await settlePendingCounterfactualCases(db, {
		environment: snapDay1.environment,
		now: tDay1 + dayMs + 3600_000,
		horizonMs: dayMs,
		loadFutureCandles: async (_symbol, afterMs) => stopOutBars(afterMs),
	});
	assert.equal(settledAgain.casesSaved, 0);

	// 4. Anti-leakage check: a cycle within 24h overlap window retrieves 0 cases.
	const snapOverlap = await captureAt("cf-overlap", tDay1 + 12 * 3600_000);
	const overlapCases = await retrieveCounterfactualCases(db, snapOverlap);
	assert.equal(overlapCases.length, 0);

	// 5. Day 5 cycle (outside overlap & after settledAt) retrieves balanced positive/negative cases
	//    and injects them BEFORE "快照：" in portfolioPrompt.
	const snapDay5 = await captureAt("cf-day5", tDay5);
	const recalled = await retrieveCounterfactualCases(db, snapDay5, {
		perSide: 3,
	});
	assert(recalled.some((c) => c.polarity === "positive"));
	assert(recalled.some((c) => c.polarity === "negative"));
	assert(recalled.every((c) => c.similarity > 0));

	let seenPrompt = "";
	const evalDay5 = await evaluatePortfolio(db, snapDay5, {
		now: () => tDay5,
		assertCurrent: async () => {},
		complete: async (prompt) => {
			seenPrompt = prompt;
			return {
				text: JSON.stringify(baseline(snapDay5)),
				model: "fixture",
				usage: {},
			};
		},
	});
	assert.equal(evalDay5.reasonCode, "portfolio_shadow");
	const cfIdx = seenPrompt.indexOf("历史反事实决策档案");
	const snapIdx = seenPrompt.indexOf("快照：");
	assert(cfIdx > 0 && snapIdx > cfIdx);

	// 6. Similarity unit sanity check (identical features = 1, mismatched = lower).
	const fA = {
		"market.return4h": 0.02,
		"vp.location": "above_vah",
		"flow.divergence": "bullish",
	};
	const fB = {
		"market.return4h": -0.02,
		"vp.location": "below_val",
		"flow.divergence": "bearish",
	};
	assert.equal(featureSimilarity(fA, fA), 1);
	assert.equal(featureSimilarity(fA, fB), 0);

	// 7. Diversity-preserving archival compression keeps diverse set and archives excess without deletion.
	for (let i = 0; i < 14; i++) {
		await saveCounterfactualCase(
			db,
			{
				id: `bulk-pos-${i}`,
				environment: snapDay1.environment,
				cycleId: `bulk-cycle-${i}`,
				symbol: i % 3 === 0 ? "BTC" : i % 3 === 1 ? "ETH" : "SOL",
				side: i % 2 === 0 ? "long" : "short",
				mode: "shadow",
				asOf: tDay1 - (i + 2) * dayMs,
				settledAt: tDay1 - (i + 1) * dayMs,
				action: i % 2 === 0 ? "select" : "wait",
				execution: i % 2 === 0 ? "ioc" : null,
				reasonCode: i % 2 === 0 ? "relative_strength" : "structure",
				stance: "normal",
				rationale: `bulk ${i}`,
				deltaR: 0.5 + i * 0.1,
				actionR: 0.5 + i * 0.1,
				counterfactualR: 0,
				executionDeltaR: null,
				mfeR: 1.5,
				maeR: -0.2,
				horizonBars: 24,
				features: fA,
				archived: false,
			},
			tDay5,
		);
	}
	const compressed = await archiveExcessCounterfactualCases(
		db,
		snapDay1.environment,
		{ triggerCount: 12, keepCount: 8 },
	);
	assert(compressed.archivedPositive > 0);
	const activePos = await db.execute({
		sql: "SELECT COUNT(*) n FROM ai_portfolio_counterfactual_cases WHERE environment=? AND archived=0 AND delta_r>0",
		args: [snapDay1.environment],
	});
	const archivedPos = await db.execute({
		sql: "SELECT COUNT(*) n FROM ai_portfolio_counterfactual_cases WHERE environment=? AND archived=1 AND delta_r>0",
		args: [snapDay1.environment],
	});
	assert.equal(Number(activePos.rows[0].n), 8);
	assert.equal(Number(archivedPos.rows[0].n), compressed.archivedPositive);

	console.log("PASS portfolioCounterfactualCases.test.ts");
} finally {
	if (origRestingEnv === undefined) {
		process.env.LLM_RESTING_LIMIT_ORDER_ENABLED = undefined;
	} else {
		process.env.LLM_RESTING_LIMIT_ORDER_ENABLED = origRestingEnv;
	}
	db.close();
}
