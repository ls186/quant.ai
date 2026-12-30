import "./helpers/safetyPreload.mjs";
import assert from "node:assert/strict";
import { createClient } from "@libsql/client";
import { ForwardEvaluator } from "../../src/scanner/signals/forwardEvaluator";
import { recordGateShadow, resolveGateShadowOutcomes } from "../../src/scanner/utils/gateShadowOutcomes";

const evaluator = new ForwardEvaluator({
	minRiskReward: 1.4,
	regimeThresholds: { fake_breakout_risk: { minWinProbability: 0.64, maxUncertainty: 0.55 } },
});
const result = evaluator.evaluate({
	symbol: "BTC_USDT", timestamp: Date.now(), marketData: { price: 100 },
	filterResults: [{ filterId: "breakout", score: 85, matched: true, metadata: { direction: "long" } }],
} as Parameters<typeof evaluator.evaluate>[0], 85, "long");
assert.equal(result.regime, "fake_breakout_risk");
assert.deepEqual(result.thresholds, {minWinProbability: 0.64, minRiskReward: 1.4, maxUncertainty: 0.55});
assert.deepEqual(result.thresholdSources, {minWinProbability: "regime", minRiskReward: "global", maxUncertainty: "regime"});

const db = createClient({url: process.env.DATABASE_URL!});
const originalFetch = globalThis.fetch;
let reads = 0;
const pages: number[] = [];
globalThis.fetch = async input => {
	const url = new URL(String(input));
	assert.equal(url.pathname, "/fapi/v1/klines");
	const start = Number(url.searchParams.get("startTime"));
	const end = Number(url.searchParams.get("endTime"));
	pages.push(Number(url.searchParams.get("limit")));
	reads++;
	const rows = [];
	for (let t = start; t <= end; t += 60000) rows.push([t, 100, 102, 99, 101, 10, t + 59999]);
	return Response.json(rows);
};
try {
	const source = { exchange: "binance", environment: "testnet", market: "linear_perpetual" };
	const observedAt = Math.floor(Date.now()/60000)*60000 - 3600000;
	const capture = (id: number) => recordGateShadow({
		symbol: "TEST"+id+"_USDT", stage: "aggregator", gateId: "structure_entry", action: "block",
		side: "long", reasonCode: "structure_unconfirmed",
		metadata: {gateShadow: {price: 100, observedAt, source, rules: {}}},
	}, id);
	process.env.SCANNER_GATE_SHADOW_ENABLED = "auto";
	process.env.BINANCE_USE_TESTNET = "false";
	await capture(22);
	process.env.BINANCE_USE_TESTNET = "true";
	for (let i = 1; i <= 21; i++) await capture(i);
	const start = performance.now(), cpu = process.cpuUsage();
	await Promise.all([resolveGateShadowOutcomes(), resolveGateShadowOutcomes()]);
	const used = process.cpuUsage(cpu);
	const summary = (await db.execute(`SELECT count(*) AS n, sum(outcome_status='resolved') AS settled,
		sum(length(cast(outcome_evidence AS blob))) AS evidenceBytes FROM scanner_gate_shadow_outcomes`)).rows[0];
	assert.equal(summary.n, 21);
	assert.equal(reads, 20);
	assert.equal(summary.settled, 20);
	assert.deepEqual(pages, Array(20).fill(30), "30m settlements must request only the required closed bars");
	console.log("PASS offline shadow batch", JSON.stringify({reads, elapsedMs: Math.round(performance.now()-start),
		cpuMs: (used.user+used.system)/1000, evidenceBytes: summary.evidenceBytes}));
	const {loadForwardOutcomeHistory} = await import("../../src/services/forwardOutcomeHistory");
	const {freezeForwardOutcome} = await import("../../src/scanner/utils/forwardOutcomeProtocol");
	const {publicWeight} = await import("../../src/services/exchangeRateLimiter");
	for (const [minutes,weight] of [[1,1],[99,1],[100,2],[499,2],[500,5],[1000,5],[1001,10],[1440,10]]) {
		const protocol = freezeForwardOutcome({source:{exchange:"binance",environment:"testnet",market:"linear_perpetual"},
			symbol:"BTC_USDT",direction:"long",entryPrice:100,observedAt:observedAt-86400000+2356,horizonMinutes:minutes});
		const candles = await loadForwardOutcomeHistory(protocol);
		assert.equal(candles.length, minutes);
		assert.equal(pages.at(-1), minutes);
		assert.equal(publicWeight("/fapi/v1/klines",{limit:pages.at(-1)!}),weight);
	}
} finally {
	globalThis.fetch = originalFetch;
	db.close();
}
