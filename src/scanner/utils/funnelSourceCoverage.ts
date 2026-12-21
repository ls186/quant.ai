import { FORWARD_CAPTURE_PATTERN } from './forwardCaptureLedger';
import type { Client } from '@libsql/client';

// Fixed identifiers only. Never interpolate request parameters into identifiers.
const SOURCES = [
  ['market_signals', 'created_at', 'event'],
  ['scanner_forward_evaluations', 'created_at', 'mutable_record'],
  ['position_cycle_candidates', 'created_at', 'mutable_record'],
  ['scanner_gate_events', 'created_at', 'event'],
  ['scanner_signal_attributions', 'created_at', 'event'],
  ['scanner_decisions', 'created_at', 'event'],
  ['scanner_executions', 'created_at', 'event'],
  ['agent_decisions', 'timestamp', 'event'],
  ['paper_trades', 'timestamp', 'event'],
  ['positions', 'opened_at', 'current_state'],
  ['trades', 'timestamp', 'event'],
  ['quant_order_intents', 'created_at', 'mutable_record'],
  ['quant_exchange_fills', 'timestamp', 'event'],
  ['quant_events', 'created_at', 'event'],
] as const;

export interface FunnelSourceWatermark {
  source: string;
  kind: 'event' | 'mutable_record' | 'current_state';
  timestampField: string;
  status: 'read' | 'missing' | 'failed';
  retainedRows: number | null;
  invalidTimestampRows: number | null;
  firstRetainedAt: string | null;
  lastRetainedAt: string | null;
  windowStartsBeforeFirstRetained: boolean | null;
}

/** Retained range is evidence about surviving rows, never proof of gap-free history. */
export async function readFunnelSourceWatermarks(reader: Pick<Client, 'execute'>, since: number): Promise<FunnelSourceWatermark[]> {
  const tables = new Set((await reader.execute("SELECT name FROM sqlite_master WHERE type IN ('table','view')")).rows.map(row => String(row.name)));
  const result: FunnelSourceWatermark[] = [];
  for (const [source, timestampField, kind] of SOURCES) {
    const item: FunnelSourceWatermark = {source, kind, timestampField, status: 'missing', retainedRows: null,
      invalidTimestampRows: null, firstRetainedAt: null, lastRetainedAt: null, windowStartsBeforeFirstRetained: null};
    if (tables.has(source)) {
      try {
        const time = `CASE WHEN typeof("${timestampField}") IN ('integer','real') THEN julianday("${timestampField}" / 1000.0, 'unixepoch') ELSE julianday("${timestampField}") END`;
        const forward = source === 'scanner_forward_evaluations';
        const row = (await reader.execute({sql:`SELECT COUNT(*) AS retained,
          COALESCE(SUM(CASE WHEN at IS NULL THEN 1 ELSE 0 END),0) AS invalid,
          strftime('%Y-%m-%dT%H:%M:%fZ',MIN(at)) AS first_at,
          strftime('%Y-%m-%dT%H:%M:%fZ',MAX(at)) AS last_at
          FROM (SELECT ${time} AS at FROM "${source}"${forward ? ' WHERE forward_dedupe_key GLOB ?' : ''})`,args:forward ? [FORWARD_CAPTURE_PATTERN] : []})).rows[0];
        item.status = 'read';
        item.retainedRows = Number(row.retained);
        item.invalidTimestampRows = Number(row.invalid);
        item.firstRetainedAt = row.first_at === null ? null : String(row.first_at);
        item.lastRetainedAt = row.last_at === null ? null : String(row.last_at);
        item.windowStartsBeforeFirstRetained = item.firstRetainedAt ? since < Date.parse(item.firstRetainedAt) : null;
      } catch {item.status = 'failed';}
    }
    result.push(item);
  }
  return result;
}
