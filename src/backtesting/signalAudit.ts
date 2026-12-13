import type { OhlcvCandle } from './intelligentBacktest';
export type AuditFeature = { index:number; time:number; atrPct:number; regime:number; slot:number; raw:boolean };
/** Fixed past-only matches; no outcome fields accepted or used. */
export function matchAuditControls(event:AuditFeature,pool:AuditFeature[],maxHorizon=16):AuditFeature[] {
 const candidates=pool.filter(c=>!c.raw&&c.index+maxHorizon<event.index&&event.time-c.time<=7*86400000&&c.slot===event.slot&&c.regime===event.regime&&c.atrPct/event.atrPct>=.8&&c.atrPct/event.atrPct<=1.25)
  .sort((a,b)=>Math.abs(Math.log(a.atrPct/event.atrPct))-Math.abs(Math.log(b.atrPct/event.atrPct))||b.index-a.index);
 const result:AuditFeature[]=[];
 for(const c of candidates) {if(result.every(r=>Math.abs(r.index-c.index)>maxHorizon))result.push(c);if(result.length===3)break;}
 return result;
}
/** Notional event study: next open to fixed horizon close, not an executable portfolio. */
export function auditEventReturn(candles:OhlcvCandle[],index:number,bars:number,side:'long'|'short',feeRate:number,slippagePct:number,fundingHours=8) {
 if(index+bars>=candles.length)return null;
 const sign=side==='long'?1:-1,rawEntry=candles[index+1].open,rawExit=candles[index+bars].close;
 const entry=rawEntry*(1+sign*slippagePct/100),exit=rawExit*(1-sign*slippagePct/100);
 const gross=sign*(rawExit/rawEntry-1)*100,executionGross=sign*(exit/entry-1)*100;
 const fees=feeRate*100*(1+exit/entry);
 let funding=0,rawEntryFunding=0;
 for(let j=index+1;j<=index+bars;j++) {
  const rate=Number(candles[j-1].funding_rate);
  if(!Number.isFinite(rate))throw new Error('Missing funding cannot be silently treated as zero');
  const accrual=sign*rate*100*(candles[j].timestamp-candles[j-1].timestamp)/3600000/fundingHours*(j===index+1?rawEntry:candles[j-1].close)/entry;
  funding+=accrual;rawEntryFunding+=accrual*entry/rawEntry;
 }
 const window=candles.slice(index+1,index+bars+1);
 return {gross,zeroSlippageNet:gross-feeRate*100*(1+rawExit/rawEntry)-rawEntryFunding,net:executionGross-fees-funding,slippage:gross-executionGross,fees,funding,
  mfe:Math.max(0,...window.map(c=>sign*((sign>0?c.high:c.low)/rawEntry-1)*100)),
  mae:Math.min(0,...window.map(c=>sign*((sign>0?c.low:c.high)/rawEntry-1)*100))};
}
