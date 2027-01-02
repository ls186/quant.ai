import { pruneReportGates, reportGatePreflightFailed } from './reportGateRetention';
export { getReportGateRetentionStats } from './reportGateRetention';
import type { Client, InValue } from '@libsql/client';
import {archiveSnapshots,archiveSchema} from './portfolioArchive';
import { setImmediate } from 'node:timers/promises';

const DAY_MS = 86_400_000;
export interface RetentionConfig {
  enabled: boolean;
  processDays: number;
  snapshotDays?: number;
  gateDays?: number;
  reportGateDays?: number;
  evaluationDays: number;
  batchSize: number;
  maxBatches: number;
  tableDays?: Partial<Record<RetentionTable, number>>;
}

/** Reject invalid settings instead of silently selecting a shorter retention window. */
export function readRetentionConfig(env: Record<string, string | undefined> = process.env): RetentionConfig {
  const integer = (key: string, fallback: number, maximum: number) => {
    const raw = env[key];
    const value = raw === undefined ? fallback : Number(raw);
    if (!Number.isSafeInteger(value) || value < 1 || value > maximum) throw new Error(`Invalid ${key}: expected integer 1..${maximum}`);
    return value;
  };
  if (env.DATA_RETENTION_ENABLED !== undefined && !['true', 'false'].includes(env.DATA_RETENTION_ENABLED)) {
    throw new Error('Invalid DATA_RETENTION_ENABLED: expected true or false');
  }
  if (env.DATA_RETENTION_GATE_DAYS !== undefined && !/^\d+$/.test(env.DATA_RETENTION_GATE_DAYS))
    throw new Error('Invalid DATA_RETENTION_GATE_DAYS');
  const gateDays = env.DATA_RETENTION_GATE_DAYS === '0' ? 0 : integer('DATA_RETENTION_GATE_DAYS', 14, 3650);
  return {
    enabled: env.DATA_RETENTION_ENABLED !== 'false',
    snapshotDays: env.DATA_RETENTION_SNAPSHOT_DAYS === '0' ? 0 : integer('DATA_RETENTION_SNAPSHOT_DAYS', 60, 3650),
    reportGateDays: env.DATA_RETENTION_GATE_DAYS === undefined ? 8 : gateDays,
    gateDays,
    processDays: integer('DATA_RETENTION_PROCESS_DAYS', 30, 3650),
    evaluationDays: integer('DATA_RETENTION_EVALUATION_DAYS', 90, 3650),
    batchSize: integer('DATA_RETENTION_BATCH_SIZE', 500, 5000),
    maxBatches: integer('DATA_RETENTION_MAX_BATCHES', 4, 100),
    tableDays: readTableDays(env.DATA_RETENTION_TABLE_DAYS),
  };
}

// SQL identifiers/expressions are fixed in code. No caller-supplied table names.
const policies = [
  { table: 'scanner_gate_events', clock: 'julianday(created_at)', group: 'gate', guard: "stage IN ('pipeline','aggregator','forward')" },
  { table: 'scanner_report_gates', clock: 'julianday(created_at)', group: 'gate', guard: '1' },
  { table: 'trading_signals', clock: 'julianday(timestamp)', group: 'process', guard: '1' },
  { table: 'regime_signals', clock: 'julianday(timestamp)', group: 'process', guard: '1' },
  { table: 'market_signals', clock: 'timestamp', group: 'process', guard: 'processed = 1' },
  { table: 'quant_events', clock: 'julianday(created_at)', group: 'process', guard: "status IN ('evaluated','risk_config_observed') AND id NOT LIKE 'signal:%' AND id NOT LIKE 'exit:%'" },
  { table: 'scanner_forward_evaluations', clock: 'outcome_checked_at', group: 'evaluation', guard: "outcome_status IN ('resolved','checked','completed','unverified','invalid')" },
  { table: 'scanner_forward_capture_attempts', clock: 'finished_at', group: 'evaluation', guard: "status IN ('inserted','duplicate','failed')" },
  { table: 'scanner_gate_shadow_outcomes', clock: 'julianday(resolved_at)', group: 'evaluation', guard: "outcome_status IN ('resolved','unavailable')" },
  { table: 'signal_reflections', clock: 'julianday(evaluated_at)', group: 'evaluation', guard: '1' },
] as const;

type RetentionTable = typeof policies[number]['table'];

