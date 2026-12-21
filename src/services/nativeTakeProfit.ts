import type { Client } from "@libsql/client";
import type { IExchangeClient } from "./exchangeClient";
import { quantEnvironment } from "../quant/environment";
import { alignOrderPrice } from "../utils/orderUtils";
import { createLogger } from "../utils/loggerUtils";
import { buildCrossExchangeClientOrderId } from "./exchangeCapabilities";
import { isExternalObserveOnlyPosition } from "./externalPositionPolicy";

export const nativeTakeProfitPrefix = "safety:native_tp:";
const logger = createLogger({ name: "native-take-profit", level: "info" });

export interface NativeTakeProfitSyncResult {
  synced: boolean;
  action: "placed" | "replaced" | "unchanged" | "cleared" | "unsupported" | "failed";
  orderId: string | null;
  triggerPrice: number | null;
  warning?: string;
}

function newNativeTpClientId(contract: string): string {
  return buildCrossExchangeClientOrderId("tp", contract, 5);
}

function isBenignCancelTpError(error: unknown): boolean {
  const msg = String((error as any)?.message || error || "").toLowerCase();
  return (
    msg.includes("-2011") ||
    msg.includes("51400") ||
    msg.includes("51603") ||
    msg.includes("order_not_found") ||
    msg.includes("auto_order_not_found") ||
    msg.includes("unknown order") ||
    msg.includes("does not exist") ||
    msg.includes("not found")
  );
}

function isDuplicateNativeTpError(error: unknown): boolean {
  const msg = String((error as any)?.message || error || "").toLowerCase();
  return (
    msg.includes("-4130") ||
    msg.includes("51279") ||
    msg.includes("51280") ||
    msg.includes("already exists") ||
    msg.includes("duplicate")
  );
}

/**
 * 同步单个合约方向的币安原生全平止盈条件单 (TAKE_PROFIT_MARKET, closePosition=true, MARK_PRICE)。
 * - 若 takeProfitPrice 为正数：存在旧单且价位不同先撤旧单再按新价位重建，并回查核实真实触发价；
 * - 若 takeProfitPrice 为 null/0：自动撤销交易所残留的原生止盈单并清理追踪记录；
 * - 止盈同步失败只告警并返回 synced=false，绝不触发账户熔断。
 */
