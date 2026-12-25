import { settleTp1Stop } from "./tp1Settlement";
import type { Client, Transaction } from "@libsql/client";
import {assertPoolExitCheckpoint} from "./poolExitCheckpoint";
import type { QuantOrderIntent, QuantOrderContext } from "./orderJournal";
import { poolFillGross, poolNear, poolPositions, provePositionPoolClose, type PoolClient, validatePositionPoolPlan, type PositionPoolClosePlan, type poolCloseAccounting } from "./positionPoolProof";
import { findPositionCycleOwner } from "../scanner/utils/positionCycleOwnership";
import { settlePositionCycleTransitionFeedback } from "../utils/positionCycleTransitionFeedback";
import { clearClosedPositionAuxState } from "../utils/positionStateUtils";
import { quantCloseStatement } from "./closeAudit";
import { stampCloseTradeAttribution } from "../services/tradeSourceAttribution";
import type { ExecutionFill } from "../services/executionFills";
import { resolveEmergencyPoolPlan } from './emergencyPool';
import { settleDynamicReduction } from "./dynamicReduceSettlement";
import { poolMemberEntryFee } from "./poolMemberLedger";

export interface PoolCostBasis {
  mode: "exchange_pool";
  allocationMethod?: string;
  pnlSource?: "frozen_exchange_cost";
  exchangeEntryPrice: number;
  logicalEntryPrice: number;
  logicalPnl: number;
  quantityBefore: number;
}

