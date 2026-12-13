// Synchronous generation checks close the final await-to-submit cancellation window.
let generation=0;
export const ruleExecutionGeneration=()=>generation;
export const invalidateRuleExecution=()=>++generation;
