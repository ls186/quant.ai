import type { IExchangeClient } from "../services/exchangeClient";
import { OrderLookupNotFoundError } from "../services/orderLookupNotFound";
import { validateExchangePositions } from "../utils/positionStateUtils";
import { inspectRecoveryOrder } from "./orderObservation";
import type { ExecutionFill } from "../services/executionFills";

const near = (a: number, b: number) =>
  Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) <= Math.max(1e-10, Math.abs(b) * 1e-9);

/** Only an independently bound, terminal native child can account for the missing local exit. */
export async function proveNativeExit(
  client: IExchangeClient,
  exchange: string,
  contract: string,
  side: string,
  missingId: string,
  closeId: string,
  closed: { quantity: number; fills: ExecutionFill[] },
  resolve: (
    order: Awaited<ReturnType<IExchangeClient["getOrder"]>>,
  ) => Promise<{ algoId: string; takeProfit: boolean }>,
) {
  const binance = exchange === "binance";
  if (
    !closed.fills.length ||
    !(closed.quantity > 0) ||
    closed.fills.some(
      (f) =>
        f.contract !== contract ||
        f.orderId !== closeId ||
        f.positionSide !== side ||
        f.side !== (side === "long" ? "sell" : "buy"),
    ) ||
    !near(
      closed.fills.reduce((sum, f) => sum + f.quantity, 0),
      closed.quantity,
    )
  )
    throw Error("原生退出成交数量或方向不一致");
  const order = await client.getOrder(closeId, contract);
  const observed = inspectRecoveryOrder(
    order,
    { contract, size: side === "long" ? -closed.quantity : closed.quantity, reduceOnly: true, price: 0 },
    closeId,
  );
  if (
    (binance && (order.closePosition !== true || order.reduceOnly !== true)) ||
    !observed.isTerminal ||
    !near(observed.filledSize, closed.quantity) ||
    order.positionSide !== side ||
    typeof order.clientOrderId !== "string" ||
    !order.clientOrderId ||
    order.clientOrderId === missingId ||
    order.orderType !== "market"
  )
    throw new Error("实际全平订单未证实属于独立的原生保护单");
  const { algoId, takeProfit } = await resolve(order);
  if (!algoId) throw Error("缺少原生保护委托编号");
  const stop = await client.getProtectiveStop?.(contract, algoId);
  if (
    !stop ||
    stop.id !== algoId ||
    stop.contract !== contract ||
    stop.side !== side ||
    stop.active !== false ||
    !stop.closeAll
  )
    throw new Error("实际全平订单的原生保护终态未核验");
  if (
    binance &&
    (stop.unresolvedTrigger ||
      !stop.markPrice ||
      !(takeProfit ? stop.takeProfitMarket : stop.stopMarket) ||
      !stop.reduceOnly ||
      stop.execution?.orderId !== closeId ||
      stop.execution.clientOrderId !== order.clientOrderId ||
      !near(stop.execution.quantity, closed.quantity) ||
      !Number.isSafeInteger(stop.execution.triggeredAt) ||
      stop.execution.triggeredAt <= 0 ||
      closed.fills.some((f) => f.timestamp < stop.execution!.triggeredAt))
  )
    throw new Error("币安原生保护单与实际成交单无法交叉核验");
  const flat = async () => {
    if (!client.getOpenConditionalOrders) throw new Error("原生全平竞态缺少条件单核验能力");
    const orders = await client.getOpenOrders(contract),
      algos = await client.getOpenConditionalOrders(contract);
    if (!Array.isArray(orders) || !Array.isArray(algos) || orders.length || algos.length)
      throw new Error("原生全平竞态仍有挂单或挂单查询无效");
    const positions = await client.getPositions(2, { forceRefresh: true });
    validateExchangePositions(positions);
    if (
      positions.some(
        (p) =>
          Number(p.size) !== 0 &&
          (!p.contract || String(p.contract).toUpperCase().replace(/[_-]/g, "") === contract.replace(/[_-]/g, "")),
      )
    )
      throw new Error("原生全平竞态交易所仓位仍未归零");
  };
  await flat();
  let stillMissing = false;
  try {
    await client.getOrderByClientId(missingId, contract);
  } catch (second) {
    if (
      second instanceof OrderLookupNotFoundError &&
      second.exchange === exchange &&
      second.contract === contract &&
      second.clientOrderId === missingId
    )
      stillMissing = true;
    else throw second;
  }
  if (!stillMissing) throw new Error("未知平仓回报已可查询，请走正常订单恢复");
  await flat();
  return { order, algoId, takeProfit, stop };
}
