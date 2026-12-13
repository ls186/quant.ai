import {evaluateStrategies,validateQuantConfig,DEFAULT_QUANT_CONFIG} from '../../quant/strategies';
import {rankQuantCandidates,resolveQuantDirectionConflict} from '../../quant/portfolio';
import {tapeHash,type ExecutionChainTape} from './executionChainTape';

/** Called only inside the isolated execution worker; the selector never supplies an open action. */
export async function replayQuantSelection(tape:ExecutionChainTape){
  const frame=tape.frames[0],q=frame.quantSelection;
  if(tape.entryRoute!=='quant'||!q)throw new Error('quant_replay_receipt_required');
  if(Object.keys(DEFAULT_QUANT_CONFIG).some(k=>!Object.hasOwn(q.config,k)))throw new Error('incomplete_quant_config');
  const config=validateQuantConfig(q.config);
  if(tapeHash(config)!==tapeHash(q.config))throw new Error('quant_config_normalization_changed');
  const {parseAiChoice}=await import('../../quant/aiSelector');
  const choice=parseAiChoice(q.text,config);
  if(choice.confidence<config.aiMinConfidence)throw new Error('quant_adoption_below_threshold');
  const evaluation=evaluateStrategies(tape.symbol,frame.candles[config.timeframe],frame.candles['1h'],config,frame.at,choice.ruleProfile);
  const selected=evaluation.signals.filter(s=>choice.strategies.includes(s.strategy)&&(choice.direction==='both'||choice.direction===s.side));
  const conflict=resolveQuantDirectionConflict(selected,config);
  const ranked=rankQuantCandidates(conflict.kept,config);
  const signal=ranked[0]?.signal;
  if(signal&&(signal.side!==tape.side||`signal:${signal.symbol}:${signal.strategy}:${signal.barClose}:${config.execution}`!==tape.signalId))
    throw new Error('quant_replayed_candidate_identity_mismatch');
  if(signal){signal.selection={source:'ai',decisionId:q.attemptId,confidence:choice.confidence,model:frame.ai!.model};
    signal.auditLink={protocol:1,candidateId:tape.signalId,evaluationId:`replay:${q.attemptId}`,environment:tape.source,aiDecisionId:q.attemptId};}
  return {config,choice,evaluation,ranked,signal,reason:signal?'native_candidate':'native_rules_or_selector_rejected'};
}