function readTableDays(raw?: string): RetentionConfig['tableDays'] {
  if (raw === undefined) return undefined;
  const invalid = () => new Error('Invalid DATA_RETENTION_TABLE_DAYS: expected an object of retention table names and integer days 0..3650');
  let value: unknown;
  try { value = JSON.parse(raw); } catch { throw invalid(); }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalid();
  // This is a flat map with numeric values. Reject duplicate keys before a later
  // value can silently replace a longer window (or an explicit disable).
  if (raw.split(':').length-1 !== Object.keys(value).length) throw invalid();
  for (const [table, days] of Object.entries(value)) {
    if (!policies.some(policy => policy.table === table) || !Number.isSafeInteger(days) || days < 0 || days > 3650)
      throw invalid();
  }
  return value as RetentionConfig['tableDays'];
}

const marketReferences = [
  ['scanner_decisions', 'signal_id', '1'], ['scanner_executions', 'id', '1'],
  ['scanner_bridge_orders', 'signal_id', '1'], ['scanner_cooldown_receipts', 'signal_id', '1'],
  ['position_cycle_candidates', 'source_signal_id', '1'],
  ['scanner_bridge_terminals', 'signal_id', "COALESCE(outcome, 'unknown') != 'rejected'"],
  ['tokenized_equity_auto_states', 'last_signal_id', '1'],
  ['paper_positions', "CASE WHEN json_valid(metadata_json) THEN json_extract(metadata_json, '$.signalId') END", '1'],
  ['paper_trades', "CASE WHEN json_valid(metadata_json) THEN json_extract(metadata_json, '$.signalId') END", '1'],
] as const;

async function gateSchemaSupported(db:Pick<Client,'execute'>) {
  const columns = new Set((await db.execute('PRAGMA table_info(scanner_gate_events)')).rows.map(r => r.name));
  return ['id','created_at','stage','signal_id'].every(key=>columns.has(key));
}

// The age policy and the scanner row cap must agree about protected evidence.
function gateReferences(tables:Set<string>, source: 'scanner_gate_events'|'scanner_report_gates' = 'scanner_gate_events') {
  const guards = ['1'];
  if (tables.has('scanner_gate_shadow_outcomes')) guards.push(
    `NOT EXISTS (SELECT 1 FROM scanner_gate_shadow_outcomes s WHERE s.gate_event_id=${source}.id)`);
  if (tables.has('market_signals')) guards.push(
    `NOT EXISTS (SELECT 1 FROM market_signals m WHERE m.id=${source}.signal_id)`);
  for (const [table,column,predicate] of marketReferences) {
    if (tables.has(table)) guards.push(`NOT EXISTS (SELECT 1 FROM ${table} WHERE ${column}=${source}.signal_id AND (${predicate}))`);
  }
  return guards.join(' AND ');
}

function reportDays(config:RetentionConfig) {
  const days = config.tableDays?.scanner_report_gates ?? (config.gateDays === 0 ? 0 : config.reportGateDays ?? config.gateDays ?? 8);
  if (!Number.isSafeInteger(days) || days<0 || days>3650) throw new Error('Invalid report retention days');
  return days === 0 ? 0 : Math.max(8,days);
}

function validateConfig(config:RetentionConfig) {
  const validated = readRetentionConfig({
    DATA_RETENTION_ENABLED: String(config.enabled),
    DATA_RETENTION_GATE_DAYS: String(config.gateDays ?? 14),
    DATA_RETENTION_SNAPSHOT_DAYS: String(config.snapshotDays ?? 60),
    DATA_RETENTION_PROCESS_DAYS: String(config.processDays),
    DATA_RETENTION_EVALUATION_DAYS: String(config.evaluationDays),
    DATA_RETENTION_BATCH_SIZE: String(config.batchSize),
    DATA_RETENTION_MAX_BATCHES: String(config.maxBatches),
    DATA_RETENTION_TABLE_DAYS: JSON.stringify(config.tableDays),
  });
  return {...validated,reportGateDays:reportDays(config)};
}

