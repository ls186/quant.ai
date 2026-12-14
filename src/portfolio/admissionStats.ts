import type { Client } from "@libsql/client";

// Gate events count individual scanner observations. Portfolio rows count cycles.
// Do not combine their denominators or treat a selection as an exchange fill.
export async function admissionStats(db: Pick<Client, "execute">, env: string, now = Date.now()) {
	const since = now - 86400000;
	const tables = new Set((await db.execute("SELECT name FROM sqlite_master WHERE type='table'")).rows.map(r => r.name));
	const china = (ms: number) => new Date(ms + 28800000).toISOString().slice(0,19) + "+08:00";
	const gates = tables.has("scanner_gate_events") ? (await db.execute({
		sql: `SELECT
			count(CASE WHEN stage='pipeline' AND reason_code='structure_found' THEN 1 END) AS hits,
			count(CASE WHEN stage='aggregator' AND reason_code='signal_emitted' THEN 1 END) AS emitted,
			count(CASE WHEN stage='llm' AND reason_code='below_llm_min_grade' THEN 1 END) AS gradeRejected
			FROM scanner_gate_events WHERE created_at BETWEEN ? AND ?`,
		args: [china(since),china(now)],
	})).rows[0] : null;
	const rows = tables.has("ai_portfolio_cycles") && tables.has("ai_portfolio_actions") ? (await db.execute({
		sql: `SELECT CASE WHEN c.cycle LIKE 'event-%' THEN 'scanner'
			WHEN c.cycle LIKE 'recheck-%' THEN 'recheck'
			WHEN c.cycle NOT GLOB '*[^0-9]*' THEN 'periodic' ELSE 'review' END AS source,
			count(DISTINCT c.id) AS cycles,
			count(DISTINCT CASE WHEN c.model IS NOT NULL THEN c.id END) AS calls,
			count(DISTINCT CASE WHEN a.action='select' THEN c.id END) AS selected,
			count(DISTINCT CASE WHEN a.intent_id IS NOT NULL THEN c.id END) AS intents,
			count(DISTINCT CASE WHEN json_extract(a.receipt,'$.orderId') IS NOT NULL THEN c.id END) AS receipts,
			count(DISTINCT CASE WHEN json_extract(a.receipt,'$.uid') IS NOT NULL
				AND CAST(json_extract(a.receipt,'$.quantity') AS REAL)>0 THEN c.id END) AS fills
			FROM ai_portfolio_cycles c LEFT JOIN ai_portfolio_actions a ON a.cycle_id=c.id AND a.action='select'
			WHERE c.environment=? AND c.mode='execute' AND c.as_of BETWEEN ? AND ? GROUP BY 1`,
		args: [env,since,now],
	})).rows : [];
	return {since, gates, rows};
}
