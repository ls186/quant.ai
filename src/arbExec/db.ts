/**
 * Dedicated Isolated Execution Database (`data/arb-{env}.db` — v2 Section 8.4).
 *
 * Security & Storage Guarantees:
 * - Strictly separate SQLite file/connection from main `trading.db`.
 * - Single-writer process lease (`arb_instance_lock`) with monotonic `writerEpoch` preventing split-brain dual-active writers.
 * - Immutable append-only audit tables protected by SQLite `BEFORE UPDATE / BEFORE DELETE` triggers
 *   (`arb_order_events`, `arb_leg_fills`, `arb_funding_ledger`, `arb_operator_actions`, `arb_risk_events`).
 * - Unique active-position constraint prevents concurrent penetration on the same `(economic_symbol, long_account_key, short_account_key)`.
 * - NEVER persists raw API keys, secrets, signed URLs, or unredacted upstream error bodies.
 */

import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { type Client, createClient, type TransactionMode } from "@libsql/client";
import type { ArbExecMode } from "./types";

export interface ArbDbHandle {
	client: Client;
	environment: ArbExecMode;
	dbPath: string;
	instanceId: string;
	writerEpoch: number;
	releaseLock: () => Promise<void>;
	assertWriterEpoch: () => Promise<void>;
	heartbeat: () => Promise<void>;
	close: () => Promise<void>;
}

const DEFAULT_LOCK_TTL_MS = 30_000;
const BUSY_RETRY_TIMEOUT_MS = 5_000;

function isSqliteBusy5(err: unknown): boolean {
	if (!err || typeof err !== "object") return false;
	const f = err as { code?: unknown; rawCode?: unknown };
	return f.code === "SQLITE_BUSY" && (f.rawCode === undefined || f.rawCode === 5);
}

function isSimpleReadSql(input: unknown): boolean {
	const sql = typeof input === "string" ? input : (input && typeof input === "object" && "sql" in input ? String((input as { sql: unknown }).sql) : "");
	const trimmed = sql.trimStart();
	if (/;\s*\S/.test(trimmed)) return false;
	return /^(SELECT|EXPLAIN)\b/i.test(trimmed);
}

async function waitForArbLock<T>(run: () => Promise<T>): Promise<T> {
	const started = performance.now();
	let attempts = 0;
	for (;;) {
		try {
			return await run();
		} catch (err) {
			if (!isSqliteBusy5(err)) throw err;
			const remaining = BUSY_RETRY_TIMEOUT_MS - (performance.now() - started);
			if (remaining <= 0) throw err;
			await new Promise((r) => setTimeout(r, Math.min(remaining, 10 * 2 ** Math.min(attempts++, 4))));
		}
	}
}

/**
 * Hardened per-handle libsql wrapper matching `runtimeClient.ts` lessons while staying 100% isolated from main DB:
 * - Dedicated per-DB async write mutex covering ALL writes (`execute` writes AND `transaction("write")` lifetimes)
 *   so concurrent writers never trigger `SQLITE_BUSY` or starve the JS event loop.
 * - Uses `tx.executeMultiple("COMMIT")` to avoid libsql 0.5.22 retaining unfinalized native statement state on prepared COMMIT.
 * - Reconnects idle handle on `SQLITE_BUSY` so poisoned native statement state is never reused.
 */