export async function trimGateDiagnostics(db:Pick<Client,'execute'|'batch'>,cap:number,input=readRetentionConfig(), liveOnly=false) {
  const config = validateConfig(input);
  if (!config.enabled || !Number.isSafeInteger(cap) || cap<1) return;
  const days = config.reportGateDays;
  const tables=new Set((await db.execute("SELECT name FROM sqlite_master WHERE type='table'")).rows.map(r=>String(r.name)));
  const indexes=await retentionIndexes(db);
  if (marketReferences.some(([table])=>tables.has(table) && !indexes.has('idx_retention_ref_'+table))) {
    if (days && !liveOnly) reportGatePreflightFailed(db);
    return;
  }
  if (days && !liveOnly && tables.has('scanner_report_gates')) {
    await pruneReportGates(db,{cutoff:Date.now()/DAY_MS+2440587.5-days, guard:gateReferences(tables,'scanner_report_gates'),
      batchSize:Math.min(125,config.batchSize),maxBatches:1,record(){}});
    await setImmediate();
  }
  if (!tables.has('scanner_gate_events') || !(config.tableDays?.scanner_gate_events ?? config.gateDays)) return;
  const guard=gateReferences(tables);
  // Leave old records if the schema or time cannot be verified.
  // Use julianday(created_at) so mixed +08:00 and Z timestamps sort chronologically.
  const scan = `SELECT id FROM scanner_gate_events WHERE (julianday(created_at),id)<(
      SELECT julianday(created_at),id FROM scanner_gate_events WHERE julianday(created_at)>0
      ORDER BY julianday(created_at) DESC,id DESC LIMIT 1 OFFSET ?)
      AND julianday(created_at)>0 AND ${policies[0].guard} AND ${guard}
      ORDER BY julianday(created_at),id LIMIT ?`;
  // Read the cap boundary and filter protected rows without a writer reservation.
  const candidates = (await db.execute({sql:scan,args:[cap-1,Math.min(config.batchSize,500)]})).rows;
  if (!candidates.length) return;
  const args = [...candidates.map(row=>row.id),cap-1];
  const selected = `SELECT id FROM scanner_gate_events WHERE id IN (${candidates.map(()=>'?').join(',')})
    AND (julianday(created_at),id)<(
      SELECT julianday(created_at),id FROM scanner_gate_events WHERE julianday(created_at)>0
      ORDER BY julianday(created_at) DESC,id DESC LIMIT 1 OFFSET ?)
    AND julianday(created_at)>0 AND ${policies[0].guard} AND ${guard}`;
  // The report accepts seven days plus a 30-minute deduplication lookback.
  // Preserve only the fields used by its aggregates, never a replayable signal.
  // Disabling archive expiry keeps the entire available history during live row-cap moves.
  const cutoff = days ? new Date(Date.now()-days*DAY_MS).toISOString() : null;
  if (!tables.has('scanner_report_gates')) {
    await db.batch([
      `CREATE TABLE IF NOT EXISTS scanner_report_gates(
        id INTEGER PRIMARY KEY, created_at TEXT NOT NULL, gate_id TEXT NOT NULL, action TEXT NOT NULL,
        reason_code TEXT NOT NULL, symbol TEXT, signal_id TEXT, metadata_json TEXT)`,
      "CREATE INDEX IF NOT EXISTS idx_retention_scanner_report_gates ON scanner_report_gates(julianday(created_at))",
    ],'write');
  }
  await db.batch([
    {sql:`INSERT INTO scanner_report_gates(id,created_at,gate_id,action,reason_code,symbol,signal_id,metadata_json)
      SELECT id,created_at,gate_id,action,reason_code,symbol,signal_id,
        CASE
          WHEN NOT json_valid(metadata_json) THEN NULL
          WHEN gate_id='aggregation_terminal' THEN json_object(
            'candidateEvidence',json_object('candidateId',json_extract(metadata_json,'$.candidateEvidence.candidateId'),
              'source',json_extract(metadata_json,'$.candidateEvidence.source')),
            'aggregationEvidence',json_extract(metadata_json,'$.aggregationEvidence'))
          WHEN coalesce(json_extract(metadata_json,'$.scoreReachability'),
            json_extract(metadata_json,'$.gateShadow.scoreReachability')) IS NOT NULL THEN json_object(
            'scoreReachability',coalesce(json_extract(metadata_json,'$.scoreReachability'),
              json_extract(metadata_json,'$.gateShadow.scoreReachability')))
          ELSE NULL END
      FROM scanner_gate_events WHERE id IN (${selected}) AND stage='aggregator'
        AND julianday(created_at)>=coalesce(julianday(?),0) AND (gate_id='aggregation_terminal'
          OR (action IN ('block','pass','dedup') AND reason_code NOT LIKE 'aggregation_%'))`,
      args:[...args,cutoff]},
    {sql:`DELETE FROM scanner_gate_events WHERE id IN (${selected})`,args},
  ],'write');
}

