import type { QuantConfig, QuantSignal } from "./strategies";
import {QuantEntryBlockedError} from './entryGuard';
import { QUANT_DEFAULT_MAKER_FEE_BPS, quantRoundTripCost, type QuantEntryExecution } from "./costModel";
import { alignOrderPrice } from "../utils/orderUtils";

export function quantSignalEntryExecution(
  signal: Pick<QuantSignal, "entryCostMode"> | undefined,
): QuantEntryExecution {
  return signal?.entryCostMode === "maker" ? "maker" : "taker";
}

export const QUANT_MIN_REWARD_RISK_FLOOR = 1.2;
/** Configurable only upward: a missing, invalid or looser value falls back to the 1.2 floor. */
export function quantMinRewardRisk(config: Partial<Pick<QuantConfig, "minRewardRisk">>) {
  const value = Number(config.minRewardRisk);
  return Number.isFinite(value) && value > QUANT_MIN_REWARD_RISK_FLOOR ? value : QUANT_MIN_REWARD_RISK_FLOOR;
}

/** Upper price reserves margin; a short's worst stop risk is at the lower fill price. */
export function quantSizingPrices(signal: QuantSignal, config: QuantConfig, reference: number) {
  const buffer = (Math.min(20, signal.stopPct * 5000) + config.slippageBpsPerSide) / 10000;
  if (![reference,signal.entry,buffer].every(n=>Number.isFinite(n)&&n>0) || buffer>=1)
    throw new Error("量化预估成交价格无效");
  const marginPrice = Math.max(reference, signal.entry) * (1 + buffer);
  const riskPrice = signal.side === "short" ? Math.min(reference, signal.entry) * (1 - buffer) : marginPrice;
  return { marginPrice, riskPrice };
}

/** Only an exchange-enforced limit (IOC or Post-Only GTX) can replace the adverse budget price. */
export function quantExecutionSizingPrices(signal: QuantSignal, config: QuantConfig, reference: number,
  execution: {executionType: 'market'|'protected_ioc'|'passive_maker'; price: number; tif?: string}) {
  const prices = quantSizingPrices(signal, config, reference);
  if (execution.executionType === 'market') return prices;
  if (execution.executionType === 'protected_ioc') {
    if (execution.tif !== 'ioc' || !Number.isFinite(execution.price) || execution.price <= 0)
      throw new Error('量化 IOC 保护价格或订单类型无效');
  } else {
    if (execution.tif !== 'gtx' || !Number.isFinite(execution.price) || execution.price <= 0)
      throw new Error('量化被动 Maker(GTX) 限价或订单类型无效');
  }
  // Keep the upper margin reserve, including for shorts; never enlarge quantity through a lower reserve.
  return {marginPrice: Math.max(prices.marginPrice, execution.price), riskPrice: execution.price};
}

export function usesBinanceValidationIoc(exchange: string, signal: QuantSignal | undefined, config: QuantConfig | undefined) {
  return exchange === "binance" && signal?.validation === "testnet_cadence" &&
    (config?.execution === "testnet" || config?.execution === "live");
}

/** Use the executable tick when the default IOC buffer alone would invalidate the entry. */
export function validationIocPrice(signal: QuantSignal, config: QuantConfig, reference: number, defaultPrice: number, tick: number) {
  if (signal.validation !== "testnet_cadence") return defaultPrice;
  try {
    quantEntryPlan(signal, config, defaultPrice, "budget_estimate");
    return defaultPrice;
  } catch (error) {
    if (!(error instanceof QuantEntryBlockedError)) throw error;
  }
  const tighter = signal.side === "long" ? reference < defaultPrice : reference > defaultPrice;
  if (!tighter || alignOrderPrice(reference, tick, "up") !== reference) return defaultPrice;
  try {
    quantEntryPlan(signal, config, reference, "budget_estimate");
    return reference;
  } catch (error) {
    if (!(error instanceof QuantEntryBlockedError)) throw error;
    return defaultPrice;
  }
}

