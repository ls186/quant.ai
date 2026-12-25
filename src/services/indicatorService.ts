import { scannerMarketDataCache } from "./scannerMarketDataCache";
import { MarketData } from "../scanner/types";
import { getSymbolFilterMode, getAllowedSymbols } from "../system/symbolRegistry";
import { discoveryReader } from "../marketDiscovery/compatibility";
import { IndicatorMemo, indicatorMemoKey } from "../scanner/utils/indicatorMemo";
import { computeIndicatorSnapshot, type IndicatorSnapshot } from "../scanner/utils/indicatorContract";
import { bindIndicatorSource, configuredIndicatorSource, projectIndicatorCandidate } from "../scanner/utils/indicatorComparison";
import { candleDurationMs } from "../utils/candleTiming";
import { incMetric } from "../utils/metrics";
import { getSymbolTier } from "../scanner/utils/symbolTier";


const snapshots = new IndicatorMemo<IndicatorSnapshot>();
const failures = new IndicatorMemo<IndicatorSnapshot>();
const inflightSingle = new Map<string, Promise<void>>();
const durationMs = 900_000;
const scope = (symbol:string, timeframe:string, limit:number, now:number) => {
  const duration=candleDurationMs(timeframe) ?? durationMs;
  const through=Math.floor(now/duration)*duration;
  const route=configuredIndicatorSource();
  const key=indicatorMemoKey(symbol,timeframe,{limit,through,route,schema:"closed-indicators-v1"});
  return {key,route,through,duration};
};
const base = (symbol:string) => symbol.toUpperCase().trim().replace(/[-_]?USDT$/,"");
const contract = (symbol:string) => base(symbol)+"_USDT";
const health = { checked:0, ready:0, reasons:{} as Record<string,number>, lastScanAt:0,
  lastBatch:{checked:0,ready:0,reasons:{} as Record<string,number>} };

export function indicatorHealth(){
  const rate=(x:{ready:number;checked:number})=>x.checked?x.ready/x.checked:null;
  // Consumers admit the complete tuple atomically. Expose usable rates, not raw presence.
  const coverage=(batch:typeof health.lastBatch)=>Object.fromEntries(
    ["atr","rsi","macd","ema20"].map(field=>[field,rate(batch)]));
  return {...health, coverage:rate(health),usableCoverage:coverage(health),
    lastBatch:{...health.lastBatch,coverage:rate(health.lastBatch),usableCoverage:coverage(health.lastBatch)},
    timeframe:"15m", fields:["atr","rsi","macd","ema20"], policy:"observe_only_when_unverified"};
}

/** Scan-local copies only. No network, no dependence on writes to the previous ticker object. */
export function prepareScannerIndicators(items:MarketData[], now=Date.now()):MarketData[] {
  const batch={checked:0,ready:0,reasons:{} as Record<string,number>};
  const result=items.map(item=>{
    if(item.assetClass==="tokenized_equity_spot")return item;
    const {key,route}=scope(contract(item.symbol),"15m",120,now);
    const raw=snapshots.get(key,now) ?? failures.get(key,now);
    const market:MarketData={...item,indicatorShadow:raw ? bindIndicatorSource({...raw,symbol:item.symbol},item,route) :
      {schema:"closed-indicators-v1",sourceKey:key,timeframe:"15m",observedAt:now,status:"missing",reason:"awaiting_closed_snapshot"}};
    const projected=projectIndicatorCandidate({symbol:item.symbol,timestamp:now,marketData:market,filterResults:[]},now);
    batch.checked++; health.checked++;
    if(projected.status==="ready"){
      batch.ready++; health.ready++;
      return projected.candidate.marketData;
    }
    const reason=raw?.status==="valid"?projected.reason:market.indicatorShadow!.reason || projected.reason;
    for(const counts of [batch.reasons,health.reasons])counts[reason]=(counts[reason]??0)+1;
    if(raw?.status==="valid")market.indicatorShadow={...market.indicatorShadow!,status:"invalid",reason};
    const clean:MarketData & Record<string,unknown>={...market};
    for(const name of ["atr","ema20","ema_20","macd","previousMacd","rsi","rsi14","rsi7","rsi_7","rsi_14"])delete clean[name];
    return clean;
  });
  health.lastBatch=batch;
  health.lastScanAt=now;
  return result;
}

// Rotate cold starts so a slow or failing instrument cannot monopolize the budget.
let cursor=0;

