import { shouldTriggerDynamicReduce,planDynamicReducePercentage,dynamicReduceProfitGate,recoveryExitEconomics,lowEfficiencySignal } from "./dynamicReduceMath";

export type DynamicReduceState={confirmations:number;accumulatedPercent:number;lastReductionAt:number;
  lossRecoveryPending:boolean;lossRealizedPnl:number;pendingFullExitLoss?:boolean};
export type DynamicReduceObservation={
  lowEfficiency?:{enabled:boolean;profitExempt:boolean;minMinutes:number;maxAbsPnlPct:number;trendThreshold:number;
    minNetPnlUsdt:number;feeCoverMultiplier:number;review?:{decision:"allow"|"hold";percentage:number;evidenceId:string}};
  recovery?:{enabled:boolean;minPnlPct:number;strongTrendExempt:boolean;strongTrendScore:number;
    minNetPnlUsdt:number;feeCoverMultiplier:number;review?:{decision:"allow"|"hold";percentage:number;evidenceId:string}};
  protocol:1;enabled:boolean;score:number;directionOk:boolean;threshold:number;
  profitThresholdRelief:number;profitRunnerEnabled:boolean;minPnlPct:number;allowLoss:boolean;
  lossConfirmation?:{ok:boolean;evidenceId:string};
  partialStages?:{trigger:number;closePercent:number}[];
  actionCooldownMs?:number;
  evidence?:{source:string;observedAt:number;runtimeDigest:string;reviewMode:"fixed_hold_substitute"|"review_not_required";
    trendCloses?:string[];trendClosesDigest?:string;lossCandles:Array<{period:string;rows:any[]}>;lossParameters:Record<string,number|string>};
  minHoldMs:number;cooldownMs:number;lossCooldownMs:number;checks:number;lossChecks:number;
  maxAccumulatedPercent:number;minReduce:number;maxReduce:number;baseReducePct:number;
  minNetPnlUsdt:number;minFeeCoverMultiplier:number;
  review?:{decision:"allow"|"hold";percentage:number;evidenceId:string};
};
export const initialDynamicReduceState=():DynamicReduceState=>({confirmations:0,accumulatedPercent:0,
  lastReductionAt:0,lossRecoveryPending:false,lossRealizedPnl:0});

