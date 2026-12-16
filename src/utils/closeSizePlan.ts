import { floorOrderQuantity, ceilCloseQuantity, subtractOrderQuantity, snapOrderQuantityToLot } from "./orderUtils";

export interface CloseSizePlan {
  closeSize: number;
  remainingSize: number;
  isFullClose: boolean;
  reason: "requested_full_close" | "rounded_to_lot" | "avoid_dust_position" | "order_size_limit" | "untradable_remainder" | "authorization_limit";
}

function remainder(quantity: number, closed: number, lotSize: number): number {
  const rest = subtractOrderQuantity(quantity, closed);
  // Ignore only representation noise relative to this position, never an absolute dust threshold.
  if (Math.abs(rest) <= Math.min(lotSize / 4, Number.EPSILON * Math.max(quantity, closed) * 4)) return 0;
  return rest;
}

/** Plans one reduce-only market order. A capped order is never reported as a complete position exit. */
export function calculateCloseSizePlan(params: {
  quantity: number; percentage: number; lotSize: number; minSize: number; maxSize?: number; maxAuthorizedClose?:number;
}): CloseSizePlan {
  const { quantity: rawQuantity, percentage, lotSize, minSize } = params;
  const maxSize = params.maxSize ?? Number.MAX_VALUE;
  if (!Number.isFinite(rawQuantity) || rawQuantity <= 0) throw new Error(`持仓数量无效: ${rawQuantity}`);
  if (!Number.isFinite(percentage) || percentage <= 0 || percentage > 100) throw new Error(`平仓百分比无效: ${percentage}`);
  if (![lotSize, minSize, maxSize].every(n => Number.isFinite(n) && n > 0) || minSize > maxSize)
    throw new Error("平仓数量步长或范围无效");
  const quantity = snapOrderQuantityToLot(rawQuantity, lotSize);
  const maximum = floorOrderQuantity(maxSize, lotSize, maxSize);
  const minimum = ceilCloseQuantity(minSize, lotSize);
  if (maximum < minimum) throw new Error("平仓数量范围内没有合法步长");

  if(params.maxAuthorizedClose!==undefined) {
    const cap=params.maxAuthorizedClose;
    if(!Number.isFinite(cap)||cap<=0||cap>=quantity) throw new Error('减仓授权必须保留正数仓位');
    const closeSize=floorOrderQuantity(Math.min(cap,ceilCloseQuantity(quantity,lotSize,percentage)),lotSize,maximum);
    if(closeSize<minimum) throw new Error('减仓授权余额不足最小下单量，禁止扩大授权');
    const remainingSize=remainder(quantity,closeSize,lotSize);
    if(remainingSize<minimum) throw new Error('授权减仓会产生不可交易尾仓，禁止擅自全平');
    return {closeSize,remainingSize,isFullClose:false,reason:'authorization_limit'};
  }

  const fullSize = floorOrderQuantity(quantity, lotSize, quantity);
  // Preserve sub-lot requests for exchanges with a dedicated full-close endpoint.
  if (fullSize === 0) return { closeSize: quantity, remainingSize: 0, isFullClose: true, reason: "requested_full_close" };
  let desired = percentage === 100 ? fullSize : Math.min(fullSize, Math.max(minimum, ceilCloseQuantity(quantity, lotSize, percentage)));
  let reason: CloseSizePlan["reason"] = percentage === 100 ? "requested_full_close" : "rounded_to_lot";
  if (percentage < 100 && remainder(quantity, desired, lotSize) < minimum) { desired = fullSize; reason = "avoid_dust_position"; }
  let closeSize = Math.min(desired, maximum);
  if (closeSize < desired) {
    reason = "order_size_limit";
    // If possible reserve one valid minimum-size order for the final chunk.
    const rest = remainder(quantity, closeSize, lotSize);
    if (rest > 0 && rest < minimum) {
      const balanced = floorOrderQuantity(remainder(quantity, minimum, lotSize), lotSize, maximum);
      if (balanced >= minimum) closeSize = balanced;
    }
  }
  const remainingSize = remainder(quantity, closeSize, lotSize);
  if (remainingSize > 0 && remainingSize < minimum && reason !== "order_size_limit") reason = "untradable_remainder";
  return { closeSize, remainingSize, isFullClose: remainingSize === 0, reason };
}
