import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createClient } from '@libsql/client';
import { createClient as createRuntimeClient } from '../../src/database/runtimeClient';
import { cleanupRetainedData, prepareRetentionIndexes, readRetentionConfig, reclaimIncrementalVacuumPages } from '../../src/database/dataRetention';
import { CREATE_TABLES_SQL } from '../../src/database/schema';

const day = 86_400_000;
const now = Date.parse('2026-10-25T04:00:00Z');
const config = readRetentionConfig({});
assert.equal(config.processDays, 30);
assert.equal(config.evaluationDays, 90);
assert.equal(config.enabled, true);
assert.equal(readRetentionConfig({ DATA_RETENTION_PROCESS_DAYS: '7', DATA_RETENTION_EVALUATION_DAYS: '120' }).processDays, 7);
assert.equal(readRetentionConfig({ DATA_RETENTION_ENABLED: 'false' }).enabled, false);
for (const value of ['0', '-1', 'NaN', 'Infinity', '1.5', '3651', '']) {
  assert.throws(() => readRetentionConfig({ DATA_RETENTION_PROCESS_DAYS: value }));
}
assert.throws(() => readRetentionConfig({ DATA_RETENTION_ENABLED: 'typo' }));
assert.throws(() => readRetentionConfig({ DATA_RETENTION_BATCH_SIZE: '0' }));
for (const value of ['null', '[]', '{"trades":30}', '{"market_signals":-1}', '{"market_signals":"7"}']) {
  assert.throws(() => readRetentionConfig({ DATA_RETENTION_TABLE_DAYS: value }), /DATA_RETENTION_TABLE_DAYS/);
}