async function fetchAndCacheIndicatorSnapshot(
  d: MarketData,
  timeframe: string,
  limit: number,
  ttlMs?: number,
  allowRetry = true,
): Promise<{ usedBudget: number }> {
  const symbol = contract(d.symbol);
  const now = Date.now();
  const { key, route, through, duration } = scope(symbol, timeframe, limit, now);
  const missing: IndicatorSnapshot = { schema: "closed-indicators-v1", timeframe, sourceKey: key, observedAt: now, status: "missing" };
  let usedBudget = 1;
  try {
    const candles = await scannerMarketDataCache.getCandles(symbol, timeframe, limit);
    let snapshot = computeIndicatorSnapshot(candles, timeframe, now, key);
    if (route?.exchange === "binance" && allowRetry && ["missing", "insufficient_history", "stale"].includes(snapshot.status)) {
      usedBudget++;
      incMetric("signals:indicator_closed_window_retry");
      const bounded = await scannerMarketDataCache.getCandlesThrough(symbol, timeframe, limit, through).catch(() => undefined);
      const recovered = bounded && computeIndicatorSnapshot(bounded, timeframe, now, key);
      if (recovered?.status === "valid") incMetric("signals:indicator_closed_window_recovered");
      snapshot = { ...(recovered ?? snapshot), candleRead: { through, rollingCount: candles.length, boundedCount: bounded?.length, recovered: recovered?.status === "valid" } };
    }
    if (scope(symbol, timeframe, limit, Date.now()).key !== key) {
      d.indicatorShadow = { ...missing, status: "invalid", reason: "source_or_boundary_changed" };
      return { usedBudget };
    }
    d.indicatorShadow = bindIndicatorSource({ ...snapshot, symbol: d.symbol }, d, route);
    if (snapshot.status === "valid") {
      snapshots.set(key, timeframe, now, ttlMs ?? duration, snapshot);
    } else {
      failures.set(key, timeframe, now, 10000, snapshot);
    }
  } catch {
    d.indicatorShadow = { ...missing, status: "fetch_error", reason: "indicator_fetch_failed" };
    failures.set(key, timeframe, now, 10000, d.indicatorShadow);
  }
  return { usedBudget };
}

/** On-demand verified closed-indicator refresh for a single high-grade candidate when a 15m boundary just rolled over. */
export async function refreshSingleScannerIndicator(item: MarketData, now = Date.now()): Promise<MarketData> {
  if (item.assetClass === "tokenized_equity_spot") return item;
  const timeframe = "15m";
  const limit = 120;
  const symbol = contract(item.symbol);
  const { key } = scope(symbol, timeframe, limit, now);
  if (!snapshots.get(key, now)) {
    let pending = inflightSingle.get(key);
    if (!pending) {
      const workItem: MarketData = { ...item };
      pending = fetchAndCacheIndicatorSnapshot(workItem, timeframe, limit, undefined, true)
        .then(() => undefined)
        .finally(() => {
          inflightSingle.delete(key);
        });
      inflightSingle.set(key, pending);
    }
    await pending;
  }
  return prepareScannerIndicators([item], Date.now())[0];
}

export async function attachIndicators(items:MarketData[],
  opts?:{timeframe?:string;ttlMs?:number;fetchLimit?:number;maxFetchesPerRun?:number}):Promise<void>{
  const timeframe=opts?.timeframe??"15m", limit=Math.max(60,Math.min(500,opts?.fetchLimit??120));
  let budget=Math.max(1,opts?.maxFetchesPerRun??20);
  let mode:"whitelist"|"blacklist"="whitelist", allowed:string[]=[];
  try {mode=await getSymbolFilterMode();allowed=await getAllowedSymbols();} catch {}
  const allowedSet=new Set(allowed.map(base));
  const pool=mode==="blacklist"?new Set((discoveryReader.read("indicators")?.symbols??[]).map(base)):null;
  const eligible=items.filter(d=>{
    const name=base(d.symbol);
    if(allowedSet.has(name) && (!pool || pool.has(name)))return true;
    d.indicatorShadow={schema:"closed-indicators-v1",timeframe,sourceKey:"unknown",observedAt:Date.now(),status:"missing",reason:"outside_indicator_universe"};
    return false;
  });
  if(!eligible.length)return;
  // Prioritize major symbols first after 15m boundary rollovers while preserving round-robin fairness within each group.
  const start=cursor%eligible.length;
  const rotated=eligible.map((_,i)=>eligible[(start+i)%eligible.length]);
  const ordered=[
    ...rotated.filter(d=>getSymbolTier(d.symbol)==="major"),
    ...rotated.filter(d=>getSymbolTier(d.symbol)!=="major"),
  ];
  for(let i=0;i<ordered.length;i++){
    const d=ordered[i], symbol=contract(d.symbol), now=Date.now();
    const {key,route}=scope(symbol,timeframe,limit,now);
    const cached=snapshots.get(key,now) ?? failures.get(key,now);
    if(cached){d.indicatorShadow=bindIndicatorSource({...cached,symbol:d.symbol},d,route);continue;}
    const missing:IndicatorSnapshot={schema:"closed-indicators-v1",timeframe,sourceKey:key,observedAt:now,status:"missing"};
    if(budget<=0){
      d.indicatorShadow={...missing,status:"budget_exhausted",reason:"fetch_budget_exhausted"};
      failures.set(key,timeframe,now,1000,d.indicatorShadow);
      continue;
    }
    const origIdx=eligible.indexOf(d);
    if(origIdx>=0)cursor=origIdx+1;
    const {usedBudget}=await fetchAndCacheIndicatorSnapshot(d,timeframe,limit,opts?.ttlMs,budget>1);
    budget-=usedBudget;
  }
}
