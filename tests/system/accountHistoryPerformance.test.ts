import "./helpers/offlineTrading.mjs";
import assert from "node:assert/strict";
import { createClient, type Client, type InArgs } from "@libsql/client";
import { quantEnvironment } from "../../src/quant/environment";
import { readAccountHistoryStats } from "../../src/database/accountHistorySeed";

Object.assign(process.env, {
	EXCHANGE: "binance", BINANCE_USE_TESTNET: "true", TRADING_ACCOUNT_ID: "history-indexes", INITIAL_BALANCE: "",
});
const { initDatabase } = await import("../../src/database/init");
const db = createClient({ url: process.env.DATABASE_URL! });
const env = quantEnvironment();
const other = "okx:testnet:" + "c".repeat(24);
const insert = (time: string, value: number, environment: string | null) =>
	db.execute({
		sql: `INSERT INTO account_history(timestamp,total_value,available_cash,unrealized_pnl,realized_pnl,return_percent,environment)
			VALUES (?,?,0,0,0,0,?)`,
		args: [time, value, environment],
	});
try {
	await initDatabase({ exitOnError: false });
	await insert("2026-01-01T00:00:00Z", 9000, other);
	await insert("2026-02-01T00:00:00Z", 0, env.id);
	await insert("2026-03-01T00:00:00.900Z", 200, env.id);
	// Same UTC second as the previous sample. Ordering uses insertion id, not milliseconds.
	await insert("2026-03-01T08:00:00.100+08:00", 190, env.id);
	await insert("2026-04-01 00:00:00", 220, env.id);
	let plan: string[] = [];
	const inspect: Pick<Client, "execute"> = {
		execute: async (stmt, args?: InArgs) => {
			if (typeof stmt === "object" && stmt.sql.includes(" AS peak")) {
				const result = await db.execute({ ...stmt, sql: "EXPLAIN QUERY PLAN " + stmt.sql });
				plan = result.rows.map(row => String(row.detail));
			}
			return typeof stmt === "string" ? db.execute(stmt, args) : db.execute(stmt);
		},
	};
	const expected = { unresolved: false, baseline: 200, peak: 220 };
	assert.deepEqual(await readAccountHistoryStats(inspect, env), expected);
	assert(!plan.some(s => s.includes("TEMP B-TREE")), "history baseline must not require a temporary sort");
	for (const suffix of ["env_peak", "env_time", "unresolved"]) {
		assert(plan.some(s => s.includes("idx_account_history_" + suffix)), "missing risk query index " + suffix);
	}
	// On a new database there are no ANALYZE stats. A generic environment
	// index can make SQLite sort the entire account for these LIMIT 1 reads.
	for (const query of [
		"SELECT total_value,available_cash,timestamp FROM account_history WHERE environment=? ORDER BY id ASC LIMIT 1",
		"SELECT timestamp,total_value FROM account_history WHERE environment=? AND julianday(timestamp)<=julianday('2026-05-01') ORDER BY julianday(timestamp) DESC,id DESC LIMIT 1",
		"SELECT timestamp,total_value FROM account_history WHERE environment=? AND julianday(timestamp) BETWEEN julianday('2026-01-01') AND julianday('2026-05-01') ORDER BY julianday(timestamp),id",
	]) {
		const { rows } = await db.execute({ sql: "EXPLAIN QUERY PLAN " + query, args: [env.id] });
		assert(!rows.some(r => String(r.detail).includes("TEMP B-TREE")), "risk indexes caused a full history sort for " + query);
	}
	const negative = await insert("2026-01-02 00:00:00", -7, "gate:live:" + "d".repeat(24));
	assert.deepEqual(await readAccountHistoryStats(db, { ...env, id: "gate:live:" + "d".repeat(24) }), {
		unresolved: false, baseline: null, peak: -7,
	});
	await db.execute({ sql: "DELETE FROM account_history WHERE id=?", args: [negative.lastInsertRowid!] });
	for (const bad of [null, " ", "binance:testnet:unconfigured", "okx:live:" + "x".repeat(24)]) {
		const row = await insert("2026-01-01 00:00:00", 9999, bad);
		assert.deepEqual(await readAccountHistoryStats(db, env), { ...expected, unresolved: true });
		await db.execute({ sql: "UPDATE account_history SET environment=? WHERE id=?", args: [other, row.lastInsertRowid!] });
		assert.deepEqual(await readAccountHistoryStats(db, env), expected);
	}
	await insert("2026-05-01 00:00:00", 230, env.id);
	assert.deepEqual(await readAccountHistoryStats(db, env), { ...expected, peak: 230 });
	console.log("Account safety history uses indexed lookups and keeps ownership, peak and baseline semantics");
} finally {
	db.close();
}
