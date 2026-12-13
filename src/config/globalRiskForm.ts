import type { StrategyParams } from "../strategies/types";
import { GLOBAL_RISK_GROUP_FALLBACKS } from "./globalRiskOverride";
import { applyPositionProfileToParams, mapStrategyToPositionProfile, POSITION_PROFILES, getPositionStopLossThreshold } from "../utils/positionProfiles";

/** Display inheritance without replacing the stored zero sentinel or enabling an override. */
export function globalRiskFormFields(base: StrategyParams, config: Record<string, {value: unknown}>) {
  const fields: Record<string, {group: string; inheritedValue: number}> = {};
  const groups = [
    {name:"stopLoss", values:[
      ["GLOBAL_STOP_LOSS_LOW",base.stopLoss.low,GLOBAL_RISK_GROUP_FALLBACKS.stopLoss.low,true],
      ["GLOBAL_STOP_LOSS_MID",base.stopLoss.mid,GLOBAL_RISK_GROUP_FALLBACKS.stopLoss.mid,true],
      ["GLOBAL_STOP_LOSS_HIGH",base.stopLoss.high,GLOBAL_RISK_GROUP_FALLBACKS.stopLoss.high,true],
    ]},
    {name:"trailingStop",values:([1,2,3] as const).flatMap(n=>[
      [`GLOBAL_TRAILING_STOP_L${n}_TRIGGER`,base.trailingStop[`level${n}`].trigger,GLOBAL_RISK_GROUP_FALLBACKS.trailingStop[`level${n}`].trigger,true],
      [`GLOBAL_TRAILING_STOP_L${n}_STOP_AT`,base.trailingStop[`level${n}`].stopAt,GLOBAL_RISK_GROUP_FALLBACKS.trailingStop[`level${n}`].stopAt,false],
    ])},
    {name:"partialTakeProfit",values:([1,2,3] as const).flatMap(n=>[
      [`GLOBAL_PARTIAL_PROFIT_S${n}_TRIGGER`,base.partialTakeProfit[`stage${n}`].trigger,GLOBAL_RISK_GROUP_FALLBACKS.partialTakeProfit[`stage${n}`].trigger,true],
      [`GLOBAL_PARTIAL_PROFIT_S${n}_CLOSE_PCT`,base.partialTakeProfit[`stage${n}`].closePercent,GLOBAL_RISK_GROUP_FALLBACKS.partialTakeProfit[`stage${n}`].closePercent,false],
    ])},
  ];
  for (const group of groups) {
    const active = group.values.some(([key,,,activates])=>activates && Number(config[String(key)]?.value || 0)!==0);
    for (const [key,strategyValue,fallback] of group.values)
      fields[String(key)]={group:group.name,inheritedValue:Number(active?fallback:strategyValue)};
  }
  return fields;
}

/** One source for form defaults and the actual profile/leveraged ROI interpretation. */
export function globalRiskFormMetadata(base: StrategyParams, strategy: string, config: Record<string, {value: unknown}>) {
  const profile = mapStrategyToPositionProfile(strategy);
  const profiles = Object.values(POSITION_PROFILES).map(definition => {
    const defaults = globalRiskFormFields(applyPositionProfileToParams(base, definition.id), {});
    return {
      id: definition.id, label: definition.label, maxLeverage: definition.maxLeverage,
      extremeRoiPercent: definition.extremeStopLossPercent,
      defaults: Object.fromEntries(Object.entries(defaults).map(([key, field]) => [key, field.inheritedValue])),
      leverageBands: [1, 2, 3, 5, 10, 15, 20].filter(leverage => leverage <= definition.maxLeverage).map(leverage => {
        const threshold = getPositionStopLossThreshold(definition.id, leverage);
        const tier = threshold.level.endsWith("高杠杆") ? "HIGH" : threshold.level.endsWith("中杠杆") ? "MID" : "LOW";
        return { leverage, tier, roiPercent: threshold.threshold, pricePercent: threshold.threshold / leverage };
      }),
    };
  });
  return { strategy, profile, profiles, unit: "leveraged_roi_percent", stopFallbacks: GLOBAL_RISK_GROUP_FALLBACKS.stopLoss,
    fields: globalRiskFormFields(applyPositionProfileToParams(base, profile), config) };
}
