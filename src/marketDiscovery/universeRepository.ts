import type { Client } from "@libsql/client";
import type { Pool } from "./universeService";

const ready = new WeakSet<Client>();
async function ensureTable(db: Client) {
	if (!ready.has(db)) {
		await db.execute(
			"CREATE TABLE IF NOT EXISTS universe_snapshots (id TEXT PRIMARY KEY,scope TEXT NOT NULL,consumer TEXT NOT NULL,generated_at INTEGER NOT NULL,payload TEXT NOT NULL)",
		);
		await db.execute(
			"CREATE INDEX IF NOT EXISTS universe_by_scope ON universe_snapshots(scope,consumer,generated_at DESC)",
		);
		ready.add(db);
	}
}
export async function archiveUniverse(db: Client, view: Pool) {
	await ensureTable(db);
	await db.execute({
		sql: "INSERT OR IGNORE INTO universe_snapshots VALUES(?,?,?,?,?)",
		args: [
			view.snapshotId,
			view.scope,
			view.consumer,
			view.generatedAt,
			JSON.stringify(view),
		],
	});
	await db.execute({
		sql: "DELETE FROM universe_snapshots WHERE rowid IN (SELECT rowid FROM universe_snapshots WHERE scope=? AND consumer=? AND generated_at<? LIMIT 100)",
		args: [view.scope, view.consumer, view.generatedAt - 30 * 86400000],
	});
}

// A historical report is never an execution permission or a fallback for a failed refresh.
export async function readUniverseHistory(
	db: Client,
	scope: string,
	consumer: Pool["consumer"],
	before: number,
) {
	await ensureTable(db);
	const result = await db.execute({
		sql: "SELECT payload FROM universe_snapshots WHERE scope=? AND consumer=? AND generated_at<=? ORDER BY generated_at DESC LIMIT 100",
		args: [scope, consumer, before],
	});
	const pools: Pool[] = [];
	for (const row of result.rows) {
		try {
			const v = JSON.parse(String(row.payload)) as Pool;
			if (v && v.scope === scope && v.consumer === consumer && v.generatedAt <= before) {
				pools.push(v);
			}
		} catch {}
	}
	return pools;
}
