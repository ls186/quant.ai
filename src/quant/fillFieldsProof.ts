import type {ExecutionFill} from "../services/executionFills";

/** Pure field validation: safe in read-only research without runtime database imports. */
export function checkedPoolFills(fills: ExecutionFill[], symbol: string, side: string, startTime: number, endTime: number) {
  const selected = fills.filter(fill => fill.positionSide === side || fill.positionSide === "net");
  if (new Set(selected.map(fill => fill.id)).size !== selected.length || selected.some(fill => !fill.id || !fill.orderId ||
      fill.contract !== `${symbol}_USDT` || !Number.isSafeInteger(fill.timestamp) || fill.timestamp < startTime || fill.timestamp > endTime ||
      !Number.isFinite(fill.quantity) || fill.quantity <= 0 || !Number.isFinite(fill.price) || fill.price <= 0 ||
      !Number.isFinite(fill.fee) || fill.feeCurrency !== "USDT" || !["buy", "sell"].includes(fill.side)))
    throw new Error("合并仓位成交字段、时间或唯一标识无效");
  return selected;
}

