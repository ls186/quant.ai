import type { Client } from "@libsql/client";
import type { IExchangeClient } from "./exchangeClient";
import { latchAccountHalt } from "./accountSafety";
import { isExternalObserveOnlyPosition } from "./externalPositionPolicy";
import { quantEnvironment } from "../quant/environment";
import { pendingQuantOrders } from "../quant/orderJournal";
import { validateExchangePositions } from "../utils/positionStateUtils";
import { runOwnedClose } from "./automaticCloseGuard";
import { protectiveStopMatches, type ProtectiveStopDetails } from "./protectiveStopDetails";
import { missingBinanceStop } from "./nativeProtectionCleanup";
import { addOrderQuantities, snapOrderQuantityToLot, subtractOrderQuantity } from "../utils/orderUtils";
import type { NativeProtectionLeg } from "./nativeProtection";
import { currentReductionSql, nativeReductionDispatch, pendingLegCloseSql, versionArgs, type ReductionVersion } from "./nativeReductionDispatch";
import { OrderNotSubmittedError } from "./orderSubmissionError";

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
        opened_strategy: row.opened_strategy, intent_note: row.intent_note })) return;
  const quantity = Math.abs(Number(matching[0].size));
  if (Number(row.quantity) !== quantity) {
    const info = await client.getContractInfo?.(contract);
    const step = Number(info?.marketLotSize ?? info?.lotSize ?? info?.order_size_round);
    if (snapOrderQuantityToLot(Number(row.quantity),step) !== quantity) return;
  }
  return { symbol, side, positionUid: String(row.position_uid), entryId: String(row.entry_order_id),
    quantity, local:row, position:matching[0] };
}

type Target = Leg & NativeProtectionLeg & {clockRejections?:number};

// Capture the local lifecycle even when the exchange read that failed protection
// is still unavailable. The queued quantity is a ceiling, never an order size.
type ReductionInput = { symbol:string; side:Leg["side"]; positionUid?:string; haltReason:string; entryId?:string; quantity?:number };
export async function latchLegReduction(db: Client, environment: string, input: ReductionInput) {
  await latchVersionedLegReduction(db,environment,input);
}

export async function latchVersionedLegReduction(db: Client, environment: string, input: ReductionInput) {
  const tx = await db.transaction("write");
  try {
    const { symbol, side, positionUid, haltReason } = input;
    const row = (await tx.execute({sql:`SELECT entry_order_id,quantity FROM positions
      WHERE position_uid=? AND exchange=? AND symbol=? AND side=?`,
      args:[positionUid ?? null,environment.split(":")[0],symbol,side]})).rows[0];
    const quantity = Number(row?.quantity);
    if (positionUid && row?.entry_order_id && Number.isFinite(quantity) && quantity > 0 &&
        (input.entryId === undefined || input.entryId === row.entry_order_id) &&
        (input.quantity === undefined || input.quantity === quantity)) {
      const target: Target = {environment, symbol, contract:symbol+"_USDT", side, positionUid,
        entryId:String(row.entry_order_id), quantity};
      await tx.execute({sql:"INSERT OR IGNORE INTO system_config(key,value,updated_at) VALUES(?,?,?)",
        args:[prefix+positionUid,JSON.stringify(target),new Date().toISOString()]});
    }
    await latchAccountHalt(tx as unknown as Client,haltReason,true,{closeScope:"leg"});
    const stored = positionUid && (await tx.execute({sql:"SELECT id,key,value,updated_at FROM system_config WHERE key=?",
      args:[prefix+positionUid]})).rows[0];
    await tx.commit();
    return stored ? versionOf(stored) : undefined;
  } finally { tx.close(); }
}

async function blocked(db: Client, target: Target, ownId?: string, allowRevocation=false) {
  return (await pendingQuantOrders(db,target.symbol)).some(order => {
    if (order.environment !== target.environment || order.client_order_id === ownId) return false;
    const {position,nativeReductionId} = JSON.parse(order.context_json);
    if (allowRevocation && order.action==="close" && order.status==="prepared" && nativeReductionId) return false;
    return order.action !== "close" || !position?.position_uid || position.position_uid === target.positionUid ||
      position.side !== (target.side === "long" ? "short" : "long");
  });
}

async function reconciled(db: Client, target: Target, quantity: number, ownId?:string) {
  if (target.environment !== quantEnvironment().id || !Number.isFinite(target.quantity) ||
      quantity > target.quantity ||
      await blocked(db,target,ownId)) return false;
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
  if (!rows.length) return quantity === target.quantity;
  if (!rows.some(r=>r.type==="open" && r.order_id===target.entryId) ||
      rows.some(r=>r.status!=="filled" || r.symbol!==target.symbol || r.side!==target.side ||
        (r.type!=="open" && r.type!=="close") || !(Number(r.quantity)>0))) return false;
  const total = (type:string) => addOrderQuantities(rows.filter(r=>r.type===type).map(r=>Number(r.quantity)));
  return subtractOrderQuantity(total("open"),total("close")) === quantity;
}

