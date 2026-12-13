import type {Client,Row} from "@libsql/client";
import {quantEnvironment} from "../../quant/environment";
import {createPositionUid} from "../../utils/positionProfiles";
export type BridgeSettlementIdentity={signalId:string;actionIntentId:string;orderId:string;executionJson:string};
export async function assertBridgeSettlementIdentity(db:Pick<Client,"execute">,identity:BridgeSettlementIdentity,position:Row){
  const env=quantEnvironment();
  const row=(await db.execute({sql:"SELECT * FROM scanner_bridge_orders WHERE signal_id=? AND environment_id=?",
    args:[identity.signalId,env.id]})).rows[0];
  if(!row||row.execution_json!==identity.executionJson||row.action_intent_id!==identity.actionIntentId||
    row.symbol!==position.symbol||row.side!==position.side)throw new Error("bridge_settlement_checkpoint_conflict");
  const context=JSON.parse(identity.executionJson);
  const uid=context.bridgeAddition?.position.position_uid??createPositionUid({symbol:String(row.symbol),
    side:row.side as "long"|"short",riskProfile:context.openPlan.riskProfile,orderId:identity.orderId});
  if(uid!==position.position_uid||context.actionIntentId!==identity.actionIntentId||
    context.request.clientOrderId!==row.client_order_id)throw new Error("bridge_settlement_position_conflict");
  const action=(await db.execute({sql:`SELECT * FROM position_action_intents WHERE intent_id=? AND symbol=? AND side=?
    AND action='open' AND exchange_position_key=? AND status IN ('pending','uncertain') AND (order_id IS NULL OR order_id=?)`,
    args:[identity.actionIntentId,row.symbol,row.side,`${env.exchange}:${row.symbol}:${row.side}`,identity.orderId]})).rows[0];
  if(!action)throw new Error("bridge_settlement_action_conflict");
  return env;
}
