import type { Client } from "@libsql/client";
import { createPositionUid, buildExchangePositionKey } from "../utils/positionProfiles";
import { assertQuantEnvironment } from "./environment";
import { createQuantExitPolicy } from "./exitPolicy";
import type { QuantOrderContext, QuantOrderIntent } from "./orderJournal";

/** Preserve ownership before an immediate reduce-only rollback, even when fill history has not arrived. */
export function quantPositionSnapshot(intent: QuantOrderIntent, context: QuantOrderContext,
  orderId: string, quantity: number, price: number, openedAt: string) {
  const { signal, config, leverage } = context;
  if (!signal || !config || !leverage || signal.symbol !== intent.symbol || !(quantity > 0) || !(price > 0))
    throw new Error("量化仓位快照缺少冻结的成交上下文");
  const environment = assertQuantEnvironment(intent.execution, intent.environment);
  // A rejected fill is still recoverable for immediate rollback. Keep the original target and cap exposure.
  let policy;
  try { policy = createQuantExitPolicy(signal, config, price, leverage, context.exitRisk); }
  catch { policy = createQuantExitPolicy(signal, config, signal.entry, leverage, context.exitRisk); }
  const original = JSON.parse(context.intentNote || "{}");
  original.multiQuant = { ...original.multiQuant, environment, execution: intent.execution, strategy: signal.strategy,
    version: signal.version, ruleProfile: signal.ruleProfile,ruleVersion:signal.ruleVersion, maxHoldingHours: signal.maxHoldingHours, barClose: signal.barClose, exitPolicy: policy };
  if(context.portfolio)original.multiQuant.portfolio=context.portfolio;
  if(signal.selection)original.multiQuant.selection=signal.selection;
  return { position_uid: createPositionUid({ symbol: signal.symbol, side: signal.side, riskProfile: "scalp", orderId }),
    exchange: environment.exchange, exchange_position_key: buildExchangePositionKey({ exchange: environment.exchange, symbol: signal.symbol, side: signal.side }),
    symbol: signal.symbol, quantity, entry_price: price, current_price: price, liquidation_price: 0, unrealized_pnl: 0,
    leverage, side: signal.side, entry_order_id: orderId, opened_at: openedAt,
    time_horizon: "scalp", risk_profile: "scalp", source: "scanner", opened_strategy: `multi_quant:${signal.strategy}:v${signal.version}`,
    stop_loss: policy.stopPrice, profit_target: policy.targetPrice, intent_note: JSON.stringify(original) };
}

export async function restoreQuantPositionSnapshot(db: Client, snapshot: Record<string, unknown>) {
  const current = await db.execute({ sql: "SELECT * FROM positions WHERE position_uid=?", args: [String(snapshot.position_uid)] });
  if (current.rows.length) return current.rows[0];
  const others = await db.execute({ sql: "SELECT * FROM positions WHERE symbol=? AND side=? AND ABS(CAST(quantity AS REAL))>0", args: [String(snapshot.symbol), String(snapshot.side)] });
  if (others.rows.length) throw new Error("恢复快照时存在其他同侧仓位，禁止合并归属");
  const schema = await db.execute("PRAGMA table_info(positions)");
  const columns = schema.rows.map(r => String(r.name)).filter(name => name !== "id" && /^[a-z_]+$/.test(name) && snapshot[name] !== undefined);
  await db.execute({ sql: `INSERT INTO positions(${columns.join(",")}) VALUES(${columns.map(() => "?").join(",")})`, args: columns.map(c => snapshot[c] as string | number | null) });
  return (await db.execute({ sql: "SELECT * FROM positions WHERE position_uid=?", args: [String(snapshot.position_uid)] })).rows[0];
}
