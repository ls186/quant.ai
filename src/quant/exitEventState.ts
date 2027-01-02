import { advanceDynamicReduce, evaluateDynamicRecovery, evaluateLowEfficiencyExit, initialDynamicReduceState, type DynamicReduceObservation, type DynamicReduceState } from "./dynamicReduceEvent";
import type { StrategyParams } from "../strategies/types";
import { assertMarkPriceObservation,type MarkPriceObservation } from "../services/markPriceObservation";
import type { QuantExitPolicy } from "./exitPolicy";
import { calculateSoftStopThreshold, checkPartialProfit, checkTrailingStop, FIRST_PARTIAL_MIN_PROFIT_USDT,
  nextTimedStopConfirmation, type TimedStopConfirmation, nextSameBasisConfirmation, nextTrailingConfirmation,
  type SameBasisConfirmation } from "./exitRuleMath";

export type ExitEventState = {
  protocol: 1; positionId: string; openedAt: number; lastObservedAt: number;
  peakRoi: number; peakAt: number; stopCount: number; trailingCount: number;
  stopConfirmation?: TimedStopConfirmation;
  partial?: SameBasisConfirmation; lastActionAt: number; closedPercent: number;
  pendingFullExitReason?: string;
  priceBasis?:string;
  dynamic?:DynamicReduceState;
};
export type ExitCandidate = { reason: string; percentage: number; ready: boolean; blockedBy?: string };
export type SoftExitParams = Pick<StrategyParams, "trailingStop" | "partialTakeProfit" | "monitoringConfig"> & Partial<StrategyParams>;
export type SoftExitObservation = {
  params: SoftExitParams; enabled: boolean; baseStop: number; extremeStop: number;
  factors: { stop: number; trailing: number; partial: number }; trendScore: number;
  minProfitFloor: number; profitAwareFloor: number; trailingPriorityStop: number;
  stopWindowMs?: number;
  protection?: Parameters<typeof calculateSoftStopThreshold>[0]["protection"];
  stopChecks: number; trailingChecks: number; partialChecks: number; peakHoldMs: number;
  minHoldMs: { stop: number; trailing: number; partial: number }; cooldownMs: number;
  /** Recorded review; no LLM is called during replay. Missing partial review is never implicit approval. */
  partialReview?: { decision: "allow" | "hold"; percentage: number; evidenceId: string };
  evidence?: {source:string;observedAt:number;runtimeDigest:string;atrPeriod:string;atrPercent:number;trendReady:boolean;
    fallbacks:string[];reviewMode:"fixed_hold_substitute"|"review_not_required"};
};
export type ExitEvent = {
  positionId: string; openedAt: number; observedAt: number; entry: number; leverage: number;
  quantity: number; side: "long" | "short"; triggerPrice: number; priceSource: "mark" | "last";
  policy: QuantExitPolicy; expiresAt: number; accountExit?: boolean; soft?: SoftExitObservation;
  requestedExit?: "shadow_stopped" | "segment_end";
  dynamic?:DynamicReduceObservation;
  priceEvidence?:{protocol:1;contract:string;source:string;mark?:MarkPriceObservation;fallback?:"mark_unavailable"};
};

export function initialExitEventState(positionId: string, openedAt: number): ExitEventState {
  return { protocol:1,positionId,openedAt,lastObservedAt:0,peakRoi:0,peakAt:0,
    stopCount:0,trailingCount:0,lastActionAt:0,closedPercent:0 };
}

