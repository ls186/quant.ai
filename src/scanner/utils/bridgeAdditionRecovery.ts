import type {Client,Row} from "@libsql/client";
import type {IExchangeClient} from "../../services/exchangeClient";
import {quantEnvironment,assertQuantEnvironment} from "../../quant/environment";
import type {QuantOrderIntent} from "../../quant/orderJournal";
import {settlePositionAddition} from "../../quant/positionAddition";
import {settleFullPoolExternalClose} from "../../quant/fullPoolExternalClose";
import {settleOwnedPositionChange} from "../../quant/fillReconciliation";
import {poolExchangeState} from "../../quant/positionPoolProof";
import {poolPositions} from "../../quant/positionPoolProof";
import {ensureNativeProtection} from "../../services/nativeProtection";
import {latchAccountHalt} from "../../services/accountSafety";
import type {PositionCycleExecutionContext} from "./positionCycleRecovery";

/** Replay the persisted addition plan, without fabricating a candidate or submitting an order. */
export async function restoreBridgeAddition(db:Client,client:IExchangeClient,row:Row,
  context:PositionCycleExecutionContext,orderId:string,filledSize:number){
  const env=quantEnvironment(),addition=context.bridgeAddition;
  if(!addition||context.openPlan?.transition||context.openPlan?.baselinePositionUid!==addition.position.position_uid||
    addition.plan.pool.environment.id!==row.environment_id)throw new Error("invalid_bridge_addition_identity");
  assertQuantEnvironment(env.network,String(row.environment_id));
  // This envelope adapts immutable bridge evidence to the existing settlement function.
  // It is never inserted into quant_order_intents and cannot authorize submission.
  const intent:QuantOrderIntent={client_order_id:String(row.client_order_id),environment:env.id,execution:env.network,
    symbol:String(row.symbol),action:"open",order_id:orderId,status:"accounting",last_error:null,
    request_json:JSON.stringify(context.request),
    context_json:JSON.stringify({position:addition.position,positionAddition:addition.plan}),
    created_at:new Date(Number(row.created_at)).toISOString(),updated_at:new Date().toISOString()};
  const sole=addition.plan.pool.members.length===1;
  const result=await settlePositionAddition(db,client,intent,orderId,filledSize,sole);
  if(result.forceClose)await latchAccountHalt(db,`bridge_addition_over_budget:${row.symbol}`,true);
  const commitAction=async(tx:Pick<Client,"execute">)=>{
    assertQuantEnvironment(env.network,env.id);
    const saved=(await tx.execute({sql:"SELECT execution_json FROM scanner_bridge_orders WHERE signal_id=? AND environment_id=?",
      args:[row.signal_id,env.id]})).rows[0];
    if(saved?.execution_json!==JSON.stringify(context))throw new Error("bridge_addition_checkpoint_changed");
    const action=await tx.execute({sql:`UPDATE position_action_intents SET status='committed',order_id=?,updated_at=?
      WHERE intent_id=? AND symbol=? AND side=? AND action='open' AND exchange_position_key=?
      AND status IN ('pending','uncertain','committed') AND (order_id IS NULL OR order_id=?)`,
      args:[orderId,new Date().toISOString(),context.actionIntentId,row.symbol,row.side,
        `${env.exchange}:${row.symbol}:${row.side}`,orderId]});
    if(action.rowsAffected!==1)throw new Error("bridge_addition_action_changed");
  };
  if(result.followingFullExit){
    // Exit allocations, deleting the position and committing the entry intent are atomic.
    const locals=await poolPositions(db,String(row.symbol),String(row.side) as "long"|"short");
    if(sole){
      const state=poolExchangeState(await client.getPositions(2,{forceRefresh:true}),String(row.symbol),row.side as "long"|"short");
      const settlement=await settleOwnedPositionChange({dbClient:db,exchangeClient:client,locals,exchangeSize:state.quantity,
        bridgeRecovery:{signalId:String(row.signal_id),actionIntentId:context.actionIntentId,orderId,executionJson:JSON.stringify(context)}});
      if(!settlement.settled)throw new Error(settlement.reason);
    }else await settleFullPoolExternalClose(db,client,locals,commitAction);
  }else await commitAction(db);
  try{await ensureNativeProtection(db,client);}
  catch{await latchAccountHalt(db,`bridge_addition_protection:${row.symbol}`,true);}
}
