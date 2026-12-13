import type { Client } from '../database/runtimeClient';
import { createHash, randomUUID } from 'node:crypto';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import { experimentDb } from './experimentStore';
import { identityHash } from './experimentIdentity';
import { getBacktestEnv } from './configSnapshot';
import type { BacktestInput, BacktestResult } from './intelligentBacktest';
import { buildStressReport } from './executionModels/stressReport';

export interface LedgerEvent {
  sequence: number; timestamp: number; type: string; price: number | null;
  quantityDelta: number; grossPnlUsdt: number; feeUsdt: number; fundingUsdt: number; cashFlowUsdt: number;
}
export interface ArtifactRef {
  id: string; storageId?: string; stage: 'development' | 'fold' | 'holdout' | 'research'; fold: number;
  candidateHash: string; trades: number; events: number; equity: number; candles: number; candidates: number;
  start: number; end: number; initialBalance: number; completeness: 'complete';
  metrics: Record<string, unknown>; warnings: string[];
}
export async function ensureArtifactTables(db: Client): Promise<void> {
  await db.batch([
    `CREATE TABLE IF NOT EXISTS backtest_artifact_stages (id TEXT PRIMARY KEY, experiment_id TEXT NOT NULL, content_hash TEXT NOT NULL, metadata TEXT NOT NULL)`,
    `CREATE INDEX IF NOT EXISTS backtest_artifact_experiment ON backtest_artifact_stages(experiment_id)`,
    `CREATE TABLE IF NOT EXISTS backtest_artifact_rows (artifact_id TEXT NOT NULL, kind TEXT NOT NULL, ordinal INTEGER NOT NULL, timestamp INTEGER NOT NULL, payload TEXT NOT NULL, PRIMARY KEY(artifact_id,kind,ordinal))`,
    `CREATE INDEX IF NOT EXISTS backtest_artifact_time ON backtest_artifact_rows(artifact_id,kind,timestamp)`,
  ]);
}

