import type { QuantConfig } from './strategies';
import { quantRoundTripCost, quantCostEvidence } from './costModel';
import { quantMinRewardRisk } from './entryPlan';

/** Reference-price estimate only. Never used to grant admission or alter strategy exits. */
export function describeQuantEntryCost(config: QuantConfig, stopPct: number, targetPct: number) {
  const cost = quantRoundTripCost(config), minRewardRisk = quantMinRewardRisk(config);
  const requiredTarget = Math.max(cost + config.minEdgeBps / 10000, minRewardRisk * (stopPct + cost) + cost);
  const edgeBps = (targetPct - cost) * 10000, rewardRisk = (targetPct - cost) / (stopPct + cost);
  const valid=[stopPct,targetPct,cost,config.minEdgeBps,minRewardRisk].every(Number.isFinite)&&stopPct>0&&targetPct>0&&cost>=0&&config.minEdgeBps>=0&&
    [config.feeBpsPerSide,config.slippageBpsPerSide,config.maxSpreadBps].every(n=>Number.isFinite(n)&&n>=0);
  const maxCostForEdge=targetPct-config.minEdgeBps/10000;
  const maxCostForRewardRisk=(targetPct-minRewardRisk*stopPct)/(1+minRewardRisk);
  const value=(n:number)=>valid&&Number.isFinite(n)?n:null;
  const economicEnvelope={version:1 as const,valid,admissionEffect:'none' as const,
    maxCostForEdgeBps:value(maxCostForEdge*10000),maxCostForRewardRiskBps:value(maxCostForRewardRisk*10000),
    maxRoundTripCostBps:value(Math.min(maxCostForEdge,maxCostForRewardRisk)*10000),
    targetGapBps:value(Math.max(0,requiredTarget-targetPct)*10000),
    binding:!valid?['invalid_input']:[...(rewardRisk<minRewardRisk?['net_reward_risk']:[]),...(edgeBps<config.minEdgeBps?['net_edge']:[])]};
  return { costEvidence: quantCostEvidence(config), roundTripCostBps:cost*10000, stopBps:stopPct*10000, targetBps:targetPct*10000,
    requiredTargetBps:requiredTarget*10000, edgeBps, rewardRisk, minEdgeBps:config.minEdgeBps, minRewardRisk,
    feasible: valid && edgeBps >= config.minEdgeBps && rewardRisk >= minRewardRisk,economicEnvelope };
}
export type QuantCostDiagnostics = {
  version: 1; basis: 'reference_price_estimate'; atrPct: number;
  trendBreakout: ReturnType<typeof describeQuantEntryCost>;
  structurePassed: number; costRejected: number; admitted: number;
};
