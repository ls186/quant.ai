import { trimGateDiagnostics } from "../../src/database/dataRetention";
import { gradeFunnel } from "../../src/scanner/utils/gradeFunnel";
import assert from "node:assert/strict";
import { createClient } from "@libsql/client";
import { readForwardResearch } from "../../src/scanner/utils/forwardResearch";

const db = createClient({url:":memory:"});
const from = Date.parse("2026-12-21T10:00:00+08:00");
const to = from + 3600000;
try {
  assert.equal(await readForwardResearch(db,from,to), null);
  await db.executeMultiple(`
    CREATE TABLE scanner_gate_events(id,stage,action,reason_code,side,metadata_json,created_at);
    CREATE TABLE scanner_gate_shadow_outcomes(gate_event_id,reference_at,horizon_ms,outcome_status,outcome_return_pct);
    INSERT INTO scanner_gate_events VALUES
      (1,'aggregator','block','below_aggregator_min_grade','long','{"gateShadow":{"scoreReachability":{"mode":"layered","marketCapFactor":0.75,"reachable":false,"ceiling":75,"threshold":80}}}','2026-12-21T10:00:00+08:00'),
      (2,'aggregator','block','opposing_direction_evidence','long','{}','2026-12-21T10:01:00+08:00'),
      (3,'aggregator','block','aggregation_reject',NULL,NULL,'2026-12-21T10:00:00+08:00'),
      (4,'aggregator','pass','aggregation_emitted',NULL,NULL,'2026-12-21T10:00:00+08:00'),
      (5,'aggregator','pass','signal_emitted','long','{}','2026-12-21T11:00:00+08:00');
    ALTER TABLE scanner_gate_events ADD COLUMN gate_id TEXT;
    UPDATE scanner_gate_events SET gate_id='aggregation_terminal' WHERE id IN (3,4);
    INSERT INTO scanner_gate_shadow_outcomes VALUES
      (1,${from},1800000,'resolved',1.3),(2,${from+60000},1800000,'resolved',-10),
      (2,${from+60000},1800000,'pending',NULL),(1,${to},1800000,'resolved',10);
    ALTER TABLE scanner_gate_shadow_outcomes ADD COLUMN gate_id TEXT;
    ALTER TABLE scanner_gate_shadow_outcomes ADD COLUMN id;
    ALTER TABLE scanner_gate_shadow_outcomes ADD COLUMN symbol DEFAULT 'ETH';
    ALTER TABLE scanner_gate_shadow_outcomes ADD COLUMN side DEFAULT 'long';
    ALTER TABLE scanner_gate_shadow_outcomes ADD COLUMN grade DEFAULT 'B';
    ALTER TABLE scanner_gate_shadow_outcomes ADD COLUMN score DEFAULT 69;
    ALTER TABLE scanner_gate_shadow_outcomes ADD COLUMN reference_price DEFAULT 100;
    ALTER TABLE scanner_gate_shadow_outcomes ADD COLUMN outcome_evidence DEFAULT '{"outcomePrice":101.3}';
    ALTER TABLE scanner_gate_shadow_outcomes ADD COLUMN protocol_json DEFAULT '{"source":{"exchange":"test"},"targetAt":${from+1800000}}';
    ALTER TABLE scanner_gate_shadow_outcomes ADD COLUMN shadow_rules_json DEFAULT '{"directionV2":{"eligible":true,"direction":"short"}}';
    UPDATE scanner_gate_shadow_outcomes SET side='short' WHERE outcome_status='pending';`);
  const report = await readForwardResearch(db,from,to);
  assert.equal(report?.events.length,2);
  assert.equal(report.terminal.length,2);
  assert.equal(report.events.find(r=>r.reason_code==='below_aggregator_min_grade')?.unreachable,1);
  assert.equal(report.events.find(r=>r.reason_code==='below_aggregator_min_grade')?.reachable,0);
  assert.deepEqual({...report.samples},{total:3,settled:2,pending:1,ambiguous:2,measured:1,meanReturn:1.3});
  const original = process.env.SCANNER_FORWARD_COST_MODEL_JSON;
  try {
    process.env.SCANNER_FORWARD_COST_MODEL_JSON = JSON.stringify({assumption:"test",notionalUsdt:100,
      feeBpsPerSide:4,slippageBpsPerSide:2,spreadBps:10,fundingCostBps:1,modelCostUsdt:0});
    await db.execute(`INSERT INTO scanner_gate_shadow_outcomes(gate_event_id,reference_at,horizon_ms,outcome_status,outcome_return_pct)
      VALUES (1,${from+300000},1800000,'resolved',-20)`);
    const rows = (await readForwardResearch(db,from,to))!.comparison;
    for (const key of ["B","unscaled"]) {
      const row = rows.find(r=>r.key===key)!;
      assert.equal(row.excluded,1);
      assert.equal(row.gross,1.3);
      assert.ok(row.net && row.net<1.3 && row.net>1);
    }
    const v2 = rows.find(r=>r.key==="v2")!;
    assert.equal(v2.windows,1);
    assert.equal(v2.gross,null);
  } finally {
    if (original === undefined) delete process.env.SCANNER_FORWARD_COST_MODEL_JSON;
    else process.env.SCANNER_FORWARD_COST_MODEL_JSON = original;
  }
  const start = Date.now()-3600000;
  await db.executeMultiple(`
    DELETE FROM scanner_gate_shadow_outcomes;
    DELETE FROM scanner_gate_events;
    ALTER TABLE scanner_gate_events ADD COLUMN symbol DEFAULT 'ETH';
    ALTER TABLE scanner_gate_events ADD COLUMN signal_id;
    INSERT INTO scanner_gate_events(id,stage,gate_id,action,reason_code,metadata_json,created_at) VALUES
      (6,'aggregator','aggregation_terminal','block','aggregation_reject',
        '{"candidateEvidence":{"candidateId":"x","source":{"exchange":"test","environment":"demo","market":"crypto"}},"aggregationEvidence":{"protocol":1,"scope":"aggregator_only","outcome":"reject","stages":{"grade":{"status":"reject","reason":"low"}}},"extra":"discard"}','${new Date(start).toISOString()}'),
      (7,'aggregator','grade','block','below_grade','{"gateShadow":{"scoreReachability":{"reachable":false,"ceiling":79}}}','${new Date(start+1000).toISOString()}'),
      (8,'aggregator','aggregation_terminal','pass','aggregation_emitted',NULL,'${new Date(start+2000).toISOString()}');
  `);
  const snapshot = async () => [await gradeFunnel(db,start,start+3000),await readForwardResearch(db,start,start+3000)];
  const before = await snapshot();
  await trimGateDiagnostics(db,1);
  assert.equal((await db.execute("SELECT count(*) n FROM scanner_report_gates")).rows[0].n,2);
  assert.equal((await db.execute("SELECT count(*) n FROM scanner_gate_events WHERE id IN (6,7)")).rows[0].n,0);
  assert.deepEqual(await snapshot(),before);
  await db.executeMultiple(`
    CREATE TRIGGER fail_archive BEFORE INSERT ON scanner_report_gates BEGIN SELECT RAISE(ABORT,'archive failed'); END;
    INSERT INTO scanner_gate_events(id,stage,gate_id,action,reason_code,created_at)
      VALUES(9,'pipeline','test','pass','ok','${new Date(start+5000).toISOString()}');
  `);
  await assert.rejects(trimGateDiagnostics(db,1),/archive failed/);
  assert.equal((await db.execute("SELECT count(*) n FROM scanner_gate_events WHERE id=8")).rows[0].n,1);
  await db.execute("DROP TRIGGER fail_archive");
  await trimGateDiagnostics(db,1);
  assert.deepEqual(await snapshot(),before);
} finally { db.close(); }