/** The synchronous GTX fallback may act only on the same loss and ownership
 * already recorded by protection maintenance, never on a general sync error. */
export async function captureNativeRemainder(db:Client, client:IExchangeClient,
    fill:{symbol:string;side:Leg["side"];positionUid?:string;quantity?:number}, expected?:ReductionVersion) {
  if (!fill.positionUid || !(Number(fill.quantity)>0)) return false;
  const key = prefix + fill.positionUid;
  const row = (await db.execute({sql:"SELECT id,key,value,updated_at FROM system_config WHERE key=?",args:[key]})).rows[0];
  if (!row || (expected && (expected.id !== String(row.id) || expected.value !== row.value ||
      expected.updatedAt !== row.updated_at))) return false;
  const target = JSON.parse(String(row.value));
  if (target.positionUid !== fill.positionUid || target.symbol !== fill.symbol || target.contract !== fill.symbol + "_USDT" ||
      target.side !== fill.side) return false;
  const owner = await managedRemainder(db,client,target);
  return owner?.positionUid === fill.positionUid && owner.entryId === target.entryId &&
    owner.quantity === Number(fill.quantity) && await reconciled(db,target,owner.quantity) &&
    {owner,target,version:versionOf(row)};
}

function versionOf(row: Record<string,unknown>): ReductionVersion {
  return {id:String(row.id),key:String(row.key),value:String(row.value),updatedAt:String(row.updated_at)};
}

type Captured = {owner:NonNullable<Awaited<ReturnType<typeof managedRemainder>>>; target:Target; version:ReductionVersion};

export async function runNativeReduction<T>(db:Client,client:IExchangeClient,
    {owner,target,version}:Captured,close:()=>Promise<T>, releaseEntry?:()=>void) {
  // One fresh, independently authorized attempt after a timestamp rejection.
  // Keep the target and halt on repeated rejection, including across restart.
  const clockRejections = target.clockRejections ?? 0;
  if (clockRejections !== 0 && clockRejections !== 1) return;
  const verify = async (ownId?:string) => {
    if (target.environment !== quantEnvironment().id ||
        !await reconciled(db,target,owner.quantity,ownId) ||
        !await clearForLeg(client,target) || await restored(db,client,target,owner) ||
        !(await db.execute({sql:"SELECT 1 WHERE "+currentReductionSql,args:versionArgs(version)})).rows.length)
      throw new OrderNotSubmittedError("降险目标已变化、保护已恢复或订单尚待核验");
  };
  return runOwnedClose(db,client,owner,async()=>{
    releaseEntry?.();
    try { await verify(); }
    catch (error) { if (error instanceof OrderNotSubmittedError) return; throw error; }
    return nativeReductionDispatch.run({version,clockRejections,positionUid:owner.positionUid,environment:target.environment,
      entryId:owner.entryId,quantity:owner.quantity,side:owner.side,verify},close);
  });
}

// Bind the retry to one lifecycle. An account-wide sweep would also close unowned exchange legs.
export async function requestNativeReduction(db: Client, client: IExchangeClient,
    environment: string, contract: string, side: Leg["side"]) {
  const leg = { environment, contract, side };
  const owner = await managedRemainder(db, client, leg);
  if (!owner || environment !== quantEnvironment().id) return;
  await latchLegReduction(db,environment,{...owner,haltReason:nativeReductionReason});
}

// Ordinary orders are normalized by the adapters. Conditional orders retain
// the venue's wire fields. A buy/sell direction alone never proves ownership.
function oppositeReduction(order: any, target: Target, conditional: boolean) {
  if (!order || typeof order !== "object") return false;
  const opposite = target.side === "long" ? "short" : "long";
  const exit = opposite === "short" ? "buy" : "sell";
  const venue = target.environment.split(":")[0];
  const reduces = order.reduceOnly === true || order.is_reduce_only === true;
  if (order.contract === target.contract) {
    const side = String(order.positionSide ?? order.posSide ?? "").toLowerCase();
    if (side && side !== opposite) return false;
    if (order.side && ![exit,opposite].includes(String(order.side).toLowerCase())) return false;
    if (conditional && order.side === opposite && order.id && order.reduceOnly !== false &&
        order.is_reduce_only !== false && order.size === undefined) return true;
    return side === opposite && reduces &&
      (order.size == null || Number(order.size) * (exit === "buy" ? 1 : -1) > 0);
  }
  if (!conditional) return false;
  if (venue === "gate") {
    const initial = order.initial;
    return initial?.contract === target.contract && initial.auto_size === "close_"+opposite &&
      initial.reduce_only === true;
  }
  if (String(order.side).toLowerCase() !== exit) return false;
  if (venue === "binance") return order.symbol === target.symbol+"USDT" &&
    order.positionSide === opposite.toUpperCase() && (order.closePosition === true || reduces);
  return venue === "okx" && order.instId === target.symbol+"-USDT-SWAP" && order.posSide === opposite &&
    (order.closeFraction === "1" || order.reduceOnly === "true" || reduces);
}

