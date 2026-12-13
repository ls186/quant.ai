import { exchangeDecimal } from "../utils/exchangeDecimal";
import { exchangeIdentifier } from "../utils/exchangeIdentifier";
import { inspectRecoveryOrder } from "./orderObservation";
import { poolNear, type PositionPoolClosePlan } from "./positionPoolProof";

export interface GateCloseAllReceipt {
  kind: "gate_close_all";
  id: string;
  contract: string;
  isClose: boolean;
  autoSize: string | null;
  finishAs: string;
}

function alias(order: any, names: string[]) {
  const present = names.filter(name => order[name] !== undefined);
  if (present.some(name => order[name] !== order[present[0]])) throw new Error("外部订单字段别名冲突");
  return present.length ? order[present[0]] : undefined;
}

/** Gate close-all uses a zero request quantity. Never turn that sentinel into zero fills.
 * The caller must independently prove the entire exit from fills and the flat exchange state. */
export function inspectExternalPoolClose(order: any, plan: PositionPoolClosePlan, orderId: string, filledQuantity: number) {
  const rawSize = exchangeDecimal(order?.size, "外部订单数量");
  let receipt: GateCloseAllReceipt | undefined;
  let normalized = order;
  if (rawSize === 0) {
    if (plan.environment.exchange !== "gate" || !poolNear(filledQuantity, plan.exchangeQuantity) || !(filledQuantity > 0))
      throw new Error("零数量外部订单必须有完整全平成交证明");
    const isClose = alias(order, ["isClose", "is_close"]), autoSize = alias(order, ["autoSize", "auto_size"]);
    const finishAs = alias(order, ["finishAs", "finish_as"]);
    const correctAuto = autoSize === (plan.side === "long" ? "close_long" : "close_short");
    if (exchangeIdentifier(order.id) !== orderId || order.contract !== `${plan.symbol}_USDT` || order.status !== "finished" || finishAs !== "filled" ||
        (isClose !== undefined && typeof isClose !== "boolean") || (autoSize !== undefined && autoSize !== null && autoSize !== "" && !correctAuto) ||
        (isClose !== true && !correctAuto) || exchangeDecimal(order.left, "全平订单剩余数量") !== 0)
      throw new Error("Gate 零数量全平订单标识、终态或方向不一致");
    // Any explicit execution counter is independent evidence and must agree with the fill proof.
    for (const name of ["filled", "filledSize", "executedQty"]) if (order[name] !== undefined &&
        !poolNear(exchangeDecimal(order[name], "全平已成交数量"), filledQuantity)) throw new Error("全平订单成交回报与逐笔数量冲突");
    receipt = { kind: "gate_close_all", id: orderId, contract: order.contract, isClose: isClose === true,
      autoSize: correctAuto ? autoSize : null, finishAs };
    normalized = { ...order, size: (plan.side === "long" ? -1 : 1)*filledQuantity, filled: filledQuantity, left: 0 };
  }
  const request = { contract: `${plan.symbol}_USDT`, size: Number(normalized.size), price: 0, reduceOnly: true };
  const observed = inspectRecoveryOrder(normalized, request, orderId);
  if (!observed.isTerminal || !poolNear(observed.filledSize, filledQuantity) || Math.sign(request.size) !== (plan.side === "long" ? -1 : 1) ||
      Math.abs(request.size) > plan.exchangeQuantity+1e-10) throw new Error("外部订单尚未终结或成交数量、方向不一致");
  return { request, observed, receipt };
}
