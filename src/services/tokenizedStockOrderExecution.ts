import {linkManualReceipt} from "../api/manualReceipts";
import { randomBytes } from "node:crypto";
import type { Client, Transaction } from "@libsql/client";
import type { QuantEnvironment } from "../quant/environment";
import { assertQuantEnvironment } from "../quant/environment";
import { inspectRecoveryOrder } from "../quant/orderObservation";
import { exchangeIdentifier } from "../utils/exchangeIdentifier";
import { addOrderQuantities } from "../utils/orderUtils";
import { OrderNotSubmittedError } from "./orderSubmissionError";
import type { ExecutionFill } from "./executionFills";
import type { ExecutionClient, TokenizedStockContractPosition } from "./tokenizedStockContractTradingService";
import { TOKENIZED_ORDER_PENDING } from "./tokenizedStockOrderOwnership";

export type TokenizedOrderRequest = {
  contract: string;
  size: number;
  reduceOnly: boolean;
  expectedLeverage?: number;
  price?: number;
  tif?: "ioc" | "gtc" | "gtx";
};
type OrderStatus = "prepared" | "submitted" | "uncertain" | "completed" | "unfilled" | "aborted";
export type TokenizedOrderContext = {
  manualAddition?:boolean;
  identity: string;
  position: TokenizedStockContractPosition;
  source: string;
  llmDecisionId?: string;
  percent?: number;
  multiplier: number;
};
export type TokenizedOrder = {
  client_order_id: string;
  idempotency_key: string | null;
  environment: string;
  contract: string;
  action: "open" | "close";
  status: OrderStatus;
  context_json: string;
  request_json: string;
  order_id: string | null;
  observed_quantity: number;
  observed_terminal: number;
  created_at: number;
};
export type TokenizedFill = { orderId: string; quantity: number; price: number; fills: ExecutionFill[] };
type Settle = (tx: Transaction, order: TokenizedOrder, context: TokenizedOrderContext, fill: TokenizedFill) => Promise<void>;
const near = (a: number, b: number) => Math.abs(a - b) <= 1e-8 * Math.max(Math.abs(a), Math.abs(b));

export async function readTokenizedOrder(db: Pick<Client, "execute">, key: string, column: "client_order_id" | "idempotency_key") {
  return (await db.execute({ sql: `SELECT * FROM tokenized_stock_contract_orders WHERE ${column}=?`, args: [key] }))
    .rows[0] as unknown as TokenizedOrder | undefined;
}

export async function claimTokenizedOrder(db: Client, environment: QuantEnvironment, action: TokenizedOrder["action"],
  request: TokenizedOrderRequest, context: TokenizedOrderContext, idempotencyKey?: string): Promise<TokenizedOrder> {
  const id = `s${randomBytes(12).toString("hex")}`;
  const claim = await db.execute({
    sql: `INSERT INTO tokenized_stock_contract_orders
      (client_order_id,idempotency_key,environment,contract,action,status,request_json,context_json,created_at)
      SELECT ?,?,?,?,?,'prepared',?,?,? WHERE NOT EXISTS (
        SELECT 1 FROM tokenized_stock_contract_orders WHERE environment=? AND status IN ${TOKENIZED_ORDER_PENDING}
        AND (contract=? OR ?='open')) ON CONFLICT DO NOTHING`,
    args: [id, idempotencyKey || null, environment.id, request.contract, action, JSON.stringify(request), JSON.stringify(context),
      Date.now(), environment.id, request.contract, action],
  });
  if (claim.rowsAffected !== 1) throw new Error("该委托已领取或仍有待核对订单，禁止重复发单");
  return (await readTokenizedOrder(db, id, "client_order_id"))!;
}

