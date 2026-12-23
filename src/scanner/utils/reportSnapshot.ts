import type { Client } from '@libsql/client';
import { FORWARD_CAPTURE_PATTERN, readForwardCaptureCoverage } from './forwardCaptureLedger';
import { captureForwardCostModel } from './forwardCostModel';
import { buildForwardOutcomeReportAsync, type ForwardReportRow } from './forwardOutcomeReport';
import { gradeFunnel } from "./gradeFunnel";
import { gradeStudyReport } from "./gradeStudy";
import { conflictReport } from "./conflictStudy";
import { readForwardResearch } from "./forwardResearch";

export function reportWindow(input: {from:string;to:string}) {
  const parse = (value: string) => {
    if (!/^\d{4}-\d{2}-\d{2}T.+(?:Z|[+-]\d{2}:\d{2})$/.test(value)) throw new Error('invalid_forward_report_window');
    const time = Date.parse(value);
    if (!Number.isSafeInteger(time)) throw new Error('invalid_forward_report_window');
    return time;
  };
  const from = parse(input.from), to = parse(input.to), asOf = Date.now();
  if (from >= to || to > asOf || to - from > 7 * 86400000) throw new Error('invalid_forward_report_window');
  return {from,to,asOf};
}

export async function readReportSnapshot(dbClient: Client, input: { from: string; to: string }) {
  const {from,to,asOf} = reportWindow(input);
  const tx = await dbClient.transaction('read');
  let rows: ForwardReportRow[];
  let capture: Awaited<ReturnType<typeof readForwardCaptureCoverage>>;
  let funnel: Awaited<ReturnType<typeof gradeFunnel>> = null;
  let gradeStudy: Awaited<ReturnType<typeof gradeStudyReport>> = null;
  let conflicts: Awaited<ReturnType<typeof conflictReport>> = null;
  let research: Awaited<ReturnType<typeof readForwardResearch>> = null;
  let coverage: { earliestStoredAt: number | null; latestStoredAt: number | null; rowsRead: number; evidenceBytes: number };
  try {
    await tx.execute("PRAGMA query_only=ON");
    const args = [FORWARD_CAPTURE_PATTERN, from - 1441 * 60000, to];
    const budget = (await tx.execute({ sql: `SELECT COUNT(*) AS count,
      COALESCE(SUM(length(CAST(COALESCE(candidate,'') || COALESCE(evaluation,'') || COALESCE(forward_protocol,'') || COALESCE(outcome_evidence,'') AS BLOB))),0) AS bytes
      FROM scanner_forward_evaluations WHERE forward_dedupe_key GLOB ? AND timestamp >= ? AND timestamp < ?`, args })).rows[0];
    const count = Number(budget.count), bytes = Number(budget.bytes);
    if (count > 5000 || bytes > 16 * 1024 * 1024) throw new Error('forward_report_window_too_large');
    const boundaries = (await tx.execute({sql:'SELECT MIN(timestamp) AS earliest, MAX(timestamp) AS latest FROM scanner_forward_evaluations WHERE forward_dedupe_key GLOB ?',args:[FORWARD_CAPTURE_PATTERN]})).rows[0];
    coverage = { earliestStoredAt: boundaries.earliest === null ? null : Number(boundaries.earliest),
      latestStoredAt: boundaries.latest === null ? null : Number(boundaries.latest), rowsRead: count, evidenceBytes: bytes };
    rows = (await tx.execute({ sql: 'SELECT * FROM scanner_forward_evaluations WHERE forward_dedupe_key GLOB ? AND timestamp >= ? AND timestamp < ? ORDER BY timestamp, id', args })).rows as ForwardReportRow[];
    if (rows.length !== count) throw new Error('forward_report_snapshot_mismatch');
    capture = await readForwardCaptureCoverage(tx, from, to, asOf);
    funnel = await gradeFunnel(tx,from,to).catch(()=>null);
    gradeStudy = await gradeStudyReport(tx,from,to,asOf).catch(()=>null);
    conflicts = await conflictReport(tx,from,to,asOf).catch(()=>null);
    research = await readForwardResearch(tx, from, to).catch(() => null);
  } finally { tx.close(); }
  const current = captureForwardCostModel(process.env.SCANNER_FORWARD_COST_MODEL_JSON, asOf);
  return { ...await buildForwardOutcomeReportAsync(rows, { from, to, asOf }, current.status==="configured"?current.model:undefined), completeStoredWindow: true, coverage, capture, research, conflicts, gradeStudy, funnel,
    captureRetentionRate: capture.registeredUnitRetentionRate };
}
