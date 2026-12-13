import { createHash } from "node:crypto";
import { advanceRuleShadowArm,type ShadowArm,type ShadowPosition,type ShadowObservation } from "./ruleShadowEngine";
import type { QuantRuleVersion } from "./ruleRegistry";
import { evaluateAccountSafetySnapshot,type AccountSafetySnapshot,type AccountSafetyReason } from "./accountSafetyMath";
import { validateResearchFunding,type ResearchFunding } from "./researchFunding";
import { fundingQuantityRange,validateFundingQuantityTimeline,type FundingQuantityLeg } from "./fundingQuantityTimeline";
import { assertMarkPriceObservation } from "../services/markPriceObservation";
import { allocateQuantRisk } from "./portfolio";

const hash=(v:unknown)=>createHash("sha256").update(JSON.stringify(v)).digest("hex");
/** validateResearchFunding sorts events by time; preserve inclusive boundaries and equal-time order. */
function firstFundingAt(events:ResearchFunding["events"],at:number) {
  let low=0,high=events.length;
  while(low<high){const middle=low+Math.floor((high-low)/2);if(events[middle].t<at)low=middle+1;else high=middle;}
  return low;
}
type Position={id:string;entryTime:number;entry:number;side:"long"|"short";quantity:number;remaining:number;
  margin:number;feeBps:number;realized:number;closedAt?:number;legs:FundingQuantityLeg[]};
export type ShadowAccountState={protocol:1;source:string;contract:string;startedAt:number;initialEquity:number;
  policy:AccountSafetySnapshot["policy"];peakEquity:number;halt:{reason:AccountSafetyReason;at:number}|null;
  positions:Position[];funding?:ResearchFunding;fundingPaid?:{day:number;amount:number};observedAt?:number};
