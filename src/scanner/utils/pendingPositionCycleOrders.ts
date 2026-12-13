import type { Client } from "@libsql/client";

/** Read-only recovery inventory. A dispatched scanner candidate is not a quant_order_intent. */
export async function pendingPositionCycleOrders(db: Pick<Client, "execute">) {
  const table = await db.execute("SELECT name FROM sqlite_master WHERE type='table' AND name='position_cycle_candidates'");
  if (!table.rows.length) return [];
  const records = await db.execute(`SELECT id,symbol,execution_context,created_at FROM position_cycle_candidates
    WHERE status IN ('created','promoted_to_llm') AND claim_token IS NOT NULL AND claim_token<>''
      AND (claimed_at IS NULL OR execution_context IS NOT NULL)`);
  return records.rows.map(row => {
    let context: any;
    try { context = JSON.parse(String(row.execution_context)); } catch {}
    return { source: "position_cycle", candidateId: String(row.id), symbol: String(row.symbol), action: "open",
      status: "reconciliation_pending", clientOrderId: context?.request?.clientOrderId,
      orderId: context?.orderId, createdAt: row.created_at,
      lastError: "扫描器开仓执行凭据仍待核对；当前空仓或没有普通挂单不代表该候选已结算。" };
  });
}
