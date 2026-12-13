import { quantTimeframeMs } from "./timeframe";
import { assertMinuteScalpTiming } from "./minuteScalp";
import type { DynamicReduceObservation } from "./dynamicReduceEvent";
import type { ShadowAccountState,valueShadowAccount } from "./ruleShadowAccount";
import type { ResearchFunding } from "./researchFunding";
import { assertMarkPriceObservation } from "../services/markPriceObservation";
import type { QuantRuleVersion } from "./ruleRegistry";
import { evaluateResearchStrategies, type QuantSignal } from "./strategies";
import { quantRiskMargin } from "./entryPlan";
import { entryDeviationLimit, quantEntryDeviationLimits } from "./entryGuard";
import { allocateQuantRisk } from "./portfolio";
import { createQuantExitPolicy, quantExitAtPrice, type QuantExitPolicy } from "./exitPolicy";
import { sizeQuantSimulation, validateSimulationInstrument, type SimulationInstrument } from "./simulationExecution";
import { advanceExitEvent, initialExitEventState, type ExitEvent, type ExitEventState, type SoftExitObservation } from "./exitEventState";
import { simulateExitFill } from "./exitFillSimulation";

type ShadowExitLifecycle={originalQuantity:number;state:ExitEventState;fees:number;pnl:number;
  legs:{at:number;price:number;quantity:number;fee:number;pnl:number;reason:string}[]};
export type ShadowPosition={signal:QuantSignal;entry:number;quantity:number;openedAt:number;policy:QuantExitPolicy;simulation?:ReturnType<typeof sizeQuantSimulation>;exitLifecycle?:ShadowExitLifecycle};
export type ShadowArm={position?:ShadowPosition;lastBar?:number;day?:number;dayLoss?:number};
type Arm=ShadowArm;
export type ShadowAccountControl={halt:boolean;entryAllowed:boolean;admit:(position:ShadowPosition)=>void};
export type ShadowState={protocol?:number;candidate:Arm;baseline:Arm;errors:number;gaps:number;precisionErrors?:number;exitCoverage?:{observations:number;missing:number;reviewSubstitutes:number};
 accounts?:Record<"candidate"|"baseline",ShadowAccountState>;accountCoverage?:{observations:number;missing:number};
 accountSummary?:Partial<Record<"candidate"|"baseline",ReturnType<typeof valueShadowAccount>|null>>};
export type ShadowObservation={observedAt:number;source:string;raw:any[];hourly:any[];
  funding?:ResearchFunding|null;
  instrument?:SimulationInstrument|null;
  /** Absent in historical inputs; explicit evidence opts into mark-trigger semantics. */
  priceEvidence?:ExitEvent["priceEvidence"];
  marketObservedAt?:number;
  /** Protocol 4 only: captured inputs are persisted by the caller, never acquired during replay. */
  exits?:Partial<Record<"candidate"|"baseline",{soft?:SoftExitObservation;dynamic?:DynamicReduceObservation;filledQuantity?:number}>>;
  quote:{price:number;bid:number;ask:number;bidDepth:number;askDepth:number;requestedAt?:number}};

export function recordShadowPrecision(state:ShadowState,version:QuantRuleVersion,input:ShadowObservation){
  if(state.protocol!==3&&state.protocol!==4&&state.protocol!==5)return;
  const errors=state.precisionErrors;
  if(errors===undefined||!Number.isSafeInteger(errors)||errors<0)throw new Error("影子数量约束状态损坏");
  try{validateSimulationInstrument(input.instrument,`${version.symbol}_USDT`,input.source,input.observedAt);}
  catch{state.precisionErrors=errors+1;}
}

