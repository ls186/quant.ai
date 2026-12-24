import { readExitContractPositions } from "../services/reductionPositions";
import type {Client,Row} from "@libsql/client";
import type {IExchangeClient} from "../services/exchangeClient";
import type {QuantOrderContext,QuantOrderIntent,QuantOrderRequest} from "./orderJournal";
import {assertPoolExitCheckpoint} from "./poolExitCheckpoint";
import {assertPoolMembersUnchanged,checkedPoolFills,newPoolFills,poolFillGross,poolNear,poolExchangeState,
  poolPositions,provePoolMemberEntries,validatePositionPoolSnapshot,freezePositionPoolSnapshot,type PositionPoolSnapshot} from "./positionPoolProof";
import {allocatePoolExits} from "./poolExitAllocation";
import {poolMemberEntryFee,poolMemberFills} from "./poolMemberLedger";
import {findPositionCycleOwner} from "../scanner/utils/positionCycleOwnership";
import {quantCloseStatement} from "./closeAudit";
import {settlePositionCycleTransitionFeedback} from "../utils/positionCycleTransitionFeedback";
import {clearClosedPositionAuxState} from "../utils/positionStateUtils";
import {assertQuantEnvironment} from "./environment";
import {inspectRecoveryOrder,recordQuantOrderObservation} from "./orderObservation";

export type MultiTargetExit={
  version:1;policy:"proportional_requested_quantity";pool:PositionPoolSnapshot;positions:Row[];
  targets:Array<{positionUid:string;quantity:number}>;
};
export function validateMultiTargetExit(context:QuantOrderContext,request:QuantOrderRequest,environment:string,symbol:string) {
  const m=context.multiTargetExit;
  if(!m||m.version!==1||m.policy!=="proportional_requested_quantity"||context.positionPool||context.positionAddition||
    context.emergencyPool||context.emergency||context.actionIntentId||context.positionCycleCandidateId||
    context.exitContext?.source!=="tool"||context.exitContext.reason!=="explicit_multi_target_exit")
    throw new Error("invalid_multi_target_context");
  validatePositionPoolSnapshot(m.pool);
  assertPoolMembersUnchanged(m.pool,m.positions);
  if(m.pool.environment.id!==environment||m.pool.symbol!==symbol||request.contract!==`${symbol}_USDT`||
    request.reduceOnly!==true||Math.sign(request.size)!==(m.pool.side==="long"?-1:1)||
    !Array.isArray(m.targets)||m.targets.length<2||new Set(m.targets.map(t=>t.positionUid)).size!==m.targets.length||
    m.targets.some(t=>!Number.isFinite(t.quantity)||t.quantity<=0||
      !m.pool.members.some(p=>p.positionUid===t.positionUid&&t.quantity<=p.quantity+1e-10))||
    !poolNear(m.targets.reduce((n,t)=>n+t.quantity,0),Math.abs(request.size))||
    context.position?.position_uid!==m.targets[0].positionUid)
    throw new Error("invalid_multi_target_request");
  return m;
}
export async function assertMultiTargetDispatch(db:Client,intent:QuantOrderIntent,context:QuantOrderContext) {
  const m=validateMultiTargetExit(context,JSON.parse(intent.request_json),intent.environment,intent.symbol);
  if(Date.now()<m.pool.observedAt||Date.now()-m.pool.observedAt>60000) throw new Error("multi_target_checkpoint_expired");
  assertPoolMembersUnchanged(m.pool,await poolPositions(db,m.pool.symbol,m.pool.side));
}

/** Caller owns the shared symbol lock and supplies already approved, lot-aligned quantities.
 * This prepares one journaled reduce-only order; it neither submits nor selects target quantities. */
