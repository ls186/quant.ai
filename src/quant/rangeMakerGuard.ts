import { alignOrderPrice } from "../utils/orderUtils";
import { quantRoundTripCost } from "./costModel";
import { QuantEntryBlockedError } from "./entryGuard";
import { quantEntryPlan, quantMinRewardRisk } from "./entryPlan";
import type { QuantEntryEstimate } from "./entryEstimate";
import type { QuantConfig, QuantSignal } from "./strategies";

// A stricter admission test only. Never apply to fills, recovery or exits.
export function guardedRangeMaker(s: QuantSignal, c: QuantConfig) {
  return process.env.QUANT_RANGE_GTX_COST_GUARD === "true" && c.timeframe === "15m" &&
    c.execution !== "paper" && s.strategy === "range_reversion" && s.entryCostMode === "maker" && !s.validation;
}

export type RangeMakerQuote = {
  reference: number;
  requestedAt: number;
  exchangeTimestamp: number | null;
  limit: number;
  priceTick: number;
  offsetBps: number;
};

const maxSignalAge = 60_000;
const maxQuoteAge = 5_000;

/** The original net edge already includes one round trip. Reserve one more
 * identical cost budget without changing the stop, target, leverage or sizing. */
function assertCostBuffer(s: QuantSignal, c: QuantConfig, price: number,
  stage: "price_assessment" | "executable_quote" | "budget_estimate") {
  const plan = quantEntryPlan(s, c, price, stage);
  const costBps = quantRoundTripCost(c, "maker") * 10_000;
  const edgeBps = plan.edgeBps - costBps;
  const riskBps = Math.abs(price - plan.stopPrice) / price * 10_000 + 2 * costBps;
  const rewardRisk = edgeBps / riskBps;
  if (!(Number.isFinite(rewardRisk) && edgeBps >= c.minEdgeBps && rewardRisk >= quantMinRewardRisk(c)))
    throw new QuantEntryBlockedError("quant_entry_estimate_rejected", "量化入场成本压力校验未通过", {
      stage, guardReason: "cost_buffer", price, costBps, costMultiplier: 2, edgeBps, rewardRisk,
      minEdgeBps: c.minEdgeBps, minRewardRisk: quantMinRewardRisk(c),
    });
}

export function assertRangeMakerSignal(s: QuantSignal, c: QuantConfig, now = Date.now()) {
  if (!guardedRangeMaker(s, c)) return;
  if (![now, s.barClose, s.expiresAt].every(Number.isSafeInteger) || now < s.barClose ||
      now >= Math.min(s.expiresAt, s.barClose + maxSignalAge))
    throw new QuantEntryBlockedError("quant_signal_expired", "量化信号已过期", {
      guardReason: "signal_age", now, barClose: s.barClose, expiresAt: s.expiresAt, maxSignalAge,
    });
  assertCostBuffer(s, c, s.entry, "price_assessment");
}

/** Check the latest executable book against both the original signal anchor
 * and the frozen order. This function can only veto; it never amends an order. */
export function assertRangeMakerQuote(s: QuantSignal, c: QuantConfig, quote: RangeMakerQuote, now = Date.now()) {
  if (!guardedRangeMaker(s, c)) return;
  assertRangeMakerSignal(s, c, now);
  const { requestedAt, exchangeTimestamp, reference, limit, priceTick, offsetBps } = quote;
  if (!Number.isSafeInteger(requestedAt) || requestedAt < s.barClose || requestedAt > now ||
      now - requestedAt >= maxQuoteAge || exchangeTimestamp === null ||
      !Number.isSafeInteger(exchangeTimestamp) || exchangeTimestamp < s.barClose ||
      Math.abs(now - exchangeTimestamp) >= maxQuoteAge)
    throw new QuantEntryBlockedError("quant_entry_quote_stale", "入场报价已过期或时间无效", {
      guardReason: "quote_age", now, requestedAt, exchangeTimestamp, maxQuoteAge,
    });
  if (![reference, limit, priceTick, offsetBps].every(x => Number.isFinite(x) && x > 0) ||
      offsetBps < 1 || offsetBps > 20)
    throw new QuantEntryBlockedError("quant_entry_plan_changed", "量化挂单价格不可核验", { guardReason: "limit_changed" });
  const long = s.side === "long";
  const anchor = alignOrderPrice(s.entry * (1 + (long ? -1 : 1) * offsetBps / 10_000), priceTick, long ? "down" : "up");
  if (long ? reference <= anchor || reference <= limit : reference >= anchor || reference >= limit)
    throw new QuantEntryBlockedError("quant_entry_plan_changed", "量化挂单价格已被穿过", {
      guardReason: "would_cross", reference, anchor, limit,
    });
  if (long ? limit > anchor : limit < anchor)
    throw new QuantEntryBlockedError("quant_entry_plan_changed", "量化挂单限价超过信号授权范围", {
      guardReason: "limit_changed", anchor, limit,
    });
  assertCostBuffer(s, c, reference, "executable_quote");
  assertCostBuffer(s, c, limit, "budget_estimate");
}

/** Last synchronous check after any rate-limit, configuration or transport waits. */
export function assertFrozenRangeMaker(s: QuantSignal, c: QuantConfig, estimate: QuantEntryEstimate | undefined,
  order: { type?: string; tif?: string; price?: number }, now = Date.now()) {
  if (!guardedRangeMaker(s, c)) return;
  // The exchange request infers limit from its positive price. Some adapters also set type.
  if (estimate?.reference.source !== "orderbook" || estimate.order.executionType !== "passive_maker" ||
      estimate.order.tif !== "gtx" || (order.type !== undefined && order.type !== "limit") ||
      order.tif !== "gtx" || order.price !== estimate.order.price)
    throw new QuantEntryBlockedError("quant_entry_plan_changed", "量化挂单缺少冻结报价", { guardReason: "limit_changed" });
  assertRangeMakerQuote(s, c, {
    reference: estimate.reference.price, requestedAt: estimate.reference.receivedAt,
    exchangeTimestamp: estimate.reference.exchangeTimestamp, limit: order.price,
    priceTick: Number(estimate.order.priceTick), offsetBps: Number(estimate.order.makerOffsetBps),
  }, now);
}