// Memory-only scan progress; a restart safely starts over. Never add maintenance state to a trading ledger.
const scanCursors = new WeakMap<object, Map<string, { clock: number; rowid: number; days: number }>>();

// Reuse existing time indexes and primary/leading reference keys.
async function retentionIndexes(db:Pick<Client,'execute'>) {
  const names=new Set((await db.execute("SELECT name FROM sqlite_master WHERE type='index'")).rows.map(r=>String(r.name)));
  if (names.has('idx_market_signals_timestamp')) names.add('idx_retention_market_signals');
  const leading=(await db.execute(`SELECT t.name tbl,c.name col FROM sqlite_master t,
    pragma_index_list(t.name) i,pragma_index_info(i.name) c
    WHERE t.type='table' AND i.partial=0 AND c.seqno=0 AND t.name IN (${marketReferences.map(([name])=>"'"+name+"'").join(',')})`)).rows;
  for (const [table,column] of marketReferences)
    if (leading.some(r=>r.tbl===table && r.col===column)) names.add('idx_retention_ref_'+table);
  return names;
}

// Startup prepares small tables only. Large index builds remain an explicit maintenance step.
export async function prepareRetentionIndexes(db: Pick<Client,'execute'>, config?: RetentionConfig, startup=false): Promise<void> {
  const tables=new Set((await db.execute("SELECT name FROM sqlite_master WHERE type='table'")).rows.map(r=>String(r.name)));
  const indexes=await retentionIndexes(db);
  async function prepare(name:string,table:string,column:string) {
    if (!tables.has(table) || indexes.has(name)) return;
    if (startup && (await db.execute(`SELECT 1 FROM ${table} LIMIT 1 OFFSET 10000`)).rows.length) return;
    await db.execute(`CREATE INDEX IF NOT EXISTS ${name} ON ${table}(${column})`);
  }
  for (const policy of policies)
    if (config?.tableDays?.[policy.table]!==0) await prepare('idx_retention_'+policy.table,policy.table,policy.clock);
  if (tables.has('market_signals') || tables.has('scanner_gate_events') || tables.has('scanner_report_gates'))
    for (const [table,column] of marketReferences) await prepare('idx_retention_ref_'+table,table,column);
  if (['ai_portfolio_cycles','account_risk_reservations','ai_position_theses'].every(t=>tables.has(t))) {
    for (const statement of archiveSchema.split(';').filter(sql=>sql.trim())) await db.execute(statement);
  }
}

export interface RetentionResult {
  dry: boolean;
  archive?: Awaited<ReturnType<typeof archiveSnapshots>>;
  deletedCount: number;
  tables: Array<{ table: string; deletedCount: number; matchedCount?: number }>;
  errors: Array<{ table: string; message: string }>;
}

