import { inspectExternalPoolClose } from "./externalCloseObservation";
import { createHash } from "node:crypto";
import type { Client, Row } from "@libsql/client";
import type { ExecutionFill } from "../services/executionFills";
import { assertPoolMembersUnchanged, checkedPoolFills, newPoolFills, poolFillDigest, poolFillGross, poolNear,
  provePositionPoolClose, validatePositionPoolPlan, type PoolClient, type PositionPoolClosePlan } from "./positionPoolProof";
import { settlePositionPoolClose } from "./positionPoolSettlement";
import { pendingQuantOrders, updateQuantOrder, type QuantOrderIntent, type QuantOrderContext } from "./orderJournal";
import { recordQuantOrderObservation } from "./orderObservation";
import { findPositionCycleOwner } from "../scanner/utils/positionCycleOwnership";
import { poolMemberEntryFee, advancePoolMember } from "./poolMemberLedger";

/** Advance an immutable, settled pool snapshot to its sole surviving member.
 * This proves ownership from the last known settlement, not from an exchange balance alone. */
async function soleMemberPlan(db: Client, client: PoolClient, position: Row) {
  const history = (await db.execute({ sql: `SELECT * FROM quant_order_intents WHERE symbol=? AND action='close'
    AND status='completed' AND json_extract(context_json,'$.positionPool') IS NOT NULL ORDER BY rowid DESC`, args: [position.symbol] })).rows;
  const anchor = history.find(row => {
    const plan: PositionPoolClosePlan = JSON.parse(String(row.context_json)).positionPool;
    return plan.side === position.side && plan.members.some(member => member.positionUid === position.position_uid);
  }) as unknown as QuantOrderIntent | undefined;
  if (!anchor?.order_id || !client.getExecutionFills) throw new Error("缺少最后一次已结算合并仓凭据");
  const original: PositionPoolClosePlan = JSON.parse(anchor.context_json).positionPool;
  validatePositionPoolPlan(original);
  if (anchor.environment !== original.environment.id || anchor.execution !== original.environment.network)
    throw new Error("合并仓历史委托账户不一致");
  const target = original.members.find(member => member.positionUid === original.targetPositionUid)!;
  const fills = checkedPoolFills(await client.getExecutionFills(`${original.symbol}_USDT`,
    { startTime: original.startTime, endTime: Date.now() }), original.symbol, original.side, original.startTime, Date.now());
  const added = newPoolFills(original, fills);
  const settled = (await db.execute({ sql: "SELECT * FROM quant_exchange_fills WHERE environment=? AND contract=? AND order_id=? AND type='close'",
    args: [original.environment.id, `${original.symbol}_USDT`, anchor.order_id] })).rows;
  const exits = settled.map(row => JSON.parse(String(row.payload)) as ExecutionFill);
  if (!exits.length || exits.some((fill, i) => fill.orderId !== anchor.order_id || fill.side !== (original.side === "long" ? "sell" : "buy") ||
      settled[i].position_uid !== target.positionUid || settled[i].fill_id !== fill.id ||
      settled[i].timestamp !== fill.timestamp || settled[i].risk_profile !== target.riskProfile ||
      !added.some(actual => actual.id === fill.id && poolFillDigest(actual) === poolFillDigest(fill)) ||
      !poolNear(Number(settled[i].pnl), poolFillGross(fill, original)-fill.fee-poolMemberEntryFee(target,fill.quantity))))
    throw new Error("最后一次合并仓结算的逐笔凭据不一致");
  const quantity = exits.reduce((sum, fill) => sum+fill.quantity, 0);
  const fee = exits.reduce((sum, fill) => sum+fill.fee, 0)+poolMemberEntryFee(target,quantity);
  const pnl = exits.reduce((sum, fill) => sum+poolFillGross(fill, original), 0)-fee;
  const price = exits.reduce((sum, fill) => sum+fill.quantity*fill.price, 0)/quantity;
  const stamp = Math.max(...exits.map(fill => fill.timestamp));
  const trades = (await db.execute({ sql: "SELECT * FROM trades WHERE symbol=? AND order_id=? AND type='close'", args: [original.symbol, anchor.order_id] })).rows;
  const trade = trades[0];
  if (quantity > target.quantity+1e-10 || trades.length !== 1 || trade.position_uid !== target.positionUid || trade.side !== original.side ||
      trade.status !== "filled" || trade.risk_profile !== target.riskProfile || trade.time_horizon !== target.timeHorizon ||
      trade.timestamp !== new Date(stamp).toISOString() || !poolNear(Number(trade.quantity), quantity) || !poolNear(Number(trade.price), price) ||
      !poolNear(Number(trade.fee), fee) || !poolNear(Number(trade.pnl), pnl)) throw new Error("最后一次合并仓交易结算不一致");
  const logicalPnl=(original.side==="long"?price-target.entryPrice:target.entryPrice-price)*quantity*original.multiplier-fee;
  const members = original.members.map(member => member.positionUid === target.positionUid ? advancePoolMember(member,quantity,anchor.order_id!,logicalPnl) : member)
    .filter(member => member.quantity > 0);
  if (members.length !== 1 || members[0].positionUid !== position.position_uid) throw new Error("外部减仓前仍有多个逻辑仓，不能推定归属");
  const plan: PositionPoolClosePlan = { ...original, targetPositionUid: String(position.position_uid), members,
    observedAt: Math.max(original.observedAt, stamp), exchangeQuantity: members[0].quantity,
    baselineFills: [...original.baselineFills, ...exits.map(fill => ({ id: fill.id, hash: poolFillDigest(fill) }))] };
  validatePositionPoolPlan(plan);
  const locals = (await db.execute({ sql: "SELECT * FROM positions WHERE symbol=? AND side=? AND ABS(CAST(quantity AS REAL))>0", args: [plan.symbol, plan.side] })).rows;
  assertPoolMembersUnchanged(plan, locals);
  const unknown = newPoolFills(plan, fills);
  if (!unknown.length || new Set(unknown.map(fill => fill.orderId)).size !== 1 || unknown.some(fill => fill.timestamp <= stamp))
    throw new Error("外部成交缺失、跨多个订单或早于唯一归属边界");
  return { plan, parentIntentId: anchor.client_order_id, orderId: unknown[0].orderId,
    quantity: unknown.reduce((sum, fill) => sum+fill.quantity, 0) };
}

