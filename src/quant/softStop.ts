/**
 * Soft-stop layering helper for exchanges that do not support atomic native stop amendment
 * (e.g. Binance USD-M / Gate.io).
 *
 * Design invariant:
 * - `positions.stop_loss` remains anchored to the verified exchange native STOP_MARKET order
 *   so `nativeProtection.ts` never breaks invariants or latches an unrecoverable halt.
 * - Tightened local profit-protection stops (4H Chandelier trail, TP1 breakeven, pyramid
 *   breakeven, AI Portfolio tighten_stop/add) are persisted in `intent_note.softStopLoss`
 *   without touching `positions.stop_loss` or `manualProtection.stopLoss`.
 * - Local monitors (`stopLossMonitor`, `midTermTrendEngine`, `portfolio/capture`) evaluate
 *   `effectiveLocalStopPrice` = tighter(hardStop, softStopLoss) so profit protection still
 *   triggers immediately while the exchange native stop stays intact as the catastrophe floor.
 */

export function readSoftStopLoss(rawNote: unknown): number | null {
  if (!rawNote) return null;
  try {
    const parsed = typeof rawNote === "string" ? JSON.parse(rawNote) : rawNote;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const val = Number((parsed as Record<string, unknown>).softStopLoss);
    return Number.isFinite(val) && val > 0 ? val : null;
  } catch {
    return null;
  }
}

export function effectiveLocalStopPrice(
  side: "long" | "short",
  hardStop: number | null | undefined,
  rawNote: unknown,
): number | null {
  const hard = Number(hardStop);
  const hasHard = Number.isFinite(hard) && hard > 0;
  const soft = readSoftStopLoss(rawNote);
  if (hasHard && soft !== null) {
    return side === "long" ? Math.max(hard, soft) : Math.min(hard, soft);
  }
  if (soft !== null) return soft;
  return hasHard ? hard : null;
}

export function writeTightenedSoftStopNote(
  rawNote: unknown,
  side: "long" | "short",
  nextStopPrice: number,
  reason: string,
): string {
  let obj: Record<string, unknown> = {};
  if (rawNote && typeof rawNote === "object" && !Array.isArray(rawNote)) {
    obj = { ...(rawNote as Record<string, unknown>) };
  } else if (typeof rawNote === "string" && rawNote.trim()) {
    try {
      const parsed = JSON.parse(rawNote);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        obj = { ...(parsed as Record<string, unknown>) };
      } else {
        obj = { note: rawNote };
      }
    } catch {
      obj = { note: rawNote };
    }
  }
  const prevSoft = Number(obj.softStopLoss);
  const tightened =
    Number.isFinite(prevSoft) && prevSoft > 0
      ? (side === "long" ? Math.max(prevSoft, nextStopPrice) : Math.min(prevSoft, nextStopPrice))
      : nextStopPrice;
  obj.softStopLoss = tightened;
  obj.softStopUpdatedAt = new Date().toISOString();
  obj.softStopReason = reason;
  return JSON.stringify(obj);
}
