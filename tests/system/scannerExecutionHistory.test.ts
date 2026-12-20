import assert from 'node:assert/strict';
import {createClient} from '@libsql/client';
import {SCANNER_EXECUTION_SCHEMA, syncScannerExecutions} from '../../src/database/scannerExecutionSchema';

const db = createClient({url:'file::memory:'});
try {
  await db.execute(SCANNER_EXECUTION_SCHEMA);
  assert.equal(await syncScannerExecutions(db),0);
  await db.executeMultiple(`
    CREATE TABLE system_config(key TEXT PRIMARY KEY,value TEXT);
    INSERT INTO system_config VALUES('quant:execution_environment','{"id":"env","network":"testnet","account":"test"}');
    CREATE TABLE position_cycle_candidates(source_signal_id,symbol,side,linked_position_uid,target_profile,execution_context,execution_environment,status);
    INSERT INTO position_cycle_candidates VALUES('s','XYZ','long','p','medium_term',
      '{"orderId":"99000000000000001","phase":"filled","positionUid":"p","fillQuantity":2,"fillPrice":3,"leverage":2,"request":{"contract":"XYZ_USDT"},"openPlan":{"riskProfile":"medium_term","multiplier":0.1}}',
      '{"id":"env"}','closed_feedback');
    CREATE TABLE trades(position_uid,order_id,symbol,side,risk_profile,status,type,price,quantity,leverage,timestamp);
    INSERT INTO trades VALUES('p','99000000000000001','XYZ','long','medium_term','filled','open',3,2,2,'2026-12-10T12:53:01+08:00');
    CREATE TABLE quant_exchange_fills(position_uid,contract,order_id,environment,type,fill_id,payload);
    INSERT INTO quant_exchange_fills VALUES('p','XYZ_USDT','99000000000000001','env','open','a',
      '{"id":"a","orderId":"99000000000000001","contract":"XYZ_USDT","positionSide":"long","side":"buy","quantity":1,"price":2}');
  `);
  assert.equal(await syncScannerExecutions(db),0,'partial fills');
  await db.execute(`INSERT INTO quant_exchange_fills VALUES('p','XYZ_USDT','99000000000000001','env','open','b',
    '{"id":"b","orderId":"99000000000000001","contract":"XYZ_USDT","positionSide":"long","side":"buy","quantity":1,"price":4}')`);
  for (const change of [
    "UPDATE position_cycle_candidates SET status='rejected'",
    "UPDATE position_cycle_candidates SET execution_environment='{}'",
    "UPDATE quant_exchange_fills SET environment='other'",
    "UPDATE quant_exchange_fills SET payload=json_set(payload,'$.positionSide','short')",
    "UPDATE quant_exchange_fills SET payload=json_set(payload,'$.price',12)",
    "INSERT INTO trades SELECT * FROM trades",
    "INSERT INTO position_cycle_candidates SELECT * FROM position_cycle_candidates",
    "INSERT INTO scanner_executions(id,symbol,order_id) VALUES('legacy','XYZ','99000000000000001')"
  ]) {
    await db.execute('SAVEPOINT test');
    await db.execute(change);
    assert.equal(await syncScannerExecutions(db),0,change);
    await db.execute('ROLLBACK TO test');
    await db.execute('RELEASE test');
  }
  assert.equal(await syncScannerExecutions(db),1);
  assert.equal(await syncScannerExecutions(db),0);
  const row=(await db.execute('SELECT * FROM scanner_executions')).rows[0];
  assert.equal(row.order_id,'99000000000000001');
  assert.equal(row.stop_loss,null);
  assert.equal(row.created_at,'2026-12-10T12:53:01+08:00');
  assert.ok(Math.abs(Number(row.amount_usdt)-.6)<1e-10);
  await db.executeMultiple(`
    DELETE FROM scanner_executions;
    CREATE TABLE scanner_bridge_orders(signal_id,environment_id,symbol,side,action_intent_id,client_order_id,execution_json);
    CREATE TABLE position_action_intents(intent_id,status,action,symbol,side,order_id);
    INSERT INTO scanner_bridge_orders VALUES('s','env','XYZ','long','intent','cid',
      '{"actionIntentId":"intent","request":{"contract":"XYZ_USDT","clientOrderId":"cid"},"openPlan":{"multiplier":0.1,"riskProfile":"medium_term"}}');
    INSERT INTO position_action_intents VALUES('intent','committed','open','XYZ','long','99000000000000001');
  `);
  assert.equal(await syncScannerExecutions(db),0,'ambiguous origin');
  await db.execute('DROP TABLE position_cycle_candidates');
  assert.equal(await syncScannerExecutions(db),1,'direct bridge with committed order');
  assert.equal(await syncScannerExecutions(db),0);
  console.log('PASS scanner verified history, partial/conflicting evidence, replay, bridge');
} finally { db.close(); }
