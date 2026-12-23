import type { Client } from '@libsql/client';

// Older databases have only the live diagnostic table. A trim moves rows
// atomically, so a report transaction sees each event in exactly one source.
export async function reportGates(db: Pick<Client,'execute'>, funnel: boolean | "count" = false) {
  const archive = await db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='scanner_report_gates'");
  if (!archive.rows.length) return "scanner_gate_events";
  const fields = funnel === "count" ? "gate_id,created_at" :
    funnel ? "id,gate_id,symbol,signal_id,created_at,metadata_json" :
    "action,reason_code,gate_id,created_at,metadata_json";
  return `(SELECT stage,${fields} FROM scanner_gate_events
    UNION ALL SELECT 'aggregator',${fields} FROM scanner_report_gates)`;
}
