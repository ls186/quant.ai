import type { Client } from '@libsql/client';

type Reader = Pick<Client, 'execute'>;
export function forwardCaptureScope(source: unknown, horizon: unknown) {
  const value = source as Record<string, unknown> | null;
  return { priceSource: value && ['binance','okx','gate'].includes(String(value.exchange))
    && ['live','testnet'].includes(String(value.environment)) && value.market === 'linear_perpetual'
    ? `${value.exchange}:${value.environment}:${value.market}` : null,
    horizonMinutes: typeof horizon === 'number' && Number.isInteger(horizon) && horizon >= 1 && horizon <= 1440 ? horizon : null };
}
export async function ensureForwardCaptureLedger(db: Reader) {
  await db.execute(`CREATE TABLE IF NOT EXISTS scanner_forward_capture_attempts (
    id TEXT PRIMARY KEY, timestamp INTEGER NOT NULL, symbol TEXT NOT NULL, grade TEXT NOT NULL,
    observation_id TEXT NOT NULL, dedupe_key TEXT NOT NULL,
    status TEXT NOT NULL CHECK(status IN ('registered','inserted','duplicate','failed')),
    registered_at INTEGER NOT NULL, finished_at INTEGER, reason TEXT)`);
  await db.execute('CREATE INDEX IF NOT EXISTS idx_forward_capture_timestamp ON scanner_forward_capture_attempts(timestamp)');
  await db.execute('CREATE INDEX IF NOT EXISTS idx_forward_capture_observation ON scanner_forward_capture_attempts(observation_id)');
  await db.execute('CREATE TABLE IF NOT EXISTS scanner_forward_capture_meta (id TEXT PRIMARY KEY, started_at INTEGER NOT NULL)');
  await db.execute({ sql: "INSERT OR IGNORE INTO scanner_forward_capture_meta VALUES ('v1',?)", args: [Date.now()] });
  for (const [name, type] of [['price_source','TEXT'],['horizon_minutes','INTEGER']]) {
    const readColumn = async () => (await db.execute('PRAGMA table_info(scanner_forward_capture_attempts)')).rows.find(row => row.name === name);
    const compatible = (column: Awaited<ReturnType<typeof readColumn>>) => column && column.type === type &&
      column.dflt_value === null && Number(column.notnull) === 0 && Number(column.pk) === 0;
    const existing = await readColumn();
    if (existing && !compatible(existing)) throw new Error(`forward_capture_schema_incompatible:${name}`);
    if (!existing) {
      try { await db.execute(`ALTER TABLE scanner_forward_capture_attempts ADD COLUMN ${name} ${type}`); }
      catch (error) {
        if (!String((error as Error)?.message || error).toLowerCase().includes(`duplicate column name: ${name}`) ||
          !compatible(await readColumn())) throw error;
      }
    }
  }
  // Existing rows remain unknown; v1 ledger start is not the start of scope-aware capture.
  await db.execute({ sql: "INSERT OR IGNORE INTO scanner_forward_capture_meta VALUES ('v2_scope',?)", args: [Date.now()] });
}

/** Retention measures durable registrations only; total process/database outages remain unknowable. */
export async function readForwardCaptureCoverage(db: Reader, from: number, to: number, asOf: number) {
  const args = [from, to, asOf];
  const bounded = (await db.execute({ sql: `SELECT COUNT(*) AS n FROM scanner_forward_capture_attempts
    WHERE timestamp >= ? AND timestamp < ? AND registered_at <= ?`, args })).rows[0];
  if (Number(bounded.n) > 100000) throw new Error('forward_report_window_too_large');
  const row = (await db.execute({ sql: `SELECT COUNT(*) AS attempts,
    COALESCE(SUM(a.status='registered'),0) AS unfinished, COALESCE(SUM(a.status='inserted'),0) AS inserted,
    COALESCE(SUM(a.status='duplicate'),0) AS duplicates, COALESCE(SUM(a.status='failed'),0) AS failed,
    COUNT(DISTINCT a.observation_id) AS units,
    COUNT(DISTINCT CASE WHEN e.id IS NOT NULL AND e.forward_dedupe_key=a.dedupe_key THEN a.observation_id END) AS retained
    FROM scanner_forward_capture_attempts a LEFT JOIN scanner_forward_evaluations e ON e.id=a.observation_id
    WHERE a.timestamp >= ? AND a.timestamp < ? AND a.registered_at <= ?`, args })).rows[0];
  const meta = (await db.execute("SELECT started_at FROM scanner_forward_capture_meta WHERE id='v1'")).rows[0];
  const watermarks = (await db.execute('SELECT MIN(timestamp) AS first, MAX(timestamp) AS last FROM scanner_forward_capture_attempts')).rows[0];
  const registeredUnits = Number(row.units), retainedUnits = Number(row.retained);
  return {
    version: 1, scope: 'durably_registered_attempts_by_candidate_timestamp',
    registeredAttempts: Number(row.attempts), insertedAttempts: Number(row.inserted), duplicateAttempts: Number(row.duplicates),
    failedAttempts: Number(row.failed), unfinishedAttempts: Number(row.unfinished),
    registeredUnits, retainedUnits, missingUnits: registeredUnits - retainedUnits,
    registeredUnitRetentionRate: registeredUnits ? retainedUnits / registeredUnits : null,
    recordingStartedAt: meta ? Number(meta.started_at) : null,
    earliestRetainedAttemptAt: watermarks.first === null ? null : Number(watermarks.first),
    latestRetainedAttemptAt: watermarks.last === null ? null : Number(watermarks.last),
    windowPredatesLedger: !meta || from < Number(meta.started_at),
    unregisteredAttempts: null, completeCaptureCoverage: false,
    limitations: [
      'Registration/schema failures and process outages cannot be counted from this database.',
      'Rates apply to registered units, not all scan attempts; duplicates may reference observations outside this window.',
      'Retention is current presence, not settlement validity; deleted observations count as missing while their registrations remain.',
      'Deleting registration history makes historical coverage unknown; absence of attempts does not prove no scanning.',
    ],
  };
}
