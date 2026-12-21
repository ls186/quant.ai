import "./helpers/offlineTrading.mjs";
import assert from "node:assert/strict";
Object.assign(process.env, {
	EXCHANGE: "binance",
	BINANCE_USE_TESTNET: "true",
	TOKENIZED_STOCK_MODULE_ENABLED: "true",
	TOKENIZED_STOCK_CONTRACT_WATCHLIST: "NVDAUSDT,AMDUSDT",
	TOKENIZED_STOCK_CONTRACT_EXECUTION_MODE: "dry_run",
});
const { createClient } = await import("../../src/database/runtimeClient");
const db = createClient({ url: process.env.DATABASE_URL! });
await db.execute(
	"CREATE TABLE system_config (key TEXT PRIMARY KEY,value TEXT,updated_at TEXT)",
);
const { observeEquities, equitySummary } = await import(
	"../../src/marketDiscovery/equityAdapter"
);
const { BinanceClient } = await import("../../src/services/binanceClient");
BinanceClient.prototype.getTradFiEquityContracts = async () => [];
const { readPolicy, previewPolicy, applyPolicy } = await import(
	"../../src/system/instrumentPolicy"
);
const assetClass = "tokenized_equity_derivative";
const original = await readPolicy(assetClass);
const bases = [
	"NVDA",
	"AMD",
	"MSFT",
	"AAPL",
	"SPY",
	"TSLA",
	"META",
	"COIN",
	"SOXL",
	"UNKNOWN",
	"MSTR",
	"QQQ",
	"KORU",
];
let books = 0,
	dir = 0;
const client = {
	getTradFiEquityContracts: async () => {
		dir++;
		return bases.map((base) => ({
			symbol: base + "USDT",
			contractType: "TRADIFI_PERPETUAL",
			underlyingType: "EQUITY",
			network: "testnet",
			status: "TRADING",
			quoteAsset: "USDT",
			marginAsset: "USDT",
		}));
	},
	getWhitelistRankingTickers: async () =>
		bases.map((base) => ({
			symbol: base + "USDT",
			lastPrice: 10,
			quoteVolume: base === "SPY" ? 100 : base === "QQQ" ? undefined : 50000000,
			volume: 90000000,
		})),
	getOrderBook: async (symbol: string) => {
		books++;
		const base = symbol.split("_")[0];
		return {
			exchangeTimestamp: Date.now() - (base === "TSLA" ? 60000 : 0),
			bids: base === "AAPL" ? [] : [{ p: 100 }],
			asks: [{ p: base === "MSFT" ? 103 : base === "META" ? 99 : 100.01 }],
		};
	},
};
try {
	assert.equal((await equitySummary()).result, null);
	assert.equal(dir, 0);
	const selected = await observeEquities({ client });
	assert.equal(selected.coverage.probed, 2);
	const view = await previewPolicy({
		...original,
		deniedSymbols: ["COIN"],
		equityDiscoveryMode: "observe",
		equityObserveScope: "catalog",
		recommendation: { maxPerSector: 1, limit: 6 },
	});
	assert.equal(view.requiresConfirmation, false);
	const saved = await applyPolicy({
		previewId: view.previewId,
		expectedRevision: 0,
	});
	assert.deepEqual(saved.allowedSymbols, original.allowedSymbols);
	assert.equal(saved.recommendation?.maxPerSector, 1);
	const [r, merged] = await Promise.all([
		observeEquities({ client }),
		observeEquities({ client }),
	]);
	assert.equal(dir, 2);
	assert.deepEqual(r, merged);
	assert.equal(r.coverage.catalog, bases.length);
	assert.equal(r.items.length, 2);
	assert(
		r.items.some(
			(i) => i.symbol === "MSTRUSDT" && i.access === "outside_allowlist",
		),
	);
	for (const code of [
		"sector_limit",
		"missing_quote",
		"spread_exceeded",
		"invalid_quote",
		"stale_quote",
		"insufficient_turnover",
		"missing_turnover",
		"explicit_deny",
		"unclassified",
		"leveraged_inverse",
	])
		assert(r.excluded[code], code);
	assert.equal(r.excluded.leveraged_inverse, 2);
	assert.equal(books, 2 + r.coverage.probed);
	assert.deepEqual(await readPolicy(assetClass), saved);
	for (const profile of [
		"balanced",
		"low_vol_etf",
		"high_liquidity",
		"momentum",
	]) {
		const empty = await observeEquities({
			client,
			profile,
			minVolume24hUsdt: 999999999,
		});
		assert.equal(empty.items.length, 0);
		assert.equal(empty.coverage.probed, 0);
	}
	await assert.rejects(() =>
		previewPolicy({ ...saved, recommendation: { limit: 3, maxPerSector: 4 } }),
	);
	await assert.rejects(() =>
		previewPolicy({ ...saved, equityDiscoveryMode: "invalid" as any }),
	);
	await assert.rejects(() => observeEquities({ client, maxSpreadBps: null }));
	assert.deepEqual(await readPolicy(assetClass), saved);
	assert.deepEqual(
		(await equitySummary()).result?.symbols,
		r.symbols,
		"trial filters must not replace the saved view",
	);
	await assert.rejects(
		() => observeEquities({ client, revision: 0 }),
		/policy_changed/,
	);
	const before = dir;
	process.env.TOKENIZED_STOCK_MODULE_ENABLED = "false";
	await assert.rejects(() => observeEquities({ client }));
	assert.equal(dir, before);
	process.env.TOKENIZED_STOCK_MODULE_ENABLED = "true";
	const old = await observeEquities({
		client: { ...client, getTradFiEquityContracts: async () => [] },
	});
	assert.equal(old.directoryStatus, "empty");
	assert.equal(old.items.length, 0);
	const failed = await observeEquities({
		client: {
			...client,
			getTradFiEquityContracts: async () => {
				throw Error("offline");
			},
		},
	});
	assert.equal(failed.directoryStatus, "unavailable");
	assert.equal(failed.items.length, 0);
	bases.push(
		"TSM",
		"MU",
		"INTC",
		"AVGO",
		"ARM",
		"MSFT",
		"HOOD",
		"CRCL",
		"RIOT",
		"MARA",
		"IBIT",
		"AMZN",
		"GOOG",
		"NFLX",
		"PLTR",
		"IWM",
		"DIA",
		"EWJ",
	);
	const capped = await observeEquities({ client });
	assert.equal(capped.coverage.probed, 18);
	assert(capped.excluded.probe_limit > 0);
	const stale = await observeEquities({
		client: {
			...client,
			getOrderBook: async () => ({ bids: [[1, 1]], asks: [[1, 1]] }),
		},
	});
	assert.equal(stale.items.length, 0);
	assert.equal(stale.excluded.stale_quote, 18);
	const changed = await previewPolicy({ ...saved, observedSymbols: ["AMD"] });
	let applied = false;
	await assert.rejects(
		() =>
			observeEquities({
				client: {
					...client,
					getOrderBook: async (s: string) => {
						if (!applied) {
							applied = true;
							await applyPolicy({
								previewId: changed.previewId,
								expectedRevision: saved.revision,
							});
						}
						return client.getOrderBook(s);
					},
				},
			}),
		/policy_changed/,
	);
	assert.equal((await equitySummary()).result, null);
	console.log("PASS equity observation");
} finally {
	db.close();
}
