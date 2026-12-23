import { MINUTE_SCALP } from "./minuteScalp";
import {createHash} from 'node:crypto';
import type {QuantConfig,QuantSignal} from './strategies';
import {quantEntryPlan,quantSizingPrices,quantExecutionSizingPrices,quantMinRewardRisk,quantSignalEntryExecution} from './entryPlan';
import { QUANT_DEFAULT_MAKER_FEE_BPS } from "./costModel";
import {QuantEntryBlockedError} from './entryGuard';
import {alignOrderPrice} from '../utils/orderUtils';
import {isDeepStrictEqual} from 'node:util';

/** Frozen order and sizing evidence; budget comparison retains the legacy estimate for attribution. */
export function captureQuantEntryEstimate(input:{signal:QuantSignal;config:QuantConfig;reference:number;receivedAt:number;
  referenceSource:'ticker'|'orderbook';execution:{price:number;tif?:string;executionType:'market'|'protected_ioc'|'passive_maker';protectionPercent?:number;makerOffsetBps?:number;ttlMs?:number};priceTick:number;configurationRevision?:string;runtimeConfigDigest?:string;quoteMaxAgeMs?:number}) {
  const {signal,config,reference,execution}=input;
  const configuredQuoteAge=input.quoteMaxAgeMs??30000;
  const quoteMaxAgeMs=signal.strategy==="minute_scalp"?Math.min(configuredQuoteAge,MINUTE_SCALP.quoteAgeMs):configuredQuoteAge;
  if(!Number.isSafeInteger(quoteMaxAgeMs)||quoteMaxAgeMs<=0) throw new Error('量化报价最大年龄必须为正整数毫秒');
  const legacySizing=quantSizingPrices(signal,config,reference);
  const sizing=quantExecutionSizingPrices(signal,config,reference,execution);
  const evaluate=(entry:number)=>{
    try {return {allowed:true as const,entry,...quantEntryPlan(signal,config,entry)};}
    catch(error) {
      if(!(error instanceof QuantEntryBlockedError)) throw error;
      return {allowed:false as const,entry,reasonCode:error.reasonCode,evidence:error.evidence};
    }
  };
  const isBoundLimit = execution.executionType === 'protected_ioc' || execution.executionType === 'passive_maker';
  const snapshot={version:1 as const,mode:'observe' as const,symbol:signal.symbol,side:signal.side,
    signalIdentity:structuredClone(signal),admissionConfig:structuredClone(config),configurationRevision:input.configurationRevision,runtimeConfigDigest:input.runtimeConfigDigest,
    signal:{entry:signal.entry,stopPct:signal.stopPct,targetPct:signal.targetPct,barClose:signal.barClose,expiresAt:signal.expiresAt},
    reference:{price:reference,source:input.referenceSource,receivedAt:input.receivedAt,maxAgeMs:quoteMaxAgeMs,exchangeTimestamp:null as number|null},
    order:{...execution,priceTick:Number.isFinite(input.priceTick)&&input.priceTick>0?input.priceTick:null,
      // Market orders have no exchange-enforced worst fill price. A budget estimate is not a bound.
      adverseFillBound:isBoundLimit?execution.price:null},
    sizing,admissionBasis:execution.executionType==='passive_maker'?'passive_maker' as const:execution.executionType==='protected_ioc'?'protected_ioc' as const:'budget' as const,
    costs:{feeBpsPerSide:config.feeBpsPerSide,slippageBpsPerSide:config.slippageBpsPerSide,maxSpreadBps:config.maxSpreadBps,
      ...(quantSignalEntryExecution(signal)==='maker'?{entryExecution:'maker' as const,makerFeeBps:QUANT_DEFAULT_MAKER_FEE_BPS}:{})},
    budgets:{marginUsdt:config.marginUsdt,maxTradeLossUsdt:config.maxTradeLossUsdt,maxPortfolioLossUsdt:config.maxPortfolioLossUsdt},
    limits:{minEdgeBps:config.minEdgeBps,minRewardRisk:quantMinRewardRisk(config),maxPriceRisk:0.01},
    comparison:{anchor:evaluate(signal.entry),reference:evaluate(reference),budget:evaluate(legacySizing.riskPrice),
      protectedIoc:isBoundLimit?evaluate(execution.price):null}};
  return {...snapshot,hash:createHash('sha256').update(JSON.stringify(snapshot)).digest('hex')};
}
export type QuantEntryEstimate=ReturnType<typeof captureQuantEntryEstimate>;