/** Settle one journal-owned reduction; never distribute an unidentified external close by guessing. */
export async function settlePositionPoolClose(db: Client, client: PoolClient, intent: QuantOrderIntent, orderId: string, quantity: number,
  batch?: { transaction: Transaction; plan: PositionPoolClosePlan; proof: ReturnType<typeof poolCloseAccounting> }) {
  // The batch owns one transaction and has already checked the whole pool, including recorded exits.
  const accountingDb = batch ? batch.transaction as unknown as Client : db;
  const context: QuantOrderContext = JSON.parse(intent.context_json);
  assertPoolExitCheckpoint(intent,context);
  const plan = batch?.plan ?? context.positionPool ?? (context.emergencyPool ? await resolveEmergencyPoolPlan(db,client,intent,orderId) : undefined);
  if (!plan || !context.position) throw new Error("合并仓位平仓缺少冻结归属");
  validatePositionPoolPlan(plan);
  const request = JSON.parse(intent.request_json);
  if (intent.action !== "close" || intent.environment !== plan.environment.id || intent.execution !== plan.environment.network || intent.symbol !== plan.symbol ||
      context.position.position_uid !== plan.targetPositionUid || context.position.side !== plan.side || context.position.symbol !== plan.symbol ||
      request.contract !== `${plan.symbol}_USDT` || request.reduceOnly !== true || Math.sign(request.size) !== (plan.side === "long" ? -1 : 1) ||
      Math.abs(request.size)+1e-10 < quantity || (intent.order_id && intent.order_id !== orderId)) throw new Error("合并仓位委托与冻结目标不一致");
  const owner = await findPositionCycleOwner(accountingDb, context.position, context.positionCycleCandidateId, true);
  const quant = String(context.position.opened_strategy || "").startsWith("multi_quant:");
  if (owner && owner.environment.id !== plan.environment.id) throw new Error("合并仓位候选账户不一致");
  if (quant) {
    const note = JSON.parse(String(context.position.intent_note)).multiQuant;
    const bound = (await accountingDb.execute("SELECT value FROM system_config WHERE key='quant:execution_environment'")).rows[0];
    if (note?.environment?.id !== plan.environment.id || !bound || JSON.parse(String(bound.value)).id !== plan.environment.id)
      throw new Error("合并仓位策略账户不一致");
  }
  const committed = (await accountingDb.execute({sql:"SELECT payload FROM quant_exchange_fills WHERE environment=? AND contract=? AND order_id=? AND type='close'",
    args:[plan.environment.id,request.contract,orderId]})).rows;
  const proof = batch?.proof ?? await provePositionPoolClose(client, plan, orderId, quantity,
    committed.length ? committed.map(row => JSON.parse(String(row.payload)) as ExecutionFill) : undefined);
  const costBasis: PoolCostBasis = { mode: "exchange_pool", exchangeEntryPrice: plan.exchangeEntryPrice, logicalEntryPrice: proof.target.entryPrice,
    logicalPnl: proof.logicalPnl, quantityBefore: plan.exchangeQuantity,
    ...(proof.fills.some(fill => fill.realizedPnl === undefined) ? {pnlSource: "frozen_exchange_cost" as const} : {}) };
  const tx = batch?.transaction ?? await db.transaction("write");
  let transitionFeedbackCount = 0;
  try {
    const recorded = (await tx.execute({ sql: "SELECT * FROM quant_exchange_fills WHERE environment=? AND contract=? AND order_id=? AND type='close'",
      args: [plan.environment.id, request.contract, orderId] })).rows;
    const replay = recorded.length > 0;
    if (replay && recorded.length !== proof.fills.length) throw new Error("合并仓位平仓逐笔归属仅部分落库");
    const positions = await poolPositions(tx, plan.symbol, plan.side);
    if (!batch && positions.some(position => !plan.members.some(member => member.positionUid === position.position_uid))) throw new Error("核对期间新增了其他逻辑仓位");
    for (const member of plan.members) {
      if (batch && member.positionUid !== plan.targetPositionUid) continue;
      const position = positions.find(position => position.position_uid === member.positionUid);
      const expected = replay && member.positionUid === plan.targetPositionUid ? proof.remaining : member.quantity;
      if (expected === 0 ? !!position : (!position || position.exchange !== plan.environment.exchange || position.entry_order_id !== member.entryOrderId ||
          position.risk_profile !== member.riskProfile || position.time_horizon !== member.timeHorizon || !poolNear(Number(position.quantity), expected) ||
          !poolNear(Number(position.entry_price), member.entryPrice) || !poolNear(Number(position.leverage), member.leverage)))
        throw new Error("核对期间同侧逻辑仓位数量或身份发生变化");
    }
    const position = positions.find(position => position.position_uid === plan.targetPositionUid) || context.position;
    const opening = (await tx.execute({ sql: "SELECT * FROM trades WHERE position_uid=? AND type='open' AND status='filled'", args: [plan.targetPositionUid] })).rows;
    if (opening.length!==proof.entries.length || proof.entries.some(entry=>{
      const records=opening.filter(trade=>trade.order_id===entry.orderId),trade=records[0];
      return records.length!==1 || !poolNear(Number(trade.quantity),entry.quantity) || !poolNear(Number(trade.price),entry.price) ||
        (replay && !poolNear(Number(trade.fee),entry.fee));
    }))
      throw new Error("合并仓位原始入场账本已变化");
    for (const fill of [...proof.entryFills, ...proof.fills]) {
      const closing = fill.orderId === orderId;
      const pnl = closing ? poolFillGross(fill, plan)-fill.fee-poolMemberEntryFee(proof.target,fill.quantity) : null;
      const prior = (await tx.execute({ sql: "SELECT * FROM quant_exchange_fills WHERE environment=? AND contract=? AND fill_id=?",
        args: [plan.environment.id, request.contract, fill.id] })).rows[0];
      if (prior && (prior.position_uid !== plan.targetPositionUid || prior.order_id !== fill.orderId || prior.payload !== JSON.stringify(fill) ||
          prior.timestamp !== fill.timestamp || prior.risk_profile !== proof.target.riskProfile || prior.type !== (closing ? "close" : "open") ||
          (pnl === null ? prior.pnl !== null : prior.pnl === null || !poolNear(Number(prior.pnl), pnl)))) throw new Error("合并仓位逐笔成交与原始归属冲突");
      if (replay && !prior) throw new Error("合并仓位已结算订单缺少原始逐笔记录");
      if (!prior) await tx.execute({ sql: "INSERT INTO quant_exchange_fills(environment,contract,fill_id,position_uid,order_id,payload,timestamp,risk_profile,type,pnl) VALUES(?,?,?,?,?,?,?,?,?,?)",
        args: [plan.environment.id, request.contract, fill.id, plan.targetPositionUid, fill.orderId, JSON.stringify(fill), fill.timestamp, proof.target.riskProfile, closing ? "close" : "open", pnl] });
    }
    const oldTrade = (await tx.execute({ sql: "SELECT * FROM trades WHERE symbol=? AND order_id=? AND type='close'", args: [plan.symbol, orderId] })).rows;
    if (replay) {
      const trade = oldTrade[0];
      if (oldTrade.length !== 1 || trade.position_uid !== plan.targetPositionUid || trade.status !== "filled" || trade.side !== plan.side ||
          trade.risk_profile !== proof.target.riskProfile || trade.time_horizon !== proof.target.timeHorizon || trade.timestamp !== proof.timestamp ||
          !poolNear(Number(trade.quantity), quantity) || !poolNear(Number(trade.price), proof.price) || !poolNear(Number(trade.pnl), proof.pnl) || !poolNear(Number(trade.fee), proof.fee))
        throw new Error("合并仓位已结算交易与原始凭据冲突");
    } else {
      if (oldTrade.length) throw new Error("合并仓位平仓账本存在未核验的部分落库");
      for (const entry of proof.entries) await tx.execute({ sql: "UPDATE trades SET fee=? WHERE id=?", args: [entry.fee, opening.find(trade=>trade.order_id===entry.orderId)!.id] });
      await tx.execute({ sql: `INSERT INTO trades(order_id,symbol,position_uid,time_horizon,risk_profile,side,type,price,quantity,leverage,pnl,fee,timestamp,status)
        VALUES(?,?,?,?,?,?,'close',?,?,?,?,?,?,'filled')`, args: [orderId, plan.symbol, plan.targetPositionUid, proof.target.timeHorizon, proof.target.riskProfile,
        plan.side, proof.price, quantity, proof.target.leverage, proof.pnl, proof.fee, proof.timestamp] });
      await stampCloseTradeAttribution(tx, {
        orderId,
        positionUid: plan.targetPositionUid,
        orderSource: position?.source,
        openedStrategy: position?.opened_strategy,
      });
    }
    const audit = quantCloseStatement({ position, orderId, price: proof.price, quantity, remaining: proof.remaining, pnl: proof.pnl, fee: proof.fee,
      fillIds: proof.fills.map(fill => fill.id), occurredAt: proof.timestamp, exitContext: context.exitContext, costBasis });
    if (quant && !audit) throw new Error("合并仓位缺少策略退出归属");
    if (audit) {
      if (replay) {
        if (typeof audit === "string" || !Array.isArray(audit.args)) throw new Error("合并仓位退出事件格式无效");
        const row = (await tx.execute({ sql: "SELECT * FROM quant_events WHERE id=?", args: [String(audit.args[0])] })).rows[0];
        if (!row || row.status !== audit.args[5] || row.payload !== audit.args[7] || row.created_at !== proof.timestamp)
          throw new Error("合并仓位已结算策略退出事件发生变化");
      } else await tx.execute(audit);
    }
    if (owner && proof.remaining === 0) {
      const trades = (await tx.execute({ sql: "SELECT * FROM trades WHERE position_uid=? AND type='close' AND status='filled' ORDER BY timestamp,order_id", args: [plan.targetPositionUid] })).rows;
      const pnl = trades.reduce((sum, trade) => sum+Number(trade.pnl), 0), fee = trades.reduce((sum, trade) => sum+Number(trade.fee), 0);
      const logicalPnl = proof.target.entryLedger ? proof.target.entryLedger.logicalRealizedPnl+proof.logicalPnl :
        trades.reduce((sum, trade) => sum+(plan.side === "long" ? Number(trade.price)-proof.target.entryPrice : proof.target.entryPrice-Number(trade.price))*Number(trade.quantity)*plan.multiplier-Number(trade.fee), 0);
      const closedAt = new Date(Math.max(...trades.map(trade => Date.parse(String(trade.timestamp))))).toISOString();
      const computed = (await tx.execute({sql: "SELECT 1 FROM quant_exchange_fills WHERE position_uid=? AND type='close' AND json_type(payload,'$.realizedPnl') IS NULL LIMIT 1",args:[plan.targetPositionUid]})).rows.length > 0;
      const feedback = { source: "position_pool_reconciliation", positionStatus: "closed", symbol: plan.symbol, side: plan.side,
        reason: `${computed ? "按冻结交易所成本核算净盈亏" : "累计实际净盈亏"} ${pnl.toFixed(4)} USDT；按本策略入场价计算 ${logicalPnl.toFixed(4)} USDT（不含资金费）`,
        orderIds: trades.map(trade => String(trade.order_id)), cumulativeRealizedPnl: pnl, logicalRealizedPnl: logicalPnl, fee, fundingIncluded: false,
        environment: plan.environment.id, costBasis: "exchange_pool", ...(computed ? {pnlSource:"frozen_exchange_cost"} : {}) };
      const current = (await tx.execute({ sql: "SELECT * FROM position_cycle_candidates WHERE id=?", args: [owner.candidate.id] })).rows[0];
      if (replay) {
        if (!current || current.status !== "closed_feedback" || current.closed_at !== closedAt || !poolNear(Number(current.realized_pnl), pnl) || current.feedback_json !== JSON.stringify(feedback))
          throw new Error("合并仓位候选终态反馈发生变化");
      } else {
        const saved = await tx.execute({ sql: `UPDATE position_cycle_candidates SET status='closed_feedback',closed_at=?,realized_pnl=?,feedback_json=?,updated_at=?
          WHERE id=? AND status='opened' AND linked_position_uid=? AND execution_environment=?`,
          args: [closedAt, pnl, JSON.stringify(feedback), new Date().toISOString(), owner.candidate.id, plan.targetPositionUid, owner.candidate.execution_environment] });
        if (saved.rowsAffected !== 1) throw new Error("合并仓位候选归属在核对期间变化");
      }
    }
    if (!replay) {
      await settleDynamicReduction(tx, { context: context.exitContext, positionUid: plan.targetPositionUid,
        quantityBefore: proof.target.quantity, closedQuantity: quantity, remaining: proof.remaining, pnl: proof.pnl, timestamp: proof.timestamp });
      if (!proof.remaining) await tx.execute({ sql: "DELETE FROM positions WHERE position_uid=?", args: [plan.targetPositionUid] });
      else await tx.execute({ sql: "UPDATE positions SET quantity=?,unrealized_pnl=unrealized_pnl*?/quantity,partial_close_percentage=? WHERE position_uid=?",
        args: [proof.remaining, proof.remaining, (proof.target.entryQuantity-proof.remaining)/proof.target.entryQuantity*100, plan.targetPositionUid] });
    }
    if (!replay) await settleTp1Stop(tx, context.exitContext, plan.targetPositionUid, proof.remaining);
    transitionFeedbackCount = await settlePositionCycleTransitionFeedback(tx, plan.targetPositionUid);
    if(context.poolExitCheckpoint) {
      // Accounting and its exact pre-send ownership checkpoint commit together. A crash before
      // final protection/journal completion leaves an accounting intent, never an unowned reduction.
      const saved=await tx.execute({sql:`UPDATE quant_order_intents
        SET status=CASE WHEN status='completed' THEN status ELSE 'accounting' END,order_id=?,updated_at=?
        WHERE client_order_id=? AND environment=? AND request_json=? AND context_json=?
          AND status IN ('submitted','acknowledged','uncertain','accounting','completed')
          AND (order_id IS NULL OR order_id=?)`,
        args:[orderId,new Date().toISOString(),intent.client_order_id,intent.environment,intent.request_json,intent.context_json,orderId]});
      if(saved.rowsAffected!==1) throw new Error("pool_exit_checkpoint_journal_conflict");
    }
    if (!batch) await tx.commit();
  } finally { if (!batch) tx.close(); }
  if (!batch && !(await db.execute({ sql: "SELECT 1 FROM positions WHERE symbol=? AND ABS(CAST(quantity AS REAL))>0 LIMIT 1", args: [plan.symbol] })).rows.length)
    await clearClosedPositionAuxState({ dbClient: db, symbol: plan.symbol, resetFunding: true });
  return { price: proof.price, quantity, fee: proof.fee, pnl: proof.pnl, remaining: proof.remaining,
    partialClosePercentage: (proof.target.entryQuantity-proof.remaining)/proof.target.entryQuantity*100, transitionFeedbackCount, costBasis };
}
