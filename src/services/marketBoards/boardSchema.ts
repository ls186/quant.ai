// Keep offline imports and the live workspace on one schema without loading trading services.
import type { Client } from "@libsql/client";

export async function ensureConfigTable(db: Pick<Client, "execute">): Promise<void> {
	await db.execute(`
		CREATE TABLE IF NOT EXISTS system_config (
			key TEXT PRIMARY KEY,
			value TEXT NOT NULL,
			updated_at TEXT NOT NULL
		)
	`);
}

async function ensureReportsTable(db: Pick<Client, "execute">): Promise<void> {
	await db.execute(`
		CREATE TABLE IF NOT EXISTS market_board_ai_reports (
			id TEXT PRIMARY KEY,
			principal_key TEXT NOT NULL,
			created_at TEXT NOT NULL,
			scope TEXT NOT NULL,
			mode TEXT NOT NULL,
			symbols_json TEXT NOT NULL,
			headline TEXT NOT NULL,
			model TEXT,
			llm_status TEXT NOT NULL,
			report_json TEXT NOT NULL
		)
	`);
	const fields = await db.execute("PRAGMA table_info(market_board_ai_reports)");
	if (!fields.rows.some(r => r.name === "principal_key")) {
		await db.execute("ALTER TABLE market_board_ai_reports ADD COLUMN principal_key TEXT NOT NULL DEFAULT ''");
		await db.execute(`UPDATE market_board_ai_reports SET principal_key = json_extract(report_json, '$.principalKey')
			WHERE json_valid(report_json) AND json_type(report_json, '$.principalKey') = 'text'`);
	}
	await db.execute("CREATE INDEX IF NOT EXISTS idx_mbar_owner ON market_board_ai_reports(principal_key, created_at DESC)");
}

// A board page that only reads history must not initialize tables in the
// trading database. Initialize lazily on the first completed analysis.
const reportTables = new WeakMap<object, Promise<void>>();
export function ensureReportStorage(db: Pick<Client, "execute">) {
	const ready = reportTables.get(db);
	if (ready) return ready;
	const init = ensureReportsTable(db).catch(error => {
		reportTables.delete(db);
		throw error;
	});
	reportTables.set(db, init);
	return init;
}

const initializedDbs = new WeakMap<object, Promise<void>>();

/**
 * Independent research & watchlist tables prefixed `board_research_*`.
 * Strictly isolated from live trading ledger (`positions`, `trades`, `orders`, `ai_decisions`).
 */
