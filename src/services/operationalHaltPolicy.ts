import type { Client } from "@libsql/client";
import type { AccountHalt } from "./accountSafety";
import { quantEnvironment } from "../quant/environment";
import { getRuntimeStringUncached } from "../utils/runtimeConfig";
import { createHash } from "node:crypto";

export async function isReconciledHaltRecoveryEnabled(db: Pick<Client, "execute">): Promise<boolean> {
  return await getRuntimeStringUncached("AUTO_RECOVER_RECONCILED_HALT", "true", db) === "true";
}

export function operationalHaltTarget(reason: string) {
  const opening = /^unknown_open_order:([A-Z0-9]+):(q[a-f0-9]{24})$/.exec(reason);
  if (opening) return {symbol:opening[1],clientOrderId:opening[2],action:"open" as const};
  const order = /^(add_accounting_failed|unknown_add_order|close_accounting_failed|unknown_close_order):([A-Z0-9]+):(q[a-f0-9]{24})$/.exec(reason);
  if (order) return {symbol:order[2],clientOrderId:order[3]};
  const reconciliation = /^(quant_reconciliation|quant_order_recovery|position_cycle_reconciliation|position_pool_reconciliation):([A-Z0-9]+):.+/.exec(reason);
  return reconciliation ? {symbol:reconciliation[2],clientOrderId:undefined} : null;
}
export function canRecoverOperationalHalt(halt: AccountHalt) {
  return halt.recoveryVersion === 1 && !halt.autoRecoveryBlocked && !halt.closeRequired && !!operationalHaltTarget(halt.reason);
}

/** A completed recovery after the incident plus immutable execution evidence is required. */
export async function operationalRecoveryProof(db: Pick<Client,"execute">, halt: AccountHalt): Promise<string> {
  const reasons=halt.recoveryReasons || [halt.reason];
  if (!Array.isArray(reasons) || !reasons.length || !reasons.includes(halt.reason) || reasons.length>16)
    throw new Error("技术性熔断原因记录不完整");
  const proofs=[];
  for (const reason of reasons) proofs.push(await recoveryProofForReason(db,{...halt,reason}));
  return JSON.stringify(proofs);
}
async function recoveryProofForReason(db: Pick<Client,"execute">, halt: AccountHalt): Promise<string> {
  const target=operationalHaltTarget(halt.reason);
  if (!target || !canRecoverOperationalHalt(halt)) throw new Error("此熔断不支持已对账自动恢复");
  const environment=quantEnvironment();
  if (target.action === "open" && target.clientOrderId)
    return openingRecoveryProof(db, halt, {symbol:target.symbol,clientOrderId:target.clientOrderId}, environment);
  const orders=(await db.execute({sql:`SELECT client_order_id,order_id,action,status,environment,execution,updated_at,context_json,request_json FROM quant_order_intents
    WHERE environment=? AND symbol=? ORDER BY client_order_id`,args:[environment.id,target.symbol]})).rows;
  const exact = target.clientOrderId && orders.find(row => row.client_order_id === target.clientOrderId);
  if (exact && JSON.parse(String(exact.context_json)).legacyClose)
    return legacyCloseRecoveryProof(db, halt, {symbol: target.symbol, clientOrderId: String(exact.client_order_id)}, exact);
  const completed=orders.filter(row=>row.status==="completed" && row.execution===environment.network &&
    (!target.clientOrderId || row.client_order_id===target.clientOrderId) &&
    Date.parse(String(row.updated_at))>=Date.parse(halt.triggeredAt));
  if (!completed.length) {
    const nativeCloseClientId = target.clientOrderId ?? operationalHaltTarget(halt.recoveryReasons?.[0] ?? "")?.clientOrderId;
    if (environment.exchange === "binance" && nativeCloseClientId &&
        (halt.reason === `unknown_close_order:${target.symbol}:${nativeCloseClientId}` || halt.reason.startsWith(`quant_order_recovery:${target.symbol}:`))) {
      const order = orders.find(row => row.client_order_id === nativeCloseClientId);
      if (order?.status === "unfilled" && order.order_id === null && order.action === "close" && order.execution === environment.network)
        return binanceNativeCloseProof(db, halt, target.symbol, nativeCloseClientId, environment.id, String(order.updated_at));
    }
    throw new Error("尚无熔断后完成的订单恢复记录");
  }
  const fills=(await db.execute({sql:"SELECT * FROM quant_exchange_fills WHERE environment=? AND contract=? ORDER BY fill_id",
    args:[environment.id,`${target.symbol}_USDT`]})).rows;
  if (!completed.every(order=>fills.some(fill=>fill.order_id===order.order_id && fill.type===order.action)))
    throw new Error("已完成订单缺少成交账本，不能自动恢复");
  const trades=(await db.execute({sql:"SELECT * FROM trades WHERE symbol=? ORDER BY id",args:[target.symbol]})).rows;
  for (const order of completed) if (!trades.some(trade=>trade.order_id===order.order_id && trade.type===order.action && trade.status==="filled"))
    throw new Error("订单恢复缺少已入账交易，不能自动恢复");
  return JSON.stringify({orders,fills,trades});
}