/** Inputs are captured observations, never fresh LLM or market requests during replay. */
export function advanceDynamicReduce(previous:DynamicReduceState,o:DynamicReduceObservation,input:{
  now:number;openedAt:number;roi:number;entry:number;price:number;quantity:number;side:"long"|"short";
  closedPercent:number;repeated:boolean;lastActionAt?:number;source?:string;
}) {
  if(!Number.isSafeInteger(previous.confirmations)||previous.confirmations<0||
    ![previous.accumulatedPercent,previous.lastReductionAt].every(n=>Number.isFinite(n)&&n>=0)||previous.accumulatedPercent>100||
    (previous.pendingFullExitLoss!==undefined&&typeof previous.pendingFullExitLoss!=="boolean")||
    previous.lastReductionAt>input.now||typeof previous.lossRecoveryPending!=="boolean"||!Number.isFinite(previous.lossRealizedPnl))
    throw new Error("动态减仓状态无效");
  if(o.protocol!==1||![o.enabled,o.directionOk,o.profitRunnerEnabled,o.allowLoss].every(v=>typeof v==="boolean")||
    ![o.score,o.threshold,o.profitThresholdRelief,o.minPnlPct].every(Number.isFinite)||
    ![o.minHoldMs,o.cooldownMs,o.lossCooldownMs,o.maxAccumulatedPercent,o.minReduce,o.maxReduce,o.baseReducePct,o.minNetPnlUsdt,o.minFeeCoverMultiplier].every(n=>Number.isFinite(n)&&n>=0)||
    ![o.checks,o.lossChecks].every(n=>Number.isSafeInteger(n)&&n>=1)||o.minReduce<1||o.maxReduce<o.minReduce||o.maxReduce>100||o.maxAccumulatedPercent>100||
    (o.partialStages&&(!Array.isArray(o.partialStages)||o.partialStages.some(s=>!Number.isFinite(s.trigger)||!Number.isFinite(s.closePercent)||s.closePercent<0||s.closePercent>100))))
    throw new Error("动态减仓观察无效");
  if(o.actionCooldownMs!==undefined&&(!Number.isFinite(o.actionCooldownMs)||o.actionCooldownMs<0))throw new Error("动态动作冷却无效");
  if(o.evidence&&(!Number.isSafeInteger(o.evidence.observedAt)||o.evidence.observedAt>input.now||input.now-o.evidence.observedAt>5000||
    !/^[a-f0-9]{64}$/.test(o.evidence.runtimeDigest)||(input.source&&o.evidence.source!==input.source)))throw new Error("动态观察证据过期或来源不一致");
  const state={...previous};
  const blocked=(reason:string,reset=false)=>{if(reset)state.confirmations=0;return {state,percentage:0,blockedBy:reason};};
  if(!o.enabled)return blocked("disabled",true);
  if((input.lastActionAt??0)>0&&input.now-(input.lastActionAt??0)<(o.actionCooldownMs??0))return blocked("action_cooldown");
  const triggered=shouldTriggerDynamicReduce({pnlPct:input.roi,score:o.score,directionOk:o.directionOk,
    threshold:o.threshold,profitThresholdRelief:o.profitThresholdRelief,profitRunnerEnabled:o.profitRunnerEnabled});
  if(input.openedAt<=0||input.now-input.openedAt<o.minHoldMs)return blocked("minimum_hold",true);
  const isLoss=input.roi<0;
  const lossConfirmed=o.lossConfirmation?.ok===true&&!!o.lossConfirmation.evidenceId;
  const pnlAllowed=input.roi>=o.minPnlPct||(o.allowLoss&&(!isLoss||lossConfirmed));
  if(triggered&&!pnlAllowed)return blocked("pnl_or_loss_confirmation",true);
  const partialEligible=o.partialStages?.some(s=>input.roi>=s.trigger&&input.closedPercent<s.closePercent)??false;
  if(!triggered||partialEligible)return blocked(partialEligible?"partial_priority":"signal",true);
  if(!input.repeated)state.confirmations++;
  const cooldown=Math.max(60000,isLoss?Math.max(o.cooldownMs,o.lossCooldownMs):o.cooldownMs);
  if(input.now-state.lastReductionAt<cooldown)return blocked("cooldown");
  if(state.accumulatedPercent>=o.maxAccumulatedPercent)return blocked("accumulated_limit");
  if(state.confirmations<(isLoss?Math.max(o.checks,o.lossChecks):o.checks))return blocked("confirmation");
  const plan=planDynamicReducePercentage({threshold:o.threshold,score:o.score,minReduce:o.minReduce,maxReduce:o.maxReduce,
    baseReducePct:o.baseReducePct,maxAccumulatedReducePct:o.maxAccumulatedPercent,accumulatedReducePct:state.accumulatedPercent});
  if(plan.belowMinimum)return blocked("remaining_below_minimum",true);
  if(plan.percentage<=0)return blocked("zero_percentage");
  const profit=dynamicReduceProfitGate({side:input.side,entryPrice:input.entry,currentPrice:input.price,
    quantity:input.quantity,quantoMultiplier:1,percentage:plan.percentage,pnlPct:input.roi,
    minNetPnlUsdt:o.minNetPnlUsdt,minFeeCoverMultiplier:o.minFeeCoverMultiplier});
  if(!profit.allowed)return blocked("profit_fee_gate",true);
  const review=o.review;
  if(review?.decision!=="allow"||!review.evidenceId||!Number.isFinite(review.percentage)||review.percentage<1||review.percentage>100)
    return blocked("review",true);
  return {state,percentage:Math.min(plan.percentage,review.percentage),blockedBy:undefined};
}

/** Match live settlement: count actual percentage of remaining exposure and actual net P&L. */
export function settleDynamicReduce(previous:DynamicReduceState,quantityBefore:number,filled:number,pnl:number,now:number,isLoss:boolean) {
  if(![quantityBefore,filled,pnl,now].every(Number.isFinite)||quantityBefore<=0||filled<=0||filled>quantityBefore||now<previous.lastReductionAt)
    throw new Error("动态减仓成交无效");
  return {...previous,confirmations:0,accumulatedPercent:Math.min(100,previous.accumulatedPercent+filled/quantityBefore*100),
    lastReductionAt:now,lossRecoveryPending:previous.lossRecoveryPending||isLoss,
    lossRealizedPnl:previous.lossRealizedPnl+(isLoss?pnl:0)};
}