export async function persistBacktestArtifact(input: BacktestInput, result: BacktestResult, stage: ArtifactRef['stage'], fold = 0): Promise<ArtifactRef | null> {
  if (!input.experimentId || !result.ledger) return null; // Legacy fixtures/results cannot be promoted to complete.
  const configuredBalance = Number(getBacktestEnv('INITIAL_BALANCE') || 1000);
  const initialBalance = Number.isFinite(configuredBalance) && configuredBalance > 0 ? configuredBalance : 1000;
  const candidateHash = identityHash(result.proposal);
  const id = `${input.experimentId}:${stage}:${fold}:${candidateHash}`;
  const trades = result.ledger.map((trade, index) => ({ ...trade, tradeId: `${id}:${index + 1}`, ordinal: index + 1,
    experimentId: input.experimentId, stage, fold, candidateHash }));
  const events = trades.flatMap(trade => trade.events.map(event => ({ ...event, tradeId: trade.tradeId })));
  let peak = 100;
  const equity = (result.equityCurve || []).map((point, index) => {
    peak = Math.max(peak, point.equity);
    return { ...point, sequence: index + 1, drawdownPct: (peak - point.equity) / peak * 100,
      totalEquityUsdt: point.equity * initialBalance / 100, realizedEquityUsdt: point.realizedEquity * initialBalance / 100,
      reservedMarginUsdt: point.reservedMarginPct * initialBalance / 100 };
  });
  const candles = input.candles.filter(c => c.timestamp >= (input.evaluationStartTime ?? -Infinity));
  const warnings: string[] = [];
  if (candles.some(c => !Number.isFinite(c.funding_rate))) warnings.push('存在缺失资金费；当前模型按已有近似处理，不能视为精确结算');
  if (candles.some((c, i) => i > 0 && c.timestamp - candles[i - 1].timestamp > input.timeframeMinutes * 60000 * 1.5)) warnings.push('行情存在断档，图中相邻点不代表连续可交易');
  if (!trades.length) warnings.push('本阶段无交易，未生成虚构净值路径');
  const ref: ArtifactRef = { id, stage, fold, candidateHash, trades: trades.length, events: events.length, equity: equity.length,
    candles: candles.length, candidates: result.searchCandidates?.length || 0, start: candles[0]?.timestamp ?? 0, end: (candles.at(-1)?.timestamp ?? 0) + input.timeframeMinutes * 60000,
    initialBalance, completeness: 'complete', metrics: { ...backtestSummary(result.metrics),
      netAccountReturnPct: result.metrics.grossAccountReturnPct ?? null,
      costTotalsUsdt: events.reduce((sum, event) => ({ gross: sum.gross + event.grossPnlUsdt, fees: sum.fees + event.feeUsdt, funding: sum.funding + event.fundingUsdt, net: sum.net + event.cashFlowUsdt }), { gross: 0, fees: 0, funding: 0, net: 0 }),
      profitFactorStatus: !trades.length ? 'no_trades' : trades.every(t => t.returnPct >= 0) ? 'no_losses' : 'finite',
      unit: 'account_percent', equityBase: 100, executionStress: buildStressReport(input, result, stage, initialBalance) }, warnings };
  const contents = { trades: trades.map(({ events: _events, ...trade }) => trade), events, equity, candles,
    candidates: (result.searchCandidates || []).map(candidate => ({ ...backtestSummary(candidate), timestamp: ref.start })) };
  const hasher = createHash('sha256').update(identityHash(ref));
  for (const [kind, rows] of Object.entries(contents)) {
    hasher.update(kind);
    for (let i = 0; i < rows.length; i++) { hasher.update(identityHash(rows[i])); if (i % 1000 === 999) await yieldToEventLoop(); }
  }
  const hash = hasher.digest('hex');
  const db = experimentDb();
  try {
    await ensureArtifactTables(db);
    const existing = (await db.execute({ sql: 'SELECT content_hash,metadata FROM backtest_artifact_stages WHERE id=?', args: [id] })).rows[0];
    if (existing) {
      if (existing.content_hash !== hash) throw new Error('阶段账本不可覆盖');
      return JSON.parse(String(existing.metadata));
    }
    // Private generation: bounded transactions release the writer between chunks.
    // Only the final metadata commit makes a complete generation discoverable.
    const storageId = `${id}:generation:${randomUUID()}`;
    const published = { ...ref, storageId };
    let retained = false;
    try {
      for (const [kind, rows] of Object.entries(contents)) {
        for (let offset = 0; offset < rows.length; offset += 250) {
          // One atomic statement per chunk, not 250 native prepared statements.
          // Besides reducing allocations this avoids native handle pressure during
          // large concurrent writes and connection teardown on Windows/libsql.
          const chunk = rows.slice(offset, offset + 250).map((row: any) =>
            [row.timestamp ?? Date.parse(row.entryTime), JSON.stringify(row)]);
          await db.execute({
            sql: `INSERT INTO backtest_artifact_rows
              SELECT ?,?,? + CAST(key AS INTEGER) + 1,json_extract(value,'$[0]'),json_extract(value,'$[1]') FROM json_each(?)`,
            args: [storageId, kind, offset, JSON.stringify(chunk)],
          });
          await yieldToEventLoop();
        }
      }
      const tx = await db.transaction('write');
      try {
        const winner = (await tx.execute({ sql: 'SELECT content_hash,metadata FROM backtest_artifact_stages WHERE id=?', args: [id] })).rows[0];
        if (winner && winner.content_hash !== hash) throw new Error('阶段账本不可覆盖');
        if (!winner) await tx.execute({ sql: 'INSERT INTO backtest_artifact_stages VALUES(?,?,?,?)', args: [id, input.experimentId, hash, JSON.stringify(published)] });
        await tx.commit();
        retained = !winner;
        return winner ? JSON.parse(String(winner.metadata)) : published;
      } catch (error) { await tx.rollback(); throw error; } finally { tx.close(); }
    } finally {
      // Never delete a published generation, including an ambiguous COMMIT outcome.
      // A process crash may leave private rows; readers cannot discover those rows.
      if (!retained) {
        const visible = (await db.execute({ sql: 'SELECT metadata FROM backtest_artifact_stages WHERE id=?', args: [id] })).rows[0];
        if (!visible || JSON.parse(String(visible.metadata)).storageId !== storageId) {
          await db.execute({ sql: 'DELETE FROM backtest_artifact_rows WHERE artifact_id=?', args: [storageId] });
        }
      }
    }
  } finally { db.close(); }
  return ref;
}

