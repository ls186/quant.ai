import type { ExecutionFill } from "../services/executionFills";
import { proveOpeningFills } from "./openFillProof";

const near = (a: number, b: number) => Number.isFinite(a) && Number.isFinite(b) && Math.abs(a-b) <= Math.max(1e-10, Math.abs(b)*1e-9);

/** One logical position's chronological cost ledger. An increase must have a known opening order. */
export function provePositionFillLedger(input: {
  fills: ExecutionFill[]; contract: string; side: "long" | "short"; entryOrderId: string;
  openings: Array<{ orderId: string; quantity: number }>; startTime: number; endTime: number; multiplier: number;
  /** Shared exchange positions must supply separately verified exchange-cost PnL. */
  grossPnl?: (fill: ExecutionFill, logicalGross: number) => number;
}) {
  const { contract, side, openings, entryOrderId, startTime, endTime, multiplier } = input;
  const openingSide = side === "long" ? "buy" : "sell";
  if (!["long","short"].includes(side) || !Number.isFinite(multiplier) || multiplier <= 0 || !openings.length ||
      new Set(openings.map(order=>order.orderId)).size !== openings.length || !openings.some(order=>order.orderId===entryOrderId))
    throw new Error("仓位成交核算缺少唯一的开仓归属");
  const fills = [...input.fills].sort((a,b)=>a.timestamp-b.timestamp || a.id.localeCompare(b.id));
  if (!Number.isSafeInteger(startTime) || !Number.isSafeInteger(endTime) || startTime>endTime || !fills.length ||
      new Set(fills.map(fill=>fill.id)).size!==fills.length || fills.some(fill=>!fill.id || !fill.orderId ||
        fill.contract!==contract || ![side,"net"].includes(fill.positionSide) || !["buy","sell"].includes(fill.side) ||
        !Number.isSafeInteger(fill.timestamp) || fill.timestamp<startTime || fill.timestamp>endTime ||
        !Number.isFinite(fill.quantity) || fill.quantity<=0 || !Number.isFinite(fill.price) || fill.price<=0 ||
        !Number.isFinite(fill.fee) || fill.feeCurrency!=="USDT")) throw new Error("仓位成交字段或唯一标识无效");
  const entries = new Map(openings.map(order=>[order.orderId, proveOpeningFills(fills, {
    orderId:order.orderId,contract,side,startTime,endTime,filledSize:order.quantity,
  })]));
  const originalTime = Math.min(...entries.get(entryOrderId)!.fills.map(fill=>fill.timestamp));
  if (fills[0].timestamp!==originalTime) throw new Error("仓位成交早于原始入场，归属不明确");
  let quantity=0, entryPrice=0, remainingOpenFee=0, openedQuantity=0, closedQuantity=0;
  const accounted = new Map<string,{gross:number;fee:number;pnl:number;logicalPnl:number;remaining:number;entryPrice:number}>();
  const closeOrders = new Map<string,{fills:ExecutionFill[];quantity:number;price:number;fee:number;pnl:number;remaining:number;timestamp:string}>();
  for (let index=0;index<fills.length;index++) {
    const fill=fills[index];
    // Exchanges provide millisecond timestamps, not an ordering proof for mixed same-time fills.
    if (index && fills[index-1].timestamp===fill.timestamp && fills[index-1].side!==fill.side)
      throw new Error("同毫秒增减仓成交顺序不明确，不能猜测成本");
    if (fill.side===openingSide) {
      if (!entries.has(fill.orderId)) throw new Error("检测到未归属的外部增仓");
      if (quantity===0 && openedQuantity>0) throw new Error("已全平后的新开仓不能沿用旧逻辑仓");
      entryPrice=(entryPrice*quantity+fill.price*fill.quantity)/(quantity+fill.quantity);
      quantity+=fill.quantity;openedQuantity+=fill.quantity;remainingOpenFee+=fill.fee;
      continue;
    }
    if (entries.has(fill.orderId) || quantity<=0 || (fill.quantity>quantity && !near(fill.quantity,quantity)))
      throw new Error("平仓数量超出当时持仓或订单方向冲突");
    const allocatedOpenFee=near(fill.quantity,quantity)?remainingOpenFee:remainingOpenFee*fill.quantity/quantity;
    const expected=(side==="long"?fill.price-entryPrice:entryPrice-fill.price)*fill.quantity*multiplier;
    if (!input.grossPnl && fill.realizedPnl!==undefined && (!Number.isFinite(fill.realizedPnl) || Math.abs(fill.realizedPnl-expected)>Math.max(1e-6,Math.abs(expected)*1e-4)))
      throw new Error("交易所已实现盈亏与当时逻辑仓成本不一致");
    const gross=input.grossPnl?input.grossPnl(fill,expected):fill.realizedPnl??expected,fee=allocatedOpenFee+fill.fee,pnl=gross-fee;
    quantity=near(fill.quantity,quantity)?0:quantity-fill.quantity;
    remainingOpenFee=quantity===0?0:remainingOpenFee-allocatedOpenFee;closedQuantity+=fill.quantity;
    if (![quantity,entryPrice,remainingOpenFee,gross,fee,pnl].every(Number.isFinite)) throw new Error("仓位成本计算溢出");
    accounted.set(fill.id,{gross,fee,pnl,logicalPnl:expected-fee,remaining:quantity,entryPrice});
    const previous=closeOrders.get(fill.orderId),group=[...(previous?.fills||[]),fill];
    const orderQuantity=(previous?.quantity||0)+fill.quantity;
    closeOrders.set(fill.orderId,{fills:group,quantity:orderQuantity,
      price:((previous?.price||0)*(previous?.quantity||0)+fill.price*fill.quantity)/orderQuantity,
      fee:(previous?.fee||0)+fee,pnl:(previous?.pnl||0)+pnl,remaining:quantity,timestamp:new Date(fill.timestamp).toISOString()});
  }
  if (![quantity,entryPrice,remainingOpenFee,openedQuantity,closedQuantity].every(Number.isFinite) || !near(openedQuantity-closedQuantity,quantity))
    throw new Error("仓位累计成交与剩余数量不一致");
  return {entries,accounted,closeOrders,quantity,entryPrice,remainingOpenFee,openedQuantity,closedQuantity};
}
