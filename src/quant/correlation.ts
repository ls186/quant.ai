import { createHash } from "node:crypto";
import { closedRegimeCandles } from "../utils/closedRegimeCandles";
import type { QuantExposure } from "./portfolio";
import type { QuantSignal } from "./strategies";

export const QUANT_CORRELATION_POLICY = Object.freeze({ protocol: 1, hours: 72, threshold: 0.75 });
type Node = Pick<QuantExposure,"symbol"|"side">;
export type CorrelationSeries = { returns: number[]; hash: string; end: number };
export type QuantCorrelation = {
  protocol: number; asOf: number; threshold: number; hours: number; usedRisk: number;
  members: Node[];
  inputs: {symbol:string;hash:string|null;end:number|null;returns?:number[];error?:string}[];
  pairs: {a:Node;b:Node;correlation:number|null;directional:number|null;linked:boolean;reason:string}[];
};
const symbolKey=(symbol:string)=>symbol.replace(/_USDT$/i,"").toUpperCase();
const key=(node:Node)=>`${symbolKey(node.symbol)}:${node.side}`;

/** Only matching, fully closed hourly bars; levels are converted to log returns before comparison. */
export function correlationSeries(raw:any[],now:number):CorrelationSeries{
  const rows=closedRegimeCandles(raw,3600000,now,QUANT_CORRELATION_POLICY.hours+1).slice(-QUANT_CORRELATION_POLICY.hours-1);
  const prices=rows.map(r=>Number(r.c)),returns=prices.slice(1).map((p,i)=>Math.log(p/prices[i]));
  if(returns.some(r=>!Number.isFinite(r)))throw new Error("相关性收益序列无效");
  const end=Math.floor(now/3600000)*3600000;
  return {returns,end,hash:createHash("sha256").update(JSON.stringify({end,returns})).digest("hex")};
}
function pearson(a:CorrelationSeries|undefined,b:CorrelationSeries|undefined){
  if(!a||!b||a.end!==b.end||a.returns.length!==QUANT_CORRELATION_POLICY.hours||b.returns.length!==a.returns.length)return null;
  const n=a.returns.length,ma=a.returns.reduce((x,y)=>x+y,0)/n,mb=b.returns.reduce((x,y)=>x+y,0)/n;
  let covariance=0,va=0,vb=0;
  for(let i=0;i<n;i++){const x=a.returns[i]-ma,y=b.returns[i]-mb;covariance+=x*y;va+=x*x;vb+=y*y;}
  if(va<=1e-16||vb<=1e-16)return null;
  const result=covariance/Math.sqrt(va*vb);
  return Number.isFinite(result)?Math.max(-1,Math.min(1,result)):null;
}

/** Connected positions share a budget. Missing/constant series never count as diversification. */
export async function quantCorrelation(signal:Pick<QuantSignal,"symbol"|"side">,exposures:QuantExposure[],
  candles:(symbol:string)=>Promise<any[]>,now=Date.now()):Promise<QuantCorrelation>{
  const nodes:Node[]=[{symbol:symbolKey(signal.symbol),side:signal.side}];
  for(const p of exposures)if(!nodes.some(n=>key(n)===key(p)))nodes.push({symbol:symbolKey(p.symbol),side:p.side});
  const series=new Map<string,CorrelationSeries>(),inputs:QuantCorrelation["inputs"]=[],pairs:QuantCorrelation["pairs"]=[];
  // No pair is needed for the first position; its own risk still uses the group cap.
  if(nodes.length>1){
    const symbols=[...new Set(nodes.map(n=>n.symbol))].sort();
    const results=await Promise.all(symbols.map(async symbol=>{
      try{return {symbol,data:correlationSeries(await candles(symbol),now)};}
      catch(error){return {symbol,error:String(error).slice(0,240)};}
    }));
    for(const r of results){if(r.data)series.set(r.symbol,r.data);inputs.push({symbol:r.symbol,hash:r.data?.hash??null,end:r.data?.end??null,...(r.data?{returns:r.data.returns}:{}),...(r.error?{error:r.error}:{})});}
  }
  const linked=new Map(nodes.map(n=>[key(n),new Set<string>()]));
  for(let i=0;i<nodes.length;i++)for(let j=i+1;j<nodes.length;j++){
    const a=nodes[i],b=nodes[j],correlation=a.symbol===b.symbol?1:pearson(series.get(a.symbol),series.get(b.symbol));
    const directional=correlation===null?null:correlation*(a.side===b.side?1:-1);
    const connects=directional===null||directional>=QUANT_CORRELATION_POLICY.threshold;
    if(connects){linked.get(key(a))!.add(key(b));linked.get(key(b))!.add(key(a));}
    pairs.push({a,b,correlation,directional,linked:connects,reason:directional===null?"样本缺失或收益无波动，保守合组":connects?"方向调整后相关性达到阈值":"未达到本组阈值，仍计入总组合风险"});
  }
  const group=new Set([key(nodes[0])]),queue=[key(nodes[0])];
  for(let i=0;i<queue.length;i++)for(const other of linked.get(queue[i])||[])if(!group.has(other)){group.add(other);queue.push(other);}
  const usedRisk=exposures.filter(p=>group.has(key(p))).reduce((sum,p)=>sum+p.risk,0);
  return {protocol:QUANT_CORRELATION_POLICY.protocol,asOf:now,hours:QUANT_CORRELATION_POLICY.hours,threshold:QUANT_CORRELATION_POLICY.threshold,
    usedRisk,members:nodes.filter(n=>group.has(key(n))),inputs,pairs};
}
