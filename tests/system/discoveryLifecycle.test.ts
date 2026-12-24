import "./helpers/offlineTrading.mjs";
import assert from "node:assert/strict";
import { DiscoveryRuntime } from "../../src/marketDiscovery/runtime";
let starts = 0,
	stops = 0;
const runtime = new DiscoveryRuntime(() => {
	starts++;
	return () => {
		stops++;
	};
});
const a = runtime.acquire("quant", "scope");
const b = runtime.acquire("portfolio", "scope");
assert.equal(starts, 1);
assert.throws(() => runtime.acquire("scannerSignal", "scope"));
assert.throws(() => runtime.acquire("quant", "other"));
b();
b();
assert.equal(stops, 0);
assert.deepEqual(runtime.consumers(), ["quant"]);
a();
a();
assert.equal(stops, 1);
const c = runtime.acquire("scannerSignal", "new");
a();
assert.equal(stops, 1);
c();
assert.equal(stops, 2);
console.log("PASS discovery lifecycle");

Object.assign(process.env, {
	EXCHANGE: "binance",
	BINANCE_USE_TESTNET: "true",
	MARKET_DISCOVERY_MODE: "shared",
	TRADING_LOOPS_ENABLED: "true",
});
const { createClient } = await import("../../src/database/runtimeClient");
const db = createClient({ url: process.env.DATABASE_URL! });
await db.execute(
	"CREATE TABLE IF NOT EXISTS system_config (key TEXT PRIMARY KEY,value TEXT,updated_at TEXT)",
);
const { MarketScanner } = await import("../../src/scanner/marketScanner");
const { sharedFeeds } = await import("../../src/marketDiscovery/runtime");
const { scannerEventBus: bus } = await import(
	"../../src/scanner/utils/eventBus"
);
const { discoveryReader } = await import(
	"../../src/marketDiscovery/compatibility"
);
const { BinanceRestPoller } = await import(
	"../../src/scanner/dataAcquisition/binanceRestPoller"
);
const { BinanceWebSocketStream } = await import(
	"../../src/scanner/dataAcquisition/binanceWebSocketStream"
);
let pollers = 0,
	sockets = 0;