export async function listBacktestArtifacts(experimentId: string): Promise<ArtifactRef[]> {
  const db = experimentDb();
  try {
    await ensureArtifactTables(db);
    return (await db.execute({ sql: 'SELECT metadata FROM backtest_artifact_stages WHERE experiment_id=? ORDER BY id', args: [experimentId] })).rows.map(row => JSON.parse(String(row.metadata)));
  } finally { db.close(); }
}

export function integerQuery(value: unknown, fallback: number, min: number, max: number): number {
  if (value === undefined || value === null || value === '') return fallback;
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < min || n > max) throw new Error(`参数必须为 ${min}–${max} 的整数`);
  return n;
}
export async function readArtifactRows(ref: ArtifactRef, kind: 'trades' | 'events' | 'equity' | 'candles' | 'candidates', options: { cursor?: number; limit?: number; from?: number; to?: number; tradeId?: string } = {}) {
  const cursor = integerQuery(options.cursor, 0, 0, 100000000);
  const limit = integerQuery(options.limit, 100, 1, 1000);
  const db = experimentDb();
  try {
    const rows = (await db.execute({ sql: `SELECT ordinal,payload FROM backtest_artifact_rows WHERE artifact_id=? AND kind=? AND ordinal>? AND timestamp>=? AND timestamp<? ${options.tradeId ? "AND json_extract(payload,'$.tradeId')=?" : ''} ORDER BY ordinal LIMIT ?`,
      args: [ref.storageId || ref.id, kind, cursor, options.from ?? 0, options.to ?? 8640000000000000, ...(options.tradeId ? [options.tradeId] : []), limit + 1] })).rows;
    const page = rows.slice(0, limit);
    return { rows: page.map(row => ({ ...JSON.parse(String(row.payload)), ordinal: Number(row.ordinal) })),
      nextCursor: rows.length > limit ? Number(page.at(-1)!.ordinal) : null, total: ref[kind], completeness: ref.completeness };
  } finally { db.close(); }
}

/** Display-only min/max envelope; statistics always come from the full ledger. */
export async function readArtifactEquity(ref: ArtifactRef, maxPoints = 800) {
  integerQuery(maxPoints, 800, 20, 2000);
  const db = experimentDb();
  try {
    const rows = (await db.execute({ sql: "SELECT payload FROM backtest_artifact_rows WHERE artifact_id=? AND kind='equity' ORDER BY ordinal", args: [ref.storageId || ref.id] })).rows.map(row => JSON.parse(String(row.payload)));
    if (rows.length <= maxPoints) return { points: rows, originalPoints: rows.length, sampled: false, method: 'none' };
    const selected = new Set<number>([0, rows.length - 1]);
    const buckets = Math.max(1, Math.floor((maxPoints - 2) / 4));
    for (let bucket = 0; bucket < buckets; bucket++) {
      const start = Math.floor(bucket * rows.length / buckets), end = Math.floor((bucket + 1) * rows.length / buckets);
      for (const key of ['equity', 'drawdownPct']) {
        let lo = start, hi = start;
        for (let i = start + 1; i < end; i++) { if (rows[i][key] < rows[lo][key]) lo = i; if (rows[i][key] > rows[hi][key]) hi = i; }
        selected.add(lo); selected.add(hi);
      }
    }
    return { points: [...selected].sort((a, b) => a - b).map(i => rows[i]), originalPoints: rows.length, sampled: true, method: 'bucket_minmax_equity_drawdown' };
  } finally { db.close(); }
}

export function backtestSummary<T>(value: T): T {
  if (value === undefined) return value;
  return JSON.parse(JSON.stringify(value, (key, item) => ['ledger', 'searchCandidates', 'equityCurve', 'tradeSamples', 'traces', 'events'].includes(key) && Array.isArray(item) ? undefined : item));
}
export function csvCell(value: unknown): string {
  const raw = String(value ?? '');
  const safe = /^[\s]*[=+\-@\t\r\n]/.test(raw) && typeof value !== 'number' ? `'${raw}` : raw;
  return `"${safe.replaceAll('"', '""')}"`;
}
export function escapeReport(value: unknown): string {
  return String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
}
