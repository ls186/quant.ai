import type { Client } from "@libsql/client";
import { configuration } from "./store";
import { isTradingLoopsEnabled } from "../system/tradingLoopsSwitch";
import { getRuntimeString } from "../utils/runtimeConfig";
import { executionAvailable } from "./reservation";

// Transfer the short-lived entry reservation into the resting ledger atomically.
// The same client id survives timeouts, reconciliation and partial fills.
export async function installRestingProjection(db: Client) {
  await db.executeMultiple(`
    CREATE TRIGGER IF NOT EXISTS portfolio_resting_v1
    AFTER UPDATE OF status,filled_quantity ON llm_resting_orders
    WHEN NEW.owner='portfolio'
    BEGIN
      UPDATE account_risk_reservations SET status='released',remaining=0,revision=revision+1,
        updated=CAST((julianday('now')-2440587.5)*86400000 AS INTEGER)
        WHERE id=NEW.id AND cycle_id=NEW.decision_id AND environment=NEW.environment AND status='reserved';
      UPDATE ai_portfolio_actions SET
        status=CASE NEW.status WHEN 'open' THEN 'resting' WHEN 'filled' THEN 'settled' ELSE NEW.status END,
        receipt=json_object('execution','gtx','orderId',NEW.order_id,'limit',NEW.limit_price,
          'requested',NEW.quantity,'quantity',NEW.filled_quantity,'price',NEW.avg_fill_price,
          'stopPrice',NEW.stop_loss,'expires',NEW.expires_at,
          'fee',(SELECT fee FROM trades WHERE order_id=NEW.order_id AND symbol=NEW.symbol AND type='open'
            AND position_uid=NEW.symbol||'-'||NEW.side||'-'||NEW.risk_profile||'-'||NEW.order_id LIMIT 1),
          'uid',CASE WHEN NEW.filled_quantity>0 THEN NEW.symbol||'-'||NEW.side||'-'||NEW.risk_profile||'-'||NEW.order_id END),
        updated=CAST((julianday('now')-2440587.5)*86400000 AS INTEGER)
        WHERE cycle_id=NEW.decision_id AND intent_id=NEW.id AND action='select';
      UPDATE ai_portfolio_cycles SET
        status=CASE NEW.status WHEN 'open' THEN 'resting' WHEN 'filled' THEN 'settled' ELSE NEW.status END,
        reason=CASE WHEN NEW.status='uncertain' THEN 'receipt_pending' WHEN NEW.status='failed' THEN 'entry_denied'
          WHEN NEW.cancel_reason IN ('portfolio_cancel','portfolio_reprice','ttl_expired','price_ran_away',
            'structure_invalidated','portfolio_disabled') THEN NEW.cancel_reason ELSE NULL END,
        updated=CAST((julianday('now')-2440587.5)*86400000 AS INTEGER)
        WHERE id=NEW.decision_id AND environment=NEW.environment;
    END;
  `);
}

export async function restingStillEnabled(db: Client, epoch: string) {
  const cfg = await configuration(db);
  return executionAvailable() && cfg.policy.mode === "execute" && cfg.policy.resting &&
    epoch === "portfolio_gtx:" + cfg.epoch && await isTradingLoopsEnabled() &&
    (await db.execute("SELECT value FROM system_config WHERE key='operation_mode'")).rows[0]?.value === "trading_loop" &&
    (await getRuntimeString("LLM_RESTING_LIMIT_ORDER_ENABLED",process.env.LLM_RESTING_LIMIT_ORDER_ENABLED || "false")).trim().toLowerCase() === "true" &&
    (await (await import("../services/decisionDispatch")).loadDispatchConfig(db)).enabled;
}
