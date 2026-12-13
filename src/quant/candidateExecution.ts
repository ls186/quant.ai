import type {QuantConfig,QuantSignal} from './strategies';
import { MINUTE_SCALP } from './minuteScalp';
import {quantEntryPlan,quantSizingPrices,quantExecutionSizingPrices,quantRiskMargin} from './entryPlan';
import {QuantEntryBlockedError,quantEntryDeviationLimits,quantSignalTimingBlock} from './entryGuard';
import {readContractQuantityRules,contractNumber,floorOrderQuantity,meetsMinimumNotional} from '../utils/orderUtils';
import {validationLeverageForStop} from './exitPolicy';

export type CandidateQuote={bid:number;ask:number;receivedAt:number;requestedAt?:number;source:string;allowed:boolean;reasonCode:string;
  execution?:{executionType:'market'|'protected_ioc'|'passive_maker';price:number;tif?:string;ttlMs?:number}};
export type CandidateExecutionAssessment=ReturnType<typeof assessCandidateExecution>;

const validationPreSubmitRefusals = new Set([
  'scanner_execution_depth', 'scanner_execution_spread', 'scanner_execution_price_gap',
  'quant_entry_quote_stale', 'quant_entry_estimate_rejected',
  'quant_validation_ioc_quote_moved', 'quant_validation_notional_minimum',
]);

/** Local quote/size failures may advance the batch only before any durable intent exists. */
export function canTryNextValidationCandidate(result: {success?: boolean; reasonCode?: string; quantOrderIntentId?: string}) {
  return result.success === false && result.quantOrderIntentId === undefined &&
    validationPreSubmitRefusals.has(result.reasonCode ?? '');
}

/** A ranking preflight, never an authorization or a substitute for final quantity/portfolio checks. */
export function assessCandidateExecution(signal:QuantSignal,config:QuantConfig,quote:CandidateQuote,now=Date.now()) {
  const base={version:1 as const,checkedAt:now,quote:{...quote},signalEntry:signal.entry};
  const blocked=(reasonCode:string,evidence:unknown)=>({...base,allowed:false as const,reasonCode,evidence});
  const oldest=quote.requestedAt??quote.receivedAt;
  const maxAgeMs=signal.strategy==='minute_scalp'?MINUTE_SCALP.quoteAgeMs:15000;
  if(!Number.isSafeInteger(oldest)||oldest>quote.receivedAt||!Number.isSafeInteger(quote.receivedAt)||!Number.isSafeInteger(now)||now<quote.receivedAt||now-oldest>=maxAgeMs)
    return blocked('quant_entry_quote_stale',{maxAgeMs});
  if(!quote.allowed)return blocked(quote.reasonCode,{bid:quote.bid,ask:quote.ask});
  const timing=quantSignalTimingBlock(signal,quote,now,quantEntryDeviationLimits(signal,config.execution,quote.source));
  if(timing)return blocked(timing.reasonCode,timing.evidence);
  const reference=signal.side==='long'?quote.ask:quote.bid;
  // Match the tick-rounded order bound when available; never infer a bound from a quote alone.
  const entry=config.execution==='paper'?reference*(1+(signal.side==='long'?1:-1)*config.slippageBpsPerSide/10000):
    (quote.execution?quantExecutionSizingPrices(signal,config,reference,quote.execution):quantSizingPrices(signal,config,reference)).riskPrice;
  try {
    const plan=quantEntryPlan(signal,config,entry,'budget_estimate');
    return {...base,allowed:true as const,entry,rewardRisk:plan.rewardRisk,edgeBps:plan.edgeBps};
  }catch(error){
    if(!(error instanceof QuantEntryBlockedError))throw error;
    return blocked(error.reasonCode,error.evidence);
  }
}

/** Upper standalone budget only: portfolio allocation and actual order constraints are rechecked later. */
export function assessCandidateQuantity(signal:QuantSignal,config:QuantConfig,assessment:CandidateExecutionAssessment,
  instrument:unknown,orderType:'market'|'limit') {
  if(!assessment.allowed)return assessment;
  const fail=(reasonCode:string,evidence:unknown)=>({...assessment,allowed:false as const,reasonCode,evidence});
  let rules:ReturnType<typeof readContractQuantityRules>,minNotional:number;
  try {
    rules=readContractQuantityRules(instrument,orderType);
    const raw=(instrument as {minNotional?:unknown})?.minNotional;
    minNotional=raw===undefined?0:contractNumber(raw);
    if(!Number.isFinite(minNotional)||minNotional<0)throw new Error('合约最低名义金额无效');
  } catch(error) {return fail('quant_candidate_instrument_invalid',{error:String(error)});}
  const reference=signal.side==='long'?assessment.quote.ask:assessment.quote.bid;
  const marginPrice=config.execution==='paper'?assessment.entry:
    (assessment.quote.execution?quantExecutionSizingPrices(signal,config,reference,assessment.quote.execution):quantSizingPrices(signal,config,reference)).marginPrice;
  const leverage=validationLeverageForStop(signal,config,assessment.entry);
  const marginBudget=quantRiskMargin(signal,config,assessment.entry,leverage);
  const contracts=floorOrderQuantity(marginBudget*leverage/(marginPrice*rules.multiplier),rules.step,rules.max);
  const quantity=contracts*rules.multiplier,margin=quantity*marginPrice/leverage;
  const evidence={orderType,rules:{...rules,minNotional},leverage,marginBudget,marginPrice,contracts,quantity,margin,
    minimumNotionalPrice:config.execution==='paper'?assessment.entry:
      (assessment.quote.execution?.executionType==='protected_ioc'||assessment.quote.execution?.executionType==='passive_maker')?assessment.quote.execution.price:reference,
    scope:'standalone_budget_before_portfolio' as const};
  if(!Number.isFinite(contracts)||contracts<rules.min)return fail('quant_candidate_quantity_minimum',evidence);
  if(!Number.isFinite(margin)||margin>marginBudget+Number.EPSILON*marginBudget*4)
    return fail('quant_candidate_quantity_budget',evidence);
  if(!meetsMinimumNotional(quantity,evidence.minimumNotionalPrice,minNotional))
    return fail('quant_candidate_notional_minimum',evidence);
  return {...assessment,quantityAssessment:evidence};
}

/** Original anchor rank remains inspectable. Unavailable evidence never masquerades as executable. */
export function rankExecutableCandidates<T extends {signal:QuantSignal;rewardRisk:number}>(
  ranked:readonly T[],assessments:readonly CandidateExecutionAssessment[]) {
  if(ranked.length!==assessments.length)throw new Error('Candidate assessment count mismatch');
  return ranked.map((item,index)=>({...item,originalRank:index+1,executionAssessment:assessments[index]})).sort((a,b)=>{
    const left=a.executionAssessment,right=b.executionAssessment;
    if(left.allowed!==right.allowed)return left.allowed?-1:1;
    return left.allowed&&right.allowed?(right.rewardRisk-left.rewardRisk||right.edgeBps-left.edgeBps||a.originalRank-b.originalRank):a.originalRank-b.originalRank;
  });
}
