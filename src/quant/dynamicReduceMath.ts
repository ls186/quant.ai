/** Deterministic rules shared with the live position-adjust monitor.
 * Inputs retain its ROI units and percentage-of-remaining budget semantics.
 * Review, confirmation, cooldown and execution remain caller responsibilities.
 */
export function shouldTriggerDynamicReduce(params: {
  pnlPct:number;score:number;directionOk:boolean;threshold:number;
  profitThresholdRelief:number;profitRunnerEnabled:boolean;
}):boolean {
  const effectiveThreshold=params.pnlPct>0
    ?Math.max(0,params.threshold-Math.max(0,params.profitThresholdRelief)):params.threshold;
  if(params.pnlPct>0&&params.profitRunnerEnabled)
    return params.score<effectiveThreshold&&!params.directionOk;
  return params.score<effectiveThreshold||!params.directionOk;
}

export function planDynamicReducePercentage(input:{threshold:number;score:number;minReduce:number;
  maxReduce:number;baseReducePct:number;maxAccumulatedReducePct:number;accumulatedReducePct:number}) {
  const remainingReduceRoom=Math.max(0,input.maxAccumulatedReducePct-input.accumulatedReducePct);
  if(remainingReduceRoom<input.minReduce)return {remainingReduceRoom,percentage:0,belowMinimum:true};
  const strength=Math.max(0,Math.min(1,Math.abs(input.threshold-input.score)/Math.max(1e-6,input.threshold)));
  const percentage=Math.min(remainingReduceRoom,
    Math.max(input.minReduce,Math.min(input.maxReduce,Math.round(input.baseReducePct*(0.6+0.4*strength)))));
  return {remainingReduceRoom,percentage,belowMinimum:false};
}

/** The live monitor estimates the closing fee at 5 bps; this is not a fill fee ledger. */
export function dynamicReduceProfitGate(input:{side:"long"|"short";entryPrice:number;currentPrice:number;
  quantity:number;quantoMultiplier:number;percentage:number;pnlPct:number;minNetPnlUsdt:number;minFeeCoverMultiplier:number}) {
  const closeQty=input.quantity*(input.percentage/100);
  const priceChange=input.side==="long"?input.currentPrice-input.entryPrice:input.entryPrice-input.currentPrice;
  const grossPnlOnClose=priceChange*closeQty*input.quantoMultiplier;
  const closeFeeEstimate=Math.abs(input.currentPrice*closeQty*input.quantoMultiplier*0.0005);
  const allowed=input.pnlPct<=0||grossPnlOnClose>=Math.max(input.minNetPnlUsdt,closeFeeEstimate*input.minFeeCoverMultiplier);
  return {closeQty,grossPnlOnClose,closeFeeEstimate,allowed};
}

/** Live recovery estimate: prior loss-reduction net P&L plus remaining gross less estimated close fee. */
export function recoveryExitEconomics(input:{side:"long"|"short";entryPrice:number;currentPrice:number;quantity:number;
  quantoMultiplier:number;lossRealizedPnl:number;minNetPnlUsdt:number;feeCoverMultiplier:number}) {
  const priceChange=input.side==="long"?input.currentPrice-input.entryPrice:input.entryPrice-input.currentPrice;
  const grossPnlUsdt=priceChange*input.quantity*input.quantoMultiplier;
  const closeFeeEstimate=Math.abs(input.currentPrice*input.quantity*input.quantoMultiplier*0.0005);
  const totalNetEstimate=input.lossRealizedPnl+grossPnlUsdt-closeFeeEstimate;
  return {grossPnlUsdt,closeFeeEstimate,totalNetEstimate,
    allowed:totalNetEstimate>=input.minNetPnlUsdt&&grossPnlUsdt>=closeFeeEstimate*input.feeCoverMultiplier};
}

/** Duration and ROI retain the live monitor's inclusive thresholds. */
export function lowEfficiencySignal(input:{holdingMinutes:number;minExitMinutes:number;pnlPct:number;
  score:number;directionOk:boolean;trendThreshold:number;maxAbsPnlPct:number}) {
  const staleTrend=!input.directionOk||input.score<input.trendThreshold;
  return input.holdingMinutes>=input.minExitMinutes&&Math.abs(input.pnlPct)<=input.maxAbsPnlPct&&staleTrend;
}
