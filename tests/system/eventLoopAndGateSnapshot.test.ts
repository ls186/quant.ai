import assert from 'node:assert/strict';
import {createClient} from '@libsql/client';
import {EventLoopWindow} from '../../src/utils/processHealth';
import {buildOperationalDiagnostics} from '../../src/services/operationalDiagnostics';

const loop = new EventLoopWindow(0);
const diagnostics = (t: number, pendingOrders = 0) => buildOperationalDiagnostics({
  safety: {runtimeLoad: {process: {eventLoopDelay: loop.snapshot(t)}}}, pendingOrders,
});
const status = (t: number) => diagnostics(t).checks.find(c => c.id === 'event_loop_health')?.status;
assert.equal(status(0), 'unknown');
for (let i = 1; i <= 5000; i++) loop.tick(i * 20);
assert.equal(status(100000), 'ok');
assert.equal(status(103200), 'blocked');
const peak = 105918.16;
loop.tick(peak, 10000);
assert.equal(status(peak), 'blocked');
assert.equal(diagnostics(peak).telemetry.elMaxMs, 5918.16);
assert.equal(diagnostics(peak).telemetry.elP95Ms, 20);
for (let i = 1; i < 3000; i++) loop.tick(peak + i * 20);
assert.equal(status(peak + 59999), 'blocked');
loop.tick(peak + 60001);
assert.equal(status(peak + 60001), 'ok');
const recovered = diagnostics(peak + 60001, 1);
assert.equal(recovered.telemetry.elLifetimeMaxMs, 5918.16);
assert.equal(recovered.telemetry.elLifetimePeakAt, new Date(10000).toISOString());
assert.equal(recovered.checks.find(c => c.id === 'pending_orders')?.status, 'blocked');
assert.equal(recovered.executionAuthorized, false);
loop.tick(peak + 61501);
assert.equal(status(peak + 61501), 'warning');

process.env.DATABASE_URL = 'file::memory:';
const {readScannerGateSnapshot} = await import('../../src/scanner/utils/gateEvents');
const db = createClient({url: 'file::memory:'});
try {
  await db.executeMultiple(`
    CREATE TABLE scanner_gate_events(id INTEGER PRIMARY KEY, created_at TEXT, signal_id TEXT,
      symbol TEXT, gate_id TEXT, reason_code TEXT, action TEXT, stage TEXT, risk_families TEXT);
    WITH RECURSIVE seq(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM seq WHERE x<800)
    INSERT INTO scanner_gate_events SELECT x,
      CASE x%6 WHEN 0 THEN '2026-12-19T08:00:00+08:00' WHEN 1 THEN '2026-12-19T01:00:00Z'
      WHEN 2 THEN '2026-12-20T00:00:00Z' WHEN 3 THEN '2026-12-18T23:59:59Z'
      ELSE '2026-12-19T00:00:00Z' END, CAST(x AS TEXT), 'BTCUSDT', 'ignored',
      'below_bridge_min_grade', 'pass', 'pipeline', '[]' FROM seq;`);
  const window = {since: '2026-12-19T00:00:00Z', until: '2026-12-20T00:00:00Z'};
  await db.executeMultiple(`
    ALTER TABLE scanner_gate_events ADD COLUMN original_grade;
    ALTER TABLE scanner_gate_events ADD COLUMN effective_grade;
    ALTER TABLE scanner_gate_events ADD COLUMN side;
    ALTER TABLE scanner_gate_events ADD COLUMN score;
    ALTER TABLE scanner_gate_events ADD COLUMN metadata_json;
  `);
  const reference = await readScannerGateSnapshot(window, db);
  assert.equal(reference.events.length, 533);
  await db.execute('CREATE INDEX idx_retention_scanner_gate_events ON scanner_gate_events(julianday(created_at))');
  const indexed = await readScannerGateSnapshot(window, db);
  assert.deepEqual(indexed.events, reference.events);
  assert.deepEqual({...indexed.stats(undefined, 20), generatedAt: ''}, {...reference.stats(undefined, 20), generatedAt: ''});
  await db.execute(`UPDATE scanner_gate_events SET stage='aggregator', metadata_json='{"payload":123}'`);
  const compact = await readScannerGateSnapshot(window,db,true);
  const first = compact.stats(undefined,1).recent[0];
  assert.deepEqual(first.metadata,{});
  await compact.hydrate([first.metadata]);
  assert.deepEqual(first.metadata,{payload:123});
  assert.deepEqual(compact.events[1].metadata,{});
  await compact.hydrate(compact.events.map(e=>e.metadata));
  assert.deepEqual(compact.events,(await readScannerGateSnapshot(window, db)).events);
  assert.equal((await readScannerGateSnapshot({...window, symbol: 'ETH'}, db)).events.length, 0);
  const {retainedGateSummary} = await import('../../src/scanner/utils/reportGates');
  const current = await retainedGateSummary(db, window.since, window.until, 1);
  assert.equal(current.total, 533);
  assert.equal(current.byReason[0].action,'block');
  await db.executeMultiple(`
    CREATE TABLE scanner_report_gates(id INTEGER PRIMARY KEY,created_at TEXT,gate_id TEXT,action TEXT,reason_code TEXT);
    INSERT INTO scanner_report_gates VALUES
      (801,'2026-12-19T08:00:00+08:00','aggregation_terminal','pass','aggregation_emitted'),
      (802,'2026-12-19T09:00:00+08:00','aggregation_terminal','block','aggregation_reject'),
      (803,'2026-12-20T08:00:00+08:00','aggregation_terminal','block','aggregation_reject');
    UPDATE scanner_gate_events SET gate_id='aggregation_terminal', reason_code='aggregation_emitted' WHERE id=1;
  `);
  const summary = await retainedGateSummary(db, window.since, window.until, 1);
  assert.equal(summary.total, 535);
  assert.equal(summary.aggregationTerminals, 3);
  assert.equal(summary.aggregationEmitted, 2);
  assert.deepEqual(summary.byReason,[{reasonCode:'below_bridge_min_grade',action:'block',count:532}]);
} finally { db.close(); }
console.log('PASS rolling event loop alerts and indexed scanner snapshot parity');
