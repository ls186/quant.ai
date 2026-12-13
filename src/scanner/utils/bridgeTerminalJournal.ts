import type { Client } from "@libsql/core/api";
import { createHash } from "node:crypto";
import { quantEnvironment } from "../../quant/environment";
import type { ScannerBridgeTerminalEvent } from "../types/decision";

const ready = new WeakMap<Client, Promise<unknown>>();
export async function recordBridgeTerminal(db: Client, event: ScannerBridgeTerminalEvent, at = Date.now()) {
  if (!event.signalId || !Number.isSafeInteger(at) || at <= 0) throw new Error("invalid_bridge_terminal");
  let initialized = ready.get(db);
  if (!initialized) {
    initialized = db.executeMultiple(`
      CREATE TABLE IF NOT EXISTS scanner_bridge_terminals(
        id TEXT PRIMARY KEY, signal_id TEXT NOT NULL, environment_id TEXT NOT NULL,
        scope TEXT NOT NULL, symbol TEXT NOT NULL, side TEXT NOT NULL,
        outcome TEXT NOT NULL, reason_code TEXT NOT NULL, route TEXT NOT NULL, observed_at INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS idx_scanner_bridge_terminal_signal ON scanner_bridge_terminals(signal_id,environment_id);
      CREATE TRIGGER IF NOT EXISTS scanner_bridge_terminals_no_update BEFORE UPDATE ON scanner_bridge_terminals
        BEGIN SELECT RAISE(ABORT,'bridge terminal evidence is immutable'); END;
      CREATE TRIGGER IF NOT EXISTS scanner_bridge_terminals_no_delete BEFORE DELETE ON scanner_bridge_terminals
        BEGIN SELECT RAISE(ABORT,'bridge terminal evidence is retained'); END;
    `).catch(error => { ready.delete(db); throw error; });
    ready.set(db, initialized);
  }
  await initialized;
  const env = quantEnvironment();
  const row = [event.signalId, env.id, JSON.stringify(["main_scanner_v1", env.exchange, env.network]),
    event.symbol.toUpperCase().replace(/[-_]?USDT$/, ""), event.direction || "unknown",
    event.reasonCode.startsWith('llm_started_') ? 'unknown'
      : event.accepted ? "accepted" : /error|failed|unknown|unaccepted/i.test(event.reasonCode) ? "unknown" : "rejected",
    event.reasonCode, event.route, at];
  const id = createHash("sha256").update(JSON.stringify(row)).digest("hex");
  await db.execute({sql:"INSERT OR IGNORE INTO scanner_bridge_terminals VALUES (?,?,?,?,?,?,?,?,?,?)",args:[id,...row]});
}

/** Bridge acceptance proves admission (including completed AI wait), not an exchange fill.
 * Conflicting or ambiguous rejection histories must never release a reservation. */
export async function reconcileBridgeTerminal(db: Pick<Client,"execute">, receipt: Record<string,unknown>,
  environmentId: string, now: number) {
  const result = await db.execute({sql:`SELECT * FROM scanner_bridge_terminals WHERE signal_id=? AND environment_id=?
    ORDER BY observed_at LIMIT 101`,args:[String(receipt.signal_id),environmentId]});
  if (!result.rows.length) return "absent";
  if (receipt.environment_id !== environmentId) return "blocked";
  if (result.rows.length > 100) return "blocked";
  const rows = result.rows;
  if (rows.some(r => r.scope !== receipt.scope || r.symbol !== receipt.symbol || r.side !== receipt.side ||
    Number(r.observed_at) < Number(receipt.reserved_at) || Number(r.observed_at) > now)) return "blocked";
  const accepted = rows.filter(r => r.outcome === "accepted");
  const rejected = rows.filter(r => r.outcome === "rejected");
  if (accepted.length && rejected.length) return "blocked";
  if (!accepted.length && !rejected.length) return "absent";
  const confirmedUnfilled = rejected.some(r => r.route === "order_recovery" && r.reason_code === "order_confirmed_unfilled");
  if (!accepted.length && !confirmedUnfilled && rows.some(r => r.outcome !== "rejected")) return "blocked";
  const proof = accepted[0] || rejected[0];
  await db.execute({sql:`UPDATE scanner_cooldown_receipts SET status=?,accepted_at=?,terminal_reason=?
    WHERE signal_id=? AND status='pending'`,args:[accepted.length ? "accepted":"rejected",
    accepted.length ? proof.observed_at : null,`reconciled_bridge:${proof.id}`,String(receipt.signal_id)]});
  return "resolved";
}
