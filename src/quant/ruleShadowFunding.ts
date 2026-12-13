import { fundingQuantityRange, validateFundingQuantityTimeline, type FundingQuantityLeg } from "./fundingQuantityTimeline";
import type { QuantRuleVersion } from "./ruleRegistry";
import type { QuantSignal } from "./strategies";
import { allocateQuantRisk } from "./portfolio";
import { researchFundingCash, validateResearchFunding, type ResearchFunding } from "./researchFunding";

export type ShadowEntryEvidence = {arm:"candidate"|"baseline";signal:QuantSignal;entry:number;quantity:number;openedAt:number;priorDailyLoss:number};
export type ShadowClosedEvidence = {arm:"candidate"|"baseline";entryTime:number;exitTime:number;quantity:number;side:"long"|"short";pnl:number;lastHeldAt:number;quantityLegs?:FundingQuantityLeg[]};
const cashDay=(time:number)=>Math.floor((time+28800000)/86400000);

/** Post-trial cost audit. Preserve observed fills; reject paths that funding would have made unaffordable. */
export function auditShadowFunding(version:QuantRuleVersion,source:string,from:number,through:number,
  value:ResearchFunding,entries:ShadowEntryEvidence[],trades:ShadowClosedEvidence[],quantityMode:"constant"|"segmented"="constant") {
  const funding=validateResearchFunding(value,from,through);
  if(funding.source!==source||funding.contract!==`${version.symbol}_USDT`)throw new Error("影子资金费来源或合约与试验不一致");
  if(quantityMode==="segmented") {
    const matched=new Set<ShadowEntryEvidence>(),lastExit=new Map<string,number>();
    for(const trade of [...trades].sort((a,b)=>a.entryTime-b.entryTime)) {
      validateFundingQuantityTimeline(trade);
      if(trade.entryTime<from||trade.exitTime>through||!Number.isFinite(trade.pnl))throw new Error("资金费持仓区间或盈亏无效");
      const matches=entries.filter(e=>e.arm===trade.arm&&e.openedAt===trade.entryTime);
      if(matches.length!==1||matches[0].quantity!==trade.quantity||matches[0].signal.side!==trade.side||matched.has(matches[0]))throw new Error("资金费开平仓数量证据不匹配");
      if(trade.entryTime<=(lastExit.get(trade.arm)??-Infinity))throw new Error("资金费同组持仓区间重叠");
      matched.add(matches[0]);lastExit.set(trade.arm,trade.exitTime);
    }
    if(matched.size!==entries.length)throw new Error("资金费开仓证据缺少完整退出数量时间线");
  }
  const payments:{arm:string;t:number;paid:number}[]=[];
  const outcomes=trades.map(trade=>{
    const cashFlows=funding.events.filter(e=>e.t>=trade.entryTime&&e.t<=trade.exitTime).map(event=>{
      // A sampled ticker is not the settlement mark. Refuse to use it as exact valuation evidence.
      if(event.r!==0&&event.markPrice===undefined)throw new Error("影子资金费缺少结算标记价格，不能完成成本复核");
      const range=quantityMode==="segmented"?fundingQuantityRange(trade,event.t):undefined;
      const ambiguous=range?range.min!==range.max:event.t===trade.entryTime||event.t>trade.lastHeldAt;
      const paying=(trade.side==="long"?-1:1)*event.r<0;
      const quantity=range?(paying?range.max:range.min):trade.quantity;
      const price=event.markPrice??1;
      const normal=researchFundingCash(event,trade.side,quantity,{high:price,low:price},range?false:ambiguous,1);
      const stress=researchFundingCash(event,trade.side,quantity,{high:price,low:price},range?false:ambiguous,2);
      payments.push({arm:trade.arm,t:event.t,paid:Math.max(0,-normal.cash)});
      return {t:event.t,rate:event.r,rateType:event.rateType,price:event.markPrice??null,ambiguous,...(range?{quantityMin:range.min,quantityMax:range.max,quantity}:{}),cash:normal.cash,stressCash:stress.cash};
    });
    const net=cashFlows.reduce((n,e)=>n+e.cash,0),stressNet=cashFlows.reduce((n,e)=>n+e.stressCash,0);
    return {arm:trade.arm,entryTime:trade.entryTime,exitTime:trade.exitTime,originalPnl:trade.pnl,pnl:trade.pnl+net,stressPnl:trade.pnl+stressNet,
      paid:cashFlows.reduce((n,e)=>n+Math.max(0,-e.cash),0),received:cashFlows.reduce((n,e)=>n+Math.max(0,e.cash),0),cashFlows};
  });
  const budgetViolations=entries.flatMap(entry=>{
    const fundingPaid=payments.filter(p=>p.arm===entry.arm&&p.t<=entry.openedAt&&cashDay(p.t)===cashDay(entry.openedAt)).reduce((n,p)=>n+p.paid,0);
    const allowed=allocateQuantRisk(entry.signal,version.config,[],entry.entry,version.config.leverage,entry.priorDailyLoss+fundingPaid);
    const requested=entry.quantity*entry.entry;
    return requested<=allowed.notional+1e-8?[]:[{arm:entry.arm,entryTime:entry.openedAt,fundingPaid,requestedNotional:requested,allowedNotional:allowed.notional}];
  });
  const metrics=(arm:string)=>outcomes.filter(t=>t.arm===arm).reduce((m,t)=>({trades:m.trades+1,pnl:m.pnl+t.pnl,stressPnl:m.stressPnl+t.stressPnl,paid:m.paid+t.paid,received:m.received+t.received}),
    {trades:0,pnl:0,stressPnl:0,paid:0,received:0});
  const candidate=metrics("candidate"),baseline=metrics("baseline");
  const checks={currentAllocation:version.protocol===2,dailyBudgets:budgetViolations.length===0,positive:candidate.pnl>0,
    beatsBaseline:candidate.pnl>baseline.pnl,positiveFundingStress:candidate.stressPnl>0,beatsBaselineFundingStress:candidate.stressPnl>baseline.stressPnl};
  return {protocol:quantityMode==="segmented"?2:1,source,from,through,...(quantityMode==="segmented"?{quantityTimelineVerified:true}:{}),events:funding.events.length,candidate,baseline,checks,budgetViolations,outcomes,
    passed:Object.values(checks).every(Boolean),model:"historical_settlement_events",actualAccountAttribution:false,
    limitations:quantityMode==="segmented"?["按已核验的分笔退出与观察边界计算剩余数量，不改写影子成交", "边界付款按最大可能数量、收款按确定剩余数量计算；不是实际账户账单", "资金费压力仅将付款加倍、收款减半；动态退出、真实价格源及组合竞争仍需单独验收"]:["这是试验结束后的历史资金费模拟复核，不是实际账户账单；不改写原始影子成交", "边界或平仓前最后一个观察间隔只计可能付款，不计不确定收款；缺少结算标记价时拒绝复核", "资金费压力仅将付款加倍、收款减半；未重放全成本压力、合约精度、部分成交或组合竞争"]};
}
