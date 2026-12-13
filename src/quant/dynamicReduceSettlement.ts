import type { Transaction } from "@libsql/client";
import type { TradeExitContext } from "./exitContext";

/** Called exactly once inside the fill/position transaction, never on a committed fill replay. */
export async function settleDynamicReduction(tx: Pick<Transaction, "execute">, input: {
  context?: TradeExitContext; positionUid: string; quantityBefore: number; closedQuantity: number;
  remaining: number; pnl: number; timestamp: string;
}): Promise<void> {
  if (input.context?.source !== "position_adjust_monitor" ||
      !["dynamic_reduce", "loss_reduce_recovery_exit"].includes(input.context.reason)) return;
  const recoveryExit = input.context.reason === "loss_reduce_recovery_exit";
  const isLoss = input.context.metadata?.isLossReduce;
  const at = Date.parse(input.timestamp);
  if ((!recoveryExit && typeof isLoss !== "boolean") || !Number.isSafeInteger(at) || at <= 0 ||
      ![input.quantityBefore, input.closedQuantity, input.remaining, input.pnl].every(Number.isFinite) ||
      input.quantityBefore <= 0 || input.closedQuantity <= 0 || input.remaining < 0 ||
      Math.abs(input.quantityBefore - input.closedQuantity - input.remaining) > Math.max(1e-10, input.quantityBefore * 1e-8))
    throw new Error("动态减仓成交状态与冻结仓位不一致");
  if (input.remaining === 0) return; // The same transaction deletes the completed position.
  if (recoveryExit) {
    // A partial recovery is still in the same loss/recovery phase. Include its actual net result once.
    const result = await tx.execute({
      sql: `UPDATE positions SET loss_reduce_realized_pnl=COALESCE(loss_reduce_realized_pnl,0)+?
        WHERE position_uid=? AND loss_reduce_recovery_pending=1`,
      args: [input.pnl, input.positionUid],
    });
    if (result.rowsAffected !== 1) throw new Error("回本退出结算目标不存在或不在待退出阶段");
    return;
  }
  // Preserve the existing conservative budget: sum each reduction's percentage of remaining exposure.
  const delta = input.closedQuantity / input.quantityBefore * 100;
  const result = await tx.execute({
    sql: `UPDATE positions SET
      dynamic_reduce_accumulated=MIN(100,COALESCE(dynamic_reduce_accumulated,0)+?),
      dynamic_reduce_at=MAX(COALESCE(dynamic_reduce_at,0),?),
      loss_reduce_recovery_pending=CASE WHEN ? THEN 1 ELSE loss_reduce_recovery_pending END,
      loss_reduce_realized_pnl=COALESCE(loss_reduce_realized_pnl,0)+?
      WHERE position_uid=?`,
    args: [delta, at, isLoss ? 1 : 0, isLoss ? input.pnl : 0, input.positionUid],
  });
  if (result.rowsAffected !== 1) throw new Error("动态减仓结算目标不存在或不唯一");
}
