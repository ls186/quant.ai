import "./helpers/offlineTrading.mjs";
import assert from "node:assert/strict";
Object.assign(process.env, {
	EXCHANGE: "binance",
	BINANCE_USE_TESTNET: "true",
	TRADING_ACCOUNT_ID: "audit",
	TRADING_SYMBOLS: "BTC,ETH,SOL",
	SYMBOL_FILTER_MODE: "blacklist",
	SYMBOL_BLACKLIST: "BTC",
	MARKET_DISCOVERY_MODE: "shared",
});
const { quantDb: db } = await import("../../src/quant/storage");
await db.execute(
	"CREATE TABLE system_config(key TEXT PRIMARY KEY,value TEXT,updated_at TEXT)",
);
const { BinanceClient } = await import("../../src/services/binanceClient");
let calls = 0;
BinanceClient.prototype.getAllContracts = async () => {
	calls++;
	return ["BTC", "ETH", "SOL"].map(
		(s) =>
			({
				name: s + "_USDT",
				status: "TRADING",
				contractType: "PERPETUAL",
				quoteAsset: "USDT",
				marginAsset: "USDT",
			}) as any,
	);
};
const { bindLegacyPolicyScopes, previewPolicy, readPolicy, applyPolicy } =
	await import("../../src/system/instrumentPolicy");
await bindLegacyPolicyScopes();
const draft = await previewPolicy({
	...(await readPolicy("crypto_perp")),
	observedSymbols: ["BTC", "ETH", "SOL"],
});
await applyPolicy({ previewId: draft.previewId, expectedRevision: 0 });
const { beginDiscovery } = await import("../../src/marketDiscovery/metrics");
const { trackResult } = await import("../../src/marketDiscovery/journal");
const { observeWatchlist } = await import("../../src/marketDiscovery/watch");
const { freezeRows } = await import("../../src/marketDiscovery/snapshotStore");
const { recordCost, withConsumer } = await import(
	"../../src/marketDiscovery/cost"
);
const { queryDiscovery } = await import(
	"../../src/marketDiscovery/diagnostics"
);
const before = calls;
const raw = ["ETH", "BTC"].map((symbol, i) => ({
	symbol,
	price: i ? 60000 : 2000,
	bid: i ? 59999 : 1999,
	ask: i ? 60001 : 2001,
	timestamp: Date.now(),
	sources: ["volume"],
}));
const sealed = freezeRows(raw);
raw[0].sources.push("mutated");
assert.deepEqual(sealed[0].sources, ["volume"]);
assert(Object.isFrozen(sealed[0].sources));
observeWatchlist(await readPolicy("crypto_perp"), sealed as any, "snapshot");
const trace = await beginDiscovery("pool", 25000);
assert(trace);
trace.compare(
	[sealed[0]],
	() => {
		throw Error("shadow path");
	},
	{ BTC: "explicit_deny" },
	sealed,
	"snapshot",
);
trace.run(() => {
	trackResult("ETH", {
		id: "1",
		strategy: "trend",
		execution: "paper",
		status: "evaluated",
	});
	withConsumer("pool", () => recordCost("binance", "ticker", "request", 9));
});
const pool = await queryDiscovery({ strategy: "trend" });
assert.equal(pool.total, 1);
assert.equal(pool.batchCosts?.["pool|binance|ticker|request"], 1);
assert.equal(
	(await queryDiscovery({ instrumentId: "BTC_USDT" }, true)).rows[0].access,
	"explicit_deny",
);
assert.equal(
	(await queryDiscovery({ consumer: "watch", action: "observe" })).rows.length,
	3,
);
assert.equal(
	(
		await queryDiscovery({
			consumer: "watch",
			action: "observe",
			instrumentId: "SOL",
		})
	).rows[0].reason,
	"not_observed",
);
await assert.rejects(queryDiscovery({ batchId: "expired" }), /batch_expired/);
await assert.rejects(
	queryDiscovery({ assetClass: "crypto_perp", consumer: "equity" }),
	/invalid_consumer/,
);
assert.equal(calls, before);
if (process.send) {
	process.on("message", async (q: Record<string, string>) => {
		try {
			process.send?.({
				success: true,
				...(await queryDiscovery(q, !!q.instrumentId)),
			});
		} catch (e) {
			process.send?.({ success: false, error: String(e) });
		}
	});
	process.send({ ready: true });
} else {
	for (let i = 0; i < 12; i++)
		(await beginDiscovery("pool", 1))!.compare([], () => []);
	await assert.rejects(queryDiscovery({ batchId: pool.id }), /batch_expired/);
	assert.equal((await queryDiscovery({})).batches.length, 12);
	console.log("PASS discovery diagnostics");
}
