import { AsyncLocalStorage } from "node:async_hooks";
import type { Client, Row } from "@libsql/client";
import { quantEnvironment } from "../../quant/environment";
import { inspectRecoveryOrder, recordQuantOrderObservation } from "../../quant/orderObservation";
import { initQuantStorage } from "../../quant/storage";
import type { CandidateRecoveryClient } from "./positionCycleOrderRecovery";
import { recordBridgeTerminal } from "./bridgeTerminalJournal";
import { tryAcquireTradeExecution } from "../../utils/tradeExecutionLock";
import type { PositionCycleExecutionContext } from "./positionCycleRecovery";
import { restorePositionCycleFill } from "./positionCycleFillRecovery";
import type { IExchangeClient } from "../../services/exchangeClient";
import { ensurePositionCycleCandidateTable } from "./positionCycleCandidateSchema";
import { latchAccountHalt } from "../../services/accountSafety";
import { ensureNativeProtection } from "../../services/nativeProtection";
import { restoreBridgeAddition } from "./bridgeAdditionRecovery";

/** Explicit signal provenance, carried through the actual async dispatch. Never infer by time. */
export const bridgeOrderContext = new AsyncLocalStorage<{ signalId: string; symbol: string }>();
const recoveryCursors = new WeakMap<Client, string>();
export async function checkpointBridgeOrder(db: Client, input: {
  signalId: string; symbol: string; side: string; actionIntentId: string;
  request: { contract: string; size: number; clientOrderId?: string };
  execution?: PositionCycleExecutionContext;
}) {
  const env = quantEnvironment();
  if (!input.signalId || !input.actionIntentId || !input.request.clientOrderId ||
    !["long", "short"].includes(input.side) || input.request.contract !== `${input.symbol}_USDT` ||
    !Number.isFinite(input.request.size) || Math.sign(input.request.size) !== (input.side === "long" ? 1 : -1) ||
    env.account === "unconfigured") throw new Error("invalid_bridge_order_checkpoint");
  await db.executeMultiple(`CREATE TABLE IF NOT EXISTS scanner_bridge_orders(
    signal_id TEXT NOT NULL, environment_id TEXT NOT NULL, symbol TEXT NOT NULL, side TEXT NOT NULL,
    action_intent_id TEXT NOT NULL, client_order_id TEXT NOT NULL, request_json TEXT NOT NULL,
    created_at INTEGER NOT NULL, execution_json TEXT, PRIMARY KEY(signal_id,environment_id),
    UNIQUE(environment_id,client_order_id));
    CREATE TRIGGER IF NOT EXISTS scanner_bridge_orders_no_update BEFORE UPDATE ON scanner_bridge_orders
      BEGIN SELECT RAISE(ABORT,'bridge order checkpoint immutable'); END;
    CREATE TRIGGER IF NOT EXISTS scanner_bridge_orders_no_delete BEFORE DELETE ON scanner_bridge_orders
      BEGIN SELECT RAISE(ABORT,'bridge order checkpoint retained'); END;`);
  // Duplicate attempts fail closed before send, including attempts after a process restart.
  await db.execute({sql:"INSERT INTO scanner_bridge_orders VALUES(?,?,?,?,?,?,?,?,?)",
    args:[input.signalId,env.id,input.symbol,input.side,input.actionIntentId,input.request.clientOrderId,
      JSON.stringify(input.request),Date.now(),input.execution?JSON.stringify(input.execution):null]});
}

/** Never cancel, re-send entry, or infer unfilled from not-found.
 * Restore complete frozen plans through the shared fill ledger and protective-stop service. */
