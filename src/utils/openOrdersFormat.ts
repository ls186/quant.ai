import { decodeGateClientOrderId } from "../services/gateSignedJson";
import { exchangeOrderSymbol } from "./exchangeIdentifier";

export interface NormalizedOpenOrder {
  id: string;
  clientOrderId: string;
  symbol: string;
  contract: string;
  side: "long" | "short";
  orderSide: "buy" | "sell";
  reduceOnly: boolean;
  orderType: string;
  tif: string;
  price: number;
  stopPrice: number;
  quantity: number;
  filledQuantity: number;
  remainingQuantity: number;
  notional: number;
  status: "open" | "partially_filled";
  createdAt: string;
  source: "quant_maker" | "quant" | "llm_resting" | "us_equity_resting" | "exchange";
  strategy?: string;
  owner?: string;
  leverage?: number;
  restingOrderId?: string;
  expiresAt?: string;
  stopLoss?: number;
  riskProfile?: string;
}

export interface OpenOrderIntentMeta {
  contract: string;
  clientOrderId?: string;
  orderId?: string;
  restingOrderId?: string;
  strategy?: string;
  owner?: string;
  leverage?: number;
  tif?: string;
  source?: "quant_maker" | "quant" | "llm_resting" | "us_equity_resting";
  expiresAt?: string;
  stopLoss?: number;
  riskProfile?: string;
}

function toNumber(value: unknown, fallback = 0): number {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function toIsoTimestamp(raw: unknown): string {
  const n = Number(raw);
  if (Number.isFinite(n) && n > 0) {
    const ms = n > 1e12 ? n : n * 1000;
    return new Date(ms).toISOString();
  }
  if (typeof raw === "string" && raw.trim()) {
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed)) return new Date(parsed).toISOString();
  }
  return new Date().toISOString();
}

