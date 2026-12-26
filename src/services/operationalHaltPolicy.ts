import type { Client } from "@libsql/client";
import type { AccountHalt } from "./accountSafety";
import { quantEnvironment } from "../quant/environment";
import { proveOpeningFills } from "../quant/openFillProof";
import { effectiveLocalStopPrice } from "../quant/softStop";
import type { IExchangeClient } from "./exchangeClient";
import { assertPoolMembersUnchanged, checkedPoolFills, newPoolFills, poolNear, poolPositions } from "../quant/positionPoolProof";
import { getRuntimeStringUncached } from "../utils/runtimeConfig";
import { createHash } from "node:crypto";

export async function isReconciledHaltRecoveryEnabled(db: Pick<Client, "execute">): Promise<boolean> {
  return await getRuntimeStringUncached("AUTO_RECOVER_RECONCILED_HALT", "true", db) === "true";
}

export function operationalHaltTarget(reason: string) {
  const opening = /^unknown_open_order:([A-Z0-9]+):(q[a-f0-9]{24})$/.exec(reason);
  if (opening) return {symbol:opening[1],clientOrderId:opening[2],action:"open" as const};
  const order = /^(add_accounting_failed|unknown_add_order|portfolio_add|close_accounting_failed|unknown_close_order):([A-Z0-9]+):(q[a-f0-9]{24})$/.exec(reason);
  if (order) return {symbol:order[2],clientOrderId:order[3]};
  const reconciliation = /^(quant_reconciliation|quant_order_recovery|position_cycle_reconciliation|position_pool_reconciliation):([A-Z0-9]+):.+/.exec(reason);
  if (reconciliation) return {symbol:reconciliation[2],clientOrderId:undefined};
  const portfolioUncertain = /^portfolio_uncertain:(pf[a-f0-9]{28})$/.exec(reason);
  if (portfolioUncertain) return {symbol:undefined,clientOrderId:portfolioUncertain[1],action:"portfolio_uncertain" as const};
  const portfolioExit = /^portfolio_exit:([A-Za-z0-9:_-]{4,128})$/.exec(reason);
  if (portfolioExit) return {symbol:undefined,clientOrderId:portfolioExit[1],action:"portfolio_exit" as const};
  const portfolioStop = /^portfolio_stop:([A-Za-z0-9:_-]{4,128})$/.exec(reason);
  if (portfolioStop) return {symbol:undefined,clientOrderId:portfolioStop[1],action:"portfolio_stop" as const};
  return null;
}
export function canRecoverOperationalHalt(halt: AccountHalt) {
  return halt.recoveryVersion === 1 && !halt.autoRecoveryBlocked && !halt.closeRequired && !!operationalHaltTarget(halt.reason);
}

