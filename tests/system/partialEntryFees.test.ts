import assert from 'node:assert/strict';
import {createClient} from '@libsql/client';
import {quantEnvironment} from '../../src/quant/environment';
import {settleLegacyClose} from '../../src/quant/legacyCloseSettlement';
import {singleEntryCost} from '../../src/quant/singleEntryCost';
import {distinctFills} from '../../src/services/fillOwnership';

Object.assign(process.env,{EXCHANGE:'binance',BINANCE_USE_TESTNET:'true',BINANCE_API_KEY:'fixture'});
const env=quantEnvironment().id;
const db=createClient({url:'file::memory:?cache=shared'});
try {
  await db.executeMultiple(`
    CREATE TABLE ai_position_theses(environment,uid,revision,cycle_id);
    CREATE TABLE ai_portfolio_actions(cycle_id,action,status,receipt);
    CREATE TABLE quant_order_intents(client_order_id,status,order_id,updated_at,last_error);
    CREATE TABLE positions(position_uid,symbol,side,quantity,unrealized_pnl,current_price,partial_close_percentage);
    CREATE TABLE trades(position_uid,symbol,side,type,price,quantity,fee,pnl,order_id,time_horizon,risk_profile,leverage,timestamp,status);
    INSERT INTO positions VALUES('uid','BSB','long',1527,0,0,0);
    INSERT INTO quant_order_intents VALUES('intent','accounting','exit',NULL,NULL);
    INSERT INTO trades(position_uid,symbol,side,type,quantity,fee,order_id) VALUES('uid','BSB','long','open',1527,0.01814678,'entry');
  `);
  await db.execute({sql:"INSERT INTO ai_position_theses VALUES(?,'uid',1,'cycle')",args:[env]});
  const receipt={orderId:'entry',uid:'uid',quantity:1527,requested:17291,execution:'gtx',fee:0.01814678};
  await db.execute({sql:"INSERT INTO ai_portfolio_actions VALUES('cycle','select','partially_filled',?)",args:[JSON.stringify(receipt)]});
  const fill={contract:'BSB_USDT',orderId:'exit',positionSide:'long',side:'sell',id:'1',price:0.06231,quantity:382,fee:0.01190121,feeCurrency:'USDT'};
  const settle=(held:number, fills=[fill])=>settleLegacyClose(db,{getExecutionFills:async()=>fills} as any,{
    client_order_id:'intent',symbol:'BSB',environment:env,execution:'testnet',created_at:new Date().toISOString(),
    request_json:JSON.stringify({contract:'BSB_USDT',size:-fill.quantity,reduceOnly:true}),
    context_json:JSON.stringify({position:{position_uid:'uid',entry_order_id:'entry',opened_strategy:'portfolio',symbol:'BSB',side:'long',quantity:held},
      legacyClose:{quantity:held,side:'long',entryPrice:0.05942,leverage:2,multiplier:1,partialClosedPercent:0}})
  } as any,{id:fill.orderId,quantity:fill.quantity,price:fill.price,status:'filled'});
  assert.throws(()=>distinctFills([fill,{...fill,fee:-fill.fee}]),/conflicting/);
  await assert.rejects(settle(1527,[fill,fill]),/exit_fills/);
  await assert.rejects(settle(1527,[{...fill,side:'buy'}]),/exit_fills/);
  await db.execute("UPDATE trades SET quantity=17291");
  await assert.rejects(settle(1527),/partial_entry/);
  await db.execute("UPDATE trades SET quantity=1527");
  const { CREATE_QUANT_FILLS_SQL } = await import('../../src/quant/storage');
  const { POOL_ALLOCATION_SQL } = await import('../../src/quant/poolAllocationSchema');
  const { dayLoss } = await import('../../src/portfolio/loss');
  await db.execute(CREATE_QUANT_FILLS_SQL);
  for (const sql of POOL_ALLOCATION_SQL) await db.execute(sql);
  await db.execute("CREATE TABLE system_config(key,value)");
  await db.execute({sql:"INSERT INTO system_config VALUES('safety:execution_environment',?)",args:[JSON.stringify(quantEnvironment())]});
  const at=Date.now();
  const entry={...fill,id:'entry-fill',orderId:'entry',side:'buy',quantity:1527,price:0.05942,fee:receipt.fee,timestamp:at};
  await db.execute({sql:"INSERT INTO quant_exchange_fills VALUES(?,?,?,'uid','entry',?,?,'medium_term','open',NULL)",
    args:[env,entry.contract,entry.id,JSON.stringify(entry),at]});
  Object.assign(fill,{timestamp:at+1});
  const first=await settle(1527);
  assert.equal(first.remaining,1145);
  assert(Math.abs(first.pnl-1.0875391240144074)<1e-10);
  await assert.rejects(settle(1527));
  await db.execute("UPDATE trades SET status='filled'");
  const owner={position_uid:'uid',symbol:'BSB',side:'long',entry_order_id:'entry',opened_strategy:'portfolio'};
  assert.deepEqual(await singleEntryCost(db,owner,1145),{quantity:1527,fee:receipt.fee});
  assert.equal(await singleEntryCost(db,owner,1146),undefined);
  assert.equal(await singleEntryCost(db,{...owner,entry_order_id:'other'},1145),undefined);
  Object.assign(fill,{orderId:'final',id:'2',fee:-0.003,quantity:1145});
  await db.execute("UPDATE quant_order_intents SET order_id='final',status='accounting'");
  const final=await settle(1145);
  assert.equal(final.remaining,0);
  const exits=(await db.execute("SELECT pnl FROM quant_exchange_fills WHERE type='close'")).rows;
  assert.equal(exits.length,2);
  assert(Math.abs(Number(exits[0].pnl)+Number(exits[1].pnl)-first.pnl-final.pnl)<1e-9);
  assert(Math.abs((await dayLoss(db,env,at))-receipt.fee)<1e-9);
  assert(Math.abs(first.fee+final.fee-(receipt.fee+0.01190121-0.003))<1e-10);
  assert.equal((await db.execute("SELECT count(*) n FROM trades WHERE type='close'")).rows[0].n,2);
} finally { db.close(); }