export function normalizeExchangeOpenOrders(
  rawOrders: any[],
  intents: OpenOrderIntentMeta[] = [],
  contractMultipliers?: Map<string, number> | Record<string, number>,
): NormalizedOpenOrder[] {
  if (!Array.isArray(rawOrders) || rawOrders.length === 0) return [];
  const intentByClientId = new Map<string, OpenOrderIntentMeta>();
  const intentByOrderId = new Map<string, OpenOrderIntentMeta>();
  for (const intent of intents) {
    const symbol = exchangeOrderSymbol(intent.contract || "");
    if (!symbol) continue;
    if (intent.clientOrderId) intentByClientId.set(`${symbol}:${intent.clientOrderId}`, intent);
    if (intent.orderId) intentByOrderId.set(`${symbol}:${intent.orderId}`, intent);
  }

  const normalized: NormalizedOpenOrder[] = [];
  for (const o of rawOrders) {
    if (!o) continue;
    const id = String(o.id ?? o.orderId ?? o.ordId ?? "").trim();
    const contract = String(o.contract ?? o.symbol ?? "").trim();
    if (!id || !contract) continue;
    const symbol = exchangeOrderSymbol(contract);
    const signedSize = toNumber(o.size ?? o.amount ?? o.origQty ?? 0);
    const quantity = Math.abs(signedSize);
    if (!(quantity > 0)) continue;

    const rawLeft = o.left ?? o.remaining;
    const rawFilled = o.filled ?? o.executedQty;
    const filledQuantity = rawFilled !== undefined && rawFilled !== null
      ? Math.max(0, Math.min(quantity, Math.abs(toNumber(rawFilled, 0))))
      : rawLeft !== undefined && rawLeft !== null
        ? Math.max(0, Math.min(quantity, quantity - Math.abs(toNumber(rawLeft, 0))))
        : 0;
    const remainingQuantity = Math.max(0, Number((quantity - filledQuantity).toFixed(10)));

    const explicitSide = String(o.side ?? "").toLowerCase();
    const orderSide: "buy" | "sell" =
      explicitSide === "buy" ? "buy" :
      explicitSide === "sell" ? "sell" :
      signedSize < 0 ? "sell" : "buy";

    const reduceOnly = Boolean(o.is_reduce_only ?? o.reduceOnly ?? o.isReduceOnly);
    const posSideRaw = String(o.positionSide ?? o.posSide ?? "").toLowerCase();
    const side: "long" | "short" =
      posSideRaw === "long" ? "long" :
      posSideRaw === "short" ? "short" :
      reduceOnly ? (orderSide === "sell" ? "long" : "short") : (orderSide === "buy" ? "long" : "short");

    const price = Math.max(0, toNumber(o.price ?? 0));
    const stopPrice = Math.max(0, toNumber(o.stopPrice ?? o.triggerPrice ?? 0));
    const effectivePrice = price > 0 ? price : stopPrice;
    const rawMult =
      o.quantoMultiplier ??
      o.quanto_multiplier ??
      o.ctVal ??
      (contractMultipliers instanceof Map
        ? contractMultipliers.get(contract) ?? contractMultipliers.get(`${symbol}_USDT`)
        : contractMultipliers
          ? contractMultipliers[contract] ?? contractMultipliers[`${symbol}_USDT`]
          : undefined);
    const multiplier = Number.isFinite(Number(rawMult)) && Number(rawMult) > 0 ? Number(rawMult) : 1;
    const notional = effectivePrice > 0 ? Number((quantity * multiplier * effectivePrice).toFixed(4)) : 0;

    const orderType = String(o.order_type ?? o.type ?? "limit").trim().toLowerCase() || "limit";
    const clientOrderId = o.clientOrderId !== undefined && o.clientOrderId !== null && String(o.clientOrderId).trim() !== ""
      ? String(o.clientOrderId).trim()
      : decodeGateClientOrderId(o.text) || String(o.text ?? "").trim();
    const matchedIntent = (clientOrderId ? intentByClientId.get(`${symbol}:${clientOrderId}`) : undefined)
      ?? intentByOrderId.get(`${symbol}:${id}`);
    const tif = String(o.tif ?? o.timeInForce ?? matchedIntent?.tif ?? "").trim().toUpperCase();
    const status: "open" | "partially_filled" = filledQuantity > 1e-10 ? "partially_filled" : "open";
    const source: NormalizedOpenOrder["source"] =
      matchedIntent?.source
        ? matchedIntent.source
        : matchedIntent && (tif === "GTX" || String(matchedIntent.tif || "").toUpperCase() === "GTX")
          ? "quant_maker"
          : matchedIntent || clientOrderId.startsWith("q")
            ? (tif === "GTX" ? "quant_maker" : "quant")
            : clientOrderId.startsWith("eqr")
              ? "us_equity_resting"
              : clientOrderId.startsWith("r")
                ? "llm_resting"
                : "exchange";

    normalized.push({
      id,
      clientOrderId,
      symbol,
      contract,
      side,
      orderSide,
      reduceOnly,
      orderType,
      tif,
      price,
      stopPrice,
      quantity,
      filledQuantity,
      remainingQuantity,
      notional,
      status,
      createdAt: toIsoTimestamp(o.create_time ?? o.timestamp ?? o.time),
      source,
      ...(matchedIntent?.strategy ? { strategy: matchedIntent.strategy } : {}),
      ...(matchedIntent?.owner ? { owner: matchedIntent.owner } : {}),
      ...(matchedIntent?.leverage ? { leverage: matchedIntent.leverage } : {}),
      ...(matchedIntent?.restingOrderId ? { restingOrderId: matchedIntent.restingOrderId } : {}),
      ...(matchedIntent?.expiresAt ? { expiresAt: matchedIntent.expiresAt } : {}),
      ...(matchedIntent?.stopLoss ? { stopLoss: matchedIntent.stopLoss } : {}),
      ...(matchedIntent?.riskProfile ? { riskProfile: matchedIntent.riskProfile } : {}),
    });
  }

  normalized.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
  return normalized;
}
