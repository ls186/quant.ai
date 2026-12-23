import type { Transaction, Client } from "@libsql/client";
import { isExternalObserveOnlyPosition } from "./externalPositionPolicy";

/** Exchange fill IDs are scoped to a contract on the current account. */
export function distinctFills<T extends {id?: string; orderId?: string; quantity: number; price: number; fee?: number; feeCurrency?: string; side?: string; positionSide?: string; contract?: string}>(fills: T[]) {
  const seen = new Map<string, T>();
  return fills.filter(fill => {
    if (!fill.id) return true;
    const prior = seen.get(fill.id);
    if (!prior) { seen.set(fill.id, fill); return true; }
    if (prior.orderId !== fill.orderId || prior.quantity !== fill.quantity || prior.price !== fill.price ||
        prior.fee !== fill.fee || prior.feeCurrency !== fill.feeCurrency || prior.side !== fill.side ||
        prior.positionSide !== fill.positionSide || prior.contract !== fill.contract)
      throw new Error("conflicting_execution_fill");
    return false;
  });
}

/** Only replace a proven single-fill mirror, inside the owner's write transaction. */
export async function claimRestingFill(tx: Transaction, key: string, symbol: string, side: string,
  orderId: string, uid: string, quantity: number, price: number) {
  if (!orderId) throw new Error("missing_resting_order_id");
  const {rows} = await tx.execute({
    sql: `SELECT t.position_uid,t.quantity,t.price,p.quantity AS held,p.entry_price,p.source,
      p.entry_order_id,p.intent_note,p.exchange_position_key,p.opened_strategy,
      (SELECT count(*) FROM trades a WHERE a.position_uid=t.position_uid) AS entries
      FROM trades t LEFT JOIN positions p ON p.position_uid=t.position_uid
      WHERE t.symbol=? AND t.side=? AND t.order_id=? AND t.type='open'
      AND coalesce(t.position_uid,'')<>?`,
    args: [symbol,side,orderId,uid],
  });
  if (!rows.length) return;
  const r = rows[0];
  if (rows.length !== 1 || r.exchange_position_key !== key || r.source !== "exchange_manual" ||
      !isExternalObserveOnlyPosition({source:r.source,opened_strategy:r.opened_strategy,intent_note:r.intent_note}) ||
      !String(r.position_uid).startsWith("ext-") ||
      r.entry_order_id !== r.position_uid || Number(r.entries) !== 1 ||
      Number(r.held) !== quantity || Number(r.quantity) !== quantity ||
      [r.price,r.entry_price].some(v => Math.abs(Number(v)-price)>price*1e-8))
    throw new Error("ambiguous_resting_fill_owner");
  await tx.execute({sql:"DELETE FROM trades WHERE position_uid=? AND order_id=?",args:[r.position_uid,orderId]});
  await tx.execute({sql:"DELETE FROM positions WHERE position_uid=?",args:[r.position_uid]});
}

export async function duplicateOpenOrder(db: Client) {
  const result = await db.execute(`SELECT t.symbol FROM trades t JOIN positions p ON p.position_uid=t.position_uid
    WHERE t.type='open' AND t.order_id<>'' AND abs(p.quantity)>0
    GROUP BY t.symbol,t.side,t.order_id HAVING count(distinct p.position_uid)>1 LIMIT 1`);
  return result.rows[0]?.symbol;
}
