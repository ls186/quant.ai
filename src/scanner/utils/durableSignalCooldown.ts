import type { Client } from "@libsql/core/api";
import { createClient } from "../../database/runtimeClient";
import type { Signal } from "../types";
import type { CooldownCandidate } from "./symbolSideCooldown";
import { reconcileCooldownReceipts } from "./cooldownReconciliation";
import { quantEnvironment } from "../../quant/environment";

type Policy = { cooldownMs: number; minScoreDelta: number };
type Candidate = CooldownCandidate & { scope: string };
const grades: Record<string, number> = { C: 0, B: 1, A: 2, S: 3 };
const symbolKey = (symbol: string) => symbol.toUpperCase().replace(/[-_]?USDT$/, "");

/** Persisted admission receipts, not trade/fill evidence. Pending receipts survive restart:
 * a missing bridge terminal is unknown execution state, never permission to retry.
 */
export class DurableSignalCooldown {
  private ready?: Promise<void>;
  private lastPrunedAt = 0;
  private reconciliationCursor = "";
  get initialized() { return !!this.ready; }
  constructor(private readonly db: Client) {}
  private initialize() {
    return this.ready ??= this.db.executeMultiple(`
      CREATE TABLE IF NOT EXISTS scanner_cooldown_receipts (
        signal_id TEXT PRIMARY KEY, scope TEXT NOT NULL, symbol TEXT NOT NULL, side TEXT NOT NULL,
        score REAL NOT NULL, grade TEXT NOT NULL, status TEXT NOT NULL,
        reserved_at INTEGER NOT NULL, accepted_at INTEGER, terminal_reason TEXT, environment_id TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_scanner_cooldown_receipts_scope
        ON scanner_cooldown_receipts(scope, symbol, side, status, accepted_at);
      CREATE INDEX IF NOT EXISTS idx_scanner_cooldown_receipts_retention
        ON scanner_cooldown_receipts(status, reserved_at);
    `).then(async () => {
      const tx = await this.db.transaction("write");
      try {
        const columns = await tx.execute("PRAGMA table_info(scanner_cooldown_receipts)");
        if (!columns.rows.some(row => row.name === "environment_id"))
          await tx.execute("ALTER TABLE scanner_cooldown_receipts ADD COLUMN environment_id TEXT");
        await tx.commit();
      } finally { tx.close(); }
    }).catch(error => { this.ready = undefined; throw error; });
  }
  private validate(candidate: Candidate, now: number, policy: Policy) {
    if (!candidate.id || !candidate.scope || !symbolKey(candidate.symbol) ||
      !["long", "short"].includes(candidate.side) || !Number.isFinite(candidate.score) ||
      candidate.score < 0 || candidate.score > 100 || !Object.hasOwn(grades, candidate.grade) ||
      !Number.isSafeInteger(now) || now <= 0 || !Number.isFinite(policy.cooldownMs) ||
      policy.cooldownMs < 1000 || policy.cooldownMs > 86400000 ||
      !Number.isFinite(policy.minScoreDelta) || policy.minScoreDelta <= 0) throw new Error("invalid_cooldown_input");
  }
  private async inspect(db: Pick<Client, "execute">, candidate: Candidate, now: number, policy: Policy) {
    const same = await db.execute({ sql: "SELECT status FROM scanner_cooldown_receipts WHERE signal_id=?", args: [candidate.id] });
    if (same.rows.length) return { eligible: false, reason: "signal_already_reserved_or_resolved" };
    const pending = await db.execute({ sql: `SELECT signal_id FROM scanner_cooldown_receipts
      WHERE scope=? AND symbol=? AND side=? AND status='pending' LIMIT 1`,
    args: [candidate.scope, symbolKey(candidate.symbol), candidate.side] });
    if (pending.rows.length) return { eligible: false, reason: "pending_bridge_terminal", firstSignalId: String(pending.rows[0].signal_id) };
    const result = await db.execute({ sql: `SELECT signal_id,score,grade,accepted_at FROM scanner_cooldown_receipts
      WHERE scope=? AND symbol=? AND side=? AND status='accepted' ORDER BY accepted_at DESC, rowid DESC LIMIT 1`,
    args: [candidate.scope, symbolKey(candidate.symbol), candidate.side] });
    const first = result.rows[0];
    if (first && (!Number.isSafeInteger(Number(first.accepted_at)) || Number(first.accepted_at) <= 0 ||
      !Number.isFinite(Number(first.score)) || Number(first.score) < 0 || Number(first.score) > 100 ||
      !Object.hasOwn(grades, String(first.grade)))) throw new Error("invalid_stored_cooldown_receipt");
    if (!first || now - Number(first.accepted_at) >= policy.cooldownMs) return { eligible: true, reason: "expired_or_first" };
    const improved = candidate.score - Number(first.score) >= policy.minScoreDelta || grades[candidate.grade] > grades[String(first.grade)];
    const eligible = now >= Number(first.accepted_at) && improved;
    return { eligible, reason: eligible ? "quality_improved" : "cooldown",
      firstSignalId: String(first.signal_id), firstAt: Number(first.accepted_at), firstScore: Number(first.score) };
  }
  async assess(candidate: Candidate, now: number, policy: Policy) {
    this.validate(candidate, now, policy);
    await this.initialize();
    const tx = await this.db.transaction("write");
    try {
      await reconcileCooldownReceipts(tx, { ...candidate, symbol: symbolKey(candidate.symbol) }, now);
      const result = await this.inspect(tx, candidate, now, policy);
      await tx.commit();
      return result;
    } finally { tx.close(); }
  }
  async reserve(candidate: Candidate, now: number, policy: Policy) {
    this.validate(candidate, now, policy);
    await this.initialize();
    const tx = await this.db.transaction("write");
    try {
      await reconcileCooldownReceipts(tx, { ...candidate, symbol: symbolKey(candidate.symbol) }, now);
      const prune = now - this.lastPrunedAt >= 600000;
      if (prune) {
        const cutoff = now - 7 * 86400000;
        // The maximum configurable cooldown is one day. Keep terminal receipts for at
        // least seven days; never delete unresolved reservations, even after restart.
        await tx.execute({ sql: `DELETE FROM scanner_cooldown_receipts WHERE rowid IN (
          SELECT rowid FROM scanner_cooldown_receipts WHERE
          (status='accepted' AND accepted_at<?) OR (status='rejected' AND reserved_at<?) LIMIT 5000)`,
        args: [cutoff, cutoff] });
      }
      const result = await this.inspect(tx, candidate, now, policy);
      if (result.eligible) await tx.execute({ sql: `INSERT INTO scanner_cooldown_receipts
        (signal_id,scope,symbol,side,score,grade,status,reserved_at,environment_id) VALUES (?,?,?,?,?,?,'pending',?,?)`,
      args: [candidate.id, candidate.scope, symbolKey(candidate.symbol), candidate.side, candidate.score, candidate.grade, now, quantEnvironment().id] });
      await tx.commit();
      if (prune) this.lastPrunedAt = now;
      return result;
    } finally { tx.close(); }
  }
  async finish(id: string, accepted: boolean, now: number, reason: string) {
    if (!Number.isSafeInteger(now) || now <= 0) throw new Error("invalid_terminal_time");
    await this.initialize();
    // Bridge exception/fallback terminals do not prove that an order was never submitted.
    // Keep the receipt pending until an explicit acceptance or reconciled rejection arrives.
    if (!accepted && /error|failed|unknown|unaccepted/i.test(reason)) {
      return this.db.execute({ sql: `UPDATE scanner_cooldown_receipts SET terminal_reason=?
        WHERE signal_id=? AND status='pending' AND (environment_id IS NULL OR environment_id=?)`,
        args: [reason, id, quantEnvironment().id] });
    }
    // Terminal writes are monotonic and idempotent. A late rejection never erases acceptance.
    return this.db.execute({ sql: `UPDATE scanner_cooldown_receipts SET status=?,accepted_at=?,terminal_reason=?
      WHERE signal_id=? AND status='pending' AND reserved_at<=? AND (environment_id IS NULL OR environment_id=?)`,
    args: [accepted ? "accepted" : "rejected", accepted ? now : null, reason, id, now, quantEnvironment().id] });
  }
  /** Bounded round-robin sweep; unresolved old receipts cannot starve later symbols.
   * Does not query exchanges, release unknown orders or create new reservations. */
  async reconcilePending(now: number, limit = 100) {
    if (!Number.isSafeInteger(now) || now <= 0 || !Number.isInteger(limit) || limit < 1 || limit > 100)
      throw new Error("invalid_reconciliation_limit");
    await this.initialize();
    const env = quantEnvironment(), scope = JSON.stringify(["main_scanner_v1",env.exchange,env.network]);
    const tx = await this.db.transaction("write");
    try {
      const rows = await tx.execute({sql:`SELECT * FROM scanner_cooldown_receipts
        WHERE status='pending' AND scope=? AND signal_id>? ORDER BY signal_id LIMIT ?`,
      args:[scope,this.reconciliationCursor,limit]});
      let resolved = 0;
      const seen = new Set<string>();
      for (const row of rows.rows) {
        const key = `${row.symbol}:${row.side}`;
        if (seen.has(key)) continue;
        seen.add(key);
        resolved += await reconcileCooldownReceipts(tx,{scope,symbol:String(row.symbol),side:String(row.side)},now);
      }
      await tx.commit();
      this.reconciliationCursor = rows.rows.length === limit ? String(rows.rows.at(-1)!.signal_id) : "";
      return {checked:rows.rows.length,resolved};
    } finally { tx.close(); }
  }
}

export function cooldownCandidate(signal: Signal): Candidate {
  const exchange = (process.env.EXCHANGE || "gate").toLowerCase();
  const testnet = process.env[`${exchange.toUpperCase()}_USE_TESTNET`] === "true";
  return { id: signal.id, symbol: signal.symbol, side: signal.direction as "long" | "short",
    score: signal.score, grade: signal.grade,
    // Scope follows execution, not the price feed: switching mainnet/REST data routes
    // must not bypass a pending order admission in the same account database.
    scope: JSON.stringify(["main_scanner_v1", exchange, testnet ? "testnet" : "live"]) };
}
export const liveSignalCooldown = new DurableSignalCooldown(createClient({
  url: process.env.DATABASE_URL || "file:./.voltagent/trading.db",
}));
