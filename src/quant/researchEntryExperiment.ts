import type {OhlcvCandle} from "../backtesting/intelligentBacktest";
import type {evaluateResearchStrategies} from "./strategies";
export type ResearchEntrySignal=ReturnType<typeof evaluateResearchStrategies>["signals"][number];
export type EntryExperimentVariant="baseline"|"trend_reclaim_confirmation"|"trend_reclaim_volume_confirmation"|"breakout_retest_confirmation";
export const RECLAIM_VOLUME_FLOOR = 0.8;
export type EntryExperimentState={lastObservedAt:number;pending?:{signal:ResearchEntrySignal;high:number;low:number;armedAt:number;breakoutLevel?:number}};
export type EntryExperimentDecision={state:EntryExperimentState;signal?:ResearchEntrySignal;reason:string;setupAt:number|null;confirmedAt:number|null;breakoutLevel?:number};

/** Offline experiment only. Setup anchors remain frozen; execution still runs existing risk and price gates. */
export function advanceEntryExperiment(previous:EntryExperimentState,input:{variant:EntryExperimentVariant;now:number;duration:number;
  closedBar:OhlcvCandle;candidate?:ResearchEntrySignal;eligible:boolean;regime:string;breakoutLevel?:number;volumeRatio?:number}):EntryExperimentDecision{
 const {now,duration,closedBar:bar,candidate,variant}=input;
 if(!["baseline","trend_reclaim_confirmation","trend_reclaim_volume_confirmation","breakout_retest_confirmation"].includes(variant)||![300000,900000].includes(duration)||
   !Number.isSafeInteger(now)||now<=0||bar.timestamp+duration!==now||
   ![bar.open,bar.high,bar.low,bar.close].every(n=>Number.isFinite(n)&&n>0)||bar.high<Math.max(bar.open,bar.close)||bar.low>Math.min(bar.open,bar.close)||
   previous.lastObservedAt>now)throw new Error("开仓实验输入时间或已收盘行情无效");
 const trend=variant==="trend_reclaim_confirmation"||variant==="trend_reclaim_volume_confirmation";
 const allowedStrategy=trend?candidate?.strategy==="trend_pullback":
  variant==="breakout_retest_confirmation"?candidate?.strategy==="volatility_breakout":["trend_pullback","volatility_breakout"].includes(candidate?.strategy??"");
 if(candidate&&(candidate.ruleProfile!=="research"||!allowedStrategy||candidate.barClose!==now||
   ![candidate.entry,candidate.stopPct,candidate.targetPct].every(n=>Number.isFinite(n)&&n>0)))throw new Error("开仓实验候选不匹配");
 if(previous.pending&&(variant==="baseline"||previous.pending.signal.strategy!==(trend?"trend_pullback":"volatility_breakout")))
  throw new Error("开仓实验等待状态与变体不匹配");
 const state:EntryExperimentState=structuredClone(previous);
 const result=(reason:string,signal?:ResearchEntrySignal,setupAt=state.pending?.armedAt??null):EntryExperimentDecision=>
  ({state,reason,signal,setupAt,confirmedAt:signal?now:null,...(variant==="breakout_retest_confirmation"?
    {breakoutLevel:state.pending?.breakoutLevel??previous.pending?.breakoutLevel??(candidate?input.breakoutLevel:undefined)}:{})});
 if(now===state.lastObservedAt)return result("duplicate_observation");
 if(state.lastObservedAt>0&&now-state.lastObservedAt!==duration)throw new Error("开仓实验观察缺口");
 state.lastObservedAt=now;
 if(!input.eligible){const setupAt=state.pending?.armedAt??null;delete state.pending;return result("entry_unavailable",undefined,setupAt);}
 if(variant==="baseline")return result(candidate?"baseline_candidate":"no_candidate",candidate,candidate?now:null);
 const pending=state.pending;
 if(pending){
  const age=(now-pending.armedAt)/duration;
  const stop=pending.signal.entry*(1+(pending.signal.side==="long"?-1:1)*pending.signal.stopPct);
  const reject=(reason:string)=>{delete state.pending;return result(reason,undefined,pending.armedAt);};
  if(age>3)return reject("confirmation_expired");
  if(variant==="breakout_retest_confirmation"?
    input.regime===(pending.signal.side==="long"?"trend_down":"trend_up"):
    input.regime!==(pending.signal.side==="long"?"trend_up":"trend_down"))return reject("trend_invalidated");
  // Adverse extremes take precedence when both invalidation and recovery occur in the same closed bar.
  if(pending.signal.side==="long"?bar.low<=stop:bar.high>=stop)return reject("setup_stop_touched");
  if(variant==="breakout_retest_confirmation"){
   const level=pending.breakoutLevel;
   if(!Number.isFinite(level)||!(level!>0))throw new Error("突破实验缺少冻结的历史突破位");
   if(pending.signal.side==="long"?bar.close<=level!:bar.close>=level!)return reject("retest_failed");
   if(!(bar.low<=level!&&bar.high>=level!))return result("awaiting_retest",undefined,pending.armedAt);
   delete state.pending;
   return result("retest_confirmed",{...pending.signal,barClose:now,expiresAt:now+duration},pending.armedAt);
  }
  const recovered=pending.signal.side==="long"?bar.close>pending.high:bar.close<pending.low;
  if(!recovered)return result("awaiting_reclaim",undefined,pending.armedAt);
  if(variant==="trend_reclaim_volume_confirmation" &&
    (!Number.isFinite(input.volumeRatio) || input.volumeRatio! < RECLAIM_VOLUME_FLOOR))
    return result("awaiting_reclaim_volume",undefined,pending.armedAt);
  delete state.pending;
  return result("reclaim_confirmed",{...pending.signal,barClose:now,expiresAt:now+duration},pending.armedAt);
 }
 if(!candidate)return result("no_candidate");
 if(variant==="breakout_retest_confirmation"){
  const level=input.breakoutLevel;
  if(!Number.isFinite(level)||!(level!>0)||(candidate.side==="long"?candidate.entry<=level!:candidate.entry>=level!))
   throw new Error("突破实验候选与历史突破位不一致");
  state.pending={signal:structuredClone(candidate),high:bar.high,low:bar.low,armedAt:now,breakoutLevel:level};
  return result("breakout_armed",undefined,now);
 }
 state.pending={signal:structuredClone(candidate),high:bar.high,low:bar.low,armedAt:now};
 return result("setup_armed",undefined,now);
}
