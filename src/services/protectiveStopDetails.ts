import {decodeGateClientOrderId} from "./gateSignedJson";
import { exchangeIdentifier } from "../utils/exchangeIdentifier";

export interface ProtectiveStopDetails {
  id: string;
  contract: string;
  /** Still outstanding/cancellable, including paused orders that provide no coverage. */
  active: boolean;
  side: "long" | "short" | "unknown";
  triggerPrice: number | null;
  createdAt?: number;
  markPrice: boolean;
  stopMarket: boolean;
  takeProfitMarket?: boolean;
  closeAll: boolean;
  reduceOnly: boolean;
  /** null means no expiry; zero means the expiry could not be verified. */
  expiresAt: number | null;
  /** Binance TradFi can report a trigger before its child receipt becomes visible. */
  unresolvedTrigger?: boolean;
  gateChild?: {orderId:string;clientOrderId:string};
  execution?: { orderId: string; clientOrderId: string; quantity: number; triggeredAt: number };
}
const yes = (v: unknown) => v === true || v === "true";
const no = (v: unknown) => v === false || v === "false";
const number = (v: unknown) => (typeof v === "number" || typeof v === "string" && v.trim() !== "") && Number.isFinite(Number(v)) ? Number(v) : null;
function identity(id: unknown, actualContract: unknown, contract: string, expectedId: string) {
  if (exchangeIdentifier(id) !== expectedId || actualContract !== contract) throw new Error("保护单查询返回其他订单或合约，拒绝接管或撤销");
}
function active(state: unknown, open: string, ended: string[]) {
  if (state === open) return true;
  if (typeof state === "string" && ended.includes(state)) return false;
  throw new Error("保护单状态无法核验");
}

export function binanceProtectiveStop(r: any, contract: string, id: string): ProtectiveStopDetails | null {
  identity(r?.algoId, r?.symbol, contract.replace("_", ""), id);
  const isActive = active(r.algoStatus, "NEW", ["CANCELED", "EXPIRED", "REJECTED", "FINISHED", "TRIGGERED"]);
  const side = r.positionSide === "LONG" && r.side === "SELL" ? "long" : r.positionSide === "SHORT" && r.side === "BUY" ? "short" : "unknown";
  const expiry = number(r.goodTillDate);
  const quantity = number(r.actualQty), triggeredAt = number(r.triggerTime);
  const execution = r.algoStatus === "FINISHED" && r.actualType === "MARKET" &&
    r.actualOrderId && r.actualOrderId !== "0" && typeof r.clientAlgoId === "string" && r.clientAlgoId &&
    quantity !== null && quantity > 0 && triggeredAt !== null && Number.isSafeInteger(triggeredAt) && triggeredAt > 0
    ? { orderId: exchangeIdentifier(r.actualOrderId), clientOrderId: r.clientAlgoId, quantity, triggeredAt } : undefined;
  return { id, contract, active: isActive, side, triggerPrice: number(r.triggerPrice), markPrice: r.workingType === "MARK_PRICE",
    ...(!execution && (r.algoStatus === "TRIGGERED" || r.algoStatus === "FINISHED") ? {unresolvedTrigger: true} : {}),
    ...(Number.isSafeInteger(Number(r.createTime)) && Number(r.createTime)>0 ? {createdAt:Number(r.createTime)} : {}),
    ...(r.algoType === "CONDITIONAL" && r.orderType === "TAKE_PROFIT_MARKET" && no(r.priceProtect) ? {takeProfitMarket:true} : {}),
    stopMarket: r.algoType === "CONDITIONAL" && r.orderType === "STOP_MARKET" && no(r.priceProtect),
    closeAll: yes(r.closePosition), reduceOnly: yes(r.closePosition) && side !== "unknown",
    expiresAt: expiry === 0 ? null : expiry ?? 0, ...(execution ? {execution} : {}) };
}

