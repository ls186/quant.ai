import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { createClient } from '../../src/database/runtimeClient';
import {
  cleanupRetainedData,
  prepareRetentionIndexes,
  readRetentionConfig,
  getReportGateRetentionStats as stats,
} from '../../src/database/dataRetention';
import { createDataRetentionScheduler } from '../../src/scheduler/dataRetentionScheduler';

const mode = process.argv[2];
if (!mode) {
  const dir = mkdtempSync(join(tmpdir(), 'gate-recovery-'));
  const args = (stage: string) => [
    '--import',
    import.meta.resolve('tsx'),
    fileURLToPath(import.meta.url),
    stage,
  ];
  const options = {
    cwd: dir,
    stdio: 'inherit' as const,
    env: { ...process.env, DATABASE_URL: 'file:fixture.db', GATE_TEST_ROOT: dir },
  };
  const child = (stage: string) => execFileSync(process.execPath, args(stage), options);
  const concurrent = (stage: string) =>
    new Promise<void>((resolve, reject) => {
      const worker = spawn(process.execPath, args(stage), options);
      worker.once('error', reject);
      worker.once('exit', (code) => (code === 0 ? resolve() : reject(new Error(stage + ' exit ' + code))));
    });
  try {
    child('first');
    child('restart');
    child('finish');
    copyFileSync(join(dir, 'backup.db'), join(dir, 'restored.db'));
    child('verify');
    child('configuration');
    await Promise.allSettled([concurrent('raceA'), concurrent('raceB')]).then((results) => {
      for (const result of results) if (result.status === 'rejected') throw result.reason;
    });
    child('raceCheck');
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 4 });
  }
} else {
  assert.equal(process.env.GATE_TEST_ROOT, process.cwd());
  const db = createClient({
    url: mode === 'verify' || mode.startsWith('race') ? 'file:restored.db' : 'file:fixture.db',
  });
  const val = async (sql: string) => (await db.execute(sql)).rows[0][0];
  const run = () => cleanupRetainedData(db, readRetentionConfig({}), { dry: false, reportOnly: true });
  const totals = async () =>
    (
      await db.execute(`SELECT (SELECT count(*) FROM scanner_report_gates) details,
    (SELECT coalesce(sum(n),0) FROM report_gate_daily) daily,(SELECT sum(n) FROM report_gate_budget) budget,
    (SELECT rev FROM report_gate_cursor) rev`)
    ).rows[0];
  try {
    if (mode === 'first') {
      await db.execute('PRAGMA journal_mode=WAL');
      await db.executeMultiple(`
        CREATE TABLE scanner_report_gates(id INTEGER PRIMARY KEY,created_at TEXT,gate_id TEXT DEFAULT 'grade',
          action TEXT DEFAULT 'block',reason_code TEXT DEFAULT 'low',signal_id TEXT,symbol TEXT,metadata_json TEXT);
        CREATE TABLE scanner_bridge_orders(signal_id TEXT PRIMARY KEY);
        INSERT INTO scanner_bridge_orders VALUES('hold');
        CREATE TABLE system_config(key TEXT PRIMARY KEY,value TEXT);
        CREATE TABLE trading_signals(id INTEGER PRIMARY KEY,timestamp TEXT);
        WITH RECURSIVE seq(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM seq WHERE i<1000000)
          INSERT INTO scanner_report_gates(id,created_at,signal_id)
          SELECT i,'2000-01-01',CASE WHEN i<=30000 THEN 'hold' END FROM seq;
      `);
      await prepareRetentionIndexes(db);
    }
    if (['first', 'restart', 'finish'].includes(mode)) {
      // Use the actual timer callbacks and shorten only the wall-clock wait between passes.
      let fullRuns = 0;
      const messages: string[] = [];
      const scheduler = createDataRetentionScheduler(db, {
        initialDelayMs: 1,
        reportIntervalMs: 1,
        env: {},
        logger: {
          info() {
            fullRuns++;
          },
          warn(s) {
            messages.push(s);
          },
        },
      });
      const target = mode === 'first' ? 110 : mode === 'restart' ? 220 : 340;
      const begin = performance.now();
      let inserted = false;
      scheduler.start();
      try {
        while (performance.now() - begin < 60000) {
          await delay(10);
          if (!stats(db)) continue;
          if (!inserted) {
            await db.execute("INSERT INTO trading_signals VALUES(1,'2000-01-01')");
            inserted = true;
          }
          if (
            Number(await val('SELECT rev FROM report_gate_cursor')) >= target ||
            Number(await val('SELECT sum(n) FROM report_gate_budget')) === 10000
          )
            break;
        }
      } finally {
        await scheduler.stop();
      }
      assert.ok(inserted);
      assert.ok(fullRuns >= 1);
      assert.equal(await val('SELECT count(*) FROM trading_signals'), 1);
      assert.equal(
        messages.filter((s) => s.includes('report') || s.includes('scanner_report_gates')).length,
        0,
        messages.join('\n'),
      );
      const result = await totals();
      console.log({ mode, ...result, elapsed: Math.round(performance.now() - begin) });
      assert.ok(Number(result.rev) >= target || result.budget === 10000);
      assert.equal(result.daily, result.budget);
      assert.equal(Number(result.details) + Number(result.daily), 1000000);
      assert.equal(await val('SELECT count(*) FROM scanner_report_gates WHERE id<=30000'), 30000);
      if (mode !== 'finish') assert.equal(result.daily, 0);
      else {
        assert.ok(Number(result.daily) > 6000 && Number(result.daily) <= 10000);
        await db.execute(
          "INSERT INTO system_config VALUES('startup:DATA_RETENTION_ENABLED','false'),('runtime:DATA_RETENTION_ENABLED','false')",
        );
        await db.execute(
          'CREATE TABLE expected AS SELECT (SELECT count(*) FROM scanner_report_gates) details,(SELECT coalesce(sum(n),0) FROM report_gate_daily) daily,(SELECT sum(n) FROM report_gate_budget) budget,(SELECT rev FROM report_gate_cursor) rev',
        );
        await db.execute("VACUUM INTO 'backup.db'");
        await db.executeMultiple(`DELETE FROM scanner_report_gates WHERE id>2;
          DELETE FROM report_gate_budget; DELETE FROM report_gate_daily;
          DELETE FROM scanner_bridge_orders;`);
        // End-of-range wraps, then previously protected rows become eligible.
        assert.ok(Number(await val('SELECT last_id FROM report_gate_cursor')) > 30000);
        await run();
        assert.equal(await val('SELECT last_id FROM report_gate_cursor'), null);
        await run();
        assert.equal(await val('SELECT count(*) FROM scanner_report_gates'), 0);
      }
    }
    if (mode === 'verify') {
      assert.equal(await val('PRAGMA integrity_check'), 'ok');
      assert.equal(
        await val("SELECT value FROM system_config WHERE key='runtime:DATA_RETENTION_ENABLED'"),
        'false',
      );
      const restored = await totals();
      assert.deepEqual(restored, (await db.execute('SELECT * FROM expected')).rows[0]);
      assert.equal(await val("SELECT count(*) FROM scanner_report_gates WHERE signal_id='hold'"), 30000);
      console.log('restored', restored);
      // Re-enable only this isolated copy under the new code, then race two fresh processes.
      await db.execute('DELETE FROM system_config');
    }
    if (mode === 'raceA' || mode === 'raceB') {
      for (let i = 0; i < 30; i++) {
        const res = await cleanupRetainedData(db, readRetentionConfig({}), { dry: false, reportOnly: true });
        assert.deepEqual(res.errors, []);
        if (Number(await val('SELECT sum(n) FROM report_gate_budget')) >= 10000) break;
      }
      console.log(mode, stats()?.totalDeleted);
    }
    if (mode === 'raceCheck') {
      const after = await totals();
      assert.equal(after.daily, 10000);
      assert.equal(after.budget, 10000);
      assert.equal(after.details, 990000);
      assert.equal((await run()).deletedCount, 0);
      assert.equal(await val('SELECT count(*) FROM trading_signals'), 1);
      assert.equal(await val('PRAGMA quick_check'), 'ok');
    }
    if (mode === 'configuration') {
      await db.execute('DELETE FROM system_config');
      const { recordScannerGateEvent } = await import('../../src/scanner/utils/gateEvents');
      const real = Date.now;
      let at = real();
      const tick = async () => {
        at += 301000;
        Date.now = () => at;
        try {
          await recordScannerGateEvent({
            stage: 'aggregator',
            gateId: 'grade',
            action: 'block',
            reasonCode: 'low',
            symbol: 'TEST',
          });
        } finally {
          Date.now = real;
        }
      };
      await db.execute(
        "INSERT INTO scanner_report_gates(id,created_at) VALUES(1000010,'2000-01-01'),(1000011,'2000-01-01')",
      );
      for (const raw of ['', 'bad', '0', '2.3']) {
        await db.execute({
          sql: "INSERT OR REPLACE INTO system_config VALUES('runtime:SCANNER_GATE_EVENT_RETENTION_ROWS',?)",
          args: [raw],
        });
        await tick();
        assert.equal(stats()?.failed, true);
        assert.equal(await val('SELECT count(*) FROM scanner_report_gates'), 2);
      }
      await db.execute('ALTER TABLE system_config RENAME TO unavailable_config');
      await tick();
      assert.equal(await val('SELECT count(*) FROM scanner_report_gates'), 2);
      await db.execute('CREATE TABLE system_config(key TEXT PRIMARY KEY,value TEXT)');
      process.env.SCANNER_GATE_EVENT_RETENTION_ROWS = '';
      await tick();
      assert.equal(await val('SELECT count(*) FROM scanner_report_gates'), 2);
      process.env.SCANNER_GATE_EVENT_RETENTION_ROWS = '20000';
      await tick();
      assert.equal(stats()?.deletedCount, 2);
      assert.equal(stats()?.eligibleRows, 0);
      assert.equal(await val('SELECT count(*) FROM scanner_report_gates'), 0);
    }
  } finally {
    db.close();
  }
}
