import "./helpers/offlineTrading.mjs";
import assert from "node:assert/strict";
import { Worker } from "node:worker_threads";
import { createClient, type Client, type InStatement } from "@libsql/client";
import { initQuantStorage } from "../../src/quant/storage";
import { applyPaperExitEvent } from "../../src/quant/paperExitStateStore";
import { recordPaperFunding, recordPaperFundingCoverage } from "../../src/quant/paperFundingStore";
import { refreshPaperAccount } from "../../src/quant/paperAccountMonitor";
import { recordPaperAccountObservation } from "../../src/quant/paperAccountStore";
import { valuePaperAccount } from "../../src/quant/paperAccountValuation";
import { parseMarkPrice } from "../../src/services/markPriceObservation";
import { assertPaperAccountAdmission, capturePaperAccountAdmission } from "../../src/quant/paperAccountAdmission";
import { auditPaperExitFunding } from "../../src/quant/paperExitFundingAudit";
import { replayExitObservations } from "../../src/quant/exitObservationReplay";
import { stopPaperReplay } from "../../src/quant/paperReplay";

const db=createClient({url:process.env.DATABASE_URL!});
const clock=Date.now, opened=clock()-100000, source="binance:testnet";
let now=opened+81000;
Date.now=()=>now;
const policy={protocol:1,side:"long",strategyStopPrice:90,hardStopPrice:80,stopPrice:90,
  targetPrice:120,maxHoldingHours:1,extremeRoiPercent:-20} as const;
const funding=(id:string,n:number)=>({protocol:1 as const,source,contract:id+"_USDT",from:opened,through:opened+n*1000,
  events:[{t:opened-1,r:0,rateType:"Regular" as const},{t:opened+31000,r:0.001,markPrice:100,rateType:"Regular" as const}]});
const mark=async (contract:string)=>parseMarkPrice("binance","testnet",contract,
  {symbol:contract.replace("_",""),markPrice:101,time:now},now,now);
