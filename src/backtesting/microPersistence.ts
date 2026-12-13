/** Offline research only: one closed 5m observation after an admitted 15m recovery. */
export const MICRO_PERSISTENCE_RULES = Object.freeze({ minutes: 5, retainedFraction: 0.5, progressAtr: 0.1 });
export function evaluateMicroPersistence(input: {
 direction: 'long'|'short'; recoveryTime: number; recoveryClose: number; previousClose: number;
 setupClose: number; frozenAtr: number; commonExitTime: number;
 observation?: {timestamp:number;close:number}; mode:'hold'|'progress';
}) {
 const {observation:o}=input, sign=input.direction==='long'?1:-1;
 if(!o) return {reason:'missing_5m_observation',passed:false};
 if(![o.timestamp,o.close,input.recoveryTime,input.recoveryClose,input.previousClose,input.setupClose,input.frozenAtr,input.commonExitTime].every(Number.isFinite)||input.frozenAtr<=0)
  return {reason:'invalid_reference',passed:false};
 if(o.timestamp!==input.recoveryTime) return {reason:'nonconsecutive_observation',passed:false};
 const confirmationTime=o.timestamp+MICRO_PERSISTENCE_RULES.minutes*60000;
 if(confirmationTime>=input.commonExitTime) return {reason:'confirmation_at_or_after_exit',passed:false};
 const gain=sign*(input.recoveryClose-input.previousClose);
 if(gain<=0)return {reason:'invalid_recovery_gain',passed:false};
 const progressAtr=sign*(o.close-input.recoveryClose)/input.frozenAtr;
 const retainedFraction=1+sign*(o.close-input.recoveryClose)/gain;
 const patternPassed=input.mode==='hold'?retainedFraction>=MICRO_PERSISTENCE_RULES.retainedFraction:progressAtr>=MICRO_PERSISTENCE_RULES.progressAtr;
 const priceAdvantage=sign*(input.setupClose-o.close)>0;
 return {passed:patternPassed&&priceAdvantage,reason:!patternPassed?'persistence_failed':!priceAdvantage?'persistence_price_disadvantage':'confirmed',
  confirmationTime,progressAtr,retainedFraction,patternPassed,priceAdvantage};
}
