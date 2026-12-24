import { exchangeDecimal, optionalExchangeDecimal } from "../utils/exchangeDecimal";
import type { SupportedExchange } from "./exchangeCapabilities";

export interface OkxConversion {
  usdtEquity: number;
  usdEquity: number;
}

// Native size stays signed and in order units for reconciliation and reduce-only orders.
export interface PositionExposure {
  contract: string;
  venue: SupportedExchange;
  side: "long" | "short";
  quantityUnit: "base" | "contracts";
  quantity: number;
  contracts: number | null;
  basePerUnit: number | null;
  quantityStep: number | null;
  priceTick: number | null;
  notional: number | null;
  currency: "USDT" | "USD";
  source: "notionalUsd" | "value" | "notional" | "mark" | "unavailable";
  marginUsdt: number | null;
  leverage: number | null;
  invalid: boolean;
}

export interface ExchangePosition {
  contract: string;
  size: string;
  exposure: PositionExposure;
  [key: string]: any;
}

function positive(value: unknown): number {
  const n = exchangeDecimal(value, "position exposure");
  if (!(n > 0)) throw new Error("Non-positive position exposure");
  return n;
}

function optionalPositive(value: unknown) {
  const n = optionalExchangeDecimal(value, "position exposure");
  return n === undefined ? null : positive(n);
}

function consistentPrecision(inline: unknown, cached: unknown) {
  const row = optionalPositive(inline);
  const spec = optionalPositive(cached);
  if (row !== null && spec !== null && row !== spec) throw new Error("Conflicting position precision");
  return spec ?? row;
}

export function positionExposure(venue: SupportedExchange, signed: number, raw: any, info?: any): PositionExposure {
  const base = venue === "binance";
  const okx = venue === "okx";
  const quantity = Math.abs(signed);
  const result: PositionExposure = {
    contract: "", venue, side: signed > 0 ? "long" : "short", quantity, quantityUnit: base ? "base" : "contracts",
    contracts: base ? null : quantity, basePerUnit: base ? 1 : null, quantityStep: null, priceTick: null,
    notional: null, currency: "USDT", source: "unavailable", marginUsdt: null, leverage: null, invalid: false,
  };
  // Valuation failures deny increases without losing a reliable native quantity for protection.
  try {
    const symbol = base ? raw.symbol.slice(0, -4) : okx ? raw.instId.split("-")[0] : raw.contract.slice(0, -5);
    result.contract = symbol + "_USDT";
    if (info?.invalid || (info?.name && info.name !== result.contract) || (raw.ccy && raw.ccy !== "USDT") || (raw.marginAsset && raw.marginAsset !== "USDT")
      || (raw.settleCcy && raw.settleCcy !== "USDT") || (raw.ctValCcy && raw.ctValCcy !== symbol)
      || (raw.ctType && raw.ctType !== "linear") || (info?.settlementCurrency && info.settlementCurrency !== "USDT")
      || (okx && info && (info.contractType !== "linear" || info.multiplierCurrency !== symbol || info.settlementCurrency !== "USDT")))
      throw new Error("Unsupported exposure currency");
    if (okx && raw.ctVal && raw.ctValCcy !== symbol) throw new Error("Missing contract denomination");
    if (raw.quanto_multiplier != null && raw.quantoMultiplier != null
      && positive(raw.quanto_multiplier) !== positive(raw.quantoMultiplier)) throw new Error("Multiplier mismatch");
    if (raw.mark_price != null && raw.markPrice != null
      && positive(raw.mark_price) !== positive(raw.markPrice)) throw new Error("Mark mismatch");
    const multiplier = optionalPositive(okx ? raw.ctVal : raw.quanto_multiplier ?? raw.quantoMultiplier);
    const cached = optionalPositive(info?.quantoMultiplier);
    if (multiplier && cached && multiplier !== cached) throw new Error("Multiplier mismatch");
    if (base && multiplier !== null && multiplier !== 1) throw new Error("Unexpected base multiplier");
    if (!base) result.basePerUnit = multiplier ?? cached;
    result.quantityStep = consistentPrecision(raw.lotSz, info?.lotSize);
    result.priceTick = consistentPrecision(raw.tickSz, base && info?.priceTick === 0 ? null : info?.priceTick);
    if (result.quantityStep) {
      const units = quantity / result.quantityStep;
      if (!Number.isSafeInteger(Math.round(units)) || Math.round(units) < 1
        || Math.abs(units - Math.round(units)) > 4 * Number.EPSILON * Math.max(1, units))
        throw new Error("Off-step position");
    }
    const lev = optionalExchangeDecimal(okx ? raw.lever : raw.leverage, "leverage", { nonNegative: true });
    result.leverage = lev || null;
    const margin = base ? raw.positionInitialMargin : okx ? raw.imr || raw.margin : raw.margin;
    result.marginUsdt = optionalPositive(margin);
    const field = base ? "notional" : okx ? "notionalUsd" : "value";
    const direct = optionalExchangeDecimal(raw[field], field);
    const mark = optionalPositive(okx ? raw.markPx : raw.mark_price ?? raw.markPrice);
    if (direct !== undefined) {
      if (base && Math.sign(direct) !== Math.sign(signed)) throw new Error("Signed notional mismatch");
      result.notional = positive(Math.abs(direct));
      result.currency = okx ? "USD" : "USDT";
      result.source = field;
    } else if (mark && result.basePerUnit) {
      result.notional = positive(quantity * result.basePerUnit * mark);
      result.source = "mark";
    }
  } catch {
    result.invalid = true;
  }
  return result;
}

