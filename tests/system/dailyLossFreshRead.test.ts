import './helpers/offlineTrading.mjs';
import assert from 'node:assert/strict';
import {quantDb as db, initQuantStorage} from '../../src/quant/storage';
import {CREATE_TABLES_SQL} from '../../src/database/schema';
import {loadScalpLiveDailyLossUsdt} from '../../src/scanner/scalpQuantLiveRisk';

await db.executeMultiple(CREATE_TABLES_SQL);
await initQuantStorage(db);
let reads=0;
let initializationBatches=0;
const batch=db.batch.bind(db);
db.batch=(async (...args:Parameters<typeof db.batch>)=>{initializationBatches++;return batch(...args);}) as typeof db.batch;
const execute=db.execute.bind(db);
db.execute=(async (...args:Parameters<typeof db.execute>)=>{
  const sql=typeof args[0]==='string'?args[0]:args[0].sql;
  if(sql.includes('WITH bounds AS')) reads++;
  return execute(...args);
}) as typeof db.execute;
assert.equal(await loadScalpLiveDailyLossUsdt(),0);
assert.equal(reads,1,'default daily guard must reuse the initialized quant client instead of rebuilding storage');
await db.execute({sql:'INSERT INTO quant_funding_payments(environment,bill_id,contract,amount,timestamp,payload) VALUES(?,?,?,?,?,?)',
  args:['fixture','fresh-loss','BTC_USDT',-7,Date.now(),'{}']});
assert.equal(await loadScalpLiveDailyLossUsdt(),7,'a new loss must be visible on the next check');
assert.equal(reads,2);
assert.equal(initializationBatches,0,'repeated daily reads must not run schema initialization batches');
db.execute=(async (...args:Parameters<typeof db.execute>)=>{
  const sql=typeof args[0]==='string'?args[0]:args[0].sql;
  if(sql.includes('WITH bounds AS'))throw new Error('fixture unavailable');
  return execute(...args);
}) as typeof db.execute;
assert.equal(await loadScalpLiveDailyLossUsdt(),Infinity,'read errors must fail closed');
db.close();
console.log('PASS daily loss fresh read: shared initialization, fresh losses, fail closed');
