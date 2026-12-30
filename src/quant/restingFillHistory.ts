import type { Client } from "@libsql/client";
import type { IExchangeClient } from "../services/exchangeClient";
import { executionIdentity, readExecutionEnvironmentBinding } from "./environment";
import { recordOwnedExecution } from "./ownedExecution";
import { provePositionFillLedger } from "./positionFillLedger";

const day = 86400000;
const near = (n: number, saved: unknown, tolerance = 1e-6) =>
  typeof saved === "number" && Math.abs(n - saved) <= tolerance;

/** Backfill at most one single-entry position per reconciliation cycle.
 * The exchange must independently reproduce every booked order. Never rewrite
 * existing trades, amend immutable fills, or assign account funding by time. */
export async function recoverRestingFillHistory(
  db: Client, client: Pick<IExchangeClient, "getExecutionFills" | "getContractInfo">, now: number,
) {
  const tables = await db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name IN ('llm_resting_orders','trades','positions')");
  if (tables.rows.length !== 3) return;
  const env = executionIdentity().id;
  if ((await readExecutionEnvironmentBinding(db))?.id !== env) return;
  const row = (await db.execute({
    sql: `SELECT t.position_uid, r.created_at FROM llm_resting_orders r
      JOIN trades t ON t.order_id=r.order_id AND t.symbol=r.symbol AND t.side=r.side
      LEFT JOIN quant_position_funding_checks c ON c.position_uid=t.position_uid AND c.environment=r.environment
      WHERE r.environment=? AND r.contract=t.symbol||'_USDT' AND r.status IN ('filled','partially_filled')
        AND t.type='open' AND t.status='filled' AND t.position_uid<>'' AND t.quantity=r.filled_quantity
        AND t.opened_strategy IN ('midterm_4h_ema20_gtx','portfolio','llm_resting_limit')
        AND datetime(r.created_at)>=datetime(?/1000,'unixepoch')
        AND c.proof_id IS NULL AND COALESCE(c.checked_at,0)<?
        AND (
          (NOT EXISTS (SELECT 1 FROM positions p WHERE p.position_uid=t.position_uid)
           AND EXISTS (SELECT 1 FROM trades x WHERE x.position_uid=t.position_uid AND x.type='close' AND x.status='filled'))
          OR (EXISTS (SELECT 1 FROM positions p WHERE p.position_uid=t.position_uid)
           AND NOT EXISTS (SELECT 1 FROM trades x WHERE x.position_uid=t.position_uid AND x.type='close')
           AND NOT EXISTS (SELECT 1 FROM quant_exchange_fills f WHERE f.position_uid=t.position_uid))
        )
        AND NOT EXISTS (SELECT 1 FROM quant_exchange_fills f WHERE f.position_uid=t.position_uid AND f.type='close')
      ORDER BY COALESCE(c.checked_at,0),t.id DESC LIMIT 1`,
    args: [env, now-79*day, now-6*3600000],
  })).rows[0];
  if (!row) return;
  const uid = String(row.position_uid);
  const read = async (conn: Pick<Client,"execute">) => (await conn.execute({
    sql: "SELECT * FROM trades WHERE position_uid=? ORDER BY id", args: [uid],
  })).rows;
  try {
    const trades = await read(db);
    const active = trades.length === 1;
    const checkPosition = async (conn: Pick<Client,"execute">) => {
      const positions = (await conn.execute({sql:"SELECT * FROM positions WHERE position_uid=?",args:[uid]})).rows;
      const p = positions[0], t = trades[0];
      if (active ? positions.length !== 1 || p.symbol !== t.symbol || p.side !== t.side ||
          p.entry_order_id !== t.order_id || p.opened_strategy !== t.opened_strategy ||
          p.exchange !== executionIdentity().exchange || !near(Number(t.quantity),p.quantity,1e-9) ||
          !near(Number(t.price),p.entry_price) : positions.length !== 0) throw Error("resting_position_changed");
    };
    await checkPosition(db);
    const openings = trades.filter(t => t.type === "open");
    const o = openings[0];
    if (openings.length !== 1 || !o || trades.some(t => t.symbol !== o.symbol || t.side !== o.side ||
        t.status !== "filled" || !t.order_id || !["open","close"].includes(String(t.type))) ||
        new Set(trades.map(t => t.order_id)).size !== trades.length) throw Error("ambiguous_resting_history");
    const startTime = Date.parse(String(row.created_at))-60000;
    const endTime = Math.min(now, Math.max(...trades.map(t => Date.parse(String(t.timestamp))))+60000);
    const contract = o.symbol+"_USDT";
    const side = String(o.side);
    if ((side !== "long" && side !== "short") || !Number.isFinite(startTime) || !Number.isFinite(endTime) ||
        endTime < startTime || endTime-startTime > 7*day) throw Error("invalid_resting_window");
    const raw = await client.getExecutionFills(contract, {startTime, endTime});
    const orders = new Set(trades.map(t => t.order_id));
    const fills = raw.filter(f => orders.has(f.orderId));
    const first = Math.min(...fills.map(f => f.timestamp));
    const last = Math.max(...fills.map(f => f.timestamp));
    if (raw.some(f => f.timestamp >= first && f.timestamp <= last &&
        (f.positionSide === side || f.positionSide === "net") && !orders.has(f.orderId)))
      throw Error("overlapping_resting_history");
    const info = await client.getContractInfo(contract);
    const entryOrderId = String(o.order_id);
    const ledger = provePositionFillLedger({
      fills, contract, side, entryOrderId, startTime, endTime,
      multiplier: Number(info.quantoMultiplier ?? info.quanto_multiplier),
      openings: [{orderId:entryOrderId,quantity:Number(o.quantity)}],
    });
    if (ledger.quantity !== (active ? Number(o.quantity) : 0) || ledger.closeOrders.size !== trades.length-1) throw Error("incomplete_resting_history");
    for (const t of trades) {
      const id = String(t.order_id);
      const item = t.type === "open" ? ledger.entries.get(id) : ledger.closeOrders.get(id);
      if (!item || !near(item.quantity,t.quantity,1e-9) || !near(item.price,t.price) ||
          !near(item.fee,t.fee) || (t.type === "close" && !near(ledger.closeOrders.get(id)!.pnl,t.pnl)))
        throw Error("unverified_resting_cost");
    }
    const tx = await db.transaction("write");
    try {
      if (executionIdentity().id !== env || (await readExecutionEnvironmentBinding(tx))?.id !== env ||
          JSON.stringify(await read(tx)) !== JSON.stringify(trades))
        throw Error("resting_history_changed");
      await checkPosition(tx);
      for (const f of fills) {
        const opening = f.orderId === entryOrderId;
        await recordOwnedExecution(tx,env,uid,String(o.risk_profile),f,opening?"open":"close",
          opening ? null : ledger.accounted.get(f.id)!.pnl);
      }
      await tx.commit();
    } finally { tx.close(); }
  } catch {
    // Persist a bounded retry without leaking exchange errors or replacing a proof.
    await db.execute({
      sql: `INSERT INTO quant_position_funding_checks(environment,position_uid,checked_at,last_error)
        VALUES(?,?,?,'历史挂单成交尚未完整核验')
        ON CONFLICT(environment,position_uid) DO UPDATE SET checked_at=excluded.checked_at,last_error=excluded.last_error
        WHERE proof_id IS NULL AND checked_at<excluded.checked_at`,
      args:[env,uid,now],
    });
  }
}
