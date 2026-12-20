import "./helpers/offlineTrading.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { createClient } from "@libsql/client";
import { mkdtempSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
	pin4h,
	trendView,
	pinConfigured4h,
} from "../../src/marketDiscovery/fourHourView";
import { resolveMinuteScalpUniverse } from "../../src/quant/minuteScalpUniverse";
test("restart, revocation, completion, late view and version isolation", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "t8-"));
	const url = pathToFileURL(join(dir, "test.db")).href;
	let db = createClient({ url });
	t.after(async () => {
		db.close();
		await rm(dir, { recursive: true, force: true, maxRetries: 5 });
	});
	const key = { environment: "paper", barClose: 14400000, version: "v1" };
	const view = {
		id: "snap",
		publishedAt: key.barClose,
		symbols: ["SOL", "ETH", "BTC"],
	};
	const available = ["ETH", "SOL", "ADA"];
	const row = {
		symbol: "ETH",
		closedAt: key.barClose - 1,
		receivedAt: key.barClose,
		turnover: 100,
		persistence: 0.8,
	};
	assert.deepEqual(
		trendView(
			key,
			"snap",
			key.barClose,
			[
				row,
				{ ...row, symbol: "SOL", turnover: 200 },
				{ ...row, symbol: "ADA", receivedAt: key.barClose + 1, persistence: 1 },
			],
			available,
			2,
		).symbols,
		["SOL", "ETH"],
	);
	assert.deepEqual(
		await pinConfigured4h(
			db,
			key.environment,
			key.barClose,
			["ETH"],
			new Set(),
		),
		["ETH"],
	);
	assert.deepEqual(
		await pinConfigured4h(
			db,
			key.environment,
			key.barClose,
			available,
			new Set(),
		),
		["ETH"],
	);
	assert.deepEqual(await pin4h(db, key, available, new Set(), view), [
		"SOL",
		"ETH",
	]);
	db.close();
	db = createClient({ url });
	assert.deepEqual(
		await pin4h(db, key, ["BTC", "SOL", "ADA"], new Set(), {
			...view,
			symbols: ["ADA"],
		}),
		["SOL"],
	);
	assert.deepEqual(await pin4h(db, key, available, new Set(["SOL"])), []);
	assert.deepEqual(
		await pin4h(db, { ...key, version: "v2" }, available, new Set()),
		[],
	);
	assert.deepEqual(
		await pin4h(db, { ...key, environment: "live" }, available, new Set(), {
			...view,
			publishedAt: key.barClose + 1,
		}),
		[],
	);
	await db.execute(
		"UPDATE midterm_4h_views SET symbols='corrupt' WHERE scope='research'",
	);
	assert.deepEqual(await pin4h(db, key, available, new Set(), view), []);
});
test("live minute strategy never probes extra symbols", () => {
	const fail = async () => {
		throw Error("unexpected probe");
	};
	const result = resolveMinuteScalpUniverse(
		[{ symbol: "ETH_USDT" }, { symbol: "SOL_USDT" }],
		{
			execution: "live",
			minuteScalpSymbols: ["ETH"],
			minuteScalpUniverse: "dynamic",
			feeBpsPerSide: 2,
			slippageBpsPerSide: 1,
			minEdgeBps: 1,
			maxSpreadBps: 1,
		} as Parameters<typeof resolveMinuteScalpUniverse>[1],
		{ candles: fail, health: fail, book: fail },
	);
	assert.equal(result.state.costFeasible, true);
	assert.deepEqual(result.symbols, ["ETH"]);
	assert.equal(result.state.refreshing, false);
});
