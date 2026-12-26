import { closeNativeProtectionJournal, nativeProtectionPrefix } from "./nativeProtectionJournal";
import type { ProtectiveStopDetails } from "./protectiveStopDetails";
import { randomUUID } from "node:crypto";
import type { Client } from "@libsql/client";
import { createClient } from "../database/runtimeClient";
import { exchangeIdentifier } from "../utils/exchangeIdentifier";
import { quantEnvironment } from "../quant/environment";

const prefix = "safety:stop_revision:";
const revisionKey = (environment: string, contract: string) => prefix + environment + ":" + contract;

// Fence already running checks synchronously, even while a database writer is waiting.
export type StopRevision = { key: string; local?: string; shared: string | null };
const local = new Map<string, string>();
const writes = new Set<Promise<void>>();
export function currentRevision(key: string) { return local.get(key); }

// A trigger awaiting fill attribution must retain the verified journal record.
export const terminalKey = (environment: string, contract: string, side: string) =>
  "safety:stop_terminal:" + environment + ":" + contract + ":" + side;

export async function observeInactiveStop(db: Client, environment: string, details: ProtectiveStopDetails) {
  if (details.active !== false || !details.id || details.side === "unknown" || environment !== quantEnvironment().id) return;
  const key = terminalKey(environment, details.contract, details.side);
  local.set(key, details.id);
  if (details.execution || details.unresolvedTrigger || details.gateChild) {
    await db.execute({
      sql: "INSERT INTO system_config(key,value,updated_at) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at",
      args: [key, details.id, new Date().toISOString()],
    });
  } else {
    await closeNativeProtectionJournal(db, environment, details);
  }
}

export async function snapshotStopRevisions(db: Client, environment: string) {
  await Promise.all([...writes]);
  const before = new Map(local);
  const rows = await db.execute({ sql: "SELECT key,value FROM system_config WHERE key GLOB ?",
    args: [revisionKey(environment, "*")] });
  const shared = new Map(rows.rows.map(row => [String(row.key), String(row.value)]));
  return (contract: string): StopRevision => {
    const key = revisionKey(environment, contract);
    return { key, local: before.get(key), shared: shared.get(key) ?? null };
  };
}

export function suspendStopBuffer(db: Client, environment: string, contract: string) {
  const key = revisionKey(environment, contract);
  const revision = randomUUID();
  local.set(key, revision);
  return db.execute({
    sql: "INSERT INTO system_config(key,value,updated_at) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at",
    args: [key, revision, new Date().toISOString()],
  });
}

// Only a cancellation in the conditional-order namespace can close a verified journal entry.
function cancellations(exchange: string, message: any) {
  const rows: any[] = exchange === "binance" && message?.e === "ALGO_UPDATE" ? [message.o]
    : exchange === "gate" && message?.channel === "futures.autoorders" ? [message.result].flat()
    : exchange === "okx" && message?.arg?.channel === "orders-algo" ? message.data : [];
  if (!Array.isArray(rows)) return [];
  return rows.flatMap(row => {
    if (!row) return [];
    const [symbol, id, side, canceled] = exchange === "binance"
      ? [row.s, row.aid, row.ps, row.X === "CANCELED" && row.o === "STOP_MARKET"]
      : exchange === "gate"
      ? [row.initial?.contract, row.id_string ?? row.id, row.initial?.auto_size?.replace?.("close_", ""), row.finish_as === "cancelled"]
      : [row.instId, row.algoId, row.posSide, row.state === "canceled"];
    if (!canceled || typeof symbol !== "string" || !["number", "string"].includes(typeof id)) return [];
    const contract = symbol.toUpperCase().replace(/(?:_?USDT|-USDT-SWAP)$/, "_USDT");
    try { return [{ contract, id: exchangeIdentifier(id), side: String(side ?? "").toLowerCase(), single: rows.length === 1 }]; }
    catch { return []; }
  });
}

export function onStopStreamChange(exchange: string, symbols: string[], message: unknown, report: (error: unknown) => void) {
  const env = quantEnvironment();
  if (env.exchange !== exchange || !symbols.length) return;
  const contracts = symbols.map(symbol => symbol.replace(/USDT$/, "_USDT"));
  const canceled = cancellations(exchange, message);
  const exact = canceled.find(item => item.single && contracts.includes(item.contract) && ["long", "short"].includes(item.side));
  const task = (async () => {
    // Revoke before opening the database, even if the shared write fails.
    if (exact) local.set(terminalKey(env.id, exact.contract, exact.side), exact.id);
    else for (const contract of contracts) local.set(revisionKey(env.id, contract), randomUUID());
    const db = createClient({ url: process.env.DATABASE_URL || "file:./.voltagent/trading.db" });
    try {
      if (exact) {
        // Also fence legacy and in-flight pointers with no verified journal row yet.
        await db.execute({
          sql: `INSERT INTO system_config(key,value,updated_at)
            SELECT ?,?,? FROM system_config WHERE key=? AND json_extract(value,'$.environment')=?
            AND (json_extract(value,'$.id')=? OR json_extract(value,'$.pending.id')=?)
            ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at`,
          args: [terminalKey(env.id, exact.contract, exact.side), exact.id, new Date().toISOString(),
            nativeProtectionPrefix + exact.contract + ":" + exact.side, env.id, exact.id, exact.id],
        });
      } else {
        await Promise.all(contracts.map(contract => suspendStopBuffer(db, env.id, contract)));
      }
      for (const { contract, id, side } of canceled) {
        if (!contracts.includes(contract)) continue;
        await db.execute({
          sql: `UPDATE native_protection_intents SET status='closed', updated_at=?
            WHERE environment=? AND contract=? AND order_id=? AND status='verified'
            AND (side=? OR (?='' AND 1=(SELECT COUNT(DISTINCT side) FROM native_protection_intents
              WHERE environment=? AND contract=? AND order_id=?)))`,
          args: [Date.now(), env.id, contract, id, side, side, env.id, contract, id],
        });
      }
    } finally { db.close(); }
  })().catch(report);
  writes.add(task);
  void task.finally(() => writes.delete(task));
}
