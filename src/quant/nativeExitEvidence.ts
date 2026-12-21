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
  ) => Promise<{ algoId: string; takeProfit: boolean; parentClientId?: string }>,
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
  const gate = exchange === "gate";
  const gateZero = gate && Number(order.size) === 0;
  if (
    gate &&
    (order.status !== "finished" ||
      (order.finish_as ?? order.finishAs) !== "filled" ||
      order.reduceOnly !== true ||
      Number(order.price) !== 0 ||
      String(order.tif).toLowerCase() !== "ioc" ||
      Number(order.left) !== 0 ||
      (gateZero && (order.autoSize ?? order.auto_size) !== "close_" + side))
  )
    throw Error("Gate 全平子订单缺少终态或方向证据");
  // Gate close-all uses a zero requested size. The signed size comes only from
  // the full-lifetime ledger; verify its parent trade_id below before settlement.
  const size = side === "long" ? -closed.quantity : closed.quantity;
  if (
    gateZero &&
    [order.filled, order.filledSize, order.executedQty].some(
      (q) => q != null && Number(q) !== 0 && !near(Math.abs(Number(q)), closed.quantity),
    )
  )
    throw Error("Gate 全平成交数量冲突");
  const observed = inspectRecoveryOrder(
    gateZero ? { ...order, size, filled: closed.quantity } : order,
    { contract, size, reduceOnly: true, price: 0 },
    closeId,
  );
  if (
    (binance && (order.closePosition !== true || order.reduceOnly !== true)) ||
    !observed.isTerminal ||
    !near(observed.filledSize, closed.quantity) ||
    String(order.positionSide).toLowerCase() !== side ||
    order.clientOrderId === missingId ||
    (exchange !== "okx" && (typeof order.clientOrderId !== "string" || !order.clientOrderId)) ||
    (!gate && order.orderType !== "market")
  )
    throw Error("实际全平订单未证实属于独立的原生保护单");
  const { algoId, takeProfit, parentClientId } = await resolve(order);

  if (!algoId) throw Error("缺少原生保护委托编号");
  const stop = await client.getProtectiveStop?.(
    contract,
    algoId,
    exchange === "okx" && takeProfit ? "trigger" : "conditional",
  );
  const nativeClientId = parentClientId ?? (exchange === "okx" ? stop?.execution?.clientOrderId : order.clientOrderId);
  if (!nativeClientId || nativeClientId === missingId) throw Error("缺少独立的原生保护标识");
  if (
    !stop ||
    stop.id !== algoId ||
    stop.contract !== contract ||
    stop.side !== side ||
    stop.active !== false ||
    (!stop.closeAll && !(exchange === "okx" && takeProfit && stop.takeProfitMarket))
  )
    throw new Error("实际全平订单的原生保护终态未核验");
  if (
    stop.unresolvedTrigger ||
    !stop.markPrice ||
    !(takeProfit ? stop.takeProfitMarket : stop.stopMarket) ||
    !stop.reduceOnly
  )
    throw Error("原生保护类型无法交叉核验");
  if (gate) {
    if (
      !stop.gateChild ||
      stop.gateChild.orderId !== closeId ||
      stop.gateChild.clientOrderId !== nativeClientId ||
      order.clientOrderId !== nativeClientId ||
      (order.auto_order_id && String(order.auto_order_id) !== algoId)
    )
      throw Error("Gate 触发单与实际成交无法交叉核验");
  } else if (
    (exchange === "okx" && order.algoId !== algoId) ||
    stop.execution?.orderId !== closeId ||
    stop.execution.clientOrderId !== nativeClientId ||
    !near(stop.execution.quantity, closed.quantity) ||
    !Number.isSafeInteger(stop.execution.triggeredAt) ||
    stop.execution.triggeredAt <= 0 ||
    closed.fills.some((f) => f.timestamp < stop.execution!.triggeredAt)
  )
    throw Error("原生保护单与实际成交单无法交叉核验");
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
  return { order, algoId, takeProfit, stop, nativeClientId };
}
