import type { Client } from '@libsql/client';

// Older databases have only the live diagnostic table. A trim moves rows
// atomically, so a report transaction sees each event in exactly one source.
export async function reportGates(db: Pick<Client,'execute'>, funnel: boolean | "count" | "summary" = false) {
  const archive = await db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='scanner_report_gates'");
  if (!archive.rows.length) return "scanner_gate_events";
  const fields = funnel === "summary" ? "gate_id,action,reason_code,created_at" :
    funnel === "count" ? "gate_id,created_at" :
    funnel ? "id,gate_id,symbol,signal_id,created_at,metadata_json" :
    "action,reason_code,gate_id,created_at,metadata_json";
  return `(SELECT stage,${fields} FROM scanner_gate_events
    UNION ALL SELECT 'aggregator',${fields} FROM scanner_report_gates)`;
}

// Older compatibility rows wrote bridge grade rejections as passes.
export const reportedGateAction = (alias = "") =>
  `CASE WHEN ${alias}gate_id = 'ignored' AND ${alias}reason_code = 'below_bridge_min_grade' THEN 'block' ELSE ${alias}action END`;

// A single statement keeps the totals and reasons on the same side of a trim.
// Only terminal events count aggregation outcomes. Other retained events are
// diagnostics and several can describe a single candidate.
export async function retainedGateSummary(db: Pick<Client,"execute">, since: string, until: string, limit: number) {
  const gates = await reportGates(db, "summary");
  const { rows } = await db.execute({
    sql: `SELECT reason_code, ${reportedGateAction()} AS reported_action, COUNT(*) AS n,
      SUM(CASE WHEN stage='aggregator' AND gate_id='aggregation_terminal' THEN 1 ELSE 0 END) AS terminals
      FROM ${gates} WHERE julianday(created_at)>=julianday(?) AND julianday(created_at)<julianday(?)
      GROUP BY reason_code, reported_action ORDER BY n DESC, reason_code, reported_action`,
    args: [since,until],
  });
  let total = 0, aggregationTerminals = 0, aggregationEmitted = 0;
  for (const row of rows) {
    total += Number(row.n);
    aggregationTerminals += Number(row.terminals);
    if (row.reason_code === "aggregation_emitted") aggregationEmitted += Number(row.terminals);
  }
  return {total, aggregationTerminals, aggregationEmitted, byReason: rows.slice(0,limit).map(row=>({
    reasonCode:String(row.reason_code || "unknown"), action:String(row.reported_action || "unknown"), count:Number(row.n),
  }))};
}
