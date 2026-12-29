import "./helpers/offlineTrading.mjs";
import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient } from "@libsql/client";
import { CREATE_TABLES_SQL } from "../../src/database/schema";

async function main() {
  const folder=mkdtempSync(join(tmpdir(),"funding-integrity-")),sourceFile=join(folder,"source.db");
  const seed=createClient({url:`file:${sourceFile.replaceAll("\\","/")}`});
  await seed.executeMultiple(CREATE_TABLES_SQL);seed.close();const original=readFileSync(sourceFile);
  Object.assign(process.env,{EXCHANGE:"binance",BINANCE_API_KEY:"fixture",BINANCE_USE_TESTNET:"true"});
  const {CREATE_QUANT_FUNDING_SQL,initQuantStorage,quantDb}=await import("../../src/quant/storage");
  const {bindQuantEnvironment,quantEnvironment,readExecutionEnvironmentBinding}=await import("../../src/quant/environment");
  const {syncQuantFunding,quantFundingStatus}=await import("../../src/quant/fundingLedger");
  const {fundingBillsHash,fundingHash}=await import("../../src/quant/fundingEvidence");
  const environment=quantEnvironment().id,now=Date.now(),origin=Math.floor((now+28800000)/86400000)*86400000-28800000;
  const bill={id:"bill",contract:"BTC_USDT",amount:-0.4,currency:"USDT" as const,timestamp:now-1000};
  const proof={protocol:1,environment,origin,from:origin,through:now,verifiedAt:now,billCount:1,billsHash:fundingBillsHash([bill])};
  const fixture=async(name:string,amount:number,receipt:unknown=bill)=>{
    const dir=join(folder,name);mkdirSync(dir);const target=join(dir,"test.db");copyFileSync(sourceFile,target);
    const db=createClient({url:`file:${target.replaceAll("\\","/")}`});
    // Simulate a pre-migration database whose cash column may disagree with its receipt.
    await db.executeMultiple(`${CREATE_QUANT_FUNDING_SQL};
      CREATE TABLE quant_funding_sync(environment TEXT PRIMARY KEY,origin INTEGER NOT NULL,through INTEGER NOT NULL,last_error TEXT);
      CREATE TABLE quant_funding_verifications(id TEXT PRIMARY KEY,environment TEXT NOT NULL,through INTEGER NOT NULL,payload TEXT NOT NULL);`);
    await db.execute({sql:"INSERT INTO quant_funding_payments VALUES(?,?,?,?,?,?)",args:[environment,bill.id,bill.contract,amount,bill.timestamp,JSON.stringify(receipt)]});
    await db.execute({sql:"INSERT INTO quant_funding_sync VALUES(?,?,?,NULL)",args:[environment,origin,now]});
    await db.execute({sql:"INSERT INTO quant_funding_verifications VALUES(?,?,?,?)",args:[fundingHash(proof),environment,now,JSON.stringify(proof)]});
    await initQuantStorage(db);await bindQuantEnvironment(db,"testnet");return db;
  };
  const bad=await fixture("corrupt",0);
  const invalid=await quantFundingStatus(bad,now);
  assert.equal(invalid.status,"error");assert.equal(invalid.totalsVerified,false);assert.equal(invalid.dailyPaid,null);
  let badCalls=0;
  await assert.rejects(()=>syncQuantFunding(bad,{getFundingPayments:async()=>{badCalls++;return [bill];}},{now:now+1}),/内容变化/);
  assert.equal(badCalls,1,"Fresh timestamps and a proof ID cannot skip verification of corrupt bills");
  assert.equal((await bad.execute("SELECT amount FROM quant_funding_payments")).rows[0].amount,0,"Do not silently overwrite legacy corruption");
  assert((await bad.execute("SELECT last_error FROM quant_funding_sync")).rows[0].last_error);bad.close();

  const db=await fixture("healthy",bill.amount),client={getFundingPayments:async()=>{calls++;return bills;}};
  let calls=0,bills=[bill];
  await syncQuantFunding(db,client,{now:now+1});assert.equal(calls,0,"An intact fresh snapshot still avoids network requests");
  assert.equal((await quantFundingStatus(db,now+1)).status,"fresh");
  const before=JSON.stringify((await db.execute("SELECT rowid,* FROM quant_funding_payments")).rows);
  await assert.rejects(()=>db.execute({sql:"INSERT OR REPLACE INTO quant_funding_payments VALUES(?,?,?,?,?,?)",args:[environment,bill.id,bill.contract,0,bill.timestamp,JSON.stringify({...bill,amount:0})]}),/immutable/);
  await assert.rejects(()=>db.execute({sql:"INSERT OR IGNORE INTO quant_funding_payments VALUES(?,?,?,?,?,?)",args:[environment,bill.id,bill.contract,0,bill.timestamp,JSON.stringify({...bill,amount:0})]}),/immutable/);
  await assert.rejects(()=>db.execute({sql:"INSERT OR REPLACE INTO quant_funding_verifications VALUES(?,?,?,?)",args:[fundingHash(proof),environment,now,"{}"]}),/immutable/);
  await assert.rejects(()=>db.execute("INSERT OR REPLACE INTO quant_funding_payments(rowid,environment,bill_id,contract,amount,timestamp,payload) SELECT rowid,environment,'replacement',contract,0,timestamp,payload FROM quant_funding_payments"),/immutable/);
  await assert.rejects(()=>db.execute("INSERT OR REPLACE INTO quant_funding_verifications(rowid,id,environment,through,payload) SELECT rowid,'replacement',environment,through,payload FROM quant_funding_verifications"),/immutable/);
  assert.equal(JSON.stringify((await db.execute("SELECT rowid,* FROM quant_funding_payments")).rows),before);
  await syncQuantFunding(db,client,{now:now+1,maxAgeMs:0});assert.equal(calls,1,"Normal repeat queries still accept identical retained bills");
  // A new backdated bill invalidates the cached set even though its checkpoint is fresh.
  const late={...bill,id:"late",amount:-0.1};bills.push(late);
  await db.execute({sql:"INSERT INTO quant_funding_payments VALUES(?,?,?,?,?,?)",args:[environment,late.id,late.contract,late.amount,late.timestamp,JSON.stringify(late)]});
  assert.equal((await quantFundingStatus(db,now+2)).totalsVerified,false);
  await syncQuantFunding(db,client,{now:now+2});assert.equal(calls,2);
  assert.equal((await quantFundingStatus(db,now+2)).dailyPaid,0.5);
  // A later malformed proof must not be accepted merely because its ID exists.
  await db.execute({sql:"INSERT INTO quant_funding_verifications VALUES('bad-proof',?,?,?)",args:[environment,now+2,"null"]});
  assert.equal((await quantFundingStatus(db,now+2)).status,"error");
  await syncQuantFunding(db,client,{now:now+3});assert.equal(calls,3);
  const good=await quantFundingStatus(db,now+3);assert.equal(good.status,"fresh");assert.equal(good.totalsVerified,true);
  assert.equal(good.dailyPaid,0.5);assert.equal(good.positionAttribution,false);
  db.close();
  const reordered = await fixture("reordered", bill.amount);
  const retained = (await reordered.execute("SELECT payload FROM quant_funding_payments")).rows[0].payload;
  const sameBill = { timestamp: bill.timestamp, currency: bill.currency, amount: bill.amount, contract: bill.contract, id: bill.id };
  await syncQuantFunding(reordered, { getFundingPayments: async () => [sameBill] }, { now: now + 4, maxAgeMs: 0 });
  assert.equal((await quantFundingStatus(reordered, now + 4)).status, "fresh", "JSON property order is not a financial change");
  assert.equal((await reordered.execute("SELECT payload FROM quant_funding_payments")).rows[0].payload, retained, "Keep the original immutable receipt");
  for (const changed of [{ ...sameBill, amount: 0 }, { ...sameBill, contract: "ETH_USDT" }, { ...sameBill, timestamp: bill.timestamp + 1 }]) {
    await assert.rejects(() => syncQuantFunding(reordered, { getFundingPayments: async () => [changed] }, { now: now + 5, maxAgeMs: 0 }), /内容变化/);
    assert.equal((await quantFundingStatus(reordered, now + 5)).status, "error");
  }
  await syncQuantFunding(reordered, { getFundingPayments: async () => [sameBill] }, { now: now + 6, maxAgeMs: 0 });
  assert.equal((await quantFundingStatus(reordered, now + 6)).status, "fresh");
  reordered.close();
  for (const [index, receipt] of [null, { ...bill, id: "other" }, { ...bill, currency: "USDC" }].entries()) {
    const invalidReceipt = await fixture(`invalid-receipt-${index}`, bill.amount, receipt);
    await assert.rejects(() => syncQuantFunding(invalidReceipt, { getFundingPayments: async () => [bill] }, { now: now + 7, maxAgeMs: 0 }), /内容变化/);
    assert.equal((await quantFundingStatus(invalidReceipt, now + 7)).status, "error");
    invalidReceipt.close();
  }
  const future=await fixture("future",bill.amount);
  await future.execute({sql:"INSERT INTO quant_funding_verifications VALUES('future-proof',?,?,?)",args:[environment,now+120000,"{}"]});
  await assert.rejects(()=>syncQuantFunding(future,{getFundingPayments:async()=>[bill]},{now:now+4}),/刷新后证据仍不可核验/);
  assert.equal((await quantFundingStatus(future,now+4)).status,"error","Writing a new proof does not conceal a still-invalid latest snapshot");
  future.close();assert.deepEqual(readFileSync(sourceFile),original);
  const slow=await fixture("slow",bill.amount),clock=Date.now;
  try {
    await assert.rejects(()=>syncQuantFunding(slow,{getFundingPayments:async()=>{Date.now=()=>now+61002;return [bill];}},{now:now+1,maxAgeMs:0}),/刷新后证据仍不可核验/);
    assert.equal((await quantFundingStatus(slow,now+61002)).status,"error","A query that outlives the freshness window cannot admit new risk");
  } finally {Date.now=clock;slow.close();}
  const {runQuantFundingCycle}=await import("../../src/quant/fundingMonitor");
  const {createExchangeClient}=await import("../../src/services/exchangeClient");
  process.env.BINANCE_USE_WEBSOCKET="false";
  await quantDb.executeMultiple(CREATE_TABLES_SQL);
  await initQuantStorage(quantDb);
  await bindQuantEnvironment(quantDb,"testnet");
  const monitorClient=createExchangeClient();
  let monitorReads=0;
  monitorClient.getFundingPayments=async()=>{monitorReads++;return [bill];};
  try {
    Date.now=()=>now;
    await runQuantFundingCycle();
    Date.now=()=>now+29_999;
    await runQuantFundingCycle();
    assert.equal(monitorReads,1,"A new proof covers the first 30 seconds");
    Date.now=()=>now+30_000;
    await runQuantFundingCycle();
    assert.equal(monitorReads,2,"The background monitor refreshes before the admission proof expires");
    assert.equal((await quantFundingStatus(quantDb,now+60_001)).status,"fresh");
    assert.equal((await quantFundingStatus(quantDb,now+90_001)).status,"stale","Keep the 60-second proof expiry");
  } finally { Date.now=clock;quantDb.close();}

  // Safety-only execution environment binding (e.g. live deployment with 15m multi-quant in paper mode)
  const safetyOnlyDir = join(folder, "safety-only");
  mkdirSync(safetyOnlyDir);
  const safetyOnlyFile = join(safetyOnlyDir, "test.db");
  copyFileSync(sourceFile, safetyOnlyFile);
  const safetyOnlyDb = createClient({ url: `file:${safetyOnlyFile.replaceAll("\\", "/")}` });
  try {
    await initQuantStorage(safetyOnlyDb);
    await safetyOnlyDb.execute({
      sql: "INSERT INTO system_config(key,value,updated_at) VALUES('safety:execution_environment',?,?)",
      args: [JSON.stringify({ ...quantEnvironment(), boundAt: new Date(now).toISOString() }), new Date(now).toISOString()],
    });
    assert.equal((await readExecutionEnvironmentBinding(safetyOnlyDb))?.id, environment);
    await syncQuantFunding(safetyOnlyDb, { getFundingPayments: async () => [bill] }, { now: now + 10 });
    const safetyOnlyStatus = await quantFundingStatus(safetyOnlyDb, now + 10);
    assert.equal(safetyOnlyStatus.status, "fresh", "safety:execution_environment alone must enable funding sync and verification");
    assert.equal(safetyOnlyStatus.totalsVerified, true);
    assert.equal(safetyOnlyStatus.dailyPaid, 0.4);
    const earlier = origin - 3600000;
    await safetyOnlyDb.execute({
      sql: "INSERT INTO quant_exchange_fills VALUES(?,'BTC_USDT','a','old','old-open','{}',?,'medium_term','open',NULL)",
      args:[environment,earlier],
    });
    await syncQuantFunding(safetyOnlyDb, {getFundingPayments: async range => {
      assert.equal(range.startTime,earlier);
      return [bill];
    }}, {now:now+11,maxAgeMs:0});
    assert.equal((await quantFundingStatus(safetyOnlyDb,now+11)).from,earlier);
    // Conflicting quant:execution_environment vs safety:execution_environment must be strictly rejected
    await safetyOnlyDb.execute({
      sql: "INSERT INTO system_config(key,value,updated_at) VALUES('quant:execution_environment',?,?)",
      args: [JSON.stringify({ id: "binance:testnet:conflict" }), new Date(now).toISOString()],
    });
    await assert.rejects(() => readExecutionEnvironmentBinding(safetyOnlyDb), /不一致/);
    await assert.rejects(() => syncQuantFunding(safetyOnlyDb, { getFundingPayments: async () => [bill] }, { now: now + 11, maxAgeMs: 0 }), /不一致/);
    assert.equal((await quantFundingStatus(safetyOnlyDb, now + 11)).status, "error");
  } finally {
    safetyOnlyDb.close();
  }

  console.log(`PASS funding cache integrity, copied legacy corruption, replacement refusal, backdated additions, malformed proof, refresh, safety-only binding and read-only status; fixture=${folder}`);
}
main().then(()=>process.exit(0)).catch(error=>{console.error(error);process.exit(1);});
