import "./helpers/offlineTrading.mjs";
import assert from "node:assert/strict";
import { createClient } from "@libsql/client";
import { initQuantStorage } from "../../src/quant/storage";
import { applyPaperExitEvent } from "../../src/quant/paperExitStateStore";
import { refreshClosedPaperFunding } from "../../src/quant/paperFundingMonitor";
import { refreshPaperAccount, shouldRecordPeriodicPaperObservation } from "../../src/quant/paperAccountMonitor";
import { parseMarkPrice } from "../../src/services/markPriceObservation";
import { exchangeRateLimiter } from "../../src/services/exchangeRateLimiter";
import { valuePaperAccount } from "../../src/quant/paperAccountValuation";
import { quantSimulationSource } from "../../src/quant/simulationExecution";
import type { ResearchFunding } from "../../src/quant/researchFunding";

const db = createClient({url:process.env.DATABASE_URL!});
const clock = Date.now, start = clock(), source = quantSimulationSource();
let now = start;
Date.now = () => now;
const policy = { protocol:1, side:"long", strategyStopPrice:90, hardStopPrice:80,
  stopPrice:90, targetPrice:120, maxHoldingHours:1, extremeRoiPercent:-20 } as const;
const calls = new Map<string,number[]>();
const failed = new Set<string>();
async function load(symbol:string,from:number,through:number):Promise<ResearchFunding> {
  const history = calls.get(symbol) ?? [];
  history.push(through);
  calls.set(symbol,history);
  if (failed.has(symbol)) throw Error("fixture_unavailable");
  return {protocol:1,source,contract:symbol+"_USDT",from,through,events:[{t:from-1000,r:0,rateType:"Regular"}]};
}
const tick = () => refreshClosedPaperFunding(db,load);
async function open(id:string) {
  await db.execute({sql:"INSERT INTO quant_events VALUES(?,?,'test',0,'paper','opened',NULL,?,?)",
    args:[id,id,JSON.stringify({simulation:{source}}),new Date(start).toISOString()]});
  await db.execute({sql:`INSERT INTO quant_paper_positions
    (id,symbol,strategy,side,entry,stop,target,quantity,margin,opened_at,expires_at,fee_bps,slippage_bps,status,pnl,closed_at)
    VALUES(?,?,'test','long',100,90,120,2,50,?,?,5,0,'open',NULL,NULL)`,args:[id,id,start,start+3600000]});
}
async function observe(id:string,close=false) {
  const price = close ? 120 : 100;
  const event = {positionId:id,openedAt:start,observedAt:now,entry:100,leverage:4,quantity:2,
    side:"long",triggerPrice:price,priceSource:"last",policy,expiresAt:start+3600000} as const;
  assert((await applyPaperExitEvent(db,event,{exit:price,feeBps:5})).applied);
}

try {
  await initQuantStorage(db);
  await db.execute("CREATE TABLE IF NOT EXISTS system_config (key TEXT PRIMARY KEY,value TEXT)");
  await open("A");
  now += 5000;
  assert.equal(await shouldRecordPeriodicPaperObservation(db,now),false,"wait for first exit evidence");
  await assert.rejects(valuePaperAccount(db,{source,initialEquity:1000,observedAt:now,marks:[]}),/退出或盈亏/);
  await observe("A");
  assert.equal(await shouldRecordPeriodicPaperObservation(db,now),false,"wait for initial funding");
  assert.equal(await shouldRecordPeriodicPaperObservation(db,now+30000),true,"persistent gaps must surface");
  await assert.rejects(valuePaperAccount(db,{source,initialEquity:1000,observedAt:now,marks:[]}),/缺少资金费/);
  const capacity=exchangeRateLimiter.fundingPrefetchCapacity;
  try {
    exchangeRateLimiter.fundingPrefetchCapacity=()=>0;
    assert.equal((await tick()).recorded,0);
    assert.equal(calls.size,0,"yield to live exchange traffic");
  } finally {exchangeRateLimiter.fundingPrefetchCapacity=capacity;}
  const first = tick();
  assert.equal(tick(),first);
  assert.equal((await first).recorded,1);
  assert.equal(await shouldRecordPeriodicPaperObservation(db,now),true);
  now += 6000;
  await observe("A");
  assert.equal((await tick()).recorded,0,"fresh proof must not cause another network read");
  now += 55000;
  await observe("A");
  assert.equal((await tick()).recorded,1,"one position wraps in the same tick");
  assert.equal(calls.get("A")!.length,2);

  for (const id of ["B","C","D","E","F","Z"]) await open(id);
  failed.add("B");
  const active = ["A","B","C","D","E","F"];
  for (let i=0;i<45;i++) {
    now += 6000; // Five seconds plus one second of processing per tick.
    for (const id of active) await observe(id);
    if (i===0) await observe("Z",true);
    const result = await tick();
    assert(result.recorded + result.errors.length <= 2);
    for (const id of active) {
      if (i>=3 && id!=="B") assert(now - (calls.get(id)?.at(-1) ?? 0) < 120000,id);
    }
    if (i===4) {
      assert.equal(calls.get("B")?.length,1,"back off failed reads");
      failed.clear();
    }
  }
  assert.equal(calls.get("Z")?.length,1,"permanent closed audit is recorded once");
  for (const id of active) {
    const times = calls.get(id)!;
    assert(times.length>=3 && times.length<=6,id);
    for(let i=1;i<times.length;i++) assert(times[i]-times[i-1]<120000,id);
  }
  process.env.QUANT_PAPER_FUNDING_MAX_AGE_SECONDS="30";
  for (let i=0;i<3;i++) {
    now += 5000;
    for (const id of active) await observe(id);
    await tick();
  }
  for (const id of active) assert(now - calls.get(id)!.at(-1)! < 30000,id);
  const mark=async (contract:string)=>parseMarkPrice("binance","testnet",contract,
    {symbol:contract.replace("_",""),markPrice:101,time:now},now,now);
  const latest=await refreshPaperAccount(db,mark);
  assert.equal(latest.valuation.positions.filter(p=>p.status==="open").length,6);
  now+=5000;
  for(const id of active) await observe(id,true);
  assert.equal(await shouldRecordPeriodicPaperObservation(db,now),false,"briefly wait for settlement proof");
  assert.equal(await shouldRecordPeriodicPaperObservation(db,now+30000),true,"stale closing proof must surface");
  for(let i=0;i<3;i++) {
    assert.equal((await tick()).recorded,2);
    now+=5000;
  }
  assert.equal(await shouldRecordPeriodicPaperObservation(db,now),true,"book the last close promptly");
  const settled=await refreshPaperAccount(db,mark);
  assert.equal(settled.valuation.positions.filter(p=>p.status==="open").length,0);
  assert.equal(await shouldRecordPeriodicPaperObservation(db,now+5000),false,"resume idle cadence after settlement");
  console.log("PASS paper funding freshness, rotation, retries, initial proof and bounded requests");
} finally {
  Date.now = clock;
  delete process.env.QUANT_PAPER_FUNDING_MAX_AGE_SECONDS;
  db.close();
}
