import { readExitContractPositions } from "../services/reductionPositions";
import type { Client } from "@libsql/client";
import type { ExecutionFill, ExecutionFillRange } from "../services/executionFills";
import { latchAccountHalt } from "../services/accountSafety";
import { validateExchangePositions, clearClosedPositionAuxState } from "../utils/positionStateUtils";
import { assertQuantEnvironment, quantEnvironment, readExecutionEnvironmentBinding } from "./environment";
import { stampCloseTradeAttribution } from "../services/tradeSourceAttribution";
import { initQuantStorage } from "./storage";
import { quantCloseStatement } from "./closeAudit";
import { assertPositionCycleOwner } from "../scanner/utils/positionCycleOwnership";
import { settlePositionCycleTransitionFeedback } from "../utils/positionCycleTransitionFeedback";
import { settlePositionPoolClose, type PoolCostBasis } from "./positionPoolSettlement";
import type { QuantOrderIntent } from "./orderJournal";
import { positionPoolHistory } from "./positionPoolProof";
import { settleSolePoolExternalClose } from "./positionPoolExternalClose";
import { settleFullPoolExternalClose } from "./fullPoolExternalClose";
import { settleDynamicReduction } from "./dynamicReduceSettlement";
import { provePositionFillLedger } from "./positionFillLedger";
import {proveTerminalExitOrders} from "./terminalExitOrders";
import {assertBridgeSettlementIdentity,type BridgeSettlementIdentity} from "../scanner/utils/bridgeSettlementIdentity";

export const isQuantPosition = (row: any) => String(row.opened_strategy || "").startsWith("multi_quant:");
const same = (a: number, b: number) => Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) <= Math.max(1e-10, Math.abs(a) * 1e-9);
const symbolOf = (p: any) => String(p.contract || p.symbol || "").replace(/[-_]USDT(?:-SWAP)?$|USDT$/i, "").toUpperCase();