/** A completed recovery after the incident plus immutable execution evidence is required. */
export async function operationalRecoveryProof(db: Pick<Client,"execute">, halt: AccountHalt,
    client?: Partial<Pick<IExchangeClient,"getExecutionFills">>): Promise<string> {
  await assertRecoveryBinding(db);
  const reasons=halt.recoveryReasons || [halt.reason];
  if (!Array.isArray(reasons) || !reasons.length || !reasons.includes(halt.reason) || reasons.length>16)
    throw new Error("技术性熔断原因记录不完整");
  const proofs=[];
  for (const reason of reasons) proofs.push(await recoveryProofForReason(db,{...halt,reason},client));
  return JSON.stringify(proofs);
}
export async function assertRecoveryBinding(db: Pick<Client,"execute">) {
  const environment = quantEnvironment();
  const bindings = await db.execute("SELECT value FROM system_config WHERE key IN ('quant:execution_environment','safety:execution_environment')");
  for (const row of bindings.rows) {
    const stored = JSON.parse(String(row.value));
    if (stored?.id !== environment.id || stored.exchange !== environment.exchange ||
        stored.network !== environment.network || stored.account !== environment.account)
      throw Error("当前账户与执行库绑定不一致，禁止自动解除熔断");
  }
}
async function recoveryProofForReason(db: Pick<Client,"execute">, halt: AccountHalt,
    client?: Partial<Pick<IExchangeClient,"getExecutionFills">>): Promise<string> {
  const target=operationalHaltTarget(halt.reason);
  if (!target || !canRecoverOperationalHalt(halt)) throw new Error("此熔断不支持已对账自动恢复");
  const environment=quantEnvironment();
  if (target.action === "portfolio_uncertain" && target.clientOrderId)
    return portfolioUncertainRecoveryProof(db, halt, target.clientOrderId, environment.id);
  if (target.action === "portfolio_exit" && target.clientOrderId)
    return portfolioExitRecoveryProof(db, halt, target.clientOrderId);
  if (target.action === "portfolio_stop" && target.clientOrderId)
    return portfolioStopRecoveryProof(db, halt, target.clientOrderId);
  if (target.action === "open" && target.clientOrderId && target.symbol)
    return JSON.stringify(await openingLedger(db, {symbol:target.symbol,clientOrderId:target.clientOrderId}, environment, Date.parse(halt.triggeredAt)));
  if (!target.symbol) throw new Error("此熔断缺少目标标的");
  const orders=(await db.execute({sql:`SELECT client_order_id,order_id,action,status,environment,execution,updated_at,context_json,request_json FROM quant_order_intents
    WHERE environment=? AND symbol=? ORDER BY client_order_id`,args:[environment.id,target.symbol]})).rows;
  const exact = target.clientOrderId && orders.find(row => row.client_order_id === target.clientOrderId);
  if (target.clientOrderId && /^(portfolio_add|unknown_add_order|add_accounting_failed):/.test(halt.reason)) {
    const identity = {symbol:target.symbol,clientOrderId:target.clientOrderId};
    const portfolio = exact && JSON.parse(String(exact.context_json)).positionAddition?.reason === "portfolio_add";
    if (halt.reason.startsWith("portfolio_add:") || (portfolio && exact && exact.status !== "unfilled"))
      return portfolioAdditionProof(db, halt, identity, environment);
    const proof = await additionLedger(db,identity,environment,Date.parse(halt.triggeredAt));
    if (proof.ledger.order.status === "unfilled") {
      if (!halt.reason.startsWith("unknown_add_order:")) throw Error("加仓入账故障不能凭零成交解除");
      if (portfolio) {
        const {rows} = await db.execute({sql:`SELECT a.*,c.environment FROM ai_portfolio_actions a
          JOIN ai_portfolio_cycles c ON c.id=a.cycle_id WHERE a.intent_id=?`,args:[identity.clientOrderId]});
        const action = rows[0];
        if (rows.length !== 1 || action.environment !== environment.id || action.action !== "add" ||
            action.target !== "position:"+proof.position.position_uid || action.status !== "rejected" ||
            !validZeroAdditionReceipt(JSON.parse(String(action.receipt)),identity.clientOrderId,proof.ledger.final.orderId,{
              since:Math.max(Date.parse(halt.triggeredAt),Date.parse(String(proof.ledger.order.updated_at))),
              updated:Number(action.updated),
            }))
          throw Error("组合加仓缺少本次零成交保护复核回执");
        Object.assign(proof,{action});
      }
      // Only the first pass performs exchange reads. The commit transaction
      // rechecks the same frozen pool, terminal observation and local ledger.
      if (client) await verifyAdditionFills(client,proof);
    }
    return JSON.stringify(proof);
  }
  if (exact && !(exact.status==='unfilled' && exact.order_id===null) && JSON.parse(String(exact.context_json)).legacyClose)
    return legacyCloseRecoveryProof(db, halt, {symbol: target.symbol, clientOrderId: String(exact.client_order_id)}, exact);
  const completed=orders.filter(row=>row.status==="completed" && row.execution===environment.network &&
    (!target.clientOrderId || row.client_order_id===target.clientOrderId) &&
    Date.parse(String(row.updated_at))>=Date.parse(halt.triggeredAt));
  if (!completed.length) {
    const nativeCloseClientId = target.clientOrderId ?? operationalHaltTarget(halt.recoveryReasons?.[0] ?? "")?.clientOrderId;
    if (nativeCloseClientId &&
        (halt.reason === `unknown_close_order:${target.symbol}:${nativeCloseClientId}` || halt.reason.startsWith(`quant_order_recovery:${target.symbol}:`))) {
      const order = orders.find(row => row.client_order_id === nativeCloseClientId);
      if (order?.status === "unfilled" && order.order_id === null && order.action === "close" && order.execution === environment.network)
        return nativeCloseProof(db, halt, target.symbol, nativeCloseClientId, environment.id, String(order.updated_at));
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

async function nativeCloseProof(db: Pick<Client,"execute">, halt: AccountHalt, symbol: string, clientOrderId: string, environment: string, updatedAt: string) {
  const {rows:[event]} = await db.execute({sql:"SELECT payload,created_at FROM quant_events WHERE id=? AND symbol=? AND status='reconciled'",
    args:[`recovery:native-close:${clientOrderId}`,symbol]});
  const proof = event && JSON.parse(String(event.payload));
  if (!proof || proof.protocol !== 1 || proof.kind !== `${environment.split(":")[0]}_native_close_race` || proof.environment !== environment ||
      proof.clientOrderId !== clientOrderId || proof.haltTriggeredAt !== halt.triggeredAt || proof.checkedAt !== updatedAt ||
      event.created_at !== updatedAt || !(Date.parse(updatedAt) >= Date.parse(halt.triggeredAt)) || proof.missingLookups !== 2 ||
      proof.openOrders !== 0 || proof.conditionalOrders !== 0 || proof.exchangePositionSize !== 0 ||
      typeof proof.positionUid !== "string" || !proof.positionUid || typeof proof.nativeOrderId !== "string" || !proof.nativeOrderId ||
      typeof proof.nativeAlgoId !== "string" || !proof.nativeAlgoId || typeof proof.nativeClientOrderId !== "string" ||
      !proof.nativeClientOrderId || proof.nativeClientOrderId === clientOrderId || !Array.isArray(proof.fillIds) || !proof.fillIds.length ||
      !Number.isFinite(proof.quantity) || proof.quantity <= 0)
    throw new Error("原生退出竞态缺少与本次熔断对应的结算凭据");
  const contract = `${symbol}_USDT`;
  const {rows:stops} = await db.execute({sql:`SELECT client_id,order_id,side FROM native_protection_intents
    WHERE environment=? AND contract=? AND client_id=? AND order_id=?`,args:[environment,contract,proof.nativeClientOrderId,proof.nativeAlgoId]});
  const tp=proof.nativeSource==="native_take_profit";
  const side=tp?proof.side:stops[0]?.side;
  if(tp || !environment.startsWith("binance:")){
    const stop=proof.protection;
    const gate=environment.startsWith("gate:");
    const child=gate?stop?.gateChild:stop?.execution;
    const sizedTp=tp && environment.startsWith("okx:") && child?.quantity!=null && Math.abs(child.quantity-proof.quantity)<=proof.quantity*1e-9;
    if(!(tp?stop?.takeProfitMarket:stop?.stopMarket) || !stop.markPrice || (!stop.closeAll && !sizedTp) ||
       !stop.reduceOnly || stop.active!==false || stop.id!==proof.nativeAlgoId || stop.contract!==contract ||
       stop.side!==side || child?.orderId!==proof.nativeOrderId || child.clientOrderId!==proof.nativeClientOrderId ||
       (!gate && Math.abs(child.quantity-proof.quantity)>proof.quantity*1e-9))
      throw Error("原生保护子订单凭据不完整");
  }
  if(stops.length!==(tp?0:1)) throw Error("原生保护委托凭据不唯一");
  const {rows:fills} = await db.execute({sql:`SELECT fill_id,payload,position_uid FROM quant_exchange_fills
    WHERE environment=? AND contract=? AND order_id=? AND type='close' ORDER BY fill_id`,args:[environment,contract,proof.nativeOrderId]});
  const {rows:trades} = await db.execute({sql:`SELECT * FROM trades
    WHERE symbol=? AND order_id=? AND type='close' AND status='filled' ORDER BY position_uid`,args:[symbol,proof.nativeOrderId]});
  const near = (quantity: number) => Math.abs(quantity - proof.quantity) <= proof.quantity * 1e-8;
  const allocations=proof.pool?(await db.execute({sql:`SELECT a.fill_id,a.position_uid,a.quantity FROM quant_pool_fill_allocations a
    JOIN quant_exchange_fills f USING(environment,contract,fill_id) WHERE f.environment=? AND f.contract=? AND f.order_id=?
    ORDER BY a.fill_id,a.position_uid`,args:[environment,contract,proof.nativeOrderId]})).rows:[];
  if(proof.pool){
    if(fills.some(f=>!String(f.position_uid).startsWith("pool:") ||
        Math.abs(allocations.filter(a=>a.fill_id===f.fill_id).reduce((n,a)=>n+Number(a.quantity),0)-JSON.parse(String(f.payload)).quantity)>1e-8) ||
       allocations.some(a=>!(Number(a.quantity)>0) || !trades.some(t=>t.position_uid===a.position_uid)) ||
       trades.some(t=>Math.abs(allocations.filter(a=>a.position_uid===t.position_uid).reduce((n,a)=>n+Number(a.quantity),0)-Number(t.quantity))>1e-8))
      throw Error("原生退出分配与成交不一致");
  }else if(trades.length!==1 || fills.some(f=>f.position_uid!==proof.positionUid)) throw Error("原生退出持仓归属不一致");
  const quantities = fills.map(fill => JSON.parse(String(fill.payload)).quantity);
  if (!trades.some(t=>t.position_uid===proof.positionUid) || trades.some(t=>t.side!==side || !(Number(t.quantity)>0)) ||
      !near(trades.reduce((n,t)=>n+Number(t.quantity),0)) ||
      JSON.stringify(fills.map(fill=>fill.fill_id)) !== JSON.stringify([...proof.fillIds].sort()) ||
      !quantities.every(value => Number.isFinite(value) && value > 0) || !near(quantities.reduce((sum, value) => sum + value, 0)))
    throw new Error("原生退出竞态与已入账成交不一致，保留熔断");
  return JSON.stringify({event,stops,fills,trades,allocations});
}

async function openingLedger(db: Pick<Client,"execute">,
  target: {symbol:string;clientOrderId:string}, environment: ReturnType<typeof quantEnvironment>, completedSince: number) {
  const contract = `${target.symbol}_USDT`;
  const {rows: orders} = await db.execute({sql:`SELECT client_order_id,order_id,action,status,environment,execution,symbol,updated_at,context_json,request_json
    FROM quant_order_intents WHERE client_order_id=?`,args:[target.clientOrderId]});
  const order = orders[0];
  if (orders.length !== 1 || order.symbol !== target.symbol || order.environment !== environment.id ||
      order.execution !== environment.network || order.action !== "open" || typeof order.order_id !== "string" || !order.order_id ||
      !["completed","unfilled"].includes(String(order.status)) || !(Date.parse(String(order.updated_at)) >= completedSince))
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
  return {order,observations,fills,trades,final};
}

// Pending receipts may be empty after a crash. Only the linked journal can supply
// missing identifiers. Never overwrite evidence of a fill with a zero receipt.
export function validZeroAdditionReceipt(receipt: Record<string,unknown>, intentId:string, orderId:string,
    final?: {since:number;updated:number}) {
  if (!receipt || typeof receipt !== "object" || Array.isArray(receipt) || !intentId || !orderId) return false;
  const allowed = new Set(["intentId","orderId","quantity","reasonCode","state","scale"]);
  if (final) { allowed.add("protectionCheckedAt"); allowed.add("stopPrice"); }
  if (Object.keys(receipt).some(key => !allowed.has(key)) ||
      ("state" in receipt && receipt.state !== "unfilled") ||
      ("intentId" in receipt && receipt.intentId !== intentId) ||
      ("orderId" in receipt && receipt.orderId !== orderId) ||
      ("quantity" in receipt && receipt.quantity !== 0)) return false;
  if (!final) return !("reasonCode" in receipt) || receipt.reasonCode === "receipt_pending" || receipt.reasonCode === "unfilled";
  // Historical rejected actions have no state field. Their explicit zero,
  // unfilled reason and timed protection receipt are still mandatory.
  const checked = receipt.protectionCheckedAt;
  return receipt.intentId === intentId && receipt.orderId === orderId && receipt.quantity === 0 &&
    receipt.reasonCode === "unfilled" && typeof receipt.stopPrice === "number" &&
    Number.isFinite(receipt.stopPrice) && receipt.stopPrice > 0 &&
    typeof checked === "number" && Number.isSafeInteger(checked) && Number.isSafeInteger(final.updated) &&
    checked >= final.since && checked <= final.updated && final.updated <= Date.now();
}

/** Compare the complete same-side delta against the immutable rows, including
 * the zero case. A receipt for this order on a different side cannot be ignored. */
export async function verifyAdditionFills(client: Partial<Pick<IExchangeClient,"getExecutionFills">>,
    {plan,ledger}: Awaited<ReturnType<typeof additionLedger>>) {
  const {pool} = plan;
  const assertOwner = () => {
    if (quantEnvironment().id !== pool.environment.id) throw Error("加仓复核期间交易账户已变化");
  };
  assertOwner();
  if (!client.getExecutionFills) throw Error("缺少加仓逐笔成交复核能力");
  const endTime = Date.now();
  const fills = await client.getExecutionFills(ledger.final.contract,{startTime:pool.startTime,endTime});
  assertOwner();
  const added = newPoolFills(pool,checkedPoolFills(fills,pool.symbol,pool.side,pool.startTime,endTime));
  const recorded = new Map(ledger.fills.map(row => [row.fill_id,row.payload]));
  if (fills.filter(fill => fill.orderId === ledger.order.order_id).length !== ledger.fills.length ||
      added.length !== ledger.fills.length || added.some(fill => fill.orderId !== ledger.order.order_id ||
        recorded.get(fill.id) !== JSON.stringify(fill)))
    throw Error("加仓账本与交易所逐笔成交冲突");
}

// A portfolio add can finish accounting before the subsequent book read fails.
// The post-halt evidence is the verified action, never a rewritten order timestamp.
export async function portfolioAdditionLedger(db: Pick<Client,"execute">, target: {symbol:string;clientOrderId:string},
    environment: ReturnType<typeof quantEnvironment>, uid: string, expected: "completed"|"unfilled" = "completed") {
  await assertRecoveryBinding(db);
  const proof = await additionLedger(db,target,environment,0);
  const {plan,position,ledger} = proof;
  if (!uid || ledger.order.status !== expected || plan.reason !== "portfolio_add" || position.position_uid !== uid ||
      !Number.isFinite(plan.tightenStopLoss) || !(plan.tightenStopLoss! > 0))
    throw Error("组合加仓订单、持仓归属或止损目标不一致");
  return {...proof,trade:ledger.trades[0],stop:plan.tightenStopLoss!};
}

async function additionLedger(db: Pick<Client,"execute">, target: {symbol:string;clientOrderId:string},
    environment: ReturnType<typeof quantEnvironment>, completedSince: number) {
  const ledger = await openingLedger(db, target, environment, completedSince);
  const {order,final,fills,trades} = ledger;
  const duplicate = await db.execute({sql:`SELECT 1 FROM quant_order_intents
    WHERE environment=? AND symbol=? AND order_id=? AND client_order_id<>? LIMIT 1`,
    args:[environment.id,target.symbol,order.order_id,target.clientOrderId]});
  if (duplicate.rows.length) throw Error("同一加仓订单关联多个委托");
  const context = JSON.parse(String(order.context_json));
  const request = JSON.parse(String(order.request_json));
  const {validatePositionAddition} = await import("../quant/positionAddition");
  const {plan,position,member} = validatePositionAddition(context,request,environment.id,target.symbol);
  const uid = member.positionUid;
  const locals = await poolPositions(db,target.symbol,plan.pool.side);
  const local = locals.find(row => row.position_uid === uid);
  if (request.clientOrderId !== target.clientOrderId || request.contract !== final.contract ||
      !poolNear(request.size,final.size) || !local || local.entry_order_id !== member.entryOrderId ||
      local.exchange !== environment.exchange || member.entryOrderId === order.order_id)
    throw Error("加仓委托、回执或原始持仓归属不一致");
  const proof = {ledger,position,plan,locals};
  if (order.status === "unfilled") {
    if (trades.length) throw Error("零成交加仓存在冲突流水");
    assertPoolMembersUnchanged(plan.pool,locals);
    return proof;
  }
  const trade = trades[0];
  if (trades.length !== 1 || trade.position_uid !== uid || trade.side !== plan.pool.side ||
      trade.risk_profile !== member.riskProfile || trade.time_horizon !== member.timeHorizon ||
      !poolNear(Number(trade.leverage),member.leverage)) throw Error("加仓成交账本归属不一致");
  const entry = proveOpeningFills(fills.map(row => {
    const fill = JSON.parse(String(row.payload));
    if (row.position_uid !== uid || row.fill_id !== fill.id || row.timestamp !== fill.timestamp ||
        row.risk_profile !== member.riskProfile || fill.orderId !== order.order_id)
      throw Error("加仓逐笔成交归属不一致");
    return fill;
  }), {orderId:final.orderId,contract:final.contract,side:plan.pool.side,filledSize:final.filledSize,
       startTime:plan.pool.startTime,endTime:Date.parse(String(order.updated_at))});
  if (trade.timestamp !== entry.openedAt || trade.fee == null ||
      !(Math.abs(Number(trade.price)-entry.price) <= entry.price*1e-8) || !(Math.abs(Number(trade.fee)-entry.fee) <= 1e-8))
    throw Error("加仓成交价格、时间或费用与账本不一致");
  const quantity = member.quantity + entry.quantity;
  if (!poolNear(Number(local.quantity),quantity) ||
      !poolNear(Number(local.entry_price),(member.quantity*member.entryPrice+entry.quantity*entry.price)/quantity))
    throw Error("加仓后的持仓数量或均价与成交不一致");
  return proof;
}

async function portfolioAdditionProof(db: Pick<Client,"execute">, halt: AccountHalt,
    target: {symbol:string;clientOrderId:string}, environment: ReturnType<typeof quantEnvironment>) {
  const {rows} = await db.execute({sql:`SELECT a.*,c.environment FROM ai_portfolio_actions a
    JOIN ai_portfolio_cycles c ON c.id=a.cycle_id WHERE a.intent_id=?`,args:[target.clientOrderId]});
  const action = rows[0];
  const since = Date.parse(halt.triggeredAt);
  if (rows.length !== 1 || action.environment !== environment.id || action.action !== "add" || action.status !== "settled" ||
      !String(action.target).startsWith("position:") || !(Number(action.updated) >= since))
    throw Error("组合加仓缺少熔断后核验的动作");
  const uid = String(action.target).slice("position:".length);
  const {ledger,trade,position,stop} = await portfolioAdditionLedger(db,target,environment,uid);
  const receipt = JSON.parse(String(action.receipt));
  // Older settled actions recorded the verified stop and settlement time together.
  const checkedAt = receipt.protectionCheckedAt ?? action.updated;
  const {rows:locals} = await db.execute({sql:`SELECT symbol,side,exchange,entry_order_id,stop_loss,intent_note FROM positions
    WHERE position_uid=? AND ABS(quantity)>0`,args:[uid]});
  const local = locals[0];
  const sufficient = (price: unknown) => typeof price === "number" && Number.isFinite(price) && price > 0 &&
    (position.side === "long" ? price >= stop : price <= stop);
  if (receipt.state !== "filled" || receipt.reasonCode || receipt.intentId !== target.clientOrderId ||
      receipt.orderId !== ledger.order.order_id || receipt.quantity !== trade.quantity || receipt.price !== trade.price ||
      receipt.fee !== trade.fee || !sufficient(receipt.stopPrice) || !Number.isSafeInteger(checkedAt) ||
      !(checkedAt >= Math.max(since, Date.parse(String(ledger.order.updated_at))) && checkedAt <= Number(action.updated)) ||
      locals.length !== 1 || local.symbol !== target.symbol || local.exchange !== environment.exchange || local.side !== position.side ||
      local.entry_order_id !== position.entry_order_id || !sufficient(effectiveLocalStopPrice(position.side as "long"|"short",Number(local.stop_loss),local.intent_note)))
    throw Error("组合加仓保护回执与持仓或成交不一致");
  return JSON.stringify({ledger,action,local});
}

async function portfolioUncertainRecoveryProof(db: Pick<Client, "execute">, halt: AccountHalt, reservationId: string, environment: string) {
  const triggeredMs = Date.parse(halt.triggeredAt);
  const { rows } = await db.execute({
    sql: `SELECT r.id, r.environment, r.owner, r.cycle_id, r.symbol, r.side, r.status, r.remaining, r.updated,
                 a.status AS action_status, a.receipt, c.status AS cycle_status, c.reason AS cycle_reason
          FROM account_risk_reservations r
          LEFT JOIN ai_portfolio_actions a ON a.intent_id = r.id
          LEFT JOIN ai_portfolio_cycles c ON c.id = r.cycle_id
          WHERE r.id = ? AND r.environment = ? AND r.owner = 'ai'`,
    args: [reservationId, environment],
  });
  const row = rows[0];
  if (rows.length !== 1 || !["settled", "released"].includes(String(row.status)) ||
      Number(row.remaining) !== 0 || !(Number(row.updated) >= triggeredMs) ||
      ["submitting", "check_required", "sending", "uncertain"].includes(String(row.action_status || "")) ||
      ["planning", "validated", "reserved", "sending", "reviewing", "check_required", "uncertain"].includes(String(row.cycle_status || ""))) {
    throw new Error("组合未知开仓尚无熔断后对账终态记录");
  }
  const receipt = row.receipt ? JSON.parse(String(row.receipt)) : null;
  if (String(row.status) === "settled") {
    const uid = String(receipt?.uid || ""), orderId = String(receipt?.orderId || "");
    const qty = Number(receipt?.quantity);
    if (!uid || !orderId || !(qty > 0)) throw new Error("组合已结算开仓缺少成交凭据");
    const trades = (await db.execute({
      sql: "SELECT id, quantity FROM trades WHERE position_uid=? AND order_id=? AND symbol=? AND side=? AND type='open' AND status='filled'",
      args: [uid, orderId, String(row.symbol), String(row.side)],
    })).rows;
    if (trades.length !== 1 || Math.abs(Number(trades[0].quantity) - qty) > qty * 1e-8) {
      throw new Error("组合开仓成交回执与本地交易账本不一致");
    }
    return JSON.stringify({ row, trades });
  }
  return JSON.stringify({ row });
}

async function portfolioExitRecoveryProof(db: Pick<Client, "execute">, halt: AccountHalt, positionUid: string) {
  const triggeredMs = Date.parse(halt.triggeredAt);
  const actions = (await db.execute({
    sql: "SELECT cycle_id, status, receipt, updated FROM ai_portfolio_actions WHERE target = ? ORDER BY updated DESC LIMIT 5",
    args: ["position:" + positionUid],
  })).rows;
  if (actions.some(a => ["submitting", "check_required"].includes(String(a.status)))) {
    throw new Error("组合减仓或平仓动作仍待人工核验");
  }
  const settledAfter = actions.find(a => String(a.status) === "settled" && Number(a.updated) >= triggeredMs);
  const openPos = (await db.execute({
    sql: "SELECT position_uid, quantity FROM positions WHERE position_uid = ? AND ABS(CAST(quantity AS REAL)) > 0",
    args: [positionUid],
  })).rows;
  if (!settledAfter && openPos.length > 0) {
    throw new Error("组合退出熔断尚未核验平仓终态");
  }
  if (settledAfter) {
    const receipt = settledAfter.receipt ? JSON.parse(String(settledAfter.receipt)) : null;
    const orderId = String(receipt?.orderId || "");
    const qty = Number(receipt?.quantity);
    if (!orderId || !(qty > 0)) {
      throw new Error("组合退出已结算动作缺少成交凭据");
    }
    const trades = (await db.execute({
      sql: "SELECT id, quantity FROM trades WHERE position_uid = ? AND order_id = ? AND type = 'close' AND status = 'filled'",
      args: [positionUid, orderId],
    })).rows;
    if (trades.length !== 1 || Math.abs(Number(trades[0].quantity) - qty) > qty * 1e-8) {
      throw new Error("组合退出成交回执与本地交易账本不一致");
    }
    return JSON.stringify({ positionUid, actions, openPos, trades });
  }
  return JSON.stringify({ positionUid, actions, openPos });
}

async function portfolioStopRecoveryProof(db: Pick<Client, "execute">, halt: AccountHalt, positionUid: string) {
  const triggeredMs = Date.parse(halt.triggeredAt);
  const actions = (await db.execute({
    sql: "SELECT cycle_id, status, receipt, updated FROM ai_portfolio_actions WHERE target = ? AND action = 'tighten_stop' ORDER BY updated DESC LIMIT 5",
    args: ["position:" + positionUid],
  })).rows;
  if (actions.some(a => ["submitting", "check_required"].includes(String(a.status)))) {
    throw new Error("组合止损收紧动作仍待核验");
  }
  const settledAfter = actions.find(a => String(a.status) === "settled" && Number(a.updated) >= triggeredMs);
  const openPos = (await db.execute({
    sql: "SELECT position_uid, stop_loss FROM positions WHERE position_uid = ? AND ABS(CAST(quantity AS REAL)) > 0",
    args: [positionUid],
  })).rows;
  if (!settledAfter && openPos.length > 0) {
    throw new Error("组合止损熔断尚未核验最终止损状态");
  }
  return JSON.stringify({ positionUid, actions, openPos });
}
