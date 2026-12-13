import { getPositionExtremeStopLossPercent, getPositionMaxHoldingHours } from "../utils/positionProfiles";
import { RISK_PARAMS } from "../config/riskParams";
import { quantEntryPlan } from "./entryPlan";
import { QuantEntryBlockedError } from "./entryGuard";
import type { QuantConfig, QuantSignal } from "./strategies";

export interface QuantExitRisk {
  extremeRoiPercent: number;
  maxHoldingHours: number;
}
export interface QuantExitPolicy extends QuantExitRisk {
  protocol: 1;
  side: "long" | "short";
  strategyStopPrice: number;
  hardStopPrice: number;
  stopPrice: number;
  targetPrice: number;
}

/** Freeze before submission; leverage must never silently bypass the existing scalp/account hard loss limit. */
export function freezeQuantExitRisk(signal: Pick<QuantSignal, "maxHoldingHours" | "validation">,
  config?: Pick<QuantConfig, "execution">): QuantExitRisk {
  const extreme = Number(process.env.EXTREME_STOP_LOSS_PERCENT || -30);
  if (!Number.isFinite(extreme) || extreme >= 0 || !(signal.maxHoldingHours > 0 && Number.isFinite(signal.maxHoldingHours))) throw new Error("量化退出风险配置无效");
  const monitoredExtreme = config?.execution === "testnet" && signal.validation === "testnet_cadence"
    ? Math.max(extreme, RISK_PARAMS.EXTREME_STOP_LOSS_PERCENT) : extreme;
  if (!Number.isFinite(monitoredExtreme) || monitoredExtreme >= 0) throw new Error("量化退出风险配置无效");
  return { extremeRoiPercent: getPositionExtremeStopLossPercent("scalp", monitoredExtreme),
    maxHoldingHours: Math.min(signal.maxHoldingHours, getPositionMaxHoldingHours("scalp", 4)) };
}

/** Keep the existing ROI floor and reduce leverage when it would cut inside the strategy stop. */
export function validationLeverageForStop(signal: QuantSignal, config: QuantConfig, entry: number, risk?: QuantExitRisk): number {
  if (config.execution !== "testnet" || signal.validation !== "testnet_cadence") return config.leverage;
  const { extremeRoiPercent } = risk ?? freezeQuantExitRisk(signal, config);
  const { stopPrice } = quantEntryPlan(signal, config, entry, "budget_estimate");
  const stopDistance = Math.abs(entry - stopPrice) / entry;
  const leverage = Math.min(config.leverage, Math.floor(Math.abs(extremeRoiPercent) / (100 * stopDistance)));
  if (!Number.isSafeInteger(leverage) || leverage < 1)
    throw new QuantEntryBlockedError("quant_validation_stop_leverage", "当前验证单的策略止损距离无法满足原有硬止损上限",
      { entry, stopPrice, stopDistance, extremeRoiPercent, configuredLeverage: config.leverage });
  return leverage;
}

export function assertValidationStopLeverage(signal: QuantSignal, config: QuantConfig, entry: number,
  leverage: number, risk?: QuantExitRisk) {
  if (config.execution !== "testnet" || signal.validation !== "testnet_cadence") return;
  const stopLeverage = validationLeverageForStop(signal, config, entry, risk);
  if (leverage > stopLeverage)
    throw new QuantEntryBlockedError("quant_validation_stop_leverage", "价格风险超过该验证单的止损杠杆上限",
      { entry, leverage, stopLeverage });
}

export function createQuantExitPolicy(signal: QuantSignal, config: QuantConfig, entry: number,
  leverage = config.leverage, risk = freezeQuantExitRisk(signal)): QuantExitPolicy {
  const plan = quantEntryPlan(signal, config, entry);
  const direction = signal.side === "long" ? 1 : -1;
  if (!(leverage >= 1 && Number.isFinite(leverage)) || !(risk.extremeRoiPercent < 0 && Number.isFinite(risk.extremeRoiPercent)) ||
      !(risk.maxHoldingHours > 0 && Number.isFinite(risk.maxHoldingHours))) throw new Error("冻结的量化退出配置无效");
  const hardStopPrice = entry * (1 + direction * risk.extremeRoiPercent / (100 * leverage));
  return { protocol: 1, side: signal.side, ...risk, strategyStopPrice: plan.stopPrice, hardStopPrice,
    stopPrice: direction === 1 ? Math.max(plan.stopPrice, hardStopPrice) : Math.min(plan.stopPrice, hardStopPrice), targetPrice: plan.targetPrice };
}

export function readQuantExitPolicy(note: unknown): QuantExitPolicy | undefined {
  const text = String(note || "").trim();
  if (!text) return;
  let parsed: any;
  try { parsed = JSON.parse(text); }
  catch {
    // Ordinary AI/manual positions store prose. Damaged structured quant evidence must still fail closed.
    if (/^[{\[]/.test(text) || /multiQuant|multi_quant:/.test(text))
      throw new Error("冻结的量化退出备注损坏，无法核验");
    return;
  }
  const policy = parsed?.multiQuant?.exitPolicy;
  if (!policy) return;
  if (policy.protocol !== 1 || !["long", "short"].includes(policy.side) ||
      ![policy.strategyStopPrice, policy.hardStopPrice, policy.stopPrice, policy.targetPrice, policy.maxHoldingHours].every(n => Number.isFinite(n) && n > 0) ||
      !Number.isFinite(policy.extremeRoiPercent) || policy.extremeRoiPercent >= 0 ||
      (policy.side === "long" ? policy.stopPrice >= policy.targetPrice || policy.stopPrice < Math.max(policy.strategyStopPrice, policy.hardStopPrice)
        : policy.stopPrice <= policy.targetPrice || policy.stopPrice > Math.min(policy.strategyStopPrice, policy.hardStopPrice)))
    throw new Error("冻结的量化退出规则损坏或版本不支持");
  return policy;
}

export type QuantExitReason = "stop_loss" | "risk_stop" | "take_profit" | "max_holding";
export function quantExitAtPrice(policy: QuantExitPolicy, price: number, now: number, expiresAt: number) {
  if (![price, now, expiresAt].every(Number.isFinite) || price <= 0 || expiresAt <= 0) throw new Error("量化退出行情或期限无效");
  if (policy.side === "long" ? price <= policy.stopPrice : price >= policy.stopPrice)
    return { price, reason: (policy.stopPrice === policy.strategyStopPrice ? "stop_loss" : "risk_stop") as QuantExitReason };
  if (now >= expiresAt) return { price, reason: "max_holding" as const };
  if (policy.side === "long" ? price >= policy.targetPrice : price <= policy.targetPrice) return { price, reason: "take_profit" as const };
  return undefined;
}

/** OHLC cannot reveal the intrabar path: stop wins ties, adverse gaps fill at open, expiry uses only opening information. */
export function quantExitInBar(policy: QuantExitPolicy, bar: { timestamp: number; open: number; high: number; low: number }, expiresAt: number) {
  const opening = quantExitAtPrice(policy, bar.open, bar.timestamp, expiresAt);
  if (opening && opening.reason !== "take_profit") return opening;
  if (policy.side === "long" ? bar.low <= policy.stopPrice : bar.high >= policy.stopPrice)
    return { price: policy.stopPrice, reason: (policy.stopPrice === policy.strategyStopPrice ? "stop_loss" : "risk_stop") as QuantExitReason };
  if (policy.side === "long" ? bar.high >= policy.targetPrice : bar.low <= policy.targetPrice) return { price: policy.targetPrice, reason: "take_profit" as const };
  return undefined;
}