export async function prepareMultiTargetPoolExit(db:Client,client:IExchangeClient,symbol:string,side:"long"|"short",
  targets:MultiTargetExit["targets"]) {
  const positions=await poolPositions(db,symbol,side);
  const pool=await freezePositionPoolSnapshot(db,client,positions,"close");
  const info=await client.getContractInfo(`${symbol}_USDT`);
  const step=Number(info.orderSizeStep??info.lotSize??info.order_size_round);
  const total=targets.reduce((n,t)=>n+t.quantity,0);
  if(!Number.isFinite(step)||step<=0||targets.some(t=>!poolNear(t.quantity/step,Math.round(t.quantity/step)))||
    !Number.isFinite(Number(info.orderSizeMin))||total<Number(info.orderSizeMin)||
    !Number.isFinite(Number(info.marketOrderSizeMax??info.orderSizeMax))||total>Number(info.marketOrderSizeMax??info.orderSizeMax))
    throw new Error("multi_target_lot_or_market_limit");
  const {prepareQuantOrder}=await import("./orderJournal");
  return prepareQuantOrder(db,{execution:pool.environment.network,environmentId:pool.environment.id,symbol,action:"close",
    request:{contract:`${symbol}_USDT`,size:(side==="long"?-1:1)*total,reduceOnly:true,price:0},
    context:{position:positions.find(p=>p.position_uid===targets[0]?.positionUid),
      multiTargetExit:{version:1,policy:"proportional_requested_quantity",pool,positions,targets},
      exitContext:{source:"tool",reason:"explicit_multi_target_exit"}}});
}