export function okxProtectiveStop(rows: any, contract: string, id: string): ProtectiveStopDetails | null {
  if (!Array.isArray(rows)) throw new Error("OKX 保护单核验返回格式异常");
  if (!rows.length) return null;
  if (rows.length !== 1) throw new Error("OKX 保护单查询返回不唯一");
  const r = rows[0]; identity(r.algoId, r.instId, contract.replace("_", "-") + "-SWAP", id);
  const isActive = r.state === "pause" || active(r.state, "live", ["canceled", "effective", "order_failed", "partially_effective"]);
  const side = r.posSide === "long" && r.side === "sell" ? "long" : r.posSide === "short" && r.side === "buy" ? "short" : "unknown";
  const createdAt = number(r.cTime);
  const actualQty = number(r.actualSz), triggeredAt = number(r.triggerTime ?? r.uTime);
  const actualOrderIdRaw = Array.isArray(r.ordIdList) && r.ordIdList.length > 0 ? r.ordIdList[0] : r.ordId;
  const execution = r.state === "effective" &&
    (!Array.isArray(r.ordIdList) || r.ordIdList.length<=1) &&
    (!r.ordId || String(r.ordId)==="0" || String(r.ordId)===String(actualOrderIdRaw)) &&
    actualOrderIdRaw && String(actualOrderIdRaw) !== "0" && typeof r.algoClOrdId === "string" && r.algoClOrdId &&
    actualQty !== null && actualQty > 0 && triggeredAt !== null && Number.isSafeInteger(triggeredAt) && triggeredAt > 0
    ? { orderId: exchangeIdentifier(actualOrderIdRaw), clientOrderId: r.algoClOrdId, quantity: actualQty, triggeredAt } : undefined;
  // OKX TP uses a fixed-size reduce-only trigger. It can prove an exit only
  // after execution, never provide live full-position stop coverage.
  const tp=!!execution && r.ordType==="trigger" && yes(r.reduceOnly) && number(r.orderPx)===-1 &&
    number(r.sz)===actualQty && r.triggerPxType==="mark" && Number(r.triggerPx)>0;
  return { id, contract, active: isActive, side, triggerPrice: number(tp?r.triggerPx:r.slTriggerPx),
    ...(tp?{takeProfitMarket:true}:{}),
    ...(createdAt !== null && Number.isSafeInteger(createdAt) && createdAt > 0 ? { createdAt } : {}),
    markPrice: tp || r.slTriggerPxType === "mark",
    stopMarket: (r.state === "live" || !!execution) && r.ordType === "conditional" && number(r.slOrdPx) === -1,
    closeAll: number(r.closeFraction) === 1, reduceOnly: side !== "unknown", expiresAt: null,
    ...(execution ? { execution } : {}) };
}

export function gateProtectiveStop(r: any, contract: string, id: string): ProtectiveStopDetails | null {
  identity(r?.idString ?? r?.id_string ?? r?.id, r?.initial?.contract, contract, id);
  const isActive = r.status === "inactive" || active(r.status, "open", ["finished", "invalid"]);
  const initial = r.initial, trigger = r.trigger || {}, kind = r.orderType ?? r.order_type;
  const side = kind === "close-long-position" ? "long" : kind === "close-short-position" ? "short" : "unknown";
  const auto = initial.autoSize ?? initial.auto_size;
  const all = number(initial.amount ?? initial.size) === 0 &&
    (auto ? auto === (side === "long" ? "close_long" : side === "short" ? "close_short" : "") : yes(initial.close ?? initial.isClose ?? initial.is_close));
  const created = number(r.createTime ?? r.create_time), expiration = number(trigger.expiration);
  const childId=r.trade_id ?? r.tradeId;
  const clientOrderId=decodeGateClientOrderId(initial.text);
  const gateChild=r.status==="finished" && (r.finish_as ?? r.finishAs)==="succeeded" &&
    childId && String(childId)!=="0" && clientOrderId ? {orderId:exchangeIdentifier(childId),clientOrderId} : undefined;
  return { id, contract, active: isActive, side, triggerPrice: number(trigger.price),
    ...(gateChild?{gateChild}:{}),
    ...(gateChild && number(trigger.strategyType ?? trigger.strategy_type)===0 &&
      number(trigger.rule)===(side==="long"?1:side==="short"?2:-1) && number(initial.price)===0 &&
      initial.tif==="ioc"?{takeProfitMarket:true}:{}),
    ...(created !== null && created > 0 ? { createdAt: Math.round(created * 1000) } : {}),
    markPrice: number(trigger.priceType ?? trigger.price_type) === 1,
    stopMarket: (r.status === "open" || !!gateChild) && number(trigger.strategyType ?? trigger.strategy_type) === 0 && number(trigger.rule) === (side === "long" ? 2 : side === "short" ? 1 : -1) &&
      number(initial.price) === 0 && initial.tif === "ioc",
    closeAll: all, reduceOnly: all || yes(initial.reduceOnly ?? initial.reduce_only ?? initial.isReduceOnly ?? initial.is_reduce_only),
    expiresAt: created !== null && created > 0 && expiration !== null && expiration > 0 ? (created + expiration) * 1000 : 0 };
}

/** A tighter existing stop may be kept, but never accept a looser price or a partial/limit/last-price order. */
export function protectiveStopMatches(stop: ProtectiveStopDetails | null, expected: { contract: string; side: string; price: number }, now = Date.now()) {
  return !!stop && stop.active === true && stop.contract === expected.contract && stop.side === expected.side && stop.closeAll === true && stop.reduceOnly === true &&
    stop.markPrice === true && stop.stopMarket === true && typeof stop.triggerPrice === "number" && Number.isFinite(stop.triggerPrice) && stop.triggerPrice > 0 &&
    Number.isFinite(expected.price) && expected.price > 0 &&
    (expected.side === "long" ? stop.triggerPrice >= expected.price : stop.triggerPrice <= expected.price) &&
    (stop.expiresAt === null || Number.isFinite(stop.expiresAt) && stop.expiresAt > now + 60000);
}
