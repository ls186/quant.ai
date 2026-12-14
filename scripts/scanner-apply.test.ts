import { strict as assert } from "node:assert";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";

import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { createClient } from "@libsql/client";

async function main() {
	const cwd = process.cwd();
	const temp = mkdtempSync(join(cwd, "node_modules", "scanner-apply-"));
	process.on("exit", () => {
		process.chdir(cwd);
		rmSync(temp, { recursive: true, force: true });
	});
	process.chdir(temp);
	process.env.DATABASE_URL = "file::memory:?cache=shared";
	process.env.EXCHANGE = "binance";
	process.env.BINANCE_USE_TESTNET = "true";
	globalThis.fetch = async () => {
		throw Error("network_disabled");
	};
	const db = createClient({ url: process.env.DATABASE_URL });
	await db.execute("CREATE TABLE system_config (key TEXT PRIMARY KEY, value TEXT,updated_at TEXT)");
	await db.execute(
		"CREATE TABLE scanner_config (filter_id TEXT PRIMARY KEY,name TEXT,enabled BOOLEAN,weight REAL,params TEXT,updated_at TEXT)",
	);
	const { scannerLabStatus } = await import("../src/backtesting/scannerLab/service");
	const { previewScannerApply, applyScannerRun } = await import("../src/backtesting/scannerLab/apply");
	const { folder } = await import("../src/backtesting/scannerLab/archive");
	const { quantEnvironment } = await import("../src/quant/environment");
	const dir = folder(quantEnvironment().id);
	const s = await scannerLabStatus();
	const id = Date.now() + "-" + randomUUID() + ".json";
	const change = { id: "momentum_surge", weight: 1.7 };
	const request = {
		source: "history",
		symbols: ["BTC"],
		revision: s.revision,
		end: Date.now(),
		hours: 24,
		fee: 5,
		slippage: 2,
		filters: [change],
		settings: {
			cooldownMinutes: 7,
			bridgeMinGrade: s.values.bridgeMinGrade === "A" ? "S" : "A",
			forwardMinWinProbability: 0.53,
		},
	};
	writeFileSync(
		join(dir, id),
		JSON.stringify({
			id,
			request,
			study: { status: "validated", trials: [{ patch: { settings: { llmTriggerMinGrade: "B" }, filters: [] } }] },
		}),
	);
	const choice = { id, trial: -1 };
	await assert.rejects(previewScannerApply(db, { ...choice, settings: {} }));
	await assert.rejects(previewScannerApply(db, { ...choice, trial: 1 }));
	const ai = await previewScannerApply(db, { id, trial: 0 });
	assert.equal(ai.changes.length, 1);
	const first = await previewScannerApply(db, choice);
	assert(first.token);
	assert(first.changes.some((c) => c.key === "cooldownMinutes.S"));
	assert(first.changes.some((c) => c.key === "momentum_surge.weight"));
	const confirm = { ...choice, acknowledged: true, token: first.token };
	await assert.rejects(applyScannerRun(db, { ...confirm, acknowledged: false }));
	await assert.rejects(applyScannerRun(db, { ...confirm, trial: 0 }), /stale/);
	await assert.rejects(applyScannerRun(db, confirm), /stale/);
	const second = await previewScannerApply(db, choice);
	await db.execute("INSERT INTO system_config VALUES ('runtime:XYZ','test','')");
	await assert.rejects(applyScannerRun(db, { ...confirm, token: second.token }), /stale/);
	assert.equal((await db.execute("SELECT * FROM scanner_config")).rows.length, 0);
	const current = await previewScannerApply(db, choice);
	const done = await applyScannerRun(db, { ...confirm, token: current.token });
	assert.deepEqual(done.changes, current.changes);
	assert.equal((await scannerLabStatus()).values.cooldownMinutes, 7);
	const { loadScannerConfig, saveScannerConfig } = await import("../src/scanner/config");
	assert.deepEqual((await loadScannerConfig()).dedupCooldownByGrade, {});
	await saveScannerConfig({ dedupCooldownByGrade: { S: 1800000, A: 1200000 } });
	assert.deepEqual((await loadScannerConfig()).dedupCooldownByGrade, { S: 1800000, A: 1200000 });
	assert.equal((await db.execute("SELECT weight FROM scanner_config")).rows[0].weight, 1.7);
	assert.equal((await db.execute("SELECT * FROM scanner_lab_applications")).rows.length, 1);
	assert.equal((await previewScannerApply(db, choice)).stale, true);
	console.log("PASS isolated preview, stale, scope, confirmation, filter persistence and cooldown");
	db.close();
}
main().then(
	() => process.exit(0),
	(error) => {
		console.error(error);
		process.exit(1);
	},
);