export type AccountShadowArm={trading:ShadowArm;account:ShadowAccountState};
export function createShadowAccount(source:string,contract:string,startedAt:number,initialEquity:number,policy:AccountSafetySnapshot["policy"]):ShadowAccountState {
  if(!/^(binance|okx|gate):(live|testnet)$/.test(source)||!/^[A-Z0-9]+_USDT$/.test(contract)||!Number.isSafeInteger(startedAt)||startedAt<=0||!Number.isFinite(initialEquity)||initialEquity<=0)
    throw new Error("影子账户初始身份无效");
  evaluateAccountSafetySnapshot({protocol:1,currentEquity:initialEquity,initialEquity,peakEquity:initialEquity,policy});
  return {protocol:1,source,contract,startedAt,initialEquity,policy:structuredClone(policy),peakEquity:initialEquity,halt:null,positions:[]};
}
function newPosition(p:ShadowPosition,name:string,feeBps:number):Position {
  if(!p.simulation)throw new Error("影子账户缺少数量/保证金证据");
  return {id:`${name}:${p.signal.barClose}`,entryTime:p.openedAt,entry:p.entry,side:p.signal.side,quantity:p.quantity,remaining:p.quantity,
    margin:p.simulation.margin,feeBps,realized:0,legs:[]};
}
/** Recorded funding and marks only. No database, network, clock or runtime configuration reads. */
export function valueShadowAccount(account:ShadowAccountState,input:ShadowObservation,value:ResearchFunding|null) {
  const now=input.observedAt;
  if(account.protocol!==1||input.source!==account.source||!Number.isSafeInteger(now)||now<account.startedAt||account.positions.length>10000)
    throw new Error("影子账户来源、时间或容量无效");
  if(!value||value.through>now||now-value.through>120000)throw new Error("影子账户资金费缺失或过期");
  const funding=validateResearchFunding(value,account.startedAt,value.through);
  if(funding.source!==account.source||funding.contract!==account.contract)throw new Error("影子账户资金费来源不一致");
  if(account.funding&&(funding.through<account.funding.through||hash(funding.events.filter(e=>e.t<=account.funding!.through))!==hash(account.funding.events)))
    throw new Error("影子账户资金费历史前缀变化");
  const mark=input.priceEvidence?.mark;
  if(mark)assertMarkPriceObservation(mark,account.contract,account.source,now);
  let realized=0,unrealized=0,entryFee=0,margin=0,fundingCash=0,paidToday=0;
  const cashFlows:any[]=[],seen=new Set<string>(),day=Math.floor((now+28800000)/86400000);
  for(const p of account.positions) {
    if(seen.has(p.id)||!Number.isSafeInteger(p.entryTime)||p.entryTime<account.startedAt||p.entryTime>now||
      ![p.entry,p.quantity,p.margin].every(n=>Number.isFinite(n)&&n>0)||!Number.isFinite(p.remaining)||p.remaining<0||p.remaining>p.quantity||
      !Number.isFinite(p.realized)||!Number.isFinite(p.feeBps)||p.feeBps<0||!["long","short"].includes(p.side)||
      (p.remaining===0?(!p.closedAt||p.closedAt>now):p.closedAt!==undefined))throw new Error("影子账户持仓账损坏");
    seen.add(p.id);realized+=p.realized;
    if(p.remaining>0){
      if(!mark)throw new Error("影子账户未平仓缺少标记价");
      unrealized+=(mark.price-p.entry)*p.remaining*(p.side==="long"?1:-1);
      entryFee+=p.entry*p.remaining*p.feeBps/10000;margin+=p.margin*p.remaining/p.quantity;
    }
    if(p.entryTime>funding.through)continue;
    const through=Math.min(p.closedAt??funding.through,funding.through),legs=p.legs.filter(l=>l.at<=through);
    const remaining=p.closedAt!==undefined&&p.closedAt<=through?0:Math.max(0,p.quantity-legs.reduce((n,l)=>n+l.quantity,0));
    const timeline={entryTime:p.entryTime,exitTime:through,quantity:p.quantity,quantityLegs:legs,remainingQuantity:remaining};
    if(through>p.entryTime)validateFundingQuantityTimeline(timeline);
    for(let index=firstFundingAt(funding.events,p.entryTime);index<funding.events.length&&funding.events[index].t<=through;index++) {
      const e=funding.events[index];
      if(e.r!==0&&e.markPrice===undefined)throw new Error("影子账户资金费缺少结算标记价");
      const range=through===p.entryTime?{min:0,max:p.quantity}:fundingQuantityRange(timeline,e.t);
      const coefficient=(p.side==="long"?-1:1)*e.r,quantity=coefficient<0?range.max:range.min;
      const cash=coefficient*quantity*(e.markPrice??1)+0;
      fundingCash+=cash;if(Math.floor((e.t+28800000)/86400000)===day)paidToday+=Math.max(0,-cash);
      cashFlows.push({positionId:p.id,at:e.t,rateType:e.rateType,quantityMin:range.min,quantityMax:range.max,quantity,cash});
    }
  }
  const balance=account.initialEquity+realized-entryFee+fundingCash,equity=balance+unrealized,available=Math.min(balance,equity)-margin;
  if(![realized,unrealized,entryFee,margin,fundingCash,balance,equity,available,paidToday].every(Number.isFinite))throw new Error("影子账户金额溢出");
  const decision=evaluateAccountSafetySnapshot({protocol:1,currentEquity:equity,initialEquity:account.initialEquity,peakEquity:account.peakEquity,policy:account.policy});
  return {protocol:1,observedAt:now,source:account.source,realized,unrealized,entryFee,margin,fundingCash,paidToday,balance,equity,available,
    cashFlows,fundingDigest:hash(funding),decision,limitations:["historical_funding_not_actual_account_attribution","funding_delay_up_to_120_seconds","no_exchange_maintenance_margin_model"]};
}

