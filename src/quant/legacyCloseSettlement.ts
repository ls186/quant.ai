import { recordOwnedExecution } from "./ownedExecution";
import type { ExecutionFill } from "../services/executionFills";
import { proveOpeningFills } from "./openFillProof";
import { readExecutionEnvironmentBinding } from "./environment";
import { readExitContractPositions } from "../services/reductionPositions";
import { singleEntryCost } from './singleEntryCost';
import { settleTp1Stop } from "./tp1Settlement";
import { stampCloseTradeAttribution } from "../services/tradeSourceAttribution";
import type { Client, InValue } from "@libsql/client";
import type { IExchangeClient } from "../services/exchangeClient";
import { calculateRoundTripFee, getTakerFeeRate } from "../utils/feeUtils";
import { getExchangePositionSide } from "../utils/logicalPositionMonitorUtils";
import { parseFilledOrder, subtractOrderQuantity, toTradeDbStatus } from "../utils/orderUtils";
import { syncPositionRecordFromExchange, validateExchangePositions } from "../utils/positionStateUtils";
import { getChinaTimeISO } from "../utils/timeUtils";
import { quantEnvironment } from "./environment";
import type { QuantOrderContext, QuantOrderIntent, QuantOrderRequest } from "./orderJournal";

export interface LegacyClosePlan {
  side: "long" | "short";
  quantity: number;
  entryPrice: number;
  leverage: number;
  multiplier: number;
  partialClosedPercent: number;
}

const near = (a: number, b: number) => Math.abs(a - b) <= 8 * Number.EPSILON * Math.max(Math.abs(a), Math.abs(b));

export function validateLegacyClose(context: QuantOrderContext, request: QuantOrderRequest, symbol: string): LegacyClosePlan {
  const plan = context.legacyClose;
  const position = context.position;
  if (!plan || (plan.side !== "long" && plan.side !== "short") || request.reduceOnly !== true ||
      request.contract !== symbol + "_USDT" || Math.sign(request.size) !== (plan.side === "long" ? -1 : 1) ||
      Math.abs(request.size) > plan.quantity && !near(Math.abs(request.size), plan.quantity) ||
      ![plan.quantity, plan.entryPrice, plan.leverage, plan.multiplier].every(n => Number.isFinite(n) && n > 0) ||
      !Number.isFinite(plan.partialClosedPercent) || plan.partialClosedPercent < 0 || plan.partialClosedPercent > 100 ||
      (position && (position.symbol !== symbol || position.side !== plan.side || !position.position_uid)))
    throw new Error("旧路径减仓缺少可核验的仓位和请求凭据");
  return plan;
}

/** Exact account identity is required. Reductions stay available for previously configured live accounts. */
export function assertLegacyCloseEnvironment(network: string, expected?: string) {
  const env = quantEnvironment();
  if (env.account === "unconfigured" || env.network !== network || (expected && expected !== env.id))
    throw new Error("旧路径减仓账户或交易环境已变化");
  return env;
}