/** No order submission or cancellation. Ambiguous pools remain unresolved. Caller holds symbol lock. */
export async function settleSolePoolExternalClose(db: Client, client: PoolClient & { getOrder?: (id: string, contract: string) => Promise<any> },
  locals: Row[], exchangeSize: number) {
  if (locals.length !== 1 || !client.getOrder) throw new Error("外部合并平仓归属不唯一或缺少订单查询");
  if ((await pendingQuantOrders(db, String(locals[0].symbol))).length) throw new Error("同币种仍有待核对委托");
  const { plan, parentIntentId, orderId, quantity } = await soleMemberPlan(db, client, locals[0]);
  if (!poolNear(plan.exchangeQuantity-quantity, exchangeSize)) throw new Error("外部成交量与剩余仓位不一致");
  // Validate all actual fills and the fresh exchange state before recording an accounting-only intent.
  await provePositionPoolClose(client, plan, orderId, quantity);
  const order = await client.getOrder(orderId, `${plan.symbol}_USDT`);
  const { request, observed, receipt } = inspectExternalPoolClose(order, plan, orderId, quantity);
  const owner = await findPositionCycleOwner(db, locals[0], undefined, false);
  const context: QuantOrderContext = { position: { ...locals[0] }, positionPool: plan,
    positionCycleCandidateId: owner ? String(owner.candidate.id) : undefined,
    externalObservedOrder: { parentIntentId, orderId, receipt }, exitContext: { source: "external_reconciliation", reason: "observed_external_close" } };
  const id = `q${createHash("sha256").update(JSON.stringify([plan.environment.id, plan.symbol, orderId, "external_pool"])).digest("hex").slice(0,24)}`;
  const now = new Date().toISOString();
  const intent: QuantOrderIntent = { client_order_id: id, environment: plan.environment.id, execution: plan.environment.network, symbol: plan.symbol,
    action: "close", order_id: orderId, status: "accounting", request_json: JSON.stringify(request), context_json: JSON.stringify(context),
    created_at: now, updated_at: now, last_error: null };
  const tx = await db.transaction("write");
  try {
    if ((await tx.execute({ sql: "SELECT 1 FROM quant_order_intents WHERE symbol=? AND (order_id=? OR status NOT IN ('completed','unfilled','aborted')) LIMIT 1",
      args: [plan.symbol, orderId] })).rows.length) throw new Error("外部订单已有归属或核对期间新增委托");
    assertPoolMembersUnchanged(plan, (await tx.execute({ sql: "SELECT * FROM positions WHERE symbol=? AND side=? AND ABS(CAST(quantity AS REAL))>0", args: [plan.symbol, plan.side] })).rows);
    await tx.execute({ sql: `INSERT INTO quant_order_intents(client_order_id,environment,execution,symbol,action,order_id,status,request_json,context_json,created_at,updated_at)
      VALUES(?,?,?,?,'close',?,'accounting',?,?,?,?)`, args: [id, intent.environment, intent.execution, plan.symbol, orderId, intent.request_json, intent.context_json, now, now] });
    await recordQuantOrderObservation(tx as unknown as Client, intent, observed);
    await tx.commit();
  } finally { tx.close(); }
  const result = await settlePositionPoolClose(db, client, intent, orderId, quantity);
  await updateQuantOrder(db, id, "completed", orderId);
  return result;
}
