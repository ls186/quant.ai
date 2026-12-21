import type { Client } from "@libsql/client";

// The exchange child, never the missing local submission, owns the trade.
// For a shared exit only report the quantity allocated to the requested position.
export async function nativeExitReceipt(
  db: Pick<Client, "execute">,
  env: string,
  id: string,
  symbol: string,
  uid: string,
) {
  const event = (
    await db.execute({
      sql: "SELECT payload FROM quant_events WHERE id=? AND symbol=? AND status='reconciled'",
      args: ["recovery:native-close:" + id, symbol],
    })
  ).rows[0];
  if (!event) return;
  const proof = JSON.parse(String(event.payload));
  if (
    proof.protocol !== 1 ||
    proof.environment !== env ||
    proof.clientOrderId !== id ||
    !uid ||
    (!proof.pool && proof.positionUid !== uid) ||
    !proof.nativeOrderId ||
    !(proof.quantity > 0) ||
    (proof.nativeSource && !["native_stop", "native_take_profit"].includes(proof.nativeSource))
  )
    throw Error("原生退出凭据与委托不一致");
  const trades = (
    await db.execute({
      sql: "SELECT position_uid,quantity,price FROM trades WHERE symbol=? AND order_id=? AND type='close' AND status='filled'",
      args: [symbol, proof.nativeOrderId],
    })
  ).rows;
  const own = trades.filter((t) => t.position_uid === uid);
  if (
    own.length !== 1 ||
    (!proof.pool && trades.length !== 1) ||
    trades.some((t) => !(Number(t.quantity) > 0)) ||
    Math.abs(trades.reduce((sum, t) => sum + Number(t.quantity), 0) - proof.quantity) > proof.quantity * 1e-8
  )
    throw Error("原生退出凭据缺少对应成交");
  const tp = proof.nativeSource === "native_take_profit";
  return {
    state: "filled",
    success: true,
    message: tp ? "原生止盈已成交" : "原生止损已成交",
    orderId: proof.nativeOrderId,
    quantity: Number(own[0].quantity),
    price: Number(own[0].price),
    source: tp ? "native_take_profit" : "native_stop",
    intentState: "unfilled",
  };
}
