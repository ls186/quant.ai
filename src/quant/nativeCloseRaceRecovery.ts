import {getChinaTimeISO} from "../utils/timeUtils";
import type { Client } from "@libsql/client";
import type { IExchangeClient } from "../services/exchangeClient";
import { OrderLookupNotFoundError } from "../services/orderLookupNotFound";
import { initNativeProtectionJournal } from "../services/nativeProtectionJournal";
import { getAccountHalt } from "../services/accountSafety";
import { validateExchangePositions } from "../utils/positionStateUtils";
import { assertQuantEnvironment } from "./environment";
import { pendingQuantOrders, type QuantOrderIntent, type QuantOrderContext } from "./orderJournal";
import { inspectRecoveryOrder } from "./orderObservation";
import { provePositionFillLedger } from "./positionFillLedger";
import { settleOwnedPositionChange } from "./fillReconciliation";

const near = (a: number, b: number) => Number.isFinite(a) && Number.isFinite(b) && Math.abs(a-b) <= Math.max(1e-10, Math.abs(b)*1e-9);

/** Narrow recovery for a native full exit that preceded an unidentified market close.
 * Requires a complete lifetime fill ledger and two explicit missing-order reads.
 * Never labels absence as a rejected submission, transfers the native order to the
 * missing intent, submits/cancels an order, or clears the account halt.
 * Caller owns the shared symbol lock. Settlement is idempotent after a crash.
 */