export async function syncNativeTakeProfitForContract(
  db: Client,
  client: Pick<
    IExchangeClient,
    "placeNativeTakeProfit" | "findNativeTakeProfit" | "cancelNativeTakeProfit" | "getContractInfo"
  >,
  params: {
    contract: string;
    side: "long" | "short";
    takeProfitPrice: number | null;
    contractInfo?: any;
    persistToSystemConfig?: boolean;
    prefetchedExisting?: { id: string; contract: string; side: "long" | "short"; triggerPrice: number; active: boolean } | null;
  },
): Promise<NativeTakeProfitSyncResult> {
  if (
    typeof client.placeNativeTakeProfit !== "function" ||
    typeof client.findNativeTakeProfit !== "function" ||
    typeof client.cancelNativeTakeProfit !== "function"
  ) {
    return {
      synced: false,
      action: "unsupported",
      orderId: null,
      triggerPrice: null,
      warning: "当前交易所适配器未启用原生止盈条件单，仅由本地监控触价止盈",
    };
  }

  const { contract, side } = params;
  const persist = params.persistToSystemConfig !== false;
  const key = `${nativeTakeProfitPrefix}${contract}:${side}`;
  const envId = quantEnvironment().id;

  const readStored = async (): Promise<{ id?: string; price?: number } | null> => {
    if (!persist) return null;
    try {
      const r = await db.execute({ sql: "SELECT value FROM system_config WHERE key=?", args: [key] });
      return r.rows[0]?.value ? JSON.parse(String(r.rows[0].value)) : null;
    } catch {
      return null;
    }
  };
  const writeStored = async (val: { id: string; price: number } | null) => {
    if (!persist) return;
    try {
      if (!val) {
        await db.execute({ sql: "DELETE FROM system_config WHERE key=?", args: [key] });
      } else {
        await db.execute({
          sql: "INSERT INTO system_config (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at",
          args: [
            key,
            JSON.stringify({ id: val.id, price: val.price, contract, side, environment: envId, updatedAt: new Date().toISOString() }),
            new Date().toISOString(),
          ],
        });
      }
    } catch {}
  };

  try {
    const existing = params.prefetchedExisting !== undefined
      ? params.prefetchedExisting
      : await client.findNativeTakeProfit(contract, side);
    const stored = await readStored();

    // 情况 1：清空止盈（takeProfitPrice 为 null 或 <= 0）
    if (params.takeProfitPrice === null || !(Number(params.takeProfitPrice) > 0)) {
      const idsToCancel = new Set<string>();
      if (existing?.id) idsToCancel.add(existing.id);
      if (stored?.id) idsToCancel.add(String(stored.id));
      for (const id of idsToCancel) {
        try {
          await client.cancelNativeTakeProfit(contract, id);
        } catch (err) {
          if (!isBenignCancelTpError(err)) throw err;
        }
      }
      await writeStored(null);
      return { synced: true, action: "cleared", orderId: null, triggerPrice: null };
    }

    // 情况 2：设置 / 修改止盈
    const info = params.contractInfo ?? (await client.getContractInfo?.(contract).catch(() => undefined));
    const tick = Number(info?.priceTick ?? info?.tickSize ?? info?.order_price_round ?? 0) || 0;
    const rawTp = Number(params.takeProfitPrice);
    const alignedTp = tick > 0 ? alignOrderPrice(rawTp, tick, side === "long" ? "down" : "up") : rawTp;
    const tol = Math.max(tick > 0 ? tick * 0.55 : 0, alignedTp * 1e-5, 1e-8);

    if (existing?.active && Math.abs(existing.triggerPrice - alignedTp) <= tol) {
      if (!stored || stored.id !== existing.id || Number(stored.price) !== existing.triggerPrice) {
        await writeStored({ id: existing.id, price: existing.triggerPrice });
      }
      return { synced: true, action: "unchanged", orderId: existing.id, triggerPrice: existing.triggerPrice };
    }

    let replaced = false;
    if (existing?.id) {
      await client.cancelNativeTakeProfit(contract, existing.id);
      replaced = true;
    }

    let newId: string;
    try {
      newId = await client.placeNativeTakeProfit(contract, side, alignedTp, newNativeTpClientId(contract));
    } catch (err) {
      const errMsg = String((err as any)?.message || err);
      // 同向已存在全平止盈条件单（如 Binance -4130 / OKX / Gate 冲突）时，查出撤掉再重试一次
      if (isDuplicateNativeTpError(err)) {
        const stale = await client.findNativeTakeProfit(contract, side).catch(() => null);
        if (stale?.id) {
          await client.cancelNativeTakeProfit(contract, stale.id);
          replaced = true;
          newId = await client.placeNativeTakeProfit(contract, side, alignedTp, newNativeTpClientId(contract));
        } else {
          throw err;
        }
      } else {
        throw err;
      }
    }

    const verified = await client.findNativeTakeProfit(contract, side).catch(() => null);
    const finalId = verified?.id || newId;
    const finalPrice = verified?.triggerPrice ?? alignedTp;
    await writeStored({ id: finalId, price: finalPrice });
    logger.info(
      { contract, side, orderId: finalId, triggerPrice: finalPrice, replaced },
      replaced ? "已撤旧并重建交易所原生止盈单" : "已挂出交易所原生止盈单",
    );
    return {
      synced: true,
      action: replaced ? "replaced" : "placed",
      orderId: finalId,
      triggerPrice: finalPrice,
    };
  } catch (error: any) {
    const warning = String(error?.message || error);
    logger.warn({ contract, side, takeProfitPrice: params.takeProfitPrice, warning }, "交易所原生止盈单同步失败（不影响止损与本地触价止盈）");
    return {
      synced: false,
      action: "failed",
      orderId: null,
      triggerPrice: null,
      warning,
    };
  }
}

/**
 * 后台周期兜底巡检：将所有在持加密仓位的 profit_target 与交易所原生 TAKE_PROFIT_MARKET 对齐，
 * 并清理已平仓残留的 safety:native_tp:* 记录。全程静默告警，绝不抛出异常或触发熔断。
 */