/** One immutable exchange execution, separate per-member allocations, one atomic accounting commit. */
export async function settleMultiTargetPoolExit(db:Client,client:IExchangeClient,intent:QuantOrderIntent,orderId:string,filledSize:number) {
  const context:QuantOrderContext=JSON.parse(intent.context_json),request=JSON.parse(intent.request_json);
  assertPoolExitCheckpoint(intent,context);
  if(!context.poolExitCheckpoint||intent.action!=="close") throw new Error("multi_target_checkpoint_required");
  const m=validateMultiTargetExit(context,request,intent.environment,intent.symbol),plan=m.pool;
  assertQuantEnvironment(intent.execution,intent.environment);
  if(!Number.isFinite(filledSize)||filledSize<=0||filledSize>Math.abs(request.size)+1e-10) throw new Error("invalid_multi_target_fill_size");
  const observed=inspectRecoveryOrder(await client.getOrder(orderId,request.contract),request,orderId);
  if(!observed.isTerminal||!poolNear(observed.filledSize,filledSize)) throw new Error("multi_target_terminal_receipt_required");
  await recordQuantOrderObservation(db,intent,observed);
  const fills=checkedPoolFills(await client.getExecutionFills(request.contract,{startTime:plan.startTime,endTime:Date.now()}),
    plan.symbol,plan.side,plan.startTime,Date.now());
  const exits=newPoolFills(plan,fills),known=fills.filter(f=>!exits.includes(f));
  if(!exits.length||exits.some(f=>f.orderId!==orderId||f.side!==(plan.side==="long"?"sell":"buy")||f.timestamp<plan.observedAt)||
    !poolNear(exits.reduce((n,f)=>n+f.quantity,0),filledSize)) throw new Error("unknown_multi_target_execution");
  exits.forEach(f=>poolFillGross(f,plan));
  const state=poolExchangeState(await readExitContractPositions(client, `${plan.symbol}_USDT`),plan.symbol,plan.side);
  if(!poolNear(state.quantity,plan.exchangeQuantity-filledSize)||state.quantity>0&&
    (!poolNear(state.price,plan.exchangeEntryPrice)||!poolNear(state.leverage,plan.members[0].leverage)))
    throw new Error("multi_target_exchange_state_mismatch");
  const targets=m.targets.map(t=>({positionUid:t.positionUid,quantity:t.quantity*filledSize/Math.abs(request.size)}));
  const allocation=allocatePoolExits(plan.members.map(p=>({positionUid:p.positionUid,quantity:p.quantity,
    remainingOpenFee:poolMemberEntryFee(p,p.quantity)})),exits,[{orderId,members:targets}]);
  const summaries=targets.map(t=>{
    const member=plan.members.find(p=>p.positionUid===t.positionUid)!;
    const own=allocation.rows.filter(a=>a.positionUid===t.positionUid);
    const quantity=own.reduce((n,a)=>n+a.quantity,0),price=own.reduce((n,a)=>n+a.quantity*a.fill.price,0)/quantity;
    const fee=own.reduce((n,a)=>n+a.fee+a.openFee,0),pnl=own.reduce((n,a)=>n+a.pnl,0);
    const remaining=Math.max(0,member.quantity-quantity);
    const entries=provePoolMemberEntries(plan,member,poolMemberFills(member,known));
    return {member,quantity,price,fee,pnl,remaining,entries};
  });
  const stamp=new Date(Math.max(...exits.map(f=>f.timestamp))).toISOString();
  const tx=await db.transaction("write");
  try {
    const saved=(await tx.execute({sql:"SELECT * FROM quant_order_intents WHERE client_order_id=?",args:[intent.client_order_id]})).rows[0];
    if(!saved||saved.context_json!==intent.context_json||saved.request_json!==intent.request_json||saved.environment!==intent.environment||
      !["submitted","acknowledged","uncertain","accounting","completed"].includes(String(saved.status))||
      saved.order_id&&saved.order_id!==orderId) throw new Error("multi_target_journal_conflict");
    const recorded=(await tx.execute({sql:"SELECT * FROM quant_exchange_fills WHERE environment=? AND contract=? AND order_id=? AND type='close'",
      args:[intent.environment,request.contract,orderId]})).rows;
    const replay=recorded.length>0;
    const current=await poolPositions(tx,plan.symbol,plan.side);
    if(!replay&&m.positions.some(p=>JSON.stringify(current.find(r=>r.position_uid===p.position_uid))!==JSON.stringify(p)))
      throw new Error("multi_target_position_context_changed");
    const expected={...plan,members:plan.members.map(p=>({...p,quantity:replay?
      summaries.find(s=>s.member.positionUid===p.positionUid)?.remaining??p.quantity:p.quantity})).filter(p=>p.quantity>0)};
    assertPoolMembersUnchanged(expected,current);
    if(replay&&recorded.length!==exits.length) throw new Error("multi_target_partial_ledger");
    for(const fill of exits) {
      const old=recorded.find(r=>r.fill_id===fill.id),pnl=allocation.rows.filter(a=>a.fill.id===fill.id).reduce((n,a)=>n+a.pnl,0);
      if(replay&&(!old||old.payload!==JSON.stringify(fill)||old.position_uid!==`pool:${intent.client_order_id}`||
        old.timestamp!==fill.timestamp||old.risk_profile!=="pool"||!poolNear(Number(old.pnl),pnl)))
        throw new Error("multi_target_fill_conflict");
      if(!replay) await tx.execute({sql:"INSERT INTO quant_exchange_fills(environment,contract,fill_id,position_uid,order_id,payload,timestamp,risk_profile,type,pnl) VALUES(?,?,?,?,?,?,?,'pool','close',?)",
        args:[intent.environment,request.contract,fill.id,`pool:${intent.client_order_id}`,orderId,JSON.stringify(fill),fill.timestamp,pnl]});
    }
    const oldAllocations=(await tx.execute({sql:`SELECT a.* FROM quant_pool_fill_allocations a JOIN quant_exchange_fills f
      ON f.environment=a.environment AND f.contract=a.contract AND f.fill_id=a.fill_id WHERE f.environment=? AND f.contract=? AND f.order_id=?`,
      args:[intent.environment,request.contract,orderId]})).rows;
    if(replay&&oldAllocations.length!==allocation.rows.length||!replay&&oldAllocations.length) throw new Error("multi_target_allocation_count");
    for(const a of allocation.rows) {
      const member=plan.members.find(p=>p.positionUid===a.positionUid)!;
      const old=oldAllocations.find(r=>r.position_uid===a.positionUid&&r.fill_id===a.fill.id);
      if(replay&&(!old||old.risk_profile!==member.riskProfile||
        !["quantity","fee","pnl"].every(k=>poolNear(Number(old[k]),a[k as "quantity"|"fee"|"pnl"]))||!poolNear(Number(old.gross_pnl),a.gross)))
        throw new Error("multi_target_allocation_conflict");
      if(!replay) await tx.execute({sql:"INSERT INTO quant_pool_fill_allocations(environment,contract,fill_id,position_uid,risk_profile,quantity,fee,gross_pnl,pnl) VALUES(?,?,?,?,?,?,?,?,?)",
        args:[intent.environment,request.contract,a.fill.id,a.positionUid,member.riskProfile,a.quantity,a.fee,a.gross,a.pnl]});
    }
    const closedTrades=(await tx.execute({sql:"SELECT * FROM trades WHERE symbol=? AND order_id=? AND type='close'",args:[plan.symbol,orderId]})).rows;
    if(replay?closedTrades.length!==summaries.length:closedTrades.length!==0) throw new Error("multi_target_trade_count");
    for(const s of summaries) {
      const row=m.positions.find(p=>p.position_uid===s.member.positionUid)!;
      const owner=await findPositionCycleOwner(tx as unknown as Client,row,undefined,true);
      if(owner&&owner.environment.id!==intent.environment) throw new Error("multi_target_owner_environment");
      if(String(row.opened_strategy||"").startsWith("multi_quant:")) {
        const binding=(await tx.execute("SELECT value FROM system_config WHERE key='quant:execution_environment'")).rows[0];
        if(JSON.parse(String(row.intent_note)).multiQuant?.environment?.id!==intent.environment||
          !binding||JSON.parse(String(binding.value)).id!==intent.environment) throw new Error("multi_target_quant_environment");
      }
      const trade=closedTrades.find(t=>t.position_uid===s.member.positionUid);
      if(replay&&(!trade||trade.side!==plan.side||trade.status!=="filled"||trade.timestamp!==stamp||!poolNear(Number(trade.leverage),s.member.leverage)||
        trade.risk_profile!==s.member.riskProfile||trade.time_horizon!==s.member.timeHorizon||
        !["quantity","price","fee","pnl"].every(k=>poolNear(Number(trade[k]),s[k as "quantity"|"price"|"fee"|"pnl"]))))
        throw new Error("multi_target_trade_conflict");
      for(const entry of s.entries) {
        const opens=(await tx.execute({sql:"SELECT * FROM trades WHERE position_uid=? AND order_id=? AND type='open' AND status='filled'",
          args:[s.member.positionUid,entry.orderId]})).rows;
        if(opens.length!==1||!poolNear(Number(opens[0].quantity),entry.quantity)||!poolNear(Number(opens[0].price),entry.price)||
          replay&&!poolNear(Number(opens[0].fee),entry.fee)) throw new Error("multi_target_entry_changed");
        if(!replay) await tx.execute({sql:"UPDATE trades SET fee=? WHERE id=?",args:[entry.fee,opens[0].id]});
        for(const fill of entry.fills) {
          const prior=(await tx.execute({sql:"SELECT * FROM quant_exchange_fills WHERE environment=? AND contract=? AND fill_id=?",
            args:[intent.environment,request.contract,fill.id]})).rows[0];
          if(prior&&(prior.payload!==JSON.stringify(fill)||prior.position_uid!==s.member.positionUid||prior.type!=="open"||
            prior.order_id!==fill.orderId||prior.timestamp!==fill.timestamp||prior.risk_profile!==s.member.riskProfile||prior.pnl!==null)||
            replay&&!prior) throw new Error("multi_target_open_fill_conflict");
          if(!prior) await tx.execute({sql:"INSERT INTO quant_exchange_fills(environment,contract,fill_id,position_uid,order_id,payload,timestamp,risk_profile,type,pnl) VALUES(?,?,?,?,?,?,?,?,'open',NULL)",
            args:[intent.environment,request.contract,fill.id,s.member.positionUid,fill.orderId,JSON.stringify(fill),fill.timestamp,s.member.riskProfile]});
        }
      }
      if(!replay) await tx.execute({sql:"INSERT INTO trades(order_id,symbol,position_uid,time_horizon,risk_profile,side,type,price,quantity,leverage,pnl,fee,timestamp,status) VALUES(?,?,?,?,?,?,'close',?,?,?,?,?,?,'filled')",
        args:[orderId,plan.symbol,s.member.positionUid,s.member.timeHorizon,s.member.riskProfile,plan.side,s.price,s.quantity,s.member.leverage,s.pnl,s.fee,stamp]});
      const audit=quantCloseStatement({position:row,orderId,price:s.price,quantity:s.quantity,remaining:s.remaining,pnl:s.pnl,fee:s.fee,
        fillIds:exits.map(f=>f.id),occurredAt:stamp,exitContext:context.exitContext,costBasis:{mode:"exchange_pool",exchangeEntryPrice:plan.exchangeEntryPrice,
          logicalEntryPrice:s.member.entryPrice,logicalPnl:(plan.side==="long"?s.price-s.member.entryPrice:s.member.entryPrice-s.price)*s.quantity*plan.multiplier-s.fee,
          quantityBefore:plan.exchangeQuantity,allocationMethod:"proportional_requested_quantity"}});
      if(audit&&!replay) await tx.execute(audit);
      if(String(row.opened_strategy||"").startsWith("multi_quant:")&&!audit) throw new Error("multi_target_audit_missing");
      if(audit&&replay) {
        if(typeof audit==="string"||!Array.isArray(audit.args)) throw new Error("multi_target_audit_invalid");
        const prior=(await tx.execute({sql:"SELECT * FROM quant_events WHERE id=?",args:[String(audit.args[0])]})).rows[0];
        if(!prior||prior.payload!==audit.args[7]||prior.status!==audit.args[5]||prior.created_at!==stamp)
          throw new Error("multi_target_audit_conflict");
      }
      if(replay&&owner&&s.remaining===0) {
        const candidate=(await tx.execute({sql:"SELECT * FROM position_cycle_candidates WHERE id=?",args:[owner.candidate.id]})).rows[0];
        const closes=(await tx.execute({sql:"SELECT pnl,fee FROM trades WHERE position_uid=? AND type='close' AND status='filled'",args:[s.member.positionUid]})).rows;
        const pnl=closes.reduce((n,t)=>n+Number(t.pnl),0),fee=closes.reduce((n,t)=>n+Number(t.fee),0);
        if(candidate?.status!=="closed_feedback"||candidate.closed_at!==stamp||!poolNear(Number(candidate.realized_pnl),pnl)||
          candidate.feedback_json!==JSON.stringify({source:"multi_target_pool_exit",cumulativeRealizedPnl:pnl,fee,fundingIncluded:false,allocationMethod:m.policy}))
          throw new Error("multi_target_feedback_missing");
      }
      if(!replay) {
        if(s.remaining) await tx.execute({sql:"UPDATE positions SET quantity=?,unrealized_pnl=unrealized_pnl*?/quantity,partial_close_percentage=? WHERE position_uid=?",
          args:[s.remaining,s.remaining,(s.member.entryQuantity-s.remaining)/s.member.entryQuantity*100,s.member.positionUid]});
        else {
          await tx.execute({sql:"DELETE FROM positions WHERE position_uid=?",args:[s.member.positionUid]});
          if(owner) {
            const closes=(await tx.execute({sql:"SELECT pnl,fee FROM trades WHERE position_uid=? AND type='close' AND status='filled'",args:[s.member.positionUid]})).rows;
            const pnl=closes.reduce((n,t)=>n+Number(t.pnl),0),fee=closes.reduce((n,t)=>n+Number(t.fee),0);
            const changed=await tx.execute({sql:"UPDATE position_cycle_candidates SET status='closed_feedback',closed_at=?,realized_pnl=?,feedback_json=?,updated_at=? WHERE id=? AND status='opened' AND linked_position_uid=? AND execution_environment=?",
              args:[stamp,pnl,JSON.stringify({source:"multi_target_pool_exit",cumulativeRealizedPnl:pnl,fee,fundingIncluded:false,allocationMethod:m.policy}),stamp,
                owner.candidate.id,s.member.positionUid,owner.candidate.execution_environment]});
            if(changed.rowsAffected!==1) throw new Error("multi_target_feedback_conflict");
          }
        }
        await settlePositionCycleTransitionFeedback(tx,s.member.positionUid);
      }
    }
    await tx.execute({sql:"UPDATE quant_order_intents SET status=CASE WHEN status='completed' THEN status ELSE 'accounting' END,order_id=?,updated_at=? WHERE client_order_id=?",
      args:[orderId,new Date().toISOString(),intent.client_order_id]});
    assertQuantEnvironment(intent.execution,intent.environment);
    await tx.commit();
  } finally {tx.close();}
  if(!(await db.execute({sql:"SELECT 1 FROM positions WHERE symbol=? AND ABS(CAST(quantity AS REAL))>0 LIMIT 1",args:[plan.symbol]})).rows.length)
    await clearClosedPositionAuxState({dbClient:db,symbol:plan.symbol,resetFunding:true});
  return summaries;
}