const db = createClient({ url: ':memory:' });
try {
  await db.executeMultiple(`
    CREATE TABLE trading_signals(id INTEGER PRIMARY KEY, timestamp TEXT);
    CREATE TABLE regime_signals(id INTEGER PRIMARY KEY, timestamp TEXT);
    CREATE TABLE market_signals(id TEXT PRIMARY KEY, timestamp INTEGER, processed INTEGER);
    CREATE TABLE scanner_decisions(signal_id TEXT);
    CREATE TABLE scanner_executions(id TEXT);
    CREATE TABLE scanner_bridge_orders(signal_id TEXT);
    CREATE TABLE scanner_cooldown_receipts(signal_id TEXT);
    CREATE TABLE position_cycle_candidates(source_signal_id TEXT);
    CREATE TABLE paper_positions(metadata_json TEXT);
    CREATE TABLE paper_trades(metadata_json TEXT);
    CREATE TABLE scanner_bridge_terminals(signal_id TEXT, outcome TEXT);
    CREATE TABLE scanner_forward_evaluations(id TEXT PRIMARY KEY, timestamp INTEGER, outcome_status TEXT, outcome_checked_at INTEGER);
    CREATE TABLE scanner_forward_capture_attempts(id TEXT PRIMARY KEY, timestamp INTEGER, status TEXT, finished_at INTEGER, observation_id TEXT);
    CREATE TABLE scanner_gate_shadow_outcomes(id INTEGER PRIMARY KEY, reference_at INTEGER, outcome_status TEXT, resolved_at TEXT);
    CREATE TABLE signal_reflections(signal_id TEXT PRIMARY KEY, signal_timestamp INTEGER, evaluated_at TEXT);
    CREATE TABLE trades(id INTEGER PRIMARY KEY, timestamp TEXT);
    CREATE TABLE positions(id INTEGER PRIMARY KEY);
    CREATE TABLE scanner_gate_events(id INTEGER PRIMARY KEY, created_at TEXT);
    INSERT INTO positions VALUES(1);
    INSERT INTO trades VALUES(1, '2000-01-01');
    INSERT INTO scanner_gate_events VALUES(1, '2000-01-01');
  `);
  const old = new Date(now - 31 * day).toISOString();
  const boundary = new Date(now - 30 * day).toISOString();
  for (const table of ['trading_signals', 'regime_signals']) {
    for (const [id, timestamp] of [[1, old], [2, boundary], [3, 'invalid'], [4, '2026-10-25 03:00:00'], [5, '2026-09-25 05:00:00']]) {
      await db.execute({ sql: `INSERT INTO ${table} VALUES(?,?)`, args: [id, timestamp] });
    }
  }
  for (const id of ['unused', 'pending', 'decision', 'execution', 'bridge', 'cooldown', 'candidate', 'paper', 'paper-trade', 'terminal']) {
    await db.execute({ sql: 'INSERT INTO market_signals VALUES(?,?,?)', args: [id, now - 31 * day, id === 'pending' ? 0 : 1] });
  }
  await db.execute(`INSERT INTO paper_positions VALUES('{"signalId":"paper"}')`);
  await db.execute(`INSERT INTO paper_trades VALUES('{"signalId":"paper-trade"}')`);
  await db.execute(`INSERT INTO scanner_bridge_terminals VALUES('terminal','accepted')`);
  for (const [table, id] of [['scanner_decisions', 'decision'], ['scanner_executions', 'execution'], ['scanner_bridge_orders', 'bridge'], ['scanner_cooldown_receipts', 'cooldown'], ['position_cycle_candidates', 'candidate']]) {
    await db.execute({ sql: `INSERT INTO ${table} VALUES(?)`, args: [id] });
  }
  for (const [id, status, completed] of [['expired', 'resolved', now - 91 * day], ['unverified', 'unverified', now - 91 * day], ['invalid', 'invalid', now - 91 * day], ['pending', 'pending', null], ['newly-resolved', 'resolved', now - day], ['unknown', 'unexpected', now - 91 * day]]) {
    await db.execute({ sql: 'INSERT INTO scanner_forward_evaluations VALUES(?,?,?,?)', args: [id, now - 100 * day, status, completed] });
  }
  for (const [id, status, observation] of [['done', 'inserted', 'expired'], ['active', 'registered', 'expired'], ['unfinished-eval', 'inserted', 'pending']]) {
    await db.execute({ sql: 'INSERT INTO scanner_forward_capture_attempts VALUES(?,?,?,?,?)', args: [id, now - 100 * day, status, now - 91 * day, observation] });
  }
  await db.execute({ sql: 'INSERT INTO signal_reflections VALUES(?,?,?)', args: ['old', now - 100 * day, new Date(now - 91 * day).toISOString()] });
  await db.execute({ sql: 'INSERT INTO scanner_gate_shadow_outcomes VALUES(?,?,?,?)', args: [1, now - 100 * day, 'resolved', new Date(now - 91 * day).toISOString()] });
  await db.execute({ sql: 'INSERT INTO scanner_gate_shadow_outcomes VALUES(?,?,?,?)', args: [2, now - 100 * day, 'pending', null] });
  await db.execute({ sql: 'INSERT INTO scanner_gate_shadow_outcomes VALUES(?,?,?,?)', args: [3, now - 100 * day, 'unavailable', new Date(now - 91 * day).toISOString()] });
  const count = async (table: string) => Number((await db.execute(`SELECT COUNT(*) n FROM ${table}`)).rows[0].n);
  const preview = await cleanupRetainedData(db, config, { now });
  const scoped = await cleanupRetainedData(db, readRetentionConfig({
    DATA_RETENTION_TABLE_DAYS: '{"trading_signals":0,"regime_signals":7,"market_signals":120}',
  }), { now });
  assert(!scoped.tables.some(row => row.table === 'trading_signals'));
  assert.equal(scoped.tables.find(row => row.table === 'regime_signals')?.matchedCount, 3);
  assert.equal(scoped.tables.find(row => row.table === 'market_signals')?.matchedCount, 0);
  assert.equal(preview.dry, true);
  assert.equal(preview.deletedCount, 0);
  assert.equal(await count('trading_signals'), 5);
  const indexCount = Number((await db.execute("SELECT COUNT(*) n FROM sqlite_master WHERE type='index'")).rows[0].n);
  const unprepared = await cleanupRetainedData(db, config, { now, dry: false });
  assert.ok(unprepared.errors.some(e => e.message.includes('prepare-indexes')));
  assert.equal(unprepared.deletedCount, 0, 'automatic maintenance must not build unbounded indexes');
  assert.equal(Number((await db.execute("SELECT COUNT(*) n FROM sqlite_master WHERE type='index'")).rows[0].n), indexCount);
  await prepareRetentionIndexes(db);
  const result = await cleanupRetainedData(db, config, { now, dry: false });
  assert.equal(result.errors.length, 0, JSON.stringify(result.errors));
  assert.equal(await count('trading_signals'), 4);
  assert.equal(await count('regime_signals'), 4);
  assert.deepEqual((await db.execute('SELECT id FROM market_signals ORDER BY id')).rows.map(r => r.id), ['bridge', 'candidate', 'cooldown', 'decision', 'execution', 'paper', 'paper-trade', 'pending', 'terminal']);
  assert.deepEqual((await db.execute('SELECT id FROM scanner_forward_evaluations ORDER BY id')).rows.map(r => r.id), ['newly-resolved', 'pending', 'unknown']);
  assert.equal(await count('scanner_forward_capture_attempts'), 2);
  assert.equal(await count('scanner_gate_shadow_outcomes'), 1);
  assert.equal(await count('signal_reflections'), 0);
  for (const table of ['trades', 'positions', 'scanner_gate_events']) assert.equal(await count(table), 1);
  // More expired rows than a run's budget must not monopolize the writer.
  for (let i = 10; i < 20; i++) await db.execute({ sql: 'INSERT INTO trading_signals VALUES(?,?)', args: [i, old] });
  const bounded = await cleanupRetainedData(db, { ...config, batchSize: 2, maxBatches: 2 }, { now, dry: false });
  assert.equal(bounded.tables.find(t => t.table === 'trading_signals')?.deletedCount, 4);
  assert.equal(await count('trading_signals'), 10);
  const before = await count('trading_signals');
  await cleanupRetainedData(db, { ...config, enabled: false }, { now, dry: false });
  assert.equal(await count('trading_signals'), before);
  // A protected-table schema mismatch must fail closed for market signals.
  await db.execute('ALTER TABLE scanner_decisions RENAME COLUMN signal_id TO legacy_id');
  await db.execute({ sql: 'INSERT INTO market_signals VALUES(?,?,1)', args: ['fail-closed', now - 100 * day] });
  const failed = await cleanupRetainedData(db, config, { now, dry: false });
  assert.ok(failed.errors.some(e => e.table === 'market_signals'));
  assert.equal(Number((await db.execute("SELECT COUNT(*) n FROM market_signals WHERE id='fail-closed'")).rows[0].n), 1);
} finally { db.close(); }
const empty = createClient({ url: ':memory:' });
try {
  const result = await cleanupRetainedData(empty, config, { now, dry: false });
  assert.equal(result.deletedCount, 0);
  assert.equal(result.errors.length, 0);
} finally { empty.close(); }
const baseline = createClient({ url: ':memory:' });
try {
  await baseline.executeMultiple(CREATE_TABLES_SQL);
  await prepareRetentionIndexes(baseline);
  await prepareRetentionIndexes(baseline); // preparation must be idempotent on the actual schema
  const result = await cleanupRetainedData(baseline, config, { now, dry: false });
  assert.deepEqual(result.errors, []);
  await baseline.execute({ sql: 'INSERT INTO trading_signals(symbol,timestamp,price,ema_20,macd,rsi_7,rsi_14,volume) VALUES(?,?,?,?,?,?,?,?)', args: ['BTC', new Date(now - 20 * day).toISOString(), 1, 1, 1, 1, 1, 1] });
  await cleanupRetainedData(baseline, config, { now, dry: false });
  assert.equal(Number((await baseline.execute('SELECT COUNT(*) n FROM trading_signals')).rows[0].n), 1);
  await cleanupRetainedData(baseline, { ...config, processDays: 7 }, { now, dry: false });
  assert.equal(Number((await baseline.execute('SELECT COUNT(*) n FROM trading_signals')).rows[0].n), 0);
} finally { baseline.close(); }
const protectedBacklog = createClient({ url: ':memory:' });
try {
  await protectedBacklog.executeMultiple('CREATE TABLE market_signals(id TEXT PRIMARY KEY, timestamp INTEGER, processed INTEGER); CREATE TABLE scanner_decisions(signal_id TEXT);');
  for (let i = 0; i < 8; i++) {
    await protectedBacklog.execute({ sql: 'INSERT INTO market_signals VALUES(?,?,1)', args: [String(i), now - 31 * day] });
    if (i < 6) await protectedBacklog.execute({ sql: 'INSERT INTO scanner_decisions VALUES(?)', args: [String(i)] });
  }
  await prepareRetentionIndexes(protectedBacklog);
  const limits = { ...config, batchSize: 2, maxBatches: 2 };
  assert.equal((await cleanupRetainedData(protectedBacklog, limits, { now, dry: false })).deletedCount, 0, 'first run examines at most four protected candidates');
  assert.equal((await cleanupRetainedData(protectedBacklog, limits, { now, dry: false })).deletedCount, 2, 'cursor progresses past protected backlog next run');
} finally { protectedBacklog.close(); }
// Incremental vacuum must reclaim the full requested page batch and never leave a SQLITE_BUSY writer lock for concurrent clients.
{
  const vacDir = mkdtempSync(join(tmpdir(), 'data-retention-vac-'));
  const vacUrl = `file:${join(vacDir, 'vac.db').replaceAll('\\', '/')}`;
  const prevBusy = process.env.DATABASE_BUSY_RETRY_MS;
  process.env.DATABASE_BUSY_RETRY_MS = '800';
  const c1 = createRuntimeClient({ url: vacUrl });
  const c2 = createRuntimeClient({ url: vacUrl });
  try {
    await c1.executeMultiple('PRAGMA auto_vacuum=INCREMENTAL; PRAGMA journal_mode=WAL; CREATE TABLE t(id INTEGER PRIMARY KEY, v TEXT);');
    for (let i = 0; i < 120; i++) await c1.execute({ sql: 'INSERT INTO t(v) VALUES(?)', args: ['x'.repeat(4000)] });
    await c1.execute('DELETE FROM t WHERE id <= 100');
    const vac = await reclaimIncrementalVacuumPages(c1, 64);
    assert.equal(vac.mode, 2);
    assert.equal(vac.reclaimedPages, 64, 'incremental_vacuum must reclaim all requested pages via native executeMultiple');
    const tx = await c2.transaction('write');
    try {
      await tx.execute({ sql: 'INSERT INTO t(v) VALUES(?)', args: ['concurrent-after-vacuum'] });
      await tx.commit();
    } finally {
      tx.close();
    }
  } finally {
    if (prevBusy === undefined) delete process.env.DATABASE_BUSY_RETRY_MS;
    else process.env.DATABASE_BUSY_RETRY_MS = prevBusy;
    c1.close();
    c2.close();
  }
}
console.log('PASS data retention: boundaries, protected ledgers, evaluation state, preview, budgets, legacy fail-closed, incremental_vacuum concurrency');