export async function recoverNativeCloseRace(db: Client, client: IExchangeClient, intent: QuantOrderIntent, error: unknown): Promise<boolean> {
  if (!(error instanceof OrderLookupNotFoundError) || !["okx", "binance", "gate"].includes(error.exchange) ||
      error.clientOrderId !== intent.client_order_id || intent.action !== "close" || intent.order_id ||
      !["submitted", "uncertain"].includes(intent.status)) return false;
  const environment = assertQuantEnvironment(intent.execution, intent.environment);
  if (environment.exchange !== error.exchange) return false;
  const context: QuantOrderContext = JSON.parse(intent.context_json), request = JSON.parse(intent.request_json);
  const position = context.position, contract = `${intent.symbol}_USDT`;
  const legacy = !!context.legacyClose && environment.exchange==="binance" &&
    !String(position?.opened_strategy).startsWith("multi_quant:") && !context.multiTargetExit &&
    context.legacyClose.side===position?.side && near(context.legacyClose.quantity,Number(position?.quantity)) &&
    near(context.legacyClose.entryPrice,Number(position?.entry_price));
  if (!position || context.positionPool || context.emergencyPool || context.positionAddition || context.positionCycleCandidateId ||
      context.externalObservedOrder || (!legacy && !String(position.opened_strategy).startsWith("multi_quant:")) ||
      request.contract !== contract || error.contract !== contract || request.reduceOnly !== true ||
      (request.price !== undefined && request.price !== 0) || !Number.isFinite(request.size) || request.size === 0 ||
      position.symbol !== intent.symbol || position.exchange !== environment.exchange || !["long", "short"].includes(String(position.side)) ||
      Math.sign(request.size) !== (position.side === "short" ? 1 : -1) || !near(Math.abs(request.size), Number(position.quantity))) return false;
  const createdAt = Date.parse(intent.created_at), startedAt = Date.now();
  if (!Number.isSafeInteger(createdAt) || startedAt-createdAt < 120000) return false;
  const halt = await getAccountHalt(db);
  if (!halt) throw new Error("原生全平竞态恢复要求账户保持熔断");
  // Binance may trigger after the local intent is written but before the exchange rejects the close.
  const binance = environment.exchange === "binance";
  const incidentAt = Date.parse(halt.triggeredAt);
  if (binance && (halt.reason !== `unknown_close_order:${intent.symbol}:${intent.client_order_id}` ||
      !Number.isSafeInteger(incidentAt) || incidentAt < createdAt)) return false;
  const pending = await pendingQuantOrders(db, intent.symbol);
  if (pending.length !== 1 || pending[0].client_order_id !== intent.client_order_id)
    throw new Error("原生全平竞态仍有其他待核对委托");
  const observations = await db.execute({sql:"SELECT 1 FROM quant_order_observations WHERE client_order_id=? LIMIT 1",args:[intent.client_order_id]});
  if (observations.rows.length) throw new Error("未知平仓已有订单回报凭据，不能按原生全平竞态恢复");
  const locals = (await db.execute({sql:"SELECT * FROM positions WHERE symbol=? AND ABS(CAST(quantity AS REAL))>0",args:[intent.symbol]})).rows;
  if (locals.length > 1 || locals.some(p=>p.position_uid !== position.position_uid || p.side !== position.side ||
      p.entry_order_id !== position.entry_order_id || !near(Number(p.quantity), Number(position.quantity))))
    throw new Error("原生全平竞态仓位归属或数量不唯一");
  const opens = (await db.execute({sql:"SELECT * FROM trades WHERE position_uid=? AND type='open' AND status='filled'",args:[String(position.position_uid)]})).rows;
  if (opens.length !== 1 || opens[0].order_id !== position.entry_order_id || (!legacy && !near(Number(opens[0].quantity), Number(position.quantity))))
    throw new Error("原生全平竞态不支持加仓或部分平仓的生命周期");
  const startTime = Date.parse(String(position.opened_at))-60000, endTime = Date.now();
  const fills = await client.getExecutionFills(contract, {startTime,endTime});
  if (!Array.isArray(fills)) throw new Error("原生全平成交查询格式无效");
  const entry = fills.filter(f=>f.orderId===position.entry_order_id);
  if (!entry.length) throw new Error("原生全平竞态缺少开仓成交");
  const firstEntry = Math.min(...entry.map(f=>f.timestamp));
  const lifetime = fills.filter(f=>f.timestamp>=firstEntry);
  if (lifetime.some(f=>f.positionSide!==position.side)) throw new Error("原生全平竞态含其他方向或不明归属成交");
  const info = await client.getContractInfo(contract);
  const ledger = provePositionFillLedger({fills:lifetime,contract,side:position.side as "long"|"short",
    entryOrderId:String(position.entry_order_id),openings:[{orderId:String(position.entry_order_id),quantity:Number(opens[0].quantity)}],
    startTime,endTime,multiplier:Number(info.quantoMultiplier ?? info.quanto_multiplier)});
  if (ledger.quantity!==0 || !ledger.closeOrders.size || (!legacy && ledger.closeOrders.size!==1)) throw new Error("原生全平竞态缺少唯一完整全平成交");
  const [closeId, closed] = [...ledger.closeOrders].at(-1)!;
  if(legacy && (!locals.length || !near(ledger.entryPrice,Number(position.entry_price)) ||
      !near(Number(context.legacyClose!.multiplier),Number(info.quantoMultiplier ?? info.quanto_multiplier))))
    throw Error("原生止损仓位成本或乘数不一致");
  if (!near(closed.quantity, Number(position.quantity)) || closed.fills.some(f=>f.timestamp>(binance ? incidentAt : createdAt)))
    throw new Error("原生全平成交时间不符合本次平仓竞态");
  const order = await client.getOrder(closeId,contract);
  const observed = inspectRecoveryOrder(order,{contract,size:request.size,reduceOnly:true,price:0},closeId);
  if (!observed.isTerminal || !near(observed.filledSize,closed.quantity) || order.positionSide!==position.side ||
      typeof order.clientOrderId!=="string" || !order.clientOrderId || order.clientOrderId===intent.client_order_id || order.orderType!=="market")
    throw new Error("实际全平订单未证实属于独立的原生止损");
  let algoId = order.algoId;
  if (binance) {
    await initNativeProtectionJournal(db);
    const { rows } = await db.execute({sql:`SELECT order_id FROM native_protection_intents
      WHERE client_id=? AND environment=? AND contract=? AND side=? AND created_at<=?`,
      args:[order.clientOrderId, intent.environment, contract, String(position.side), Math.min(...closed.fills.map(f=>f.timestamp))]});
    algoId = rows[0]?.order_id;
    if (order.closePosition !== true || order.reduceOnly !== true) throw new Error("币安实际成交单缺少全平标记");
  }
  if (typeof algoId !== "string" || !algoId) throw new Error("缺少同账户原生止损委托编号");
  const stop = await client.getProtectiveStop?.(contract,algoId);
  if (!stop || stop.id!==algoId || stop.contract!==contract || stop.side!==position.side || stop.active!==false || !stop.closeAll)
    throw new Error("实际全平订单的原生保护终态未核验");
  if (binance && (!stop.markPrice || !stop.stopMarket || !stop.reduceOnly || stop.execution?.orderId !== closeId ||
      stop.execution.clientOrderId !== order.clientOrderId || !near(stop.execution.quantity, closed.quantity) ||
      closed.fills.some(f=>f.timestamp < stop.execution!.triggeredAt)))
    throw new Error("币安原生止损与实际成交单无法交叉核验");
  const flat = async () => {
    if (!client.getOpenConditionalOrders) throw new Error("原生全平竞态缺少条件单核验能力");
    const orders = await client.getOpenOrders(contract), algos = await client.getOpenConditionalOrders(contract);
    if (!Array.isArray(orders) || !Array.isArray(algos) || orders.length || algos.length) throw new Error("原生全平竞态仍有挂单或挂单查询无效");
    const positions = await client.getPositions(2,{forceRefresh:true});validateExchangePositions(positions);
    if (positions.some(p=>p.contract===contract && Number(p.size)!==0)) throw new Error("原生全平竞态交易所仓位仍未归零");
  };
  await flat();
  let stillMissing=false;
  try { await client.getOrderByClientId(intent.client_order_id,contract); }
  catch (second) {
    if (second instanceof OrderLookupNotFoundError && second.exchange===environment.exchange && second.contract===contract && second.clientOrderId===intent.client_order_id) stillMissing=true;
    else throw second;
  }
  if (!stillMissing) throw new Error("未知平仓回报已可查询，请走正常订单恢复");
  assertQuantEnvironment(intent.execution,intent.environment);
  if(!legacy){
  const settlement = await settleOwnedPositionChange({dbClient:db,exchangeClient:client,locals:[position],exchangeSize:0,
    expectedOrder:{id:closeId,type:"close",quantity:closed.quantity},closedQuantReplay:locals.length===0});
  if (!settlement.settled) throw new Error(settlement.reason);
  }
  // A crash after settlement is retried against the immutable fill ledger; never recreate exposure.
  await flat();
  assertQuantEnvironment(intent.execution,intent.environment);
  const proof = {protocol:1,kind:binance ? "binance_native_close_race" : "native_close_preceded_missing_close",clientOrderId:intent.client_order_id,environment:intent.environment,
    ...(binance ? {haltTriggeredAt:halt.triggeredAt} : {}), positionUid:position.position_uid,nativeOrderId:closeId,nativeAlgoId:algoId,nativeClientOrderId:order.clientOrderId,
    quantity:closed.quantity,fillIds:closed.fills.map(f=>f.id),closedAt:closed.timestamp,intentCreatedAt:intent.created_at,
    checkedAt:new Date().toISOString(),originalLastError:intent.last_error,missingLookups:2,openOrders:0,conditionalOrders:0,exchangePositionSize:0};
  const tx=await db.transaction("write");
  try {
    const current=(await tx.execute({sql:"SELECT * FROM quant_order_intents WHERE client_order_id=?",args:[intent.client_order_id]})).rows[0];
    if (!current || current.order_id || current.environment!==intent.environment || current.request_json!==intent.request_json ||
        current.context_json!==intent.context_json || current.status!==intent.status)
      throw new Error("原生全平竞态核对期间委托记录发生变化");
    if(legacy){
      const uid=String(position.position_uid);
      const booked=(await tx.execute({sql:"SELECT * FROM trades WHERE position_uid=? AND status='filled' ORDER BY id",args:[uid]})).rows;
      const prior=[...ledger.closeOrders].slice(0,-1);
      if(booked.length!==prior.length+1 || booked[0].order_id!==position.entry_order_id ||
        booked[0].type!=="open" || !near(Number(booked[0].quantity),ledger.openedQuantity) ||
        !near(Number(booked[0].price),ledger.entryPrice) ||
        booked.some(t=>t.symbol!==intent.symbol || t.side!==position.side) ||
        prior.some(([id,o],i)=>booked[i+1].type!=="close" || booked[i+1].order_id!==id ||
          !near(Number(booked[i+1].quantity),o.quantity) || !near(Number(booked[i+1].price),o.price) ||
          o.fills.some(f=>f.timestamp>=Math.min(...closed.fills.map(c=>c.timestamp)))) ||
        (await tx.execute({sql:"SELECT 1 FROM trades WHERE symbol=? AND order_id=?",args:[intent.symbol,closeId]})).rows.length)
        throw Error("原生止损前的历史成交不唯一或与账本不符");
      const deleted=await tx.execute({sql:`DELETE FROM positions WHERE position_uid=? AND symbol=? AND side=? AND quantity=? AND entry_order_id=?
        AND entry_price=? AND (SELECT COUNT(*) FROM positions WHERE symbol=? AND quantity<>0)=1`,
        args:[uid,intent.symbol,String(position.side),closed.quantity,String(position.entry_order_id),Number(position.entry_price),intent.symbol]});
      if(deleted.rowsAffected!==1)throw Error("原生止损入账前持仓已变化");
      for(const f of closed.fills){
        await tx.execute({sql:"INSERT INTO quant_exchange_fills(environment,contract,fill_id,position_uid,order_id,payload,timestamp,risk_profile,type,pnl) VALUES(?,?,?,?,?,?,?,?,'close',?)",
          args:[environment.id,contract,f.id,uid,closeId,JSON.stringify(f),f.timestamp,String(position.risk_profile),ledger.accounted.get(f.id)!.pnl]});
      }
      await tx.execute({sql:`INSERT INTO trades(order_id,symbol,position_uid,time_horizon,risk_profile,side,type,price,quantity,leverage,pnl,fee,timestamp,status,order_source,opened_strategy)
        VALUES(?,?,?,?,?,?,'close',?,?,?,?,?,?,'filled','native_stop',?)`,
        args:[closeId,intent.symbol,uid,String(position.time_horizon),String(position.risk_profile),String(position.side),closed.price,closed.quantity,
          Number(position.leverage),closed.pnl,closed.fee,getChinaTimeISO(closed.timestamp),String(position.opened_strategy)]});
    }
    await tx.execute({sql:"INSERT INTO quant_events(id,symbol,strategy,bar_close,execution,status,reason,payload,created_at) VALUES(?,?,?,?,?,?,?,?,?)",
      args:[`recovery:native-close:${intent.client_order_id}`,intent.symbol,String(position.opened_strategy),createdAt,intent.execution,"reconciled",
        "原生止损已先行全平，完整成交与空仓挂单核对后关闭未成交的普通平仓追踪；不认定原始请求被拒",JSON.stringify(proof),proof.checkedAt]});
    if (context.actionIntentId) await tx.execute({sql:"UPDATE position_action_intents SET status='failed',updated_at=? WHERE intent_id=?",args:[proof.checkedAt,context.actionIntentId]});
    await tx.execute({sql:"UPDATE quant_order_intents SET status='unfilled',last_error=NULL,updated_at=? WHERE client_order_id=?",args:[proof.checkedAt,intent.client_order_id]});
    await tx.commit();
  } finally {tx.close();}
  return true;
}
