import {validateStructureExitPlan,type StructureExitPlan} from './structureExitPlan';
import {assertQuantEnvironment} from './environment';

/** Shared input prerequisites only. Candidate ownership/expiry is rechecked and claimed at submission. */
export async function resolveOpenStructureExit(input:{structureExit?:unknown;side:'long'|'short';riskProfile:string;timeHorizon:string;positionCycleCandidateId?:string}):Promise<StructureExitPlan|undefined>{
 if(input.structureExit===undefined)return undefined;
 if(!input.positionCycleCandidateId||!['medium_term','long_term'].includes(input.riskProfile)||input.timeHorizon!==input.riskProfile)
  throw new Error('结构观察计划需要同档案的中长周期候选冻结记录');
 const plan=validateStructureExitPlan(input.structureExit,input.side);
 if(plan.mode==='execute'){
  if(process.env.STRUCTURE_EXIT_EXECUTION_ENABLED!=='true')throw new Error('结构退出执行尚未启用，禁止创建执行协议新仓');
  assertQuantEnvironment('testnet');
  if(plan.rules.some(rule=>rule.action.kind==='review')){
   const {getPositionExitReviewConfig}=await import('../services/positionExitReviewService');
   const config=await getPositionExitReviewConfig();
   if(!config.enabled||!config.profiles.includes(input.riskProfile as 'medium_term'|'long_term'))throw new Error('结构裁量执行需要启用对应档案的退出复核');
  }
 }
 return plan;
}
