import "./helpers/offlineTrading.mjs";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient } from "@libsql/client";
import { CREATE_TABLES_SQL } from "../../src/database/schema";
import { initPortfolio } from "../../src/portfolio/store";
import {
	DEFAULT_ADAPTATION_KNOBS,
	buildRecentPerformanceFeedback,
	manualRollbackAdaptation,
	readAdaptationState,
	runPortfolioAdaptationCycle,
	setAdaptationAutoPromote,
	summarizePortfolioAdaptation,
} from "../../src/portfolio/adaptation";
import {
	evaluateReviewCounterfactual,
	saveCounterfactualCase,
	saveReviewCounterfactual,
	type CounterfactualCandle,
} from "../../src/portfolio/counterfactualCases";
import { buildPortfolioSnapshot, type Market } from "../../src/portfolio/snapshot";
import { portfolioPrompt } from "../../src/portfolio/planner";
import { createDecisionDispatchRoutes } from "../../src/api/decisionDispatchRoutes";
import { quantEnvironment } from "../../src/quant/environment";

Object.assign(process.env, {
	EXCHANGE: "binance",
	BINANCE_API_KEY: "offline-adapt-test",
	BINANCE_USE_TESTNET: "true",
});

const DAY = 86_400_000;
const HOUR = 3_600_000;