function wrapIsolatedArbClient(raw: Client): Client {
	let writeTail: Promise<unknown> = Promise.resolve();
	let attemptTail: Promise<unknown> = Promise.resolve();

	const acquireWrite = (): Promise<() => void> => {
		let release!: () => void;
		const gate = new Promise<void>((resolveGate) => {
			release = resolveGate;
		});
		const prev = writeTail;
		writeTail = prev.then(() => gate, () => gate);
		return prev.then(() => {
			let done = false;
			return () => {
				if (done) return;
				done = true;
				release();
			};
		});
	};

	const writing = async <T>(run: () => Promise<T>): Promise<T> => {
		const release = await acquireWrite();
		try {
			return await run();
		} finally {
			release();
		}
	};

	const attempt = <T>(run: () => Promise<T>): Promise<T> => {
		const next = attemptTail.then(async () => {
			try {
				return await run();
			} catch (err) {
				if ((err as { code?: string })?.code === "SQLITE_BUSY" && !raw.closed) {
					try {
						await Promise.resolve(raw.reconnect());
					} catch {
						// ignore reconnect errors
					}
				}
				throw err;
			}
		});
		attemptTail = next.catch(() => {});
		return next;
	};

	const origExecute = raw.execute.bind(raw);
	const origTransaction = raw.transaction.bind(raw);
	const origExecuteMultiple = raw.executeMultiple.bind(raw);

	return new Proxy(raw, {
		get(target, prop, receiver) {
			if (prop === "execute") {
				return (...args: Parameters<Client["execute"]>) => {
					const run = () => waitForArbLock(() => attempt(() => origExecute(...args)));
					return isSimpleReadSql(args[0]) ? run() : writing(run);
				};
			}
			if (prop === "executeMultiple") {
				return (sql: string) => writing(() => attempt(() => origExecuteMultiple(sql)));
			}
			if (prop === "transaction") {
				return async (mode?: TransactionMode) => {
					const release = mode === "read" ? () => {} : await acquireWrite();
					let tx: Awaited<ReturnType<Client["transaction"]>>;
					try {
						tx = await waitForArbLock(() => attempt(() => origTransaction(mode)));
					} catch (err) {
						release();
						throw err;
					}
					const origRollback = tx.rollback.bind(tx);
					const origClose = tx.close.bind(tx);
					const releaseIfClosed = () => {
						if (tx.closed) release();
					};
					tx.commit = async () => {
						try {
							await waitForArbLock(() => tx.executeMultiple("COMMIT"));
						} finally {
							releaseIfClosed();
						}
					};
					tx.rollback = async () => {
						try {
							await origRollback();
						} finally {
							releaseIfClosed();
						}
					};
					tx.close = () => {
						try {
							origClose();
						} finally {
							releaseIfClosed();
						}
					};
					return tx;
				};
			}
			const val = Reflect.get(target, prop, receiver);
			return typeof val === "function" ? val.bind(target) : val;
		},
	});
}

