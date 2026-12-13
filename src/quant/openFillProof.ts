import type { ExecutionFill } from "../services/executionFills";

/** Validate an entry's complete execution evidence before publishing any recovered position. */
export function proveOpeningFills(all: ExecutionFill[], input: {
  orderId: string; contract: string; side: "long" | "short"; startTime: number; endTime: number; filledSize: number;
}) {
  const { orderId, contract, side, startTime, endTime, filledSize } = input;
  const fills = all.filter(fill => fill.orderId === orderId);
  if (!orderId || !["long", "short"].includes(side) || !Number.isFinite(startTime) || !Number.isFinite(endTime) || startTime > endTime ||
      !Number.isFinite(filledSize) || filledSize <= 0)
    throw new Error("开仓成交字段、时间或归属不完整：核验参数无效");
  if (!fills.length)
    throw new Error(`开仓成交字段、时间或归属不完整：未查询到目标订单成交 orderId=${orderId}`);
  if (new Set(fills.map(fill => fill.id)).size !== fills.length)
    throw new Error(`开仓成交字段、时间或归属不完整：成交标识重复 orderId=${orderId}`);
  for (const fill of fills) {
    const invalid: string[] = [];
    if (!fill.id) invalid.push("id");
    if (fill.contract !== contract) invalid.push("contract");
    if (!Number.isFinite(fill.quantity) || fill.quantity <= 0) invalid.push("quantity");
    if (!Number.isFinite(fill.price) || fill.price <= 0) invalid.push("price");
    if (fill.feeCurrency !== "USDT") invalid.push("feeCurrency");
    if (!Number.isFinite(fill.fee)) invalid.push("fee");
    if (fill.side !== (side === "long" ? "buy" : "sell")) invalid.push("side");
    if (![side, "net"].includes(fill.positionSide)) invalid.push("positionSide");
    if (!Number.isSafeInteger(fill.timestamp) || fill.timestamp < startTime || fill.timestamp > endTime) invalid.push("timestamp");
    if (fill.realizedPnl !== undefined && (!Number.isFinite(fill.realizedPnl) || fill.realizedPnl !== 0)) invalid.push("realizedPnl");
    if (invalid.length)
      throw new Error(`开仓成交字段、时间或归属不完整：${invalid.join(",")}；` +
        JSON.stringify({ orderId, fillId: fill.id, contract: fill.contract, side: fill.side,
          positionSide: fill.positionSide, quantity: fill.quantity, price: fill.price,
          fee: fill.fee, feeCurrency: fill.feeCurrency, realizedPnl: fill.realizedPnl,
          timestamp: fill.timestamp, expected: { contract, side, startTime, endTime } }));
  }
  const quantity = fills.reduce((sum, fill) => sum + fill.quantity, 0);
  const price = fills.reduce((sum, fill) => sum + fill.price * fill.quantity, 0) / quantity;
  const fee = fills.reduce((sum, fill) => sum + fill.fee, 0);
  if (![quantity, price, fee].every(Number.isFinite) || quantity <= 0 || price <= 0 ||
      Math.abs(quantity - filledSize) > Math.max(1e-10, Math.abs(filledSize) * 1e-9))
    throw new Error("订单数量与逐笔开仓成交尚未齐全");
  return { fills, quantity, price, fee, openedAt: new Date(Math.min(...fills.map(fill => fill.timestamp))).toISOString() };
}
