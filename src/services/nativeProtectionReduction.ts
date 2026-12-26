import type { Client } from "@libsql/client";
import type { IExchangeClient } from "./exchangeClient";
import { latchAccountHalt } from "./accountSafety";
import { isExternalObserveOnlyPosition } from "./externalPositionPolicy";
import { quantEnvironment } from "../quant/environment";
import { pendingQuantOrders } from "../quant/orderJournal";
import { validateExchangePositions } from "../utils/positionStateUtils";
import { runOwnedClose } from "./automaticCloseGuard";

export const nativeReductionReason = "native_stop_coverage_lost";
const prefix = "safety:native_reduction:";

type Leg = { environment: string; contract: string; side: "long" | "short" };

async function managedRemainder(db: Client, client: IExchangeClient, leg: Leg) {
  const { contract, side, environment } = leg;
  if (environment !== quantEnvironment().id ||
      !/^[A-Z0-9]+_USDT$/.test(contract) || !["long", "short"].includes(side)) return;
  const symbol = contract.slice(0, -5);
  const fresh = await client.getPositions(2, { forceRefresh: true });
  validateExchangePositions(fresh);
  const matching = fresh.filter(p => p.contract === contract && Number(p.size) !== 0 &&
    String(p.positionSide ?? p.posSide).toLowerCase() === side);
  if (matching.length !== 1 || Number(matching[0].size) * (side === "long" ? 1 : -1) <= 0) return;
  const { rows } = await db.execute({
    sql: "SELECT * FROM positions WHERE symbol=? AND side=? AND ABS(CAST(quantity AS REAL))>0",
    args: [symbol, side],
  });
  const row = rows[0];
  if (rows.length !== 1 || !row.position_uid || !row.entry_order_id || row.exchange !== quantEnvironment().exchange ||
      (!row.opened_strategy && !(row.exchange === "okx" && row.source === "ai")) || isExternalObserveOnlyPosition({ source: row.source,
        opened_strategy: row.opened_strategy, intent_note: row.intent_note }) ||
      !sameQuantity(Number(row.quantity), Math.abs(Number(matching[0].size)))) return;
  return { symbol, side, positionUid: String(row.position_uid), entryId: String(row.entry_order_id),
    quantity: Math.abs(Number(matching[0].size)) };
}

function sameQuantity(a: number, b: number) {
  return Number.isFinite(a) && Number.isFinite(b) && a > 0 && b > 0 &&
    Math.abs(a - b) <= Number.EPSILON * 8 * Math.max(a,b);
}

type Target = Leg & NonNullable<Awaited<ReturnType<typeof managedRemainder>>>;

// Capture the local lifecycle even when the exchange read that failed protection
// is still unavailable. The queued quantity is a ceiling, never an order size.
export async function latchLegReduction(db: Client, environment: string,
    input: { symbol:string; side:Leg["side"]; positionUid?:string; haltReason:string; entryId?:string }) {
  const tx = await db.transaction("write");
  try {
    const { symbol, side, positionUid, haltReason } = input;
    const row = (await tx.execute({sql:`SELECT entry_order_id,quantity FROM positions
      WHERE position_uid=? AND exchange=? AND symbol=? AND side=?`,
      args:[positionUid ?? null,environment.split(":")[0],symbol,side]})).rows[0];
    const quantity = Number(row?.quantity);
    if (positionUid && row?.entry_order_id && Number.isFinite(quantity) && quantity > 0 &&
        (!input.entryId || input.entryId === row.entry_order_id)) {
      const target: Target = {environment, symbol, contract:symbol+"_USDT", side, positionUid,
        entryId:String(row.entry_order_id), quantity};
      await tx.execute({sql:"INSERT OR IGNORE INTO system_config(key,value,updated_at) VALUES(?,?,?)",
        args:[prefix+positionUid,JSON.stringify(target),new Date().toISOString()]});
    }
    await latchAccountHalt(tx as unknown as Client,haltReason,true,{closeScope:"leg"});
    await tx.commit();
  } finally { tx.close(); }
}

