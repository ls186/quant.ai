import type { Client } from "@libsql/client";
import { assertQuantEnvironment } from "../../quant/environment";
import { pendingQuantOrders } from "../../quant/orderJournal";

/** Candidate ownership is bound to its original account, independently of the quant strategy ledger. */
export function assertPositionCycleOwner(candidate: Record<string, any>, position: Record<string, any>, allowClosed = false) {
  if (!position.position_uid || !position.entry_order_id || candidate.linked_position_uid !== position.position_uid ||
      candidate.symbol !== position.symbol || candidate.side !== position.side || candidate.target_profile !== position.risk_profile ||
      !["medium_term", "long_term"].includes(candidate.target_profile) ||
      !(candidate.status === "opened" || (allowClosed && candidate.status === "closed_feedback")) ||
      String(position.opened_strategy || "").startsWith("multi_quant:"))
    throw new Error("中长周期候选与仓位归属或状态不一致");
  const saved = JSON.parse(String(candidate.execution_environment || "null"));
  if (!saved?.id || !["testnet", "live"].includes(saved.network)) throw new Error("中长周期候选缺少原始账户归属");
  const environment = assertQuantEnvironment(saved.network, saved.id);
  if (position.exchange !== environment.exchange || saved.exchange !== environment.exchange || saved.account !== environment.account)
    throw new Error("中长周期候选与仓位账户不一致");
  return environment;
}

export async function findPositionCycleOwner(db: Client, position: Record<string, any>, expectedId?: string, allowClosed = false) {
  const table = await db.execute("SELECT name FROM sqlite_master WHERE type='table' AND name='position_cycle_candidates'");
  const rows = table.rows.length ? (await db.execute({
    sql: "SELECT * FROM position_cycle_candidates WHERE linked_position_uid=?", args: [String(position.position_uid || "")],
  })).rows : [];
  if (!rows.length && !expectedId) return undefined;
  if (rows.length !== 1 || (expectedId && rows[0].id !== expectedId)) throw new Error("中长周期候选归属不唯一或与平仓日志不一致");
  return { candidate: rows[0], environment: assertPositionCycleOwner(rows[0], position, allowClosed) };
}

/** Keep the account pause latched; only a settled close of this exact position permits another reduction. */
export async function reconciledPositionCycleCloseHalt(db: Client, reason: string, position: Record<string, any>, candidateId: string) {
  const match = /^(?:unknown_close_order|close_accounting_failed):.+:(q[a-f0-9]{24})$/.exec(reason);
  if (!match || (await pendingQuantOrders(db, position.symbol)).length) return false;
  const owner = await findPositionCycleOwner(db, position, candidateId);
  const row = (await db.execute({ sql: "SELECT * FROM quant_order_intents WHERE client_order_id=?", args: [match[1]] })).rows[0];
  if (!owner || !row || row.action !== "close" || row.symbol !== position.symbol || row.environment !== owner.environment.id ||
      row.execution !== owner.environment.network || !["completed", "unfilled", "aborted"].includes(String(row.status))) return false;
  const context = JSON.parse(String(row.context_json));
  return context.positionCycleCandidateId === candidateId && context.position?.position_uid === position.position_uid &&
    context.position?.entry_order_id === position.entry_order_id && context.position?.side === position.side;
}
