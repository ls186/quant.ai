import { createHash } from "node:crypto";
import { scannerMarketDataCache } from "../services/scannerMarketDataCache";
import { getEffectiveRiskParams } from "../services/riskConfigService";
import { applyPositionProfileToParams } from "../utils/positionProfiles";
import { getMinHoldMs,getCooldownMs } from "../utils/monitoring";
import { getRuntimeNumber,getRuntimeString,withRuntimeConfigSnapshot } from "../utils/runtimeConfig";
import { riskConfigRevision } from "./riskConfigRevision";
import { quantSimulationSource } from "./simulationExecution";
import { trendFromCandles } from "./monitorMarketMath";
import { confirmDynamicLoss } from "./dynamicLossConfirmation";
import { shouldTriggerDynamicReduce } from "./dynamicReduceMath";
import { shouldReviewPositionExit,getLowEfficiencyExitMinMinutes } from "../services/positionExitReviewService";
import type { DynamicReduceObservation } from "./dynamicReduceEvent";

/** Capture only. A required AI review is an explicit hold substitute, never a fresh model call. */
type DynamicCaptureInput={symbol:string;side:"long"|"short";entry:number;price:number;leverage:number;source:string};
export async function capturePaperDynamicObservation(input:DynamicCaptureInput):Promise<DynamicReduceObservation> {
  let timer:ReturnType<typeof setTimeout>|undefined;
  try {return await Promise.race([capture(input),new Promise<never>((_,reject)=>{
    timer=setTimeout(()=>reject(new Error("动态观察采集超时")),2000);
  })]);}finally{clearTimeout(timer);}
}
async function capture(input:DynamicCaptureInput):Promise<DynamicReduceObservation> {
  const startedAt=Date.now(),revision=riskConfigRevision();
  if(![input.entry,input.price,input.leverage].every(n=>Number.isFinite(n)&&n>0))throw new Error("动态观察价格或杠杆无效");
  const {getStrategyParams,getTradingStrategy}=await import("../agents/tradingAgent");
  const snapshot=await withRuntimeConfigSnapshot(async()=>{
    const params=await getEffectiveRiskParams(applyPositionProfileToParams(getStrategyParams(getTradingStrategy()),"scalp"),input.symbol);
    const cfg=params.dynamicReduceConfig;
    const trendCandles=await scannerMarketDataCache.getCandles(`${input.symbol}_USDT`,"1h",120);
    if(!Array.isArray(trendCandles)||trendCandles.length>256)throw new Error("动态趋势数据超出范围");
    const trend=trendFromCandles(trendCandles);
    if(!trend.dataReady)throw new Error("动态趋势数据不足");
    const bool=(value:unknown,fallback=false)=>["1","true","yes","on"].includes(String(value??fallback).trim().toLowerCase());
    const priceChangePct=(input.price-input.entry)/input.entry*100*(input.side==="long"?1:-1);
    const roi=priceChangePct*input.leverage;
    const threshold=cfg?.threshold??0.65;
    const profitThresholdRelief=await getRuntimeNumber("DYNREDUCE_PROFIT_THRESHOLD_RELIEF",cfg?.profit_threshold_relief??0.15);
    const profitRunnerEnabled=bool(await getRuntimeString("DYNREDUCE_PROFIT_RUNNER_ENABLED",String(cfg?.profit_runner_enabled??false)));
    const allowLoss=bool(await getRuntimeString("DYNREDUCE_ALLOW_LOSS_REDUCE",process.env.DYNREDUCE_ALLOW_LOSS_REDUCE||"false"));
    const directionOk=input.side==="long"?trend.isUp:!trend.isUp;
    let lossConfirmation:DynamicReduceObservation["lossConfirmation"];
    const lossCandles:Array<{period:string;rows:any[]}> = [];
    let lossParameters:Record<string,number|string>={};
    if(roi<0&&allowLoss&&shouldTriggerDynamicReduce({pnlPct:roi,score:trend.score,directionOk,threshold,profitThresholdRelief,profitRunnerEnabled})) {
      const loss=await confirmDynamicLoss(async(contract,period,limit)=>{
        if(limit>256)throw new Error("亏损确认窗口超出范围");
        const rows=await scannerMarketDataCache.getCandles(contract,period,limit);
        if(!Array.isArray(rows)||rows.length>256)throw new Error("亏损确认数据超出范围");
        lossCandles.push({period,rows:rows.map(c=>({t:c.t,o:c.o??c.open,h:c.h??c.high,l:c.l??c.low,c:c.c??c.close}))});
        return rows;
      },`${input.symbol}_USDT`,input.side,roi,priceChangePct);
      lossParameters=loss.parameters;
      lossConfirmation={ok:loss.ok,evidenceId:createHash("sha256").update(JSON.stringify({loss,lossCandles})).digest("hex")};
    }
    const cd=cfg?.cooldown_minutes??10;
    const reviewRequired=await shouldReviewPositionExit({symbol:input.symbol,side:input.side,riskProfile:"scalp",timeHorizon:"scalp",
      actionKind:"reduce",source:"dynamic_reduce",reasonCode:roi<0?"loss_dynamic_reduce":"dynamic_reduce",proposedPercentage:100});
    const recoveryReviewRequired=await shouldReviewPositionExit({symbol:input.symbol,side:input.side,riskProfile:"scalp",timeHorizon:"scalp",
      actionKind:"close",source:"loss_reduce_recovery_exit",reasonCode:"loss_reduce_recovery_exit",proposedPercentage:100});
    const lowReviewRequired=await shouldReviewPositionExit({symbol:input.symbol,side:input.side,riskProfile:"scalp",timeHorizon:"scalp",
      actionKind:"close",source:"low_efficiency_exit",reasonCode:"low_efficiency_exit",proposedPercentage:100});
    const value:DynamicReduceObservation={protocol:1,enabled:true,score:trend.score,directionOk,threshold,profitThresholdRelief,profitRunnerEnabled,
      minPnlPct:await getRuntimeNumber("DYNREDUCE_MIN_PNL_PCT",0.2),allowLoss,...(lossConfirmation?{lossConfirmation}:{}),
      partialStages:params.partialTakeProfit?[params.partialTakeProfit.stage1,params.partialTakeProfit.stage2,params.partialTakeProfit.stage3]:undefined,
      minHoldMs:getMinHoldMs(params,"dynamicReduce"),actionCooldownMs:getCooldownMs(params),cooldownMs:cd*60000,
      lossCooldownMs:await getRuntimeNumber("DYNREDUCE_LOSS_COOLDOWN_MINUTES",Math.max(15,cd))*60000,
      checks:await getRuntimeNumber("DYNAMIC_REDUCE_CONFIRMATION_CHECKS",2),
      lossChecks:Math.floor(await getRuntimeNumber("DYNREDUCE_LOSS_CONFIRMATION_CHECKS",3)),
      maxAccumulatedPercent:await getRuntimeNumber("DYNREDUCE_MAX_ACCUMULATED_PCT",30),
      minReduce:cfg?.min_reduce??5,maxReduce:cfg?.max_reduce??35,baseReducePct:cfg?.base_reduce_pct??10,
      minNetPnlUsdt:await getRuntimeNumber("DYNREDUCE_MIN_NET_PNL_USDT",1),minFeeCoverMultiplier:await getRuntimeNumber("DYNREDUCE_MIN_FEE_COVER_MULTIPLIER",3),
      lowEfficiency:{enabled:bool(await getRuntimeString("LOW_EFFICIENCY_EXIT_ENABLED",process.env.LOW_EFFICIENCY_EXIT_ENABLED||"true")),
        profitExempt:bool(await getRuntimeString("LOW_EFFICIENCY_EXIT_PROFIT_EXEMPT_ENABLED",process.env.LOW_EFFICIENCY_EXIT_PROFIT_EXEMPT_ENABLED||"false")),
        minMinutes:await getLowEfficiencyExitMinMinutes("scalp"),maxAbsPnlPct:await getRuntimeNumber("LOW_EFFICIENCY_EXIT_MAX_ABS_PNL_PCT",1),
        trendThreshold:params.pyramidConfig?.trend_score_threshold??0.6,
        minNetPnlUsdt:await getRuntimeNumber("LOW_EFFICIENCY_EXIT_MIN_NET_PNL_USDT",0.2),
        feeCoverMultiplier:await getRuntimeNumber("LOW_EFFICIENCY_EXIT_FEE_COVER_MULTIPLIER",2)},
      recovery:{enabled:bool(await getRuntimeString("DYNREDUCE_RECOVERY_EXIT_ENABLED",process.env.DYNREDUCE_RECOVERY_EXIT_ENABLED||"true")),
        minPnlPct:await getRuntimeNumber("DYNREDUCE_RECOVERY_EXIT_MIN_PNL_PCT",0.3),
        strongTrendExempt:bool(await getRuntimeString("DYNREDUCE_RECOVERY_STRONG_TREND_EXEMPT_ENABLED",process.env.DYNREDUCE_RECOVERY_STRONG_TREND_EXEMPT_ENABLED||"true")),
        strongTrendScore:await getRuntimeNumber("DYNREDUCE_RECOVERY_STRONG_TREND_SCORE",Math.max(0.75,(params.pyramidConfig?.trend_score_threshold??0.6)+0.15)),
        minNetPnlUsdt:await getRuntimeNumber("DYNREDUCE_RECOVERY_EXIT_MIN_NET_PNL_USDT",0.2),
        feeCoverMultiplier:await getRuntimeNumber("DYNREDUCE_RECOVERY_EXIT_FEE_COVER_MULTIPLIER",2)}};
    const trendClosesDigest=createHash("sha256").update(JSON.stringify(trendCandles.map(c=>String(c.c)))).digest("hex");
    return {value,reviewRequired,recoveryReviewRequired,lowReviewRequired,trendClosesDigest,lossCandles,lossParameters};
  });
  if(input.source!==quantSimulationSource()||revision!==riskConfigRevision()||Date.now()-startedAt>5000)
    throw new Error("动态观察期间来源、配置或行情时效变化");
  const {value,reviewRequired,recoveryReviewRequired,lowReviewRequired,...evidence}=snapshot.value;
  const reviewMode=reviewRequired?"fixed_hold_substitute":"review_not_required";
  if(value.recovery)value.recovery.review={decision:recoveryReviewRequired?"hold":"allow",percentage:100,
    evidenceId:`paper:recovery:${recoveryReviewRequired?"fixed_hold_substitute":"review_not_required"}:${snapshot.digest}`};
  if(value.lowEfficiency)value.lowEfficiency.review={decision:lowReviewRequired?"hold":"allow",percentage:100,
    evidenceId:`paper:low_efficiency:${lowReviewRequired?"fixed_hold_substitute":"review_not_required"}:${snapshot.digest}`};
  return {...value,review:{decision:reviewRequired?"hold":"allow",percentage:100,evidenceId:`paper:dynamic:${reviewMode}:${snapshot.digest}`},
    evidence:{source:input.source,observedAt:startedAt,runtimeDigest:snapshot.digest,reviewMode,...evidence}};
}