export async function openIsolatedArbDb(options: {
	environment: ArbExecMode;
	filePath?: string;
	instanceId?: string;
	lockTtlMs?: number;
	/** Optional existing Client (e.g. shared `:memory:` in unit tests) */
	existingClient?: Client;
	nowMs?: () => number;
}): Promise<ArbDbHandle> {
	const env = options.environment;
	const nowFn = options.nowMs ?? Date.now;
	const lockTtlMs = Math.max(2_000, options.lockTtlMs ?? DEFAULT_LOCK_TTL_MS);
	const instanceId = options.instanceId ?? `arbexec_${randomUUID().replace(/-/g, "").slice(0, 12)}`;

	let client: Client;
	let dbPath: string;
	let ephemeralTempDir: string | null = null;
	if (options.existingClient) {
		client = wrapIsolatedArbClient(options.existingClient);
		dbPath = options.filePath ?? ":memory:";
	} else {
		dbPath = options.filePath ?? resolve(process.cwd(), process.env.ARB_EXEC_DB_PATH || `data/arb-${env}.db`);
		if (dbPath === ":memory:") {
			// @libsql/client resets `this.#db = null` on `transaction("write")` and lazily opens a fresh connection,
			// which would wipe a raw `:memory:` database. Back `:memory:` with an isolated ephemeral temp file instead.
			ephemeralTempDir = mkdtempSync(join(tmpdir(), "quant-arb-exec-"));
			const tempDbFile = join(ephemeralTempDir, `arb-${env}.db`);
			dbPath = tempDbFile;
			client = wrapIsolatedArbClient(createClient({ url: `file:${tempDbFile}` }));
		} else {
			const baseName = basename(resolve(dbPath)).toLowerCase();
			if (baseName === "trading.db" || baseName === "trading.sqlite" || baseName === "quant.db") {
				throw new Error(`arb_db_cannot_point_to_main_trading_db:${baseName}`);
			}
			mkdirSync(dirname(resolve(dbPath)), { recursive: true });
			client = wrapIsolatedArbClient(createClient({
				url: `file:${resolve(dbPath)}`,
			}));
		}
	}

	if (!options.existingClient) {
		await client.execute("PRAGMA journal_mode = WAL").catch(() => {});
		await client.execute("PRAGMA synchronous = FULL").catch(() => {});
	}
	await client.execute("PRAGMA foreign_keys = ON").catch(() => {});

	await initializeArbSchema(client);

	// Acquire single-writer process lease atomically
	const now = nowFn();
	const expiresAt = now + lockTtlMs;
	const existing = await client.execute({
		sql: "SELECT environment, instance_id, writer_epoch, lease_expires_at FROM arb_instance_lock WHERE lock_name = 'primary_writer'",
		args: [],
	});

	let writerEpoch = 1;
	if (existing.rows.length > 0) {
		const row = existing.rows[0];
		const boundEnv = String(row.environment);
		if (boundEnv !== env) {
			throw new Error(`arb_db_environment_mismatch:db=${boundEnv}:requested=${env}`);
		}
		const holderId = String(row.instance_id);
		const holderEpoch = Number(row.writer_epoch);
		const holderExpires = Number(row.lease_expires_at);
		if (holderId !== instanceId && holderExpires > now) {
			throw new Error(`arb_writer_lock_held_by_another_instance:${holderId}:epoch=${holderEpoch}`);
		}
		writerEpoch = holderEpoch + 1;
		const upd = await client.execute({
			sql: `UPDATE arb_instance_lock
				SET instance_id = ?, writer_epoch = ?, pid = ?, heartbeat_at = ?, lease_expires_at = ?
				WHERE lock_name = 'primary_writer' AND environment = ? AND writer_epoch = ?`,
			args: [instanceId, writerEpoch, process.pid, now, expiresAt, env, holderEpoch],
		});
		if (!upd.rowsAffected) {
			throw new Error("arb_writer_lock_contention_race");
		}
	} else {
		await client.execute({
			sql: `INSERT INTO arb_instance_lock (lock_name, environment, instance_id, writer_epoch, pid, heartbeat_at, lease_expires_at)
				VALUES ('primary_writer', ?, ?, 1, ?, ?, ?)`,
			args: [env, instanceId, process.pid, now, expiresAt],
		});
	}

	const assertWriterEpoch = async () => {
		const ts = nowFn();
		const cur = await client.execute({
			sql: "SELECT environment, instance_id, writer_epoch, lease_expires_at FROM arb_instance_lock WHERE lock_name = 'primary_writer'",
			args: [],
		});
		const r = cur.rows[0];
		if (
			!r
			|| String(r.environment) !== env
			|| String(r.instance_id) !== instanceId
			|| Number(r.writer_epoch) !== writerEpoch
			|| Number(r.lease_expires_at) <= ts
		) {
			throw new Error(`arb_writer_epoch_fenced:expected=${writerEpoch}:actual=${r ? String(r.writer_epoch) : "none"}`);
		}
	};

	const heartbeat = async () => {
		const ts = nowFn();
		const upd = await client.execute({
			sql: `UPDATE arb_instance_lock
				SET heartbeat_at = ?, lease_expires_at = ?
				WHERE lock_name = 'primary_writer' AND environment = ? AND instance_id = ? AND writer_epoch = ? AND lease_expires_at > ?`,
			args: [ts, ts + lockTtlMs, env, instanceId, writerEpoch, ts],
		});
		if (!upd.rowsAffected) {
			throw new Error("arb_writer_heartbeat_lost_lease");
		}
	};

	const releaseLock = async () => {
		await client.execute({
			sql: `UPDATE arb_instance_lock
				SET lease_expires_at = 0
				WHERE lock_name = 'primary_writer' AND instance_id = ? AND writer_epoch = ?`,
			args: [instanceId, writerEpoch],
		}).catch(() => {});
	};

	const close = async () => {
		await releaseLock();
		if (!options.existingClient) {
			try {
				client.close();
			} catch {
				// ignore close errors
			}
		}
		if (ephemeralTempDir) {
			try {
				rmSync(ephemeralTempDir, { recursive: true, force: true });
			} catch {
				// ignore temp dir cleanup errors on Windows
			}
			ephemeralTempDir = null;
		}
	};

	return {
		client,
		environment: env,
		dbPath,
		instanceId,
		writerEpoch,
		releaseLock,
		assertWriterEpoch,
		heartbeat,
		close,
	};
}

