import { createHash } from "node:crypto";
import { replayExitObservations, type ExitObservationRow } from "./exitObservationReplay";
import { fundingQuantityRange, validateFundingQuantityTimeline, type FundingQuantityLeg } from "./fundingQuantityTimeline";
import { validateResearchFunding, researchFundingCash, type ResearchFunding } from "./researchFunding";

export type PaperFundingPosition={id:unknown;symbol:unknown;side:unknown;status:unknown;entry:unknown;quantity:unknown;
  opened_at:unknown;closed_at:unknown;pnl:unknown;entry_payload:unknown};

/** Read-only closed-position cost audit; original trade P&L is never rewritten. */
export function auditPaperExitFunding(position:PaperFundingPosition,rows:ExitObservationRow[],value:ResearchFunding,maximumRows=20000) {
  return auditFunding(position,rows,value,maximumRows,false);
}
export function auditPaperFundingAtObservation(position:PaperFundingPosition,rows:ExitObservationRow[],value:ResearchFunding,maximumRows=20000) {
  return auditFunding(position,rows,value,maximumRows,true);
}
function auditFunding(position:PaperFundingPosition,rows:ExitObservationRow[],value:ResearchFunding,maximumRows:number,allowOpen:boolean) {
  const open=allowOpen&&position.status==="open";
  const replay=replayExitObservations(rows,maximumRows);
  if(!replay.verified||replay.positions!==1||replay.closedPositions!==(open?0:1)||(!open&&position.status!=="closed"))
    throw new Error("纸面资金费需要完整可重放的已结清持仓");
  const id=String(position.id),entryTime=Number(position.opened_at),exitTime=open?Number(rows.at(-1)!.observed_at):Number(position.closed_at);
  const original=typeof rows[0].payload==="string"?JSON.parse(rows[0].payload):rows[0].payload as any;
  const lastPayload=rows.at(-1)!.payload;
  const last=typeof lastPayload==="string"?JSON.parse(lastPayload):lastPayload as any;
  const quantity=original.event.quantity,remaining=last.settlement?.remaining??last.event.quantity;
  const payload=typeof position.entry_payload==="string"?JSON.parse(position.entry_payload):position.entry_payload as any;
  const source=payload?.simulation?.source;
  if(!source||!['long','short'].includes(String(position.side))||(!open&&position.pnl===null)||!Number.isFinite(Number(position.pnl)))
    throw new Error("纸面资金费缺少原始开仓来源或盈亏");
  const funding=validateResearchFunding(value,entryTime,exitTime);
  if(funding.source!==source||funding.contract!==`${position.symbol}_USDT`)
    throw new Error("纸面资金费来源或合约不匹配");
  const legs:FundingQuantityLeg[]=[];
  for(const row of rows) {
    const p=typeof row.payload==="string"?JSON.parse(row.payload):row.payload as any;
    if(row.position_id!==id||p.event.openedAt!==entryTime||p.event.entry!==Number(position.entry)||p.event.side!==position.side)
      throw new Error("纸面资金费持仓身份与事件不匹配");
    if(p.settlement)legs.push({at:p.event.observedAt,quantity:p.settlement.quantity,lastHeldAt:p.before.lastObservedAt||entryTime});
  }
  if((open?remaining:quantity)!==Number(position.quantity)||replay.netPnl!==Number(position.pnl))throw new Error("纸面资金费原始数量或盈亏不匹配");
  const timeline={entryTime,exitTime,quantity,quantityLegs:legs,...(open?{remainingQuantity:remaining}:{})};
  validateFundingQuantityTimeline(timeline);
  const cashFlows=funding.events.filter(e=>e.t>=entryTime&&e.t<=exitTime).map(e=>{
    if(e.r!==0&&e.markPrice===undefined)throw new Error("纸面资金费缺少结算标记价格");
    const range=fundingQuantityRange(timeline,e.t),side=position.side as "long"|"short";
    const used=((side==="long"?-1:1)*e.r<0)?range.max:range.min;
    const price=e.markPrice??1;
    return {at:e.t,rate:e.r,rateType:e.rateType,markPrice:e.markPrice??null,quantityMin:range.min,quantityMax:range.max,quantity:used,
      cash:researchFundingCash(e,side,used,{high:price,low:price},false,1).cash+0,
      stressCash:researchFundingCash(e,side,used,{high:price,low:price},false,2).cash+0};
  });
  const net=cashFlows.reduce((n,e)=>n+e.cash,0),stressNet=cashFlows.reduce((n,e)=>n+e.stressCash,0);
  if(![net,stressNet,replay.netPnl!+net,replay.netPnl!+stressNet].every(Number.isFinite))throw new Error("纸面资金费汇总溢出");
  return {protocol:1,verified:true,...(open?{open:true,remainingQuantity:remaining}:{}),positionId:id,source,contract:funding.contract,from:entryTime,through:exitTime,
    exitEvidenceDigest:replay.evidenceDigest,fundingDigest:createHash("sha256").update(JSON.stringify(funding)).digest("hex"),
    originalPnl:replay.netPnl,fees:replay.fees,fundingCash:net,netPnl:replay.netPnl!+net,stressPnl:replay.netPnl!+stressNet,
    paid:cashFlows.reduce((n,e)=>n+Math.max(0,-e.cash),0),received:cashFlows.reduce((n,e)=>n+Math.max(0,e.cash),0),cashFlows,
    automaticPromotionEligible:false,actualAccountAttribution:false,
    limitations:[...(replay.limitations??[]),"funding_is_separate_historical_audit","funding_not_booked_by_readonly_audit"]};
}
