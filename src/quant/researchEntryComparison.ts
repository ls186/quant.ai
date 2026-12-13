import {createHash} from "node:crypto";
import {prepareResearchDataset,replayQuantRules,QUANT_RESEARCH_PROTOCOL,QUANT_RESEARCH_POLICY,researchValidationFolds,type ResearchDataset} from "./researchReplay";
import {validateQuantConfig,type QuantConfig} from "./strategies";
import {QUANT_RULE_PROFILES} from "./rules";
import {freezeQuantExitRisk} from "./exitPolicy";
import {RECLAIM_VOLUME_FLOOR,type EntryExperimentVariant} from "./researchEntryExperiment";

const hash=(v:unknown)=>createHash("sha256").update(JSON.stringify(v)).digest("hex");
/** Dedicated offline report: no rule registration, holdout claim or execution promotion. */
export async function compareTrendEntryExperiment(input:ResearchDataset,config:QuantConfig, options?: {reclaimVolumeFloor: boolean}){
 if(config.strategies.length!==1||config.strategies[0]!=="trend_pullback")throw new Error("趋势对照仅允许趋势回踩策略");
 return compareQuantEntryExperiment(input,config,options);
}

export async function compareQuantEntryExperiment(input:ResearchDataset,config:QuantConfig, options?: {reclaimVolumeFloor: boolean}){
 const c=validateQuantConfig(structuredClone(config));
 if(c.strategies.length!==1||!["trend_pullback","volatility_breakout"].includes(c.strategies[0])||c.timeframe!==input.timeframe)throw new Error("开仓对照仅允许单一趋势回踩或波动突破策略及匹配周期");
 const breakout=c.strategies[0]==="volatility_breakout";
 if (breakout && options?.reclaimVolumeFloor) throw new Error("收盘量比实验仅适用于趋势回踩");
 const volumeFloor = options?.reclaimVolumeFloor ? RECLAIM_VOLUME_FLOOR : undefined;
 const variant:EntryExperimentVariant=breakout?"breakout_retest_confirmation":
   volumeFloor === undefined ? "trend_reclaim_confirmation" : "trend_reclaim_volume_confirmation";
 const data=prepareResearchDataset(input.candles,input.timeframe,input.candles.at(-1)!.timestamp+input.duration,input.funding,input.instrument);
 if(data.hash!==input.hash)throw new Error("开仓对照数据摘要与输入不一致");
 const rules=structuredClone(QUANT_RULE_PROFILES.standard),exitRisk=freezeQuantExitRisk({maxHoldingHours:4});
 const recipe={protocol:1,baselineReplayProtocol:QUANT_RESEARCH_PROTOCOL,datasetHash:data.hash,config:c,rules,exitRisk,
  variants:["baseline",variant],...(volumeFloor === undefined ? {} : {volumeFloor}),confirmation:breakout?
   {maximumBars:3,trigger:"touch_frozen_prior_20_bar_extreme_and_close_outside",invalidation:"setup_stop_or_opposing_hourly_regime_or_close_inside_range",sameBarPolicy:"invalidation_first"}:
   {maximumBars:3,trigger:"close_beyond_setup_extreme",invalidation:"setup_stop_or_hourly_regime",sameBarPolicy:"invalidation_first"}};
 const runs=[];
 for(const segment of ["training","validation"] as const)for(const costFactor of [1,2]){
  const baseline=await replayQuantRules(data,c,rules,segment,costFactor,exitRisk,"baseline");
  const candidate=await replayQuantRules(data,c,rules,segment,costFactor,exitRisk,variant);
  const metrics=(result:typeof baseline)=>{
   const attempts=result.entryExperiment?.attempts??[];
   const rejectedByReason:Record<string,number>={};
   for(const attempt of attempts)if(attempt.outcome==="rejected")rejectedByReason[attempt.rejection??"unknown"]=(rejectedByReason[attempt.rejection??"unknown"]??0)+1;
   const held=result.trades.map(t=>t.exitTime-t.entryTime).sort((a,b)=>a-b);
   const quantile=(q:number)=>held.length?held[Math.min(held.length-1,Math.floor(q*(held.length-1)))]:null;
   const costs=costFactor*(2*(c.feeBpsPerSide+c.slippageBpsPerSide)+c.maxSpreadBps)/10000;
   const r=result.trades.map(t=>{const risk=t.quantity*(Math.abs(t.entry-t.stop)+t.entry*costs);return risk>0?t.pnl/risk:null;});
   return {...result.metrics,entryFunnel:{rawCandidates:attempts.reduce((n,a)=>n+a.candidates.length,0),
    eligibleSetups:attempts.filter(a=>["baseline_candidate","setup_armed","breakout_armed"].includes(a.reason)).length,
    readyForExecution:attempts.filter(a=>a.selectedSignal!==undefined).length,filled:attempts.filter(a=>a.outcome==="filled").length,
    executionRejected:attempts.filter(a=>a.outcome==="rejected").length,rejectedByReason,
    expired:attempts.filter(a=>a.reason==="confirmation_expired").length,
    invalidated:attempts.filter(a=>["setup_stop_touched","trend_invalidated","retest_failed"].includes(a.reason)).length,
    eligibilityCancelled:attempts.filter(a=>a.reason==="entry_unavailable"&&a.setupAt!==null).length,
    pendingAtSegmentEnd:Number(result.entryExperiment?.pendingAtSegmentEnd!==null&&result.entryExperiment?.pendingAtSegmentEnd!==undefined)},
    roundTripNotionalUsdt:result.trades.reduce((n,t)=>n+t.quantity*(t.entry+t.exit),0),
    meanNetR:r.length&&r.every(v=>v!==null)?r.reduce<number>((n,v)=>n+v!,0)/r.length:null,
    initialRBasis:"frozen_effective_stop_plus_modeled_round_trip_costs",holdingMs:{p10:quantile(.1),median:quantile(.5),p90:quantile(.9)},
    shortHoldingShares:[60000,300000,900000].map(thresholdMs=>({thresholdMs,count:held.filter(n=>n<thresholdMs).length,denominator:held.length,
      share:held.length?held.filter(n=>n<thresholdMs).length/held.length:null}))};
  };
  runs.push({segment,costFactor,baseline:{...baseline,comparisonMetrics:metrics(baseline)},candidate:{...candidate,comparisonMetrics:metrics(candidate)}});
 }
 type Replay = Awaited<ReturnType<typeof replayQuantRules>>;
 const folds: {from: number; to: number; baseline: Replay; candidate: Replay; stress: Replay}[] = [];
 if (volumeFloor !== undefined) for (const range of researchValidationFolds(data)) {
   const baseline = await replayQuantRules(data,c,rules,range,1,exitRisk,"baseline");
   const candidate = await replayQuantRules(data,c,rules,range,1,exitRisk,variant);
   const stress = await replayQuantRules(data,c,rules,range,QUANT_RESEARCH_POLICY.stressCostFactor,exitRisk,variant);
   folds.push({from: data.candles[range.begin].timestamp, to: data.candles[range.end - 1].timestamp + data.duration,
     baseline, candidate, stress});
 }
 const report={protocol:1,kind:breakout?"offline_breakout_entry_comparison":"offline_trend_entry_comparison",recipe,recipeHash:hash(recipe),
  ...(volumeFloor === undefined ? {} : {folds}),
  snapshot:{candles:data.candles,funding:data.funding,instrument:data.instrument},runs,
  decision:"retain_baseline_pending_acceptance",eligibleForPromotion:false,
  limitations:["synthetic_or_user_supplied_data_is_not_verified_exchange_history","holdout_independence_not_registered","single_symbol_no_portfolio_competition",
   "live_cooldown_not_simulated","current_instrument_constraints_not_historical_rules","trade_ohlc_proxy_not_dynamic_or_native_exit_parity",
   ...(!data.funding?["funding_missing"]:[]),...(!data.instrument?["quantity_constraints_missing"]:[])]};
 return {...report,digest:hash(report)};
}
