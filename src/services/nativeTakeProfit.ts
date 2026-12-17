import { randomBytes } from "node:crypto";
import type { Client } from "@libsql/client";
import type { IExchangeClient } from "./exchangeClient";
import { quantEnvironment } from "../quant/environment";
import { alignOrderPrice } from "../utils/orderUtils";
import { createLogger } from "../utils/loggerUtils";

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
  const sym = contract.replace(/[^A-Z0-9]/gi, "").slice(0, 10);
  return `tp_${sym}_${randomBytes(5).toString("hex")}`;
}

function isBenignCancelTpError(error: unknown): boolean {
  const msg = String((error as any)?.message || error || "").toLowerCase();
  return msg.includes("-2011") || msg.includes("unknown order") || msg.includes("does not exist") || msg.includes("not found");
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
    const existing = await client.findNativeTakeProfit(contract, side);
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
      await writeStored({ id: existing.id, price: existing.triggerPrice });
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
      // 币安 -4130：同向已存在 closePosition TAKE_PROFIT_MARKET 时，查出撤掉再重试一次
      if (errMsg.includes("-4130")) {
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
      "SELECT symbol, side, profit_target FROM positions WHERE ABS(CAST(quantity AS REAL)) > 0",
    );
    const byKey = new Map<string, { contract: string; side: "long" | "short"; tps: Array<number | null> }>();
    for (const row of posRes.rows as any[]) {
      const sym = String(row.symbol || "").trim().toUpperCase().replace(/[_-]?USDT$/i, "");
      if (!sym) continue;
      const contract = `${sym}_USDT`;
      const side: "long" | "short" = String(row.side || "").toLowerCase() === "short" ? "short" : "long";
      const key = `${contract}:${side}`;
      const tp = Number(row.profit_target) > 0 ? Number(row.profit_target) : null;
      const entry = byKey.get(key) || { contract, side, tps: [] };
      entry.tps.push(tp);
      byKey.set(key, entry);
    }

    // 同步当前在持仓位
    for (const item of byKey.values()) {
      const validTps = item.tps.filter((v): v is number => v !== null && v > 0);
      // 若同向只有一个逻辑仓，或者全部逻辑仓都有止盈，取较保守（最近）目标止盈；若存在明确清空止盈则不挂全平止盈
      const targetTp =
        validTps.length === item.tps.length && validTps.length > 0
          ? (item.side === "long" ? Math.min(...validTps) : Math.max(...validTps))
          : null;
      await syncNativeTakeProfitForContract(db, client, {
        contract: item.contract,
        side: item.side,
        takeProfitPrice: targetTp,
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
