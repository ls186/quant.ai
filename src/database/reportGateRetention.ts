import type { Client } from '@libsql/client';
import { setImmediate } from 'node:timers/promises';

const table = 'scanner_report_gates';
const index = 'idx_retention_scanner_report_gates';
const minute = "CAST(strftime('%s','now') AS INTEGER)/60";
// Include the entire oldest minute. A rolling hour can never span more than 61 buckets.
const usage = `SELECT coalesce(sum(n),0) FROM report_gate_budget`;
interface ReportGateStats {
  updatedAt: number;
  deletedCount: number;
  durationMs: number;
  backlogRows: number | null;
  eligibleRows: number | null;
  oldestExpiredAt: string | null;
  failed: boolean;
  totalDeleted: number;
}
const stats = new WeakMap<object, ReportGateStats>();
let latest: ReportGateStats | undefined;

/** Last automatic/manual write pass on this client. No SQL on the monitoring path. */
export function getReportGateRetentionStats(db?: object) {
  const snapshot = db ? stats.get(db) : latest;
  return snapshot ? { ...snapshot } : null;
}

const cursors = new WeakMap<object, { clock: number; id: number; cutoff: number }>();
type Database = Pick<Client, 'execute'> & Partial<Pick<Client, 'batch'>>;

export async function pruneReportGates(
  db: Database,
  options: {
    cutoff: number;
    guard: string;
    batchSize: number;
    maxBatches: number;
    signal?: AbortSignal;
    record: (deleted: number) => void;
  },
) {
  const start = performance.now();
  const snapshot = {
    updatedAt: 0,
    deletedCount: 0,
    durationMs: 0,
    failed: false,
    backlogRows: null as number | null,
    eligibleRows: null as number | null,
    oldestExpiredAt: null as string | null,
  };
  const size = Math.min(500, options.batchSize);
  const expired = 'julianday(created_at)>0 AND julianday(created_at)<?';
  const { cutoff, signal } = options;
  try {
    if (!db.batch) throw new Error('Report retention requires atomic batch support');
    const definition = (
      await db.execute(`SELECT sql FROM sqlite_master WHERE type='index'
      AND tbl_name='${table}' AND name='${index}'`)
    ).rows[0]?.sql;
    if (!/\(julianday\(created_at\)\)$/i.test(String(definition).replace(/[\s"`\[\]]/g, '')))
      throw new Error(`Missing or incompatible retention index ${index}`);
    // Never reread a million rows just to report backlog or charge an exhausted budget.
    const budgetExists = (
      await db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='report_gate_budget'")
    ).rows.length;
    const exhausted =
      budgetExists && Number((await db.execute(`${usage} WHERE bucket>=${minute}-60`)).rows[0][0]) >= 10000;
    for (let i = 0; !exhausted && i < Math.min(options.maxBatches, 20); i++) {
      if (signal?.aborted || performance.now() - start >= 200) break;
      const cursor = cursors.get(db);
      const seek = cursor && cutoff >= cursor.cutoff ? cursor : undefined;
      // Bound the input before checking references. Keep protected rows from starving later batches.
      const candidates = (
        await db.execute({
          sql: `SELECT id,julianday(created_at) stamp FROM ${table} INDEXED BY ${index}
          WHERE ${expired} ${seek ? 'AND julianday(created_at)>=? AND (julianday(created_at),id)>(?,?)' : ''}
          ORDER BY julianday(created_at),id LIMIT ?`,
          args: [cutoff, ...(seek ? [seek.clock, seek.clock, seek.id] : []), size],
        })
      ).rows;
      if (!candidates.length) {
        cursors.delete(db);
        break;
      }
      const ids = candidates.map((r) => Number(r.id));
      if (!ids.every(Number.isSafeInteger)) throw new Error('Unsafe report gate id');
      if (signal?.aborted || performance.now() - start >= 200) break;
      // Both callers and independent processes use the same SQLite write reservation.
      // Roll up exactly the eligible IDs before deleting, and charge actual changes atomically.
      const eligible = `SELECT id FROM ${table} WHERE id IN (${ids.map(() => '?').join(',')})
        AND ${expired} AND (${options.guard}) ORDER BY id LIMIT (SELECT max(0,10000-(${usage})))`;
      const args = [...ids, cutoff];
      const results = await db.batch(
        [
          'CREATE TABLE IF NOT EXISTS report_gate_budget(bucket INTEGER PRIMARY KEY,n INTEGER NOT NULL)',
          'CREATE TABLE IF NOT EXISTS report_gate_daily(day TEXT,gate_id TEXT,action TEXT,reason_code TEXT,n INTEGER NOT NULL,PRIMARY KEY(day,gate_id,action,reason_code))',
          `DELETE FROM report_gate_budget WHERE bucket<${minute}-60`,
          {
            sql: `INSERT INTO report_gate_daily SELECT date(created_at),gate_id,action,reason_code,count(*)
          FROM ${table} WHERE id IN (${eligible}) GROUP BY 1,2,3,4
          ON CONFLICT DO UPDATE SET n=n+excluded.n`,
            args,
          },
          { sql: `DELETE FROM ${table} WHERE id IN (${eligible})`, args },
          `INSERT INTO report_gate_budget VALUES(${minute},changes()) ON CONFLICT(bucket) DO UPDATE SET n=n+excluded.n`,
          usage,
        ],
        'write',
      );
      const deleted = results[4].rowsAffected;
      snapshot.deletedCount += deleted;
      options.record(deleted);
      if (Number(results[6].rows[0][0]) >= 10000 || candidates.length < size) {
        cursors.delete(db);
        break;
      }
      cursors.set(db, { clock: Number(candidates.at(-1)!.stamp), id: ids.at(-1)!, cutoff });
      await setImmediate();
    }
    if (!signal?.aborted) {
      // A bounded index probe, including protected rows. 501 means at least 501.
      const probe = (
        await db.execute({
          sql: `SELECT count(*) AS n,min(stamp) AS oldest,
          count(*) FILTER (WHERE ${options.guard}) AS eligible FROM (
        SELECT *,julianday(created_at) AS stamp FROM ${table} INDEXED BY ${index}
        WHERE ${expired} ORDER BY julianday(created_at),id LIMIT 501) AS ${table}`,
          args: [cutoff],
        })
      ).rows[0];
      snapshot.backlogRows = Number(probe.n);
      // A fully protected prefix says nothing about the unobserved tail.
      const eligible = Number(probe.eligible);
      snapshot.eligibleRows = snapshot.backlogRows === 501 && !eligible ? null : eligible;
      snapshot.oldestExpiredAt =
        probe.oldest == null
          ? null
          : new Date(Math.round((Number(probe.oldest) - 2440587.5) * 86400000)).toISOString();
    }
  } catch (error) {
    snapshot.failed = true;
    throw error;
  } finally {
    snapshot.updatedAt = Date.now();
    snapshot.durationMs = Math.round(performance.now() - start);
    stats.set(db, { ...snapshot, totalDeleted: (stats.get(db)?.totalDeleted ?? 0) + snapshot.deletedCount });
    latest = { ...snapshot, totalDeleted: (latest?.totalDeleted ?? 0) + snapshot.deletedCount };
  }
}
