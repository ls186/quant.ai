import type { Client } from "@libsql/client";
import { QuantEntryBlockedError } from "./entryGuard";
import { quantEntryPlan } from "./entryPlan";
import { pendingQuantOrders } from "./orderJournal";
import { rangeReversionPriceChecks, trendPullbackPriceChecks, type QuantConfig, type QuantSignal } from "./strategies";
import { QUANT_RULE_PROFILES } from "./rules";
import { quantTimeframeMs } from "./timeframe";
import { assertMarkPriceObservation, type MarkPriceObservation } from "../services/markPriceObservation";
import { alignContractPrice } from "../utils/orderUtils";

const attemptLeadMinutes = 5;

export const VALIDATION_PROFIT_BUFFER_BPS = 5;
export const VALIDATION_PROFIT_MIN_NET_BPS = 5;
export const VALIDATION_QUOTE_MAX_AGE_MS = 5_000;
export type ReportValidationProfitCheck = (reason: string, metrics?: Record<string, number>) => void;

export function validationProfitQuote(input: {
  side: "long" | "short"; entryPrice: number; quantity: number; multiplier: number;
  entryFee: number; takerRate: number; fundingDebit: number; now: number; observedAt: number;
  levels: ReadonlyArray<{ p: number; s: number }>;
}, report?: ReportValidationProfitCheck) {
  const { side, entryPrice, quantity, multiplier, entryFee, takerRate, fundingDebit, now, observedAt, levels } = input;
  if (![entryPrice, quantity, multiplier, observedAt].every(n => Number.isFinite(n) && n > 0) ||
      ![entryFee, takerRate, fundingDebit].every(n => Number.isFinite(n) && n >= 0) || takerRate >= 1 ||
      !Number.isFinite(now) || now < observedAt || now - observedAt > VALIDATION_QUOTE_MAX_AGE_MS) {
    report?.("invalid_cost_or_quote");
    return;
  }

  let remaining = quantity;
  let turnover = 0;
  let previousPrice = side === "long" ? Infinity : 0;
  for (const { p, s } of levels) {
    if (![p, s].every(n => Number.isFinite(n) && n > 0) || (side === "long" ? p > previousPrice : p < previousPrice)) {
      report?.("invalid_depth");
      return;
    }
    const size = Math.min(remaining, s);
    turnover += p * size;
    remaining -= size;
    previousPrice = p;
    if (remaining <= quantity * 1e-12) break;
  }
  if (remaining > quantity * 1e-12) {
    report?.("insufficient_depth", { uncoveredQuantity: remaining });
    return;
  }

  const entryNotional = entryPrice * quantity * multiplier;
  const exitNotional = turnover * multiplier;
  const exitFee = exitNotional * takerRate;
  const gross = (side === "long" ? 1 : -1) * (exitNotional - entryNotional);
  const netProfit = gross - entryFee - exitFee - fundingDebit;
  const netBps = netProfit / entryNotional * 10_000;
  if (!Number.isFinite(netBps)) {
    report?.("invalid_cost_or_quote");
    return;
  }
  if (!(netBps > VALIDATION_PROFIT_BUFFER_BPS + VALIDATION_PROFIT_MIN_NET_BPS)) {
    report?.("net_below_threshold", { netProfit, netBps });
    return;
  }
  report?.("qualified", { netProfit, netBps });
  const direction = side === "long" ? 1 : -1;
  const requiredPerUnit = (entryFee + fundingDebit + entryNotional * VALIDATION_PROFIT_MIN_NET_BPS / 10_000) / (quantity * multiplier);
  const limitPrice = (entryPrice + direction * requiredPerUnit) / (1 - direction * takerRate);
  return { executionPrice: turnover / quantity, worstPrice: previousPrice, limitPrice, entryFee, exitFee, fundingDebit, netProfit, netBps, observedAt };
}

export function assertValidationStopCanTrigger(mark: MarkPriceObservation, contract: string, side: QuantSignal["side"],
  stopPrice: number, contractInfo: Parameters<typeof alignContractPrice>[1], source: string, now = Date.now()) {
  assertMarkPriceObservation(mark, contract, source, now);
  const trigger = alignContractPrice(stopPrice, contractInfo, side === "long" ? "up" : "down");
  if (side === "long" ? mark.price <= trigger : mark.price >= trigger)
    throw new Error("验证单标记价已触及冻结止损");
}

