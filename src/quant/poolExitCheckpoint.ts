import {createHash} from "node:crypto";
import type {QuantOrderIntent,QuantOrderContext} from "./orderJournal";

export type PoolExitCheckpoint={protocol:"pool_exit_checkpoint_v1";digest:string};
const payload=(intent:Pick<QuantOrderIntent,"client_order_id"|"environment"|"execution"|"symbol"|"action"|"request_json">,context:QuantOrderContext)=>({
  clientOrderId:intent.client_order_id,environment:intent.environment,execution:intent.execution,
  symbol:intent.symbol,action:intent.action,request:JSON.parse(intent.request_json),
  pool:context.positionPool,position:context.position,positionCycleCandidateId:context.positionCycleCandidateId,
  actionIntentId:context.actionIntentId,exitContext:context.exitContext,
  multiTargetExit:context.multiTargetExit,
});
export function makePoolExitCheckpoint(intent:Parameters<typeof payload>[0],context:QuantOrderContext):PoolExitCheckpoint {
  if((!context.positionPool&&!context.multiTargetExit)||intent.action!=="close") throw new Error("pool_checkpoint_requires_target");
  return {protocol:"pool_exit_checkpoint_v1",digest:createHash("sha256").update(JSON.stringify(payload(intent,context))).digest("hex")};
}
/** New checkpoints bind the immutable journal's exact pre-send target and request. Legacy journals
 * retain their existing proof checks; absence is never manufactured into a new checkpoint. */
export function assertPoolExitCheckpoint(intent:Parameters<typeof payload>[0],context:QuantOrderContext) {
  if(!context.poolExitCheckpoint) return;
  const expected=makePoolExitCheckpoint(intent,context);
  if(context.poolExitCheckpoint.protocol!==expected.protocol||context.poolExitCheckpoint.digest!==expected.digest)
    throw new Error("pool_exit_checkpoint_mismatch");
}
