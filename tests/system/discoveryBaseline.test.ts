import "./helpers/offlineTrading.mjs";
import assert from "node:assert/strict";
Object.assign(process.env, { SCANNER_PROCESS_TASK_TIMEOUT_MS:"12000",SCANNER_SIGNAL_PIPELINE_ENABLED:"false", EXCHANGE: "binance", BINANCE_USE_TESTNET: "true", SYMBOL_FILTER_MODE: "blacklist", MARKET_GATE_PROFILE_MODE: "off" });
const { createClient } = await import("../../src/database/runtimeClient");
const db = createClient({ url: process.env.DATABASE_URL! });
await db.execute("CREATE TABLE IF NOT EXISTS system_config (key TEXT PRIMARY KEY, value TEXT, updated_at INTEGER)");
const { BinanceClient } = await import("../../src/services/binanceClient");
const original = BinanceClient.prototype.getAllContracts;
let calls = 0;
BinanceClient.prototype.getAllContracts = async () => {
  calls++;
  return ["AAA", "BBB", "CCC", "DDD"].map(symbol => ({ name: `${symbol}_USDT`, status: "TRADING", contractType: "PERPETUAL", quoteAsset: "USDT", marginAsset: "USDT", listedAt: Date.now() - 86400000 }));
};
const { CandidatePoolManager } = await import("../../src/scanner/dataAcquisition/candidatePoolManager");
const { setBlacklist, setWhitelist, setSymbolFilterMode } = await import("./helpers/legacyPolicyFixture");

const manager = new CandidatePoolManager({ maxPoolSize: 2, minPoolSize: 2, autoAdjustPoolSize: false, minVolume24h: 1, minAbsPriceChange: 0 });
const snapshot = (symbol: string) => ({ symbol: `${symbol}_USDT`, price: 100, volume24h: 20000000, priceChange24h: 5, high24h: 105, low24h: 95, timestamp: Date.now() });
import { captureBatch } from "./helpers/discoveryFixtures";
const { MarketScanner } = await import("../../src/scanner/marketScanner");
const scanner = Object.create(MarketScanner.prototype);
scanner.config = ({maxScanSymbols:2,blacklistDiscoveryOnly:true});
const quotes = ["AAA","BBB","CCC"].map((s,i)=>({...snapshot(s),timestamp:1700000000000,
  ...(i ? {bid:99.99,ask:100.01} : {}),volume5m:i*20}));
