import { quantEnvironment } from "../quant/environment";
import type { Client } from "@libsql/client";

/** Equity delta (including floating P&L and cash flows), not closed-trade P&L. */
export async function readAccountEquityChange(
  db: Pick<Client, "execute">,
  equity: number,
  observedAt: string,
  durationMs: number,
  maxReferenceAgeMs: number,
  excludedId: number | null = null,
) {
  const endMs = Date.parse(observedAt);
  const unavailable = { available: false, usdt: null, percent: null, observedAt };
  if (!Number.isFinite(endMs) || !Number.isFinite(equity)) return { ...unavailable, reason: "invalid_account" };
  const targetAt = new Date(endMs - durationMs).toISOString();
  // Use the most recent sample at/before the boundary; never silently shorten the window.
  const result = await db.execute({
    sql: `SELECT timestamp, total_value FROM account_history
      WHERE environment=? AND julianday(timestamp) <= julianday(?) AND id IS NOT ?
      ORDER BY julianday(timestamp) DESC, id DESC LIMIT 1`,
    args: [quantEnvironment().id, targetAt, excludedId],
  });
  const row = result.rows[0];
  if (!row) return { ...unavailable, targetAt, reason: "insufficient_history" };
  const referenceAt = String(row.timestamp);
  const referenceEquity = row.total_value == null ? NaN : Number(row.total_value);
  const referenceAgeMs = Date.parse(targetAt) - Date.parse(referenceAt);
  if (!Number.isFinite(referenceEquity) || referenceEquity <= 0 || !Number.isFinite(referenceAgeMs)) {
    return { ...unavailable, targetAt, referenceAt, reason: "invalid_reference" };
  }
  if (referenceAgeMs > maxReferenceAgeMs) {
    return { ...unavailable, targetAt, referenceAt, reason: "reference_gap" };
  }
  const usdt = equity - referenceEquity;
  return { available: true, usdt, percent: usdt / referenceEquity * 100,
    observedAt, targetAt, referenceAt, referenceEquity, referenceAgeMs };
}