BinanceRestPoller.prototype.start = () => {
	pollers++;
};
BinanceRestPoller.prototype.stop = () => {
	pollers--;
};
BinanceWebSocketStream.prototype.connect = async () => {
	sockets++;
};
BinanceWebSocketStream.prototype.disconnect = () => {
	sockets--;
};
BinanceWebSocketStream.prototype.subscribe = async () => {};
await import("./helpers/verifiedBinance");
const events = [
	"scanner:process",
	"market:snapshots",
	"market:tick",
	"market:coarse_snapshots",
	"market:fine_snapshots",
	"config:scanner_updated",
] as const;
const counts = () => events.map((key) => bus.listenerCount(key));
const before = counts();
const scanner = new MarketScanner();
try {
	await (scanner as any).configReadyPromise;
	scanner.updateConfig({
		exchange: "binance",
		restEnabled: true,
		wsEnabled: true,
		tieredScanEnabled: true,
	});
	assert.deepEqual(counts(), before);
	assert.equal(discoveryReader.read("dashboard"), undefined);
	await scanner.start(true, false, () => false);
	assert.deepEqual(sharedFeeds.consumers(), []);
	await scanner.start(true);
	const release = sharedFeeds.acquire("quant");
	assert.equal(scanner.isPrimaryScanner(), false);
	assert.deepEqual(
		counts(),
		before.map((n) => n + 1),
	);
	assert.equal(pollers, 1);
	assert.equal(sockets, 1);
	const pool = sharedFeeds.pool!;
	assert(pool);
	(pool as any).candidatePool.set("AAA_USDT", { symbol: "AAA_USDT", score: 1 });
	for (const reader of [
		"indicators",
		"funding",
		"periodicAI",
		"aggregator",
		"dashboard",
	] as const) {
		assert.deepEqual(discoveryReader.read(reader)?.symbols, ["AAA_USDT"]);
	}
	scanner.updateConfig({ candidatePoolSize: 7 });
	assert.equal(sharedFeeds.pool, pool);
	assert.equal(pool.getStats().maxPoolSize, 7);
	process.env.RISK_FUNDING_SYMBOL_LIMIT = "2";
	const { buildFundingPrefetchSymbols } = await import(
		"../../src/scheduler/riskCoordinator"
	);
	assert.deepEqual(
		await buildFundingPrefetchSymbols([{ contract: "ETH_USDT" }]),
		["ETH", "AAA"],
	);
	const { setSymbolFilterMode } = await import(
		"./helpers/legacyPolicyFixture"
	);
	await setSymbolFilterMode("blacklist");
	const { BinanceClient } = await import("../../src/services/binanceClient");
	BinanceClient.prototype.getPositions = async () =>
		[{ contract: "ETH_USDT" }] as any;
	(pool as any).candidatePool.set("BTC_USDT", { symbol: "BTC_USDT", score: 2 });
	process.env.TRADING_SYMBOL_UNIVERSE_LIMIT = "2";
	const { getPortfolioSymbols } = await import(
		"../../src/scheduler/tradingLoop"
	);
	// A valid bulk market observation is required. A scanner candidate alone cannot authorize entry.
	const {BinanceRestPoller}=await import("../../src/scanner/dataAcquisition/binanceRestPoller");
	const originalBatch=BinanceRestPoller.prototype.sharedBatch;
	BinanceRestPoller.prototype.sharedBatch=async()=>{
		const at=Date.now();
		return {at,rows:[{symbol:"BTC_USDT",price:100,high24h:105,low24h:92,volume24h:1e9,quoteVolume24h:1e9,
			quoteVolume24hAt:at,timestamp:at,bid:99.99,ask:100.01,priceChange24h:5}]};
	};
	try{assert.deepEqual(await getPortfolioSymbols(), ["ETH", "BTC"]);}
	finally{BinanceRestPoller.prototype.sharedBatch=originalBatch;}
	const { attachIndicators } = await import(
		"../../src/services/indicatorService"
	);
	const outside: any = { symbol: "SOL_USDT" };
	await attachIndicators([outside]);
	assert.equal(outside.indicatorShadow.reason, "outside_indicator_universe");
	await setSymbolFilterMode("whitelist");
	process.env.BINANCE_USE_TESTNET = "false";
	assert.equal(discoveryReader.read("dashboard"), undefined);
	process.env.BINANCE_USE_TESTNET = "true";
	scanner.releasePortfolioSource();
	assert.equal(pollers, 1);
	release();
	assert.equal(pollers, 0);
	assert.equal(sockets, 0);
	assert.deepEqual(counts(), before);
	await scanner.start();
	assert.equal(scanner.isPrimaryScanner(), true);
	assert.deepEqual(sharedFeeds.consumers(), ["scannerSignal", "quant"]);
	scanner.updateConfig({ processInterval: 3000 });
	assert.equal(pollers, 1);
	assert.equal(sockets, 1);
	assert.deepEqual(
		counts(),
		before.map((n) => n + 1),
	);
	const { quantScans } = await import(
		"../../src/scheduler/quantScanCoordinator"
	);
	const seen: string[][] = [];
	(quantScans as any).run = async (rows: { symbol: string }[]) => {
		seen.push(rows.map((r) => r.symbol));
		return true;
	};
	quantScans.activate("scanner");
	const rows = [
		{
			symbol: "BTC_USDT",
			price: 100,
			bid: 99,
			ask: 101,
			timestamp: Date.now(),
		},
	];
	await (scanner as any).sharedProcess(rows);
	assert.deepEqual(seen, [["BTC_USDT"]]);
	bus.emit("scanner:process", rows as any);
	assert.equal(scanner.getStats().scannerProcess.pending, true);
	scanner.stop();
	assert.equal(scanner.getStats().scannerProcess.pending, false);
	assert.equal(seen.length, 1);
	assert.equal(pollers, 0);
	assert.equal(sockets, 0);
	assert.deepEqual(counts(), before);
	assert.equal(sharedFeeds.aggregator, undefined);
	const { readAdvancedSettings, saveAdvancedSettings, reloadAdvancedSettings } =
		await import("../../src/services/advancedSettingsService");
	const { revision } = await readAdvancedSettings(db);
	await saveAdvancedSettings(db, {
		revision,
		updates: { MARKET_DISCOVERY_MODE: "legacy" },
	});
	const staged = await readAdvancedSettings(db);
	assert.equal(
		staged.settings.find((r) => r.key === "MARKET_DISCOVERY_MODE")?.effect,
		"restart",
	);
	await reloadAdvancedSettings(db, staged.revision, "scanner");
	assert.equal(process.env.MARKET_DISCOVERY_MODE, "shared");
	const { BinanceWebSocketClient } = await import(
		"../../src/services/binanceWebSocket"
	);
	const ws = new BinanceWebSocketClient();
	const messages: string[] = [];
	Object.assign(ws, {
		isConnected: true,
		ws: { readyState: 1, send: (s: string) => messages.push(s) },
	});
	const first = () => {},
		second = () => {};
	await ws.subscribeBatch([
		{ channel: "ticker", symbol: "BTCUSDT", callback: first },
		{ channel: "ticker", symbol: "BTCUSDT", callback: second },
	]);
	ws.releaseTickerCallbacks(new Map([["BTCUSDT", first]]), true);
	await (ws as any).outboundQueue;
	assert.equal(messages.length, 1, "first release keeps the shared ticker");
	ws.releaseTickerCallbacks(new Map([["BTCUSDT", second]]));
	await (ws as any).outboundQueue;
	assert.equal(messages.length, 2);
	assert.equal(JSON.parse(messages[1]).method, "UNSUBSCRIBE");
	assert.deepEqual(JSON.parse(messages[1]).params, ["btcusdt@ticker"]);
	assert.equal((ws as any).subscriptions.size, 0);
	console.log("PASS shared feeds and restart boundary");
} finally {
	scanner.dispose();
	db.close();
}