const {setRuntimeConfigOverrides} = await import("../../src/utils/runtimeConfig");
const {beginDiscovery,discoveryStatus} = await import("../../src/marketDiscovery/metrics");
const prepare = async () => scanner.prepareMarketDataForScanUnsafe(quotes,await beginDiscovery("scanner",15000));
try {
  assert.equal((await discoveryStatus()).mode,"legacy");
  setRuntimeConfigOverrides({MARKET_DISCOVERY_MODE:"shadow"});
  assert.deepEqual((await discoveryStatus()).batches,[]);
  await setBlacklist([]);
  await setWhitelist(["AAA","BBB","CCC","DDD"]);
  await setSymbolFilterMode("whitelist");
  const pool = new CandidatePoolManager({maxPoolSize:3,autoAdjustPoolSize:false});
  const rows = ["AAA","BBB","CCC","DDD"].map(snapshot);
  await pool.coarseScan(rows);
  assert.deepEqual(pool.getCandidateSymbols(),["AAA_USDT","BBB_USDT","CCC_USDT"]);
  await pool.coarseScan(rows);
  assert.deepEqual(pool.getCandidateSymbols(),["AAA_USDT","BBB_USDT","CCC_USDT","DDD_USDT"]);
  const poolStatus = (await discoveryStatus()).batches?.find(b=>b.route==="pool");
  assert.equal(poolStatus?.samples,2);
  assert.equal(poolStatus?.mismatches,0);
  const run = async (portfolioSource:boolean)=>{
    const {batch,invoke}=captureBatch(portfolioSource?"portfolio":"scanner");
    let processScan:()=>Promise<void>;
    Object.assign(scanner,{isRunning:true,lifecycleGeneration:1,portfolioSource,
      nextScannerStartAt:0,listen:(key:string,fn:any)=>{
        if(key==="scanner:process") processScan=()=>fn(quotes);
      }});
    scanner.setupEventListeners(invoke);
    await processScan!();
    return batch;
  };
  const batch = await run(false);
  assert.equal(batch.calls,1);
  assert.equal(batch.budgetMs,12000);
  assert.equal((await run(true)).calls,0);
  setRuntimeConfigOverrides({MARKET_DISCOVERY_MODE:"legacy"});
  assert.deepEqual(await run(false),batch);
  assert.equal((await run(true)).calls,0);
  setRuntimeConfigOverrides({MARKET_DISCOVERY_MODE:"shadow"});
  assert.deepEqual(batch.markets,[quotes[2],quotes[1]]);
  for (const changed of [
    {...batch,markets:[...batch.markets].reverse()},
    {...batch,markets:[{...quotes[2],bid:undefined},quotes[1]]},
    {...batch,route:"portfolio"}, {...batch,calls:2}
  ]) assert.throws(()=>assert.deepEqual(changed,batch));
  const {runStandaloneBatch} = await import("../../src/scheduler/riskCoordinator");
  const {universe}=await import("../../src/marketDiscovery/universeService");
  const {BinanceRestPoller}=await import("../../src/scanner/dataAcquisition/binanceRestPoller");
  const bulk=BinanceRestPoller.prototype.sharedBatch;
  BinanceRestPoller.prototype.sharedBatch=async()=>{
    const at=Date.now();
    return {at,rows:rows.map(r=>({...r,quoteVolume24h:r.volume24h,quoteVolume24hAt:at,timestamp:at,bid:99.99,ask:100.01}))};
  };
  const standalone = async ()=>{
    const {batch,invoke}=captureBatch("standalone");
    const phases: string[] = [];
    await runStandaloneBatch(async(markets,options)=>{
      assert.equal(options?.selectUniverse,true);
      assert.deepEqual(markets,[]);
      const view=await universe("15m",{execution:"testnet",strategies:["range_reversion"]});
      const selected=view.symbols.map(symbol=>({symbol}));
      options?.onSelected?.(selected);
      return invoke(selected,options);
    },()=>true,{markPhase: name=>{ phases.push(name); }});
    assert.deepEqual(phases, ["discoverySetup", "universeSelection", "strategyScan"]);
    assert.equal(batch.budgetMs,25000);
    assert.equal(batch.calls,1);
    return batch.markets.map(row=>row.symbol);
  };
  assert.deepEqual(await standalone(),["AAA","BBB","CCC","DDD"]);
  await setSymbolFilterMode("blacklist");
  scanner.candidatePoolManager = manager;
  assert.deepEqual(await prepare(),[]);
  await manager.coarseScan(quotes.slice(0,2));
  assert.deepEqual(await prepare(),[quotes[1],quotes[0]]);
  await setBlacklist(["BBB"]);
  assert.deepEqual(await standalone(),["AAA","CCC","DDD"]);
  await manager.coarseScan(quotes);
  assert.deepEqual(await prepare(),[quotes[2],quotes[0]]);
  scanner.candidatePoolManager = undefined;
  assert.deepEqual(await prepare(),[quotes[2],quotes[0]]);
  await setBlacklist(["AAA","BBB","CCC","DDD"]);
  assert.deepEqual(await prepare(),[]);
  assert.deepEqual(await standalone(),[]);
  BinanceRestPoller.prototype.sharedBatch=bulk;
  const status = await discoveryStatus();
  assert.equal(status.batches?.find(b=>b.route==="scanner")?.latest?.status,"empty");
  assert.equal(status.batches?.find(b=>b.route==="scanner")?.mismatches,0);
  assert.equal(calls,1);
  const late = await beginDiscovery("scanner",100);
  await setBlacklist(["BBB"]);
  assert.deepEqual((await discoveryStatus()).batches,[]);
  late?.compare(quotes,()=>quotes);
  assert.deepEqual((await discoveryStatus()).batches,[]);
  const mismatch = await beginDiscovery("scanner",100);
  mismatch!.compare(quotes,()=>quotes);
  mismatch!.dispatch("standalone",25_000,quotes);
  mismatch!.dispatch("scanner",100,quotes);
  const routeStatus = (await discoveryStatus()).batches?.[0];
  assert.equal(routeStatus?.mismatches,1);
  assert.deepEqual(routeStatus?.latest?.diff,["route","budgetMs","duplicate"]);
  const fault = await beginDiscovery("scanner",100);
  fault!.compare(quotes,()=>{throw Error("simulated shadow failure");});
  assert.equal((await discoveryStatus()).batches?.[0].latest?.status,"error");
  await setBlacklist(["AAA","BBB","CCC","DDD"]);
  setRuntimeConfigOverrides({MARKET_DISCOVERY_MODE:"legacy"});
  assert.equal((await discoveryStatus()).mode,"legacy");
  assert.deepEqual(await prepare(),[]);
  assert.equal(calls,1);
  console.log("PASS discovery baseline");
} finally { BinanceClient.prototype.getAllContracts = original; db.close(); }