/** Refresh evidence from a newly checked book, without repricing the order or changing its sizing. */
export function refreshQuantEntryEstimate(estimate:QuantEntryEstimate, signal:QuantSignal, config:QuantConfig,
  reference:number, receivedAt:number, priceTick:number, revision?:string, exchangeTimestamp:number|null=null) {
  assertQuantEstimateInputs(estimate,signal,config,revision);
  const plan=quantEntryPlan(signal,config,reference,'executable_quote');
  quantEntryPlan(signal,config,estimate.sizing.riskPrice,'budget_estimate');
  const {hash:previousHash,...snapshot}=estimate;
  const refreshed={...snapshot,reference:{...snapshot.reference,price:reference,source:'orderbook' as const,receivedAt,exchangeTimestamp},
    comparison:{...snapshot.comparison,reference:{allowed:true as const,entry:reference,...plan}}};
  const result={...refreshed,hash:createHash('sha256').update(JSON.stringify(refreshed)).digest('hex')};
  const isBoundLimit=estimate.order.executionType==='protected_ioc'||estimate.order.executionType==='passive_maker';
  assertQuantEstimateOrder(result,{price:estimate.order.price,tif:estimate.order.tif,
    type:isBoundLimit?'limit':'market'},priceTick);
  return result;
}

/** Local receipt age only; does not certify the exchange timestamp of a cached upstream response. */
export function assertQuantQuoteFresh(estimate:QuantEntryEstimate,now=Date.now()) {
  const {receivedAt,maxAgeMs}=estimate.reference;
  if(!Number.isSafeInteger(now)||!Number.isSafeInteger(receivedAt)||!Number.isSafeInteger(maxAgeMs)||maxAgeMs<=0||
    now<receivedAt||now-receivedAt>=maxAgeMs)
    throw new QuantEntryBlockedError('quant_entry_quote_stale','入场报价已过期或时间无效',
      {estimateHash:estimate.hash,receivedAt,checkedAt:now,ageMs:now-receivedAt,maxAgeMs});
}

/** Same frozen signal and cost policy. The final portfolio allocation may only tighten its two ceilings. */
export function assertQuantEstimateInputs(estimate:QuantEntryEstimate,signal:QuantSignal,config:QuantConfig,revision?:string) {
  const fail=(field:string):never=>{throw new QuantEntryBlockedError('quant_entry_plan_changed','估价后信号或风险配置已变化',
    {estimateHash:estimate.hash,field});};
  if(estimate.configurationRevision!==undefined&&revision!==estimate.configurationRevision) fail('configurationRevision');
  if(!isDeepStrictEqual(estimate.signalIdentity,signal)) fail('signal');
  for(const key of Object.keys(estimate.admissionConfig) as Array<keyof QuantConfig>) {
    if(key==='marginUsdt'||key==='maxTradeLossUsdt') {
      if(!Number.isFinite(config[key])||config[key]<=0||config[key]>estimate.admissionConfig[key]) fail(key);
    } else if(!isDeepStrictEqual(estimate.admissionConfig[key],config[key])) fail(key);
  }
}

/** Preserve the submitted order and its evidence when exchange rules change; never reprice silently. */
export function assertQuantEstimateOrder(estimate:QuantEntryEstimate,order:{price?:number;tif?:string;type:'limit'|'market'},
  priceTick:number,now=Date.now()) {
  assertQuantQuoteFresh(estimate,now);
  const fail=(detail:string):never=>{throw new QuantEntryBlockedError('quant_entry_plan_changed',detail,
    {estimateHash:estimate.hash,order,frozenOrder:estimate.order,priceTick,checkedAt:now});};
  if(!Number.isSafeInteger(now)||!Number.isSafeInteger(estimate.reference.receivedAt)||now<estimate.reference.receivedAt||now>=estimate.signal.expiresAt)
    fail('入场计划已过期或时间无效');
  const isBoundLimit=estimate.order.executionType==='protected_ioc'||estimate.order.executionType==='passive_maker';
  if(order.price!==estimate.order.price||order.tif!==estimate.order.tif||order.type!==(isBoundLimit?'limit':'market'))
    fail('提交订单价格或类型与冻结估价不一致');
  if(isBoundLimit) {
    if(!Number.isFinite(priceTick)||priceTick<=0||priceTick!==estimate.order.priceTick) fail('限价合约价格步长已变化或无效');
    try {if(alignOrderPrice(order.price!,priceTick,'up')!==order.price) fail('限价提交价格不满足当前步长');}
    catch(error) {if(error instanceof QuantEntryBlockedError)throw error;fail('限价提交价格无法核验');}
  }
}