/** Preview by default. Each DELETE is an independent short transaction, never a full-table purge. */
export async function cleanupRetainedData(
  db: Pick<Client, 'execute'> & Partial<Pick<Client,'transaction'|'batch'>>,
  config: RetentionConfig,
  options: { dry?: boolean; now?: number; signal?: AbortSignal; reportOnly?: boolean; scheduled?: boolean } = {},
): Promise<RetentionResult> {
  // Also validate programmatic callers before constructing any SQL.
  const validated = validateConfig(config);
  const now = options.now ?? Date.now();
  if (!Number.isSafeInteger(now) || now <= 0) throw new Error('Invalid retention timestamp');
  const result: RetentionResult = { dry: options.dry !== false, deletedCount: 0, tables: [], errors: [] };
  if (!validated.enabled || options.signal?.aborted) return result;
  let tables: Set<string>, indexes: Set<string>;
  try {
    tables = new Set((await db.execute("SELECT name FROM sqlite_master WHERE type='table'")).rows.map(r => String(r.name)));
    indexes = await retentionIndexes(db);
  } catch(error) {
    if (!result.dry && validated.reportGateDays) reportGatePreflightFailed(db);
    throw error;
  }
  let cursors = scanCursors.get(db);
  if (!cursors) { cursors = new Map(); scanCursors.set(db, cursors); }
  for (const policy of policies) {
    if (options.signal?.aborted) break;
    if (options.reportOnly && policy.table !== 'scanner_report_gates') continue;
    if (!tables.has(policy.table)) continue;
    const days = policy.table === 'scanner_report_gates' ? validated.reportGateDays :
      validated.tableDays?.[policy.table] ?? (policy.group === 'gate' ? validated.gateDays! :
        policy.group === 'process' ? validated.processDays : validated.evaluationDays);
    if (days === 0) continue;
    if (policy.table === 'scanner_gate_events' && !(await gateSchemaSupported(db))) continue;
    const entry: RetentionResult['tables'][number] = { table: policy.table, deletedCount: 0 };
    result.tables.push(entry);
    let reportStarted = false;
    try {
      const requireIndex = (name: string) => {
        if (!result.dry && !indexes.has(name)) throw new Error(`Missing retention index ${name}; run npm run db:cleanup:process -- --prepare-indexes during maintenance`);
      };
      requireIndex(`idx_retention_${policy.table}`);
      const guards: string[] = [policy.guard];
      if (policy.group === 'gate') {
        for (const [table] of marketReferences) if (tables.has(table)) requireIndex('idx_retention_ref_'+table);
        guards.push(gateReferences(tables,policy.table));
      }
      const protectReference = async (table: string, column: string, predicate = '1') => {
        if (!tables.has(table)) return;
        requireIndex(`idx_retention_ref_${table}`);
        guards.push(`NOT EXISTS (SELECT 1 FROM ${table} WHERE ${column} = market_signals.id AND (${predicate}))`);
      };
      if (policy.table === 'market_signals') {
        // These are durable execution/decision/recovery references, regardless of their age.
        for (const [table, column, predicate] of marketReferences) await protectReference(table, column, predicate);
        if (tables.has('scanner_forward_evaluations')) {
          guards.push('NOT EXISTS (SELECT 1 FROM scanner_forward_evaluations WHERE scanner_forward_evaluations.id = market_signals.id)');
        }
        if (tables.has('signal_reflections')) {
          guards.push('NOT EXISTS (SELECT 1 FROM signal_reflections WHERE signal_reflections.signal_id = market_signals.id)');
        }
      }
      if (policy.table === 'scanner_forward_capture_attempts' && tables.has('scanner_forward_evaluations')) {
        // Retain the capture evidence for any assessment still retained (including pending).
        guards.push('NOT EXISTS (SELECT 1 FROM scanner_forward_evaluations WHERE scanner_forward_evaluations.id = scanner_forward_capture_attempts.observation_id)');
      }
      const cutoff = now - days * DAY_MS;
      if (policy.table === 'scanner_gate_events' && days<8)
        guards.push(`(stage!='aggregator' OR julianday(created_at)<${now/DAY_MS+2440587.5-8})`);
      const cutoffValue = policy.clock.startsWith('julianday') ? cutoff / DAY_MS + 2440587.5 : cutoff;
      // Unknown, malformed or non-positive timestamps are never eligible.
      const where = `${policy.clock} > 0 AND ${policy.clock} < ? AND (${guards.join(' AND ')})`;
      const args: InValue[] = [cutoffValue];
      if (result.dry) {
        entry.matchedCount = Number((await db.execute({ sql: `SELECT COUNT(*) AS n FROM ${policy.table} WHERE ${where}`, args })).rows[0].n);
        continue;
      }
      if (policy.table === 'scanner_report_gates') {
        reportStarted = true;
        const paced = options.scheduled || options.reportOnly;
        await pruneReportGates(db,{cutoff:cutoffValue,guard:guards.join(' AND '),
          batchSize: paced ? Math.min(125,validated.batchSize) : validated.batchSize,
          maxBatches: paced ? 1 : validated.maxBatches,signal:options.signal,record(n){entry.deletedCount+=n; result.deletedCount+=n;}});
        continue;
      }
      // The expression indexes were prepared offline; automatic cleanup never builds indexes.
      for (let batch = 0; batch < config.maxBatches && !options.signal?.aborted; batch++) {
        let cursor = cursors.get(policy.table);
        if (cursor?.days !== days) cursor = undefined;
        // Bound candidates BEFORE reference checks. Otherwise millions of protected old rows
        // could be examined inside a DELETE while holding SQLite's writer reservation.
        const seek = cursor ? `AND (${policy.clock}, rowid) > (?, ?)` : '';
        const candidates = (await db.execute({
          sql: `SELECT rowid AS retention_rowid, ${policy.clock} AS retention_clock FROM ${policy.table}
            WHERE ${policy.clock} > 0 AND ${policy.clock} < ? ${seek}
            ORDER BY ${policy.clock}, rowid LIMIT ?`,
          args: [cutoffValue, ...(cursor ? [cursor.clock, cursor.rowid] : []), config.batchSize],
        })).rows;
        if (options.signal?.aborted) break;
        if (candidates.length === 0) { cursors.delete(policy.table); break; }
        const ids = candidates.map(row => {
          const id = Number(row.retention_rowid);
          if (!Number.isSafeInteger(id)) throw new Error('Unsafe retention rowid');
          return id;
        });
        const deleted = await db.execute({
          // Recheck time, status and references atomically with deletion after the read.
          sql: `DELETE FROM ${policy.table} WHERE rowid IN (${ids.map(() => '?').join(',')}) AND ${where}`,
          args: [...ids, ...args],
        });
        entry.deletedCount += deleted.rowsAffected;
        result.deletedCount += deleted.rowsAffected;
        const last = candidates[candidates.length - 1];
        cursors.set(policy.table, { clock: Number(last.retention_clock), rowid: ids[ids.length - 1], days });
        if (candidates.length < config.batchSize) { cursors.delete(policy.table); break; }
        await setImmediate();
      }
    } catch (error) {
      if (!result.dry && policy.table === 'scanner_report_gates' && !reportStarted) reportGatePreflightFailed(db);
      // Fail closed for this table, report it, and allow unrelated process tables to progress.
      result.errors.push({ table: policy.table, message: error instanceof Error ? error.message : String(error) });
    }
  }
  if (!options.reportOnly && !options.signal?.aborted && validated.snapshotDays && tables.has('ai_portfolio_cycles')) {
    try {
      result.archive = await archiveSnapshots(db, {days:validated.snapshotDays,now,dry:result.dry,
        limit:Math.min(100,validated.batchSize * validated.maxBatches),signal:options.signal});
      if (result.archive.failed) result.errors.push({table:'ai_portfolio_cycles',message:`${result.archive.failed} snapshots could not be verified or archived`});
    } catch (error) {
      result.errors.push({table:'ai_portfolio_cycles',message:error instanceof Error ? error.message : String(error)});
    }
  }
  return result;
}

