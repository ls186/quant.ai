import { scannerMarketDataCache } from "../services/scannerMarketDataCache";
import { getEffectiveProtectionParams } from "../services/riskConfigService";
import { getMinHoldMs, getCooldownMs, getStopLossPriorityBuffer } from "../utils/monitoring";
import { applyPositionProfileToParams, getPositionStopLossThreshold } from "../utils/positionProfiles";
import { getRuntimeNumber, withRuntimeConfigSnapshot } from "../utils/runtimeConfig";
import { shouldReviewPositionExit } from "../services/positionExitReviewService";
import { volatilityFromMarket, trendFromCandles } from "./monitorMarketMath";
import { checkPartialProfit } from "./exitRuleMath";
import { riskConfigRevision } from "./riskConfigRevision";
import { quantSimulationSource } from "./simulationExecution";
import type { SoftExitObservation } from "./exitEventState";

/** Captures replay inputs only. Never calls an LLM, submits an order or shares the live monitor cache. */
export async function capturePaperSoftObservation(input:{symbol:string;side:"long"|"short";entry:number;price:number;
  leverage:number;closedPercent:number;extremeStop:number;source:string}) : Promise<SoftExitObservation> {
  const revision=riskConfigRevision(),startedAt=Date.now();
  const {getStrategyParams,getTradingStrategy}=await import("../agents/tradingAgent");
  const base=getStrategyParams(getTradingStrategy());
  const snapshot=await withRuntimeConfigSnapshot(async()=>{
    const params=await getEffectiveProtectionParams(applyPositionProfileToParams(base,"scalp"),input.symbol);
    const [stopChecks,trailingChecks,partialChecks,peakHoldMs,minProfitFloor,profitAwareFloor]=await Promise.all([
      getRuntimeNumber("STOPLOSS_CONFIRMATION_CHECKS",2),getRuntimeNumber("TRAILING_CONFIRMATION_CHECKS",3),
      getRuntimeNumber("PARTIAL_PROFIT_CONFIRMATION_CHECKS",3),getRuntimeNumber("TRAILING_PEAK_HOLD_MS",120000),
      getRuntimeNumber("MIN_PROFIT_FLOOR_PERCENT",3),getRuntimeNumber("STOPLOSS_PROFIT_AWARE_FLOOR_PERCENT",-0.8)]);
    const reviewRequired=await shouldReviewPositionExit({symbol:input.symbol,side:input.side,riskProfile:"scalp",timeHorizon:"scalp",
      actionKind:"partial_close",source:"partial_profit",reasonCode:"partial_profit",proposedPercentage:100});
    const stopWindowMs=await getRuntimeNumber("STOPLOSS_CONFIRMATION_WINDOW_MS",60000);
    return {params,stopWindowMs,stopChecks,trailingChecks,partialChecks,peakHoldMs,minProfitFloor,profitAwareFloor,reviewRequired};
  });
  const {params,reviewRequired,...scalars}=snapshot.value;
  const fallbacks:string[]=[];
  const period=params.monitoringConfig?.atr?.period??"1h",window=params.monitoringConfig?.atr?.window??14;
  let atrPercent=0, factors={stop:1,trailing:1,partial:1},trendScore=0,trendReady=false;
  if(base.enableCodeLevelProtection) {
    await Promise.all([
      (async()=>{try {
        const candles=await scannerMarketDataCache.getCandles(`${input.symbol}_USDT`,period,Math.max(window+16,30));
        const stop=volatilityFromMarket(candles,input.price,params,"stopLoss");atrPercent=stop.atrPercent;
        factors={stop:stop.factor,trailing:volatilityFromMarket(candles,input.price,params,"trailingStop").factor,
          partial:volatilityFromMarket(candles,input.price,params,"partialProfit").factor};
      }catch{fallbacks.push("atr_error_factor_one");}})(),
      (async()=>{try {
        const trend=trendFromCandles(await scannerMarketDataCache.getCandles(`${input.symbol}_USDT`,"1h",120));
        trendScore=trend.score;trendReady=trend.dataReady;
      }catch{fallbacks.push("trend_error_score_zero");}})(),
    ]);
  }
  if(input.source!==quantSimulationSource()||revision!==riskConfigRevision())throw new Error("纸面软退出观察期间行情来源或配置变化");
  if(Date.now()-startedAt>5000)throw new Error("纸面软退出观察超过行情有效窗口");
  const lowLeverage=Math.ceil(params.leverageMin+(params.leverageMax-params.leverageMin)*0.33);
  const midLeverage=Math.ceil(params.leverageMin+(params.leverageMax-params.leverageMin)*0.67);
  const trailingStop=input.leverage>midLeverage?params.stopLoss.high:input.leverage>lowLeverage?params.stopLoss.mid:params.stopLoss.low;
  const atr=params.monitoringConfig?.atr;
  // Preserve the trailing monitor's existing priority formula, including its distinct defaults.
  const priorityFactor=atrPercent>(atr?.highThresholdPercent??5)?(atr?.stopLossFactorHigh??1.2):atrPercent<(atr?.lowThresholdPercent??2)?(atr?.stopLossFactorLow??0.9):1;
  const roi=((input.price-input.entry)/input.entry*100*(input.side==="long"?1:-1))*input.leverage;
  const partial=checkPartialProfit(params,roi,input.closedPercent,factors.partial);
  const percentage=partial?partial.closePercent/(100-input.closedPercent)*100:100;
  // Persist only replay-consumed protection fields instead of full UI/strategy prose every 5 s.
  const compactParams = {
    enableCodeLevelProtection: params.enableCodeLevelProtection,
    leverageMin: params.leverageMin,
    leverageMax: params.leverageMax,
    stopLoss: params.stopLoss,
    trailingStop: params.trailingStop,
    partialTakeProfit: params.partialTakeProfit,
    monitoringConfig: params.monitoringConfig,
  };
  return {params:compactParams,enabled:base.enableCodeLevelProtection===true,...scalars,
    baseStop:getPositionStopLossThreshold("scalp",input.leverage,params.stopLoss).threshold,extremeStop:input.extremeStop,
    factors,trendScore,trailingPriorityStop:trailingStop*priorityFactor+getStopLossPriorityBuffer(params),
    minHoldMs:{stop:getMinHoldMs(params,"stopLoss"),trailing:getMinHoldMs(params,"trailingStop"),partial:getMinHoldMs(params,"partialProfit")},
    cooldownMs:getCooldownMs(params),partialReview:{decision:reviewRequired?"hold":"allow",percentage,
      evidenceId:`paper:${reviewRequired?"fixed_hold_substitute":"review_not_required"}:${snapshot.digest}`},
    evidence:{source:input.source,observedAt:startedAt,runtimeDigest:snapshot.digest,atrPeriod:period,atrPercent,trendReady,
      fallbacks,reviewMode:reviewRequired?"fixed_hold_substitute":"review_not_required"}};
}