export async function submitTokenizedOrder(db: Client, client: ExecutionClient, order: TokenizedOrder, guard: () => Promise<void>) {
  const request: TokenizedOrderRequest = JSON.parse(order.request_json);
  let checked = false;
  try {
    await linkManualReceipt(order.client_order_id);
    if (!client.placeOrder) throw new OrderNotSubmittedError("交易所客户端不支持下单");
    const result = await client.placeOrder({ ...request, clientOrderId: order.client_order_id, beforeSend: async () => {
      const expected: OrderStatus = checked ? 'submitted' : 'prepared';
      const claimed = await db.execute({
        sql: "UPDATE tokenized_stock_contract_orders SET status='submitted' WHERE client_order_id=? AND status=?",
        args: [order.client_order_id, expected],
      });
      if (claimed.rowsAffected !== 1) throw new OrderNotSubmittedError("委托已失效或正在核对，禁止发送");
      // Run final safety checks after the durable submission claim.
      try { await guard(); }
      catch (error) { throw new OrderNotSubmittedError(error); }
      checked = true;
    } });
    const orderId = exchangeIdentifier(result.id);
    const acknowledged = await db.execute({
      sql: `UPDATE tokenized_stock_contract_orders SET order_id=?
        WHERE client_order_id=? AND status IN ('prepared','submitted','uncertain') AND (order_id IS NULL OR order_id=?)`,
      args: [orderId, order.client_order_id, orderId],
    });
    if (acknowledged.rowsAffected !== 1) {
      const current = await readTokenizedOrder(db, order.client_order_id, "client_order_id");
      if (current?.order_id !== orderId || !["completed", "unfilled"].includes(current.status))
        throw new Error("订单确认身份发生变化");
    }
    if (!checked) throw new Error("交易客户端未执行最后一刻风控，继续按订单编号核对");
    return result;
  } catch (error) {
    // Only an adapter proof that the request never reached the exchange can release an uncertain reservation.
    await db.execute({
      sql: `UPDATE tokenized_stock_contract_orders SET status=?,last_error=?
        WHERE client_order_id=? AND status IN ('prepared','submitted')`,
      args: [error instanceof OrderNotSubmittedError ? "aborted" : "uncertain", String(error), order.client_order_id],
    });
    throw error;
  }
}

