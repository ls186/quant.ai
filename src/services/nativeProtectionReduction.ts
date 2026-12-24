import type { Client } from "@libsql/client";
import type { IExchangeClient } from "./exchangeClient";
import { latchAccountHalt } from "./accountSafety";
import { isExternalObserveOnlyPosition } from "./externalPositionPolicy";
import { quantEnvironment } from "../quant/environment";
import { pendingQuantOrders } from "../quant/orderJournal";
import { validateExchangePositions } from "../utils/positionStateUtils";

export const nativeReductionReason = "native_stop_coverage_lost";
const prefix = "safety:native_reduction:";

type Leg = { environment: string; contract: string; side: "long" | "short" };

async function managedRemainder(db: Client, client: IExchangeClient, leg: Leg) {
  const { contract, side, environment } = leg;
  if (!environment.startsWith("binance:") || environment !== quantEnvironment().id ||
      !/^[A-Z0-9]+_USDT$/.test(contract) || !["long", "short"].includes(side)) return;
  const symbol = contract.slice(0, -5);
  const fresh = await client.getPositions(2, { forceRefresh: true });
  validateExchangePositions(fresh);
  const matching = fresh.filter(p => p.contract === contract && Number(p.size) !== 0 &&
    String(p.positionSide).toLowerCase() === side);
  if (matching.length !== 1 || Number(matching[0].size) * (side === "long" ? 1 : -1) <= 0) return;
  const { rows } = await db.execute({
    sql: "SELECT * FROM positions WHERE symbol=? AND side=? AND ABS(CAST(quantity AS REAL))>0",
    args: [symbol, side],
  });
  const row = rows[0];
  if (rows.length !== 1 || !row.position_uid || !row.entry_order_id || row.exchange !== "binance" ||
      !row.opened_strategy || isExternalObserveOnlyPosition({ source: row.source,
        opened_strategy: row.opened_strategy, intent_note: row.intent_note }) ||
      !(Math.abs(Number(row.quantity) - Math.abs(Number(matching[0].size))) < 1e-8)) return;
  return { symbol, side, positionUid: String(row.position_uid), entryId: String(row.entry_order_id),
    quantity: Math.abs(Number(matching[0].size)) };
}

/** The synchronous GTX fallback may act only on the same loss and ownership
 * already recorded by protection maintenance, never on a general sync error. */
export async function canCloseNativeRemainder(db:Client, client:IExchangeClient,
    fill:{symbol:string;side:Leg["side"];positionUid?:string;quantity?:number}) {
  if (!fill.positionUid || !(Number(fill.quantity)>0)) return false;
  const key = prefix + fill.positionUid;
  const row = (await db.execute({sql:"SELECT value FROM system_config WHERE key=?",args:[key]})).rows[0];
  if (!row || (await pendingQuantOrders(db,fill.symbol)).length) return false;
  const target = JSON.parse(String(row.value));
  if (target.positionUid !== fill.positionUid || target.contract !== fill.symbol + "_USDT" ||
      target.side !== fill.side) return false;
  const owner = await managedRemainder(db,client,target);
  return owner?.positionUid === fill.positionUid && owner.entryId === target.entryId &&
    Math.abs(owner.quantity - Number(fill.quantity)) < 1e-8 && target.environment === quantEnvironment().id;
}

// Bind the retry to one lifecycle. An account-wide sweep would also close unowned exchange legs.
export async function requestNativeReduction(db: Client, client: IExchangeClient,
    environment: string, contract: string, side: Leg["side"]) {
  const leg = { environment, contract, side };
  const owner = await managedRemainder(db, client, leg);
  if (!owner || environment !== quantEnvironment().id) return;
  await db.execute({ sql: "INSERT OR IGNORE INTO system_config(key,value,updated_at) VALUES(?,?,?)",
    args: [prefix + owner.positionUid, JSON.stringify({ ...leg, ...owner }), new Date().toISOString()] });
  await latchAccountHalt(db, nativeReductionReason, true);
}

export async function retryNativeReductions(db: Client, client: IExchangeClient,
    close: (args: { symbol: string; side: Leg["side"]; positionUid: string }) => Promise<unknown>) {
  const { rows } = await db.execute({ sql: "SELECT key,value FROM system_config WHERE key GLOB ?", args: [prefix + "*"] });
  for (const row of rows) {
    const target = JSON.parse(String(row.value));
    if (target.environment !== quantEnvironment().id || row.key !== prefix + target.positionUid) continue;
    if ((await pendingQuantOrders(db, target.symbol)).length) continue;
    const owner = await managedRemainder(db, client, target);
    if (owner && owner.positionUid === target.positionUid && owner.entryId === target.entryId &&
        target.environment === quantEnvironment().id) {
      await close({ symbol: owner.symbol, side: owner.side, positionUid: owner.positionUid });
    }
    if (client.getOpenConditionalOrders && !(await pendingQuantOrders(db, target.symbol)).length) {
      const orders = await client.getOpenOrders(target.contract);
      const conditional = await client.getOpenConditionalOrders(target.contract);
      if (!Array.isArray(orders) || orders.length || !Array.isArray(conditional) || conditional.length) continue;
      const fresh = await client.getPositions(2, { forceRefresh: true });
      validateExchangePositions(fresh);
      if (target.environment !== quantEnvironment().id ||
          fresh.some(p => Number(p.size) !== 0 && (!p.contract || p.contract === target.contract))) continue;
      await db.execute({ sql: `DELETE FROM system_config WHERE key=? AND value=? AND NOT EXISTS
        (SELECT 1 FROM positions WHERE position_uid=? AND ABS(CAST(quantity AS REAL))>0)`,
        args: [String(row.key), String(row.value), target.positionUid] });
    }
  }
  return !(await db.execute({ sql: "SELECT 1 FROM system_config WHERE key GLOB ?", args: [prefix + "*"] })).rows.length;
}