async function reconciled(db: Client, target: Target, quantity: number) {
  if (target.environment !== quantEnvironment().id || !Number.isFinite(target.quantity) ||
      (quantity > target.quantity && !sameQuantity(quantity,target.quantity)) ||
      (await pendingQuantOrders(db,target.symbol)).length) return false;
  // A terminal intent alone is not proof that its fill reached the position ledger.
  if ((await db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='quant_order_intents'")).rows.length) {
    const missing = await db.execute({sql:`SELECT 1 FROM quant_order_intents q
      WHERE environment=? AND symbol=? AND action='close' AND status='completed'
      AND json_extract(context_json,'$.position.position_uid')=?
      AND NOT EXISTS (SELECT 1 FROM trades t WHERE t.position_uid=? AND t.order_id=q.order_id
        AND t.type='close' AND t.status='filled') LIMIT 1`,
      args:[target.environment,target.symbol,target.positionUid,target.positionUid]});
    if (missing.rows.length) return false;
  }
  const {rows} = await db.execute({sql:`SELECT order_id,type,quantity,status,symbol,side FROM trades
    WHERE position_uid=?`,args:[target.positionUid]});
  // Older managed positions can predate the fill ledger. Never infer a partial
  // execution from a smaller snapshot alone.
  if (!rows.length) return sameQuantity(quantity,target.quantity);
  if (!rows.some(r=>r.type==="open" && r.order_id===target.entryId) ||
      rows.some(r=>r.status!=="filled" || r.symbol!==target.symbol || r.side!==target.side ||
        (r.type!=="open" && r.type!=="close") || !(Number(r.quantity)>0))) return false;
  return sameQuantity(rows.reduce((n,r)=>n+(r.type==="open"?1:-1)*Number(r.quantity),0),quantity);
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
  if (target.positionUid !== fill.positionUid || target.symbol !== fill.symbol || target.contract !== fill.symbol + "_USDT" ||
      target.side !== fill.side) return false;
  const owner = await managedRemainder(db,client,target);
  return owner?.positionUid === fill.positionUid && owner.entryId === target.entryId &&
    sameQuantity(owner.quantity,Number(fill.quantity)) && await reconciled(db,target,owner.quantity);
}

// Bind the retry to one lifecycle. An account-wide sweep would also close unowned exchange legs.
export async function requestNativeReduction(db: Client, client: IExchangeClient,
    environment: string, contract: string, side: Leg["side"]) {
  const leg = { environment, contract, side };
  const owner = await managedRemainder(db, client, leg);
  if (!owner || environment !== quantEnvironment().id) return;
  await latchLegReduction(db,environment,{...owner,haltReason:nativeReductionReason});
}

export async function retryNativeReductions(db: Client, client: IExchangeClient,
    close: (args: { symbol: string; side: Leg["side"]; positionUid: string }) => Promise<unknown>) {
  const { rows } = await db.execute({ sql: "SELECT key,value FROM system_config WHERE key GLOB ?", args: [prefix + "*"] });
  const failures: unknown[] = [];
  for (const row of rows) {
    try {
      await retryOne(row);
    } catch (error) {
      // Surface failures after giving independent legs their own chance to reduce.
      failures.push(error);
    }
  }
  if (failures.length) throw failures[0];
  return !(await db.execute({ sql: "SELECT 1 FROM system_config WHERE key GLOB ?", args: [prefix + "*"] })).rows.length;

  async function retryOne(row: (typeof rows)[number]) {
    const target: Target = JSON.parse(String(row.value));
    if (target.environment !== quantEnvironment().id || row.key !== prefix + target.positionUid ||
        target.contract !== target.symbol + "_USDT") return;
    if ((await pendingQuantOrders(db, target.symbol)).length) return;
    const owner = await managedRemainder(db, client, target);
    if (owner && owner.positionUid === target.positionUid && owner.entryId === target.entryId &&
        target.environment === quantEnvironment().id) {
      const orders = await client.getOpenOrders(target.contract);
      if (!Array.isArray(orders) || orders.length || !await reconciled(db,target,owner.quantity)) return;
      await runOwnedClose(db,client,owner,async()=>{
        const current = (await db.execute({sql:"SELECT entry_order_id,quantity FROM positions WHERE position_uid=?",
          args:[owner.positionUid]})).rows[0];
        if (current?.entry_order_id === owner.entryId && sameQuantity(Number(current.quantity),owner.quantity) &&
            target.environment === quantEnvironment().id)
          await close({ symbol: owner.symbol, side: owner.side, positionUid: owner.positionUid });
      });
    }
    if (client.getOpenConditionalOrders && !(await pendingQuantOrders(db, target.symbol)).length) {
      const orders = await client.getOpenOrders(target.contract);
      const conditional = await client.getOpenConditionalOrders(target.contract);
      if (!Array.isArray(orders) || orders.length || !Array.isArray(conditional) || conditional.length) return;
      const fresh = await client.getPositions(2, { forceRefresh: true });
      validateExchangePositions(fresh);
      if (target.environment !== quantEnvironment().id ||
          fresh.some(p => Number(p.size) !== 0 && (!p.contract || (p.contract === target.contract &&
            String(p.positionSide ?? p.posSide).toLowerCase() !== (target.side === "long" ? "short" : "long"))))) return;
      await db.execute({ sql: `DELETE FROM system_config WHERE key=? AND value=? AND NOT EXISTS
        (SELECT 1 FROM positions WHERE position_uid=? AND ABS(CAST(quantity AS REAL))>0)`,
        args: [String(row.key), String(row.value), target.positionUid] });
    }
  }
}
