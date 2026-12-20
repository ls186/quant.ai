import test from "node:test";
import assert from "node:assert/strict";
import { profiles } from "../../src/marketDiscovery/profiles";
import { compareDiscovery } from "../../src/backtesting/scannerLab/discoveryCompare";
const at = 1700000000000;
const config = {
	fixed: ["ETH", "BTC"],
	limit: 2,
	version: "v1",
	budgetMs: 10,
	feeBps: 2,
	slippageBps: 1,
	slots: 2,
	notional: 100,
	blockMs: 1000,
};
const rows = ["BTC", "ETH", "SOL", "ADA", "DOGE"].map((symbol, i) => ({
	symbol,
	volume: 500 - i * 100,
	change: i === 2 ? 10 : 1,
	bid: 100,
	ask: [102, 103, 101, 101, undefined][i],
	timestamp: at,
	receivedAt: at,
}));
const batch = { id: "1", at, rows };
test("same eligible set, real spread, volume tie, displacement and incomplete coverage", () => {
	const p = profiles(batch, config);
	assert.deepEqual(p.A, ["ETH", "BTC"]);
	assert.deepEqual(p.B, ["BTC", "SOL"]);
	assert.deepEqual(p.C, ["SOL", "ADA"]);
	assert.deepEqual(p.unknown, ["DOGE"]);
	assert.equal(p.coverage, 0.8);
	assert.deepEqual(p.only.A, ["ETH"]);
	assert.deepEqual(p.displaced.BtoC, ["BTC"]);
	assert.deepEqual(
		profiles(
			{ ...batch, rows: rows.map((r) => ({ ...r, receivedAt: at + 1 })) },
			config,
		).C,
		[],
	);
	assert.equal(compareDiscovery([batch], config).account, null);
});
test("shared load, fees, partial fills, budget truncation and paired time blocks", () => {
	const input = [0, 1].map((i) => ({
		...batch,
		at: at + i * 1000,
		id: String(i),
		rows: rows.slice(0, 4),
		execution: {
			version: "v1",
			reserved: 1,
			otherNet: 1,
			overhead: { A: 0, B: 0, C: 0 },
			reads: Object.fromEntries(
				rows.map((r) => [
					r.symbol,
					{
						ms: 6,
						depth: true,
						signal: {
							exitAt: at + i * 1000 + 500,
							fill: 0.5,
							priority: r.symbol === "BTC" ? 2 : 1,
							grossBps: r.symbol === "ETH" ? 106 : 6,
						},
					},
				]),
			),
		},
	}));
	const result = compareDiscovery(input, config);
	assert.deepEqual(result.samples[0].budget.A, ["BTC"]);
	assert.equal(result.account?.A.net, 3);
	assert.equal(result.account?.A.partial, 2);
	assert.equal(result.delta?.BvsA.meanBlock95, null);
	assert.equal(
		compareDiscovery(input, { ...config, budgetMs: 20 }).account?.A.net,
		2,
	);
	const invalid = structuredClone(input);
	invalid[1].execution.reads.ETH.depth = false;
	assert.equal(compareDiscovery(invalid, config).account, null);
	const costly = structuredClone(input);
	costly[0].execution.overhead.C = 2;
	assert.equal(compareDiscovery(costly, config).delta?.CvsA.net, -3);
	assert.throws(() => compareDiscovery([input[0], input[0]], config));
	assert.equal(result.account?.C.net, 2);
	assert.equal(result.delta?.CvsA.net, -1);
	assert.equal(
		compareDiscovery(input, { ...config, version: "wrong" }).account,
		null,
	);
	assert.equal(
		compareDiscovery(input, { ...config, budgetMs: 20 }).account?.A.blocked,
		2,
	);
});

test("paired block intervals use realized losses, open risk survives a pool change", () => {
	const series = Array.from({ length: 30 }, (_, i) => {
		const t = at + i * 1000;
		return {
			id: String(i),
			at: t,
			rows: rows.slice(0, 4),
			execution: {
				version: "v1",
				reserved: 1,
				otherNet: 0,
				overhead: { A: 0, B: 0, C: 0 },
				reads: Object.fromEntries(
					rows.map((r) => [
						r.symbol,
						{
							ms: 6,
							depth: true,
							signal: {
								priority: 1,
								fill: 1,
								grossBps: r.symbol === "ETH" ? -94 : 6,
								exitAt: t + 500,
							},
						},
					]),
				),
			},
		};
	});
	const result = compareDiscovery(series, config);
	assert.equal(result.account?.A.drawdown, 30);
	assert.deepEqual(result.delta?.CvsA.meanBlock95, [1, 1]);
	series[0].execution.reads.ETH.signal.exitAt = at + 1500;
	series[1].rows = series[1].rows.filter((r) => r.symbol !== "ETH");
	const held = compareDiscovery(series.slice(0, 2), config);
	assert.equal(held.account?.A.blocked, 1);
	assert.equal(held.account?.A.net, -1);
});
