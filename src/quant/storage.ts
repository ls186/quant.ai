import { PAPER_ACCOUNT_SQL } from "./paperAccountStore";
import { PAPER_REPLAY_GUARD_SQL } from "./paperReplayGuard";
import {REDUCTION_REQUEST_SQL} from './reductionRequestSchema';
import {advanceRiskConfigRevision} from './riskConfigRevision';
import {assertExpectedQuantConfigRevision, assertQuantConfigPrecondition, assertQuantConfigDeadline, quantConfigRevision, QuantConfigRevisionConflict, type QuantConfigPrecondition} from './configRevision';
import { quantEnvironment } from './environment';
import { PAPER_FUNDING_SQL } from "./paperFundingStore";
import { PAPER_EXIT_STATE_SQL, PAPER_EXIT_OBSERVATION_SQL, PAPER_EXIT_FILLS_SQL } from "./paperExitStateStore";
import { createClient } from "../database/runtimeClient";
import { type Client } from "@libsql/client";
import { validateQuantConfig } from "./strategies";
import { POOL_ALLOCATION_SQL } from "./poolAllocationSchema";
import { POSITION_FUNDING_SQL } from "./positionFundingSchema";
import { SUBMISSION_RECEIPT_SQL } from './submissionReceipt';
export const quantDb = createClient({
	url: process.env.DATABASE_URL || "file:./.voltagent/trading.db",
});
export const CREATE_QUANT_FILLS_SQL = `CREATE TABLE IF NOT EXISTS quant_exchange_fills (
  environment TEXT NOT NULL, contract TEXT NOT NULL, fill_id TEXT NOT NULL, position_uid TEXT NOT NULL,
  order_id TEXT NOT NULL, payload TEXT NOT NULL, timestamp INTEGER NOT NULL,
  risk_profile TEXT NOT NULL, type TEXT NOT NULL, pnl REAL,
  PRIMARY KEY(environment,contract,fill_id))`;
export const CREATE_QUANT_FUNDING_SQL = `CREATE TABLE IF NOT EXISTS quant_funding_payments (
  environment TEXT NOT NULL, bill_id TEXT NOT NULL, contract TEXT NOT NULL,
  amount REAL NOT NULL, timestamp INTEGER NOT NULL, payload TEXT NOT NULL,
  PRIMARY KEY(environment,bill_id))`;