/**
 * Compact heavyweight raw candle arrays inside expired rejected/failed quant_rule_research rows.
 * Never touches quant_research_windows (preserving OOS non-reuse), quant_rule_versions, or
 * needs_shadow_validation candidates.
 */
export async function compactRejectedQuantResearchSnapshots(
  db: Pick<Client, 'execute'>,
  options: { retainDays?: number; now?: number; limit?: number; dry?: boolean } = {},
): Promise<{ compactedCount: number; savedBytes: number }> {
  const retainDays = Math.max(1, Math.floor(options.retainDays ?? 14));
  const now = options.now ?? Date.now();
  const limit = Math.max(1, Math.min(50, Math.floor(options.limit ?? 10)));
  const tables = new Set((await db.execute("SELECT name FROM sqlite_master WHERE type='table'")).rows.map(r => String(r.name)));
  if (!tables.has('quant_rule_research') || !tables.has('quant_research_windows')) return { compactedCount: 0, savedBytes: 0 };
  const hasVersions = tables.has('quant_rule_versions');
  const cutoff = now - retainDays * DAY_MS;
  const eligibilityPredicate = `updated_at < ?
        AND (status IN ('failed','interrupted')
          OR (status = 'completed' AND json_valid(report_json) AND json_extract(report_json, '$.conclusion') = 'research_rejected'))
        AND EXISTS (SELECT 1 FROM quant_research_windows w WHERE w.research_id = quant_rule_research.id)
        ${hasVersions ? 'AND NOT EXISTS (SELECT 1 FROM quant_rule_versions v WHERE v.research_id = quant_rule_research.id)' : ''}`;
  const rows = (await db.execute({
    sql: `SELECT id, snapshot_json, report_json FROM quant_rule_research
      WHERE ${eligibilityPredicate}
        AND LENGTH(snapshot_json) > 8192
      ORDER BY updated_at ASC LIMIT ?`,
    args: [cutoff, limit],
  })).rows;

  let compactedCount = 0;
  let savedBytes = 0;
  for (const row of rows) {
    try {
      const rawSnapshot = String(row.snapshot_json || '');
      const snapshot = JSON.parse(rawSnapshot);
      if (snapshot?.data?.compacted === true) continue;
      const candles = Array.isArray(snapshot?.data?.candles) ? snapshot.data.candles : [];
      const compactSnapshot = {
        ...snapshot,
        data: {
          compacted: true,
          compactedAt: now,
          timeframe: snapshot?.data?.timeframe ?? null,
          duration: snapshot?.data?.duration ?? null,
          candleCount: candles.length,
          from: candles[0]?.timestamp ?? null,
          through: candles.length && snapshot?.data?.duration ? candles[candles.length - 1].timestamp + snapshot.data.duration : null,
          startIndex: snapshot?.data?.startIndex ?? null,
          splitIndex: snapshot?.data?.splitIndex ?? null,
          hash: snapshot?.data?.hash ?? null,
        },
      };
      let nextReport = row.report_json ? String(row.report_json) : null;
      if (nextReport && nextReport.length > 8192) {
        try {
          const report = JSON.parse(nextReport);
          const stripTrades = (seg: any) => seg && typeof seg === 'object' ? { ...seg, trades: [] } : seg;
          const compactReport = {
            ...report,
            training: stripTrades(report.training),
            validation: stripTrades(report.validation),
            baseline: stripTrades(report.baseline),
            stress: stripTrades(report.stress),
            rolling: report.rolling ? {
              ...report.rolling,
              folds: Array.isArray(report.rolling.folds)
                ? report.rolling.folds.map((f: any) => ({
                    ...f,
                    candidate: stripTrades(f.candidate),
                    baseline: stripTrades(f.baseline),
                    stress: stripTrades(f.stress),
                  }))
                : report.rolling.folds,
            } : undefined,
            compactedTrades: true,
          };
          nextReport = JSON.stringify(compactReport);
        } catch {}
      }
      const nextSnapshot = JSON.stringify(compactSnapshot);
      const beforeLen = rawSnapshot.length + (row.report_json ? String(row.report_json).length : 0);
      const afterLen = nextSnapshot.length + (nextReport ? nextReport.length : 0);
      if (afterLen >= beforeLen) continue;
      if (!options.dry) {
        const updated = await db.execute({
          sql: `UPDATE quant_rule_research SET snapshot_json = ?, report_json = ? WHERE id = ? AND ${eligibilityPredicate}`,
          args: [nextSnapshot, nextReport, row.id, cutoff],
        });
        if (!updated.rowsAffected) continue;
      }
      compactedCount++;
      savedBytes += beforeLen - afterLen;
    } catch {}
  }
  return { compactedCount, savedBytes };
}