export function advanceRuleShadowArm(arm:Arm,name:string,version:QuantRuleVersion,input:ShadowObservation,startedAt:number,stopping:boolean,protocol:2|3|4,account?:ShadowAccountControl) {
  if(account&&protocol!==4)throw new Error("旧影子协议不能隐式接入账户控制");
  const c={...version.config,selection:"rules" as const,execution:"paper" as const,strategies:[version.proposal.strategy]};
  const {quote:q,observedAt:now}=input,day=Math.floor((now+28800000)/86400000);
  if(arm.day!==day){arm.day=day;arm.dayLoss=0;}
  const evidence=protocol===4?input.priceEvidence:undefined;
  if(evidence) {
    if(evidence.protocol!==1||evidence.contract!==`${version.symbol}_USDT`||evidence.source!==input.source)
      throw new Error("影子标记价证据与试验身份不一致");
    if(evidence.mark) {
      assertMarkPriceObservation(evidence.mark,evidence.contract,input.source,now);
      if(evidence.fallback!==undefined)throw new Error("影子标记价与回退证据冲突");
    } else if(evidence.fallback!=="mark_unavailable")throw new Error("影子标记价缺口必须显式记录");
  }
  const marketTime=protocol===4?(input.marketObservedAt??now):now;
  if(!Number.isSafeInteger(marketTime)||marketTime>now||now-marketTime>15000||
    (input.marketObservedAt!==undefined&&protocol===4&&!evidence))throw new Error("影子行情采集时间无效或过期");
  const triggerPrice=evidence?.mark?.price??q.price;
  const events:any[]=[],trades:any[]=[];
  const hadPosition=!!arm.position;
  if(arm.position && protocol===4) {
    const p=arm.position,lifecycle=p.exitLifecycle;
    if(!lifecycle || !p.simulation)throw new Error("影子退出状态或数量证据缺失，不能升级旧持仓协议");
    const exitInput=input.exits?.[name as "candidate"|"baseline"];
    const event={positionId:lifecycle.state.positionId,openedAt:p.openedAt,observedAt:now,entry:p.entry,leverage:c.leverage,
      quantity:p.quantity,side:p.signal.side,triggerPrice,priceSource:evidence?.mark?"mark" as const:"last" as const,policy:p.policy,
      ...(evidence?{priceEvidence:evidence}:{}),
      expiresAt:p.openedAt+p.policy.maxHoldingHours*3600000,...(exitInput?.soft&&(!evidence||evidence.mark)?{soft:exitInput.soft}:{}),
      ...(exitInput?.dynamic&&(!evidence||evidence.mark)?{dynamic:exitInput.dynamic}:{}),
      ...(account?.halt?{accountExit:true}:{}),
      ...(stopping?{requestedExit:"shadow_stopped" as const}:{})};
    const quote={exit:(p.signal.side==="long"?q.bid:q.ask)*(1+(p.signal.side==="long"?-1:1)*c.slippageBpsPerSide/10000),
      feeBps:c.feeBpsPerSide,rules:p.simulation.rules,...(exitInput?.filledQuantity!==undefined?{filledQuantity:exitInput.filledQuantity}:{})};
    const before=JSON.parse(JSON.stringify(lifecycle.state));
    const decision=advanceExitEvent(lifecycle.state,event),filled=simulateExitFill(decision,event,quote);
    lifecycle.state=filled.state;
    events.push({arm:name,kind:"exit_observation",entryBar:p.signal.barClose,event,quote,before,after:filled.state,
      candidates:decision.candidates,selected:decision.selected??null,coverage:decision.coverage,settlement:filled.settlement??null});
    if(filled.settlement) {
      const fill=filled.settlement;
      lifecycle.pnl+=fill.pnl;lifecycle.fees+=fill.fee;
      lifecycle.legs.push({at:now,price:quote.exit,quantity:fill.quantity,fee:fill.fee,pnl:fill.pnl,reason:decision.selected!.reason});
      arm.dayLoss=(arm.dayLoss||0)+Math.max(0,fill.exitFee-fill.grossPnl);
      p.quantity=fill.remaining;
      if(p.quantity===0) {
        const exit=lifecycle.legs.reduce((sum,leg)=>sum+leg.price*leg.quantity,0)/lifecycle.originalQuantity;
        trades.push({arm:name,entryBar:p.signal.barClose,entryTime:p.openedAt,exitTime:now,entry:p.entry,exit,quantity:lifecycle.originalQuantity,
          side:p.signal.side,pnl:lifecycle.pnl,fee:lifecycle.fees,reason:decision.selected!.reason,exitPolicy:p.policy,
          simulation:p.simulation,exitProtocol:1,exitLegs:lifecycle.legs});
        delete arm.position;
      }
    }
  } else if(arm.position) {
    const p=arm.position,exit=quantExitAtPrice(p.policy,q.price,now,p.openedAt+p.policy.maxHoldingHours*3600000);
    if(exit||stopping) {
      const price=(p.signal.side==="long"?q.bid:q.ask)*(1+(p.signal.side==="long"?-1:1)*c.slippageBpsPerSide/10000);
      const entryFee=p.entry*p.quantity*c.feeBpsPerSide/10000,fee=entryFee+price*p.quantity*c.feeBpsPerSide/10000;
      const pnl=(p.signal.side==="long"?price-p.entry:p.entry-price)*p.quantity-fee;
      arm.dayLoss=(arm.dayLoss||0)+Math.max(0,-(pnl+entryFee));
      trades.push({arm:name,entryBar:p.signal.barClose,entryTime:p.openedAt,exitTime:now,entry:p.entry,exit:price,quantity:p.quantity,
        side:p.signal.side,pnl,fee,reason:exit?.reason||"shadow_stopped",exitPolicy:p.policy,...(p.simulation?{simulation:p.simulation}:{})});
      delete arm.position;
    }
  }
  const duration=quantTimeframeMs(version.timeframe),bar=Math.floor(now/duration)*duration;
  if(!stopping&&bar>startedAt&&bar!==(arm.lastBar||0)) {
    if(Math.floor(marketTime/duration)!==Math.floor(now/duration)||Math.floor(marketTime/3600000)!==Math.floor(now/3600000)) {
      events.push({arm:name,bar,signal:null,reason:"退出观察跨越收盘边界，等待下一次完整行情"});
      return {trades,events};
    }
    arm.lastBar=bar;
    const result=evaluateResearchStrategies(version.symbol,input.raw,input.hourly,c,now,
      name==="candidate"?version.proposal.rules:version.baselineRules);
    const signal=result.signals[0];
    let reason=result.reason;
    if(signal) {
      if(account?.halt)reason="本组账户持续熔断";
      else if(account&&!account.entryAllowed)reason="本组账户估值不可用，暂停新增风险";
      else if(evidence&&!evidence.mark)reason="标记价缺失，暂停影子新增风险";
      else if(hadPosition)reason="本周期已有持仓，不重复开仓";
      else if((arm.dayLoss||0)>=c.maxDailyLossUsdt)reason="本组日亏损上限";
      else {
        try {
          if (signal.strategy === "minute_scalp") {
            if (q.requestedAt === undefined) throw new Error("分钟剥头皮缺少盘口请求时间证据");
            assertMinuteScalpTiming(signal, now, q.requestedAt);
          }
          const spread=(q.ask-q.bid)/((q.ask+q.bid)/2)*10000;
          const executable=signal.side==="long"?q.ask:q.bid;
          if(spread>c.maxSpreadBps||(signal.side==="long"?q.askDepth:q.bidDepth)<c.minDepthUsdt)throw new Error("盘口价差或深度不满足要求");
          const maxDeviationBps=entryDeviationLimit(signal.entry,executable,signal.side,quantEntryDeviationLimits(signal,c.execution,input.source));
          if(now>=signal.expiresAt||Math.abs(executable/signal.entry-1)*10000>maxDeviationBps)throw new Error("信号过期或价格偏离");
          const entry=executable*(1+(signal.side==="long"?1:-1)*c.slippageBpsPerSide/10000);
          const frozen={...signal,ruleProfile:"standard" as const};
          const margin=version.protocol===2?allocateQuantRisk(frozen,c,[],entry,c.leverage,arm.dayLoss||0).margin:quantRiskMargin(frozen,c,entry);
          if(margin<=1e-8)throw new Error("组合风险预算不足");
          if(margin>c.maxTotalMarginUsdt)throw new Error("保证金预算不足");
          let simulation:ReturnType<typeof sizeQuantSimulation>|undefined;
          if(protocol===3||protocol===4){
            const info=validateSimulationInstrument(input.instrument,`${version.symbol}_USDT`,input.source,now);
            if(info.maxLeverage!==null&&c.leverage>info.maxLeverage)throw new Error("固定版本杠杆超过影子合约上限");
            simulation=sizeQuantSimulation(info,entry,margin,c.leverage);
          }
          const quantity=simulation?.quantity??margin*c.leverage/entry;
          const policy=createQuantExitPolicy(frozen,c,entry,c.leverage,{...version.exitRisk,maxHoldingHours:Math.min(version.exitRisk.maxHoldingHours,signal.maxHoldingHours)});
          const proposed={signal:frozen,entry,quantity,openedAt:now,policy,...(simulation?{simulation}:{})};
          account?.admit(proposed);
          arm.position=proposed;
          if(protocol===4)arm.position.exitLifecycle={originalQuantity:quantity,
            state:initialExitEventState(`${name}:${signal.barClose}`,now),fees:0,pnl:0,legs:[]};
          arm.dayLoss=(arm.dayLoss||0)+entry*quantity*c.feeBpsPerSide/10000;reason="影子开仓";
        }catch(error){reason=String(error);}
      }
    }
    events.push({arm:name,bar,signal:signal||null,reason});
  }
  return {trades,events};
}

export function recordShadowExitCoverage(state:ShadowState,events:any[]) {
  if(state.protocol!==4&&state.protocol!==5)return;
  const c=state.exitCoverage;
  if(!c||!Object.values(c).every(n=>Number.isSafeInteger(n)&&n>=0))throw new Error("影子退出覆盖状态损坏");
  for(const e of events)if(e.kind==="exit_observation") {
    c.observations++;
    const needsSoft=!e.selected||["protective_stop","trailing_stop","partial_profit"].includes(e.selected.reason);
    if(needsSoft&&!e.event.soft)c.missing++;
    if(e.event.soft?.evidence?.reviewMode==="fixed_hold_substitute")c.reviewSubstitutes++;
  }
}
