import type {Client} from '@libsql/client';

export const SCANNER_EXECUTION_SCHEMA = `CREATE TABLE IF NOT EXISTS scanner_executions (
  id TEXT PRIMARY KEY, symbol TEXT, order_id TEXT, side TEXT, leverage INTEGER, amount_usdt REAL,
  entry_price REAL, stop_loss TEXT, take_profit_stages TEXT, trailing_stops TEXT, alerts_created INTEGER, created_at TEXT
)`;

// A forwarded signal is insufficient. Require a durable candidate or bridge order,
// the bound account, a unique filled open and a matching exchange fill set.
// Historical stop/alert settings are unknown, never infer them from today's configuration.
const candidate = `
SELECT c.source_signal_id AS signal_id, c.symbol, c.side, c.linked_position_uid AS uid,
       json_extract(c.execution_context,'$.orderId') AS oid,
       json_extract(c.execution_context,'$.openPlan.multiplier') AS multiplier,
       c.target_profile AS profile, c.execution_context AS ctx
FROM position_cycle_candidates c
WHERE c.status IN ('opened','closed_feedback') AND c.source_signal_id <> '' AND c.linked_position_uid <> ''
  AND json_valid(c.execution_context) AND json_valid(c.execution_environment)
  AND json_extract(c.execution_environment,'$.id') = (SELECT env FROM binding)
  AND json_extract(c.execution_context,'$.phase')='filled'
  AND json_extract(c.execution_context,'$.positionUid')=c.linked_position_uid
  AND json_extract(c.execution_context,'$.openPlan.riskProfile')=c.target_profile
  AND json_extract(c.execution_context,'$.request.contract')=c.symbol||'_USDT'
  AND 1=(SELECT COUNT(*) FROM position_cycle_candidates x WHERE x.linked_position_uid=c.linked_position_uid)`;

const bridge = `
SELECT b.signal_id, b.symbol, b.side, t.position_uid AS uid, a.order_id AS oid,
       json_extract(b.execution_json,'$.openPlan.multiplier') AS multiplier,
       json_extract(b.execution_json,'$.openPlan.riskProfile') AS profile, NULL AS ctx
FROM scanner_bridge_orders b JOIN position_action_intents a ON a.intent_id=b.action_intent_id
JOIN trades t ON t.symbol=b.symbol AND t.side=b.side AND t.type='open' AND t.order_id=a.order_id
WHERE b.environment_id=(SELECT env FROM binding) AND b.signal_id<>'' AND a.status='committed'
  AND a.action='open' AND a.symbol=b.symbol AND a.side=b.side AND a.order_id<>''
  AND json_valid(b.execution_json) AND json_extract(b.execution_json,'$.bridgeAddition') IS NULL
  AND json_extract(b.execution_json,'$.actionIntentId')=a.intent_id
  AND json_extract(b.execution_json,'$.request.clientOrderId')=b.client_order_id
  AND json_extract(b.execution_json,'$.request.contract')=b.symbol||'_USDT'`;

export function scannerExecutionInsert(sources: {candidate: boolean; bridge: boolean}) {
  const origins = [sources.candidate && candidate, sources.bridge && bridge].filter(Boolean);
  if (!origins.length) return null;
  return `WITH binding AS (
    SELECT json_extract(value,'$.id') AS env FROM system_config WHERE key='quant:execution_environment'
      AND json_valid(value) AND json_extract(value,'$.account') <> 'unconfigured'
      AND json_extract(value,'$.network') IN ('testnet','live')
  ), origins AS (${origins.join(' UNION ALL ')}), proven AS (
    SELECT o.uid, o.oid, o.symbol, o.side, o.multiplier, t.quantity, t.price, t.leverage, t.timestamp
    FROM origins o JOIN trades t ON t.position_uid=o.uid AND t.order_id=o.oid AND t.symbol=o.symbol
      AND t.side=o.side AND t.risk_profile=o.profile AND t.status='filled' AND t.type='open'
    WHERE o.uid<>'' AND o.oid<>'' AND o.side IN ('long','short') AND julianday(t.timestamp) IS NOT NULL
      AND t.quantity>0 AND t.price>0 AND t.leverage>0 AND typeof(o.multiplier) IN ('integer','real') AND o.multiplier>0
      AND (o.ctx IS NULL OR (json_extract(o.ctx,'$.fillQuantity')=t.quantity
        AND json_extract(o.ctx,'$.fillPrice')=t.price AND json_extract(o.ctx,'$.leverage')=t.leverage))
      AND NOT EXISTS (SELECT 1 FROM scanner_executions s WHERE s.symbol=t.symbol AND s.order_id=t.order_id)
      AND 1=(SELECT COUNT(*) FROM trades x WHERE x.order_id=t.order_id AND x.symbol=t.symbol AND x.type='open')
      AND 1=(SELECT COUNT(*) FROM origins x WHERE x.symbol=o.symbol AND x.oid=o.oid)
  )
  INSERT INTO scanner_executions(id,symbol,order_id,side,leverage,amount_usdt,entry_price,created_at)
  SELECT 'verified:'||p.symbol||':'||p.oid,p.symbol,p.oid,p.side,p.leverage,p.price*p.quantity*p.multiplier,p.price,p.timestamp
  FROM proven p JOIN quant_exchange_fills f ON f.contract=p.symbol||'_USDT' AND f.order_id=p.oid
    AND f.environment=(SELECT env FROM binding)
  GROUP BY p.symbol,p.oid
  HAVING COUNT(*)=COUNT(DISTINCT f.fill_id)
    AND MIN(CASE WHEN json_valid(f.payload) THEN CASE WHEN f.position_uid=p.uid AND f.type='open'
      AND f.fill_id=json_extract(f.payload,'$.id') AND f.order_id=json_extract(f.payload,'$.orderId')
      AND f.contract=json_extract(f.payload,'$.contract') AND json_extract(f.payload,'$.positionSide')=p.side
      AND json_extract(f.payload,'$.side')=CASE p.side WHEN 'long' THEN 'buy' ELSE 'sell' END
      AND json_extract(f.payload,'$.quantity')>0 AND json_extract(f.payload,'$.price')>0 THEN 1 ELSE 0 END ELSE 0 END)=1
    AND abs(sum(json_extract(f.payload,'$.quantity'))-p.quantity)<=1e-9*p.quantity
    AND abs(sum(json_extract(f.payload,'$.price')*json_extract(f.payload,'$.quantity'))-p.price*p.quantity)<=1e-8*p.price*p.quantity`;
}

// Single atomic insert. Never run this from a diagnostic GET or an order transaction.
export async function syncScannerExecutions(db: Pick<Client,'execute'>) {
  const tables = new Set((await db.execute("SELECT name FROM sqlite_master WHERE type='table'")).rows.map(r=>String(r.name)));
  if (!['system_config','trades','quant_exchange_fills','scanner_executions'].every(t=>tables.has(t))) return 0;
  const sql = scannerExecutionInsert({candidate:tables.has('position_cycle_candidates'),
    bridge:tables.has('scanner_bridge_orders') && tables.has('position_action_intents')});
  return sql ? (await db.execute(sql)).rowsAffected : 0;
}