export function validationConfig(config: QuantConfig, exchange: string, network: string): QuantConfig | undefined {
  if (!["okx", "binance", "gate"].includes(exchange) || config.execution !== network || config.timeframe === "1m") return;
  const enabled = network === "testnet" ? config.testnetCadenceEnabled : network === "live" && config.liveCadenceEnabled;
  if (!enabled || !Number.isFinite(config.validationMaxMarginUsdt) || config.validationMaxMarginUsdt <= 0 ||
      !Number.isInteger(config.validationMaxLeverage) || config.validationMaxLeverage < 1) return;
  return { ...config, marginUsdt: Math.min(config.marginUsdt, config.validationMaxMarginUsdt),
    leverage: Math.min(config.leverage, config.validationMaxLeverage) };
}

export async function hasRecentQuantOpen(db: Client, environment: string, since: number) {
  const recent = await db.execute({
    sql: `SELECT 1 FROM quant_exchange_fills f WHERE environment=? AND type='open' AND timestamp>?
      AND EXISTS (SELECT 1 FROM trades t WHERE t.position_uid=f.position_uid AND t.order_id=f.order_id
        AND t.type='open' AND (t.opened_strategy GLOB 'multi_quant:*' OR
          (NULLIF(t.opened_strategy,'') IS NULL AND f.risk_profile='scalp' AND EXISTS (
            SELECT 1 FROM quant_order_intents i WHERE i.environment=f.environment
              AND i.order_id=f.order_id AND i.action='open' AND i.symbol=t.symbol
              AND json_type(i.context_json,'$.signal')='object')))) LIMIT 1`,
    args: [environment, since],
  });
  if (recent.rows.length) return true;
  const network = environment.split(":")[1];
  if (network !== "testnet" && network !== "live") return false;
  const opened = await db.execute({
    sql: "SELECT 1 FROM quant_events WHERE execution=? AND status='opened' AND created_at>? LIMIT 1",
    args: [network, new Date(since).toISOString()],
  });
  return opened.rows.length > 0;
}

export async function validationDue(db: Client, environment: string, now: number, minutes: QuantConfig["testnetCadenceMinutes"]) {
  if (await hasRecentQuantOpen(db, environment, now - (minutes - attemptLeadMinutes) * 60_000)) return false;
  return !(await pendingQuantOrders(db)).some(order => order.environment === environment);
}

export function validationSignal(config: QuantConfig, symbol: string, barClose: number, regime: string,
  features: Record<string, number>, allowedStrategies = config.strategies, allowedDirection = config.direction): QuantSignal | undefined {
  const {entry, atrPct} = features;
  if (!Number.isFinite(entry) || entry <= 0 || !(atrPct > 0 && atrPct < 3)) return undefined;
  const strategy = regime === "range" ? "range_reversion" : "trend_pullback";
  if (!config.strategies.includes(strategy) || !allowedStrategies.includes(strategy)) return undefined;
  const direction = regime === "trend_up" ? 1 : regime === "trend_down" ? -1 :
    regime === "range" ? features.executionMean20 - entry : 0;
  if (!Number.isFinite(direction) || direction === 0) return undefined;
  const side = direction > 0 ? "long" : "short";
  if ((config.direction !== "both" && config.direction !== side) ||
      (allowedDirection !== "both" && allowedDirection !== side)) return undefined;
  if (config.execution === "testnet" && strategy === "trend_pullback" &&
      !Object.values(trendPullbackPriceChecks(side, features)).every(check => check === true)) return undefined;
  const rangeValidation = config.execution === "testnet" && strategy === "range_reversion";
  if (rangeValidation && (!Number.isFinite(features.executionMean20) || features.executionMean20 <= 0 ||
      !Number.isFinite(features.executionStd20) || features.executionStd20 <= 0 ||
      !Number.isFinite(features.previousClose) || features.previousClose <= 0 ||
      !Object.values(rangeReversionPriceChecks(side, features, QUANT_RULE_PROFILES.standard.reversionDeviation)).every(Boolean)))
    return undefined;
  const stopPct = Math.max(0.002, Math.min(0.01, atrPct / 100));
  const targetPct = Math.min(0.03, Math.max(0.015, 3 * stopPct));
  const pricePlan = { side, entry, stopPct, targetPct,
    ...(rangeValidation && { validationReversionMean: features.executionMean20 }) } as const;
  try {
    const plan = quantEntryPlan(pricePlan, config, entry);
    return {validation:"testnet_cadence", version:2, strategy, ruleProfile:"standard", symbol, barClose,
      expiresAt:barClose + quantTimeframeMs(config.timeframe), ...pricePlan, maxHoldingHours:0.5,
      regime, edgeBps:plan.edgeBps, reason:rangeValidation ? "震荡偏离后收盘反转，回归空间通过成本检查" : "小仓位开仓验证"};
  } catch (error) {
    if (error instanceof QuantEntryBlockedError) return undefined;
    throw error;
  }
}
