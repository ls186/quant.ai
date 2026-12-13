import type { Client } from "@libsql/client";
import type { ExecutionFill, ExecutionFillRange } from "./executionFills";
import { exchangeDecimal as decimal } from "../utils/exchangeDecimal";
import { exchangeIdentifier } from "../utils/exchangeIdentifier";
import { createLogger } from "../utils/loggerUtils";
import { createPositionUid } from "../utils/positionProfiles";
const logger = createLogger({ name: "okx-single-fill-evidence", level: "info" });

// This identifier explicitly denotes order evidence, never a fabricated exchange bill ID.
export function singleOrderFill(order: any, expected: {
  orderId: string; clientOrderId: string; contract: string; size: number; closeSide?: "long" | "short";
  aggregateClose?: true;
}): ExecutionFill {
  const n = (key: string) => decimal(order[key], `OKX order ${key}`);
  const quantity = n("accFillSz"), price = n("avgPx"), timestamp = n("fillTime");
  const created = n("cTime"), updated = n("uTime");
  const closing = expected.closeSide !== undefined;
  const aggregate = expected.aggregateClose === true;
  const side = closing ? expected.closeSide! : expected.size > 0 ? "long" : "short";
  const pnl = n("pnl");
  if (order.ordId !== expected.orderId || order.clOrdId !== expected.clientOrderId ||
      order.instId !== expected.contract.replace("_", "-") + "-SWAP" ||
      order.state !== "filled" || order.reduceOnly !== (closing ? "true" : "false") ||
      !["long", "short"].includes(side) ||
      (closing && (expected.size > 0) !== (side === "short")) ||
      order.posSide !== side || order.side !== (expected.size > 0 ? "buy" : "sell") ||
      !Number.isFinite(expected.size) || quantity <= 0 || price <= 0 ||
      quantity !== Math.abs(expected.size) || n("sz") !== quantity ||
      (aggregate ? (!closing || n("fillSz") <= 0 || n("fillSz") >= quantity || n("fillPx") <= 0)
        : (n("fillSz") !== quantity || n("fillPx") !== price)) ||
      !Number.isSafeInteger(timestamp) || timestamp <= 0 ||
      !Number.isSafeInteger(created) || created <= 0 || !Number.isSafeInteger(updated) ||
      created > timestamp || updated < timestamp ||
      order.feeCcy !== "USDT" || order.rebateCcy !== "USDT" || n("rebate") !== 0 || (!closing && pnl !== 0))
    throw new Error("OKX 单笔订单凭据不完整或不一致");
  if (!/^[1-9]\d*$/.test(exchangeIdentifier(order.tradeId))) throw new Error("OKX 单笔成交编号无效");
  return { id: `${aggregate ? "okx-order-total" : "okx-order-single"}:${expected.orderId}`, orderId: expected.orderId, contract: expected.contract,
    positionSide: side, side: order.side, quantity, price, fee: -n("fee"), feeCurrency: "USDT",
    realizedPnl: pnl, timestamp };
}

const schema = `CREATE TABLE IF NOT EXISTS okx_single_fill_evidence (
  environment TEXT NOT NULL, contract TEXT NOT NULL, order_id TEXT NOT NULL,
  expected_json TEXT NOT NULL, order_json TEXT NOT NULL, fill_json TEXT NOT NULL,
  observed_at TEXT NOT NULL, PRIMARY KEY(environment,contract,order_id))`;