async function legacyCloseRecoveryProof(db: Pick<Client, "execute">, halt: AccountHalt,
  target: { symbol: string; clientOrderId: string }, order: Record<string, unknown>) {
  const request = JSON.parse(String(order.request_json));
  const side = JSON.parse(String(order.context_json)).legacyClose.side;
  if (order.action !== "close" || !["completed", "unfilled"].includes(String(order.status)) ||
      !order.order_id || !["long","short"].includes(side) || request.reduceOnly !== true ||
      request.contract !== target.symbol + "_USDT" || request.clientOrderId !== target.clientOrderId ||
      Math.sign(request.size) !== (side === "long" ? -1 : 1) ||
      !(Date.parse(String(order.updated_at)) >= Date.parse(halt.triggeredAt)))
    throw new Error("旧路径减仓尚无与本次熔断匹配的终态");
  const { rows: observations } = await db.execute({
    sql: "SELECT id,payload FROM quant_order_observations WHERE client_order_id=? ORDER BY id", args: [target.clientOrderId],
  });
  const decoded = observations.map(row => {
    const proof = JSON.parse(String(row.payload));
    if (row.id !== createHash("sha256").update(JSON.stringify(proof)).digest("hex") ||
        proof.protocol !== 1 || proof.clientOrderId !== target.clientOrderId || proof.orderId !== order.order_id ||
        proof.environment !== order.environment || proof.contract !== request.contract ||
        !Number.isFinite(proof.size) || Math.abs(proof.size - request.size) > Math.abs(request.size) * 1e-8 ||
        !Number.isFinite(proof.filledSize) || proof.filledSize < 0 || proof.filledSize > Math.abs(request.size))
      throw new Error("旧路径减仓回报的身份或数量不可核验");
    return proof;
  });
  const terminals = decoded.filter(proof => proof.isTerminal === true);
  const final = terminals[0];
  if (terminals.length !== 1 || decoded.some(proof => proof.filledSize > final.filledSize))
    throw new Error("旧路径减仓缺少一致的终态回报");
  const { rows: trades } = await db.execute({
    sql: "SELECT * FROM trades WHERE symbol=? AND order_id=? AND type='close' ORDER BY id",
    args: [target.symbol, String(order.order_id)],
  });
  if (order.status === "unfilled") {
    if (final.filledSize !== 0 || trades.length) throw new Error("旧路径零成交与本地流水冲突");
  } else if (!(final.filledSize > 0) || trades.length !== 1 || trades[0].side !== side || trades[0].status !== "filled" ||
      !(Math.abs(Number(trades[0].quantity) - final.filledSize) <= final.filledSize * 1e-8))
    throw new Error("旧路径减仓回报与事务结算的数量不一致");
  return JSON.stringify({ order, observations, trades });
}

async function binanceNativeCloseProof(db: Pick<Client,"execute">, halt: AccountHalt, symbol: string, clientOrderId: string, environment: string, updatedAt: string) {
  const {rows:[event]} = await db.execute({sql:"SELECT payload,created_at FROM quant_events WHERE id=? AND symbol=? AND status='reconciled'",
    args:[`recovery:native-close:${clientOrderId}`,symbol]});
  const proof = event && JSON.parse(String(event.payload));
  if (!proof || proof.protocol !== 1 || proof.kind !== "binance_native_close_race" || proof.environment !== environment ||
      proof.clientOrderId !== clientOrderId || proof.haltTriggeredAt !== halt.triggeredAt || proof.checkedAt !== updatedAt ||
      event.created_at !== updatedAt || !(Date.parse(updatedAt) >= Date.parse(halt.triggeredAt)) || proof.missingLookups !== 2 ||
      proof.openOrders !== 0 || proof.conditionalOrders !== 0 || proof.exchangePositionSize !== 0 ||
      typeof proof.positionUid !== "string" || !proof.positionUid || typeof proof.nativeOrderId !== "string" || !proof.nativeOrderId ||
      typeof proof.nativeAlgoId !== "string" || !proof.nativeAlgoId || typeof proof.nativeClientOrderId !== "string" ||
      !proof.nativeClientOrderId || proof.nativeClientOrderId === clientOrderId || !Array.isArray(proof.fillIds) || !proof.fillIds.length ||
      !Number.isFinite(proof.quantity) || proof.quantity <= 0)
    throw new Error("币安原生止损竞态缺少与本次熔断对应的结算凭据");
  const contract = `${symbol}_USDT`;
  const {rows:stops} = await db.execute({sql:`SELECT client_id,order_id,side FROM native_protection_intents
    WHERE environment=? AND contract=? AND client_id=? AND order_id=?`,args:[environment,contract,proof.nativeClientOrderId,proof.nativeAlgoId]});
  const {rows:fills} = await db.execute({sql:`SELECT fill_id,payload FROM quant_exchange_fills
    WHERE environment=? AND contract=? AND position_uid=? AND order_id=? AND type='close' ORDER BY fill_id`,args:[environment,contract,proof.positionUid,proof.nativeOrderId]});
  const {rows:trades} = await db.execute({sql:`SELECT * FROM trades
    WHERE symbol=? AND position_uid=? AND order_id=? AND type='close' AND status='filled'`,args:[symbol,proof.positionUid,proof.nativeOrderId]});
  const near = (quantity: number) => Math.abs(quantity - proof.quantity) <= proof.quantity * 1e-8;
  const quantities = fills.map(fill => JSON.parse(String(fill.payload)).quantity);
  if (stops.length !== 1 || trades.length !== 1 || trades[0].side !== stops[0].side || !near(Number(trades[0].quantity)) ||
      JSON.stringify(fills.map(fill=>fill.fill_id)) !== JSON.stringify([...proof.fillIds].sort()) ||
      !quantities.every(value => Number.isFinite(value) && value > 0) || !near(quantities.reduce((sum, value) => sum + value, 0)))
    throw new Error("币安原生止损竞态与已入账成交不一致，保留熔断");
  return JSON.stringify({event,stops,fills,trades});
}

