import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { scannerEntry } from "../../src/scanner/utils/scannerEntry";
import { freezeForwardOutcome } from "../../src/scanner/utils/forwardOutcomeProtocol";

const source = {exchange:"binance",environment:"testnet",market:"linear_perpetual"} as const;
const closedAt = 1800000000000;
const timestamp = closedAt + 3000;
const symbol = "BTC_USDT";
function sample(price:number) {
  const marketData = {symbol,price,timestamp,priceSource:source,indicatorShadow:{
    status:"valid",schema:"closed-indicators-v1",symbol,closedAt,observedAt:timestamp,timeframe:"15m",
    sourceKey:"test",provenance:{basis:"configured_route",status:"configured_route_match",route:source,priceSource:source},
    values:{ema20:100,atr:1,macd:1,previousMacd:0,rsi:50,rsi7:50}
  }} as const;
  const filterResults=["breakout","momentum_surge"].map(filterId=>({
    filterId,matched:true,score:95,filterWeight:1,metadata:{direction:"long"},reason:"fixture"
  }));
  const candidate = {symbol,timestamp,marketData,filterResults};
  const entry=scannerEntry(candidate,95,1);
  return {id:"fixture",symbol,timestamp,score:95,grade:entry.capS?"A":"S",candidate,
    decision:entry.blocked?"block":"pass",outcome_status:"pending",
    forward_protocol:freezeForwardOutcome({source,symbol,observedAt:timestamp,entryPrice:price,horizonMinutes:30,direction:"long"}),
    evaluation:{scannerEntry:entry,atrInput:{status:"validated",atr:1,closedAt,source:"closed-indicators-v1",timeframe:"15m",unit:"price"},direction:"long",horizonMinutes:30,
      executionPolicy:entry.blocked?"block":"normal"}};
}
function audit(rows:unknown[],status=0) {
  const result=spawnSync(process.execPath,["--import","tsx","scripts/scanner-g1-audit.ts"],{
    input:JSON.stringify({now:timestamp+100,start:closedAt,rows}),encoding:"utf8",timeout:15000,
  });
  assert.equal(result.status,status,result.stderr+result.stdout);
  return JSON.parse(result.stdout);
}
assert.equal(audit([]).violationCount,null);
assert.equal(audit([sample(101)]).violationCount,0);
assert.equal(audit([sample(103)]).counts["live.observeOnly"],1);
assert.equal(audit([{...sample(102),grade:"S"}],1).violationCount,1);
assert.equal(audit([{...sample(103),decision:"pass"}],1).violationCount,1);
const unbound = structuredClone(sample(101));
Reflect.deleteProperty(unbound.candidate.marketData.indicatorShadow,"symbol");
assert.equal(audit([unbound],1).counts["live.unverified"],1);
const tampered=sample(101);
tampered.evaluation.scannerEntry.independentFamilies=1;
assert.equal(audit([tampered],1).violationCount,1);
console.log("PASS G1 empty, binding, score evidence, cap and observation-only checks");