/** Persist source evidence before accounting; retain its identity even if bill history later appears. */
export async function supplementOkxOrderFills(db: Client, environment: string, contract: string,
  range: ExecutionFillRange, fills: ExecutionFill[], readOrder: (id: string) => Promise<any>,
  tradeIds: ReadonlyMap<string, string> = new Map()) {
  // Deliberately limited to demo accounts and journaled entries/additions/reduce-only exits.
  if (!environment.startsWith("okx:testnet:")) return fills;
  const tables = await db.execute("SELECT name FROM sqlite_master WHERE type='table' AND name='quant_order_intents'");
  if (!tables.rows.length) return fills;
  await db.execute(schema);
  await db.execute("CREATE TRIGGER IF NOT EXISTS okx_single_fill_no_update BEFORE UPDATE ON okx_single_fill_evidence BEGIN SELECT RAISE(ABORT,'immutable OKX order evidence'); END");
  await db.execute("CREATE TRIGGER IF NOT EXISTS okx_single_fill_no_delete BEFORE DELETE ON okx_single_fill_evidence BEGIN SELECT RAISE(ABORT,'immutable OKX order evidence'); END");
  const pending = await db.execute({ sql: `SELECT * FROM quant_order_intents WHERE environment=? AND symbol=?
    AND action IN ('open','close') AND status IN ('accounting','uncertain')`, args: [environment, contract.replace(/_USDT$/, "")] });
  for (const intent of pending.rows) {
    const context = JSON.parse(String(intent.context_json)), request = JSON.parse(String(intent.request_json));
    const closing = intent.action === "close";
    const initialEntry = !closing && !context.positionAddition;
    if (!intent.order_id || request.contract !== contract) continue;
    if (closing) {
      const position = context.position;
      if (request.reduceOnly !== true || context.positionAddition || !position?.position_uid ||
          position.symbol !== intent.symbol || position.exchange !== "okx" ||
          !["long", "short"].includes(position.side) ||
          !Number.isFinite(Number(position.quantity)) || Number(position.quantity) <= 0 ||
          Math.abs(request.size) > Number(position.quantity) + 1e-10) continue;
    } else if (initialEntry) {
      if (request.reduceOnly || !context.signal || !context.config ||
          context.signal.symbol !== intent.symbol || context.config.execution !== "testnet" ||
          !["long", "short"].includes(context.signal.side) ||
          context.signal.side !== (request.size > 0 ? "long" : "short") ||
          !Number.isFinite(context.leverage) || context.leverage < 1) continue;
    } else if (request.reduceOnly ||
        context.positionAddition.pool?.environment?.id !== environment) continue;
    const id = String(intent.order_id);
    if (fills.some(fill => fill.orderId === id)) continue;
    const saved = await db.execute({ sql: "SELECT 1 FROM okx_single_fill_evidence WHERE environment=? AND contract=? AND order_id=?", args: [environment, contract, id] });
    if (saved.rows.length) continue;
    const accounted = await db.execute({ sql: "SELECT 1 FROM quant_exchange_fills WHERE environment=? AND contract=? AND order_id=? LIMIT 1",
      args: [environment, contract, id] });
    if (accounted.rows.length) continue; // Never replace an already assigned exchange bill identity.
    const trades = await db.execute({ sql: "SELECT * FROM trades WHERE order_id=? AND symbol=?", args: [id, String(intent.symbol)] });
    if (trades.rows.length && !initialEntry) continue;
    const order = await readOrder(id);
    const aggregateClose = closing && decimal(order.fillSz,"fillSz") !== decimal(order.accFillSz,"accFillSz");
    if (aggregateClose && (context.positionPool || context.emergencyPool ||
        Math.abs(Math.abs(request.size)-Number(context.position.quantity)) > 1e-10))
      throw new Error("OKX 多笔成交汇总仅支持独立逻辑仓位的完整退出");
    const expected = { orderId: id, clientOrderId: String(intent.client_order_id), contract, size: request.size,
      ...(aggregateClose ? {aggregateClose:true as const} : {}),
      ...(closing ? { closeSide: context.position.side as "long" | "short" } : {}) };
    const fill = singleOrderFill(order, expected);
    if (fill.timestamp < range.startTime || fill.timestamp > range.endTime) continue;
    if (initialEntry && trades.rows.length) {
      const uid = createPositionUid({symbol:String(intent.symbol),side:context.signal.side,riskProfile:"scalp",orderId:id});
      const near = (a: unknown, b: number) => Number.isFinite(Number(a)) && Math.abs(Number(a)-b) <= Math.max(1e-10,Math.abs(b)*1e-9);
      if (trades.rows.length !== 1 || trades.rows.some(trade => trade.position_uid !== uid || trade.type !== "open" ||
          trade.status !== "filled" || trade.side !== context.signal.side || trade.risk_profile !== "scalp" || trade.time_horizon !== "scalp" ||
          !near(trade.quantity,fill.quantity) || !near(trade.price,fill.price) || !near(trade.leverage,context.leverage)))
        throw new Error("OKX 首次开仓临时交易记录与订单凭据冲突");
      // The normal recovery transaction replaces provisional fees only after validating ownership and positions.
    }
    const createdAt = Date.parse(String(intent.created_at));
    if (!Number.isSafeInteger(createdAt) || fill.timestamp < createdAt)
      throw new Error("OKX 单笔成交早于原委托或委托时间无效");
    if (closing) {
      const openedAt = Date.parse(String(context.position.opened_at));
      if (!Number.isSafeInteger(openedAt) || fill.timestamp < openedAt ||
          (aggregateClose && Number(order.cTime) < openedAt))
        throw new Error("OKX 单笔平仓缺少有效原仓时间");
    } else if (!initialEntry && (![Number(context.positionAddition.pool.observedAt), Number(context.positionAddition.expiresAt)].every(Number.isSafeInteger) ||
        fill.timestamp < Number(context.positionAddition.pool.observedAt) ||
        fill.timestamp > Number(context.positionAddition.expiresAt)))
      throw new Error("OKX 单笔加仓成交不在原委托有效期内");
    const inserted = await db.execute({ sql: "INSERT OR IGNORE INTO okx_single_fill_evidence VALUES(?,?,?,?,?,?,?)",
      args: [environment, contract, id, JSON.stringify(expected), JSON.stringify(order), JSON.stringify(fill), new Date().toISOString()] });
    if (inserted.rowsAffected) logger.warn({ orderId: id, contract, quantity: fill.quantity, fee: fill.fee },
      "OKX 模拟盘逐笔明细缺失，保存订单回报凭据；后续仍须完成持仓与账目核验");
  }
  const saved = await db.execute({ sql: "SELECT * FROM okx_single_fill_evidence WHERE environment=? AND contract=?", args: [environment, contract] });
  let result = [...fills];
  for (const row of saved.rows) {
    const order = JSON.parse(String(row.order_json)), expected = JSON.parse(String(row.expected_json));
    const fill = singleOrderFill(order, expected);
    if (JSON.stringify(fill) !== row.fill_json) throw new Error("OKX 单笔订单凭据已变化");
    if (fill.timestamp < range.startTime || fill.timestamp > range.endTime) continue;
    const actual = result.filter(item => item.orderId === fill.orderId);
    if (actual.length && expected.aggregateClose) {
      const near = (a:number,b:number) => Number.isFinite(a) && Number.isFinite(b) && Math.abs(a-b)<=Math.max(1e-10,Math.abs(b)*1e-9);
      const quantity=actual.reduce((sum,f)=>sum+f.quantity,0);
      if (new Set(actual.map(f=>f.id)).size!==actual.length || actual.some(f=>f.contract!==contract ||
          f.side!==fill.side || f.positionSide!==fill.positionSide || f.feeCurrency!=="USDT" ||
          !Number.isFinite(f.quantity) || f.quantity<=0 || !Number.isFinite(f.price) || f.price<=0 ||
          !Number.isSafeInteger(f.timestamp) || f.timestamp<Number(order.cTime) || f.timestamp>fill.timestamp) ||
          !actual.some(f=>tradeIds.get(f.id)===order.tradeId && f.timestamp===fill.timestamp && f.quantity===Number(order.fillSz) && f.price===Number(order.fillPx)) ||
          !near(quantity,fill.quantity) || !near(actual.reduce((s,f)=>s+f.quantity*f.price,0)/quantity,fill.price) ||
          !near(actual.reduce((s,f)=>s+f.fee,0),fill.fee) || !near(actual.reduce((s,f)=>s+(f.realizedPnl??NaN),0),fill.realizedPnl!))
        throw new Error("OKX 补回逐笔成交与平仓汇总凭据冲突");
    } else if (actual.length && (actual.length !== 1 || tradeIds.get(actual[0].id) !== order.tradeId ||
      Object.keys(fill).some(key => key !== "id" &&
      actual[0][key as keyof ExecutionFill] !== fill[key as keyof ExecutionFill])))
      throw new Error("OKX 补回逐笔成交与单笔订单凭据冲突");
    result = result.filter(item => item.orderId !== fill.orderId);
    result.push(fill);
  }
  for (const row of saved.rows) {
    const expected=JSON.parse(String(row.expected_json)),order=JSON.parse(String(row.order_json));
    if (!expected.aggregateClose || Number(order.fillTime)<range.startTime || Number(order.fillTime)>range.endTime) continue;
    if (range.startTime>Number(order.cTime)) throw new Error("OKX 平仓汇总核验窗口未覆盖完整订单期间");
    if (result.some(f=>f.orderId!==row.order_id && [expected.closeSide,"net"].includes(f.positionSide) &&
      f.timestamp>=Number(order.cTime) && f.timestamp<=Number(order.fillTime)))
      throw new Error("OKX 平仓汇总期间存在其他成交，不能推断成交顺序");
  }
  return result.sort((a, b) => a.timestamp - b.timestamp || a.id.localeCompare(b.id));
}
