import type { Client } from "@libsql/client";
const candidateTablesReady = new WeakMap<Client, Promise<void>>();
export async function ensurePositionCycleCandidateTable(client: Client): Promise<void> {
	let tableReady = candidateTablesReady.get(client);
	if (!tableReady) {
		tableReady = client
			.executeMultiple(`
				CREATE TABLE IF NOT EXISTS position_cycle_candidates (
					id TEXT PRIMARY KEY,
					symbol TEXT NOT NULL,
					side TEXT NOT NULL,
					target_profile TEXT NOT NULL,
					source_signal_id TEXT,
					grade TEXT NOT NULL,
					score REAL NOT NULL,
					timeframes TEXT NOT NULL DEFAULT '[]',
					evidence_json TEXT NOT NULL DEFAULT '{}',
					forward_evaluation_json TEXT NOT NULL DEFAULT '{}',
					status TEXT NOT NULL,
					linked_position_uid TEXT,
					claim_token TEXT,
					claimed_at TEXT,
					execution_environment TEXT,
					execution_context TEXT,
					expires_at TEXT NOT NULL,
					created_at TEXT NOT NULL,
					updated_at TEXT NOT NULL,
					closed_at TEXT,
					realized_pnl REAL,
					feedback_json TEXT NOT NULL DEFAULT '{}'
				);
				CREATE INDEX IF NOT EXISTS idx_position_cycle_candidates_status_created ON position_cycle_candidates(status, created_at DESC);
				CREATE INDEX IF NOT EXISTS idx_position_cycle_candidates_symbol_profile ON position_cycle_candidates(symbol, target_profile);
				CREATE INDEX IF NOT EXISTS idx_position_cycle_candidates_position_uid ON position_cycle_candidates(linked_position_uid);
				CREATE INDEX IF NOT EXISTS idx_position_cycle_candidates_expires ON position_cycle_candidates(expires_at);
			`)
			.then(async () => {
				const columns = await client.execute(
					"PRAGMA table_info(position_cycle_candidates)",
				);
				const names = new Set(
					(columns.rows as Array<Record<string, unknown>>).map((row) =>
						String(row.name || ""),
					),
				);
				if (!names.has("claim_token")) {
					await client.execute(
						"ALTER TABLE position_cycle_candidates ADD COLUMN claim_token TEXT",
					);
				}
				if (!names.has("claimed_at")) {
					await client.execute(
						"ALTER TABLE position_cycle_candidates ADD COLUMN claimed_at TEXT",
					);
				}
				if (!names.has("execution_environment")) {
					await client.execute("ALTER TABLE position_cycle_candidates ADD COLUMN execution_environment TEXT");
				}
				if (!names.has("execution_context")) {
					await client.execute("ALTER TABLE position_cycle_candidates ADD COLUMN execution_context TEXT");
				}
			}).catch(error => { candidateTablesReady.delete(client); throw error; });
		candidateTablesReady.set(client, tableReady);
	}
	return tableReady;
}
