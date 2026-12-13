import assert from "node:assert/strict";
import { readEntryLiquidity, evaluateScannerExecutionBook } from "../../src/services/scannerExecutionGuard";

const limits = { maxDeviationBps: 20, maxSpreadBps: 3, minDepthUsdt: 100000 };
function book(count: number, size = 40, step = 0.0001) {
  return {
    bids: Array.from({length: count}, (_,i)=>({p:100-0.001-i*step,s:size})),
    asks: Array.from({length: count}, (_,i)=>({p:100+0.001+i*step,s:size})),
  };
}
async function main() {
  for (const side of ["long","short"] as const) {
    const reads: number[] = [];
    assert.equal(evaluateScannerExecutionBook(100,book(20),side,limits).reasonCode,"scanner_execution_depth");
    const enough = await readEntryLiquidity(async depth=>{reads.push(depth);return book(depth);},100,side,limits);
    assert(enough.allowed,"Valid depth beyond the first 20 levels must count on both sides");
    assert.deepEqual(reads,[20,100]);
    assert(enough.depthUsdt! > 399000 && enough.depthUsdt! < 401000,"Use the latest snapshot only");
    const normalized = await readEntryLiquidity(async depth=>book(depth,4000),100,side,limits,0.01);
    assert.equal(normalized.depthUsdt,enough.depthUsdt,"Contract units normalize before checking or expanding depth");
  }
  const reads: number[] = [];
  const run = async (load:(depth:number)=>ReturnType<typeof book>, reference=100) => {
    reads.length=0;
    return readEntryLiquidity(async depth=>{reads.push(depth);return load(depth);},reference,"long",limits);
  };
  assert((await run(()=>book(20,2000))).allowed);assert.deepEqual(reads,[20]);
  const thin = await run(depth=>book(depth,1));
  assert.equal(thin.reasonCode,"scanner_execution_depth");assert.deepEqual(reads,[20,100,500]);
  assert.equal(thin.sampling.windowEdgeReached,false);
  assert.equal((await run(()=>book(5,1))).allowed,false);assert.deepEqual(reads,[20],"Exhausted book does not need another request");
  const complete = await run(depth=>book(depth,1,0.01));
  assert.equal(complete.sampling.windowEdgeReached,true);assert.deepEqual(reads,[20]);
  assert.equal((await run(depth=>book(depth),110)).reasonCode,"scanner_execution_price_gap");assert.deepEqual(reads,[20]);
  const wide = await run(depth=>{const b=book(depth);b.asks.forEach(r=>r.p+=0.04);return b;});
  assert.equal(wide.reasonCode,"scanner_execution_spread");assert.deepEqual(reads,[20]);
  const moved = await run(depth=>{const b=book(depth);if(depth>20)b.asks.forEach(r=>r.p+=0.04);return b;});
  assert.equal(moved.reasonCode,"scanner_execution_spread","Recheck price and spread after expansion");
  const invalid = await run(depth=>{const b=book(depth);b.asks[0].s=NaN;return b;});
  assert.equal(invalid.reasonCode,"scanner_execution_data_invalid");assert.deepEqual(reads,[20]);
  await assert.rejects(()=>readEntryLiquidity(async()=>book(20),100,"long",limits,0),/乘数/);
  await assert.rejects(()=>readEntryLiquidity(async depth=>{if(depth>20)throw Error("unavailable");return book(depth);},100,"long",limits),/unavailable/);
  const capped=await run(depth=>book(Math.min(depth,400),1));
  assert.equal(capped.allowed,false);assert.equal(capped.sampling.levels,400,"OKX cap remains a conservative depth bound");
  const readsAt:number[]=[];
  const timed = await readEntryLiquidity(async depth => {
    const exchangeTimestamp=Date.now()-depth;
    readsAt.push(exchangeTimestamp);
    return {...book(depth), exchangeTimestamp};
  },100,"long",limits);
  assert.equal(timed.quoteTiming.exchangeTimestamp,readsAt[1],"Expanded depth must retain the timestamp of the selected snapshot");
  assert(timed.quoteTiming.requestedAt<=timed.quoteTiming.receivedAt);
  assert.equal((await run(()=>book(20,2000))).quoteTiming.exchangeTimestamp,null,"Do not substitute local time for missing exchange evidence");
  console.log("PASS expanded liquidity, both sides, contract units, fresh snapshot, depth cap, and fail-closed checks");
}
main().then(()=>process.exit(0)).catch(error=>{console.error(error);process.exit(1);});