/**
 * Reclaim freed SQLite pages back to the OS without leaking a writer lock when the database
 * uses PRAGMA auto_vacuum = INCREMENTAL (2). Uses native executeMultiple because prepared
 * execute('PRAGMA incremental_vacuum(N)') in libsql 0.5.22 stops after 1 step and leaves an
 * active C-level write lock that causes SQLITE_BUSY on other connections.
 */
export async function reclaimIncrementalVacuumPages(
  db: Pick<Client, 'execute'> & Partial<Pick<Client, 'executeMultiple'>>,
  maxPages = 256,
): Promise<{ mode: number; freelistBefore: number; freelistAfter: number; reclaimedPages: number }> {
  const mode = Number((await db.execute('PRAGMA auto_vacuum')).rows[0]?.auto_vacuum ?? 0);
  const freelistBefore = Number((await db.execute('PRAGMA freelist_count')).rows[0]?.freelist_count ?? 0);
  if (mode !== 2 || freelistBefore <= 0 || typeof db.executeMultiple !== 'function') {
    return { mode, freelistBefore, freelistAfter: freelistBefore, reclaimedPages: 0 };
  }
  const pages = Math.max(1, Math.min(4096, Math.floor(maxPages)));
  await db.executeMultiple(`PRAGMA incremental_vacuum(${pages})`);
  const freelistAfter = Number((await db.execute('PRAGMA freelist_count')).rows[0]?.freelist_count ?? 0);
  return { mode, freelistBefore, freelistAfter, reclaimedPages: Math.max(0, freelistBefore - freelistAfter) };
}
