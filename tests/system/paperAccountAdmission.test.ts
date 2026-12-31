import assert from "node:assert/strict";
import {
  assertPaperAccountAdmission, assertPaperAccountCommitClock, PaperAccountStaleError,
} from "../../src/quant/paperAccountAdmission";
import { quantSimulationSource } from "../../src/quant/simulationExecution";

const at = 1_800_000_000_000;
const source = quantSimulationSource();
const clock = {source,checkedAt:at+4200,validUntil:at+5000,observedAt:at,limiter:"valuation" as const,
  environmentDigest:"intentionally-different",timing:{refreshedAt:at+200,markReadyAt:at+500,
    txRequestedAt:at+680,txAcquiredAt:at+3900}};
assert.throws(()=>assertPaperAccountCommitClock(clock,at+5000),/paper_account_config_changed/);
assert.throws(()=>assertPaperAccountCommitClock(clock,at+5001),(e:unknown)=>{
  assert.ok(e instanceof PaperAccountStaleError);
  assert.match(String(e),/paper_account_stale/);
  assert.equal(e.details.stage,"commit");
  assert.equal(e.details.limiter,"valuation");
  assert.equal(e.details.ageMs,5001);
  assert.equal(e.details.expiredByMs,1);
  assert.equal(e.details.afterCheckMs,801);
  assert.equal(e.details.transactionWaitMs,3220);
  assert.equal(e.details.markReadMs,300);
  assert.doesNotMatch(JSON.stringify(e.details),/intentionally-different|digest|contract|symbol/i);
  return true;
});
for(const now of [NaN,at,Infinity]) assert.throws(()=>assertPaperAccountCommitClock(clock,now),
  (e:unknown)=>e instanceof PaperAccountStaleError && e.details.cause==="clock");
assert.throws(()=>assertPaperAccountCommitClock({...clock,validUntil:NaN},at+4400),PaperAccountStaleError);
assert.throws(()=>assertPaperAccountCommitClock({...clock,limiter:"funding",validUntil:at+4400},at+4500),
  (e:unknown)=>e instanceof PaperAccountStaleError && e.details.limiter==="funding" && e.details.expiredByMs===100);

const proof = {protocol:1,source,accountDigest:"test",timing:clock.timing} as any;
const db = {execute:async(stmt:{sql:string}|string)=>{
  const sql=typeof stmt==="string"?stmt:stmt.sql;
  if(sql.startsWith("SELECT * FROM quant_paper_account_observations")) return {rows:[]};
  if(sql.startsWith("SELECT payload FROM quant_paper_account_observations")) return {rows:[
    {payload:JSON.stringify({digest:"test",observedAt:at})}]};
  throw Error("passed_valuation_fence");
}};
await assert.rejects(assertPaperAccountAdmission(db as any,proof,at+5001),(e:unknown)=>{
  assert.ok(e instanceof PaperAccountStaleError);
  assert.equal(e.details.stage,"valuation");
  assert.equal(e.details.cause,"expired");
  assert.equal(e.details.observedAt,at);
  assert.equal(e.details.validUntil,at+5000);
  assert.equal(e.details.ageMs,5001);
  assert.equal(e.details.transactionWaitMs,3220);
  return true;
});
await assert.rejects(assertPaperAccountAdmission(db as any,proof,at-1),
  (e:unknown)=>e instanceof PaperAccountStaleError && e.details.cause==="clock");
await assert.rejects(assertPaperAccountAdmission(db as any,proof,at+5000),/passed_valuation_fence/);
console.log("PASS paper account valuation and commit clocks");
