import { createHash } from "node:crypto";
import type { Client } from "@libsql/client";
import { exchangeDecimal } from "../utils/exchangeDecimal";
import { exchangeIdentifier } from "../utils/exchangeIdentifier";
import { parseFilledOrder } from "../utils/orderUtils";
import type { QuantOrderIntent, QuantOrderRequest } from "./orderJournal";

const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const near = (a: number, b: number) => Math.abs(a - b) <= Number.EPSILON * 8 * Math.max(Math.abs(a), Math.abs(b));

/** Validate quantity evidence before cancellation; unknown fields are never interpreted as zero. */
export function inspectRecoveryOrder(order: any, request: QuantOrderRequest, expectedId?: string | null) {
  const id = exchangeIdentifier(order?.id);
  if (order?.contract !== request.contract || (expectedId && id !== expectedId)) throw new Error("恢复订单标识或合约不一致");
  const size = exchangeDecimal(order.size ?? order.amount ?? order.origQty, "订单数量");
  if (!Number.isFinite(request.size) || request.size === 0 || !near(size, request.size)) throw new Error("恢复订单请求数量或方向不一致");
  const explicit = order.filled ?? order.filledSize ?? order.executedQty ?? order.accFillSz;
  const remainder = order.left ?? order.remaining ?? order.remainingAmount;
  if (explicit === undefined && remainder === undefined) throw new Error("订单缺少可核验成交数量");
  const remaining = remainder === undefined ? undefined : exchangeDecimal(remainder, "订单剩余数量");
  // Adapters may expose signed or absolute remaining quantity; direction is checked on size above.
  if (remaining !== undefined && Math.abs(remaining) > Math.abs(size))
    throw new Error("订单剩余数量无效");
  const filledSize = explicit === undefined ? Math.abs(size) - Math.abs(remaining!) : exchangeDecimal(explicit, "订单成交数量");
  if (filledSize < 0 || filledSize > Math.abs(size) ||
      (remaining !== undefined && !near(filledSize + Math.abs(remaining), Math.abs(size)))) throw new Error("订单成交量与剩余量矛盾");
  const parsed = parseFilledOrder({ status: order.status, size, filled: filledSize });
  return { id, size, filledSize, isTerminal: parsed.isTerminal };
}

/** Immutable observations prevent later receipts or a restart from forgetting an observed fill. */
export async function recordQuantOrderObservation(db: Pick<Client, "execute">, intent: Pick<QuantOrderIntent, "client_order_id" | "environment" | "symbol">, order: ReturnType<typeof inspectRecoveryOrder>) {
  const proof = { protocol: 1, clientOrderId: intent.client_order_id, environment: intent.environment,
    orderId: order.id, contract: `${intent.symbol}_USDT`, size: order.size, filledSize: order.filledSize, isTerminal: order.isTerminal };
  const rows = (await db.execute({ sql: "SELECT * FROM quant_order_observations WHERE client_order_id=?", args: [intent.client_order_id] })).rows;
  for (const row of rows) {
    const prior = JSON.parse(String(row.payload));
    if (hash(prior) !== row.id || prior.protocol !== 1 || prior.clientOrderId !== intent.client_order_id ||
        prior.environment !== intent.environment || prior.orderId !== order.id || prior.contract !== proof.contract ||
        typeof prior.size !== "number" || !Number.isFinite(prior.size) || !near(prior.size, order.size) ||
        typeof prior.filledSize !== "number" || !Number.isFinite(prior.filledSize) || prior.filledSize < 0 || prior.filledSize > Math.abs(order.size) ||
        typeof prior.isTerminal !== "boolean") throw new Error("已保存订单回报凭据不一致");
    if ((prior.filledSize > order.filledSize && (!near(prior.filledSize, order.filledSize) || order.filledSize === 0)) ||
        (prior.isTerminal && !order.isTerminal)) throw new Error("订单成交数量或终态回退，保留已观察凭据继续核对");
  }
  const id = hash(proof);
  if (!rows.some(row => row.id === id)) await db.execute({ sql: "INSERT INTO quant_order_observations(id,client_order_id,payload,observed_at) VALUES(?,?,?,?)",
    args: [id, intent.client_order_id, JSON.stringify(proof), Date.now()] });
}