async function openingRecoveryProof(db: Pick<Client,"execute">, halt: AccountHalt,
  target: {symbol:string;clientOrderId:string}, environment: ReturnType<typeof quantEnvironment>) {
  const contract = `${target.symbol}_USDT`;
  const {rows: orders} = await db.execute({sql:`SELECT client_order_id,order_id,action,status,environment,execution,symbol,updated_at
    FROM quant_order_intents WHERE client_order_id=?`,args:[target.clientOrderId]});
  const order = orders[0];
  if (orders.length !== 1 || order.symbol !== target.symbol || order.environment !== environment.id ||
      order.execution !== environment.network || order.action !== "open" || typeof order.order_id !== "string" || !order.order_id ||
      !["completed","unfilled"].includes(String(order.status)) || !(Date.parse(String(order.updated_at)) >= Date.parse(halt.triggeredAt)))
    throw new Error("本次未知开仓尚无同账户、同委托的终态恢复记录");

  const {rows: observations} = await db.execute({sql:`SELECT id,payload FROM quant_order_observations WHERE client_order_id=? ORDER BY id`,
    args:[target.clientOrderId]});
  const observed = observations.map(row => {
    const proof = JSON.parse(String(row.payload));
    if (row.id !== createHash("sha256").update(JSON.stringify(proof)).digest("hex") ||
        proof.protocol !== 1 || proof.clientOrderId !== target.clientOrderId || proof.environment !== environment.id ||
        proof.orderId !== order.order_id || proof.contract !== contract || typeof proof.isTerminal !== "boolean" ||
        !Number.isFinite(proof.size) || proof.size === 0 || !Number.isFinite(proof.filledSize) ||
        proof.filledSize < 0 || proof.filledSize > Math.abs(proof.size))
      throw new Error("未知开仓的交易所回执身份或成交数量不可核验");
    return proof;
  });
  const terminal = observed.filter(proof => proof.isTerminal);
  const final = terminal[0];
  if (terminal.length !== 1 || observed.some(proof => proof.size !== final.size || proof.filledSize > final.filledSize))
    throw new Error("未知开仓缺少一致的交易所终态回执");

  const {rows: fills} = await db.execute({sql:`SELECT * FROM quant_exchange_fills WHERE environment=? AND contract=? AND order_id=? ORDER BY fill_id`,
    args:[environment.id,contract,order.order_id]});
  const {rows: trades} = await db.execute({sql:`SELECT * FROM trades WHERE symbol=? AND order_id=? ORDER BY id`,
    args:[target.symbol,order.order_id]});
  if (order.status === "unfilled") {
    if (final.filledSize !== 0 || fills.length || trades.some(trade => Number(trade.quantity) !== 0))
      throw new Error("未知开仓的零成交回执与本地账本冲突");
  } else {
    const quantities = fills.map(fill => fill.type === "open" ? JSON.parse(String(fill.payload)).quantity : NaN);
    const filledTrades = trades.filter(trade => trade.type === "open" && trade.status === "filled");
    const matches = (quantity:number) => Math.abs(quantity - final.filledSize) <= final.filledSize * 1e-8;
    if (!(final.filledSize > 0) || !quantities.every(value => Number.isFinite(value) && value > 0) ||
        !matches(quantities.reduce((sum,quantity) => sum+quantity,0)) ||
        filledTrades.length !== 1 || !matches(Number(filledTrades[0].quantity)))
      throw new Error("未知开仓的成交回执与已入账数量不一致");
  }
  return JSON.stringify({order,observations,fills,trades});
}
