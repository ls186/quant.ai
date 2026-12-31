import type { Client } from "@libsql/client";
import type { IExchangeClient } from "./exchangeClient";
import { binanceProtectiveStop, type ProtectiveStopDetails } from "./protectiveStopDetails";
import { assertNativeProtectionPointers, initNativeProtectionJournal, nativeProtectionPrefix,
  recordFlatSubmission, restoreFlatProtectionPointers } from "./nativeProtectionJournal";
import { quantEnvironment } from "../quant/environment";
import { pendingQuantOrders } from "../quant/orderJournal";
import { validateExchangePositions } from "../utils/positionStateUtils";
import { tryAcquireTradeExecution } from "../utils/tradeExecutionLock";
import { exchangeIdentifier } from "../utils/exchangeIdentifier";

export function missingBinanceStop(error: unknown) {
  return error instanceof Error && error.message.startsWith("Binance GET /fapi/v1/algoOrder failed: 400 (code -2013)");
}

// A missing pointer cannot transfer ownership. Only an exact client ID from the
// same account's journal and a matching active conditional can repair it.
export async function restoreVisibleNativeStops(db: Client, client: IExchangeClient, environment: string) {
  if (!environment.startsWith("binance:") || !client.getOpenConditionalOrders) return;
  const orphaned = await db.execute({sql:`SELECT * FROM native_protection_intents n
    WHERE environment=? AND status IN ('submitted','identified','verified')
    AND NOT EXISTS (SELECT 1 FROM system_config WHERE key=? || n.contract || ':' || n.side)
    AND NOT EXISTS (SELECT 1 FROM positions WHERE symbol=replace(n.contract,'_USDT','') AND ABS(CAST(quantity AS REAL))>0)`,
    args:[environment,nativeProtectionPrefix]});
  if (!orphaned.rows.length) return;
  const orders = await client.getOpenConditionalOrders();
  const positions = await client.getPositions(2, {forceRefresh:true});
  validateExchangePositions(positions);
  if (!Array.isArray(orders) || quantEnvironment().id !== environment) throw new Error("无法确认旧止损归属");
  for (const row of orphaned.rows) {
    const contract = String(row.contract);
    if (positions.some(p => Number(p.size) !== 0 && (!p.contract || p.contract === contract))) continue;
    const matches = orders.filter(r => (r?.clientAlgoId ?? r?.clientOrderId) === row.client_id);
    if (matches.length !== 1) continue;
    const item = matches[0];
    const stop = item.clientAlgoId ? binanceProtectiveStop(item, contract, exchangeIdentifier(item.algoId)) : item;
    if (stop?.active !== true || !stop.id || stop.contract !== contract || stop.side !== row.side ||
        !stop.stopMarket || !stop.closeAll || !stop.markPrice || !stop.reduceOnly ||
        stop.triggerPrice !== row.price || (row.order_id && row.order_id !== stop.id)) continue;
    const key = nativeProtectionPrefix + contract + ":" + row.side;
    const pending = {clientOrderId:row.client_id, id:stop.id, price:row.price, createdAt:row.created_at};
    const tx = await db.transaction("write");
    try {
      const inserted = await tx.execute({sql:"INSERT OR IGNORE INTO system_config(key,value,updated_at) VALUES(?,?,?)",
        args:[key, JSON.stringify({environment, contract, side:row.side, pending, cleanupPending:true}), new Date().toISOString()]});
      if (!inserted.rowsAffected) continue;
      const changed = await tx.execute({sql:`UPDATE native_protection_intents SET status='identified',order_id=?,updated_at=?
        WHERE client_id=? AND status=? AND order_id IS ? AND environment=?`,
        args:[stop.id,Date.now(),row.client_id,row.status,row.order_id,environment]});
      if (changed.rowsAffected !== 1 || quantEnvironment().id !== environment) throw new Error("恢复期间止损记录变化");
      await tx.commit();
    } finally { tx.close(); }
  }
}

