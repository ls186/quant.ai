import { AsyncLocalStorage } from "node:async_hooks";
import type { Client } from "@libsql/client";
import type { IExchangeClient } from "./exchangeClient";
import { readReductionPositions } from "./reductionPositions";
import { isExternalObserveOnlyPosition } from "./externalPositionPolicy";
import { validateExchangePositions } from "../utils/positionStateUtils";
import { quantEnvironment } from "../quant/environment";
import { OrderNotSubmittedError } from "./orderSubmissionError";

type Owner = { positionUid: string; symbol: string; side: "long" | "short";
  entryId?: string; quantity?: number };
// Allow only rounding at machine precision, never a fixed tradable surplus.
function sameAmount(a: number, b: number) {
  return Number.isFinite(a) && Number.isFinite(b) && a > 0 && b > 0 &&
    Math.abs(a - b) <= Number.EPSILON * 8 * Math.max(a, b);
}
const automaticClose = new AsyncLocalStorage<(uid: string | undefined, size: number) => Promise<void>>();

// A halt determines urgency. It is never proof that a particular exchange leg
// belongs to the application. Capture one lifecycle and recheck at transport.
export async function runOwnedClose<T>(db: Client, client: IExchangeClient, owner: Owner,
    close: () => Promise<T>, recheck?: () => Promise<void>): Promise<T | undefined> {
  const env = quantEnvironment();
  const { symbol, side, positionUid } = owner;
  if (!positionUid || !symbol || !["long","short"].includes(side)) return;
  const read = async () => {
    await recheck?.();
    const { positions } = await readReductionPositions(client);
    validateExchangePositions(positions);
    const legs = positions.filter(p => p.contract === symbol + "_USDT" && Number(p.size) !== 0 &&
      String(p.positionSide ?? p.posSide).toLowerCase() === side);
    const { rows } = await db.execute({sql:`SELECT position_uid,exchange,entry_order_id,opened_at,quantity,source,opened_strategy,intent_note
      FROM positions WHERE symbol=? AND side=? AND ABS(CAST(quantity AS REAL))>0`,args:[symbol,side]});
    if (quantEnvironment().id !== env.id || legs.length !== 1 || rows.some(r =>
        !String(r.position_uid ?? "").trim() || !String(r.entry_order_id ?? "").trim() || r.exchange !== env.exchange ||
        (!String(r.opened_strategy ?? "").trim() && !(env.exchange === "okx" && r.source === "ai")) ||
        isExternalObserveOnlyPosition({source:r.source,opened_strategy:r.opened_strategy,intent_note:r.intent_note}))) return;
    const quantity = rows.reduce((n,r) => n + Math.abs(Number(r.quantity)),0);
    const remote = Number(legs[0].size) * (side === "long" ? 1 : -1);
    // A scoped reduction has already reconciled an exact decimal remainder.
    // Do not let relative tolerances admit even one extra lot at transport.
    if (owner.entryId !== undefined && (rows.length !== 1 || rows[0].entry_order_id !== owner.entryId ||
        quantity !== owner.quantity || remote !== owner.quantity)) return;
    if (!sameAmount(quantity, remote)) return;
    await recheck?.();
    return rows.find(r => r.position_uid === positionUid);
  };
  const original = await read();
  if (!original) return;
  return automaticClose.run(async (uid, signedSize) => {
    const size = side === "long" ? -signedSize : signedSize;
    const current = await read();
    if (!current || uid !== positionUid || current.entry_order_id !== original.entry_order_id ||
        (owner.entryId !== undefined && size > Number(owner.quantity)) ||
        current.opened_at !== original.opened_at || current.quantity !== original.quantity ||
        !(size > 0 && (size <= Math.abs(Number(current.quantity)) || sameAmount(size, Math.abs(Number(current.quantity))))))
      throw new OrderNotSubmittedError("自动平仓归属或数量已变化，保留熔断等待核对");
  }, close);
}

export async function recheckOwnedClose(uid: string | undefined, size: number) {
  await automaticClose.getStore()?.(uid, size);
}
