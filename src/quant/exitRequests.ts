import type { Client } from "@libsql/client";
import { readRiskDecisionObservation } from "./riskObservation";
import { initQuantStorage } from "./storage";
import { assertQuantEnvironment } from "./environment";
import { tradeExitContext, VALIDATION_PROFIT_EXIT_REASON, type TradeExitContext } from "./exitContext";
import { pendingQuantOrders } from "./orderJournal";
import { findPositionCycleOwner } from "../scanner/utils/positionCycleOwnership";

export interface PositionExitRequest {
  position_uid: string; environment: string; execution: "testnet" | "live";
  symbol: string; side: string; entry_order_id: string; quantity: number;
  context_json: string; created_at: string;
  remaining?: number;
}

type PositionExitContext = TradeExitContext & {
  positionCycleCandidateId?: string;
  supersededProfitQuote?: string;
  supersededProfitQuoteAt?: string;
};

export async function assertExitPosition(db: Client, request: PositionExitRequest, position: Record<string, unknown>) {
  assertQuantEnvironment(request.execution, request.environment);
  if (position.position_uid !== request.position_uid || position.symbol !== request.symbol || position.side !== request.side ||
      String(position.entry_order_id) !== request.entry_order_id || !Number.isFinite(Number(position.quantity)) || Number(position.quantity) <= 0 ||
      !Number.isFinite(request.quantity) || request.quantity <= 0 || Number(position.quantity) > request.quantity)
    throw new Error("全平请求与当前仓位身份或数量不一致");
  const context: PositionExitContext = JSON.parse(request.context_json);
  if (!context.source || !context.reason) throw new Error("全平请求缺少原始退出原因");
  if (context.positionCycleCandidateId) {
    const owner = await findPositionCycleOwner(db, position, context.positionCycleCandidateId);
    if (owner?.environment.id !== request.environment || owner.environment.network !== request.execution)
      throw new Error("全平请求与中长周期候选原始账户不一致");
  } else {
    const note = JSON.parse(String(position.intent_note)).multiQuant;
    if (!String(position.opened_strategy).startsWith("multi_quant:") || note?.environment?.id !== request.environment || note.execution !== request.execution)
      throw new Error("全平请求与当前量化仓位归属不一致");
  }
}

/** Full exit authorization is immutable and bound to one position incarnation, not just a symbol. */
export async function requestPositionExit(db: Client, position: Record<string, unknown>, context: TradeExitContext): Promise<PositionExitRequest> {
  if (context.reason === VALIDATION_PROFIT_EXIT_REASON) throw new Error("验证单净利报价只授权一次即时限价委托");
  await initQuantStorage(db);
  const prior = (await db.execute({sql:"SELECT * FROM quant_exit_requests WHERE position_uid=?",args:[String(position.position_uid)]})).rows[0] as unknown as PositionExitRequest | undefined;
  if (prior) {
    await assertExitPosition(db,prior,position);
    if (JSON.parse(prior.context_json).reason !== VALIDATION_PROFIT_EXIT_REASON) return prior;
  }
  const quant = String(position.opened_strategy || "").startsWith("multi_quant:");
  const owner = quant ? undefined : await findPositionCycleOwner(db,position);
  const note = quant ? JSON.parse(String(position.intent_note)).multiQuant : {environment:owner?.environment,execution:owner?.environment.network};
  if (!note?.environment?.id || !["testnet","live"].includes(note.execution) || !position.position_uid || !position.entry_order_id ||
      !["long","short"].includes(String(position.side)) || !context.source || !context.reason)
    throw new Error("全平请求缺少可恢复的仓位身份、策略归属或退出原因");
  // Ownership comes from the persisted candidate, never from the caller's reason/metadata.
  const riskObservation = readRiskDecisionObservation(context.riskObservation);
  const frozenContext: PositionExitContext = {source:context.source,reason:context.reason,...(context.metadata ? {metadata:context.metadata} : {}),
    ...(riskObservation?.position.positionUid === String(position.position_uid) ? {riskObservation} : {}),
    ...(owner ? {positionCycleCandidateId:String(owner.candidate.id)} : {}),
    ...(prior ? {supersededProfitQuote:prior.context_json,supersededProfitQuoteAt:prior.created_at} : {})};
  const request: PositionExitRequest = {position_uid:String(position.position_uid), environment:note.environment.id, execution:note.execution,
    symbol:String(position.symbol),side:String(position.side),entry_order_id:String(position.entry_order_id),quantity:Number(position.quantity),
    context_json:JSON.stringify(frozenContext),created_at:new Date().toISOString()};
  await assertExitPosition(db,request,position);
  if (prior) {
    await db.execute({sql:"UPDATE quant_exit_requests SET quantity=?,context_json=?,created_at=? WHERE position_uid=? AND context_json=?",
      args:[request.quantity,request.context_json,request.created_at,request.position_uid,prior.context_json]});
  } else {
    await db.execute({sql:"INSERT INTO quant_exit_requests(position_uid,environment,execution,symbol,side,entry_order_id,quantity,context_json,created_at) SELECT ?,?,?,?,?,?,?,?,? WHERE NOT EXISTS(SELECT 1 FROM quant_exit_requests WHERE position_uid=?)",
      args:[request.position_uid,request.environment,request.execution,request.symbol,request.side,request.entry_order_id,request.quantity,request.context_json,request.created_at,request.position_uid]});
  }
  const stored=(await db.execute({sql:"SELECT * FROM quant_exit_requests WHERE position_uid=?",args:[request.position_uid]})).rows[0] as unknown as PositionExitRequest;
  await assertExitPosition(db,stored,position);
  return stored;
}

