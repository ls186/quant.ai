import type { Transaction } from "@libsql/client";
import type { TradeExitContext } from "./exitContext";
import { getExchangeCapabilities } from "../services/exchangeCapabilities";
import { getExchangeType } from "../services/exchangeClient";
import { writeTightenedSoftStopNote } from "./softStop";

export function syncTightenedStopToManualProtectionNote(
  rawNote: unknown,
  side: "long" | "short",
  nextStopPrice: number,
): string | null {
  if (!rawNote || !Number.isFinite(nextStopPrice) || nextStopPrice <= 0) return null;
  try {
    const parsed = typeof rawNote === "string" ? JSON.parse(rawNote) : rawNote;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const mp = (parsed as any).manualProtection;
    if (!mp || typeof mp !== "object") return null;
    const prevManualStop = Number(mp.stopLoss);
    if (!Number.isFinite(prevManualStop) || prevManualStop <= 0) return null;
    const tighter = side === "long" ? nextStopPrice > prevManualStop : nextStopPrice < prevManualStop;
    if (!tighter) return null;
    return JSON.stringify({
      ...(parsed as Record<string, unknown>),
      manualProtection: {
        ...mp,
        stopLoss: nextStopPrice,
      },
    });
  } catch {
    return null;
  }
}

/** Called inside the fill transaction, before the ordinary native protection sync.
 * Never derive the stop from a later quote or relax an intervening manual edit. */
export async function settleTp1Stop(tx: Pick<Transaction,"execute">, exit: TradeExitContext | undefined,
  uid: string | undefined, remaining: number) {
  const meta = exit?.metadata;
  if (!(remaining > 0) || exit?.source !== "partial_profit_monitor" ||
      meta?.stage !== "midterm_4h_tp1_2r" || meta.breakevenStopPrice == null) return;
  const basis = exit.positionBasis;
  const target = Number(meta.breakevenStopPrice);
  if (!uid || !basis || basis.positionUid !== uid || !Number.isFinite(target) || target <= 0)
    throw Error("4H TP1 protection basis missing");
  const row = (await tx.execute({sql:"SELECT side,stop_loss,intent_note,quantity,partial_close_percentage FROM positions WHERE position_uid=?",args:[uid]})).rows[0];
  if (!row || row.side !== basis.side || !(Number(row.quantity)>0)) throw Error("4H TP1 position mismatch");
  // A partial IOC fill below the strategy's TP1 completion threshold is not a completed TP1.
  if (!(Number(row.partial_close_percentage) >= Math.max(1,Number(meta.totalClosedPercent)-5))) return;
  let manual = 0;
  try { manual = Number(JSON.parse(String(row.intent_note))?.manualProtection?.stopLoss); } catch { /* plain text note */ }
  const levels = [target,Number(row.stop_loss),manual].filter(v=>Number.isFinite(v) && v>0);
  const stop = basis.side === "long" ? Math.max(...levels) : Math.min(...levels);
  const hasExistingStop = Number.isFinite(Number(row.stop_loss)) && Number(row.stop_loss) > 0;
  const supportsAtomicAmend = getExchangeCapabilities(getExchangeType()).supportsNativeStopAmend;
  if (!supportsAtomicAmend && hasExistingStop) {
    const softNote = writeTightenedSoftStopNote(row.intent_note, basis.side, stop, "midterm_4h_tp1_2r");
    await tx.execute({sql:"UPDATE positions SET intent_note=? WHERE position_uid=?",args:[softNote,uid]});
    return;
  }
  const note = syncTightenedStopToManualProtectionNote(row.intent_note,basis.side,stop);
  await tx.execute({sql:"UPDATE positions SET stop_loss=?,intent_note=coalesce(?,intent_note) WHERE position_uid=?",args:[stop,note,uid]});
}
