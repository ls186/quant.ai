import "./helpers/offlineTrading.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import {
	marketBatch,
	invalidateMarketBatch,
} from "../../src/marketDiscovery/marketBatch";
import {
	universe,
	rankMarket,
	equityUniverse,
} from "../../src/marketDiscovery/universeService";
import {
	archiveUniverse,
	readUniverseHistory,
} from "../../src/marketDiscovery/universeRepository";
import {
	scoreTrend,
	barMs,
	selectTrend,
	pinnedTrend,
} from "../../src/marketDiscovery/trendUniverse";
import { pinConfigured4h } from "../../src/marketDiscovery/fourHourView";
import {
	initQuantStorage,
	quantDb,
	writeQuantConfig,
} from "../../src/quant/storage";
import { runMultiQuant } from "../../src/quant/runtime";
import {
	evaluateStrategies,
	validateQuantConfig,
} from "../../src/quant/strategies";

await quantDb.execute(
	"CREATE TABLE IF NOT EXISTS system_config(key TEXT PRIMARY KEY,value TEXT,updated_at TEXT)",
);
const { bindLegacyPolicyScopes } = await import(
	"../../src/system/instrumentPolicy"
);
await bindLegacyPolicyScopes();
const at = Date.now();
const rows = Array.from({ length: 100 }, (_, i) => ({
	symbol: "S" + i + "_USDT",
	timestamp: at,
	price: 100,
	high24h: 104,
	low24h: 96,
	volume24h: 2e7,
	quoteVolume24h: 2e7 + i * 100,
	quoteVolume24hAt: at,
	priceChange24h: i % 10,
	bid: 99.99,
	ask: 100.01,
}));
test("dynamic pool is bounded, deterministic and cannot leak unauthorized or stale symbols", () => {
	const allowed = new Set(rows.slice(1).map((r) => r.symbol.split("_")[0]));
	const pick = (r: typeof rows) =>
		rankMarket(
			r,
			allowed,
			["range_reversion", "trend_pullback", "volatility_breakout"],
			30,
			at,
			1e7,
			0.003,
			true,
		);
	const result = pick(rows);
	assert.equal(result.examined, 80);
	assert.equal(result.members.length, 30);
	assert.equal(new Set(result.members.map((m) => m.symbol)).size, 30);
	assert.equal(
		result.members.some((m) => m.symbol === "S0"),
		false,
	);
	assert.deepEqual(result.members, pick([...rows].reverse()).members);
	assert.equal(
		pick(rows.map((r) => ({ ...r, timestamp: at - 100000 }))).members.length,
		0,
	);
	assert.equal(pick(rows.map((r) => ({ ...r, bid: 101 }))).members.length, 0);
	assert.equal(
		pick(rows.map((r) => ({ ...r, quoteVolume24h: 0 }))).members.length,
		0,
	);
	assert.equal(
		rankMarket(rows, new Set(), [], 30, at, 0, 0.003).members.length,
		0,
	);
});
test("shared ticker calls coalesce, fail closed and isolate exchanges", async () => {
	let reads = 0;
	const read = async () => {
		reads++;
		return rows;
	};
	const [a, b] = await Promise.all([
		marketBatch("gate", read),
		marketBatch("gate", read),
	]);
	assert.equal(reads, 1);
	assert.equal(a, b);
	assert.ok(Object.isFrozen(a.rows[0]));
	await marketBatch("okx", read);
	assert.equal(reads, 2);
	invalidateMarketBatch("gate");
	await assert.rejects(
		marketBatch("gate", async () => {
			throw Error("429");
		}),
	);
	assert.equal((await marketBatch("gate", read)).rows.length, 0);
	assert.equal(reads, 2);
	const late = marketBatch("new", read);
	invalidateMarketBatch("new");
	await assert.rejects(late, /expired/);
});
test("4h excludes incomplete and future data; revocations survive restart", async () => {
	const cutoff = Math.floor(at / barMs) * barMs;
	const bars = Array.from({ length: 201 }, (_, i) => ({
		t: (cutoff - (201 - i) * barMs) / 1000,
		o: 100 + i,
		h: 102 + i,
		l: 99 + i,
		c: 101 + i,
		v: 500,
	}));
	const score = scoreTrend("ETH", bars, cutoff);
	assert.throws(() => scoreTrend("ETH", bars.slice(1), cutoff));
	assert.deepEqual(
		selectTrend(
			[
				score,
				{ ...score, symbol: "BTC" },
				{ ...score, symbol: "SOL", receivedAt: cutoff + 1 },
			],
			cutoff,
		).map((s) => s.symbol),
		["ETH"],
	);
	assert.equal(
		selectTrend(
			Array.from({ length: 30 }, (_, i) => ({ ...score, symbol: "S" + i })),
			cutoff,
		).length,
		15,
	);
	await pinConfigured4h(quantDb, "A", cutoff, ["ETH", "SOL"], new Set());
	assert.deepEqual(
		await pinConfigured4h(quantDb, "A", cutoff, ["ETH", "XRP"], new Set()),
		["ETH"],
	);
	assert.deepEqual(await pinnedTrend(quantDb, "A", cutoff), ["ETH"]);
	assert.equal(await pinnedTrend(quantDb, "B", cutoff), null);
});
test("retired multi owns lane but never prefetches, executes or selects", async () => {
	await initQuantStorage();
	for (const timeframe of ["1m", "5m"]) {
		const raw = {
			timeframe,
			mode: "multi",
			strategies: [timeframe === "1m" ? "minute_scalp" : "range_reversion"],
		};
		await assert.rejects(writeQuantConfig(raw), /退役/);
		const old = validateQuantConfig(raw, { allowInfeasibleSaved: true });
		assert.throws(() => evaluateStrategies("ETH", [], [], old, at), /退役/);
		await quantDb.execute({
			sql: "INSERT OR REPLACE INTO system_config(key,value,updated_at) VALUES(?,?,?)",
			args: ["runtime:MULTI_QUANT_CONFIG", JSON.stringify(raw), at],
		});
		assert.equal(
			await runMultiQuant([{ symbol: "ETH" }], {
				selectUniverse: true,
				onSelected: () => assert.fail("retired selection"),
			}),
			true,
		);
	}
});
test("archived pools are isolated by scope and cutoff and cannot authorize equity", async () => {
	const view = await universe("15m", {
		execution: "paper",
		strategies: ["trend_pullback"],
	});
	await archiveUniverse(quantDb, view);
	assert.equal(
		(await readUniverseHistory(quantDb, view.scope, "15m", view.generatedAt))
			.length,
		1,
	);
	assert.equal(
		(
			await readUniverseHistory(
				quantDb,
				view.scope,
				"15m",
				view.generatedAt - 1,
			)
		).length,
		0,
	);
	assert.equal(
		(await readUniverseHistory(quantDb, view.scope + "x", "15m", Date.now()))
			.length,
		0,
	);
	assert.equal(
		equityUniverse(
			null,
			[{ baseSymbol: "NVDA", symbol: "NVDAUSDT" }],
			() => true,
		).entries.length,
		0,
	);
});

test("asset isolation on unlabelled Gate demo contracts and tagged derivatives", async () => {
	const { cryptoContractKind } = await import(
		"../../src/system/tradableUniverse"
	);
	for (const name of [
		"SKHYNIX",
		"SAMSUNG",
		"SPCX",
		"CL",
		"TSLAX",
		"TENCENT",
		"XTI",
		"CRWD",
		"RKLB",
	])
		assert.equal(
			cryptoContractKind({ contract_type: "" }, "gate", name),
			false,
		);
	assert.equal(cryptoContractKind({ contract_type: "" }, "gate", "ETH"), true);
	assert.equal(
		cryptoContractKind({ underlyingType: "EQUITY" }, "binance", "NEW"),
		false,
	);
	assert.equal(
		cryptoContractKind({ assetClass: "commodity" }, "okx", "NEW"),
		false,
	);
});