/** Recovery is independent of reduction confirmation, minimum hold and reduction-only cooldown. */
export function evaluateDynamicRecovery(state:DynamicReduceState,o:DynamicReduceObservation,input:{
  now:number;lastActionAt:number;roi:number;entry:number;price:number;quantity:number;side:"long"|"short";
}) {
  const r=o.recovery;
  const blocked=(blockedBy:string)=>({percentage:0,blockedBy});
  if(!r)return blocked("missing");
  if(![r.enabled,r.strongTrendExempt,state.lossRecoveryPending].every(v=>typeof v==="boolean")||
    ![r.minPnlPct,r.strongTrendScore,r.minNetPnlUsdt,r.feeCoverMultiplier,state.lossRealizedPnl].every(Number.isFinite)||
    r.minNetPnlUsdt<0||r.feeCoverMultiplier<0)throw new Error("回本退出观察无效");
  if(!o.enabled||!r.enabled||!state.lossRecoveryPending)return blocked("not_pending");
  if(input.lastActionAt>0&&input.now-input.lastActionAt<(o.actionCooldownMs??0))return blocked("action_cooldown");
  if(input.roi<r.minPnlPct)return blocked("recovery_roi");
  if(r.strongTrendExempt&&o.directionOk&&o.score>=r.strongTrendScore)return blocked("strong_trend");
  const economics=recoveryExitEconomics({side:input.side,entryPrice:input.entry,currentPrice:input.price,
    quantity:input.quantity,quantoMultiplier:1,lossRealizedPnl:state.lossRealizedPnl,
    minNetPnlUsdt:r.minNetPnlUsdt,feeCoverMultiplier:r.feeCoverMultiplier});
  if(!economics.allowed)return blocked("recovery_net_cost");
  if(r.review?.decision!=="allow"||!r.review.evidenceId||!Number.isFinite(r.review.percentage)||r.review.percentage<1||r.review.percentage>100)
    return blocked("review");
  return {percentage:r.review.percentage,blockedBy:undefined};
}

export function evaluateLowEfficiencyExit(o:DynamicReduceObservation,input:{now:number;openedAt:number;lastActionAt:number;
  roi:number;entry:number;price:number;quantity:number;side:"long"|"short"}) {
  const l=o.lowEfficiency,blocked=(blockedBy:string)=>({percentage:0,blockedBy});
  if(!l)return blocked("missing");
  if(![l.enabled,l.profitExempt].every(v=>typeof v==="boolean")||
    ![l.minMinutes,l.maxAbsPnlPct,l.trendThreshold,l.minNetPnlUsdt,l.feeCoverMultiplier].every(n=>Number.isFinite(n)&&n>=0)||l.minMinutes<1)
    throw new Error("低效退出观察无效");
  if(!o.enabled||!l.enabled||input.openedAt<=0)return blocked("disabled_or_unknown_open");
  if(input.lastActionAt>0&&input.now-input.lastActionAt<(o.actionCooldownMs??0))return blocked("action_cooldown");
  if(l.profitExempt&&input.roi>0)return blocked("profit_exempt");
  if(!lowEfficiencySignal({holdingMinutes:(input.now-input.openedAt)/60000,minExitMinutes:l.minMinutes,pnlPct:input.roi,
    score:o.score,directionOk:o.directionOk,trendThreshold:l.trendThreshold,maxAbsPnlPct:l.maxAbsPnlPct}))return blocked("holding_roi_or_trend");
  const profit=dynamicReduceProfitGate({side:input.side,entryPrice:input.entry,currentPrice:input.price,quantity:input.quantity,
    quantoMultiplier:1,percentage:100,pnlPct:input.roi,minNetPnlUsdt:l.minNetPnlUsdt,minFeeCoverMultiplier:l.feeCoverMultiplier});
  if(!profit.allowed)return blocked("profit_fee_gate");
  if(l.review?.decision!=="allow"||!l.review.evidenceId||!Number.isFinite(l.review.percentage)||l.review.percentage<1||l.review.percentage>100)
    return blocked("review");
  return {percentage:l.review.percentage,blockedBy:undefined};
}
