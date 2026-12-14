// Run with node --import tsx scripts/verify-portfolio-resting.mjs. No exchange or model calls.
import assert from "node:assert/strict";
import { createClient } from "@libsql/client";
import { defaults } from "../src/portfolio/policy.ts";
import { buildPortfolioSnapshot } from "../src/portfolio/snapshot.ts";
import { baseline, adjudicate } from "../src/portfolio/planner.ts";
import { saveConfiguration } from "../src/portfolio/store.ts";

const now = Date.now(), hour = 3600000;
const markets = ["BTC","ETH","SOL"].map((symbol,index) => ({
  symbol, observedAt: now, bid: 99.99, ask: 100, tick: .01, step: .001, min: .001, max: 100,
  buyCapacity: 500, sellCapacity: 500, multiplier: 1, minNotional: 5, funding: null, openInterest: null,
  hourly: Array.from({length: 73}, (_,i) => {
    const c = 100 + (i - 72) * (index + 1) * .01;
    return {t: (Math.floor(now/hour) - 73 + i)*hour, o:c, h:c+1, l:c-1, c, v:10};
  }),
}));
const policy = {...defaults, mode:"shadow", trigger:"hybrid", resting:true};
const input = {
  environment:"fixture", epoch:"one", cycle:"1", asOf:now, policy, markets, allowed:["BTC","ETH","SOL"],
  blocks:[], events:[], orders:[], holdings:[],
  account:{basis:"fixture",asOf:now,equity:500,available:500,wallet:500,dailyLoss:0,remainingLoss:null,
    blocked:false,warn:false,maxPositions:2,aiSlots:1,aiLeverage:1,held:0,reserved:0,aiHeld:0,aiReserved:0},
};
for (const makerEnabled of [true,false]) {
  const s = await buildPortfolioSnapshot({...input,makerEnabled});
  const plan = baseline(s);
  assert.equal(adjudicate(s,plan,now).entry.maker,false);
  plan.choices.find(c=>c.action==="select").execution="gtx";
  if (!makerEnabled) {
    assert.throws(()=>adjudicate(s,plan,now),/entry_method/);
    continue;
  }
  const {candidate,sizing} = adjudicate(s,plan,now).entry;
  assert(candidate.quote.entry < 100 && candidate.quote.entry > candidate.quote.stop);
  assert(sizing.margin<=policy.marginLimit && sizing.risk<=policy.tradeLoss);
  assert.throws(()=>adjudicate(s,plan,s.expiresAt),/stale_plan/);
  assert.throws(()=>adjudicate(s,{...plan,orderReviews:[{orderId:"4h:other",action:"cancel"}]},now),/order_scope/);
}
const db = createClient({url:"file::memory:?cache=shared"});
try {
  await db.execute("CREATE TABLE system_config(key TEXT PRIMARY KEY,value TEXT,updated_at TEXT)");
  const first = await saveConfiguration(db,policy);
  const next = await saveConfiguration(db,{...defaults,mode:"shadow"},first.epoch);
  assert.equal(next.policy.trigger,"hybrid");
  assert.equal(next.policy.resting,true);
  await assert.rejects(saveConfiguration(db,policy,first.epoch),/portfolio_version_conflict/);
} finally {db.close();}
console.log("Portfolio maker scope, budget and configuration checks passed.");
