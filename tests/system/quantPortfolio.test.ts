import assert from "node:assert/strict";
import { fixtureBinanceContracts } from "./helpers/binanceContract";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_QUANT_CONFIG, validateQuantConfig, type QuantSignal } from "../../src/quant/strategies";
import { allocateQuantRisk, loadQuantLiveExposure, quantPaperDailyLoss, rankQuantCandidates } from "../../src/quant/portfolio";

const wallClock = Date.now;
async function main(){
  process.env.DATABASE_URL=`file:${join(mkdtempSync(join(tmpdir(),"quant-portfolio-")),"test.db").replaceAll("\\","/")}`;
  process.env.EXCHANGE="binance";process.env.BINANCE_USE_TESTNET="true";process.env.SCANNER_MARKET_DATA_SOURCE="binance_mainnet";
  const c={...DEFAULT_QUANT_CONFIG,mode:"multi" as const,strategies:["volatility_breakout" as const],leverage:20};
  const s:QuantSignal={symbol:"BTC",strategy:"volatility_breakout",version:2,ruleProfile:"standard",side:"long",entry:100,stopPct:0.008,targetPct:0.025,
    barClose:Date.now()-1000,expiresAt:Date.now()+60000,maxHoldingHours:2,regime:"range",edgeBps:233,reason:"test"};
  for(const field of ["maxPortfolioLossUsdt","maxSideNotionalUsdt"]){for(const value of [0,-1,"10",Infinity])assert.throws(()=>validateQuantConfig({...c,[field]:value}));}
  const held=[{symbol:"ETH",side:"short" as const,notional:100,risk:3.5}];
  const twenty=allocateQuantRisk(s,c,held),fifty=allocateQuantRisk(s,{...c,leverage:50},held);
  assert(Math.abs(twenty.risk-0.5)<1e-8);assert(Math.abs(fifty.risk-twenty.risk)<1e-8);
  assert(Math.abs(fifty.notional-twenty.notional)<1e-8);assert(fifty.margin<twenty.margin,"High leverage cannot enlarge a fixed stop-risk allocation");
  const direction=allocateQuantRisk(s,{...c,maxSideNotionalUsdt:105},[{symbol:"ETH",side:"long",notional:100,risk:0.2}]);
  assert(Math.abs(direction.notional-5)<1e-8);
  const daily=allocateQuantRisk(s,{...c,maxDailyLossUsdt:4},held,100,20,0.4);assert(Math.abs(daily.risk-0.1)<1e-8);
  assert.equal(allocateQuantRisk(s,c,[{...held[0],risk:4}]).margin,0);
  assert.throws(()=>allocateQuantRisk(s,c,[{...held[0],risk:NaN}]));
  const signals=[{...s,symbol:"ZZZ",targetPct:0.025},{...s,symbol:"AAA",targetPct:0.02},{...s,symbol:"CCC",targetPct:0.025}];
  assert.deepEqual(rankQuantCandidates(signals,c).map(r=>r.signal.symbol),["CCC","ZZZ","AAA"]);
  assert.deepEqual(rankQuantCandidates(signals.slice().reverse(),c),rankQuantCandidates(signals,c),"List ordering cannot choose winners");
  const {quantDb:db,initQuantStorage}=await import("../../src/quant/storage");
  await db.execute("CREATE TABLE IF NOT EXISTS system_config(key TEXT PRIMARY KEY,value TEXT,updated_at TEXT)");
  const synthetic = ["AAA","ZZZ","CCC","THIN","DYN","LARGE","DEEP","AUTO"];
  process.env.TRADING_SYMBOLS = synthetic.join(",");
  const { BinanceClient } = await import("../../src/services/binanceClient");
  BinanceClient.prototype.getAllContracts = async () => synthetic.map(base => ({
    symbol: base + "USDT", name: base + "_USDT", status: "TRADING", contractType: "PERPETUAL",
    quoteAsset: "USDT", marginAsset: "USDT", network: "testnet",
  }));
  const {CREATE_TABLES_SQL}=await import("../../src/database/schema");await db.executeMultiple(CREATE_TABLES_SQL);await initQuantStorage();
  await db.execute("INSERT INTO positions(symbol,side,quantity,entry_price,current_price,leverage,entry_order_id,opened_at,stop_loss,liquidation_price,unrealized_pnl) VALUES('ETH','long',2,100,101,10,'fixture',datetime('now'),99,50,0)");
  const client={getContractInfo:async()=>({quantoMultiplier:0.1}),getFuturesTicker:async()=>({markPrice:101})};
  const exposure=await loadQuantLiveExposure(db,client,c);assert(Math.abs(exposure[0].notional-20.2)<1e-8);assert(exposure[0].risk>0.4&&exposure[0].risk<0.5);
  await db.execute({sql:"UPDATE positions SET intent_note=?",args:["中长周期候选复核：1h 趋势向上，跌破结构离场"]});
  assert.deepEqual(await loadQuantLiveExposure(db,client,c),exposure,"Plain-text medium-term notes must not break quant account risk accounting");
  assert.equal(allocateQuantRisk(s,{...c,maxPortfolioLossUsdt:0.1},await loadQuantLiveExposure(db,client,c)).margin,0,"Other strategies still consume the account stop-risk budget");
  await db.execute("UPDATE positions SET opened_strategy='multi_quant:trend_pullback:v2'");
  await assert.rejects(()=>loadQuantLiveExposure(db,client,c),/缺少冻结退出规则/);
  await db.execute("UPDATE positions SET opened_strategy=NULL,intent_note=NULL");
  await assert.rejects(()=>loadQuantLiveExposure(db,{...client,getContractInfo:async()=>({quantoMultiplier:0})},c),/乘数/);
  await assert.rejects(()=>loadQuantLiveExposure(db,{...client,getFuturesTicker:async()=>({markPrice:98})},c),/触及止损/);
  await db.execute("UPDATE positions SET stop_loss=NULL");await assert.rejects(()=>loadQuantLiveExposure(db,client,c),/止损不可核验/);
  const { initNativeProtectionJournal } = await import("../../src/services/nativeProtectionJournal");
  const { quantEnvironment } = await import("../../src/quant/environment");
  await initNativeProtectionJournal(db);
  const nowMs = Date.now();
  await db.execute({
    sql: "INSERT INTO native_protection_intents(client_id,environment,contract,side,price,created_at,order_id,status,updated_at) VALUES(?,?,?,?,?,?,?,'verified',?)",
    args: ["p-native-fallback-1", quantEnvironment().id, "ETH_USDT", "long", 96, nowMs, "ord-native-1", nowMs],
  });
  const nativeFallbackExp = await loadQuantLiveExposure(db, client, c);
  assert.equal(nativeFallbackExp.length, 1);
  assert(nativeFallbackExp[0].risk > 1.0 && nativeFallbackExp[0].risk < 1.15, `expected wider native stop risk ~1.03, got ${nativeFallbackExp[0].risk}`);
  await db.execute("DELETE FROM positions");
  // Keep the entire ranking/recheck sequence in one closed 15m bar. A real
  // clock crossing the next bar during a book read expires a valid fixture.
  // Funding replay requires each observation to be later than entry.
  let clock = Date.parse("2026-06-15T08:00:01.000Z");
  Date.now = () => clock++;
  const midnight=Math.floor((Date.now()+28800000)/86400000)*86400000-28800000;
  for(const [id,opened,closed,pnl] of [["old",midnight-1000,midnight+1000,-0.4],["new",midnight+2000,null,null]] as const)
    await db.execute({sql:"INSERT INTO quant_paper_positions(id,symbol,strategy,side,entry,stop,target,quantity,margin,opened_at,expires_at,fee_bps,slippage_bps,status,closed_at,pnl) VALUES(?,'BTC','volatility_breakout','long',100,99,102,2,20,?,?,5,2,?,?,?)",
      args:[id,opened,midnight+86400000,closed?"closed":"open",closed,pnl]});
  assert(Math.abs(await quantPaperDailyLoss(db,midnight+3000)-0.4)<1e-8,"Cross-day close excludes yesterday's entry fee, today's entry consumes cash budget immediately");
  await db.execute("DELETE FROM quant_paper_positions");
  const {scannerMarketDataCache:cache}=await import("../../src/services/scannerMarketDataCache");
  const {saveQuantConfig,runMultiQuant}=await import("../../src/quant/runtime");
  const runtimeConfig={...c,leverage:2,maxPositions:1,maxTotalMarginUsdt:40};await saveQuantConfig(runtimeConfig);
  const order:string[]=[];
  function candles(symbol:string,timeframe:string){
    const duration=timeframe==="1h"?3600000:900000,now=Date.now(),bar=Math.floor(now/duration)*duration;
    // Both candidates must pass the 1% ATR ceiling before their relative ranks can be compared.
    const high=symbol.startsWith("ZZZ")?0.48:0.30,entry=symbol.startsWith("ZZZ")?101:100.5;
    const raw=Array.from({length:101},(_,i)=>({t:(bar-(101-i)*duration)/1000,o:100,c:100,h:100+high,l:100-high,v:1000}));
    if(timeframe!=="1h")Object.assign(raw[100],{c:entry,h:entry+0.2,l:99.8,v:2000});return raw;
  }
  cache.getCandles=async(symbol,timeframe)=>{order.push(`data:${symbol}:${timeframe}`);return candles(symbol,timeframe);};
  cache.getCandlesThrough=async(symbol,timeframe,limit,through)=>{
    const duration=timeframe==="1h"?3600000:900000;
    const rows=await cache.getCandles(symbol,timeframe,limit);
    return rows.filter(row=>row.t*1000+duration<=through).slice(-limit);
  };
  cache.getTicker=async symbol=>({price:symbol.startsWith("ZZZ")?101:100.5,bid:symbol.startsWith("ZZZ")?100.999:100.499,ask:symbol.startsWith("ZZZ")?101.001:100.501});
  let thinBook=false,expandBook=false;
  const depthRequests:number[]=[];
  globalThis.fetch=async input=>{
    const url=new URL(String(input));
    if(url.pathname.endsWith("/exchangeInfo"))return new Response(JSON.stringify(fixtureBinanceContracts(synthetic.map(symbol=>symbol+"USDT"))));
    if(url.pathname.endsWith("/premiumIndex")) {
      const symbol=url.searchParams.get("symbol")||"";
      return new Response(JSON.stringify({symbol,markPrice:symbol.startsWith("ZZZ")?"101":"100.5",time:Date.now()}));
    }
    assert(url.pathname.endsWith("/depth"),url.pathname);const symbol=url.searchParams.get("symbol")||"";
    order.push(`book:${symbol}`);const price=symbol.startsWith("ZZZ")?101:100.5;
    if(symbol==="AUTOUSDT"||symbol==="DYNUSDT"||symbol==="LARGEUSDT")
      return new Response(JSON.stringify({bids:[[String(price-0.001),"400"]],asks:[[String(price+0.001),"400"]]}));
    if(expandBook){
      const size=symbol==="DEEPUSDT"?"20":"40";
      const depth=Number(url.searchParams.get("limit"));depthRequests.push(depth);
      return new Response(JSON.stringify({bids:Array.from({length:depth},(_,i)=>[String(price-0.001-i*0.0001),size]),asks:Array.from({length:depth},(_,i)=>[String(price+0.001+i*0.0001),size])}));
    }
    return new Response(JSON.stringify({bids:[[String(price-0.001),thinBook?"0.1":"2000"]],asks:[[String(price+0.001),thinBook?"0.1":"2000"]]}));
  };
  await runMultiQuant([{symbol:"AAA_USDT"},{symbol:"ZZZ_USDT"},{symbol:"AAA_USDT"}]);
  const positions=(await db.execute("SELECT * FROM quant_paper_positions")).rows;
  assert.equal(positions.length,1,JSON.stringify((await db.execute("SELECT status,reason FROM quant_events WHERE status='error'")).rows));assert.equal(positions[0].symbol,"ZZZ","The stronger late-listed signal must receive the only position slot");
  const collected=order.slice(0,order.findIndex(v=>v.startsWith("book:")));
  assert.deepEqual(collected.filter(v=>v.endsWith(`:${c.timeframe}`)).sort(),["data:AAA_USDT:15m","data:ZZZ_USDT:15m"],"Duplicate markets are evaluated once before allocation reads; forecast settlement may also read hourly bars");
  assert(order.slice(0,4).every(v=>v.startsWith("data:")),"Collect the batch before any execution book request");
  const opened=JSON.parse(String((await db.execute("SELECT payload FROM quant_events WHERE status='opened'")).rows[0].payload));
  assert.equal(opened.portfolio.ranking.rank,1);assert(opened.portfolio.allocation.risk>0);
  const batch=JSON.parse(String((await db.execute("SELECT payload FROM quant_events WHERE id LIKE 'portfolio:%'")).rows[0].payload));
  assert.deepEqual(batch.ranking.map((r:any)=>r.symbol),["ZZZ","AAA"]);
  const {recordPaperFundingCoverage}=await import("../../src/quant/paperFundingStore");
  const openedAt=Number(positions[0].opened_at);
  const through=Number((await db.execute({sql:"SELECT MAX(observed_at) AS t FROM quant_paper_exit_observations WHERE position_id=?",args:[positions[0].id]})).rows[0].t);
  await recordPaperFundingCoverage(db,String(positions[0].id),{protocol:1,source:"binance:live",contract:"ZZZ_USDT",
    from:openedAt,through,events:[{t:openedAt,r:0,rateType:"Regular"}]});
  await runMultiQuant([{symbol:"ZZZ_USDT"},{symbol:"AAA_USDT"}]);assert.equal((await db.execute("SELECT COUNT(*) AS n FROM quant_paper_positions")).rows[0].n,1);
  let current=true,reads=0;cache.getCandles=async(symbol,timeframe)=>{if(++reads===4)current=false;return candles(symbol,timeframe);};
  const books=order.filter(v=>v.startsWith("book:")).length;
  await runMultiQuant([{symbol:"BBB_USDT"},{symbol:"YYY_USDT"}],{isCurrent:()=>current});
  assert.equal(order.filter(v=>v.startsWith("book:")).length,books,"Cancellation during collection must prevent the whole batch from executing");
  await saveQuantConfig({...runtimeConfig,maxPositions:2,maxCorrelatedLossUsdt:0.1});
  cache.getCandles=async(symbol,timeframe)=>candles(symbol,timeframe);
  await runMultiQuant([{symbol:"CCC_USDT"}]);
  assert.equal((await db.execute("SELECT COUNT(*) AS n FROM quant_paper_positions")).rows[0].n,1,"Unknown/flat correlation must not create a second diversified slot");
  const correlated=(await db.execute("SELECT reason,payload FROM quant_events WHERE symbol='CCC' AND status='blocked' AND id LIKE 'signal:%'")).rows[0];
  assert.match(String(correlated.reason),/相关组合/);
  const grouping=JSON.parse(String(correlated.payload)).portfolio.allocation.correlation;
  assert(grouping.usedRisk>0.1);assert(grouping.pairs.some((p:any)=>p.correlation===null&&p.linked));
  thinBook=true;
  await saveQuantConfig({...runtimeConfig,maxPositions:5,maxTotalMarginUsdt:100,maxPortfolioLossUsdt:100,maxCorrelatedLossUsdt:100});
  await runMultiQuant([{symbol:"THIN_USDT"}]);
  const thin=(await db.execute("SELECT status,reason,payload FROM quant_events WHERE symbol='THIN' AND id LIKE 'signal:%'")).rows[0];
  assert.equal(thin.status,"blocked");assert.match(String(thin.reason),/10bps 深度/);
  const depth=JSON.parse(String(thin.payload));assert(depth.book.executionDepthUsdt<depth.config.minDepthUsdt);
  assert.equal(depth.book.sampling.levels,1);
  expandBook=true;
  await db.execute("DELETE FROM quant_paper_positions");
  await db.execute("DELETE FROM quant_events WHERE symbol='CCC'");
  await runMultiQuant([{symbol:"CCC_USDT"}]);
  assert.deepEqual(depthRequests,[20,100,20,100],"Ranking and final entry both expand and refresh their own book evidence");
  assert.equal((await db.execute("SELECT status FROM quant_events WHERE symbol='CCC' AND id LIKE 'signal:%'")).rows[0].status,"opened","Runtime entry uses the full available liquidity instead of rejecting at 20 levels");
  const expanded=JSON.parse(String((await db.execute("SELECT payload FROM quant_events WHERE symbol='CCC' AND id LIKE 'signal:%'")).rows[0].payload));
  assert.equal(expanded.book.sampling.requestedDepth,100);assert(expanded.book.executionDepthUsdt>=expanded.config.minDepthUsdt);
  // The ranking pass cannot know the allocated notional. Only the final paper check
  // may enforce a threshold above the dynamic minimum, after step-size rounding.
  const {setRuntimeConfigOverrides,clearRuntimeConfigOverrides}=await import("../../src/utils/runtimeConfig");
  setRuntimeConfigOverrides({QUANT_PAPER_DYNAMIC_DEPTH_FLOOR:true});
  process.env.QUANT_CANDIDATE_EXECUTION_MODE="enforce";
  const dynamicConfig={...runtimeConfig,marginUsdt:1000,maxTotalMarginUsdt:1000,maxSideNotionalUsdt:1200,
    maxPortfolioLossUsdt:30,maxCorrelatedLossUsdt:30,maxDailyLossUsdt:30};
  async function candidate(symbol:string, maxTradeLossUsdt:number) {
    // Let the real market-data limiter replenish between synthetic scans in this same 15m bar.
    clock += 5_000;
    await db.execute("DELETE FROM quant_paper_positions");
    await saveQuantConfig({...dynamicConfig,maxTradeLossUsdt});
    depthRequests.length=0;
    await runMultiQuant([{symbol:symbol+"_USDT"}]);
    const row=(await db.execute({sql:"SELECT status,reason,payload FROM quant_events WHERE symbol=? AND id LIKE 'signal:%'", args:[symbol]})).rows[0];
    assert.ok(row, "expected paper decision for "+symbol);
    return {status:row.status,reason:String(row.reason),...JSON.parse(String(row.payload))};
  }
  try {
    expandBook=false;
    thinBook=false;
    const small=await candidate("DYN",2);
    assert.equal(small.status,"opened",small.reason);
    assert(small.simulation.notional < 600 && small.book.executionDepthUsdt < 100_000);
    assert.equal(small.book.minDepthUsdt,30_000);
    assert.equal(small.portfolio.ranking.executionAssessment.allowed,true);
    process.env.QUANT_AUTO_LOWER_LEVERAGE="true";
    process.env.QUANT_ENTRY_COMPATIBILITY_MODE="reject";
    const lowered=await candidate("AUTO",2);
    assert.equal(lowered.status,"opened",lowered.reason);
    assert(lowered.leverageSelection.selectedLeverage <= dynamicConfig.leverage);
    assert.equal(lowered.book.minDepthUsdt,30_000);
    delete process.env.QUANT_AUTO_LOWER_LEVERAGE;
    delete process.env.QUANT_ENTRY_COMPATIBILITY_MODE;
    const large=await candidate("LARGE",20);
    assert.equal(large.status,"blocked");
    assert.match(large.reason,/10bps 深度/);
    assert.equal(large.book.minDepthUsdt,Math.ceil(large.simulation.notional * 50));
    assert(large.book.minDepthUsdt > large.book.executionDepthUsdt);
    assert.equal((await db.execute("SELECT COUNT(*) AS n FROM quant_paper_positions")).rows[0].n,0);
    expandBook=true;
    const expandedDynamic=await candidate("DEEP",20);
    assert.equal(expandedDynamic.status,"opened",expandedDynamic.reason);
    assert.equal(expandedDynamic.book.minDepthUsdt,Math.ceil(expandedDynamic.simulation.notional * 50));
    assert.deepEqual(depthRequests,[20,20,100],"expand only the final book if the actual order needs it");
  } finally {
    clearRuntimeConfigOverrides(["QUANT_PAPER_DYNAMIC_DEPTH_FLOOR"]);
    delete process.env.QUANT_CANDIDATE_EXECUTION_MODE;
  }
  db.close();console.log("PASS portfolio allocation, contract exposure, daily cash budget, common ranking, cancelled batch and depth evidence");
}
main().finally(()=>{Date.now = wallClock;}).then(()=>process.exit(0)).catch(error=>{console.error(error);process.exit(1);});