export async function syncAllCryptoNativeTakeProfits(db: Client, client: IExchangeClient): Promise<void> {
  if (
    typeof client.placeNativeTakeProfit !== "function" ||
    typeof client.findNativeTakeProfit !== "function" ||
    typeof client.cancelNativeTakeProfit !== "function"
  ) {
    return;
  }
  try {
    const posRes = await db.execute(
      "SELECT position_uid, symbol, side, profit_target, source, opened_strategy, intent_note FROM positions WHERE ABS(CAST(quantity AS REAL)) > 0",
    );
    const byKey = new Map<
      string,
      {
        symbol: string;
        contract: string;
        side: "long" | "short";
        tps: Array<number | null>;
        rows: Array<Record<string, any>>;
      }
    >();
    for (const row of posRes.rows as any[]) {
      const sym = String(row.symbol || "").trim().toUpperCase().replace(/[_-]?USDT$/i, "");
      if (!sym) continue;
      const contract = `${sym}_USDT`;
      const side: "long" | "short" = String(row.side || "").toLowerCase() === "short" ? "short" : "long";
      const key = `${contract}:${side}`;
      const tp = Number(row.profit_target) > 0 ? Number(row.profit_target) : null;
      const entry = byKey.get(key) || { symbol: sym, contract, side, tps: [], rows: [] };
      entry.tps.push(tp);
      entry.rows.push(row);
      byKey.set(key, entry);
    }

    // 同步当前在持仓位（支持用户在交易所手动改止盈/撤止盈的反向同步，且对外部仅观测仓只读观测不覆写）
    const envId = quantEnvironment().id;
    for (const item of byKey.values()) {
      const cfgKey = `${nativeTakeProfitPrefix}${item.contract}:${item.side}`;
      const storedRow = await db.execute({ sql: "SELECT value FROM system_config WHERE key=?", args: [cfgKey] }).catch(() => ({ rows: [] }));
      let stored: { id?: string; price?: number } | null = null;
      try {
        stored = storedRow.rows[0]?.value ? JSON.parse(String(storedRow.rows[0].value)) : null;
      } catch {}

      const existing = await client.findNativeTakeProfit(item.contract, item.side).catch(() => null);
      const isObserveOnly = item.rows.length > 0 && item.rows.every((r) => isExternalObserveOnlyPosition(r));

      // 情况 A：外部手动仅观测仓 -> 仅以交易所实际止盈单为准反向同步本地展示，绝不下单或撤单
      if (isObserveOnly) {
        if (existing?.active && Number(existing.triggerPrice) > 0) {
          const exTp = Number(existing.triggerPrice);
          await db.execute({
            sql: "UPDATE positions SET profit_target = ? WHERE symbol = ? AND side = ? AND ABS(CAST(quantity AS REAL)) > 0",
            args: [exTp, item.symbol, item.side],
          });
          await db.execute({
            sql: "INSERT INTO system_config (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at",
            args: [
              cfgKey,
              JSON.stringify({ id: existing.id, price: exTp, contract: item.contract, side: item.side, environment: envId, updatedAt: new Date().toISOString() }),
              new Date().toISOString(),
            ],
          }).catch(() => {});
        } else {
          if (item.tps.some((v) => v !== null && v > 0)) {
            await db.execute({
              sql: "UPDATE positions SET profit_target = NULL WHERE symbol = ? AND side = ? AND ABS(CAST(quantity AS REAL)) > 0",
              args: [item.symbol, item.side],
            });
          }
          if (stored) await db.execute({ sql: "DELETE FROM system_config WHERE key=?", args: [cfgKey] }).catch(() => {});
        }
        continue;
      }

      // A closePosition order covers the entire net position. Never change it
      // from a mixed snapshot until ownership has been reconciled.
      if (item.rows.some(r => isExternalObserveOnlyPosition(r))) {
        logger.warn({ contract: item.contract, side: item.side }, "仅观测仓与策略仓并存，保留交易所现有止盈");
        continue;
      }
      const validTps = item.tps.filter((v): v is number => v !== null && v > 0);
      const targetTp =
        validTps.length === item.tps.length && validTps.length > 0
          ? (item.side === "long" ? Math.min(...validTps) : Math.max(...validTps))
          : null;

      // 情况 B：托管仓位检测用户在币安 App 手动新增/替换了原生止盈单（existing.id 与本地已追踪 stored.id 不同）
      if (existing?.active && Number(existing.triggerPrice) > 0) {
        const exTp = Number(existing.triggerPrice);
        const localUnchangedSinceSync =
          !stored?.price || (targetTp !== null && Math.abs(targetTp - Number(stored.price)) <= Math.max(1e-6, exTp * 1e-4));
        const exchangeOrderReplaced = Boolean(existing.id && stored?.id && existing.id !== stored.id);
        const exchangeNewWhenLocalEmpty = targetTp === null && !stored?.id;
        if ((exchangeOrderReplaced && localUnchangedSinceSync) || exchangeNewWhenLocalEmpty) {
          logger.info(
            { contract: item.contract, side: item.side, prevId: stored?.id || null, newId: existing.id, newTp: exTp },
            "检测到用户在交易所手动调整原生止盈单，已反向同步到本地 profit_target",
          );
          await db.execute({
            sql: "UPDATE positions SET profit_target = ? WHERE symbol = ? AND side = ? AND ABS(CAST(quantity AS REAL)) > 0",
            args: [exTp, item.symbol, item.side],
          });
          await db.execute({
            sql: "INSERT INTO system_config (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at",
            args: [
              cfgKey,
              JSON.stringify({ id: existing.id, price: exTp, contract: item.contract, side: item.side, environment: envId, updatedAt: new Date().toISOString() }),
              new Date().toISOString(),
            ],
          }).catch(() => {});
          continue;
        }
      } else if (!existing && stored?.id && targetTp !== null && stored.price && Math.abs(targetTp - Number(stored.price)) <= Math.max(1e-6, targetTp * 1e-4)) {
        // 情况 C：之前已同步交易所原生止盈，且本地目标价未变，但交易所挂单已消失（用户在币安 App 撤掉了止盈）-> 反向清空本地止盈及 manualProtection.takeProfit
        logger.info(
          { contract: item.contract, side: item.side, removedId: stored.id, prevTp: stored.price },
          "检测到交易所原生止盈单已被外部撤销，已反向清空本地 profit_target",
        );
        const tpRows = await db.execute({
          sql: "SELECT position_uid, id, intent_note FROM positions WHERE symbol = ? AND side = ? AND ABS(CAST(quantity AS REAL)) > 0",
          args: [item.symbol, item.side],
        });
        for (const r of tpRows.rows as any[]) {
          let nextNote: string | null = null;
          if (r?.intent_note) {
            try {
              const parsed = JSON.parse(String(r.intent_note));
              if (parsed && typeof parsed === "object" && parsed.manualProtection && typeof parsed.manualProtection === "object" && "takeProfit" in parsed.manualProtection) {
                parsed.manualProtection.takeProfit = null;
                parsed.manualProtection.updatedAt = new Date().toISOString();
                nextNote = JSON.stringify(parsed);
              }
            } catch {}
          }
          if (nextNote !== null) {
            await db.execute({
              sql: r.position_uid
                ? "UPDATE positions SET profit_target = NULL, intent_note = ? WHERE position_uid = ?"
                : "UPDATE positions SET profit_target = NULL, intent_note = ? WHERE id = ?",
              args: [nextNote, r.position_uid || r.id],
            });
          } else {
            await db.execute({
              sql: r.position_uid
                ? "UPDATE positions SET profit_target = NULL WHERE position_uid = ?"
                : "UPDATE positions SET profit_target = NULL WHERE id = ?",
              args: [r.position_uid || r.id],
            });
          }
        }
        await db.execute({ sql: "DELETE FROM system_config WHERE key=?", args: [cfgKey] }).catch(() => {});
        continue;
      }

      await syncNativeTakeProfitForContract(db, client, {
        contract: item.contract,
        side: item.side,
        takeProfitPrice: targetTp,
        prefetchedExisting: existing,
      });
    }

    // 清理已平仓残留的原生止盈追踪与挂单
    const storedRes = await db.execute({
      sql: "SELECT key, value FROM system_config WHERE key LIKE ?",
      args: [`${nativeTakeProfitPrefix}%`],
    });
    for (const row of storedRes.rows as any[]) {
      const fullKey = String(row.key || "");
      const suffix = fullKey.slice(nativeTakeProfitPrefix.length);
      if (byKey.has(suffix)) continue;
      try {
        const parsed = JSON.parse(String(row.value || "{}"));
        if (parsed.contract && (parsed.side === "long" || parsed.side === "short")) {
          await syncNativeTakeProfitForContract(db, client, {
            contract: String(parsed.contract),
            side: parsed.side,
            takeProfitPrice: null,
          });
        } else {
          await db.execute({ sql: "DELETE FROM system_config WHERE key=?", args: [fullKey] });
        }
      } catch {
        await db.execute({ sql: "DELETE FROM system_config WHERE key=?", args: [fullKey] }).catch(() => {});
      }
    }
  } catch (err) {
    logger.warn({ err: String(err) }, "周期同步加密原生止盈巡检跳过");
  }
}