/** Before serving entries, resume only previously started cleanup. Never install a stop here. */
export async function resumeNativeStopCleanup(db: Client, client: IExchangeClient) {
  const environment = quantEnvironment().id;
  if (!environment.startsWith("binance:")) return;
  await initNativeProtectionJournal(db);
  await restoreFlatProtectionPointers(db, environment);
  await restoreVisibleNativeStops(db,client,environment);
  const rows = await db.execute({sql:"SELECT key,value FROM system_config WHERE key GLOB ?",args:[nativeProtectionPrefix + "*"]});
  const failures: unknown[] = [];
  for (const row of rows.rows) {
    try {
      const state = JSON.parse(String(row.value));
      if (!state.cleanupPending || !state.pending || state.pending.operation || state.id) continue;
      await assertNativeProtectionPointers(db, environment, state);
      await reconcileFlatBinanceSubmission(db, client, environment, String(row.key), String(row.value));
    } catch (error) { failures.push(error); }
  }
  if (failures.length) throw new AggregateError(failures, "旧止损清理未完成，保留待办与熔断");
}

// A flat leg and a terminal conditional are independent facts. One bounded pass per
// maintenance tick, with the original client ID retained even after locating an algo ID.
/** Exchange error indicating a conditional stop order was already auto-cancelled or filled before DELETE.
 * Callers must still independently verify terminal status via read/lookup before closing tracking. */
export function isAlreadyGoneProtectiveCancelError(err: unknown): boolean {
  const msg = String((err as any)?.message || err || "");
  const status = Number((err as any)?.status ?? (err as any)?.httpStatus ?? 0);
  return (
    status === 404 ||
    /unknown order|-2011|-2013|does not exist|not found|already closed|already cancel|51400|51603|AUTO_ORDER_NOT_FOUND|ORDER_NOT_FOUND/i.test(msg)
  );
}

