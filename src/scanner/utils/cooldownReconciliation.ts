import type { Client } from "@libsql/core/api";
import { quantEnvironment } from "../../quant/environment";
import { reconcileBridgeTerminal } from "./bridgeTerminalJournal";

/** Consume durable recovery proof only. No exchange calls, cancellation, resubmission or
 * absence inference. Run in the same write transaction as admission. */
export async function reconcileCooldownReceipts(db: Pick<Client, "execute">,
  identity: { scope: string; symbol: string; side: string }, now: number) {
  const env = quantEnvironment();
  if (env.account === "unconfigured" ||
    identity.scope !== JSON.stringify(["main_scanner_v1", env.exchange, env.network])) return 0;
  const tables = await db.execute("SELECT name FROM sqlite_master WHERE type='table'");
  const candidatesAvailable = ["position_cycle_candidates", "position_action_intents", "trades", "positions"]
    .every(name => tables.rows.some(row => row.name === name));
  const receipts = await db.execute({ sql: `SELECT * FROM scanner_cooldown_receipts
    WHERE status='pending' AND scope=? AND symbol=? AND side=? LIMIT 100`,
  args: [identity.scope, identity.symbol, identity.side] });
  let resolved = 0;
  for (const receipt of receipts.rows) {
    if (receipt.environment_id && receipt.environment_id !== env.id) continue;
    if (tables.rows.some(row => row.name === "scanner_bridge_terminals")) {
      const terminal = await reconcileBridgeTerminal(db, receipt, env.id, now);
      if (terminal === "resolved") { resolved++; continue; }
      if (terminal === "blocked") continue;
    }
    if (!candidatesAvailable) continue;
    const candidates = await db.execute({ sql: "SELECT * FROM position_cycle_candidates WHERE source_signal_id=?",
      args: [receipt.signal_id] });
    // Multiple interpretations of a signal require operator reconciliation.
    if (candidates.rows.length !== 1) continue;
    const c = candidates.rows[0];
    try {
      const environment = JSON.parse(String(c.execution_environment));
      const context = JSON.parse(String(c.execution_context));
      if (!environment || !context || typeof context !== "object") continue;
      const request = context.request;
      const observedAt = Date.parse(String(c.updated_at));
      // Legacy candidate timestamps have second precision; identity comes from IDs,
      // never from this chronology check.
      const reservedSecond = Math.floor(Number(receipt.reserved_at) / 1000) * 1000;
      if (environment.id !== env.id || environment.exchange !== env.exchange || environment.network !== env.network ||
        c.symbol !== receipt.symbol || c.side !== receipt.side ||
        !Number.isFinite(observedAt) || observedAt < reservedSecond || observedAt > now ||
        Date.parse(String(c.created_at)) < reservedSecond ||
        !Number.isFinite(Date.parse(String(c.created_at))) ||
        !request?.clientOrderId || request.contract !== `${c.symbol}_USDT` ||
        !Number.isFinite(request.size) || Math.sign(request.size) !== (c.side === "long" ? 1 : -1) ||
        !context.actionIntentId) continue;
      const action = (await db.execute({ sql: `SELECT * FROM position_action_intents
        WHERE intent_id=? AND symbol=? AND side=? AND action='open' AND exchange_position_key=?`,
      args: [context.actionIntentId, c.symbol, c.side, `${env.exchange}:${c.symbol}:${c.side}`] })).rows[0];
      if (!action) continue;
      let accepted: boolean;
      let acceptedAt: number | null = null;
      if (["opened", "closed_feedback"].includes(String(c.status)) && context.phase === "filled" &&
        c.linked_position_uid && c.linked_position_uid === context.positionUid &&
        context.orderId && action.order_id === context.orderId && action.status === "committed" &&
        Number.isFinite(context.fillQuantity) && context.fillQuantity > 0) {
        const fills = await db.execute({ sql: `SELECT * FROM trades WHERE position_uid=? AND order_id=? AND symbol=?
          AND type='open' AND side=? AND status='filled' AND quantity>0 AND price>0`,
        args: [c.linked_position_uid, context.orderId, c.symbol, c.side] });
        if (fills.rows.length !== 1 ||
          !Number.isFinite(context.fillPrice) ||
          Math.abs(Number(fills.rows[0].price) - context.fillPrice) > 1e-9 ||
          Math.abs(Number(fills.rows[0].quantity) - context.fillQuantity) > 1e-9) continue;
        // closed_feedback updates the candidate later. Cooldown starts at the original
        // committed open, never at close/feedback or the time this reconciliation runs.
        const committedAt = Date.parse(String(action.updated_at ?? fills.rows[0].timestamp));
        if (!Number.isFinite(committedAt) || committedAt < reservedSecond || committedAt > now) continue;
        acceptedAt = Math.max(committedAt, Number(receipt.reserved_at));
        accepted = true;
      } else if (c.status === "rejected" && context.phase === "submitting" && action.status === "failed") {
        const proof = JSON.parse(String(c.feedback_json))?.executionRecovery;
        if (proof?.outcome !== "confirmed_unfilled" || !proof.orderId ||
          proof.orderId !== action.order_id || proof.clientOrderId !== request.clientOrderId ||
          Date.parse(proof.observedAt) !== observedAt) continue;
        const conflict = await db.execute({ sql: `SELECT 1 FROM trades WHERE symbol=? AND order_id=? AND quantity>0
          UNION ALL SELECT 1 FROM positions WHERE symbol=? AND entry_order_id=? AND quantity>0 LIMIT 1`,
        args: [c.symbol, proof.orderId, c.symbol, proof.orderId] });
        if (conflict.rows.length) continue;
        if (tables.rows.some(row => row.name === "quant_exchange_fills") &&
          (await db.execute({ sql: "SELECT 1 FROM quant_exchange_fills WHERE environment=? AND contract=? AND order_id=? LIMIT 1",
            args: [env.id, request.contract, proof.orderId] })).rows.length) continue;
        accepted = false;
      } else continue;
      const changed = await db.execute({ sql: `UPDATE scanner_cooldown_receipts
        SET status=?,accepted_at=?,terminal_reason=? WHERE signal_id=? AND status='pending'`,
      args: [accepted ? "accepted" : "rejected", acceptedAt,
        `reconciled_candidate_${accepted ? "filled" : "confirmed_unfilled"}:${c.id}`, receipt.signal_id] });
      resolved += changed.rowsAffected;
    } catch (error) {
      // Malformed legacy proof cannot authorize admission; database failures still propagate.
      if (!(error instanceof SyntaxError)) throw error;
    }
  }
  return resolved;
}
