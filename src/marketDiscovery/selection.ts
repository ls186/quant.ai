import type { CandidateEntry, CandidatePoolConfig } from "../scanner/dataAcquisition/candidatePoolManager";
import type { MarketSnapshot } from "../scanner/types";
import { selectDiscoveryCandidates } from "../scanner/dataAcquisition/discoveryRanking";
import type { Item, SelectionInput } from "./contracts";

const coarseBase = (s:string) => s.replace(/[-_]?USDT$/i,"").toUpperCase();
const fineBase = (s:string) => s.toUpperCase().replace("_USDT","").replace("-USDT","");

export interface PoolInput {
  rows: readonly { snapshot: MarketSnapshot; score:number; metrics:CandidateEntry["metrics"];
    gate:{minVolume24h:number; maxSpreadPct:number} }[];
  previous: readonly CandidateEntry[];
  mode: "blacklist"|"whitelist";
  allowed: ReadonlySet<string>;
  anchors: ReadonlySet<string>;
  listing: ReadonlyMap<string,number>;
  config: Readonly<CandidatePoolConfig>;
  slots:number;
  nowMs:number;updatedAt?:number;
}

// Reuse the observed metrics and per-symbol thresholds. No registry or clock reads.
export function selectPool(input:PoolInput): readonly CandidateEntry[] {
  const {mode,allowed,anchors,config:c,previous,nowMs}=input;
  const updatedAt=input.updatedAt??nowMs;
  const dynamic=mode==="blacklist";
  const ranked=input.rows.filter(({snapshot,metrics:m,gate})=>{
    const base=coarseBase(snapshot.symbol);
    if(!allowed.has(base)) return false;
    if(!dynamic) return true;
    return [snapshot.price,m.volume24h,m.priceChange24h,m.spreadPct].every(Number.isFinite)
      && snapshot.price>0 && m.volume24h>=gate.minVolume24h && m.spreadPct>=0
      && m.spreadPct<=gate.maxSpreadPct && (anchors.has(base)||Math.abs(m.priceChange24h)>=c.minAbsPriceChange);
  }).sort((a,b)=>b.score-a.score);
  let limit=c.maxPoolSize;
  if(c.autoAdjustPoolSize){
    const high=ranked.filter(r=>r.score>=60).length;
    limit=Math.min(limit, high>30?high:high>20?40:high>10?30:c.minPoolSize);
    if(c.volatilityBoost && ranked.slice(0,50).reduce((s,r)=>s+r.score/100,0)/50>0.6)
      limit=Math.min(c.maxPoolSize,Math.floor(limit*1.5));
  }
  const pool=new Map(previous.map(p=>[p.symbol,p]));
  type Row = typeof ranked[number] & Pick<CandidateEntry,"discoverySources">;
  let selected: Row[];
  if(dynamic){
    selected=selectDiscoveryCandidates(ranked,input.listing,{
      limit,topN:20,volumeTopN:c.discoveryVolumeTopN,gainersTopN:c.discoveryGainersTopN,
      losersTopN:c.discoveryLosersTopN,newTopN:c.discoveryNewTopN,newDays:c.discoveryNewDays,
      now:nowMs,stickySymbols:new Set(previous.map(p=>coarseBase(p.symbol))),
    });
  } else {
    const slots=Math.max(0,Math.min(input.slots,Math.floor(limit/3)));
    selected=ranked.slice(0,limit);
    if(slots && ranked.length>limit){
      const core=ranked.slice(0,limit-slots);
      const extra=ranked.slice(core.length).filter(r=>!pool.has(r.snapshot.symbol))
        .sort((a,b)=>b.metrics.momentum-a.metrics.momentum).slice(0,slots);
      const unique=new Map(core.map(r=>[r.snapshot.symbol,r]));
      for(const row of [...extra,...ranked]) if(!unique.has(row.snapshot.symbol)) unique.set(row.snapshot.symbol,row);
      selected=[...unique.values()].slice(0,limit);
    }
  }
  const fresh=new Set<string>();
  for(const r of selected){
    const symbol=r.snapshot.symbol;
    fresh.add(symbol);
    pool.set(symbol,{symbol,metrics:r.metrics,score:r.score,discoverySources:r.discoverySources,
      sourceTime:r.snapshot.timestamp,addedAt:pool.get(symbol)?.addedAt||updatedAt,lastUpdatedAt:updatedAt});
  }
  return [...pool.values()].filter(p=>fresh.has(p.symbol)||(!dynamic &&
    allowed.has(coarseBase(p.symbol)) && updatedAt-p.lastUpdatedAt<=c.candidateTtl));
}

function spread(row:Item){
  const bid=Number(row.bid), ask=Number(row.ask), mid=Number(row.price||(bid+ask)/2);
  return bid>0 && ask>=bid && mid>0 ? (ask-bid)/mid : 1;
}
export function prepareQuantView(input:SelectionInput,pool:readonly string[]|null):readonly Item[]{
  const allowed=new Set(input.allowed);
  const candidates=pool && new Set(pool.map(fineBase));
  const volume=(row:Item)=>Number(row.volumeAvg5m||row.volume5m||0);
  const sorted=input.rows.filter(row=>allowed.has(fineBase(row.symbol)) &&
    (!candidates || candidates.has(fineBase(row.symbol))))
    .sort((a,b)=>spread(a)-spread(b)||volume(b)-volume(a));
  return input.limit>0?sorted.slice(0,input.limit):sorted;
}
