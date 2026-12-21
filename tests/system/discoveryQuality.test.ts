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

const { issue, fillQuotes, spreadBps, timing } = await import(
	"../../src/marketDiscovery/quality"
);
const { readTradableDirectory } = await import(
	"../../src/system/tradableUniverse"
);
const { MarketDataAggregator } = await import(
	"../../src/scanner/dataAcquisition/marketDataAggregator"
);
const agg: any = new MarketDataAggregator();
agg.process = async () => {};
agg.updateHighLow20 = async () => {};
const start = Date.now() - 45000;
const sample = { ...row("AAA", 0, start), funding_rate: 0.1 };
for (const offset of [0, 15000, 30000, 45000]) {
	await agg.handleSnapshots([sample], agg.lifecycleGeneration);
	assert.equal(agg.marketState.get(sample.symbol).timestamp, start);
	assert.equal(
		issue(sample, start + offset),
		offset < 30000 ? null : "stale_quote",
	);
}
agg.handleTick({ ...sample, timestamp: start + 5, price: 101 });
agg.handleTick({ ...sample, timestamp: start + 4, price: 102 });
await agg.handleSnapshots([sample], agg.lifecycleGeneration);
assert.equal(agg.marketState.get(sample.symbol).price, 101);
agg.dispose();
assert.equal(timing(undefined, start).timeBasis, "receipt");
assert.equal(
	issue({ ...sample, quoteVolume24h: undefined }, start),
	"missing_turnover",
);
assert.equal(issue({ ...sample, bid: 101 }, start), "invalid_quote");
assert.equal(spreadBps(100, 100), 0);
assert.equal(spreadBps(undefined, 100), null);
assert.equal(spreadBps(101, 99), null);
const rows = Array.from({ length: 10 }, (_, i) => ({
	...row(String(i)),
	bid: undefined,
}));
let calls = 0;
const budget = await fillQuotes(
	rows,
	async () => {
		calls++;
		return { bids: [[100]], asks: [[100]], exchangeTimestamp: Date.now() };
	},
	"fixture",
	2,
);
assert.equal(calls, 2);
assert.equal(budget.skipped.length, 8);
assert.equal(issue(rows[0], Date.now()), null);
const approved = row("AAA");
await manager.coarseScan([
	approved,
	row("LIVEONLY"),
	{ ...row("BBB"), bid: 200 },
	{ ...row("CCC"), quoteVolume24h: undefined },
]);
assert.deepEqual(manager.getCandidateSymbols(), ["AAA_USDT"]);
assert(
	manager.verifiedForBatch(
		"AAA_USDT",
		manager.fineSnapshot(approved).snapshotId,
	),
);
assert(!manager.verifiedForBatch("AAA_USDT", "old"));
const prior = manager.fineSnapshot(approved).snapshotId;
manager.updateConfig({ minVolume24h: 200 });
assert(!manager.verifiedForBatch("AAA_USDT", prior));
const late = [{ ...row("LATE"), bid: undefined }];
let resolveBook!: (value: any) => void;
const book = new Promise<any>((resolve) => {
	resolveBook = resolve;
});
const timedOut = await fillQuotes(late, () => book, "fixture", 1, 5);
assert.equal(timedOut.filled, 0);
resolveBook({ bids: [[100]], asks: [[101]], exchangeTimestamp: Date.now() });
await book;
assert.equal(late[0].bid, undefined);
assert.equal((await readTradableDirectory()).status, "available");
// Binance 24hr has no bid/ask. The book is ordered independently and may
// contain stale, crossed or unrelated contracts.
const { BinanceRestPoller } = await import(
	"../../src/scanner/dataAcquisition/binanceRestPoller"
);
const { rankMarket } = await import(
	"../../src/marketDiscovery/universeService"
);
const previousFetch = globalThis.fetch;
const paths: string[] = [];
try {
	const t = Date.now();
	globalThis.fetch = async (input) => {
		const url = new URL(String(input));
		assert.equal(url.hostname, "demo-fapi.binance.com");
		paths.push(url.pathname);
		if (url.pathname.endsWith("/24hr"))
			return Response.json(
				symbols.map((s) => ({
					symbol: s + "USDT",
					lastPrice: "100",
					quoteVolume: "20000000",
					closeTime: t,
					openPrice: "99",
					highPrice: "102",
					lowPrice: "97",
				})),
			);
		return Response.json([
			{ symbol: "CCCUSDT", bidPrice: "101", askPrice: "100", time: t },
			{
				symbol: "BBBUSDT",
				bidPrice: "99.99",
				askPrice: "100",
				time: t - 31000,
			},
			{ symbol: "AAAUSDT", bidPrice: "99.99", askPrice: "100", time: t - 1000 },
			{ symbol: "DDDUSDC", bidPrice: "99.99", askPrice: "100", time: t },
		]);
	};
	const poller = new BinanceRestPoller({ useTestnet: true });
	const [batch, joined] = await Promise.all([
		poller.sharedBatch(),
		poller.sharedBatch(),
	]);
	assert.equal(batch, joined);
	assert.deepEqual(paths, [
		"/fapi/v1/ticker/24hr",
		"/fapi/v1/ticker/bookTicker",
	]);
	assert.equal(
		batch.rows.find((r) => r.symbol === "AAA_USDT")?.quoteAt,
		t - 1000,
	);
	for (const strict of [true, false]) {
		assert.deepEqual(
			rankMarket(
				batch.rows,
				new Set(symbols),
				[],
				30,
				Date.now(),
				10000000,
				0.003,
				strict,
			).members.map((m) => m.symbol),
			["AAA"],
		);
	}
} finally {
	globalThis.fetch = previousFetch;
}
BinanceClient.prototype.getAllContracts = async () => [];
assert.equal(
	(await readTradableDirectory({ forceRefresh: true })).status,
	"empty",
);
BinanceClient.prototype.getAllContracts = async () => {
	throw Error("offline");
};
assert.equal(
	(await readTradableDirectory({ forceRefresh: true })).status,
	"unavailable",
);
await manager.coarseScan([row("AAA")]);
assert.deepEqual(manager.getCandidateSymbols(), []);
console.log("PASS discovery quality");
db.close();

const originalMode = process.env.MARKET_DISCOVERY_MODE,
	originalProfile = process.env.MARKET_DISCOVERY_QUALITY;
Object.assign(process.env, {
	MARKET_DISCOVERY_MODE: "shared",
	MARKET_DISCOVERY_QUALITY: "quality-v1",
});
const { publishQuality, currentQuality } = await import(
	"../../src/marketDiscovery/quality"
);
const sampleScope = { scope: "test", revision: 2 };
publishQuality({ eligible: 1 }, sampleScope, "execution");
assert.deepEqual(currentQuality(sampleScope, "execution"), { eligible: 1 });
assert.equal(
	currentQuality({ ...sampleScope, revision: 3 }, "execution"),
	undefined,
);
assert.equal(currentQuality(sampleScope, "binance_mainnet"), undefined);
if (originalMode === undefined) delete process.env.MARKET_DISCOVERY_MODE;
else process.env.MARKET_DISCOVERY_MODE = originalMode;
if (originalProfile === undefined) delete process.env.MARKET_DISCOVERY_QUALITY;
else process.env.MARKET_DISCOVERY_QUALITY = originalProfile;
