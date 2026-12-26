import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { createClient } from '@libsql/client';
import { createDataRetentionScheduler } from '../../src/scheduler/dataRetentionScheduler';
import { prepareRetentionIndexes } from '../../src/database/dataRetention';
import { shouldRecordPeriodicPaperObservation } from '../../src/quant/paperAccountMonitor';
import { initQuantStorage } from '../../src/quant/storage';
import { compactGateMetadataForStorage } from '../../src/scanner/utils/gateEvents';
import { quantSimulationSource } from '../../src/quant/simulationExecution';
import { paperAccountHash } from '../../src/quant/paperAccountValuation';

const db = createClient({ url: ':memory:' });
const messages: string[] = [];
const logger = { info: (m: string) => { messages.push(m); }, warn: (m: string) => { messages.push(m); } };
try {
  await db.execute('CREATE TABLE trading_signals(id INTEGER PRIMARY KEY, timestamp TEXT)');
  await db.execute("INSERT INTO trading_signals VALUES(1,'2000-01-01')");
  await prepareRetentionIndexes(db);
  let queries = 0;
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const blockedDb = { execute: async (...args: Parameters<typeof db.execute>) => { queries++; await gate; return db.execute(...args); } };
  const scheduler = createDataRetentionScheduler(blockedDb, { logger, env: {}, initialDelayMs: 60_000 });
  const running = scheduler.runOnce();
  await delay(1);
  await scheduler.runOnce();
  assert.equal(queries, 1, 'overlapping run must skip before querying');
  const stopped = scheduler.stop();
  release();
  await stopped;
  await running;
  assert.equal(Number((await db.execute('SELECT COUNT(*) n FROM trading_signals')).rows[0].n), 1, 'stop cancels remaining batches');
  const automatic = createDataRetentionScheduler(db, { logger, env: {}, initialDelayMs: 5, intervalMs: 10 });
  automatic.start();
  automatic.start();
  const deadline = Date.now() + 3000;
  while (Number((await db.execute('SELECT COUNT(*) n FROM trading_signals')).rows[0].n) && Date.now() < deadline) await delay(10);
  await automatic.stop();
  assert.equal(Number((await db.execute('SELECT COUNT(*) n FROM trading_signals')).rows[0].n), 0, 'scheduled cleanup deletes expired data');
  await db.execute("INSERT INTO trading_signals VALUES(2,'2000-01-01')");
  await delay(30);
  assert.equal(Number((await db.execute('SELECT COUNT(*) n FROM trading_signals')).rows[0].n), 1, 'no cleanup after stop');
  const invalid = createDataRetentionScheduler(db, { logger, env: { DATA_RETENTION_PROCESS_DAYS: '0' } });
  await invalid.runOnce();
  assert.ok(messages.some(m => m.includes('DATA_RETENTION_PROCESS_DAYS')));
  assert.equal(Number((await db.execute('SELECT COUNT(*) n FROM trading_signals')).rows[0].n), 1);
  const broken = createDataRetentionScheduler({ execute: async () => { throw new Error('database unavailable'); } }, { logger, env: {} });
  await broken.runOnce();
  assert.ok(messages.some(m => m.includes('database unavailable')));

  // Batch 1 storage leak regressions:
  // 1) Paper account monitor must NOT append every 5s when flat even if execution='paper'.
  await db.execute('CREATE TABLE IF NOT EXISTS system_config (key TEXT PRIMARY KEY, value TEXT)');
  await initQuantStorage(db);
  const simSource = quantSimulationSource();
  const initialEquity = Number(process.env.QUANT_PAPER_INITIAL_EQUITY ?? process.env.INITIAL_BALANCE ?? 1000);
  const policy = { stopLossEquity: 50, maxLossUsdt: 0, takeProfitEquity: 20000, drawdownPercent: 20 };
  const nowMs = Date.now();
  assert.equal(await shouldRecordPeriodicPaperObservation(db, nowMs, 60_000, 'paper'), true, 'first snapshot always recorded');
  await db.execute({
    sql: 'INSERT INTO quant_paper_account_observations(source,revision,observed_at,payload) VALUES(?,1,?,?)',
    args: [simSource, nowMs, JSON.stringify({ initialEquity, policy, policyHash: paperAccountHash(policy) })],
  });
  assert.equal(
    await shouldRecordPeriodicPaperObservation(db, nowMs + 5_000, 3_600_000, 'paper'),
    false,
    'flat paper account must skip 5s writes within idle heartbeat window',
  );
  assert.equal(
    await shouldRecordPeriodicPaperObservation(db, nowMs + 3_600_000, 3_600_000, 'paper'),
    true,
    'flat paper account records once idle heartbeat elapses',
  );

  // 2) compactGateMetadataForStorage shrinks verbose evidence.filters and not_evaluated stages while keeping rejected stages.
  const compactedEvidence = compactGateMetadataForStorage({
    stage: 'pipeline',
    gateId: 'candidate_evidence',
    action: 'pass',
    reasonCode: 'structure_found',
    symbol: 'BTC',
    metadata: {
      evidence: {
        protocol: 1,
        scanId: 'scan-1',
        candidateId: 'cand-1',
        ruleVersion: 'v1',
        observedAt: nowMs,
        source: { exchange: 'binance', environment: 'live', market: 'linear_perpetual' },
        filters: { momentum_surge: { status: 'reject', reason: 'very long verbose reason '.repeat(40) } },
      },
      aggregationEvidence: {
        protocol: 1,
        scope: 'aggregator_only',
        outcome: 'reject',
        stages: {
          direction: { status: 'reject', reason: 'structure_unconfirmed' },
          dependencies: { status: 'not_evaluated' },
          scoring: { status: 'not_evaluated' },
        },
      },
    },
  } as any);
  assert.equal((compactedEvidence as any)?.evidence?.filters, undefined, 'verbose evidence.filters stripped for storage');
  assert.equal((compactedEvidence as any)?.evidence?.candidateId, 'cand-1', 'evidence.candidateId preserved');
  assert.deepEqual((compactedEvidence as any)?.aggregationEvidence?.stages, {
    direction: { status: 'reject', reason: 'structure_unconfirmed' },
  }, 'only evaluated aggregation stages retained');
} finally { db.close(); }
console.log('PASS retention scheduler: automatic run, overlap, cancellation, stop, configuration and database errors');