async function observe(id:string,n:number,exit=100) {
  const result=await applyPaperExitEvent(db,{positionId:id,openedAt:opened,observedAt:opened+n*1000,entry:100,
    leverage:4,quantity:2,side:"long",triggerPrice:exit,priceSource:"last",policy,expiresAt:opened+3600000},{exit,feeBps:5});
  assert.ok(result.applied);
}
const exits="quant_paper_exit_observations";
const history=(id:string)=>db.execute({sql:`SELECT * FROM ${exits} WHERE position_id=? ORDER BY revision`,args:[id]}).then(r=>r.rows);
let lockedRows=0, rowsRead=0, decoded=0;
function measure<T extends Pick<Client,"execute">>(target:T,locked:boolean) {
  const execute=target.execute.bind(target);
  target.execute=(async (stmt:InStatement)=>{
    const result=await execute(stmt);
    const n=result.rows.filter(r=>typeof r.payload==="string" && r.payload.startsWith('{"event":')).length;
    rowsRead+=n;
    if(locked)lockedRows+=n;
    return result;
  }) as T["execute"];
}
const parse=JSON.parse;
try {
  await initQuantStorage(db);
  await db.execute("CREATE TABLE IF NOT EXISTS system_config (key TEXT PRIMARY KEY,value TEXT)");
  for(const id of ["A","B"]) {
    await db.execute({sql:"INSERT INTO quant_events VALUES(?,?,'test',0,'paper','opened',NULL,?,?)",
      args:[id,id,JSON.stringify({simulation:{source}}),new Date(opened).toISOString()]});
    await db.execute({sql:`INSERT INTO quant_paper_positions
      (id,symbol,strategy,side,entry,stop,target,quantity,margin,opened_at,expires_at,fee_bps,slippage_bps,status,pnl,closed_at)
      VALUES(?,?,'test','long',100,90,120,2,50,?,?,5,0,'open',NULL,NULL)`,args:[id,id,opened,opened+3600000]});
    for(let n=1;n<=80;n++)await observe(id,n,id==="A"&&n===80?120:100);
  }
  const position=(await db.execute("SELECT p.*,e.payload entry_payload FROM quant_paper_positions p JOIN quant_events e ON e.id=p.id WHERE p.id='A'")).rows[0];
  const reference=auditPaperExitFunding(position as any,await history("A") as any,funding("A",80));
  const transaction=db.transaction.bind(db);
  db.transaction=async mode=>{
    const tx=await transaction(mode);
    measure(tx,mode!=="read");
    return tx;
  };
  measure(db,false);
  JSON.parse=(text,reviver)=>{
    if(typeof text==="string"&&text.startsWith('{"event":'))decoded++;
    return parse(text,reviver);
  };
  const closed=await recordPaperFunding(db,"A",funding("A",80));
  const covered=await recordPaperFundingCoverage(db,"B",funding("B",72));
  assert.equal(closed.audit.exitEvidenceDigest,reference.exitEvidenceDigest);
  assert.equal(closed.audit.fundingDigest,reference.fundingDigest);
  assert.deepEqual(closed.audit.cashFlows,reference.cashFlows);
  assert.equal(covered.audit.through,opened+72000);
  const initial=await refreshPaperAccount(db,mark);
  assert.equal(initial.valuation.observationsRead,160);
  assert.equal(lockedRows,0,"large exit sequences must be replayed before acquiring the writer");
  assert.equal(decoded,0,"the scheduler thread must not parse large observation histories");
  rowsRead=0;
  now+=2000;
  await observe("B",82);
  const advanced=await refreshPaperAccount(db,mark);
  assert.equal(advanced.valuation.observationsRead,161);
  assert.equal(advanced.valuation.positions[1].fundingThrough,opened+72000);
  assert(rowsRead<=2,"only the new tail needs to cross the worker boundary");
  assert.equal(lockedRows,0);
  assert.equal(decoded,0);
  JSON.parse=parse;
  const all=await history("B");
  assert.equal(advanced.valuation.positions[1].exitDigest,replayExitObservations(all as any).evidenceDigest);
  const input={source,initialEquity:initial.initialEquity,observedAt:now,marks:[await mark("B_USDT")]};
  stopPaperReplay();
  const snapshot=await db.transaction("read");
  try {
    assert.deepEqual(await valuePaperAccount(snapshot,input),advanced.valuation,
      "a standalone cold audit works entirely within the caller snapshot");
  } finally {await snapshot.rollback();snapshot.close();}
  assert.deepEqual(advanced.valuation,await valuePaperAccount(db,input));
  const renewed=await recordPaperFundingCoverage(db,"B",funding("B",82));
  assert.equal(renewed.audit.exitEvidenceDigest,advanced.valuation.positions[1].exitDigest);
  const changed=funding("B",82);
  changed.events[1].r=0.002;
  await assert.rejects(recordPaperFundingCoverage(db,"B",changed),/历史输入|覆盖证明/);
  now+=100;
  const proof=await capturePaperAccountAdmission(db,source,{symbol:"C",side:"long",entry:100,quantity:1,margin:20,feeBps:5},mark);
  for(const sql of [
    `UPDATE ${exits} SET payload=replace(payload,'"feeBps":5','"feeBps":6') WHERE position_id='A' AND revision=3`,
    `DELETE FROM ${exits} WHERE position_id='B' AND revision=5`,
    `INSERT OR REPLACE INTO ${exits} SELECT position_id,revision,observed_at+1,payload FROM ${exits} WHERE position_id='B' AND revision=4`,
    "UPDATE quant_paper_positions SET pnl=5 WHERE id='B'",
  ]) {
    const tx=await db.transaction("write");
    try {
      await tx.execute(sql);
      await assert.rejects(assertPaperAccountAdmission(tx,proof),/纸面账户|退出|重放|证明/);
    } finally {await tx.rollback();tx.close();}
  }
  const tx=await db.transaction("write");
  try {
    lockedRows=0;
    await assertPaperAccountAdmission(tx,proof);
    assert.equal(lockedRows,161,"entry admission must independently fingerprint every persisted row");
    const corrupt={execute:async (stmt:InStatement)=>{
      const result=await tx.execute(stmt);
      const row=result.rows.find(r=>r.position_id==="B"&&r.revision===3&&typeof r.payload==="string");
      if(row) row.payload=String(row.payload).replace('"feeBps":5','"feeBps":6');
      return result;
    }};
    await assert.rejects(assertPaperAccountAdmission(corrupt,proof),/发生变化/);
  } finally {await tx.rollback();tx.close();}
  // Interrupt a cold stream. There must be no fallback on the main thread and
  // no observation written until a new worker replays the ledger successfully.
  const post=Worker.prototype.postMessage;
  const observations=async()=>Number((await db.execute("SELECT COUNT(*) AS n FROM quant_paper_account_observations")).rows[0].n);
  const beforeFailure=await observations();
  stopPaperReplay();
  now+=100;
  try {
    Worker.prototype.postMessage=()=>{throw Error("fixture_interrupt");};
    await assert.rejects(refreshPaperAccount(db,mark),/回放线程/);
    assert.equal(await observations(),beforeFailure);
  } finally { Worker.prototype.postMessage=post; }
  const restarted=await refreshPaperAccount(db,mark);
  assert.equal(restarted.valuation.positions[1].exitDigest,advanced.valuation.positions[1].exitDigest);
  // A committed change after replay but before the write cannot use the old result.
  now+=2000;
  await assert.rejects(refreshPaperAccount(db,async contract=>{
    await observe("B",84);
    return mark(contract);
  }),/发生变化/);
  assert.equal(await observations(),beforeFailure+1);
  assert.equal((await refreshPaperAccount(db,mark)).valuation.observationsRead,162);
  // A delayed network reply may cover the preceding tick. Preserve that
  // verified cutoff and the complete tail instead of replaying the ledger.
  now+=2000;
  await observe("B",86);
  await refreshPaperAccount(db,mark);
  rowsRead=0;
  const late=await recordPaperFundingCoverage(db,"B",funding("B",84));
  assert.equal(late.audit.through,opened+84000);
  assert.equal(rowsRead,0,"late coverage should reuse the preceding verified cutoff");
  stopPaperReplay();
  now+=500;
  lockedRows=0;
  const direct=await recordPaperAccountObservation(db,{...input,observedAt:now,marks:[await mark("B_USDT")]},initial.policy);
  assert.equal(direct.valuation.observationsRead,163);
  assert.equal(lockedRows,0);
  now+=5000;
  await db.execute(`UPDATE ${exits} SET payload=replace(payload,'"feeBps":5','"feeBps":6') WHERE position_id='A' AND revision=3`);
  await assert.rejects(refreshPaperAccount(db,mark),/退出|重放|证据/);
  console.log("PASS isolated paper replay, append, funding prefix, ledger changes and transaction revalidation");
} finally {
  stopPaperReplay();
  JSON.parse=parse;
  Date.now=clock;
  db.close();
}