export function ensureBoardResearchStorage(db: Pick<Client, "execute">): Promise<void> {
	const cached = initializedDbs.get(db);
	if (cached) return cached;
	const init = (async () => {
		await db.execute(`
			CREATE TABLE IF NOT EXISTS board_research_observations (
				observation_id TEXT PRIMARY KEY,
				principal_key TEXT NOT NULL,
				environment TEXT NOT NULL,
				scope TEXT NOT NULL,
				board TEXT NOT NULL,
				view_mode TEXT NOT NULL,
				rule_version TEXT NOT NULL,
				bucket_minute INTEGER NOT NULL,
				observed_at INTEGER NOT NULL,
				data_available_at INTEGER NOT NULL,
				candidate_count INTEGER NOT NULL,
				top_candidates_json TEXT NOT NULL,
				gaps_json TEXT NOT NULL,
				created_at TEXT NOT NULL
			)
		`);
		await db.execute(`
			CREATE UNIQUE INDEX IF NOT EXISTS idx_bro_dedup
			ON board_research_observations (principal_key, environment, scope, board, view_mode, rule_version, bucket_minute)
		`);
		await db.execute(`
			CREATE TABLE IF NOT EXISTS board_research_manifests (
				manifest_id TEXT PRIMARY KEY,
				parent_manifest_id TEXT,
				principal_key TEXT NOT NULL,
				environment TEXT NOT NULL,
				scope TEXT NOT NULL,
				board TEXT NOT NULL,
				view_mode TEXT NOT NULL,
				mode TEXT NOT NULL,
				asset_class TEXT NOT NULL,
				rule_version TEXT NOT NULL,
				algorithm_version TEXT NOT NULL,
				model_version TEXT,
				report_id TEXT,
				selected_at INTEGER NOT NULL,
				data_available_at INTEGER NOT NULL,
				quant_ready_at INTEGER,
				ai_ready_at INTEGER,
				first_tradable_at INTEGER,
				payload_json TEXT NOT NULL,
				created_at TEXT NOT NULL
			)
		`);
		await db.execute(`
			CREATE INDEX IF NOT EXISTS idx_brm_principal_created
			ON board_research_manifests (principal_key, created_at DESC)
		`);
		await db.execute(`
			CREATE TABLE IF NOT EXISTS board_research_runs (
				run_id TEXT PRIMARY KEY,
				principal_key TEXT NOT NULL,
				manifest_id TEXT NOT NULL,
				research_run_type TEXT NOT NULL,
				environment TEXT NOT NULL,
				status TEXT NOT NULL,
				created_at TEXT NOT NULL,
				started_at TEXT,
				completed_at TEXT,
				cancelled_at TEXT,
				params_json TEXT NOT NULL,
				result_json TEXT,
				error_message TEXT
			)
		`);
		await db.execute(`
			CREATE INDEX IF NOT EXISTS idx_brr_principal_created
			ON board_research_runs (principal_key, created_at DESC)
		`);
		await db.execute(`
			CREATE TABLE IF NOT EXISTS board_research_watchlist (
				id TEXT PRIMARY KEY,
				principal_key TEXT NOT NULL,
				candidate_key TEXT NOT NULL,
				symbol TEXT NOT NULL,
				scope TEXT NOT NULL,
				board TEXT NOT NULL,
				asset_class TEXT NOT NULL,
				long_exchange TEXT,
				short_exchange TEXT,
				rule_version TEXT NOT NULL,
				condition_json TEXT,
				enabled INTEGER NOT NULL DEFAULT 1,
				runtime_json TEXT NOT NULL,
				notes TEXT NOT NULL DEFAULT '',
				created_at TEXT NOT NULL,
				updated_at TEXT NOT NULL
			)
		`);
		await db.execute(`
			CREATE UNIQUE INDEX IF NOT EXISTS idx_brw_principal_cand
			ON board_research_watchlist (principal_key, candidate_key)
		`);
		await db.execute(`
			CREATE TABLE IF NOT EXISTS board_research_alert_events (
				id TEXT PRIMARY KEY,
				watchlist_id TEXT NOT NULL,
				principal_key TEXT NOT NULL,
				candidate_key TEXT NOT NULL,
				symbol TEXT NOT NULL,
				rule_version TEXT NOT NULL,
				direction TEXT NOT NULL,
				metric TEXT NOT NULL,
				metric_value REAL NOT NULL,
				threshold_value REAL NOT NULL,
				status TEXT NOT NULL DEFAULT 'active',
				triggered_at TEXT NOT NULL,
				reviewed_at TEXT,
				review_note TEXT
			)
		`);
		await db.execute(`
			CREATE INDEX IF NOT EXISTS idx_brae_principal_triggered
			ON board_research_alert_events (principal_key, triggered_at DESC)
		`);
	})().catch((err) => {
		initializedDbs.delete(db);
		throw err;
	});
	initializedDbs.set(db, init);
	return init;
}

const runTablesReady = new WeakMap<object, Promise<void>>();
export function ensureResearchRunStorage(db: Pick<Client, "execute">): Promise<void> {
	const cached = runTablesReady.get(db);
	if (cached) return cached;
	const init = (async () => {
		await ensureBoardResearchStorage(db);
		await db.execute(`
			CREATE TABLE IF NOT EXISTS board_research_outcomes (
				outcome_id TEXT PRIMARY KEY,
				run_id TEXT NOT NULL,
				manifest_id TEXT NOT NULL,
				principal_key TEXT NOT NULL,
				candidate_key TEXT NOT NULL,
				symbol TEXT NOT NULL,
				horizon_min INTEGER NOT NULL,
				selected_at INTEGER NOT NULL,
				data_available_at INTEGER NOT NULL,
				quant_ready_at INTEGER,
				ai_ready_at INTEGER,
				first_tradable_at INTEGER,
				evaluated_at INTEGER NOT NULL,
				status TEXT NOT NULL,
				metrics_json TEXT NOT NULL,
				created_at TEXT NOT NULL
			)
		`);
		await db.execute(`
			CREATE INDEX IF NOT EXISTS idx_brout_run
			ON board_research_outcomes (run_id, symbol)
		`);
		// Crash-recovery per v2 Section 6.3: mark any orphaned `running` rows from previous process crashes as failed.
		const orphanedIso = new Date().toISOString();
		await db.execute({
			sql: `UPDATE board_research_runs
				SET status = 'failed', completed_at = ?, error_message = ?
				WHERE status = 'running'`,
			args: [orphanedIso, "进程重启，未完成的研究任务已终止并释放租约"],
		});
	})().catch((err) => {
		runTablesReady.delete(db);
		throw err;
	});
	runTablesReady.set(db, init);
	return init;
}
