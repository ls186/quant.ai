import "./helpers/safetyPreload.mjs";
import assert from "node:assert/strict";
import { createClient } from "@libsql/client";
import { gradeShadow, gradeGate, tradingQuality, associateBook, rememberLevels } from "../../src/scanner/utils/gradeShadow";
import { gradeStudyReport } from "../../src/scanner/utils/gradeStudy";
import { recordGateShadow } from "../../src/scanner/utils/gateShadowOutcomes";
import { settleForwardOutcome } from "../../src/scanner/utils/forwardOutcomeProtocol";
import { scannerEntry } from "../../src/scanner/utils/scannerEntry";
import type { OrderBookStats } from "../../src/scanner/filters/orderBookStats";

const at=Math.floor(Date.now()/60000)*60000+1;
const symbol="BANK_USDT";
const source={exchange:"binance",environment:"testnet",market:"linear_perpetual"} as const;
const data={symbol,price:100,timestamp:at,priceSource:source,quoteVolume24h:18000000,
  quoteVolume24hAt:at,quoteVolume24hSource:"binance:quoteVolume"};
const book={at,multiplier:1,bids:[{price:99.999,size:400}],asks:[{price:100.001,size:400}]};
const stats={observedAt:at} as OrderBookStats;
rememberLevels(stats,book.bids,book.asks,1);
associateBook(data,stats);
assert.equal(tradingQuality(data,at,100).status,"liquid");
assert.equal(tradingQuality(data,at+61000,100).status,"unknown");
assert.equal(tradingQuality(data,at,100,{...book,at:at+1}).status,"unknown");
assert.equal(tradingQuality({...data,quoteVolume24hSource:"base_estimate"},at,100,book).status,"unknown");
assert.equal(tradingQuality({...data,quoteVolume24h:1},at,100,book).status,"thin");
assert.equal(tradingQuality(data,at,100,{...book,asks:[{price:100.5,size:400}]}).status,"thin");
assert.equal(tradingQuality(data,at,100,{...book,bids:[{price:99.999,size:0.2}]}).status,"thin");
const impact=tradingQuality(data,at,100,{...book,asks:[{price:100.001,size:0.1},{price:100.08,size:500}]});
assert(impact.status==="thin" && "slipBps" in impact && impact.slipBps!>2 && impact.depth>25000);
const filterResults=["breakout","momentum_surge"].map(filterId=>({filterId,metadata:{direction:"long"},matched:true,
  score:96,filterWeight:1,reason:"fixture"}));
const raw=scannerEntry({symbol,marketData:data,timestamp:at,filterResults},90,0.75);
const entry={...raw,capS:false,blocked:false,extensionAtr:1};
const before=JSON.stringify(entry);
const shadow=gradeShadow(data,at,entry)!;
assert.deepEqual([entry.score,shadow.score,shadow.grade,shadow.factor],[72,96,"S",0.75]);
assert.equal(JSON.stringify(entry),before);
assert.equal(gradeShadow(data,at,{...entry,capS:true})!.grade,"A");
const db=createClient({url:":memory:"});
process.env.SCANNER_GATE_SHADOW_ENABLED="true";
process.env.SCANNER_FORWARD_COST_MODEL_JSON=JSON.stringify({assumption:"test",notionalUsdt:100,
  feeBpsPerSide:2,slippageBpsPerSide:1,spreadBps:2,fundingCostBps:0,modelCostUsdt:0});
const capture=(id:number,time:number,side:"long"|"short"="long",eligible=true)=>recordGateShadow({
  symbol,stage:"aggregator",gateId:"min_grade_gate",action:"block",reasonCode:"below_aggregator_min_grade",
  side,score:72,effectiveGrade:"B",metadata:{minGrade:"A",gateShadow:{observedAt:time,price:100,source,
    rules:{structureEntry:{version:"structure-v1",indicatorsReady:true,eligible,side,family:"breakout"},
      gradeShadow:{...shadow,direction:side}}}}
},id,db);
try {
  await capture(1,at);
  await capture(2,at+5000,"short");
  await capture(3,at+1800000);
  await capture(4,at+2000000,"short",false);
  const report=()=>gradeStudyReport(db,at,at+7200000,at+7200000);
  assert.equal((await report())?.pending,1);
  const query=" FROM scanner_gate_shadow_outcomes WHERE gate_id='"+gradeGate+"'";
  const row=(await db.execute("SELECT *"+query)).rows[0];
  const p=JSON.parse(String(row.protocol_json));
  const candles=Array.from({length:30},(_,i)=>({openAt:p.fullBarsStartAt+i*60000,open:100,high:102,low:98,close:101}));
  const settled=settleForwardOutcome(p,{source,symbol,candles,now:p.targetAt});
  assert(settled.status==="resolved");
  delete process.env.SCANNER_FORWARD_COST_MODEL_JSON;
  await db.execute({sql:"UPDATE scanner_gate_shadow_outcomes SET outcome_status='resolved',outcome_return_pct=?,outcome_evidence=? WHERE id=?",
    args:[settled.directionReturnPct,JSON.stringify({...settled,candles}),row.id]});
  const g=(await report())!.groups[0];
  assert.deepEqual([g.total,g.above,g.withinAtr,g.formalMean,g.shadowMean,g.resolved,g.netPositive],[1,1,1,72,96,1,1]);
  await db.execute("UPDATE scanner_gate_shadow_outcomes SET outcome_return_pct=-3");
  assert.equal((await report())!.unavailable,1);
  await capture(5,p.targetAt);
  assert.equal((await report())!.observations,2);
  await db.execute("UPDATE scanner_gate_shadow_outcomes SET score=88");
  assert.equal((await report())!.unavailable,2);
  console.log("PASS G3 score isolation, liquidity, book sweep, overlap, frozen costs and evidence");
} finally {db.close();}
