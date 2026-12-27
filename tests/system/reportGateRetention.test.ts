import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createClient } from '../../src/database/runtimeClient';
import {
  cleanupRetainedData,
  getReportGateRetentionStats,
  prepareRetentionIndexes,
  readRetentionConfig,
  trimGateDiagnostics,
} from '../../src/database/dataRetention';

// Windows keeps native SQLite handles alive through process exit.
if (process.argv[2] !== '--synthetic-child') {
  const dir = mkdtempSync(join(tmpdir(), 'report-retention-'));
  try {
    execFileSync(
      process.execPath,
      ['--import', import.meta.resolve('tsx'), fileURLToPath(import.meta.url), '--synthetic-child'],
      { cwd: dir, stdio: 'inherit', env: { ...process.env, DATABASE_URL: ':memory:' } },
    );
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 4 });
  }
} else {
  const url = 'file:synthetic-' + process.pid + '.db';
  const db = createClient({ url });
  const peer = createClient({ url });
  const day = 86400000,
    now = Date.now();
  const config = readRetentionConfig({});
  const run = (client = db, cfg = config) => cleanupRetainedData(client, cfg, { dry: false, now });
  const read = async (sql: string) => Number((await db.execute(sql)).rows[0][0]);
  const iso = (age: number) => new Date(now - age).toISOString();
  try {
    await db.execute('PRAGMA journal_mode=WAL');
    await db.executeMultiple(`
    CREATE TABLE scanner_report_gates(id INTEGER PRIMARY KEY,created_at TEXT,gate_id TEXT DEFAULT 'grade',
      action TEXT DEFAULT 'block',reason_code TEXT DEFAULT 'low',signal_id TEXT);
    CREATE TABLE scanner_gate_shadow_outcomes(gate_event_id INTEGER PRIMARY KEY,resolved_at TEXT,outcome_status TEXT);
    CREATE TABLE scanner_bridge_orders(signal_id TEXT PRIMARY KEY);
    INSERT INTO scanner_bridge_orders VALUES('protected');
    INSERT INTO scanner_gate_shadow_outcomes VALUES(1,NULL,'pending');
    INSERT INTO scanner_report_gates(id,created_at,signal_id) VALUES
      (1,'2000-01-01',NULL),(2,'2001-01-01','protected'),(3,'broken',NULL),
      (4,'${iso(7 * day + 1800000)}',NULL),(5,'${iso(8 * day)}',NULL),(6,'${iso(9 * day)}',NULL);
    CREATE TABLE unrelated_log(id INTEGER PRIMARY KEY);
  `);
    await prepareRetentionIndexes(db);
    assert.equal(getReportGateRetentionStats(), null);
    assert.throws(() =>
      readRetentionConfig({
        DATA_RETENTION_TABLE_DAYS: '{"scanner_report_gates":0,"scanner_report_gates":8}',
      }),
    );
    await cleanupRetainedData(db, config, { dry: false, now: Date.UTC(1999, 0, 1) });
    assert.equal(getReportGateRetentionStats()?.backlogRows, 0);
    await run(db, readRetentionConfig({ DATA_RETENTION_GATE_DAYS: '3650' }));
    assert.equal(getReportGateRetentionStats()?.backlogRows, 2);
    assert.equal(getReportGateRetentionStats()?.eligibleRows, 0);
    for (const bad of ['NaN', '-1', '1.1', '1e1', ' ', '0x10'])
      assert.throws(() => readRetentionConfig({ DATA_RETENTION_GATE_DAYS: bad }));
    for (const env of [
      { DATA_RETENTION_ENABLED: 'false' },
      { DATA_RETENTION_GATE_DAYS: '0' },
      { DATA_RETENTION_TABLE_DAYS: '{"scanner_report_gates":0}' },
      { DATA_RETENTION_GATE_DAYS: '14' },
      { DATA_RETENTION_TABLE_DAYS: '{"scanner_report_gates":12}' },
    ]) {
      const cfg = readRetentionConfig(env);
      await trimGateDiagnostics(db, 1, cfg);
      assert.equal((await run(db, cfg)).deletedCount, 0);
      assert.equal(await read('SELECT count(*) FROM scanner_report_gates'), 6);
    }
    await db.executeMultiple(
      'DROP INDEX idx_retention_scanner_report_gates; CREATE INDEX idx_retention_scanner_report_gates ON scanner_report_gates(created_at);',
    );
    await assert.rejects(trimGateDiagnostics(db, 1, config), /incompatible/);
    assert.equal(await read('SELECT count(*) FROM scanner_report_gates'), 6);
    await db.execute('DROP INDEX idx_retention_scanner_report_gates');
    await prepareRetentionIndexes(db);
    await run(db, readRetentionConfig({ DATA_RETENTION_GATE_DAYS: '3650' }));
    assert.equal(getReportGateRetentionStats()?.failed, false);
    await db.execute('DROP INDEX idx_retention_scanner_report_gates');
    const totalBefore = getReportGateRetentionStats()?.totalDeleted;
    const missing = await run();
    assert.match(missing.errors[0].message, /Missing retention index idx_retention_scanner_report_gates/);
    const failed = getReportGateRetentionStats()!;
    assert.equal(failed.failed, true);
    assert.equal(failed.eligibleRows, null);
    assert.equal(failed.backlogRows, null);
    assert.equal(failed.totalDeleted, totalBefore);
    assert.equal(failed.lastFailureAt, failed.updatedAt);
    await prepareRetentionIndexes(db);
    assert.equal((await cleanupRetainedData(db, config, { now })).tables[0].matchedCount, 1);
    assert.equal((await run(db, readRetentionConfig({ DATA_RETENTION_GATE_DAYS: '1' }))).deletedCount, 1);
    assert.equal(getReportGateRetentionStats()?.lastFailureAt, failed.updatedAt);
    assert.equal(getReportGateRetentionStats()?.failed, false);
    assert.equal(getReportGateRetentionStats()?.eligibleRows, 0);
    assert.equal(await read('SELECT count(*) FROM scanner_report_gates WHERE id<=5'), 5);
    await db.executeMultiple(`
    WITH RECURSIVE seq(i) AS (VALUES(10) UNION ALL SELECT i+1 FROM seq WHERE i<1000009)
      INSERT INTO scanner_report_gates(id,created_at) SELECT i,'2002-01-01T08:00:00+08:00' FROM seq;
    CREATE TRIGGER sabotage BEFORE DELETE ON scanner_report_gates BEGIN SELECT RAISE(ABORT,'fault'); END;
  `);
    const plan = (
      await db.execute(`EXPLAIN QUERY PLAN SELECT id,julianday(created_at) FROM scanner_report_gates
    WHERE julianday(created_at)>0 AND julianday(created_at)<2460000 ORDER BY julianday(created_at),id LIMIT 500`)
    ).rows;
    assert.match(JSON.stringify(plan), /SEARCH .*idx_retention_scanner_report_gates/);
    assert.doesNotMatch(JSON.stringify(plan), /TEMP B-TREE/);
    const count = () => read('SELECT sum(n) FROM report_gate_daily');
    const baseline = await count();
    assert.match((await run()).errors[0].message, /fault/);
    assert.equal(await count(), baseline);
    assert.equal(await read('SELECT sum(n) FROM report_gate_budget'), baseline);
    assert.equal(getReportGateRetentionStats(db)?.failed, true);
    assert.equal(getReportGateRetentionStats()?.backlogRows, null);
    await db.execute('DROP TRIGGER sabotage');
    // Use a single write-path pass, then the scheduler and another independent client.
    const large = { ...config, batchSize: 5000, maxBatches: 100 };
    await trimGateDiagnostics(peer, 1, large);
    assert.ok(getReportGateRetentionStats(peer)!.deletedCount <= 500);
    let writes = 0;
    const start = performance.now();
    for (let i = 0; i < 10 && (await count()) < 10000; i++) {
      const [result] = await Promise.all([
        run(db, large),
        (async () => {
          await peer.execute('SELECT id FROM scanner_report_gates ORDER BY id LIMIT 1');
          await peer.execute('INSERT INTO unrelated_log DEFAULT VALUES');
          writes++;
        })(),
      ]);
      assert.deepEqual(result.errors, []);
    }
    assert.equal(await count(), 10000);
    assert.equal(await read('SELECT sum(n) FROM report_gate_budget'), 10000);
    assert.equal(await read('SELECT count(*) FROM scanner_report_gates'), 1000006 - 10000);
    assert.equal((await run(peer, large)).deletedCount, 0);
    assert.equal(getReportGateRetentionStats()?.backlogRows, 501);
    assert.equal(getReportGateRetentionStats()?.eligibleRows, 499);
    assert.equal(getReportGateRetentionStats()?.totalDeleted, 10000);
    await db.execute(`WITH RECURSIVE seq(i) AS (VALUES(-501) UNION ALL SELECT i+1 FROM seq WHERE i<-1)
      INSERT INTO scanner_report_gates(id,created_at,signal_id) SELECT i,'1999-01-01','protected' FROM seq`);
    await run(peer, large);
    assert.equal(getReportGateRetentionStats()?.backlogRows, 501);
    assert.equal(getReportGateRetentionStats()?.eligibleRows, null);
    assert.equal(await read('SELECT count(*) FROM unrelated_log'), writes);
    await db.execute('UPDATE report_gate_budget SET bucket=bucket-61');
    assert.ok((await run(peer)).deletedCount > 0);
    let progress = 0;
    for (let i = 0; i < 5 && !progress; i++) progress += (await run(peer, large)).deletedCount;
    assert.ok(progress > 0);
    assert.equal(await read('SELECT count(*) FROM scanner_report_gates WHERE id<0'), 501);
    assert.equal(getReportGateRetentionStats()?.eligibleRows, null);
    assert.equal((await db.execute('PRAGMA quick_check')).rows[0][0], 'ok');
    console.log({
      plan: plan.map((r) => r.detail),
      writes,
      elapsedMs: Math.round(performance.now() - start),
      stats: getReportGateRetentionStats(peer),
    });
  } finally {
    peer.close();
    db.close();
  }
}