/** Next account protocol adapter. Old protocol 4 entry point stays unchanged without explicit control. */
export function advanceAccountShadowArm(arm:AccountShadowArm,name:"candidate"|"baseline",version:QuantRuleVersion,input:ShadowObservation,
  stopping:boolean,funding:ResearchFunding|null) {
  const work=structuredClone(arm),a=work.account,now=input.observedAt;
  if(a.contract!==`${version.symbol}_USDT`||a.source!==input.source||now<=(a.observedAt??a.startedAt-1))throw new Error("影子账户身份或观察顺序无效");
  const open=a.positions.filter(p=>p.remaining>0),held=work.trading.position;
  if(open.length!==(held?1:0)||held&&(!held.exitLifecycle||!held.simulation||open[0].id!==held.exitLifecycle.state.positionId||
    open[0].entry!==held.entry||open[0].entryTime!==held.openedAt||open[0].side!==held.signal.side||open[0].remaining!==held.quantity||
    open[0].quantity!==held.exitLifecycle.originalQuantity||open[0].realized!==held.exitLifecycle.pnl||open[0].margin!==held.simulation.margin||
    open[0].feeBps!==version.config.feeBpsPerSide||open[0].legs.length!==held.exitLifecycle.legs.length))throw new Error("影子账户账本与当前持仓不一致");
  const day=Math.floor((now+28800000)/86400000);
  if(work.trading.day!==day){work.trading.day=day;work.trading.dayLoss=0;}
  let before:ReturnType<typeof valueShadowAccount>|undefined,error:string|undefined;
  try {
    before=valueShadowAccount(a,input,funding);
    a.peakEquity=before.decision.peakEquity;
    a.halt??=before.decision.selected?{reason:before.decision.selected,at:now}:null;
    const paid=a.fundingPaid?.day===day?a.fundingPaid.amount:0;
    if(before.paidToday<paid-1e-8)throw new Error("影子账户已入账付款回退");
    work.trading.dayLoss=(work.trading.dayLoss??0)+Math.max(0,before.paidToday-paid);
    a.fundingPaid={day,amount:before.paidToday};
    a.funding=structuredClone(funding!);
  }catch(e){error=String(e);}
  const prior=work.trading.position;
  const result=advanceRuleShadowArm(work.trading,name,version,input,a.startedAt,stopping,4,{halt:Boolean(a.halt),entryAllowed:Boolean(before&&!error),admit:p=>{
    const prospective=structuredClone(a);prospective.positions.push(newPosition(p,name,version.config.feeBpsPerSide));
    const valued=valueShadowAccount(prospective,input,funding);
    if(valued.available<0||valued.decision.selected)throw new Error("本组拟成交后账户资金不足或触发熔断");
    const extraPaid=Math.max(0,valued.paidToday-(before?.paidToday??0));
    const allowed=allocateQuantRisk(p.signal,version.config,[],p.entry,version.config.leverage,(work.trading.dayLoss??0)+extraPaid);
    if(p.entry*p.quantity>allowed.notional+1e-8)throw new Error("本组资金费占用开仓风险预算");
  }});
  for(const event of result.events)if(event.kind==="exit_observation"&&event.settlement) {
    const p=a.positions.find(p=>p.id===event.event.positionId);
    if(!p||p.remaining!==event.event.quantity)throw new Error("影子账户与退出持仓不一致");
    p.legs.push({at:now,quantity:event.settlement.quantity,lastHeldAt:event.before.lastObservedAt||p.entryTime});
    p.remaining=event.settlement.remaining;p.realized+=event.settlement.pnl;if(p.remaining===0)p.closedAt=now;
  }
  if(work.trading.position&&work.trading.position!==prior)a.positions.push(newPosition(work.trading.position,name,version.config.feeBpsPerSide));
  let after:ReturnType<typeof valueShadowAccount>|undefined;
  try {
    after=valueShadowAccount(a,input,funding);
    a.peakEquity=after.decision.peakEquity;a.halt??=after.decision.selected?{reason:after.decision.selected,at:now}:null;
    const paid=a.fundingPaid?.day===day?a.fundingPaid.amount:0;
    work.trading.dayLoss=(work.trading.dayLoss??0)+Math.max(0,after.paidToday-paid);
    a.fundingPaid={day,amount:after.paidToday};a.funding=structuredClone(funding!);
  }catch(e){error=String(e);}
  a.observedAt=now;
  result.events.push({arm:name,kind:"account_observation",before:before??null,after:after??null,error:error??null,halt:a.halt,stateDigest:hash(a)});
  Object.assign(arm,work);
  return result;
}
