import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
const load = path => import(pathToFileURL(resolve(path)).href);
assert.match(process.env.TEST_UPGRADE_DB, /offline-trading-import-[^/]+\/test\.db$/);
await load("./tests/system/helpers/offlineTrading.mjs");
Object.assign(process.env, {
	DATABASE_URL: process.env.TEST_UPGRADE_DB, EXCHANGE: "binance", BINANCE_USE_TESTNET: "true",
	TRADING_ACCOUNT_ID: "demo", TOKENIZED_STOCK_CONTRACT_EXECUTION_MODE: "dry_run",
});
await load("./tests/system/helpers/verifiedBinance.ts");
const { quantDb: db } = await load("./src/quant/storage.ts");
await db.execute("CREATE TABLE IF NOT EXISTS system_config(key TEXT PRIMARY KEY,value TEXT,updated_at TEXT)");
// Reset only the preceding scenario in this dedicated temporary database.
await db.execute("DELETE FROM system_config WHERE key LIKE 'instrument-policy:v1:tokenized_equity_derivative:%'");
await db.execute({
	sql:"INSERT OR REPLACE INTO system_config(key,value) VALUES('runtime:TOKENIZED_STOCK_CONTRACT_WATCHLIST',?)",
	args:[process.env.TEST_CSV],
});
const { bindLegacyPolicyScopes, readPolicy, previewPolicy, applyPolicy } = await load("./src/system/instrumentPolicy.ts");
const { assertEntryAuthorized } = await load("./src/services/instrumentEntryGuard.ts");
await bindLegacyPolicyScopes();
const policy = await readPolicy("tokenized_equity_derivative");
assert.equal(policy.entryMode, process.env.TEST_MODE);
await assert.rejects(assertEntryAuthorized("SPYUSDT", "dry_run", db), /manage_only|outside_allowlist/);
if (process.env.TEST_STORED === "v1") {
	const view = await previewPolicy({ ...policy, observedSymbols: ["XPERP"], deniedSymbols: ["TSLA"] });
	await applyPolicy({ previewId: view.previewId, expectedRevision: 0 });
}
