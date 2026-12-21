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

test("forward series retains missing slots and rejects a modified fill", async () => {
	const { mkdtempSync, writeFileSync, mkdirSync } = await import("node:fs");
	const { gzipSync } = await import("node:zlib");
	const { join } = await import("node:path");
	const { tmpdir } = await import("node:os");
	const { seriesReport, digest } = await import(
		"../../scripts/discovery-series-report"
	);
	const dir = mkdtempSync(join(tmpdir(), "forward-series-"));
	const write = (path: string, data: unknown) =>
		writeFileSync(join(dir, path + ".json"), JSON.stringify(data));
	const { DEFAULT_QUANT_CONFIG } = await import("../../src/quant/strategies");
	const { QUANT_RULE_PROFILES } = await import("../../src/quant/rules");
	const base = {
		...config,
		budgetMs: 25000,
		version: "forward-gate-1",
		until: at + 2000000,
	};
	const protocol = {
		id: at - 1,
		hash: digest(),
		base,
		version: base.version,
		every: 900000,
		dates: [at, at + 900000],
		requestCap: 48,
	};
	write("protocol", protocol);
	assert.equal(seriesReport(dir, at).checked, 0);
	write("protocol", { ...protocol, hash: "changed" });
	assert.throws(() => seriesReport(dir, at), /invalid_protocol/);
	write("protocol", protocol);
	assert.equal(seriesReport(dir, at + 400000).gaps.length, 1);
	mkdirSync(join(dir, String(at)));
	const input = {
		...batch,
		rows: rows.slice(0, 4),
		execution: {
			...base,
			config: {
				...DEFAULT_QUANT_CONFIG,
				mode: "multi",
				maxPositions: base.slots,
			},
			rules: QUANT_RULE_PROFILES.standard,
			from: at,
			until: at + 1,
			exitMs: 60000,
			at,
			reserved: 0,
			otherNet: 0,
			overhead: { A: 0, B: 0, C: 0 },
			reads: Object.fromEntries(
				rows
					.slice(0, 4)
					.map((r) => [r.symbol, { ms: 2010, depth: true, signal: null }]),
			),
		},
	};
	const account = compareDiscovery([input], base).account;
	assert(account);
	write("status", {
		outcomes: [{ slot: at, id: batch.id, account, requests: 12 }],
	});
	write(at + "/window", input.execution);
	const calls: any[] = [];
	const push = (path: string, params: any, raw: any) => {
		calls.push({
			path,
			params,
			at: at + calls.length * 1000,
			status: 200,
			ms: 10,
		});
		writeFileSync(
			join(dir, String(at), "raw-" + calls.length + ".json.gz"),
			gzipSync(JSON.stringify(raw)),
		);
	};
	for (const name of ["ETH", "BTC", "SOL", "ADA"]) {
		const contract = name + "_USDT";
		for (const interval of ["15m", "1h"]) {
			const n = interval === "15m" ? 120 : 60,
				period = interval === "15m" ? 900000 : 3600000;
			push(
				"candlesticks",
				{ contract, interval, limit: String(n) },
				Array.from({ length: n }, (_, i) => ({
					t: ((Math.floor(at / period) - n + i) * period) / 1000,
					c: 100,
					h: 101,
					l: 99,
					o: 100,
					v: 1,
				})),
			);
		}
		push(
			"order_book",
			{ contract, limit: "5" },
			{
				current: at / 1000 + calls.length,
				asks: [{ p: 101, s: 1 }],
				bids: [{ p: 99, s: 1 }],
			},
		);
	}
	write(at + "/requests", calls);
	write(at + "/evidence", { [batch.id]: input.execution });
	const save = () =>
		writeFileSync(
			join(dir, String(at), "input.json.gz"),
			gzipSync(JSON.stringify(input)),
		);
	save();
	const complete = seriesReport(dir, at + 1500000);
	assert.equal(complete.valid, 1, JSON.stringify(complete.gaps));
	assert.equal(complete.verifiedSymbols, 4);
	assert.equal(complete.coverage, 0.5);
	assert.equal(complete.complete, false);
	input.execution.reads.BTC.ms = 10;
	save();
	assert.equal(seriesReport(dir, at + 1500000).valid, 0);
	input.execution.reads.BTC.ms = 2010;
	save();
	writeFileSync(
		join(dir, String(at), "raw-3.json.gz"),
		gzipSync(JSON.stringify({ current: at / 1000, asks: [], bids: [] })),
	);
	assert.equal(seriesReport(dir, at + 1500000).valid, 0);

	write("end", { reason: "stopped", completed: 1, at: at + 400000 });
	const stopped = seriesReport(dir, at + 500000);
	assert.equal(stopped.cancelled, 1);
	assert.equal(stopped.gaps.length, 1);
	assert.equal(stopped.pending, 0);
	assert.deepEqual(seriesReport(dir, at + 2500000), stopped);
	write("end", { reason: "stopped", completed: 2, at: at + 400000 });
	assert.throws(() => seriesReport(dir, at + 2500000), /invalid_end/);
});
test("replay long signal with partial fill and verify exit independently", async () => {
	const { verifyRaw } = await import("../../scripts/discovery-raw");
	const { DEFAULT_QUANT_CONFIG, evaluateResearchStrategies } = await import(
		"../../src/quant/strategies"
	);
	const { QUANT_RULE_PROFILES } = await import("../../src/quant/rules");
	const { mkdtempSync, writeFileSync } = await import("node:fs");
	const { join } = await import("node:path");
	const { tmpdir } = await import("node:os");
	const { gzipSync } = await import("node:zlib");
	const dir = mkdtempSync(join(tmpdir(), "forward-fill-"));
	const t = Math.floor(at / 3600000) * 3600000 + 30000;
	const c = { ...config, fixed: ["BTC"], limit: 1, budgetMs: 25000 };
	const cfg = {
		...DEFAULT_QUANT_CONFIG,
		mode: "multi" as const,
		maxPositions: c.slots,
	};
	const rules = QUANT_RULE_PROFILES.standard;
	const bars = (n: number, d: number) =>
		Array.from({ length: n }, (_, i) => {
			const price = d === 900000 ? 100 : 90 + i * 0.2;
			return {
				t: (t - 30000 - (n - i) * d) / 1000,
				c: String(price),
				o: String(price),
				l: String(price - 0.4),
				h: String(price + 0.4),
				v: "100",
				confirm: "1",
			};
		});
	const short = bars(120, 900000),
		hour = bars(60, 3600000);
	Object.assign(short.at(-2)!, { o: "99.8", c: "99.8", h: "100", l: "99.6" });
	Object.assign(short.at(-1)!, {
		o: "99.8",
		c: "100.2",
		h: "100.4",
		l: "99.6",
	});
	const signal = evaluateResearchStrategies(
		"BTC",
		short,
		hour,
		cfg,
		t,
		rules,
	).signals.sort((a, b) => b.edgeBps - a.edgeBps)[0];
	assert.equal(signal?.side, "long");
	const contract = "BTC_USDT";
	const quote = (m: number, seconds: number) => ({
		current: t / 1000 + seconds,
		asks: [{ p: m + 1, s: 5 }],
		bids: [{ p: m - 1, s: 8 }],
	});
	const calls = [
		["candlesticks", { contract, interval: "15m", limit: "120" }, short, 0],
		["candlesticks", { contract, interval: "1h", limit: "60" }, hour, 1],
		["order_book", { contract, limit: "5" }, quote(100, 2), 2],
		[
			"contracts",
			{},
			[{ name: contract, quanto_multiplier: 0.1, order_size_min: 1 }],
			3,
		],
		["order_book", { contract, limit: "5" }, quote(102, 62), 62],
	].map(([path, params, raw, seconds]: any, i) => {
		writeFileSync(
			join(dir, "raw-" + (i + 1) + ".json.gz"),
			gzipSync(JSON.stringify(raw)),
		);
		return { path, params, at: t + seconds * 1000, status: 200, ms: 10 };
	});
	const saved = {
		priority: signal.edgeBps,
		fill: (5 * (0.1 * 101)) / 100,
		exitAt: t + 62010,
		grossBps: (102 / 100 - 1) * 10000,
	};
	const b = {
		id: "positive",
		at: t,
		rows: [{ ...rows[0], timestamp: t, receivedAt: t }],
		execution: {
			version: c.version,
			exitMs: 60000,
			config: cfg,
			rules,
			reserved: 0,
			otherNet: 0,
			overhead: { A: 0, B: 0, C: 0 },
			reads: { BTC: { depth: true, ms: 2010, signal: saved } },
		},
	};
	const { partialLookup } = await import("../../scripts/discovery-raw");
	const save = (key: string, value: unknown) =>
		writeFileSync(join(dir, key + ".json"), JSON.stringify(value));
	save("requests", calls.slice(0, 4));
	save("sample", { A: ["BTC"], B: [], C: [], at: t });
	save("window", { from: t, until: t + 1, config: cfg, rules });
	const excluded = partialLookup(dir, t, c.slots);
	assert.equal(excluded?.symbol, "BTC");
	assert.equal(excluded?.accountEligible, false);
	assert.equal(partialLookup(dir, t + 1, c.slots), null);
	const replay = () => verifyRaw(dir, b, c, calls);
	assert.deepEqual(replay(), { symbols: 1, signals: 1 });
	assert.equal(compareDiscovery([b], c).account?.A.partial, 1);
	saved.grossBps++;
	assert.throws(replay, /invalid_exit/);
	saved.fill = 1;
	assert.throws(replay, /invalid_fill/);
});
