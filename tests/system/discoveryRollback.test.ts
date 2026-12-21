import "./helpers/offlineTrading.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
const modes = ["legacy", "shadow", "shared", "legacy"];
if (!process.env.DISCOVERY_RESTART_TEST) {
	const root = mkdtempSync(join(tmpdir(), "discovery-rollback-"));
	for (const [index, mode] of modes.entries()) {
		const output = execFileSync(
			process.execPath,
			[
				"--import",
				"./tests/system/helpers/safetyPreload.mjs",
				"--import",
				"tsx",
				fileURLToPath(import.meta.url),
			],
			{
				env: {
					...process.env,
					DISCOVERY_RESTART_TEST: root,
					DISCOVERY_RESTART_STEP: String(index),
				},
				encoding: "utf8",
				timeout: 30000,
			},
		);
		assert(output.includes("active=" + mode), output);
		console.log("boot", index, mode);
	}
	console.log("PASS isolated discovery rollback");
} else {
	const root = process.env.DISCOVERY_RESTART_TEST;
	assert(root.startsWith(join(tmpdir(), "discovery-rollback-")));
	const step = Number(process.env.DISCOVERY_RESTART_STEP);
	Object.assign(process.env, {
		DATABASE_URL: "file:" + join(root, "isolated.db"),
		MARKET_DISCOVERY_MODE: "legacy",
		MARKET_DISCOVERY_QUALITY: "compat-v1",
		TRADING_LOOPS_ENABLED: "false",
	});
	const { createClient } = await import("../../src/database/runtimeClient");
	const db = createClient({ url: process.env.DATABASE_URL! });
	const {
		initializeAdvancedSettings,
		readAdvancedSettings,
		saveAdvancedSettings,
	} = await import("../../src/services/advancedSettingsService");
	await initializeAdvancedSettings(db);
	if (step === 0)
		await db.execute(
			"INSERT INTO system_config VALUES ('test:unreconciled','preserve','0')",
		);
	assert.equal(
		(
			await db.execute(
				"SELECT value FROM system_config WHERE key='test:unreconciled'",
			)
		).rows[0].value,
		"preserve",
	);
	const { sharedDiscovery } = await import(
		"../../src/marketDiscovery/compatibility"
	);
	const { beginDiscovery, discoveryStatus } = await import(
		"../../src/marketDiscovery/metrics"
	);
	assert.equal(sharedDiscovery(), modes[step] === "shared");
	const trace = await beginDiscovery("scanner", 25000);
	assert.equal(!!trace, modes[step] !== "legacy");
	const rows = [{ symbol: "BTC" }];
	trace?.compare(rows, () => rows);
	trace?.dispatch("scanner", 25000, rows);
	const state = await discoveryStatus();
	assert.equal(state.mode, modes[step]);
	if (trace) assert.equal(state.batches?.[0].latest?.calls, 1);
	if (step + 1 < modes.length) {
		const { revision } = await readAdvancedSettings(db);
		await saveAdvancedSettings(db, {
			revision,
			updates: { MARKET_DISCOVERY_MODE: modes[step + 1] },
		});
		assert.equal(sharedDiscovery(), modes[step] === "shared");
	}
	console.log("active=" + state.mode);
	db.close();
}