// A copied or expired Gate valuation cannot authorize an increase. Its native size remains usable for exits.
const gateEvidence = new WeakMap<PositionExposure, () => boolean>();

export function bindGateExposure(exposure: PositionExposure, current: () => boolean) {
  Object.freeze(exposure);
  gateEvidence.set(exposure, current);
}

export function assertGateExposureCurrent(exposure: PositionExposure) {
  if (exposure.venue === "gate" && !gateEvidence.get(exposure)?.())
    throw new Error("Gate position specification changed");
}

export function budgetExposure(p: ExchangePosition, fx?: OkxConversion) {
  const e = p.exposure;
  const size = exchangeDecimal(p.size, "position.size");
  if (!e || e.invalid !== false || e.contract !== p.contract || !p.contract.endsWith("_USDT") || e.quantity !== Math.abs(size)
    || e.side !== (size > 0 ? "long" : "short") || !["binance", "gate", "okx"].includes(e.venue)
    || (e.venue === "binance" ? e.quantityUnit !== "base" || e.basePerUnit !== 1 || e.contracts !== null
      : e.quantityUnit !== "contracts" || e.contracts !== e.quantity))
    throw new Error("Inconsistent position units");
  for (const side of [p.positionSide, p.posSide]) {
    if (side !== undefined && ![e.side, "both", "net"].includes(String(side).toLowerCase()))
      throw new Error("Inconsistent position direction");
  }
  assertGateExposureCurrent(e);
  const nativeSource = { binance: "notional", okx: "notionalUsd", gate: "value" }[e.venue];
  if ((e.source !== "mark" && e.source !== nativeSource) || e.currency !== (e.source === "notionalUsd" ? "USD" : "USDT"))
    throw new Error("Unverified notional source");
  let notional = positive(e.notional);
  if (p[nativeSource] != null && p[nativeSource] !== ""
    && (e.source !== nativeSource || Math.abs(exchangeDecimal(p[nativeSource], nativeSource)) !== notional))
    throw new Error("Native notional mismatch");
  if (e.basePerUnit !== null) positive(e.basePerUnit);
  if (p.margin != null && exchangeDecimal(p.margin, "margin") !== (e.marginUsdt ?? 0))
    throw new Error("Native margin mismatch");
  if (e.currency === "USD") notional = positive(notional * positive(fx?.usdtEquity) / positive(fx?.usdEquity));
  const mark = optionalPositive(p.markPrice ?? p.mark_price);
  if (e.source === "mark" && (!mark || !e.basePerUnit)) throw new Error("Missing valuation inputs");
  if (mark && e.basePerUnit !== null) {
    const computed = positive(e.quantity * positive(e.basePerUnit) * mark);
    if (Math.abs(computed - notional) > Math.max(computed, notional) * 1e-8)
      throw new Error("Position notional mismatch");
    notional = Math.max(computed, notional);
  }
  if (e.marginUsdt === null && positive(p.leverage) !== positive(e.leverage))
    throw new Error("Position leverage mismatch");
  const margin = positive(e.marginUsdt ?? notional / positive(e.leverage));
  return { side: e.side, margin, notional };
}
