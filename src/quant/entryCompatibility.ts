import { quantEntryPlan, quantSignalEntryExecution } from "./entryPlan";
import { quantRoundTripCost } from "./costModel";
import type { QuantConfig, QuantSignal } from "./strategies";
import type { QuantExitRisk } from "./exitPolicy";
import { isRiskResolutionEvidence, type RiskResolutionEvidence } from "./riskObservation";
import { getPositionStopLossThreshold } from "../utils/positionProfiles";

export type CompatibilityInput = { signal: QuantSignal; config: QuantConfig; entry: number; leverage: number;
  risk: QuantExitRisk; softEnabled: boolean; resolution?: RiskResolutionEvidence };
/** Entry-state envelope only: no aging decay, positive profit peak, future ATR prediction or risk relaxation. */
export function evaluateEntryCompatibility(input: CompatibilityInput) {
  const issues: string[] = [];
  let strategyDistance: number | null = null, hardDistance: number | null = null;
  let baseSoftRoi: number | null = null, softMinDistance: number | null = null, softMaxDistance: number | null = null;
  let hard: "pass" | "conflict" | "unknown" = "unknown";
  let soft: "pass" | "conflict" | "conditional" | "disabled" | "unknown" = "unknown";
  try {
    const {signal,config,entry,leverage,risk}=input;
    if(!Number.isInteger(leverage)||leverage<1||!Number.isFinite(risk.extremeRoiPercent)||risk.extremeRoiPercent>=0||
      ![config.maxTradeLossUsdt,config.marginUsdt,risk.maxHoldingHours].every(n=>Number.isFinite(n)&&n>0))throw new Error("invalid_input");
    const plan=quantEntryPlan(signal,config,entry);
    strategyDistance=Math.abs(entry-plan.stopPrice)/entry;
    hardDistance=Math.abs(risk.extremeRoiPercent)/(100*leverage);
    hard=hardDistance+1e-12>=strategyDistance?"pass":"conflict";
    if(hard==="conflict")issues.push("strategy_outside_hard_stop");
    const resolution=input.resolution;
    if(typeof input.softEnabled!=="boolean"||!resolution||!isRiskResolutionEvidence(resolution)||resolution.layers.some(l=>l.state!=="resolved"))throw new Error("soft_parameters_unverified");
    if(!input.softEnabled)soft="disabled";
    else {
      const v=resolution.effective;
      const thresholds={low:v["stopLoss.low"],mid:v["stopLoss.mid"],high:v["stopLoss.high"]};
      if(!Object.values(thresholds).every(n=>typeof n==="number"&&Number.isFinite(n)&&n<0))throw new Error("soft_threshold_invalid");
      baseSoftRoi=getPositionStopLossThreshold("scalp",leverage,thresholds as {low:number;mid:number;high:number}).threshold;
      const hi=v["monitoringConfig.atr.stopLossFactorHigh"]??1.35,lo=v["monitoringConfig.atr.stopLossFactorLow"]??0.9;
      const highThreshold=v["monitoringConfig.atr.highThresholdPercent"]??5,lowThreshold=v["monitoringConfig.atr.lowThresholdPercent"]??2;
      if(typeof highThreshold!=="number"||typeof lowThreshold!=="number"||highThreshold<=lowThreshold||lowThreshold<0)throw new Error("soft_atr_range_invalid");
      if(![hi,lo].every(n=>typeof n==="number"&&Number.isFinite(n)&&n>0))throw new Error("soft_atr_factor_invalid");
      // Factor 1 is the monitor's existing data-error fallback and must be included.
      const factors=[Number(hi),Number(lo),1];
      softMinDistance=Math.abs(baseSoftRoi)/(Math.max(...factors)*100*leverage);
      softMaxDistance=Math.abs(baseSoftRoi)/(Math.min(...factors)*100*leverage);
      soft=softMaxDistance+1e-12<strategyDistance?"conflict":softMinDistance+1e-12>=strategyDistance?"pass":"conditional";
      if(soft==="conflict")issues.push("strategy_outside_soft_stop_envelope");
      if(soft==="conditional")issues.push("soft_compatibility_depends_on_atr");
    }
  }catch(error){issues.push(error instanceof Error ? error.message : "unverified");}
  const verified=hard!=="unknown"&&soft!=="unknown";
  const rawAtr=input.signal.volatility;
  const atrEvidence=rawAtr?.protocol===1&&rawAtr.period===14&&["1m","5m","15m"].includes(rawAtr.timeframe)&&
    Number.isSafeInteger(rawAtr.barClose)&&rawAtr.barClose===input.signal.barClose&&
    [rawAtr.atrPrice,rawAtr.atrPriceFraction,input.signal.entry].every(n=>Number.isFinite(n)&&n>0)&&
    Math.abs(rawAtr.atrPrice/input.signal.entry-rawAtr.atrPriceFraction)<1e-12
    ? {protocol:1,period:14,timeframe:rawAtr.timeframe,barClose:rawAtr.barClose,atrPrice:rawAtr.atrPrice,
      atrPriceFraction:rawAtr.atrPriceFraction,source:"strategy_closed_execution_candles_not_monitor_atr"} : null;
  const inAtr=(distance:number|null)=>atrEvidence&&distance!==null&&Number.isFinite(input.entry)&&input.entry>0
    ? distance*input.entry/atrEvidence.atrPrice : null;
  return {protocol:1 as const,scope:"initial_position_only",hard,soft,verified,
    compatible:verified&&hard==="pass"&&(soft==="pass"||soft==="disabled"),strategyDistance,hardDistance,
    baseSoftRoi,softMinDistance,softMaxDistance,configHash:input.resolution?.configHash??null,
    costRate: quantRoundTripCost(input.config, quantSignalEntryExecution(input.signal)),
    riskBudgetUsdt:input.config.maxTradeLossUsdt,marginCapUsdt:input.config.marginUsdt,leverage:input.leverage,
    atrEvidence,strategyDistanceAtr:inAtr(strategyDistance),hardDistanceAtr:inAtr(hardDistance),
    softMinDistanceAtr:inAtr(softMinDistance),softMaxDistanceAtr:inAtr(softMaxDistance),issues};
}
export type EntryCompatibilityEvidence = { protocol: 1; mode: "observe" | "reject"; checkedAt: number; revision: string;
  runtimeConfigDigest?: string;
  softEnabled: boolean; resolution?: RiskResolutionEvidence; risk: QuantExitRisk; result: ReturnType<typeof evaluateEntryCompatibility> };
export function assertEntryCompatibility(evidence: EntryCompatibilityEvidence) {
  if(evidence.mode==="reject"&&!evidence.result.compatible)
    throw new Error(`quant_entry_incompatible: ${evidence.result.issues.join(",")||"compatibility_unverified"}`);
}
export function verifyFilledCompatibility(evidence: EntryCompatibilityEvidence | undefined, signal: QuantSignal, config: QuantConfig, entry: number, leverage: number) {
  if(!evidence)return; // Historical orders retain their original protocol.
  if(evidence.protocol!==1||!["observe","reject"].includes(evidence.mode))throw new Error("开仓兼容协议不可核验");
  const result=evaluateEntryCompatibility({signal,config,entry,leverage,risk:evidence.risk,softEnabled:evidence.softEnabled,resolution:evidence.resolution});
  assertEntryCompatibility({...evidence,result});
}