async function clearForLeg(client: IExchangeClient, target: Target) {
  const orders = await client.getOpenOrders(target.contract);
  const conditional = await client.getOpenConditionalOrders?.(target.contract);
  return Array.isArray(orders) && orders.every(o=>oppositeReduction(o,target,false)) &&
    Array.isArray(conditional) && conditional.every(o=>oppositeReduction(o,target,true));
}

// Read only this leg. Running account maintenance here could install stops or
// turn an unrelated exception into a second close decision.
async function restored(db: Client, client: IExchangeClient, target: Target,
    owner: NonNullable<Awaited<ReturnType<typeof managedRemainder>>>) {
  const {contract, side, environment} = target;
  const pointer = (await db.execute({sql:"SELECT value FROM system_config WHERE key=?",
    args:["safety:native_stop:"+contract+":"+side]})).rows[0];
  const state = pointer && JSON.parse(String(pointer.value));
  if (state && (state.environment !== environment || state.contract !== contract || state.side !== side))
    throw Error("原生止损指针归属不一致");
  const { getRequiredNativeStopPrice } = await import("./nativeProtection");
  const matches = async (stop: ProtectiveStopDetails | null, id?:string) => {
    if (!stop?.active || !stop.id || (id && stop.id !== id)) return false;
    const price = await getRequiredNativeStopPrice(db,client,owner.position,side,[owner.local],
      {hasExistingTrackedStop: Boolean(state?.id && !state.pending && !state.cleanupPending)});
    return protectiveStopMatches(stop,{contract,side,price});
  };
  for (const id of new Set([state?.id,state?.pending?.id])) {
    if (!id || !client.getProtectiveStop) continue;
    const stop = await client.getProtectiveStop(contract,id).catch(error => {
      if (environment.startsWith("binance:") && missingBinanceStop(error)) return null;
      throw error;
    });
    if (await matches(stop,id)) return true;
  }
  if (client.findProtectiveStop) return matches(await client.findProtectiveStop(contract,side));
  if (state?.pending?.clientOrderId && client.getProtectiveStopByClientId)
    return matches(await client.getProtectiveStopByClientId(contract,state.pending.clientOrderId),state.pending.id);
  return false;
}

export async function retryNativeReductions(db: Client, client: IExchangeClient,
    close: (args: { symbol: string; side: Leg["side"]; positionUid: string }) => Promise<unknown>) {
  const { rows } = await db.execute({ sql: "SELECT id,key,value,updated_at FROM system_config WHERE key GLOB ?", args: [prefix + "*"] });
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
    if (await blocked(db,target,undefined,true)) return;
    const version = versionOf(row);
    const remove = `DELETE FROM system_config WHERE id=? AND key=? AND value=? AND updated_at=? AND NOT ${pendingLegCloseSql(true)}`;
    const args = [...versionArgs(version),target.environment,target.positionUid];
    const owner = await managedRemainder(db, client, target);
    if (owner && owner.positionUid === target.positionUid && owner.entryId === target.entryId &&
        target.environment === quantEnvironment().id) {
      if (await restored(db,client,target,owner)) {
        if (target.environment === quantEnvironment().id)
          await db.execute({sql:`${remove} AND EXISTS
            (SELECT 1 FROM positions WHERE position_uid=? AND entry_order_id=? AND quantity=?)`,
            args:[...args,owner.positionUid,owner.entryId,owner.local.quantity]});
        return;
      }
      if (!await reconciled(db,target,owner.quantity) ||
          !await clearForLeg(client,target) || target.environment !== quantEnvironment().id) return;
      // Repair historical binary subtraction drift only after the exact fill
      // ledger and live size agree, so every downstream guard sees the same lot.
      if (Number(owner.local.quantity) !== owner.quantity) {
        const repaired = await db.execute({sql:`UPDATE positions SET quantity=? WHERE position_uid=?
          AND entry_order_id=? AND quantity=? AND symbol=? AND side=?`,
          args:[owner.quantity,owner.positionUid,owner.entryId,owner.local.quantity,owner.symbol,owner.side]});
        if (!repaired.rowsAffected) return;
      }
      await runNativeReduction(db,client,{owner,target,version},() =>
        close({ symbol: owner.symbol, side: owner.side, positionUid: owner.positionUid }));
    }
    if (client.getOpenConditionalOrders && !await blocked(db,target)) {
      if (!await clearForLeg(client,target)) return;
      const fresh = await client.getPositions(2, { forceRefresh: true });
      validateExchangePositions(fresh);
      if (target.environment !== quantEnvironment().id ||
          fresh.some(p => Number(p.size) !== 0 && (!p.contract || (p.contract === target.contract &&
            String(p.positionSide ?? p.posSide).toLowerCase() !== (target.side === "long" ? "short" : "long"))))) return;
      await db.execute({ sql: `${remove} AND NOT EXISTS
        (SELECT 1 FROM positions WHERE position_uid=? AND ABS(CAST(quantity AS REAL))>0)`,
        args: [...args, target.positionUid] });
    }
  }
}