export async function pendingPositionExits(db: Client): Promise<PositionExitRequest[]> {
  await initQuantStorage(db);
  if (!(await db.execute("SELECT 1 FROM quant_exit_requests LIMIT 1")).rows.length) return [];
  const rows=await db.execute("SELECT e.*,p.quantity AS remaining FROM quant_exit_requests e JOIN positions p ON p.position_uid=e.position_uid WHERE ABS(CAST(p.quantity AS REAL))>0 ORDER BY e.created_at,e.position_uid");
  return rows.rows as unknown as PositionExitRequest[];
}

/** Keep the account pause latched. A proven settled full-exit order permits authorized reductions. */
export async function reconciledCloseHalt(db: Client, reason: string, request: PositionExitRequest): Promise<boolean> {
  const prefix = /^(unknown_close_order|close_accounting_failed):.+:(q[a-f0-9]{24})$/.exec(reason);
  if (!prefix || (await pendingQuantOrders(db, request.symbol)).length) return false;
  const row=(await db.execute({sql:"SELECT * FROM quant_order_intents WHERE client_order_id=?",args:[prefix[2]]})).rows[0];
  if (!row || row.action!=="close" || row.environment!==request.environment ||
      !["completed","unfilled","aborted"].includes(String(row.status))) return false;
  const context=JSON.parse(String(row.context_json));
  if (!context.fullExitPositionUid && context.exitContext?.reason === VALIDATION_PROFIT_EXIT_REASON) {
    const order = JSON.parse(String(row.request_json));
    const position = context.position;
    return row.execution === request.execution && row.symbol === request.symbol && position?.position_uid === request.position_uid &&
      position.side === request.side && position.entry_order_id === request.entry_order_id &&
      order.contract === `${request.symbol}_USDT` && order.reduceOnly === true && order.tif === "fok" &&
      order.price > 0 && order.price === context.exitContext.validationLimitPrice;
  }
  if (!context.fullExitPositionUid || context.position?.position_uid!==context.fullExitPositionUid) return false;
  const original=(await db.execute({sql:"SELECT * FROM quant_exit_requests WHERE position_uid=?",args:[context.fullExitPositionUid]})).rows[0];
  return !!original && original.environment===request.environment && original.execution===row.execution && original.symbol===row.symbol &&
    original.side===context.position.side && original.entry_order_id===String(context.position.entry_order_id) &&
    JSON.parse(String(original.context_json)).positionCycleCandidateId===context.positionCycleCandidateId;
}

let running: Promise<Array<{positionUid:string;success:boolean;reason?:string}>> | undefined;
export function continuePositionExits(db: Client, close?: (positionUid:string)=>Promise<any>) {
  if (running) return running;
  running=(async()=>{
    const closePosition = close || (async(positionUid:string)=>{
      const {closePositionTool}=await import("../tools/trading/tradeExecution");
      return closePositionTool.execute!({positionUid,percentage:100,force:true});
    });
    const results: Array<{positionUid:string;success:boolean;reason?:string}>=[];
    for (const request of await pendingPositionExits(db)) {
      try {
        const context: PositionExitContext = JSON.parse(request.context_json);
        // Old builds saved opportunistic profit quotes as durable exit requests.
        // A fresh quote must authorize each new attempt.
        if (context.reason === VALIDATION_PROFIT_EXIT_REASON) continue;
        const position=(await db.execute({sql:"SELECT * FROM positions WHERE position_uid=?",args:[request.position_uid]})).rows[0];
        if (!position) continue;
        await assertExitPosition(db,request,position);
        // Never replace an unknown order with a new order. Recovery runs through the existing journal.
        if ((await pendingQuantOrders(db,request.symbol)).length) { results.push({positionUid:request.position_uid,success:false,reason:"quant_order_pending"}); continue; }
        const result=await tradeExitContext.run(context,()=>closePosition(request.position_uid));
        results.push({positionUid:request.position_uid,success:result?.success===true,...(result?.success?{}:{reason:result?.reasonCode||result?.error||result?.message||"close_failed"})});
      } catch(error) {results.push({positionUid:request.position_uid,success:false,reason:String(error)});}
    }
    return results;
  })().finally(()=>{running=undefined;});
  return running;
}
