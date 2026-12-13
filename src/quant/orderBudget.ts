export type QuantOrderBudgetInput={side:'long'|'short';quantity:number;multiplier:number;leverage:number;configuredLeverage:number;
 referencePrice:number;marginPrice:number;riskPrice:number;requestedMarginUsdt:number;approvedMarginUsdt:number;configuredMarginUsdt:number;observedAt:number};

/** Freeze the already-approved order. This evidence cannot increase quantity or any budget. */
export function captureQuantOrderBudget(input:QuantOrderBudgetInput){
 if(!['long','short'].includes(input.side)||![input.quantity,input.multiplier,input.leverage,input.configuredLeverage,input.referencePrice,
  input.marginPrice,input.riskPrice,input.requestedMarginUsdt,input.approvedMarginUsdt,input.configuredMarginUsdt,input.observedAt].every(v=>Number.isFinite(v)&&v>0)||
  !Number.isSafeInteger(input.observedAt)||!Number.isInteger(input.leverage)||!Number.isInteger(input.configuredLeverage))throw new Error('量化订单预算输入无效');
 const plannedMarginUsdt=input.quantity*input.multiplier*input.marginPrice/input.leverage;
 if(!Number.isFinite(plannedMarginUsdt)||plannedMarginUsdt>Math.min(input.requestedMarginUsdt,input.approvedMarginUsdt,input.configuredMarginUsdt)+1e-8)
  throw new Error('量化订单规划保证金超过批准预算');
 return {version:1 as const,...input,plannedMarginUsdt,
  // Preserve the existing post-fill ceiling, including the planned reserve.
  finalMarginCeilingUsdt:Math.min(plannedMarginUsdt,input.requestedMarginUsdt,input.configuredMarginUsdt),
  clock:'local_observation' as const,scope:'frozen_submission_not_fill_guarantee' as const};
}
export type QuantOrderBudget=ReturnType<typeof captureQuantOrderBudget>;

/** A short IOC's favorable upper fill price is not exchange bounded; retain rollback on actual excess. */
export function assessQuantFilledBudget(budget:QuantOrderBudget,fill:{quantity:number;price:number;observedAt:number}){
 if(![fill.quantity,fill.price,fill.observedAt].every(n=>Number.isFinite(n)&&n>0)||!Number.isSafeInteger(fill.observedAt)||fill.observedAt<budget.observedAt)
  throw new Error('量化实际成交预算字段无效');
 if(fill.quantity>budget.quantity+1e-12)throw new Error('量化实际成交数量超过冻结订单');
 const actualMarginUsdt=fill.quantity*budget.multiplier*fill.price/budget.leverage;
 if(!Number.isFinite(actualMarginUsdt))throw new Error('量化实际成交保证金无效');
 const caps={planned_margin_reserve:budget.plannedMarginUsdt,requested_margin:budget.requestedMarginUsdt,
  approved_margin:budget.approvedMarginUsdt,configured_margin:budget.configuredMarginUsdt};
 const exceeded=Object.entries(caps).filter(([,cap])=>actualMarginUsdt>cap+1e-8).map(([name])=>name);
 return {version:1 as const,budget:{...budget},fill:{...fill},actualMarginUsdt,exceeded,
  allowed:actualMarginUsdt<=budget.finalMarginCeilingUsdt+1e-8,
  priceAboveMarginReserveBps:(fill.price/budget.marginPrice-1)*10000,
  executionImplication:'retain_post_fill_rollback' as const};
}

/** Telemetry failure is not a financial rejection. Existing fill guards own rollback. */
export function observeQuantFilledBudget(budget:QuantOrderBudget|undefined,fill:{quantity:number;price:number;observedAt:number}){
 try{
  if(!budget)throw new Error('missing_submission_budget');
  return {status:'recorded' as const,...assessQuantFilledBudget(budget,fill)};
 }catch{return {status:'unavailable' as const,reasonCode:'invalid_fill_budget_observation' as const};}
}
