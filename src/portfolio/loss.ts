import type { Client } from "@libsql/client";

// Shanghai loss-day accounting. Quant fills supersede mirrored trade rows.
// Charge entry commission at entry and remove its allocated portion from lifetime exit PnL.
export async function dayLoss(
	db: Pick<Client, "execute">,
	environment: string,
	now: number,
) {
	const start =
		Math.floor((now + 8 * 3600000) / 86400000) * 86400000 - 8 * 3600000;
	const schema = new Set(
		(
			await db.execute(
				"SELECT name FROM sqlite_master WHERE type IN ('table','view')",
			)
		).rows.map((r) => r.name),
	);
	const fills = schema.has("quant_owned_fills"),
		funding = schema.has("quant_funding_payments"),
		equityTrades = schema.has("tokenized_stock_contract_trades");
	const row = (
		await db.execute({
			sql: `WITH boundary AS (SELECT ? AS env,? AS start_ms), owned AS (
 ${fills ? "SELECT position_uid,order_id,type,timestamp,pnl,json_extract(payload,'$.fee') AS fee,json_extract(payload,'$.quantity') AS qty FROM quant_owned_fills,boundary WHERE environment=env" : "SELECT NULL position_uid,NULL order_id,NULL type,NULL timestamp,NULL pnl,NULL fee,NULL qty WHERE 0"}
 ), costs AS (
 SELECT position_uid,SUM(fee)/NULLIF(SUM(qty),0) unit FROM owned WHERE type='open' GROUP BY position_uid
 ), events AS (
 SELECT t.pnl amount FROM trades t,boundary WHERE t.type='close' AND t.status='filled'
 AND datetime(t.timestamp)>=datetime(start_ms/1000,'unixepoch') AND NOT EXISTS
 (SELECT 1 FROM owned o WHERE o.type='close' AND o.position_uid=t.position_uid AND o.order_id=t.order_id)
 UNION ALL
 SELECT CASE WHEN o.type='open' THEN -o.fee
 ${schema.has("quant_events") && schema.has("quant_order_intents") && schema.has("quant_exchange_fills") ? `
 -- Legacy entries live only in trades. A verified native exit already includes
 -- the allocated entry fee, which was never charged separately in owned.
 WHEN o.type='close' AND c.position_uid IS NULL AND EXISTS (
   SELECT 1 FROM trades t
   JOIN quant_order_intents i ON i.environment=env AND i.symbol=t.symbol AND i.action='close'
     AND i.status='unfilled' AND i.order_id IS NULL AND json_type(i.context_json,'$.legacyClose')='object'
     AND json_extract(i.context_json,'$.position.position_uid')=t.position_uid
   JOIN quant_events e ON e.id='recovery:native-close:'||i.client_order_id AND e.status='reconciled' AND e.symbol=t.symbol
   WHERE t.position_uid=o.position_uid AND t.order_id=o.order_id AND t.status='filled' AND t.type='close'
     AND t.order_source IN ('native_stop','native_take_profit') AND t.quantity>0
     AND json_extract(e.payload,'$.environment')=env AND json_extract(e.payload,'$.positionUid')=t.position_uid
     AND json_extract(e.payload,'$.nativeOrderId')=t.order_id AND json_extract(e.payload,'$.quantity')=t.quantity
     AND (SELECT COUNT(*) FROM trades x WHERE x.position_uid=t.position_uid AND x.order_id=t.order_id AND x.status='filled')=1
     AND EXISTS (SELECT 1 FROM owned f WHERE f.position_uid=t.position_uid AND f.order_id=t.order_id AND f.type='close'
       GROUP BY f.position_uid HAVING COUNT(*)=COUNT(f.pnl) AND COUNT(*)=COUNT(f.qty)
       AND ABS(SUM(f.qty)-t.quantity)<=1e-9*t.quantity AND ABS(SUM(f.pnl)-t.pnl)<=1e-8)
 ) THEN o.pnl` : ""}
 ELSE o.pnl+c.unit*o.qty END
 FROM owned o LEFT JOIN costs c ON o.position_uid=c.position_uid,boundary WHERE o.timestamp>=start_ms
 ${funding ? "UNION ALL SELECT amount FROM quant_funding_payments,boundary WHERE timestamp>=start_ms AND environment=env" : ""}
 ${equityTrades ? "UNION ALL SELECT CAST(json_extract(metadata_json,'$.realizedPnl') AS REAL) FROM tokenized_stock_contract_trades,boundary WHERE type='close' AND COALESCE(json_extract(metadata_json,'$.executionMode'),'')!='dry_run' AND COALESCE(json_extract(metadata_json,'$.executionEnvironment'),env)=env AND json_extract(metadata_json,'$.realizedPnl') IS NOT NULL AND datetime(timestamp)>=datetime(start_ms/1000,'unixepoch')" : ""}
 ) SELECT COALESCE(SUM(CASE WHEN amount<0 THEN -amount ELSE 0 END),0) loss,
 COUNT(*)-COUNT(amount) invalid FROM events`,
			args: [environment, start],
		})
	).rows[0];
	const loss = Number(row.loss);
	if (
		row.invalid ||
		!Number.isFinite(loss) ||
		(!fills && schema.has("quant_exchange_fills"))
	)
		throw Error("daily_loss_unknown");
	return loss;
}