/** Pure event reduction. Candidate priority is explicit; execution/settlement is a separate step. */
export function advanceExitEvent(previous: ExitEventState, e: ExitEvent) {
  const priceEvidence=e.priceEvidence;
  if(priceEvidence) {
    if(priceEvidence.protocol!==1||!/^[A-Z0-9]+_USDT$/.test(priceEvidence.contract)||!/^(binance|okx|gate):(live|testnet)$/.test(priceEvidence.source))
      throw new Error("退出价格证据身份无效");
    if(priceEvidence.mark) {
      assertMarkPriceObservation(priceEvidence.mark,priceEvidence.contract,priceEvidence.source,e.observedAt);
      if(e.priceSource!=="mark"||e.triggerPrice!==priceEvidence.mark.price||priceEvidence.fallback!==undefined)throw new Error("退出触发价与标记价证据不一致");
    } else if(priceEvidence.fallback!=="mark_unavailable"||e.priceSource!=="last"||e.soft!==undefined)throw new Error("标记价缺失只允许显式固定保护回退");
  }
  if(previous.protocol!==1 || previous.positionId!==e.positionId || previous.openedAt!==e.openedAt ||
    ![e.entry,e.leverage,e.quantity,e.triggerPrice,e.openedAt,e.observedAt,e.expiresAt].every(n=>Number.isFinite(n)&&n>0) ||
    e.observedAt<e.openedAt || e.observedAt<previous.lastObservedAt || e.side!==e.policy.side ||
    !["mark","last"].includes(e.priceSource)) throw new Error("退出事件身份、价格或时钟不一致");
  if(e.requestedExit!==undefined && !["shadow_stopped","segment_end"].includes(e.requestedExit))throw new Error("退出边界原因无效");
  if(![previous.lastObservedAt,previous.peakRoi,previous.peakAt,previous.lastActionAt,previous.closedPercent].every(n=>Number.isFinite(n)&&n>=0) ||
    previous.closedPercent>100 || ![previous.stopCount,previous.trailingCount].every(n=>Number.isSafeInteger(n)&&n>=0) ||
    (previous.partial && (!previous.partial.signature || !Number.isSafeInteger(previous.partial.count) || previous.partial.count<1)))
    throw new Error("退出事件状态损坏");
  const state:ExitEventState=JSON.parse(JSON.stringify(previous));
  const markBasis=priceEvidence?.mark?`${priceEvidence.source}|${priceEvidence.contract}`:undefined;
  const priceBasisChanged=!!markBasis&&previous.priceBasis!==markBasis;
  if(priceBasisChanged) {
    state.priceBasis=markBasis;state.peakRoi=0;state.peakAt=0;state.stopCount=0;delete state.stopConfirmation;state.trailingCount=0;delete state.partial;
    if(state.dynamic)state.dynamic.confirmations=0;
  }
  const repeated=e.observedAt===state.lastObservedAt;
  const roi=((e.triggerPrice-e.entry)/e.entry*100*(e.side==="long"?1:-1))*e.leverage;
  if(!priceEvidence?.fallback&&(!state.peakAt || roi>state.peakRoi)) { state.peakRoi=Math.max(state.peakRoi,roi);state.peakAt=e.observedAt; }
  if(priceEvidence?.fallback){state.stopCount=0;delete state.stopConfirmation;state.trailingCount=0;delete state.partial;}
  state.lastObservedAt=e.observedAt;
  const candidates:ExitCandidate[]=[];
  const add=(reason:string,percentage:number,blockedBy?:string)=>candidates.push({reason,percentage,ready:!blockedBy,...(blockedBy?{blockedBy}:{})});
  const through=(price:number)=>e.side==="long"?e.triggerPrice<=price:e.triggerPrice>=price;
  if(e.accountExit)add("account_close_all",100);
  if(state.pendingFullExitReason)add(state.pendingFullExitReason,100);
  if(through(e.policy.stopPrice))add(e.policy.stopPrice===e.policy.strategyStopPrice?"stop_loss":"risk_stop",100);
  if(e.observedAt>=e.expiresAt)add("max_holding",100);
  if(e.side==="long"?e.triggerPrice>=e.policy.targetPrice:e.triggerPrice<=e.policy.targetPrice)add("take_profit",100);
  if(e.requestedExit)add(e.requestedExit,100);
  const soft=e.soft;
  const coverage={fixed:true,soft:!!soft,priceSource:e.priceSource,aiReview:soft?.partialReview?"recorded":"missing",
    ...(e.dynamic?{dynamic:"recorded"}:{}),
    ...(priceEvidence?{markEvidence:priceEvidence.mark?.freshness??"unavailable"}:{}),
    limitations:[...(e.dynamic?[...(e.dynamic.recovery?(e.dynamic.lowEfficiency?[]:["low_efficiency_exit_not_covered"]):["dynamic_recovery_exit_not_covered"]),"dynamic_live_arbitration_not_verified"]:["dynamic_reduce_not_covered"]),"native_stop_matching_not_simulated",...(!soft?["soft_observation_missing"]:[]),
      ...(priceEvidence?.fallback?["mark_price_missing_fixed_only"]:[]),
      ...(priceBasisChanged&&previous.lastObservedAt>0?["mark_price_basis_changed"]:[]),
      ...(priceEvidence?.mark?.freshness==="request_window_only"?["mark_exchange_time_unavailable"]:[]),
      ...(e.dynamic?.evidence?.reviewMode==="fixed_hold_substitute"?["dynamic_ai_fixed_hold_substitute"]:[]),
      ...(soft?.evidence?.reviewMode==="fixed_hold_substitute"?["ai_fixed_hold_substitute"]:[])]};
  if(soft?.enabled) {
    if(![soft.stopChecks,soft.trailingChecks,soft.partialChecks].every(n=>Number.isSafeInteger(n)&&n>=1) ||
      ![soft.peakHoldMs,soft.cooldownMs,...Object.values(soft.minHoldMs)].every(n=>Number.isFinite(n)&&n>=0) ||
      ![soft.baseStop,soft.extremeStop,soft.minProfitFloor,soft.profitAwareFloor,soft.trailingPriorityStop,soft.trendScore,...Object.values(soft.factors)].every(Number.isFinite))
      throw new Error("软退出观察参数无效");
    const age=e.observedAt-e.openedAt;
    const cooldown=state.lastActionAt>0 && e.observedAt-state.lastActionAt<soft.cooldownMs;
    const threshold=calculateSoftStopThreshold({protection:soft.protection,baseThreshold:soft.baseStop,volatilityFactor:soft.factors.stop,
      openedAt:e.openedAt,now:e.observedAt,pnlPercent:roi,timeDecay:soft.params.monitoringConfig?.timeDecay,
      peakPnlPercent:state.peakRoi,minProfitFloor:soft.minProfitFloor,profitAwareFloor:soft.profitAwareFloor,extremeStopLoss:soft.extremeStop});
    if(age>=soft.minHoldMs.stop) {
      const triggered=roi<=threshold.adjustedThreshold;
      if(!repeated)state.stopConfirmation=nextTimedStopConfirmation(state.stopConfirmation,triggered,e.observedAt,
        soft.stopWindowMs??60000,JSON.stringify([e.openedAt,e.entry,e.leverage,soft.baseStop,soft.minProfitFloor,soft.profitAwareFloor,soft.stopChecks,soft.stopWindowMs,soft.minHoldMs.stop,soft.params.monitoringConfig?.timeDecay,soft.protection?.profile,soft.protection?.atrMultiple,soft.protection?.minAgeMs,soft.protection?.minBufferPricePercent]));
      state.stopCount=state.stopConfirmation?.count??0;
      if(triggered) {
        add("protective_stop",100,state.stopCount<soft.stopChecks?"confirmation":cooldown?"cooldown":undefined);
        // The live stop monitor consumes confirmation before checking cooldown/lock.
        if(state.stopCount>=soft.stopChecks){state.stopCount=0;delete state.stopConfirmation;}
      }
    }
    if(age<soft.minHoldMs.stop){state.stopCount=0;delete state.stopConfirmation;}
    const trailing=checkTrailingStop(soft.params,state.peakRoi,roi,soft.factors.trailing,soft.trendScore,soft.minProfitFloor);
    if(age<soft.minHoldMs.trailing)state.trailingCount=0;
    else if(roi>soft.trailingPriorityStop) {
      const ready=e.observedAt-state.peakAt>=soft.peakHoldMs && trailing.shouldClose;
      if(!repeated && !(ready&&cooldown))state.trailingCount=nextTrailingConfirmation(state.trailingCount,ready,state.peakRoi-roi,trailing.drawdownNeed??0);
      if(trailing.shouldClose) {
        add("trailing_stop",100,!ready?"peak_hold":cooldown?"cooldown":state.trailingCount<soft.trailingChecks?"confirmation":undefined);
        if(ready&&!cooldown&&state.trailingCount>=soft.trailingChecks)state.trailingCount=0;
      }
    } else if(trailing.shouldClose)add("trailing_stop",100,"stop_loss_priority");
    const partial=checkPartialProfit(soft.params,roi,state.closedPercent,soft.factors.partial);
    const firstProfitBlocked=state.closedPercent<1 && (e.triggerPrice-e.entry)*(e.side==="long"?1:-1)*e.quantity<FIRST_PARTIAL_MIN_PROFIT_USDT;
    if(firstProfitBlocked && partial)add("partial_profit",partial.closePercent/(100-state.closedPercent)*100,"first_profit_usdt");
    if(age<soft.minHoldMs.partial || cooldown || !partial || firstProfitBlocked)delete state.partial;
    else {
      const signature=JSON.stringify([partial.stage,e.quantity,e.entry,e.leverage,e.openedAt,state.closedPercent,
        soft.params.partialTakeProfit,soft.params.monitoringConfig,soft.partialChecks]);
      if(!repeated)state.partial=nextSameBasisConfirmation(state.partial,signature,true);
      const proposed=partial.closePercent/(100-state.closedPercent)*100;
      const review=soft.partialReview;
      const approved=review?.decision==="allow" && !!review.evidenceId && Number.isFinite(review.percentage) && review.percentage>=1 && review.percentage<=proposed;
      add("partial_profit",approved?review!.percentage:proposed,(state.partial?.count??0)<soft.partialChecks?"confirmation":!approved?"review":undefined);
      if((state.partial?.count??0)>=soft.partialChecks)delete state.partial;
    }
  }
  if(!soft?.enabled){state.stopCount=0;delete state.stopConfirmation;}
  if(e.dynamic&&!priceEvidence?.fallback) {
    try {
      const dynamic=advanceDynamicReduce(state.dynamic??initialDynamicReduceState(),e.dynamic,{now:e.observedAt,
        openedAt:e.openedAt,roi,entry:e.entry,price:e.triggerPrice,quantity:e.quantity,side:e.side,
        closedPercent:state.closedPercent,repeated,lastActionAt:state.lastActionAt,source:priceEvidence?.source});
      const recovery=e.dynamic.recovery?evaluateDynamicRecovery(state.dynamic??initialDynamicReduceState(),e.dynamic,{
        now:e.observedAt,lastActionAt:state.lastActionAt,roi,entry:e.entry,price:e.triggerPrice,quantity:e.quantity,side:e.side}):undefined;
      if(recovery)add("loss_reduce_recovery_exit",recovery.percentage,recovery.blockedBy);
      const low=e.dynamic.lowEfficiency?evaluateLowEfficiencyExit(e.dynamic,{now:e.observedAt,openedAt:e.openedAt,
        lastActionAt:state.lastActionAt,roi,entry:e.entry,price:e.triggerPrice,quantity:e.quantity,side:e.side}):undefined;
      const priority=recovery&&!recovery.blockedBy?"recovery_priority":low&&!low.blockedBy?"low_efficiency_priority":undefined;
      if(low)add("low_efficiency_exit",low.percentage,priority==="recovery_priority"?priority:low.blockedBy);
      state.dynamic=priority?(state.dynamic??initialDynamicReduceState()):dynamic.state;
      add("dynamic_reduce",dynamic.percentage,priority??dynamic.blockedBy);
    }catch {
      if(state.dynamic)state.dynamic.confirmations=0;
      coverage.dynamic="invalid";coverage.limitations.push("dynamic_observation_invalid");
    }
  }else if(state.dynamic) {
    // A missing observation/mark cannot bridge a confirmation sequence.
    state.dynamic.confirmations=0;
  }
  // Fixed/account candidates always precede soft waiting/confirmation. Keep suppressed candidates for audit.
  return {state,candidates,selected:candidates.find(c=>c.ready),roi,coverage,repeated};
}

/** Only confirmed fills advance partial progress. Failed/unknown execution cannot consume quantity. */
export function settleExitEvent(state: ExitEventState, reason: string, remainingBefore: number, filled: number, now: number) {
  if(![remainingBefore,filled,now].every(n=>Number.isFinite(n)&&n>0) || filled>remainingBefore || now<state.lastObservedAt)
    throw new Error("退出成交数量或时钟无效");
  const next=JSON.parse(JSON.stringify(state)) as ExitEventState;
  next.closedPercent=100-(100-state.closedPercent)*(1-filled/remainingBefore);
  if(filled===remainingBefore)delete next.pendingFullExitReason;
  next.lastActionAt=now;
  if(reason==="soft_stop_loss" || reason==="protective_stop"){next.stopCount=0;delete next.stopConfirmation;}
  if(reason==="trailing_stop")next.trailingCount=0;
  delete next.partial;
  return next;
}
