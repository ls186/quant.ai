import "./helpers/offlineTrading.mjs";
import assert from "node:assert/strict";
Object.assign(process.env, {
	SCANNER_SIGNAL_PIPELINE_ENABLED: "false",
	MARKET_DISCOVERY_MODE: "shared",
	MARKET_DISCOVERY_QUALITY: "quality-v1",
	EXCHANGE: "binance",
	BINANCE_USE_TESTNET: "true",
	SYMBOL_FILTER_MODE: "blacklist",
	MARKET_GATE_PROFILE_MODE: "off",
});
const { createClient } = await import("../../src/database/runtimeClient");
const db = createClient({ url: process.env.DATABASE_URL! });
await db.execute(
	"CREATE TABLE IF NOT EXISTS system_config (key TEXT PRIMARY KEY, value TEXT, updated_at INTEGER)",
);
const { BinanceClient } = await import("../../src/services/binanceClient");
const symbols = ["AAA", "BBB", "CCC", "DDD"];
BinanceClient.prototype.getAllContracts = async () =>
	symbols.map((s) => ({
		name: s + "_USDT",
		contractType: "PERPETUAL",
		quoteAsset: "USDT",
		marginAsset: "USDT",
		status: "TRADING",
		listedAt: Date.now() - 86400000,
	}));
const { CandidatePoolManager } = await import(
	"../../src/scanner/dataAcquisition/candidatePoolManager"
);
const { setSymbolFilterMode, setBlacklist } = await import(
	"./helpers/legacyPolicyFixture"
);
await setBlacklist([]);
await setSymbolFilterMode("blacklist");
const manager = new CandidatePoolManager({
	maxPoolSize: 2,
	minPoolSize: 2,
	autoAdjustPoolSize: false,
	minVolume24h: 1,
	minAbsPriceChange: 0,
	discoveryNewTopN: 0,
});
const row = (s: string, v = 20000000, t = Date.now()) => ({
	symbol: s + "_USDT",
	price: 100,
	volume24h: v,
	quoteVolume24h: v,
	quoteVolume24hAt: t,
	receivedAt: t,
	quoteAt: t,
	priceChange24h: 5,
	high24h: 105,
	low24h: 95,
	bid: 99.99,
	ask: 100.01,
	timestamp: t,
});

import { mkdtemp, writeFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
const {
	DiscoveryArchive,
	discoveryArchive,
	readDiscoveryArchive,
	replayDiscovery,
} = await import("../../src/marketDiscovery/archive");
const dir = await mkdtemp(join(tmpdir(), "discovery-"));
try {
	const archive = new DiscoveryArchive(dir);
	const captured: Parameters<typeof archive.enqueue>[0][] = [];
	discoveryArchive.enqueue = (r) => {
		captured.push(r);
		archive.enqueue(r);
	};
	process.env.MARKET_DISCOVERY_CAPTURE = "true";
	const first = [
		row("AAA", 40000000),
		row("BBB", 30000000),
		row("CCC", 29000000),
		row("DDD", 20000000),
	];
	await manager.coarseScan(first);
	await manager.coarseScan([
		row("AAA", 40000000),
		row("BBB", 30000000),
		row("CCC", 30100000),
		row("DDD", 20000000),
	]);
	await archive.flush();
	assert.equal(archive.stats.written, 2);
	const { frames, gaps } = await readDiscoveryArchive(dir);
	assert.equal(gaps, 0);
	assert.equal(frames.length, 2);
	assert.equal((await readdir(dir)).length, 1);
	assert.equal(frames[0].raw.length, 4);
	assert.equal(frames[1].input.previous.length, 2);
	assert.deepEqual(frames[1].input.previous, frames[0].selected);
	for (const f of frames) {
		const result = replayDiscovery(f);
		assert.equal(result.matches, true);
		assert.equal(result.comparable, true);
		assert.deepEqual(
			result.selected.map((r) => r.symbol),
			f.selected.map((r) => r.symbol),
		);
	}
	assert.deepEqual(
		frames[1].selected.map((r) => r.symbol),
		frames[0].selected.map((r) => r.symbol),
	);
	assert.throws(() => replayDiscovery({ selected: [] } as any));
	assert.throws(() => replayDiscovery(frames[0], frames[0].publishedAt - 1));
	assert.equal(
		replayDiscovery({
			...frames[0],
			raw: [{ ...first[0], receivedAt: Date.now() + 1000 }],
		}).comparable,
		false,
	);
	const bad = join(dir, "not-directory");
	await writeFile(bad, "x");
	const failed = new DiscoveryArchive(bad);
	failed.enqueue(captured[0]);
	await failed.flush();
	assert.equal(failed.stats.dropped, 1);
	await rm(bad);
	failed.enqueue(captured[1]);
	await failed.flush();
	assert.equal((await readDiscoveryArchive(bad)).gaps, 1);
	const rotating = new DiscoveryArchive(join(dir, "small"), 3200, 1, 1);
	for (let n = 0; n < 8; n++) {
		rotating.enqueue(captured[n % 2]);
		rotating.enqueue(captured[0]);
		await rotating.flush();
	}
	assert.equal(rotating.stats.dropped, 8);
	assert(rotating.stats.rotations > 0);
	const remaining = await readDiscoveryArchive(join(dir, "small"));
	assert(remaining.frames.length > 0);
	assert(remaining.frames.every((f) => replayDiscovery(f).matches));
	console.log("PASS discovery replay");
} finally {
	await rm(dir, { recursive: true, force: true });
	db.close();
}