/** Freeze the strategy's price targets; execution must still have room after costs. */
export function quantEntryPlan(signal: Pick<QuantSignal, "side" | "entry" | "stopPct" | "targetPct" | "validationReversionMean" | "maxPriceRisk" | "entryCostMode">, config: QuantConfig, entry: number,
  stage: 'price_assessment'|'budget_estimate'|'executable_quote'|'confirmed_fill'='price_assessment') {
	const direction = signal.side === "long" ? 1 : -1;
	const maxPriceRisk =
		typeof signal.maxPriceRisk === "number" && Number.isFinite(signal.maxPriceRisk) && signal.maxPriceRisk > 0.01
			? Math.min(0.015, signal.maxPriceRisk)
			: 0.01;
	const anchorStop = signal.entry * (1 - direction * signal.stopPct);
	// Adverse fills may only tighten the stop to preserve the hard price-risk ceiling.
	const stopPrice = direction === 1 ? Math.max(anchorStop, entry * (1 - maxPriceRisk)) : Math.min(anchorStop, entry * (1 + maxPriceRisk));
	const targetPrice = signal.entry * (1 + direction * signal.targetPct);
	const risk = direction * (entry - stopPrice) / entry;
	const rewardPrice = signal.validationReversionMean === undefined ? targetPrice
		: direction === 1 ? Math.min(targetPrice, signal.validationReversionMean) : Math.max(targetPrice, signal.validationReversionMean);
	const reward = direction * (rewardPrice - entry) / entry;
	const entryExecution = quantSignalEntryExecution(signal);
	const cost = quantRoundTripCost(config, entryExecution);
	const edgeBps = (reward - cost) * 10000;
	const rewardRisk = (reward - cost) / (risk + cost);
	const minRewardRisk = quantMinRewardRisk(config);
	if (!["long", "short"].includes(signal.side) || ![signal.entry, entry, signal.stopPct, signal.targetPct, stopPrice, targetPrice, cost, risk, reward].every(Number.isFinite) ||
		(signal.validationReversionMean !== undefined && !(Number.isFinite(signal.validationReversionMean) && signal.validationReversionMean > 0)) ||
		entry <= 0 || stopPrice <= 0 || targetPrice <= 0 || risk <= 0 || risk > maxPriceRisk + 1e-10 || reward <= 0 ||
		cost < 0 || edgeBps < config.minEdgeBps || rewardRisk < minRewardRisk) {
		const finite=(value:number)=>Number.isFinite(value)?value:null;
		const costBps = entryExecution === "maker"
			? {
				entryExecution: "maker" as const,
				roundTripFee: finite(QUANT_DEFAULT_MAKER_FEE_BPS + config.feeBpsPerSide),
				roundTripSlippage: finite(config.slippageBpsPerSide),
				spread: finite(config.maxSpreadBps),
				total: finite(cost * 10000),
			}
			: {
				roundTripFee: finite(2 * config.feeBpsPerSide),
				roundTripSlippage: finite(2 * config.slippageBpsPerSide),
				spread: finite(config.maxSpreadBps),
				total: finite(cost * 10000),
			};
		throw new QuantEntryBlockedError('quant_entry_estimate_rejected',
      `量化成交价已破坏固定止损、目标空间或扣费后盈亏比：价格风险 ${(risk*100).toFixed(3)}%（须 >0 且 ≤${(maxPriceRisk*100).toFixed(2)}%），扣费空间 ${edgeBps.toFixed(2)} bps（须 ≥${config.minEdgeBps}），扣费盈亏比 ${rewardRisk.toFixed(3)}（须 ≥${minRewardRisk}）`,
      {version:1,stage,side:signal.side,signalEntry:finite(signal.entry),evaluatedEntry:finite(entry),stopPct:finite(signal.stopPct),
        targetPct:finite(signal.targetPct),stopPrice:finite(stopPrice),targetPrice:finite(targetPrice),
        ...(signal.validationReversionMean !== undefined && { validationReversionMean:finite(signal.validationReversionMean), rewardPrice:finite(rewardPrice) }),
        risk:finite(risk),reward:finite(reward),
        costBps,
        edgeBps:finite(edgeBps),rewardRisk:finite(rewardRisk),limits:{maxPriceRisk,minEdgeBps:finite(config.minEdgeBps),minRewardRisk}});
	}
	return { stopPrice, targetPrice, edgeBps, rewardRisk };
}

/** Bound loss at the fixed stop including modeled costs; higher leverage cannot expand this budget. */
export function quantRiskMargin(signal: QuantSignal, config: QuantConfig, entry = signal.entry, leverage = config.leverage) {
	const plan = quantEntryPlan(signal, config, entry,'budget_estimate');
	const lossRate = Math.abs(entry - plan.stopPrice) / entry + quantRoundTripCost(config, quantSignalEntryExecution(signal));
	if (!(config.maxTradeLossUsdt > 0 && Number.isFinite(config.maxTradeLossUsdt)) || !(leverage >= 1 && Number.isFinite(leverage)))
		throw new Error("量化单笔止损预算或杠杆无效");
	return Math.min(config.marginUsdt, config.maxTradeLossUsdt / (leverage * lossRate));
}

/** Actual stop loss including modeled costs, independent of the margin ceiling. */
export function quantFilledStopRisk(signal: QuantSignal, config: QuantConfig, entry: number, baseQuantity: number) {
  const plan = quantEntryPlan(signal, config, entry,'confirmed_fill');
  if (![baseQuantity,config.maxTradeLossUsdt].every(n=>Number.isFinite(n)&&n>0))
    throw new Error("量化成交数量或止损预算无效");
  const cost = quantRoundTripCost(config, quantSignalEntryExecution(signal));
  return baseQuantity*(Math.abs(entry-plan.stopPrice)+entry*cost);
}