export async function reconcileFlatBinanceSubmission(db: Client, client: IExchangeClient,
    environment: string, key: string, raw: string) {
  const state = JSON.parse(raw);
  const { contract, side, pending } = state;
  if (!environment.startsWith("binance:") || state.environment !== environment ||
      !/^[A-Z0-9]+_USDT$/.test(contract) || !["long","short"].includes(side) ||
      key !== nativeProtectionPrefix + contract + ":" + side || state.id || state.retiredIds?.length ||
      pending?.operation || !pending?.clientOrderId || !client.getProtectiveStopByClientId)
    throw new Error("不能按客户端标识恢复旧止损，保留追踪");
  const symbol = contract.slice(0, -5);
  const release = tryAcquireTradeExecution(symbol, false);
  if (!release) throw new Error("仓位操作进行中，保留止损追踪");
  try {
    const assertFlat = async () => {
      const orders = await client.getOpenOrders(contract);
      const positions = await client.getPositions(2, { forceRefresh:true });
      validateExchangePositions(positions);
      if (!Array.isArray(orders) || orders.length || positions.some(p => Number(p.size) !== 0 &&
          (typeof p.contract !== "string" || !/^[A-Z0-9]+_USDT$/.test(p.contract) || p.contract === contract)) ||
          (await pendingQuantOrders(db, symbol)).length ||
          (await db.execute({sql:"SELECT 1 FROM positions WHERE symbol=? AND ABS(CAST(quantity AS REAL))>0",args:[symbol]})).rows.length)
        throw new Error("合约未确认空仓或仍有待办，保留旧止损追踪");
      if (quantEnvironment().id !== environment) throw new Error("原生保护账户或交易环境不一致");
    };
    await assertFlat();

    // Bind every change to both the original intent and the exact pointer read.
    const advance = async (id?: string, terminal = false) => {
      const tx = await db.transaction("write");
      try {
        if (quantEnvironment().id !== environment) throw new Error("原生保护账户或交易环境不一致");
        const changed = await tx.execute({
          sql: `UPDATE native_protection_intents SET order_id=?,status=?,updated_at=?
                WHERE client_id=? AND environment=? AND contract=? AND side=? AND price=?
                AND order_id IS ? AND status IN ('submitted','identified')`,
          args:[id ?? null, terminal ? "closed" : id ? "identified" : "submitted", Date.now(),
            pending.clientOrderId, environment, contract, side, pending.price, pending.id ?? null],
        });
        if (changed.rowsAffected !== 1) throw new Error("旧止损提交凭证不一致，保留追踪");
        state.cleanupPending = true;
        if (id) pending.id = id;
        const next = JSON.stringify(state);
        const pointer = await tx.execute(terminal
          ? {sql:"DELETE FROM system_config WHERE key=? AND value=?",args:[key,raw]}
          : {sql:"UPDATE system_config SET value=?,updated_at=? WHERE key=? AND value=?",
            args:[next,new Date().toISOString(),key,raw]});
        if (pointer.rowsAffected !== 1) throw new Error("旧止损追踪在核对期间变化");
        await tx.commit();
        raw = next;
      } finally { tx.close(); }
    };
    if (!state.cleanupPending) await advance(pending.id);

    const check = (detail: ProtectiveStopDetails & {clientOrderId?: string}) => {
      if (!detail.id || (pending.id && detail.id !== pending.id) || detail.contract !== contract ||
          (detail.clientOrderId && detail.clientOrderId !== pending.clientOrderId) ||
          detail.side !== side || typeof detail.active !== "boolean" || detail.unresolvedTrigger ||
          !detail.stopMarket || !detail.reduceOnly || !detail.closeAll || !detail.markPrice ||
          detail.triggerPrice !== pending.price)
        throw new Error("迟到止损与原始委托不一致，保留追踪");
      return detail;
    };
    const lookup = async () => {
      try {
        const found = await client.getProtectiveStopByClientId!(contract, pending.clientOrderId);
        if (found) return check(found);
      } catch (error) { if (!missingBinanceStop(error)) throw error; }
      if (pending.id) {
        try {
          const found = await client.getProtectiveStop!(contract, pending.id);
          if (found) return check(found);
        } catch (error) { if (!missingBinanceStop(error)) throw error; }
      }
      return null;
    };
    let detail = await lookup();
    if (!detail && client.getOpenConditionalOrders) {
      const list = await client.getOpenConditionalOrders(contract);
      if (!Array.isArray(list)) throw new Error("条件单列表无效，保留追踪");
      const matches = list.filter(r => (r?.clientAlgoId ?? r?.clientOrderId) === pending.clientOrderId);
      if (matches.length > 1) throw new Error("迟到止损客户端标识不唯一");
      const item = matches[0];
      if (item && !state.cancelRequested) {
        const found = item.clientAlgoId ? binanceProtectiveStop(item, contract, exchangeIdentifier(item.algoId)) : item;
        if (found?.active) detail = check(found);
      }
    }
    if (!detail) {
      await recordFlatSubmission(db, client, environment, key, raw);
      throw new Error("原生保护终态未知，保留追踪，禁止重复提交");
    }
    if (detail.active) {
      state.cancelRequested = true;
      await advance(detail.id);
      await assertFlat();
      if (!(await db.execute({sql:"SELECT 1 FROM system_config WHERE key=? AND value=?",args:[key,raw]})).rows.length)
        throw new Error("撤单前追踪已变化，保留追踪");
      let cancelErr: unknown = null;
      try {
        await client.cancelProtectiveStop!(contract, detail.id);
      } catch (err) {
        if (!isAlreadyGoneProtectiveCancelError(err)) throw err;
        cancelErr = err;
      }
      detail = await lookup();
      if (!detail || detail.active) {
        if (cancelErr) throw cancelErr;
        throw new Error("原生止损撤单终态未确认，保留追踪");
      }
    }
    await advance(detail.id, true);
  } finally { release(); }
}