/** Caller owns the shared symbol lock. No orders are placed and no unresolved discrepancy is discarded. */
export async function settleOwnedPositionChange(input: {
  dbClient: Client;
  exchangeClient: {
    getExecutionFills?: (contract: string, range: ExecutionFillRange) => Promise<ExecutionFill[]>;
    getPositions: (retries?: number, options?: { forceRefresh?: boolean }) => Promise<any[]>;
    getContractInfo: (contract: string) => Promise<any>;
    getOrder?: (id: string, contract: string) => Promise<any>;
  };
  locals: any[];
  exchangeSize: number;
  expectedOrder?: { id: string; type: "open" | "close"; quantity: number };
  /** A recovered entry can already have a fully settled exit; verify it without recreating the position. */
  closedQuantReplay?: boolean;
  nativeRace?: {candidateId?:string; source:string; finish:(tx:Pick<Client,"execute">)=>Promise<void>};
  /** Exact immutable bridge checkpoint authorizes recovery of a sole non-quant logical position. */
  bridgeRecovery?: BridgeSettlementIdentity;
}): Promise<{ handled: boolean; settled: boolean; reason: string; transitionFeedbackCount?: number }> {
  const { dbClient: db, exchangeClient: client, locals, exchangeSize } = input;
  let addedSolePosition=false;
  if (!input.bridgeRecovery && !input.expectedOrder && locals.length===1 && exchangeSize===0 &&
      (await db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='quant_order_intents'")).rows.length) {
    addedSolePosition=(await db.execute({sql:`SELECT 1 FROM quant_order_intents WHERE environment=? AND symbol=? AND action='open' AND status='completed'
      AND json_extract(context_json,'$.position.position_uid')=? AND json_type(context_json,'$.positionAddition')='object' LIMIT 1`,
      args:[quantEnvironment().id,String(locals[0].symbol),String(locals[0].position_uid)]})).rows.length>0;
  }
  if (!input.bridgeRecovery && !input.expectedOrder && (locals.length > 1 || addedSolePosition) && exchangeSize === 0 && ['okx','binance','gate'].includes(quantEnvironment().exchange)) {
    try {
      const result = await settleFullPoolExternalClose(db,client,locals);
      return {handled:true,settled:true,reason:"已核验同侧合并仓全平，原始成交唯一保存并按退出前数量分配",transitionFeedbackCount:result.transitionFeedbackCount};
    } catch (error) {
      const reason=`合并全平成交分配待核对：${String(error)}`;
      await latchAccountHalt(db,`position_pool_reconciliation:${locals[0].symbol}:${reason}`);
      return {handled:true,settled:false,reason};
    }
  }
  if (!input.bridgeRecovery && !input.expectedOrder && locals.length && (await positionPoolHistory(db, String(locals[0].symbol), locals.map(row => String(row.position_uid)))).length) {
    try {
      const result = await settleSolePoolExternalClose(db, client, locals, exchangeSize);
      return { handled: true, settled: true, reason: "已按唯一剩余逻辑仓及实际外部成交结算", transitionFeedbackCount: result.transitionFeedbackCount };
    } catch (error) {
      const reason = `合并仓位出现未归属变动，保留逻辑仓待核对：${String(error)}`;
      await latchAccountHalt(db, `position_pool_reconciliation:${locals[0].symbol}:${reason}`);
      return { handled: true, settled: false, reason };
    }
  }
  const quantPosition = locals.find(isQuantPosition);
  // Scanner candidates use the same unique-fill ledger and settlement checks as quant positions.
  // Read through the caller's DB, never the dashboard's module-global connection.
  let cycleCandidates: Record<string, any>[] = [];
  if (!quantPosition && locals.length) {
    const table = await db.execute("SELECT name FROM sqlite_master WHERE type='table' AND name='position_cycle_candidates'");
    if (table.rows.length) {
      const records = await db.execute({
        sql: `SELECT * FROM position_cycle_candidates WHERE linked_position_uid IN (${locals.map(() => "?").join(",")})`,
        args: locals.map(row => String(row.position_uid || "")),
      });
      cycleCandidates = records.rows;
    }
  }
  // Sole resting entries can use the same atomic cumulative settlement as scanner
  // positions. Never infer ownership from a symbol or a close order alone.
  let restingOrder: Record<string,unknown> | undefined;
  if (!quantPosition && !cycleCandidates.length && !input.bridgeRecovery) {
    const p = locals[0];
    if (locals.length === 1 && !input.expectedOrder && exchangeSize < Number(p.quantity) &&
        ["portfolio","midterm_4h_ema20_gtx","llm_resting_limit"].includes(p.opened_strategy) &&
        p.entry_order_id && p.position_uid &&
        (await db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='llm_resting_orders'")).rows.length) {
      restingOrder = (await db.execute({
        sql: `SELECT * FROM llm_resting_orders WHERE environment=? AND contract=? AND side=? AND order_id=?
              AND status IN ('filled','partially_filled') LIMIT 1`,
        args: [quantEnvironment().id, p.symbol+"_USDT", p.side, p.entry_order_id],
      })).rows[0];
    }
    if (!restingOrder) return { handled: false, settled: false, reason: "" };
  }
  const candidate = cycleCandidates[0];
  const position = quantPosition || (candidate ? locals.find(row => row.position_uid === candidate.linked_position_uid) : locals[0]);
  const symbol = String(position.symbol);
  try {
    const bridgeEnvironment=input.bridgeRecovery?await assertBridgeSettlementIdentity(db,input.bridgeRecovery,position):undefined;
    if(input.bridgeRecovery&&(quantPosition||(await positionPoolHistory(db,symbol,[String(position.position_uid)])).length))
      throw new Error("桥接退出暂不支持共享池历史或量化归属");
    const peers = await db.execute({ sql: "SELECT position_uid FROM positions WHERE symbol=? AND side=? AND ABS(CAST(quantity AS REAL))>0", args: [symbol, String(position.side)] });
    if (locals.length !== 1 || peers.rows.some(row => row.position_uid !== position.position_uid)) throw new Error("同侧存在多个逻辑仓位，不能猜测外部成交归属");
    if (!client.getExecutionFills) throw new Error("交易所不支持完整成交核验");
    const closedReplay = (!!candidate && candidate.status === "closed_feedback" && exchangeSize === 0 && input.expectedOrder?.type === "close") ||
      (!!quantPosition && input.closedQuantReplay === true && exchangeSize === 0);
    if (candidate && cycleCandidates.length !== 1)
      throw new Error("中长周期候选与仓位归属不唯一或状态不一致");
    if(input.nativeRace && (candidate ? String(candidate.id) : undefined)!==input.nativeRace.candidateId)
      throw Error("候选仓归属变化");
    if (candidate) assertPositionCycleOwner(candidate, position, closedReplay);
    const cycleEnvironment = candidate ? JSON.parse(String(candidate.execution_environment || "null")) : restingOrder ? await readExecutionEnvironmentBinding(db) : bridgeEnvironment;
    const note = quantPosition ? JSON.parse(String(position.intent_note)).multiQuant
      : { environment: cycleEnvironment, execution: cycleEnvironment?.network };
    if (!note?.environment?.id || !["testnet", "live"].includes(note.execution)) throw new Error("仓位缺少账户/环境归属，需先核验历史账单");
    const environment = assertQuantEnvironment(note.execution, note.environment.id);
    if (position.exchange !== environment.exchange) throw new Error("仓位交易所与当前账户不一致");
    if (quantPosition) {
      const bound = await db.execute({ sql: "SELECT value FROM system_config WHERE key='quant:execution_environment'", args: [] });
      if (JSON.parse(String(bound.rows[0]?.value)).id !== environment.id) throw new Error("量化账本与当前账户绑定不一致");
    }
    // A delayed poll can register the position minutes after the first fill.
    const submitted = Date.parse(String(restingOrder?.created_at));
    const registered = Date.parse(String(position.opened_at));
    const openedAt = Number.isFinite(submitted) ? Math.min(submitted,registered) : registered;
    if (!Number.isFinite(openedAt) || !position.position_uid || !position.entry_order_id) throw new Error("仓位缺少开仓凭据");
    const contract = `${symbol}_USDT`, endTime = Date.now();
    const fills = await client.getExecutionFills(contract, { startTime: openedAt - 60000, endTime,
      ...(environment.exchange === "binance" && input.expectedOrder ? { expectedOrder: input.expectedOrder } : {}) });
    const trades = await db.execute({ sql: "SELECT * FROM trades WHERE position_uid=? AND status='filled' ORDER BY id", args: [position.position_uid] });
    const opens = trades.rows.filter(r => r.type === "open"), closes = trades.rows.filter(r => r.type === "close");
    // Quant remains fixed-budget. Candidate additions must each have their own known opening record.
    if (!opens.length || (quantPosition && !input.nativeRace && opens.length !== 1) || !opens.some(row => String(row.order_id) === String(position.entry_order_id)) ||
        opens.some(row => row.symbol !== symbol || row.side !== position.side || row.risk_profile !== position.risk_profile || row.time_horizon !== position.time_horizon ||
          !same(Number(row.leverage),Number(position.leverage)))) throw new Error("开仓账本与仓位归属不一致");
    const entryFills = fills.filter(f => f.orderId === String(position.entry_order_id));
    if (!entryFills.length) throw new Error("未找到开仓成交，不能证明平仓归属");
    const firstEntry = Math.min(...entryFills.map(f => f.timestamp));
    const side = String(position.side);
    if (!["long", "short"].includes(side) || !(Number(position.entry_price) > 0) || !(Number(position.leverage) > 0) ||
        !Number.isFinite(Number(position.entry_price)) || !Number.isFinite(Number(position.leverage))) throw new Error("仓位方向、成本或杠杆无效");
    const openingSide = side === "long" ? "buy" : "sell";
    const relevant = fills.filter(f => f.timestamp >= firstEntry && (f.positionSide === side || f.positionSide === "net"));
    const ids = new Set(relevant.map(fill=>fill.id));
    if (!entryFills.every(f => ids.has(f.id) && f.side === openingSide)) throw new Error("开仓成交方向不一致");
    const info = await client.getContractInfo(contract);
    const multiplier = Number(info.quantoMultiplier ?? info.quanto_multiplier);
    const priceTick = Number(info.priceTick ?? info.tickSize ?? info.price_tick ?? 0);
    const ledger = provePositionFillLedger({fills:relevant,contract,side:side as "long"|"short",entryOrderId:String(position.entry_order_id),
      openings:opens.map(row=>({orderId:String(row.order_id),quantity:Number(row.quantity)})),startTime:openedAt-60000,endTime,multiplier});
    const quantity = ledger.openedQuantity, entryPrice = ledger.entryPrice;
    // Exchange order avgPrice is rounded to contract priceTick while userTrades weighted avg has full precision.
    const priceTolerance = Math.max(1e-8, entryPrice * 1e-6, Number.isFinite(priceTick) && priceTick > 0 ? priceTick * 0.51 : 0);
    if (Math.abs(entryPrice - Number(position.entry_price)) > priceTolerance)
      throw new Error("开仓成交与本地剩余成本不一致");
    const exitFills = relevant.filter(f => f.side !== openingSide);
    if (!exitFills.length && !same(quantity, exchangeSize)) throw new Error("仓位已变化但未取得平仓成交，等待交易所历史记录");
    if (input.expectedOrder) {
      const expected = input.expectedOrder;
      const orderFills = relevant.filter(f => f.orderId === expected.id && (f.side === openingSide) === (expected.type === "open"));
      if (!orderFills.length || !same(orderFills.reduce((n, f) => n + f.quantity, 0), expected.quantity))
        throw new Error("本次已确认订单的逐笔成交尚未齐全，保留委托等待核对");
    }
    const closedQuantity = exitFills.reduce((n, f) => n + f.quantity, 0);
    if (exchangeSize < 0 || closedQuantity > quantity + 1e-10 || !same(quantity - closedQuantity, exchangeSize))
      throw new Error("成交净数量与交易所仓位不一致，可能仍有遗漏或外部反向交易");
    const byOrder = new Map([...ledger.closeOrders].map(([id,order])=>[id,order.fills]));
    if(input.bridgeRecovery&&exitFills.length)
      await proveTerminalExitOrders(client,contract,side as "long"|"short",exitFills,Math.max(...entryFills.map(f=>f.timestamp)),
        {db,environment:environment.id,symbol});
    if (closes.some(t => !byOrder.has(String(t.order_id))) || new Set(closes.map(t => String(t.order_id))).size !== closes.length)
      throw new Error("本地平仓记录存在无凭据订单或重复记录");
    const fresh = input.expectedOrder?.type === "close"
      ? await readExitContractPositions(client, contract)
      : await client.getPositions(2, { forceRefresh: true });
    validateExchangePositions(fresh);
    const freshSize = fresh.filter(p => symbolOf(p) === symbol &&
      (String(p.positionSide || p.posSide || "").toLowerCase() === "short" || Number(p.size) < 0 ? "short" : "long") === side)
      .reduce((n, p) => n + Math.abs(Number(p.size)), 0);
    if (!same(freshSize, exchangeSize)) throw new Error("获取成交期间仓位再次变化，等待下一轮核对");
    assertQuantEnvironment(note.execution, environment.id);
    await initQuantStorage(db);
    let transitionFeedbackCount = 0;
    const tx = await db.transaction("write");
    try {
      if (restingOrder && (await readExecutionEnvironmentBinding(tx))?.id !== environment.id)
        throw Error("挂单仓位核验期间执行环境发生变化");
      const current = await tx.execute({ sql: "SELECT * FROM positions WHERE position_uid=?", args: [position.position_uid] });
      if (closedReplay ? current.rows.length !== 0 : (current.rows.length !== 1 ||
          !same(Number(current.rows[0].quantity), Number(position.quantity)) || !same(Number(current.rows[0].entry_price),Number(position.entry_price)) ||
          !same(Number(current.rows[0].leverage),Number(position.leverage)) ||
          ["symbol","side","exchange","entry_order_id","risk_profile","time_horizon","intent_note"].some(key=>current.rows[0][key]!==position[key])))
        throw new Error("核对期间本地仓位已变化");
      const currentOpenings=(await tx.execute({sql:"SELECT * FROM trades WHERE position_uid=? AND type='open' AND status='filled' ORDER BY id",args:[position.position_uid]})).rows;
      if (JSON.stringify(currentOpenings)!==JSON.stringify(opens)) throw new Error("核对期间开仓账本已变化");
      for (const f of relevant) {
        const old = await tx.execute({ sql: "SELECT * FROM quant_exchange_fills WHERE environment=? AND contract=? AND fill_id=?", args: [environment.id, contract, f.id] });
        if (old.rows.length && (old.rows[0].position_uid !== position.position_uid || old.rows[0].payload !== JSON.stringify(f)))
          throw new Error("成交已归属其他仓位或内容发生变化");
        const effect = f.side === openingSide ? "open" : "close";
        const pnl = effect === "close" ? ledger.accounted.get(f.id)!.pnl : null;
        const prior=old.rows[0];
        if (closedReplay && !prior) throw new Error("已关闭候选缺少原始成交账本，禁止重建归属");
        if(prior&&(prior.order_id!==f.orderId||prior.timestamp!==f.timestamp||prior.risk_profile!==String(position.risk_profile)||prior.type!==effect||
          (pnl===null?prior.pnl!==null:prior.pnl===null||!same(Number(prior.pnl),pnl))))throw new Error("已记账成交字段或净盈亏与原始凭据不一致");
        if(!prior)await tx.execute({ sql: "INSERT INTO quant_exchange_fills(environment,contract,fill_id,position_uid,order_id,payload,timestamp,risk_profile,type,pnl) VALUES(?,?,?,?,?,?,?,?,?,?)",
          args: [environment.id, contract, f.id, position.position_uid, f.orderId, JSON.stringify(f), f.timestamp, String(position.risk_profile), effect, pnl] });
      }
      for (const opening of opens) {
        const entry=ledger.entries.get(String(opening.order_id))!;
        if (closedReplay) {
          if (!same(Number(opening.fee),entry.fee) || !same(Number(opening.price),entry.price)) throw new Error("已关闭仓位的开仓成本或费用发生变化");
        } else await tx.execute({sql:"UPDATE trades SET fee=?,price=? WHERE id=?",args:[entry.fee,entry.price,opening.id]});
      }
      for (const [orderId, group] of byOrder) {
        const {quantity:qty,price,fee,pnl,timestamp,remaining}=ledger.closeOrders.get(orderId)!;
        const existing = await tx.execute({ sql: "SELECT * FROM trades WHERE symbol=? AND order_id=? AND type='close'", args: [symbol, orderId] });
        if (existing.rows.length > 1 || (existing.rows.length && existing.rows[0].position_uid !== position.position_uid))
          throw new Error("平仓订单已归属其他仓位或重复入账");
        if (closedReplay) {
          const trade = existing.rows[0];
          if (!trade || trade.status !== "filled" || trade.side !== side || trade.risk_profile !== position.risk_profile ||
              trade.time_horizon !== position.time_horizon || trade.timestamp !== timestamp || !same(Number(trade.quantity), qty) ||
              !same(Number(trade.price), price) || !same(Number(trade.fee), fee) || !same(Number(trade.pnl), pnl))
            throw new Error("已关闭仓位的平仓交易与原始成交凭据冲突");
        } else if (existing.rows.length) {
          await tx.execute({ sql: "UPDATE trades SET price=?,quantity=?,pnl=?,fee=?,timestamp=?,status='filled' WHERE id=?",
            args: [price, qty, pnl, fee, timestamp, existing.rows[0].id] });
        } else {
          await tx.execute({ sql: "INSERT INTO trades(order_id,symbol,position_uid,time_horizon,risk_profile,side,type,price,quantity,leverage,pnl,fee,timestamp,status) VALUES(?,?,?,?,?,?,'close',?,?,?,?,?,?,'filled')",
            args: [orderId, symbol, position.position_uid, position.time_horizon, position.risk_profile, side, price, qty, Number(position.leverage), pnl, fee, timestamp] });
          await stampCloseTradeAttribution(tx, {
            orderId,
            positionUid: String(position.position_uid || ""),
            orderSource: position.source,
            openedStrategy: position.opened_strategy,
          });
        }
        const intent = await tx.execute({ sql: "SELECT context_json FROM quant_order_intents WHERE environment=? AND symbol=? AND order_id=? AND action='close'",
          args: [environment.id, symbol, orderId] });
        if (intent.rows.length > 1) throw new Error("平仓订单对应多个委托上下文");
        const orderContext = intent.rows[0] ? JSON.parse(String(intent.rows[0].context_json)) : undefined;
        const context = orderContext?.exitContext;
        if (!existing.rows.length && context?.source === "position_adjust_monitor" &&
            ["dynamic_reduce", "loss_reduce_recovery_exit"].includes(context.reason)) {
          if (orderContext.position?.position_uid !== position.position_uid) throw new Error("动态减仓委托仓位归属不匹配");
          const quantityBefore = Number(orderContext.position.quantity);
          await settleDynamicReduction(tx, { context, positionUid: String(position.position_uid), quantityBefore,
            closedQuantity: qty, remaining: Math.max(0, quantityBefore - qty), pnl, timestamp });
        }
        const audit = quantCloseStatement({ position, orderId, price, quantity: qty, remaining, pnl, fee, fillIds: group.map(f => f.id), occurredAt: timestamp,
          exitContext: input.nativeRace && input.expectedOrder?.id===orderId
            ? {source:"exchange",reason:input.nativeRace.source} : context || { source: "exchange", reason: "exchange_close" } });
        if (quantPosition && !audit) throw new Error("量化平仓缺少审计归属");
        if (audit && closedReplay) {
          if (typeof audit === "string" || !Array.isArray(audit.args)) throw new Error("量化退出事件格式无效");
          const args = audit.args, expected = JSON.parse(String(args[7]));
          const stored = (await tx.execute({ sql: "SELECT * FROM quant_events WHERE id=?", args: [String(args[0])] })).rows[0];
          if (!stored || stored.status !== args[5] || stored.created_at !== timestamp) throw new Error("已关闭量化仓位缺少原始退出事件");
          const payload = JSON.parse(String(stored.payload));
          for (const key of ["positionUid", "orderId", "price", "quantity", "remaining", "pnl", "fee", "fillIds", "source", "environment", "signalId", "version", "ruleProfile", "ruleVersion"])
            if (JSON.stringify(payload[key]) !== JSON.stringify(expected[key])) throw new Error("已关闭量化仓位的退出事件与原始凭据冲突");
          // Retain the original exit policy and reason, which may have evolved after the entry intent.
        } else if (audit) await tx.execute(audit);
      }
      if (candidate && exchangeSize === 0) {
        const totals = await tx.execute({ sql: "SELECT SUM(pnl) AS pnl, SUM(fee) AS fee FROM trades WHERE position_uid=? AND type='close' AND status='filled'", args: [position.position_uid] });
        const closedAt = new Date(Math.max(...exitFills.map(fill => fill.timestamp))).toISOString();
        const feedback = { source: "exchange_fill_reconciliation", positionStatus: "closed", symbol, side,
          reason: `交易所成交已核对，累计净盈亏 ${Number(totals.rows[0].pnl).toFixed(4)} USDT（不含资金费）`,
          orderIds: [...byOrder.keys()], fillIds: exitFills.map(fill => fill.id),
          cumulativeRealizedPnl: Number(totals.rows[0].pnl), fee: Number(totals.rows[0].fee),
          fundingIncluded: false, environment: environment.id };
        if (closedReplay) {
          const stored = (await tx.execute({ sql: "SELECT * FROM position_cycle_candidates WHERE id=?", args: [candidate.id] })).rows[0];
          if (!stored || stored.status !== "closed_feedback" || stored.linked_position_uid !== position.position_uid ||
              stored.execution_environment !== candidate.execution_environment || stored.closed_at !== closedAt ||
              !same(Number(stored.realized_pnl), feedback.cumulativeRealizedPnl) || stored.feedback_json !== JSON.stringify(feedback))
            throw new Error("已关闭候选反馈与原始成交核验结果不一致");
        } else {
          const saved = await tx.execute({
            sql: `UPDATE position_cycle_candidates SET status='closed_feedback',closed_at=?,realized_pnl=?,feedback_json=?,updated_at=?
              WHERE id=? AND status='opened' AND linked_position_uid=? AND execution_environment=?`,
            args: [closedAt, feedback.cumulativeRealizedPnl, JSON.stringify(feedback), new Date().toISOString(), candidate.id, position.position_uid, candidate.execution_environment],
          });
          if (saved.rowsAffected !== 1) throw new Error("结算期间候选归属发生变化");
        }
      }
      if (exchangeSize === 0) await tx.execute({ sql: "DELETE FROM positions WHERE position_uid=?", args: [position.position_uid] });
      else await tx.execute({ sql: "UPDATE positions SET quantity=?,unrealized_pnl=unrealized_pnl*?/quantity,partial_close_percentage=? WHERE position_uid=?",
        args: [exchangeSize, exchangeSize, closedQuantity / quantity * 100, position.position_uid] });
      transitionFeedbackCount = await settlePositionCycleTransitionFeedback(tx,String(position.position_uid));
      if(input.bridgeRecovery){
        await assertBridgeSettlementIdentity(tx,input.bridgeRecovery,position);
        await tx.execute({sql:"UPDATE position_action_intents SET status='committed',order_id=?,updated_at=? WHERE intent_id=?",
          args:[input.bridgeRecovery.orderId,new Date().toISOString(),input.bridgeRecovery.actionIntentId]});
      }
      if(input.nativeRace) await input.nativeRace.finish(tx);
      await tx.commit();
    } finally { tx.close(); }
    if (exchangeSize === 0) {
      const count = await db.execute({ sql: "SELECT COUNT(*) AS n FROM positions WHERE symbol=? AND ABS(CAST(quantity AS REAL))>0", args: [symbol] });
      if (Number(count.rows[0].n) === 0) await clearClosedPositionAuxState({ dbClient: db, symbol, resetFunding: true });
    }
    return { handled: true, settled: true, reason: "已按交易所唯一成交核对仓位、费用、盈亏及策略退出反馈", transitionFeedbackCount };
  } catch (error) {
    const reason = `策略成交核对未完成：${error instanceof Error ? error.message : String(error)}`;
    await latchAccountHalt(db, `${quantPosition ? "quant" : "position_cycle"}_reconciliation:${symbol}:${reason}`);
    return { handled: true, settled: false, reason };
  }
}

/** Used while the submitting tool still owns the symbol lock. Account exactly the confirmed order. */
export async function settleOwnedConfirmedOrder(input: {
  dbClient: Client;
  exchangeClient: Parameters<typeof settleOwnedPositionChange>[0]["exchangeClient"];
  position: any;
  order: { id: string; type: "open" | "close"; quantity: number };
}) {
  if (input.order.type === "close") {
    const intents = (await input.dbClient.execute({ sql: "SELECT * FROM quant_order_intents WHERE symbol=? AND order_id=? AND action='close'",
      args: [input.position.symbol, input.order.id] })).rows;
    if (intents.length > 1) throw new Error("平仓订单对应多个委托");
    const context = intents[0] ? JSON.parse(String(intents[0].context_json)) : undefined;
    if (context?.positionPool || context?.emergencyPool)
      return settlePositionPoolClose(input.dbClient, input.exchangeClient, intents[0] as unknown as QuantOrderIntent, input.order.id, input.order.quantity);
  }
  const fresh = input.order.type === "close"
    ? await readExitContractPositions(input.exchangeClient, `${input.position.symbol}_USDT`)
    : await input.exchangeClient.getPositions(2, { forceRefresh: true });
  validateExchangePositions(fresh);
  const remaining = fresh.filter(p => symbolOf(p) === input.position.symbol &&
    (String(p.positionSide || p.posSide || "").toLowerCase() === "short" || Number(p.size) < 0 ? "short" : "long") === input.position.side)
    .reduce((n, p) => n + Math.abs(Number(p.size)), 0);
  const result = await settleOwnedPositionChange({ ...input, locals: [input.position], exchangeSize: remaining, expectedOrder: input.order });
  if (!result.settled) throw new Error(result.reason || "策略委托缺少成交归属");
  const trade = (await input.dbClient.execute({ sql: "SELECT price,quantity,fee,pnl FROM trades WHERE position_uid=? AND order_id=? AND type=? AND status='filled'",
    args: [input.position.position_uid, input.order.id, input.order.type] })).rows;
  if (trade.length !== 1) throw new Error("已核对订单未得到唯一记账结果");
  const progress = remaining > 0 ? (await input.dbClient.execute({ sql: "SELECT partial_close_percentage FROM positions WHERE position_uid=?",
    args: [input.position.position_uid] })).rows[0]?.partial_close_percentage : 100;
  return { price: Number(trade[0].price), quantity: Number(trade[0].quantity), fee: Number(trade[0].fee), pnl: Number(trade[0].pnl), remaining,
    partialClosePercentage: Number(progress), transitionFeedbackCount: result.transitionFeedbackCount || 0, costBasis: undefined as PoolCostBasis | undefined };
}
