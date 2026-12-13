import type { QuantConfig } from "./strategies";

export type QuantEntryExecution = "taker" | "maker";
/** Binance USD-M VIP0 maker rate; research may only use it for entries simulated as resting post-only orders. */
export const QUANT_DEFAULT_MAKER_FEE_BPS = 2;

/** Configuration budgets are not historical fill facts, and omitted costs are not zero. */
export function quantCostEvidence(config: Pick<QuantConfig, "feeBpsPerSide" | "slippageBpsPerSide" | "maxSpreadBps">) {
  return {
    protocol: 1 as const, kind: "execution_budget" as const, source: "quant_config" as const,
    unit: "price_return_bps" as const, leverageApplied: false,
    components: {
      feesRoundTripBps: 2 * config.feeBpsPerSide,
      slippageRoundTripBps: 2 * config.slippageBpsPerSide,
      spreadBudgetBps: config.maxSpreadBps,
      fundingCostBps: null, modelCostBps: null,
    },
    includedCostBps: quantRoundTripCost(config) * 10000,
    completeness: "execution_costs_only" as const,
    excludedUnknown: ["funding", "model"] as const,
  };
}

/**
 * Round-trip cost as a price fraction. Taker: both sides pay fee and slippage plus spread.
 * Maker entry: entry pays only the maker fee (no slippage); exit stays taker. The full spread is
 * still charged so the maker model cannot become more optimistic than "fill at mid, exit at bid".
 */
export function quantRoundTripCost(config: Pick<QuantConfig, "feeBpsPerSide" | "slippageBpsPerSide" | "maxSpreadBps">,
	entry: QuantEntryExecution = "taker", makerFeeBps = QUANT_DEFAULT_MAKER_FEE_BPS) {
	if (entry === "taker") return (2 * (config.feeBpsPerSide + config.slippageBpsPerSide) + config.maxSpreadBps) / 10000;
	if (!Number.isFinite(makerFeeBps) || makerFeeBps < 0 || makerFeeBps > config.feeBpsPerSide)
		throw new Error("maker 手续费须在 0 与 taker 手续费之间");
	return (makerFeeBps + config.feeBpsPerSide + config.slippageBpsPerSide + config.maxSpreadBps) / 10000;
}

/**
 * Express a maker-entry cost through the existing symmetric plan formula
 * 2*(fee+slip)+spread, so quantEntryPlan's gates stay the single implementation.
 */
export function quantCostConfig<T extends QuantConfig>(config: T, entry: QuantEntryExecution = "taker", makerFeeBps = QUANT_DEFAULT_MAKER_FEE_BPS): T {
	if (entry === "taker") return config;
	const total = quantRoundTripCost(config, entry, makerFeeBps) * 10000;
	return { ...config, feeBpsPerSide: (makerFeeBps + config.feeBpsPerSide) / 2, slippageBpsPerSide: (total - makerFeeBps - config.feeBpsPerSide - config.maxSpreadBps) / 2 };
}

/**
 * Smallest stop fraction `a` (stop = a, target = k·a) whose net reward/risk clears `minRewardRisk`:
 * (k·a − c) / (a + c) ≥ R  ⇔  a ≥ c·(1 + R) / (k − R). Infinity means no stop size can pass.
 */
export function quantMinimumStopForRewardRisk(targetMultiple: number, roundTripCost: number, minRewardRisk = 1.2) {
	if (![targetMultiple, roundTripCost, minRewardRisk].every(Number.isFinite) || roundTripCost < 0) throw new Error("最小止损推导参数无效");
	return targetMultiple > minRewardRisk ? roundTripCost * (1 + minRewardRisk) / (targetMultiple - minRewardRisk) : Infinity;
}
