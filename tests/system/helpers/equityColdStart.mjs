// Read the parent fixture in a fresh process, with no runtime or policy caches.
import assert from "node:assert/strict";
import "./offlineTrading.mjs";

const [url, mode, allow, pending, stored] = process.argv.slice(2);
assert.match(url, /offline-trading-import-[^/]+\/test\.db$/);
Object.assign(process.env, {
	DATABASE_URL: url, EXCHANGE: "binance", BINANCE_USE_TESTNET: "true", TRADING_ACCOUNT_ID: "demo",
	TOKENIZED_STOCK_CONTRACT_EXECUTION_MODE: "dry_run",
});
await import("./verifiedBinance");
const { quantDb: db } = await import("../../../src/quant/storage");
const { readPolicy } = await import("../../../src/system/instrumentPolicy");
const { assertEntryAuthorized } = await import("../../../src/services/instrumentEntryGuard");
const policy = await readPolicy("tokenized_equity_derivative");
assert.equal(policy.entryMode, mode);
assert.deepEqual(policy.allowedSymbols, allow.split(",").filter(Boolean));
assert.deepEqual(policy.pendingEquitySymbols ?? [], pending.split(",").filter(Boolean));
if (stored === "paused") {
	const { previewPolicy, applyPolicy } = await import("../../../src/system/instrumentPolicy");
	const view = await previewPolicy({ ...policy, allowedSymbols: ["AMD"], deniedSymbols: ["SPY"] });
	assert.deepEqual(view.added, []);
	const saved = await applyPolicy({ previewId: view.previewId, expectedRevision: 0 });
	assert.equal(saved.entryMode, "manage_only");
	assert.deepEqual(saved.pendingEquitySymbols, ["SPY"]);
	await assert.rejects(previewPolicy({ ...saved, migrateSymbols: ["SPY"], allowedSymbols: ["AMD", "SPY"] }));
	await assert.rejects(assertEntryAuthorized("AMDUSDT", "dry_run", db), /manage_only/);
} else if (stored) {
	assert.deepEqual(policy.observedSymbols, ["XPERP"]);
	assert.deepEqual(policy.deniedSymbols, ["TSLA"]);
	await assert.rejects(assertEntryAuthorized("TSLAUSDT", "dry_run", db), /explicit_deny/);
	const { previewPolicy, applyPolicy } = await import("../../../src/system/instrumentPolicy");
	const view = await previewPolicy({ ...policy, allowedSymbols: [...policy.allowedSymbols, "AMD"] });
	const saved = await applyPolicy({ previewId: view.previewId, expectedRevision: policy.revision, confirmExpansion: true });
	assert.deepEqual(saved.deniedSymbols, ["TSLA"]);
	assert.deepEqual(saved.observedSymbols, ["XPERP"]);
	await assert.rejects(assertEntryAuthorized("TSLAUSDT", "dry_run", db), /explicit_deny/);
}
if (allow.includes("NVDA")) await assertEntryAuthorized("NVDAUSDT", "dry_run", db);
if (pending.includes("SPY")) {
	await assert.rejects(assertEntryAuthorized("SPYUSDT", "dry_run", db), /manage_only|outside_allowlist|explicit_deny/);
} else if (allow.includes("SPY")) await assertEntryAuthorized("SPYUSDT", "dry_run", db);