export async function reconcileTokenizedOrder(db: Client, client: ExecutionClient, initial: TokenizedOrder, settle: Settle) {
  const current = await readTokenizedOrder(db, initial.client_order_id, "client_order_id");
  if (!current) throw new Error("美股代币合约订单日志缺失");
  if (["completed", "aborted", "unfilled"].includes(current.status)) return current.status;
  if (current.status === "prepared") {
    // No adapter can send without atomically taking this reservation out of prepared.
    if (Date.now() - current.created_at > 60_000) await db.execute({
      sql: "UPDATE tokenized_stock_contract_orders SET status='aborted',last_error='未发送的委托已过期' WHERE client_order_id=? AND status='prepared'",
      args: [current.client_order_id],
    });
    return (await readTokenizedOrder(db, current.client_order_id, "client_order_id"))!.status;
  }
  const request: TokenizedOrderRequest = JSON.parse(current.request_json);
  const context: TokenizedOrderContext = JSON.parse(current.context_json);
  const network = current.environment.split(":")[1];
  if (network !== "live" && network !== "testnet") throw new Error("委托账户环境无效");
  assertQuantEnvironment(network, current.environment);
  try {
    const order = current.order_id ? await client.getOrder?.(current.order_id, current.contract)
      : await client.getOrderByClientId?.(current.client_order_id, current.contract);
    if (!order || typeof order !== "object") throw new Error("交易所委托回报缺失");
    const details = order as Record<string, unknown>;
    if ((details.clientOrderId ?? String(details.text ?? "").replace(/^t-/, "")) !== current.client_order_id)
      throw new Error("成交委托的客户端编号与冻结请求不一致");
    if (details.positionSide && String(details.positionSide).toLowerCase() !== context.position.side)
      throw new Error("成交委托的持仓方向与冻结请求不一致");
    const observed = inspectRecoveryOrder(order, request, current.order_id);
    if ((observed.filledSize < current.observed_quantity && !near(observed.filledSize, current.observed_quantity)) ||
        (current.observed_terminal && (!observed.isTerminal || !near(observed.filledSize, current.observed_quantity))))
      throw new Error("交易所订单成交量或终态发生回退");
    const updated = await db.execute({
      sql: `UPDATE tokenized_stock_contract_orders SET order_id=?,observed_quantity=MAX(observed_quantity,?),
              observed_terminal=MAX(observed_terminal,?)
        WHERE client_order_id=? AND status IN ('submitted','uncertain') AND (order_id IS NULL OR order_id=?)
          AND observed_quantity<=? AND (observed_terminal=0 OR (observed_terminal=? AND observed_quantity>=?))`,
      args: [observed.id, observed.filledSize, Number(observed.isTerminal), current.client_order_id, observed.id,
        observed.filledSize * (1 + 1e-8), Number(observed.isTerminal), observed.filledSize * (1 - 1e-8)],
    });
    if (updated.rowsAffected !== 1) {
      const latest = await readTokenizedOrder(db, current.client_order_id, "client_order_id");
      if (latest && ["completed", "unfilled"].includes(latest.status)) return latest.status;
      throw new Error("并行核对期间成交凭据发生变化");
    }
    if (!observed.isTerminal) return "uncertain";
    let fill: TokenizedFill | undefined;
    if (observed.filledSize > 0) {
      const endTime = Date.now();
      const fills = (await client.getExecutionFills?.(current.contract, { startTime: current.created_at - 60_000, endTime,
        expectedOrder: { id: observed.id, quantity: observed.filledSize },
      }))?.filter(fill => fill.orderId === observed.id);
      const direction = request.size > 0 ? "buy" : "sell";
      if (!fills?.length || new Set(fills.map(f => f.id)).size !== fills.length || fills.some(f =>
        !f.id || f.contract !== current.contract || f.side !== direction || f.positionSide !== context.position.side ||
        !Number.isFinite(f.quantity) || f.quantity <= 0 || !Number.isFinite(f.price) || f.price <= 0 ||
        !Number.isFinite(f.fee) || !f.feeCurrency || !Number.isSafeInteger(f.timestamp) ||
        f.timestamp < current.created_at - 60_000 || f.timestamp > endTime)) throw new Error("成交明细归属或字段未核验");
      const fillSum = addOrderQuantities(fills.map(row => row.quantity));
      const price = fills.reduce((sum, row) => sum + row.quantity * row.price, 0) / fillSum;
      if (!near(fillSum, observed.filledSize) || !Number.isFinite(price)) throw new Error("成交明细与已确认成交数量不一致");
      // Prefer exact decimal fill sum (and align to exact exchange observed.filledSize when matching within float noise).
      const quantity = observed.filledSize > 0 && near(fillSum, observed.filledSize) ? observed.filledSize : fillSum;
      fill = { orderId: observed.id, quantity, price, fills };
    }
    const tx = await db.transaction("write");
    try {
      const unchanged = await readTokenizedOrder(tx, current.client_order_id, "client_order_id");
      if (!unchanged || unchanged.order_id !== observed.id) throw new Error("结算期间订单归属发生变化");
      if (["completed", "unfilled"].includes(unchanged.status)) return unchanged.status;
      if (!["submitted", "uncertain"].includes(unchanged.status) || !near(unchanged.observed_quantity, observed.filledSize))
        throw new Error("结算期间订单成交凭据发生变化");
      assertQuantEnvironment(network, current.environment);
      if (fill) await settle(tx, unchanged, context, fill);
      const status = fill ? "completed" : "unfilled";
      await tx.execute({
        sql: "UPDATE tokenized_stock_contract_orders SET status=?,fill_evidence_json=?,last_error=NULL WHERE client_order_id=?",
        args: [status, fill ? JSON.stringify(fill) : null, current.client_order_id],
      });
      await tx.commit();
      return status;
    } finally { tx.close(); }
  } catch (error) {
    await db.execute({
      sql: "UPDATE tokenized_stock_contract_orders SET status='uncertain',last_error=? WHERE client_order_id=? AND status IN ('submitted','uncertain')",
      args: [String(error), current.client_order_id],
    });
    throw error;
  }
}