const initialized = new WeakMap<Client, Promise<unknown>>();
export function initQuantStorage(db: Client = quantDb) {
	const existing = initialized.get(db);
	if (existing) return existing;
	const ready = db
		.batch(
			[
                PAPER_EXIT_STATE_SQL,
                ...REDUCTION_REQUEST_SQL,
                PAPER_EXIT_OBSERVATION_SQL,
                ...PAPER_REPLAY_GUARD_SQL,
                PAPER_EXIT_FILLS_SQL,
                ...PAPER_FUNDING_SQL,
                ...PAPER_ACCOUNT_SQL,
                ...POSITION_FUNDING_SQL,
                ...SUBMISSION_RECEIPT_SQL,
				`CREATE TABLE IF NOT EXISTS quant_exit_requests (
                  position_uid TEXT PRIMARY KEY, environment TEXT NOT NULL, execution TEXT NOT NULL,
                  symbol TEXT NOT NULL, side TEXT NOT NULL, entry_order_id TEXT NOT NULL,
                  quantity REAL NOT NULL, context_json TEXT NOT NULL, created_at TEXT NOT NULL)`,
				`CREATE TRIGGER IF NOT EXISTS quant_exit_no_replace BEFORE INSERT ON quant_exit_requests
                  WHEN EXISTS (SELECT 1 FROM quant_exit_requests WHERE position_uid=NEW.position_uid OR rowid=NEW.rowid)
                  BEGIN SELECT RAISE(ABORT,'Quant exit requests are immutable'); END`,
				`CREATE TRIGGER IF NOT EXISTS quant_exit_immutable_except_legacy_profit BEFORE UPDATE ON quant_exit_requests
                  WHEN COALESCE(json_extract(OLD.context_json,'$.reason'),'') <> 'validation_net_profit'
                    OR COALESCE(json_extract(NEW.context_json,'$.reason'),'') IN ('','validation_net_profit')
                    OR json_extract(NEW.context_json,'$.supersededProfitQuote') IS NOT OLD.context_json
                    OR json_extract(NEW.context_json,'$.supersededProfitQuoteAt') IS NOT OLD.created_at
                    OR NEW.rowid IS NOT OLD.rowid OR NEW.position_uid IS NOT OLD.position_uid
                    OR NEW.environment IS NOT OLD.environment OR NEW.execution IS NOT OLD.execution
                    OR NEW.symbol IS NOT OLD.symbol OR NEW.side IS NOT OLD.side OR NEW.entry_order_id IS NOT OLD.entry_order_id
                    OR NEW.quantity <= 0 OR NEW.quantity > OLD.quantity
                  BEGIN SELECT RAISE(ABORT,'Quant exit requests are immutable'); END`,
				"DROP TRIGGER IF EXISTS quant_exit_no_update",
				"CREATE TRIGGER IF NOT EXISTS quant_exit_no_delete BEFORE DELETE ON quant_exit_requests BEGIN SELECT RAISE(ABORT,'Quant exit requests must be retained'); END",
				`CREATE TABLE IF NOT EXISTS quant_order_intents (
				  client_order_id TEXT PRIMARY KEY, environment TEXT NOT NULL, execution TEXT NOT NULL,
				  symbol TEXT NOT NULL, action TEXT NOT NULL, order_id TEXT, status TEXT NOT NULL,
				  request_json TEXT NOT NULL, context_json TEXT NOT NULL, created_at TEXT NOT NULL,
				  updated_at TEXT NOT NULL, last_error TEXT)`,
				"CREATE INDEX IF NOT EXISTS quant_order_intents_status ON quant_order_intents(status,symbol)",
				`CREATE TABLE IF NOT EXISTS quant_order_observations (
                  id TEXT PRIMARY KEY, client_order_id TEXT NOT NULL, payload TEXT NOT NULL, observed_at INTEGER NOT NULL)`,
				"CREATE INDEX IF NOT EXISTS quant_order_observations_intent ON quant_order_observations(client_order_id)",
				`CREATE TRIGGER IF NOT EXISTS quant_order_observations_no_replace BEFORE INSERT ON quant_order_observations
                  WHEN EXISTS (SELECT 1 FROM quant_order_observations WHERE id=NEW.id OR rowid=NEW.rowid)
                  BEGIN SELECT RAISE(ABORT,'Order observations are immutable'); END`,
				"CREATE TRIGGER IF NOT EXISTS quant_order_observations_no_update BEFORE UPDATE ON quant_order_observations BEGIN SELECT RAISE(ABORT,'Order observations are immutable'); END",
				"CREATE TRIGGER IF NOT EXISTS quant_order_observations_no_delete BEFORE DELETE ON quant_order_observations BEGIN SELECT RAISE(ABORT,'Order observations must be retained'); END",
				`CREATE TRIGGER IF NOT EXISTS quant_order_identity BEFORE UPDATE ON quant_order_intents
                  WHEN NEW.rowid IS NOT OLD.rowid OR NEW.client_order_id IS NOT OLD.client_order_id OR NEW.environment IS NOT OLD.environment
                    OR NEW.execution IS NOT OLD.execution OR NEW.symbol IS NOT OLD.symbol OR NEW.action IS NOT OLD.action
                    OR NEW.request_json IS NOT OLD.request_json OR NEW.context_json IS NOT OLD.context_json OR NEW.created_at IS NOT OLD.created_at
                    OR (OLD.order_id IS NOT NULL AND NEW.order_id IS NOT OLD.order_id)
                  BEGIN SELECT RAISE(ABORT,'Quant order identity is immutable'); END`,
				"CREATE TRIGGER IF NOT EXISTS quant_order_no_delete BEFORE DELETE ON quant_order_intents BEGIN SELECT RAISE(ABORT,'Quant order history must be retained'); END",
				CREATE_QUANT_FILLS_SQL,
				`CREATE TABLE IF NOT EXISTS quant_emergency_pool_plans(client_order_id TEXT PRIMARY KEY,payload TEXT NOT NULL)`,
				`CREATE TRIGGER IF NOT EXISTS quant_emergency_pool_no_update BEFORE UPDATE ON quant_emergency_pool_plans BEGIN SELECT RAISE(ABORT,'Emergency pool evidence is immutable'); END`,
				`CREATE TRIGGER IF NOT EXISTS quant_emergency_pool_no_delete BEFORE DELETE ON quant_emergency_pool_plans BEGIN SELECT RAISE(ABORT,'Emergency pool evidence must be retained'); END`,
				`CREATE TRIGGER IF NOT EXISTS quant_emergency_pool_no_replace BEFORE INSERT ON quant_emergency_pool_plans
                  WHEN EXISTS(SELECT 1 FROM quant_emergency_pool_plans WHERE client_order_id=NEW.client_order_id OR rowid=NEW.rowid)
                  BEGIN SELECT RAISE(ABORT,'Emergency pool evidence is immutable'); END`,
				...POOL_ALLOCATION_SQL,
				"CREATE TRIGGER IF NOT EXISTS quant_fills_no_update BEFORE UPDATE ON quant_exchange_fills BEGIN SELECT RAISE(ABORT,'Exchange fills are immutable'); END",
				"CREATE TRIGGER IF NOT EXISTS quant_fills_no_delete BEFORE DELETE ON quant_exchange_fills BEGIN SELECT RAISE(ABORT,'Exchange fills must be retained'); END",
				`CREATE TRIGGER IF NOT EXISTS quant_fills_no_replace BEFORE INSERT ON quant_exchange_fills
                  WHEN EXISTS (SELECT 1 FROM quant_exchange_fills WHERE (environment=NEW.environment AND contract=NEW.contract AND fill_id=NEW.fill_id) OR rowid=NEW.rowid)
                  BEGIN SELECT RAISE(ABORT,'Exchange fills are immutable'); END`,
				`CREATE TABLE IF NOT EXISTS quant_protection_observations(id TEXT PRIMARY KEY, environment TEXT NOT NULL,
                  position_uid TEXT NOT NULL,payload TEXT NOT NULL,observed_at INTEGER NOT NULL)`,
				"CREATE INDEX IF NOT EXISTS quant_protection_position ON quant_protection_observations(environment,position_uid)",
                "CREATE INDEX IF NOT EXISTS quant_protection_timeline ON quant_protection_observations(environment,position_uid,observed_at,id)",
				`CREATE TRIGGER IF NOT EXISTS quant_protection_no_replace BEFORE INSERT ON quant_protection_observations
                  WHEN EXISTS (SELECT 1 FROM quant_protection_observations WHERE id=NEW.id)
                  BEGIN SELECT RAISE(ABORT,'Protection observations are immutable'); END`,
				`CREATE TRIGGER IF NOT EXISTS quant_protection_append_order AFTER INSERT ON quant_protection_observations
                  WHEN NEW.rowid <= COALESCE((SELECT MAX(rowid) FROM quant_protection_observations WHERE rowid <> NEW.rowid), 0)
                  BEGIN SELECT RAISE(ABORT,'Protection observations must append after the snapshot boundary'); END`,
				"CREATE TRIGGER IF NOT EXISTS quant_protection_no_update BEFORE UPDATE ON quant_protection_observations BEGIN SELECT RAISE(ABORT,'Protection observations are immutable'); END",
				"CREATE TRIGGER IF NOT EXISTS quant_protection_no_delete BEFORE DELETE ON quant_protection_observations BEGIN SELECT RAISE(ABORT,'Protection observations must be retained'); END",
				`CREATE TRIGGER IF NOT EXISTS quant_protection_rowid_no_replace BEFORE INSERT ON quant_protection_observations
                  WHEN EXISTS (SELECT 1 FROM quant_protection_observations WHERE rowid=NEW.rowid)
                  BEGIN SELECT RAISE(ABORT,'Protection observations are immutable'); END`,
				CREATE_QUANT_FUNDING_SQL,
				`CREATE TRIGGER IF NOT EXISTS quant_funding_no_replace BEFORE INSERT ON quant_funding_payments
                  WHEN EXISTS (SELECT 1 FROM quant_funding_payments WHERE (environment=NEW.environment AND bill_id=NEW.bill_id) OR rowid=NEW.rowid)
                  BEGIN SELECT RAISE(ABORT,'Funding bills are immutable'); END`,
				"CREATE TRIGGER IF NOT EXISTS quant_funding_no_update BEFORE UPDATE ON quant_funding_payments BEGIN SELECT RAISE(ABORT,'Funding bills are immutable'); END",
				"CREATE TRIGGER IF NOT EXISTS quant_funding_no_delete BEFORE DELETE ON quant_funding_payments BEGIN SELECT RAISE(ABORT,'Funding bills must be retained'); END",
				"CREATE TABLE IF NOT EXISTS quant_funding_verifications (id TEXT PRIMARY KEY,environment TEXT NOT NULL,through INTEGER NOT NULL,payload TEXT NOT NULL)",
				"CREATE INDEX IF NOT EXISTS quant_funding_verification_time ON quant_funding_verifications(environment,through)",
				`CREATE TRIGGER IF NOT EXISTS quant_funding_verification_no_replace BEFORE INSERT ON quant_funding_verifications
                  WHEN EXISTS (SELECT 1 FROM quant_funding_verifications WHERE id=NEW.id OR rowid=NEW.rowid)
                  BEGIN SELECT RAISE(ABORT,'Funding verifications are immutable'); END`,
				"CREATE TRIGGER IF NOT EXISTS quant_funding_verification_no_update BEFORE UPDATE ON quant_funding_verifications BEGIN SELECT RAISE(ABORT,'Funding verifications are immutable'); END",
				"CREATE TRIGGER IF NOT EXISTS quant_funding_verification_no_delete BEFORE DELETE ON quant_funding_verifications BEGIN SELECT RAISE(ABORT,'Funding verifications must be retained'); END",
				"CREATE INDEX IF NOT EXISTS quant_funding_time ON quant_funding_payments(environment,timestamp)",
				"CREATE TABLE IF NOT EXISTS quant_funding_sync (environment TEXT PRIMARY KEY, origin INTEGER NOT NULL, through INTEGER NOT NULL, last_error TEXT)",
				"CREATE INDEX IF NOT EXISTS quant_fills_position_order ON quant_exchange_fills(position_uid,order_id,type)",
				"CREATE TABLE IF NOT EXISTS quant_events (id TEXT PRIMARY KEY, symbol TEXT NOT NULL, strategy TEXT NOT NULL, bar_close INTEGER NOT NULL, execution TEXT NOT NULL, status TEXT NOT NULL, reason TEXT, payload TEXT NOT NULL, created_at TEXT NOT NULL)",
				"CREATE TABLE IF NOT EXISTS quant_paper_positions (id TEXT PRIMARY KEY, symbol TEXT NOT NULL, strategy TEXT NOT NULL, side TEXT NOT NULL, entry REAL NOT NULL, stop REAL NOT NULL, target REAL NOT NULL, quantity REAL NOT NULL, margin REAL NOT NULL, opened_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, fee_bps REAL NOT NULL, slippage_bps REAL NOT NULL, status TEXT NOT NULL, pnl REAL, closed_at INTEGER)",
				"CREATE INDEX IF NOT EXISTS quant_events_strategy_time ON quant_events(strategy,created_at)",
                // Dashboard lifetime counts must stay on a compact index rather than
                // fetching every event's large JSON payload to group three fields.
                "CREATE INDEX IF NOT EXISTS quant_events_summary ON quant_events(strategy,execution,status)",
                // Unfiltered recent events and paged execution history share this order.
                "CREATE INDEX IF NOT EXISTS quant_events_created_id ON quant_events(created_at DESC,id DESC)",
                // Feedback uses normalized instants, then insertion order for ties.
                // Reverse traversal also reverses the implicit rowid suffix.
                "CREATE INDEX IF NOT EXISTS quant_events_evaluation_instant ON quant_events(julianday(created_at)) WHERE id LIKE 'evaluation:%'",
                // Without these narrow index statistics SQLite prefers the LIKE ID
                // range and sorts every matching payload before applying LIMIT.
                "ANALYZE quant_events_evaluation_instant",
                // Keep attribution projections beside the evaluation window keys.
                // SQLite maintains them whenever mutable event payloads change.
                `CREATE INDEX IF NOT EXISTS quant_events_evaluation_read ON quant_events(
                  julianday(created_at) DESC,execution,symbol,
                  CASE WHEN json_valid(payload) THEN json_extract(payload,'$.selector.decisionId') END,
                  CASE WHEN json_valid(payload) THEN json_extract(payload,'$.selector.model') END,
                  CASE WHEN json_valid(payload) THEN json_extract(payload,'$.selector.protocol') END,
                  CASE WHEN json_valid(payload) THEN json_extract(payload,'$.selectionEnvironment') END)
                  WHERE id LIKE 'evaluation:%'`,
                "ANALYZE quant_events_evaluation_read",
                // Signal feedback has a different tiebreaker: preserve ID order,
                // including mixed time zones and historical uppercase prefixes.
                "CREATE INDEX IF NOT EXISTS quant_events_signal_instant_id ON quant_events(julianday(created_at) DESC,id DESC) WHERE id LIKE 'signal:%'",
                "ANALYZE quant_events_signal_instant_id",
                // Dashboard reads must not scan large diagnostic payloads to find recent events.
                "CREATE INDEX IF NOT EXISTS quant_events_execution_time ON quant_events(execution,created_at DESC)",
                "CREATE INDEX IF NOT EXISTS quant_events_status_time ON quant_events(status,created_at)",
                "CREATE INDEX IF NOT EXISTS quant_events_id_nocase ON quant_events(id COLLATE NOCASE)",
				`CREATE TABLE IF NOT EXISTS quant_ai_attempts (
                  id TEXT PRIMARY KEY, symbol TEXT NOT NULL, execution TEXT NOT NULL, environment TEXT NOT NULL,
                  model TEXT NOT NULL, provider TEXT NOT NULL, endpoint_hash TEXT NOT NULL, protocol INTEGER NOT NULL,
                  input_hash TEXT NOT NULL, input_json TEXT NOT NULL, prompt_hash TEXT NOT NULL, prompt TEXT NOT NULL,
                  config_json TEXT NOT NULL, observed_at INTEGER NOT NULL, created_at INTEGER NOT NULL,
                  status TEXT NOT NULL, response_text TEXT, choice_json TEXT, error TEXT, completed_at INTEGER)`,
				"CREATE INDEX IF NOT EXISTS quant_ai_attempts_time ON quant_ai_attempts(created_at)",
                // Adoption needs only this compact projection. Keep large frozen
                // input/prompt bodies out of its 500-row metadata read.
                `CREATE INDEX IF NOT EXISTS quant_ai_attempts_adoption_read ON quant_ai_attempts(
                  created_at DESC,environment,execution,provider,endpoint_hash,model,protocol,status,choice_json,config_json,
                  CASE WHEN json_valid(input_json) THEN json_extract(input_json,'$.forecastTarget.source') END)`,
                "ANALYZE quant_ai_attempts_adoption_read",
                // Evaluation attribution must not fetch status from behind the
                // large frozen input/prompt fields on each primary-key lookup.
                `CREATE INDEX IF NOT EXISTS quant_ai_attempts_active_identity ON quant_ai_attempts(
                  id,status,execution,symbol,model,protocol,environment,provider,endpoint_hash) WHERE status='active'`,
                "ANALYZE quant_ai_attempts_active_identity",
				"CREATE INDEX IF NOT EXISTS quant_ai_attempts_symbol_time ON quant_ai_attempts(symbol,created_at DESC,id DESC)",
				`CREATE INDEX IF NOT EXISTS quant_ai_attempts_scan_state ON quant_ai_attempts(
                  symbol,created_at DESC,id DESC,protocol,completed_at,input_hash,prompt_hash,
                  (response_text IS NOT NULL AND response_text!=''))`,
				"CREATE TABLE IF NOT EXISTS quant_ai_usage (attempt_id TEXT PRIMARY KEY,usage_json TEXT NOT NULL)",
				"CREATE TABLE IF NOT EXISTS quant_ai_forecast_outcomes (attempt_id TEXT PRIMARY KEY,payload TEXT NOT NULL,digest TEXT NOT NULL)",
				"CREATE TRIGGER IF NOT EXISTS quant_ai_forecast_no_update BEFORE UPDATE ON quant_ai_forecast_outcomes BEGIN SELECT RAISE(ABORT,'Forecast outcomes are immutable'); END",
				"CREATE TRIGGER IF NOT EXISTS quant_ai_forecast_no_delete BEFORE DELETE ON quant_ai_forecast_outcomes BEGIN SELECT RAISE(ABORT,'Forecast outcomes must be retained'); END",
				`CREATE TRIGGER IF NOT EXISTS quant_ai_forecast_no_replace BEFORE INSERT ON quant_ai_forecast_outcomes
                  WHEN EXISTS (SELECT 1 FROM quant_ai_forecast_outcomes WHERE attempt_id=NEW.attempt_id OR rowid=NEW.rowid)
                  BEGIN SELECT RAISE(ABORT,'Forecast outcomes are immutable'); END`,
				"CREATE TRIGGER IF NOT EXISTS quant_ai_attempt_inputs_immutable BEFORE UPDATE OF symbol,execution,environment,model,provider,endpoint_hash,protocol,input_hash,input_json,prompt_hash,prompt,config_json,observed_at,created_at ON quant_ai_attempts BEGIN SELECT RAISE(ABORT,'AI inputs are immutable'); END",
				"CREATE TRIGGER IF NOT EXISTS quant_ai_attempt_results_immutable BEFORE UPDATE ON quant_ai_attempts WHEN OLD.completed_at IS NOT NULL BEGIN SELECT RAISE(ABORT,'Completed AI attempts are immutable'); END",
				"CREATE TRIGGER IF NOT EXISTS quant_ai_attempts_no_delete BEFORE DELETE ON quant_ai_attempts BEGIN SELECT RAISE(ABORT,'AI attempts must be retained'); END",
				`CREATE TRIGGER IF NOT EXISTS quant_ai_attempt_identity BEFORE UPDATE ON quant_ai_attempts
                  WHEN NEW.id IS NOT OLD.id OR NEW.rowid IS NOT OLD.rowid
                  BEGIN SELECT RAISE(ABORT,'AI attempt identity is immutable'); END`,
                ...[["quant_order_intents","client_order_id"],["quant_ai_attempts","id"]].map(([table,key])=>
                  `CREATE TRIGGER IF NOT EXISTS ${table}_no_replace BEFORE INSERT ON ${table}
                   WHEN EXISTS (SELECT 1 FROM ${table} WHERE ${key}=NEW.${key} OR rowid=NEW.rowid)
                   BEGIN SELECT RAISE(ABORT,'Audit identity is immutable'); END`),
			],
			"write",
		)
		.catch((e) => {
			initialized.delete(db);
			throw e;
		});
	initialized.set(db, ready);
	return ready;
}
export async function loadQuantConfig(db: Pick<Client,"execute"> = quantDb) {
	const r = await db.execute({
		sql: "SELECT value FROM system_config WHERE key=?",
		args: ["runtime:MULTI_QUANT_CONFIG"],
	});
	return validateQuantConfig(r.rows.length ? JSON.parse(String(r.rows[0].value)) : {}, {allowInfeasibleSaved:true});
}
export async function writeQuantConfig(value: unknown, precondition?: QuantConfigPrecondition | string) {
  return (await writeQuantConfigWithRevision(value, precondition)).config;
}
export async function writeQuantConfigWithRevision(value: unknown, precondition?: QuantConfigPrecondition | string) {
	const config = validateQuantConfig(value);
	const stamp = new Date().toISOString();
	const statements = [
      {
        sql: "INSERT INTO system_config(key,value,updated_at) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at",
        args: ['quant:config_revision',crypto.randomUUID(),stamp],
      },
			{
				sql: "INSERT INTO system_config(key,value,updated_at) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at",
				args: ["runtime:MULTI_QUANT_CONFIG", JSON.stringify(config), stamp],
			},
			{
				sql: "INSERT INTO system_config(key,value,updated_at) VALUES(?,?,?)",
				args: [
					`audit:multi_quant_config:${crypto.randomUUID()}`,
					JSON.stringify(config),
					stamp,
				],
			},
		];
  const environment = quantEnvironment().id;
  const tx = await quantDb.transaction('write');
  try {
    if (typeof precondition === 'string') await assertExpectedQuantConfigRevision(tx, precondition);
    else if (precondition) await assertQuantConfigPrecondition(tx, config, precondition);
    for (const statement of statements) await tx.execute(statement);
    if (precondition && typeof precondition !== 'string') {
      await tx.execute({sql:'UPDATE system_config SET value=?,updated_at=? WHERE key=?',args:[precondition.draft.applied,stamp,precondition.draft.key]});
      assertQuantConfigDeadline(precondition);
    }
    const revision = await quantConfigRevision(tx);
    if (quantEnvironment().id !== environment) throw new QuantConfigRevisionConflict();
    await tx.commit();
    advanceRiskConfigRevision();
    return { config, revision };
  } catch (error) { await tx.rollback(); throw error; }
  finally { tx.close(); }
}

/** 仅统计实际生成的去重信号，排除 AI 判断和无信号周期评估。 */
export async function getQuantSignalStats(since: number) {
 const config = await loadQuantConfig();
 if (config.mode !== "multi") return { mode: config.mode };
 await initQuantStorage();
 const result = await quantDb.execute({
  sql: "SELECT COUNT(*) AS total, COALESCE(SUM(status='opened'),0) AS opened, COALESCE(SUM(status='blocked'),0) AS blocked FROM quant_events WHERE id LIKE 'signal:%' AND execution=? AND created_at>=?",
  args: [config.execution, new Date(Number.isFinite(since) && since > 0 ? since : 0).toISOString()],
 });
 const row = result.rows[0];
 return {mode: config.mode, execution: config.execution, total: Number(row.total), opened: Number(row.opened), blocked: Number(row.blocked)};
}