export async function initializeArbSchema(db: Pick<Client, "execute">): Promise<void> {
	const ddl: string[] = [
		`CREATE TABLE IF NOT EXISTS arb_instance_lock (
			lock_name TEXT PRIMARY KEY,
			environment TEXT NOT NULL,
			instance_id TEXT NOT NULL,
			writer_epoch INTEGER NOT NULL,
			pid INTEGER NOT NULL,
			heartbeat_at INTEGER NOT NULL,
			lease_expires_at INTEGER NOT NULL
		)`,
		`CREATE TABLE IF NOT EXISTS arb_environment_bindings (
			binding_id TEXT PRIMARY KEY,
			environment TEXT NOT NULL,
			exchange TEXT NOT NULL,
			network TEXT NOT NULL,
			account_alias TEXT NOT NULL,
			identity_key TEXT NOT NULL,
			key_fingerprint TEXT NOT NULL,
			trading_uid TEXT NOT NULL,
			main_uid TEXT,
			margin_domain TEXT NOT NULL,
			credential_generation INTEGER NOT NULL,
			proof_source TEXT NOT NULL,
			verified_at INTEGER NOT NULL,
			expires_at INTEGER NOT NULL,
			admission_status TEXT NOT NULL,
			admission_reasons_json TEXT NOT NULL,
			updated_at TEXT NOT NULL,
			UNIQUE (environment, exchange)
		)`,
		`CREATE TABLE IF NOT EXISTS arb_plans (
			plan_token TEXT PRIMARY KEY,
			environment TEXT NOT NULL,
			operator_id TEXT NOT NULL,
			role TEXT NOT NULL,
			binding_generation_hash TEXT NOT NULL,
			economic_symbol TEXT NOT NULL,
			long_exchange TEXT NOT NULL,
			short_exchange TEXT NOT NULL,
			plan_payload_json TEXT NOT NULL,
			quote_observed_at INTEGER NOT NULL,
			created_at INTEGER NOT NULL,
			expires_at INTEGER NOT NULL,
			consumed_at INTEGER,
			consumed_by_operation_id TEXT
		)`,
		`CREATE TABLE IF NOT EXISTS arb_operations (
			operation_id TEXT PRIMARY KEY,
			environment TEXT NOT NULL,
			operator_id TEXT NOT NULL,
			action TEXT NOT NULL,
			idempotency_key TEXT NOT NULL,
			request_fingerprint TEXT NOT NULL,
			plan_token TEXT,
			position_id TEXT,
			status TEXT NOT NULL,
			result_json TEXT,
			created_at TEXT NOT NULL,
			updated_at TEXT NOT NULL,
			UNIQUE (environment, operator_id, action, idempotency_key)
		)`,
		`CREATE TABLE IF NOT EXISTS arb_positions (
			position_id TEXT PRIMARY KEY,
			environment TEXT NOT NULL,
			economic_symbol TEXT NOT NULL,
			long_exchange TEXT NOT NULL,
			short_exchange TEXT NOT NULL,
			long_account_key TEXT NOT NULL,
			short_account_key TEXT NOT NULL,
			long_contract_id TEXT NOT NULL,
			short_contract_id TEXT NOT NULL,
			version INTEGER NOT NULL DEFAULT 1,
			position_status TEXT NOT NULL,
			accounting_status TEXT NOT NULL,
			target_base_qty TEXT NOT NULL,
			long_confirmed_base_qty TEXT NOT NULL DEFAULT '0',
			short_confirmed_base_qty TEXT NOT NULL DEFAULT '0',
			worst_reserved_notional_usdt REAL NOT NULL DEFAULT 0,
			long_worst_inflight_base_qty TEXT NOT NULL DEFAULT '0',
			short_worst_inflight_base_qty TEXT NOT NULL DEFAULT '0',
			realized_fee_usdt REAL NOT NULL DEFAULT 0,
			realized_funding_usdt REAL NOT NULL DEFAULT 0,
			dust_residual_base_qty TEXT NOT NULL DEFAULT '0',
			plan_token TEXT NOT NULL,
			active_slot_key TEXT,
			created_at TEXT NOT NULL,
			updated_at TEXT NOT NULL
		)`,
		// Unique partial index: only ONE active/in-flight hedge position per (env, symbol, account pair) at any instant
		`CREATE UNIQUE INDEX IF NOT EXISTS idx_arb_pos_single_active
			ON arb_positions (active_slot_key)
			WHERE active_slot_key IS NOT NULL`,
		`CREATE TABLE IF NOT EXISTS arb_leg_intents (
			intent_id TEXT PRIMARY KEY,
			operation_id TEXT NOT NULL,
			position_id TEXT NOT NULL,
			leg_role TEXT NOT NULL,
			intent_action TEXT NOT NULL,
			exchange TEXT NOT NULL,
			network TEXT NOT NULL,
			account_identity_key TEXT NOT NULL,
			credential_generation INTEGER NOT NULL,
			contract_id TEXT NOT NULL,
			side TEXT NOT NULL,
			position_side TEXT NOT NULL,
			tif TEXT NOT NULL,
			protective_limit_price TEXT NOT NULL,
			requested_native_qty TEXT NOT NULL,
			requested_base_qty TEXT NOT NULL,
			client_order_id TEXT NOT NULL UNIQUE,
			exchange_order_id TEXT,
			status TEXT NOT NULL,
			filled_base_qty TEXT NOT NULL DEFAULT '0',
			avg_fill_price TEXT,
			fee_usdt REAL NOT NULL DEFAULT 0,
			last_error_code TEXT,
			created_at TEXT NOT NULL,
			updated_at TEXT NOT NULL
		)`,
		`CREATE INDEX IF NOT EXISTS idx_arb_intents_pos ON arb_leg_intents (position_id, created_at DESC)`,
		// Immutable append-only order lifecycle events (SEND_STARTED MUST be written before any network send!)
		`CREATE TABLE IF NOT EXISTS arb_order_events (
			event_id TEXT PRIMARY KEY,
			environment TEXT NOT NULL,
			intent_id TEXT NOT NULL,
			position_id TEXT NOT NULL,
			exchange TEXT NOT NULL,
			client_order_id TEXT NOT NULL,
			exchange_order_id TEXT,
			event_type TEXT NOT NULL,
			detail_json TEXT NOT NULL,
			writer_epoch INTEGER NOT NULL,
			created_at TEXT NOT NULL
		)`,
		`CREATE INDEX IF NOT EXISTS idx_arb_oe_intent ON arb_order_events (intent_id, created_at ASC)`,
		"CREATE INDEX IF NOT EXISTS idx_arb_oe_position_type ON arb_order_events (position_id, event_type)",
		// Immutable append-only fills table; unique per exchange scope; conflicting duplicate goes to arb_conflict_queue
		`CREATE TABLE IF NOT EXISTS arb_leg_fills (
			fill_record_id TEXT PRIMARY KEY,
			environment TEXT NOT NULL,
			network TEXT NOT NULL,
			exchange TEXT NOT NULL,
			account_key TEXT NOT NULL,
			contract_id TEXT NOT NULL,
			exchange_fill_id TEXT NOT NULL,
			exchange_order_id TEXT,
			client_order_id TEXT,
			position_id TEXT,
			intent_id TEXT,
			side TEXT NOT NULL,
			fill_base_qty TEXT NOT NULL,
			fill_price TEXT NOT NULL,
			fee_usdt REAL NOT NULL,
			fill_time_ms INTEGER NOT NULL,
			source TEXT NOT NULL,
			created_at TEXT NOT NULL,
			UNIQUE (network, exchange, account_key, contract_id, exchange_fill_id)
		)`,
		"CREATE INDEX IF NOT EXISTS idx_arb_fills_position ON arb_leg_fills (position_id)",
		"CREATE INDEX IF NOT EXISTS idx_arb_fills_intent ON arb_leg_fills (intent_id)",
		// Immutable append-only funding ledger (actual bills unique; multiple sequential amendments allowed!)
		`CREATE TABLE IF NOT EXISTS arb_funding_ledger (
			ledger_id TEXT PRIMARY KEY,
			environment TEXT NOT NULL,
			network TEXT NOT NULL,
			exchange TEXT NOT NULL,
			account_key TEXT NOT NULL,
			contract_id TEXT NOT NULL,
			external_bill_id TEXT NOT NULL,
			position_id TEXT,
			allocation_status TEXT NOT NULL,
			amount_usdt REAL NOT NULL,
			funding_time_ms INTEGER NOT NULL,
			entry_kind TEXT NOT NULL,
			amends_ledger_id TEXT,
			created_at TEXT NOT NULL
		)`,
		"CREATE INDEX IF NOT EXISTS idx_arb_funding_position ON arb_funding_ledger (position_id)",
		`CREATE UNIQUE INDEX IF NOT EXISTS idx_arb_funding_actual_unique
			ON arb_funding_ledger (network, exchange, account_key, external_bill_id)
			WHERE entry_kind = 'actual_bill'`,
		`CREATE TABLE IF NOT EXISTS arb_reconciliation_cursors (
			cursor_key TEXT PRIMARY KEY,
			environment TEXT NOT NULL,
			exchange TEXT NOT NULL,
			account_key TEXT NOT NULL,
			stream_name TEXT NOT NULL,
			last_synced_ms INTEGER NOT NULL,
			last_cursor_id TEXT,
			updated_at TEXT NOT NULL
		)`,
		`CREATE TABLE IF NOT EXISTS arb_conflict_queue (
			conflict_id TEXT PRIMARY KEY,
			environment TEXT NOT NULL,
			entity_type TEXT NOT NULL,
			exchange TEXT NOT NULL,
			account_key TEXT NOT NULL,
			external_id TEXT NOT NULL,
			position_id TEXT,
			existing_payload_json TEXT NOT NULL,
			incoming_payload_json TEXT NOT NULL,
			status TEXT NOT NULL DEFAULT 'open',
			resolved_by TEXT,
			resolved_note TEXT,
			created_at TEXT NOT NULL,
			resolved_at TEXT
		)`,
		`CREATE TABLE IF NOT EXISTS arb_halt_events (
			halt_id TEXT PRIMARY KEY,
			environment TEXT NOT NULL,
			event_type TEXT NOT NULL,
			reason TEXT NOT NULL,
			actor TEXT NOT NULL,
			evidence_json TEXT NOT NULL,
			created_at TEXT NOT NULL
		)`,
		`CREATE TABLE IF NOT EXISTS arb_operator_actions (
			action_id TEXT PRIMARY KEY,
			environment TEXT NOT NULL,
			operator_id TEXT NOT NULL,
			action TEXT NOT NULL,
			target_id TEXT,
			before_state_json TEXT,
			after_state_json TEXT,
			evidence_version TEXT NOT NULL,
			created_at TEXT NOT NULL
		)`,
		`CREATE TABLE IF NOT EXISTS arb_risk_events (
			risk_event_id TEXT PRIMARY KEY,
			environment TEXT NOT NULL,
			severity TEXT NOT NULL,
			category TEXT NOT NULL,
			exchange TEXT,
			position_id TEXT,
			detail_json TEXT NOT NULL,
			created_at TEXT NOT NULL
		)`,
		`CREATE TABLE IF NOT EXISTS arb_consumed_step_up_tokens (
			jti TEXT PRIMARY KEY,
			operator_id TEXT NOT NULL,
			action TEXT NOT NULL,
			consumed_at INTEGER NOT NULL
		)`,
		// M3.2 Autonomous Strategy Governance Tables (strictly isolated in arb.db, default auto_enabled = 0!)
		`CREATE TABLE IF NOT EXISTS arb_auto_strategy_state (
			environment TEXT PRIMARY KEY,
			auto_enabled INTEGER NOT NULL DEFAULT 0,
			strategy_mode TEXT NOT NULL DEFAULT 'shadow',
			frozen_reason TEXT,
			rule_json TEXT NOT NULL,
			monitor_authorized INTEGER NOT NULL DEFAULT 0,
			manual_derisk_authorized INTEGER NOT NULL DEFAULT 0,
			auto_new_risk_authorized INTEGER NOT NULL DEFAULT 0,
			last_monitor_authorized_at TEXT,
			last_manual_derisk_authorized_at TEXT,
			last_auto_new_risk_authorized_at TEXT,
			updated_at TEXT NOT NULL
		)`,
		`CREATE TABLE IF NOT EXISTS arb_auto_principals (
			principal_id TEXT PRIMARY KEY,
			environment TEXT NOT NULL,
			rule_version TEXT NOT NULL,
			allowed_actions_json TEXT NOT NULL,
			allowed_symbols_json TEXT NOT NULL,
			allowed_exchanges_json TEXT NOT NULL,
			token_hash TEXT NOT NULL,
			issued_by TEXT NOT NULL,
			issued_at INTEGER NOT NULL,
			expires_at INTEGER NOT NULL,
			revoked_at INTEGER,
			revoked_by TEXT
		)`,
		`CREATE TABLE IF NOT EXISTS arb_auto_decisions (
			decision_id TEXT PRIMARY KEY,
			environment TEXT NOT NULL,
			decision_kind TEXT NOT NULL,
			economic_symbol TEXT NOT NULL,
			long_exchange TEXT,
			short_exchange TEXT,
			position_id TEXT,
			rule_version TEXT NOT NULL,
			strategy_mode TEXT NOT NULL,
			decision_outcome TEXT NOT NULL,
			exit_tier TEXT,
			reason_codes_json TEXT NOT NULL,
			detail_json TEXT NOT NULL,
			created_at TEXT NOT NULL
		)`,
		`CREATE INDEX IF NOT EXISTS idx_arb_auto_dec_env ON arb_auto_decisions (environment, created_at DESC)`,
		`CREATE TABLE IF NOT EXISTS arb_auto_shadow_runs (
			run_id TEXT PRIMARY KEY,
			environment TEXT NOT NULL,
			rule_version TEXT NOT NULL,
			holdout_split_ms INTEGER NOT NULL,
			promotion_eligible INTEGER NOT NULL DEFAULT 0,
			summary_json TEXT NOT NULL,
			created_at TEXT NOT NULL
		)`,
	];

	for (const stmt of ddl) {
		await db.execute(stmt);
	}

	// Database-enforced immutability triggers on append-only audit/financial tables
	const immutableTables = [
		"arb_order_events",
		"arb_leg_fills",
		"arb_funding_ledger",
		"arb_halt_events",
		"arb_operator_actions",
		"arb_risk_events",
		"arb_auto_decisions",
		"arb_auto_shadow_runs",
	];
	for (const tbl of immutableTables) {
		await db.execute(`
			CREATE TRIGGER IF NOT EXISTS trg_${tbl}_no_update
			BEFORE UPDATE ON ${tbl}
			BEGIN
				SELECT RAISE(ABORT, 'immutable_audit_ledger');
			END
		`);
		await db.execute(`
			CREATE TRIGGER IF NOT EXISTS trg_${tbl}_no_delete
			BEFORE DELETE ON ${tbl}
			BEGIN
				SELECT RAISE(ABORT, 'immutable_audit_ledger');
			END
		`);
	}

	// Prevent physical deletion of operational/audit chain & consumed step-up JTIs (P2-2)
	const noDeleteTables = [
		"arb_plans",
		"arb_operations",
		"arb_leg_intents",
		"arb_conflict_queue",
		"arb_consumed_step_up_tokens",
		"arb_auto_strategy_state",
		"arb_auto_principals",
	];
	for (const tbl of noDeleteTables) {
		await db.execute(`
			CREATE TRIGGER IF NOT EXISTS trg_${tbl}_no_delete
			BEFORE DELETE ON ${tbl}
			BEGIN
				SELECT RAISE(ABORT, 'immutable_audit_ledger');
			END
		`);
	}
}
