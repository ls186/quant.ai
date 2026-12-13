import type { Client } from "@libsql/client";
import type { LogicalPositionRow } from "../utils/logicalPositionMonitorUtils";

/** Save peak value and time together; a stale writer cannot overwrite a higher peak. */
export async function observePositionPeak(db: Client, row: LogicalPositionRow, observed: number, now = Date.now()) {
  if (!Number.isFinite(observed) || !Number.isFinite(now) || now <= 0) throw new Error("盈利峰值观察值或时间无效");
  const peak = Math.max(0, Number(row.peak_pnl_percent || 0));
  const at = Number(row.peak_pnl_at || 0);
  if (!Number.isFinite(peak)) throw new Error("持久盈利峰值无效");
  if (observed <= peak && Number.isFinite(at) && at > 0 && at <= now) return { peak, at };
  const saved = await db.execute({
    sql: `UPDATE positions SET
      peak_pnl_at = CASE WHEN COALESCE(peak_pnl_percent,0) < ? OR peak_pnl_at IS NULL OR peak_pnl_at <= 0
        OR (peak_pnl_at > ? AND peak_pnl_at IS ? AND peak_pnl_percent IS ?) THEN ? ELSE peak_pnl_at END,
      peak_pnl_percent = MAX(COALESCE(peak_pnl_percent,0), ?)
      WHERE id = ? AND position_uid IS ? AND entry_order_id = ? AND entry_price = ? AND leverage = ? AND side = ? AND ABS(CAST(quantity AS REAL)) > 0
      RETURNING peak_pnl_percent, peak_pnl_at`,
    args: [observed, now, row.peak_pnl_at ?? null, row.peak_pnl_percent ?? null, now, observed, Number(row.id), row.position_uid ?? null,
      String(row.entry_order_id), Number(row.entry_price), Number(row.leverage), String(row.side)],
  });
  if (!saved.rows.length) return; // Closed, replaced or re-anchored after the caller's snapshot.
  return { peak: Number(saved.rows[0].peak_pnl_percent), at: Number(saved.rows[0].peak_pnl_at) };
}