async function main() {
	const file = join(mkdtempSync(join(tmpdir(), "portfolio-adapt-")), "test.db").replaceAll("\\", "/");
	const db = createClient({ url: `file:${file}` });
	await db.executeMultiple(CREATE_TABLES_SQL);
	await initPortfolio(db);
	const env = quantEnvironment().id;
	const baseNow = Date.now();

	// 1. Mid-trade review counterfactual evaluation (tighten_stop saved profit vs wicked out, reduce, close, add)
	{
		const holding: any = {
			uid: "SOL-long-1",
			symbol: "SOL",
			side: "long",
			entry: 100,
			mark: 106,
			stop: 95,
			takeProfit: 115,
			thesis: { id: "t1", invalidAt: 95, expires: baseNow + DAY, reason: "trend" },
			profitControls: { unrealizedR: 1.2 },
		};
		// Price reverses from 106 back down to 94 -> tightening stop to 100.12 SAVES ~+1R!
		const reversalCandles: CounterfactualCandle[] = [
			{ open: 106, high: 106.5, low: 100, close: 100.5, timestampMs: baseNow + HOUR },
			{ open: 100.5, high: 101, low: 94, close: 94.5, timestampMs: baseNow + 2 * HOUR },
		];
		const recSave = evaluateReviewCounterfactual({
			environment: env,
			cycleId: "c-rev-1",
			asOf: baseNow,
			holding,
			review: {
				positionUid: "SOL-long-1",
				action: "tighten_stop",
				thesis: "intact",
				evidenceIds: ["position-SOL-long-1"],
				stopTier: "breakeven",
			},
			receipt: { oldStop: 95, newStop: 100.12, tier: "breakeven" },
			costBps: 24,
			futureCandles: reversalCandles,
		});
		assert(recSave && recSave.deltaR > 0.9, `expected positive deltaR for saved profit, got ${recSave?.deltaR}`);

		// Price dips to 100.0 (wicks out breakeven) then rallies to 116 (TP 3R) -> premature breakeven LOST ~3R!
		const wickThenRally: CounterfactualCandle[] = [
			{ open: 106, high: 106.5, low: 100.0, close: 103, timestampMs: baseNow + HOUR },
			{ open: 103, high: 116, low: 102.5, close: 115.5, timestampMs: baseNow + 2 * HOUR },
		];
		const recWick = evaluateReviewCounterfactual({
			environment: env,
			cycleId: "c-rev-2",
			asOf: baseNow,
			holding,
			review: {
				positionUid: "SOL-long-1",
				action: "tighten_stop",
				thesis: "intact",
				evidenceIds: ["position-SOL-long-1"],
				stopTier: "breakeven",
			},
			receipt: { oldStop: 95, newStop: 100.12, tier: "breakeven" },
			costBps: 24,
			futureCandles: wickThenRally,
		});
		assert(recWick && recWick.deltaR < -2.5, `expected negative deltaR for premature breakeven, got ${recWick?.deltaR}`);

		// Partial reduce (half) before reversal -> saves profit (+deltaR)
		const recReduce = evaluateReviewCounterfactual({
			environment: env,
			cycleId: "c-rev-3",
			asOf: baseNow,
			holding,
			review: {
				positionUid: "SOL-long-1",
				action: "reduce",
				thesis: "intact",
				evidenceIds: ["position-SOL-long-1"],
				reduction: "half",
			},
			receipt: {},
			costBps: 24,
			futureCandles: reversalCandles,
		});
		assert(recReduce && recReduce.deltaR > 0.8, `expected positive deltaR for timely half reduce, got ${recReduce?.deltaR}`);
		console.log("PASS mid-trade review counterfactual evaluator (tighten_stop / reduce)");
	}

	// 2. Small-sample guard: < 20 samples must NOT create Challenger
	for (let i = 0; i < 6; i++) {
		await saveCounterfactualCase(
			db,
			{
				id: `small-${i}`,
				environment: env,
				cycleId: `cy-small-${i}`,
				symbol: "BTC",
				side: "long",
				mode: "execute",
				asOf: baseNow - 5 * DAY + i * HOUR,
				settledAt: baseNow - 4 * DAY + i * HOUR,
				action: "select",
				execution: "ioc",
				reasonCode: "relative_strength",
				stance: "normal",
				rationale: "test",
				deltaR: -0.6,
				actionR: -0.6,
				counterfactualR: 0,
				executionDeltaR: 0.4,
				mfeR: 0.3,
				maeR: -0.9,
				horizonBars: 24,
				features: { return4h: 0.02 },
				archived: false,
			},
			baseNow,
		);
	}
	const smallCycle = await runPortfolioAdaptationCycle(db, { environment: env, now: baseNow });
	assert.equal(smallCycle.action, "noop", "must NOT propose challenger when totalEvidence < 20");
	assert.equal(smallCycle.state.championVersion, 1);
	assert.equal(smallCycle.state.challenger, null);

	// 3. Accumulate >= 20 samples across >= 4 days showing strong GTX edge + premature breakeven -> Challenger created!
	for (let i = 6; i < 16; i++) {
		await saveCounterfactualCase(
			db,
			{
				id: `train-${i}`,
				environment: env,
				cycleId: `cy-train-${i}`,
				symbol: "ETH",
				side: "long",
				mode: "execute",
				asOf: baseNow - 5 * DAY + i * 3 * HOUR,
				settledAt: baseNow - 3 * DAY + i * 3 * HOUR,
				action: "select",
				execution: "ioc",
				reasonCode: "relative_strength",
				stance: "normal",
				rationale: "test",
				deltaR: 0.1,
				actionR: 0.1,
				counterfactualR: 0,
				executionDeltaR: 0.35, // GTX beats IOC by +0.35R!
				mfeR: 1.8,
				maeR: -0.5,
				horizonBars: 24,
				features: { return4h: 0.02 },
				archived: false,
			},
			baseNow,
		);
	}
	for (let i = 0; i < 8; i++) {
		await saveReviewCounterfactual(
			db,
			{
				id: `rev-train-${i}`,
				environment: env,
				cycleId: `cy-rev-train-${i}`,
				positionUid: `p-${i}`,
				symbol: "SOL",
				side: "long",
				action: "tighten_stop",
				detail: "breakeven",
				unrealizedR: 0.85,
				actionR: 0.0,
				counterfactualR: 0.6,
				deltaR: -0.6, // premature breakeven hurting by -0.6R!
				asOf: baseNow - 2 * DAY + i * HOUR,
				settledAt: baseNow - DAY + i * HOUR,
				horizonBars: 24,
			},
			baseNow,
		);
	}

	const feedback = await buildRecentPerformanceFeedback(db, env, baseNow, 14);
	assert.equal(feedback.sampleSufficient, true);
	assert.equal(feedback.reviewCounterfactuals.tighten_stop.count, 8);
	assert(feedback.entryCounterfactuals.gtxVsIocAvgDeltaR! > 0.3);

	const created = await runPortfolioAdaptationCycle(db, {
		environment: env,
		now: baseNow,
		minShadowSamples: 6,
	});
	assert.equal(created.action, "challenger_created");
	assert(created.state.challenger, "Challenger must be created");
	assert.equal(created.state.challenger!.proposedKnobs.executionBias, "prefer_gtx");
	assert.equal(created.state.challenger!.proposedKnobs.breakevenMinR, 0.95);
	assert.equal(created.state.championVersion, 1, "Champion must stay v1 until shadow validation passes");

	// 4. Out-of-sample shadow validation (strictly settled AFTER challenger.createdAt) -> Auto-Promote to v2!
	const shadowStart = baseNow + HOUR;
	for (let i = 0; i < 4; i++) {
		await saveCounterfactualCase(
			db,
			{
				id: `oos-entry-${i}`,
				environment: env,
				cycleId: `cy-oos-${i}`,
				symbol: "SOL",
				side: "long",
				mode: "execute",
				asOf: shadowStart + i * HOUR,
				settledAt: shadowStart + (i + 1) * HOUR,
				action: "select",
				execution: "ioc",
				reasonCode: "relative_strength",
				stance: "normal",
				rationale: "oos",
				deltaR: 0.2,
				actionR: 0.2,
				counterfactualR: 0,
				executionDeltaR: 0.3, // prefer_gtx wins +0.3R each
				mfeR: 1.5,
				maeR: -0.4,
				horizonBars: 24,
				features: { return4h: 0.02 },
				archived: false,
			},
			shadowStart + 10 * HOUR,
		);
	}
	for (let i = 0; i < 2; i++) {
		await saveReviewCounterfactual(
			db,
			{
				id: `oos-rev-${i}`,
				environment: env,
				cycleId: `cy-oos-rev-${i}`,
				positionUid: `p-oos-${i}`,
				symbol: "SOL",
				side: "long",
				action: "tighten_stop",
				detail: "breakeven",
				unrealizedR: 0.85, // Champion (0.8R) allows premature breakeven (0R); Challenger (0.95R) skips it -> +0.5R!
				actionR: 0.0,
				counterfactualR: 0.5,
				deltaR: -0.5,
				asOf: shadowStart + (i + 5) * HOUR,
				settledAt: shadowStart + (i + 6) * HOUR,
				horizonBars: 24,
			},
			shadowStart + 10 * HOUR,
		);
	}

	const promoted = await runPortfolioAdaptationCycle(db, {
		environment: env,
		now: shadowStart + 12 * HOUR,
		minShadowSamples: 6,
	});
	assert.equal(promoted.action, "auto_promoted");
	assert.equal(promoted.state.championVersion, 2);
	assert.equal(promoted.state.championKnobs.executionBias, "prefer_gtx");
	assert.equal(promoted.state.championKnobs.breakevenMinR, 0.95);
	assert.equal(promoted.state.challenger, null);
	assert.deepEqual(promoted.state.previousChampionKnobs, DEFAULT_ADAPTATION_KNOBS);
	console.log("PASS out-of-sample shadow validation auto-promotes Challenger to Champion v2");

	// 5. Verify prompt injection & snapshot knobs propagation
	const hourlyStart = Math.floor(baseNow / HOUR) * HOUR - 80 * HOUR;
	const mkMarket = (symbol: string, last: number): Market => ({
		symbol,
		hourly: Array.from({ length: 80 }, (_, i) => ({
			t: Math.floor((hourlyStart + i * HOUR) / 1000),
			o: last * 0.98,
			h: last * 1.01,
			l: last * 0.97,
			c: last,
			v: 1000,
		})),
		observedAt: baseNow - 1000,
		bid: last * 0.9999,
		ask: last * 1.0001,
		buyCapacity: 100_000,
		sellCapacity: 100_000,
		tick: 0.01,
		step: 0.1,
		min: 0.1,
		max: 10_000,
		multiplier: 1,
		minNotional: 5,
		funding: 0.0001,
		openInterest: 1_000_000,
	});
	const snapWithV2 = await buildPortfolioSnapshot({
		environment: env,
		epoch: "ep-1",
		cycle: "500",
		asOf: baseNow,
		policy: {
			mode: "execute",
			resting: true,
			riskPercent: 1,
			costBps: 24,
			maxSpreadBps: 10,
			tradeLoss: 80,
			accountLoss: 300,
			aiLoss: 150,
			dailyLoss: 300,
			groupLoss: 120,
			strategyLoss: 150,
			grossLimit: 20_000,
			sideLimit: 12_500,
			symbolLimit: 5_000,
			marginLimit: 1_250,
			leverage: 2,
			ttlSeconds: 90,
		},
		adaptation: {
			version: promoted.state.championVersion,
			knobs: promoted.state.championKnobs,
		},
		account: {
			basis: "binance_testnet",
			asOf: baseNow - 1000,
			equity: 5000,
			wallet: 5000,
			available: 4000,
			dailyLoss: 0,
			remainingLoss: 500,
			blocked: false,
			warn: false,
			maxPositions: 5,
			aiSlots: 3,
			aiLeverage: 2,
			held: 0,
			reserved: 0,
			aiHeld: 0,
			aiReserved: 0,
		},
		allowed: ["BTC", "ETH"],
		holdings: [],
		orders: [],
		markets: [mkMarket("BTC", 60000), mkMarket("ETH", 2000)],
		blocks: [],
		events: [],
	});
	const prompt = portfolioPrompt(snapWithV2, [], [], feedback);
	assert(prompt.includes("策略版本 v2"), "prompt must include adapted version v2 execution bias");
	assert(prompt.includes("近期组合实盘与反事实表现摘要"), "prompt must include L1 recent performance feedback");

	// 6. Post-promotion degradation -> Automatic Rollback back to previousChampionKnobs (v3)!
	const degradeStart = promoted.state.championActivatedAt + HOUR;
	for (let i = 0; i < 8; i++) {
		await saveCounterfactualCase(
			db,
			{
				id: `degrade-${i}`,
				environment: env,
				cycleId: `cy-deg-${i}`,
				symbol: "BTC",
				side: "long",
				mode: "execute",
				asOf: degradeStart + i * HOUR,
				settledAt: degradeStart + (i + 1) * HOUR,
				action: "select",
				execution: "gtx",
				reasonCode: "relative_strength",
				stance: "normal",
				rationale: "deg",
				deltaR: -0.45,
				actionR: -0.45,
				counterfactualR: 0,
				executionDeltaR: -0.2,
				mfeR: 0.2,
				maeR: -0.8,
				horizonBars: 24,
				features: { return4h: 0.02 },
				archived: false,
			},
			degradeStart + 10 * HOUR,
		);
	}
	const rolled = await runPortfolioAdaptationCycle(db, {
		environment: env,
		now: degradeStart + 12 * HOUR,
	});
	assert.equal(rolled.action, "auto_rollback");
	assert.equal(rolled.state.championVersion, 3);
	assert.deepEqual(rolled.state.championKnobs, DEFAULT_ADAPTATION_KNOBS);
	console.log("PASS post-promotion degradation triggers automatic rollback to prior stable knobs");

	// 7. API endpoints: GET /portfolio/adaptation, PUT /portfolio/adaptation/config, POST /portfolio/adaptation/rollback
	const app = createDecisionDispatchRoutes(
		(c) => (c.req.header("Authorization") === "Bearer ok" ? undefined : c.json({ success: false }, 403)),
		db,
	);
	const rGet = await (await app.request("http://localhost/portfolio/adaptation", { headers: { Authorization: "Bearer ok" } })).json() as any;
	assert.equal(rGet.success, true);
	assert.equal(rGet.state.championVersion, 3);
	assert(rGet.events.length >= 3);

	const rPut = await (await app.request("http://localhost/portfolio/adaptation/config", {
		method: "PUT",
		headers: { Authorization: "Bearer ok", "Content-Type": "application/json" },
		body: JSON.stringify({ autoPromote: false }),
	})).json() as any;
	assert.equal(rPut.success, true);
	assert.equal(rPut.state.autoPromote, false);

	await setAdaptationAutoPromote(db, env, true, degradeStart + 13 * HOUR);
	const summary = await summarizePortfolioAdaptation(db, env, degradeStart + 13 * HOUR);
	assert.equal(summary.state.autoPromote, true);
	assert.equal((await readAdaptationState(db, env)).autoPromote, true);
	const manualRb = await manualRollbackAdaptation(db, env, degradeStart + 14 * HOUR);
	assert.equal(manualRb.success, false, "already at default baseline with no previousChampionKnobs");

	db.close();
	console.log("PASS full L1+L2 portfolio self-iteration lifecycle (attribution, shadow validation, auto-promote, auto-rollback, API)");
}

main().catch((err) => {
	console.error(err);
	process.exitCode = 1;
});