export async function recoverBridgeOrders(db: Client, client: CandidateRecoveryClient) {
  const env=quantEnvironment(), results:Array<{signalId:string;status:string;reason?:string}>=[];
  const tables=(await db.execute("SELECT name FROM sqlite_master WHERE type='table'")).rows.map(r=>r.name);
  if(!["scanner_bridge_orders","scanner_cooldown_receipts","position_action_intents","trades","positions"].every(t=>tables.includes(t)))return results;
  await initQuantStorage(db);
  await ensurePositionCycleCandidateTable(db);
  const rows=(await db.execute({sql:`SELECT b.* FROM scanner_bridge_orders b JOIN scanner_cooldown_receipts r
    ON r.signal_id=b.signal_id AND r.environment_id=b.environment_id
    JOIN position_action_intents a ON a.intent_id=b.action_intent_id
    WHERE b.environment_id=? AND r.symbol=b.symbol AND r.side=b.side AND r.scope=?
      AND (r.status='pending' OR a.status IN ('pending','uncertain'))
      AND b.signal_id>? ORDER BY b.signal_id LIMIT 100`,
    args:[env.id,JSON.stringify(["main_scanner_v1",env.exchange,env.network]),recoveryCursors.get(db)||""]})).rows;
  recoveryCursors.set(db,rows.length===100?String(rows.at(-1)!.signal_id):"");
  for(const row of rows){
    const release=tryAcquireTradeExecution(String(row.symbol),false);if(!release)continue;
    let observedFill=false;
    try{
      const request=JSON.parse(String(row.request_json));
      if(request.clientOrderId!==row.client_order_id||request.contract!==`${row.symbol}_USDT`||
        !Number.isFinite(request.size)||Math.sign(request.size)!==(row.side==="long"?1:-1))throw new Error("checkpoint_identity_mismatch");
      let action=(await db.execute({sql:`SELECT * FROM position_action_intents WHERE intent_id=?
        AND symbol=? AND side=? AND action='open' AND exchange_position_key=?`,
        args:[row.action_intent_id,row.symbol,row.side,`${env.exchange}:${row.symbol}:${row.side}`]})).rows[0];
      if(!action)throw new Error("missing_action_intent");
      const order=inspectRecoveryOrder(await client.getOrderByClientId(String(row.client_order_id),request.contract),
        request,action.order_id ? String(action.order_id):undefined);
      observedFill=order.filledSize>0;
      await recordQuantOrderObservation(db,{client_order_id:String(row.client_order_id),environment:env.id,symbol:String(row.symbol)},order);
      if(!order.isTerminal)throw new Error("order_not_terminal");
      const fills=await client.getExecutionFills(request.contract,{startTime:Number(row.created_at)-60000,endTime:Date.now()});
      if(!Array.isArray(fills))throw new Error("missing_execution_history");
      if(order.filledSize>0 && action.status!=="committed" && row.execution_json){
        const context:PositionCycleExecutionContext=JSON.parse(String(row.execution_json));
        if(context.actionIntentId!==row.action_intent_id||context.request.clientOrderId!==row.client_order_id||
          context.request.contract!==request.contract||context.request.size!==request.size||
          context.phase!=="submitting"||!context.openPlan||context.openPlan.transition||
          !client.getPositions||!client.getContractInfo)throw new Error("incomplete_bridge_restore_plan");
        if(context.bridgeAddition) await restoreBridgeAddition(db,client as IExchangeClient,row,context,order.id,order.filledSize);
        else await restorePositionCycleFill(db,client as IExchangeClient,{
          id:`bridge:${row.signal_id}`,symbol:row.symbol,side:row.side,target_profile:context.openPlan.riskProfile,
          execution_environment:JSON.stringify(env),created_at:new Date(Number(row.created_at)).toISOString(),
        } as unknown as Row,context,order,String(row.signal_id));
        action=(await db.execute({sql:"SELECT * FROM position_action_intents WHERE intent_id=?",args:[row.action_intent_id]})).rows[0];
      }
      const local=(await db.execute({sql:"SELECT * FROM trades WHERE symbol=? AND order_id=?",args:[row.symbol,order.id]})).rows;
      const positions=(await db.execute({sql:"SELECT * FROM positions WHERE symbol=? AND entry_order_id=?",args:[row.symbol,order.id]})).rows;
      const exchangeFills=fills.filter(f=>f.orderId===order.id);
      let accepted=false;
      if(order.filledSize>0){
        if(action.status!=="committed"||action.order_id!==order.id||local.length!==1||!exchangeFills.length)
          throw new Error("filled_accounting_incomplete");
        const t=local[0];
        if(t.type!=="open"||t.status!=="filled"||t.side!==row.side||!t.position_uid||
          !(Number(t.price)>0)||Math.abs(Number(t.quantity)-order.filledSize)>1e-9||
          exchangeFills.some(f=>f.contract!==request.contract||f.positionSide!==row.side||
            !Number.isFinite(f.quantity)||f.quantity<=0||!Number.isFinite(f.price)||f.price<=0||
            !Number.isSafeInteger(f.timestamp)||f.timestamp<Number(row.created_at)||f.timestamp>Date.now())||
          new Set(exchangeFills.map(f=>f.id)).size!==exchangeFills.length||
          Math.abs(exchangeFills.reduce((s,f)=>s+f.quantity,0)-order.filledSize)>1e-9||
          Math.abs(exchangeFills.reduce((s,f)=>s+f.quantity*f.price,0)/order.filledSize-Number(t.price))>1e-8)
          throw new Error("filled_evidence_conflict");
        accepted=true;
      }else{
        const recorded=(await db.execute({sql:"SELECT 1 FROM quant_exchange_fills WHERE environment=? AND contract=? AND order_id=? LIMIT 1",
          args:[env.id,request.contract,order.id]})).rows;
        if(recorded.length||exchangeFills.length||local.some(t=>Math.abs(Number(t.quantity))>0)||positions.some(p=>Math.abs(Number(p.quantity))>0)||
          !["pending","uncertain","failed"].includes(String(action.status)))throw new Error("unfilled_evidence_conflict");
      }
      if(quantEnvironment().id!==env.id)throw new Error("account_changed_during_recovery");
      if(!accepted){
        const changed=await db.execute({sql:`UPDATE position_action_intents SET status='failed',order_id=?,updated_at=?
          WHERE intent_id=? AND status IN ('pending','uncertain','failed') AND (order_id IS NULL OR order_id=?)`,
          args:[order.id,new Date().toISOString(),row.action_intent_id,order.id]});
        if(changed.rowsAffected!==1)throw new Error("action_changed_during_recovery");
      }
      await recordBridgeTerminal(db,{signalId:String(row.signal_id),symbol:String(row.symbol),direction:row.side as "long"|"short",
        grade:"",route:"order_recovery",accepted,reasonCode:accepted?"order_reconciled_filled":"order_confirmed_unfilled",
        createdAt:new Date().toISOString()},accepted?Math.max(...exchangeFills.map(f=>f.timestamp)):Date.now());
      results.push({signalId:String(row.signal_id),status:accepted?"filled":"unfilled"});
    }catch(error){
      if(observedFill && quantEnvironment().id===env.id){
        await latchAccountHalt(db,`bridge_order_recovery:${row.symbol}:accounting_pending`,false);
        if(client.getPositions&&client.getContractInfo){
          try{await ensureNativeProtection(db,client as IExchangeClient);}
          catch{await latchAccountHalt(db,`bridge_order_recovery:${row.symbol}:protection_pending`,true);}
        }
      }
      results.push({signalId:String(row.signal_id),status:"pending",reason:error instanceof Error ? error.stack || error.message : String(error)});
    }
    finally{release();}
  }
  return results;
}
