/** lastHeldAt is the previous recorded observation, including any zero-fill tick. */
export type FundingQuantityLeg = { at:number; quantity:number; lastHeldAt:number };
type Timeline = {entryTime:number;exitTime:number;quantity:number;quantityLegs?:FundingQuantityLeg[];remainingQuantity?:number};

export function validateFundingQuantityTimeline(trade:Timeline) {
  const legs=trade.quantityLegs,remaining=trade.remainingQuantity??0;
  if(![trade.entryTime,trade.exitTime].every(n=>Number.isSafeInteger(n)&&n>0)||
    trade.exitTime<=trade.entryTime||!Number.isFinite(trade.quantity)||trade.quantity<=0||!legs||!Number.isFinite(remaining)||remaining<0||remaining>trade.quantity||(!legs.length&&remaining===0))
    throw new Error("资金费数量时间线缺失或持仓基础无效");
  let previous=trade.entryTime,total=0;
  const tolerance=Number.EPSILON*Math.max(trade.quantity,Number.MIN_VALUE)*Math.max(8,legs.length*2);
  for(const leg of legs) {
    if(![leg.at,leg.lastHeldAt].every(Number.isSafeInteger)||leg.at<=previous||leg.at>trade.exitTime||
      leg.lastHeldAt<previous||leg.lastHeldAt>=leg.at||!Number.isFinite(leg.quantity)||leg.quantity<=0)
      throw new Error("资金费退出腿数量、顺序或观察边界无效");
    total+=leg.quantity;
    if(total>trade.quantity+tolerance|| (leg!==legs.at(-1)&&total>=trade.quantity))
      throw new Error("资金费退出腿超过持仓数量");
    previous=leg.at;
  }
  if((remaining===0&&previous!==trade.exitTime)||Math.abs(total+remaining-trade.quantity)>tolerance)
    throw new Error("资金费退出腿未完整结清原始数量");
}

/** Call after validating the entire timeline once. Sampled intervals cannot prove fill ordering at settlement. */
export function fundingQuantityRange(trade:Timeline,at:number) {
  if(at<trade.entryTime||at>trade.exitTime)return {min:0,max:0};
  let remaining=trade.quantity;
  for(const leg of trade.quantityLegs!) {
    if(at>leg.at) {remaining=Math.max(0,remaining-leg.quantity);continue;}
    return {min:at===trade.entryTime?0:at>leg.lastHeldAt?(leg===trade.quantityLegs!.at(-1)?(trade.remainingQuantity??0):Math.max(0,remaining-leg.quantity)):remaining,max:remaining};
  }
  return {min:at===trade.entryTime?0:(trade.remainingQuantity??0),max:trade.remainingQuantity??0};
}