export async function settleLegacyClose(db: Client, client: IExchangeClient, intent: QuantOrderIntent,
  order: { id: string; quantity: number; price: number; status: ReturnType<typeof parseFilledOrder>["internalStatus"] }) {
  const context = JSON.parse(intent.context_json) as QuantOrderContext;
  const request = JSON.parse(intent.request_json) as QuantOrderRequest;
  const env = assertLegacyCloseEnvironment(intent.execution, intent.environment);
  const plan = validateLegacyClose(context, request, intent.symbol);
  if (!(order.quantity > 0 && order.price > 0 && Number.isFinite(order.price)) ||
      (order.quantity > Math.abs(request.size) && !near(order.quantity, Math.abs(request.size))))
    throw new Error("旧路径减仓成交价或数量不可核验");
  const uid = context.position?.position_uid ? String(context.position.position_uid) : null;
  const exchangePositions = uid ? undefined : await readExitContractPositions(client, request.contract);
  if (exchangePositions) validateExchangePositions(exchangePositions);
  // A terminal GTX partial fill owns only its executed quantity. Never allocate over the requested size.
  // An emergency exit during entry recovery is reconciled separately by settleFlat.
  const portfolioEntry = uid && context.position?.opened_strategy === "portfolio" ? (await db.execute({
    sql: `SELECT a.status,json_extract(a.receipt,'$.fee') fee,json_extract(a.receipt,'$.quantity') quantity,
        json_extract(a.receipt,'$.execution') execution,json_extract(a.receipt,'$.requested') requested
      FROM ai_position_theses h JOIN ai_portfolio_actions a ON a.cycle_id=h.cycle_id
      WHERE h.environment=? AND h.uid=? AND h.revision=1 AND a.action='select' AND a.status IN ('settled','partially_filled')
      AND json_extract(a.receipt,'$.uid')=? AND json_extract(a.receipt,'$.orderId')=?`,
    args: [env.id, uid, uid, String(context.position.entry_order_id)]
  })).rows[0] : undefined;
  const entry = portfolioEntry ?? (uid && context.position ? await singleEntryCost(db, context.position, order.quantity) : undefined);
  let fee: number;
  let openingEvidence: ExecutionFill[] = [];
  let exitEvidence: ExecutionFill[] = [];
  if (entry) {
    if (portfolioEntry && portfolioEntry.status === "partially_filled") {
      const opening = (await db.execute({
        sql: "SELECT quantity,fee FROM trades WHERE position_uid=? AND order_id=? AND symbol=? AND side=? AND type='open'",
        args: [uid, String(context.position?.entry_order_id), intent.symbol, plan.side],
      })).rows;
      if (portfolioEntry.execution !== "gtx" || !Number.isFinite(portfolioEntry.requested) || !(Number(portfolioEntry.requested)>Number(entry.quantity)) ||
          opening.length !== 1 || !near(Number(opening[0].quantity),Number(entry.quantity)) ||
          !Number.isFinite(opening[0].fee) || Math.abs(Number(opening[0].fee)-Number(entry.fee))>1e-10 ||
          Number(context.position?.quantity)>Number(entry.quantity)+1e-9)
        throw Error("portfolio_partial_entry_unverified");
    }
    const fills = (await client.getExecutionFills(request.contract, {
      startTime: Date.parse(intent.created_at) - 60_000, endTime: Date.now() + 5000,
      expectedOrder: {id:order.id, quantity:order.quantity},
    })).filter(f => f.orderId === order.id);
    if (!Number.isFinite(entry.quantity) || !Number.isFinite(entry.fee) || !(Number(entry.quantity) + 1e-9 >= order.quantity) ||
        !fills.length || new Set(fills.map(f=>f.id)).size !== fills.length ||
        fills.some(f => !f.id || f.contract !== request.contract || (f.positionSide !== plan.side && f.positionSide !== "net") ||
          f.side !== (plan.side === "long" ? "sell" : "buy") || !Number.isFinite(f.fee) ||
          f.feeCurrency !== "USDT" || !Number.isFinite(f.quantity) || f.quantity <= 0) ||
        Math.abs(fills.reduce((sum,f)=>sum+f.quantity,0)-order.quantity) > 1e-9)
      throw Error("portfolio_exit_fills_unverified");
    // For pre-upgrade entries retrieve the exact opening order, never fabricate
    // fills from average prices. Entries without order-level proof remain trades-only.
    if (uid && context.position?.entry_order_id &&
        (await db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='quant_exchange_fills'")).rows.length) {
      const entryId = String(context.position.entry_order_id);
      const stored = (await db.execute({
        sql: "SELECT payload FROM quant_exchange_fills WHERE environment=? AND position_uid=? AND type='open' AND order_id=?",
        args: [env.id, uid, entryId],
      })).rows;
      let raw = stored.map(row => JSON.parse(String(row.payload)) as ExecutionFill);
      let startTime = raw.length ? Math.min(...raw.map(f => f.timestamp)) : 0;
      const endTime = Date.now() + 5000;
      if (!raw.length && (await db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='llm_resting_orders'")).rows.length) {
        const original = (await db.execute({
          sql: "SELECT created_at FROM llm_resting_orders WHERE environment=? AND contract=? AND side=? AND order_id=?",
          args: [env.id, request.contract, plan.side, entryId],
        })).rows[0];
        if (original) {
          startTime = Date.parse(String(original.created_at)) - 60000;
          raw = await client.getExecutionFills(request.contract, {
            startTime, endTime, expectedOrder: { id: entryId, quantity: Number(entry.quantity) },
          });
        }
      }
      if (startTime > 0) {
        const proof = proveOpeningFills(raw, {orderId: entryId, contract: request.contract,
          side: plan.side, startTime, endTime, filledSize: Number(entry.quantity)});
        if (Math.abs(proof.fee - Number(entry.fee)) > 1e-9) throw Error("开仓费用与委托凭据冲突");
        openingEvidence = proof.fills;
        exitEvidence = fills;
      }
    }
    fee = Number(entry.fee) * order.quantity / Number(entry.quantity) + fills.reduce((sum,f)=>sum+f.fee,0);
  } else {
    const rate = await getTakerFeeRate(client, request.contract);
    fee = calculateRoundTripFee({ entryPrice: plan.entryPrice, exitPrice: order.price,
      quantity: order.quantity, quantoMultiplier: plan.multiplier, takerRate: rate });
  }
  const pnl = (order.price - plan.entryPrice) * (plan.side === "long" ? 1 : -1) * order.quantity * plan.multiplier - fee;
  const tx = await db.transaction("write");
  try {
    const current = (await tx.execute({ sql: "SELECT status,order_id FROM quant_order_intents WHERE client_order_id=?", args: [intent.client_order_id] })).rows[0];
    if (current?.status !== "accounting" || current.order_id !== order.id) throw new Error("旧路径成交记账状态已变化");
    const beforeQuantity = uid ? Number(context.position?.quantity) : plan.quantity;
    if (!Number.isFinite(beforeQuantity) || beforeQuantity <= 0 || order.quantity > beforeQuantity && !near(order.quantity, beforeQuantity))
      throw new Error("旧路径减仓成交量超过实际本地归属");
    let remaining = Math.max(0, subtractOrderQuantity(beforeQuantity, order.quantity));
    if (uid) {
      const row = (await tx.execute({ sql: "SELECT symbol,side,quantity,unrealized_pnl FROM positions WHERE position_uid=?", args: [uid] })).rows[0];
      if (!row || row.symbol !== intent.symbol || row.side !== plan.side ||
          !near(Number(row.quantity), Number(context.position?.quantity)))
        throw new Error("旧路径成交对应的逻辑仓数量或方向已变化");
      if (remaining > 0) {
        await tx.execute({ sql: "UPDATE positions SET quantity=?,current_price=?,unrealized_pnl=? WHERE position_uid=?",
          args: [remaining, order.price, (Number(row.unrealized_pnl) || 0) * remaining / beforeQuantity, uid] });
      } else {
        await tx.execute({ sql: "DELETE FROM positions WHERE position_uid=?", args: [uid] });
      }
    } else {
      const matching = exchangePositions!.filter(position => position.contract === request.contract &&
        Number(position.size) !== 0 && getExchangePositionSide(position) === plan.side);
      if (matching.length > 1 || !near(matching.reduce((size, position) => size + Math.abs(Number(position.size)), 0), remaining))
        throw new Error("旧路径交易所仓位变化无法仅用本次成交解释");
      const synced = await syncPositionRecordFromExchange({ dbClient: { execute: query => tx.execute(typeof query === "string" ? query : { sql: query.sql, args: query.args as InValue[] | undefined }) },
        exchangeClient: client, exchange: env.exchange,
        exchangePositions, symbol: intent.symbol, fallbackPrice: order.price, fallbackLeverage: plan.leverage, fallbackSide: plan.side });
      remaining = synced.quantity;
    }
    const partialClosePercentage = remaining > 0
      ? plan.partialClosedPercent + (100 - plan.partialClosedPercent) * Math.min(1, order.quantity / beforeQuantity)
      : 100;
    if (remaining > 0) await tx.execute({
      sql: uid ? "UPDATE positions SET partial_close_percentage=? WHERE position_uid=?"
        : "UPDATE positions SET partial_close_percentage=? WHERE symbol=? AND side=?",
      args: uid ? [partialClosePercentage, uid] : [partialClosePercentage, intent.symbol, plan.side],
    });
    await tx.execute({
      sql: "INSERT INTO trades (order_id,symbol,position_uid,time_horizon,risk_profile,side,type,price,quantity,leverage,pnl,fee,timestamp,status) VALUES (?,?,?,?,?,?,'close',?,?,?,?,?,?,?)",
      args: [order.id, intent.symbol, uid, String(context.position?.time_horizon || "medium_term"),
        String(context.position?.risk_profile || "medium_term"), plan.side, order.price, order.quantity, plan.leverage, pnl, fee,
        getChinaTimeISO(), toTradeDbStatus(order.status, true)],
    });
    if (uid && entry && exitEvidence.length) {
      if ((await readExecutionEnvironmentBinding(tx))?.id !== env.id)
        throw Error("平仓成交环境与执行账本不一致");
      const profile = String(context.position?.risk_profile || "medium_term");
      for (const f of openingEvidence)
        await recordOwnedExecution(tx, env.id, uid, profile, f, "open", null);
      for (const f of exitEvidence) {
        const gross = f.realizedPnl ?? (f.price - plan.entryPrice) *
          (plan.side === "long" ? 1 : -1) * f.quantity * plan.multiplier;
        const net = gross - f.fee - Number(entry.fee) * f.quantity / Number(entry.quantity);
        await recordOwnedExecution(tx, env.id, uid, profile, f, "close", net);
      }
    }
    await stampCloseTradeAttribution(tx, {
      orderId: order.id,
      positionUid: uid,
      orderSource: context.position?.source,
      openedStrategy: context.position?.opened_strategy,
    });
    await settleTp1Stop(tx, context.exitContext, uid || undefined, remaining);
    await tx.execute({ sql: "UPDATE quant_order_intents SET status='completed',updated_at=?,last_error=NULL WHERE client_order_id=?",
      args: [new Date().toISOString(), intent.client_order_id] });
    await tx.commit();
    return { remaining, partialClosePercentage, price: order.price, pnl, fee, actualFees: Boolean(entry) };
  } finally {
    tx.close();
  }
}
