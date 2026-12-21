import "./helpers/offlineTrading.mjs";
import assert from "node:assert/strict";
Object.assign(process.env, {
	EXCHANGE: "binance",
	BINANCE_USE_TESTNET: "true",
	TRADING_ACCOUNT_ID: "audit",
	TRADING_SYMBOLS: "BTC,ETH,SOL",
	SYMBOL_FILTER_MODE: "blacklist",
	SYMBOL_BLACKLIST: "BTC",
});
const { quantDb: db } = await import("../../src/quant/storage");
await db.execute(
	"CREATE TABLE system_config(key TEXT PRIMARY KEY,value TEXT,updated_at TEXT)",
);
const { BinanceClient } = await import("../../src/services/binanceClient");
let offline = false,
	calls = 0;
BinanceClient.prototype.getAllContracts = async () => {
	calls++;
	if (offline) throw Error("fixture outage");
	return ["BTC", "ETH", "SOL", "ADA", "XRP"].map(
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
const registry = await import("../../src/system/symbolRegistry");
const {
	bindLegacyPolicyScopes,
	readPolicy,
	entryBlock,
	previewPolicy,
	applyPolicy,
	policyStatus,
} = await import("../../src/system/instrumentPolicy");
const { ensureSystemDefaultConfig } = await import("../../src/database/init");
await ensureSystemDefaultConfig(db);
const defaults = await db.execute(
	"SELECT key FROM system_config WHERE key IN ('runtime:SYMBOL_BLACKLIST','runtime:TRADING_SYMBOLS','runtime:SYMBOL_FILTER_MODE','runtime:TOKENIZED_STOCK_CONTRACT_WATCHLIST')",
);
assert.equal(defaults.rows.length, 0);
await bindLegacyPolicyScopes();
// Explicitly cleared DB values override the environment. A missing value falls back.
const { setBlacklist } = await import("./helpers/legacyPolicyFixture");
await setBlacklist([]);
await registry.addToBlacklist("SOL");
assert.deepEqual(await registry.getBlacklist(), ["SOL"]);
await db.execute(
	"DELETE FROM system_config WHERE key='runtime:SYMBOL_BLACKLIST'",
);
await registry.addToBlacklist("sol_usdt");
assert.deepEqual(await registry.getBlacklist(), ["BTC", "SOL"]);
const stale = await previewPolicy(await readPolicy("crypto_perp"));
await Promise.all(["ADA", "xrp-usdt", "ADA"].map(registry.addToBlacklist));
assert.deepEqual((await registry.getBlacklist()).sort(), [
	"ADA",
	"BTC",
	"SOL",
	"XRP",
]);
await assert.rejects(
	applyPolicy({ previewId: stale.previewId, expectedRevision: 0 }),
);
assert.equal(await entryBlock("BTC"), "explicit_deny");
await assert.rejects(registry.addToBlacklist("BAD,ETH"));
await assert.rejects(registry.addToWhitelist("ETH"));
await assert.rejects(registry.setBlacklist([]));
await assert.rejects(registry.setSymbolFilterMode("whitelist"));
await assert.rejects(registry.setWhitelist(["ETH"]));
const { quantEnvironment } = await import("../../src/quant/environment");
const { markUnavailable, temporarilyUnavailable } = await import(
	"../../src/system/instrumentAvailability"
);
const scope = quantEnvironment().id;
const realNow = Date.now;
let now = realNow();
Date.now = () => now;
try {
	assert.equal(
		markUnavailable(scope, "ETH", "funding", new Error("network timeout")),
		false,
	);
	assert.equal(
		markUnavailable(scope, "ETH", "funding", new Error("51001")),
		true,
	);
	assert.deepEqual(await registry.getAllowedSymbols(), []);
	assert.equal(await entryBlock("ETH"), "temporarily_unavailable");
	assert.equal(await entryBlock("BTC"), "explicit_deny");
	const status = await policyStatus("crypto_perp");
	assert.equal(status.temporary[0].source, "funding");
	assert.deepEqual(status.effective, []);
	const draft = await previewPolicy(await readPolicy("crypto_perp"));
	await applyPolicy({ previewId: draft.previewId, expectedRevision: 0 });
	await assert.rejects(registry.addToBlacklist("ETH"));
	assert.equal(
		markUnavailable(
			scope,
			"ETH_USDT",
			"candles",
			new Error("CONTRACT_NOT_FOUND"),
		),
		true,
	);
	assert.equal((await readPolicy("crypto_perp")).revision, 1);
	assert.deepEqual(await registry.getAllowedSymbols(), []);
	process.env.TRADING_ACCOUNT_ID = "other";
	assert.equal(temporarilyUnavailable("ETH"), false);
	assert.equal(
		markUnavailable(scope, "ADA", "funding", new Error("51001")),
		false,
	);
	process.env.TRADING_ACCOUNT_ID = "audit";
	const before = calls;
	now = status.temporary[0].retryAt + 1;
	offline = true;
	assert.deepEqual(await registry.getAllowedSymbols(), []);
	assert.equal(temporarilyUnavailable("ETH"), true);
	assert.equal(await entryBlock("ETH"), "catalog_unavailable");
	offline = false;
	assert.deepEqual(await registry.getAllowedSymbols(), ["ETH"]);
	assert.equal(calls, before + 3);
	assert.equal(temporarilyUnavailable("ETH"), false);
	assert.equal(await entryBlock("BTC"), "explicit_deny");
	assert.equal(await entryBlock("ETH"), null);
	assert.equal(
		markUnavailable(scope, "ETH", "candles", new Error("CONTRACT_NO_COUNTER")),
		true,
	);
	assert.equal(await entryBlock("ETH"), "temporarily_unavailable");
	assert.deepEqual((await readPolicy("crypto_perp")).deniedSymbols.sort(), [
		"ADA",
		"BTC",
		"SOL",
		"XRP",
	]);
	const { buildFundingPrefetchSymbols } = await import(
		"../../src/scheduler/riskCoordinator"
	);
	assert.ok(!(await buildFundingPrefetchSymbols([])).includes("ETH"));
	assert.ok(
		(await buildFundingPrefetchSymbols([{ symbol: "ETH_USDT" }])).includes(
			"ETH",
		),
	);
} finally {
	Date.now = realNow;
}
const { syncRuntimeBackedAdvancedSettings } = await import(
	"../../src/services/advancedSettingsService"
);
const { normalizeConfigBackupPayload } = await import(
	"../../src/services/configBackupService"
);
const protectedKeys = [
	"SYMBOL_BLACKLIST",
	"TRADING_SYMBOLS",
	"SYMBOL_FILTER_MODE",
	"TOKENIZED_STOCK_CONTRACT_WATCHLIST",
];
for (const key of protectedKeys)
	await assert.rejects(syncRuntimeBackedAdvancedSettings(db, { [key]: "" }));
const backup = normalizeConfigBackupPayload({
	format: "quant.config.backup",
	version: 3,
	runtimeConfig: {
		...Object.fromEntries(protectedKeys.map((k) => [k, ""])),
		TRADING_INTERVAL_MINUTES: "5",
	},
});
assert.ok(backup.ok);
assert.deepEqual(backup.skippedKeys, protectedKeys.sort());
assert.deepEqual(backup.runtimeConfig, [["TRADING_INTERVAL_MINUTES", "5"]]);
// Reset only the isolated fixture to the instant before the first migration.
await db.execute(
	"DELETE FROM system_config WHERE key LIKE 'instrument-policy:v1:%'",
);
const concurrent = await previewPolicy(await readPolicy("crypto_perp"));
const results = await Promise.allSettled([
	applyPolicy({ previewId: concurrent.previewId, expectedRevision: 0 }),
	registry.addToBlacklist("ETH"),
]);
assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
assert.equal(await entryBlock("BTC"), "explicit_deny");
if (results[1].status === "fulfilled")
	assert.equal(await entryBlock("ETH"), "explicit_deny");
else assert.equal((await readPolicy("crypto_perp")).revision, 1);
console.log(
	"PASS legacy deny merge, concurrent restrictions, scope, expiration, revalidation, migration and backup safety",
);
