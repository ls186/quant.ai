import type { Client } from '@libsql/client';

export const SCANNER_DECISION_SCHEMA = `CREATE TABLE IF NOT EXISTS scanner_decisions (
  id TEXT PRIMARY KEY, signal_id TEXT, symbol TEXT, action TEXT, confidence REAL,
  reasoning TEXT, tool_calls TEXT, requested_data TEXT, ttl_ms INTEGER, created_at TEXT
);`;

type Reader = Pick<Client, 'execute'>;
const ready = new WeakMap<Reader, Promise<void>>();
/** Reads can precede the first AI decision. Failed initialization must remain retryable. */
export function ensureScannerDecisionTable(client: Reader): Promise<void> {
  let pending = ready.get(client);
  if (!pending) {
    pending = client.execute(SCANNER_DECISION_SCHEMA).then(() => undefined).catch(error => {
      ready.delete(client);
      throw error;
    });
    ready.set(client, pending);
  }
  return pending;
}

export async function readScannerDecisionHistory(client: Reader, symbol: string) {
  await ensureScannerDecisionTable(client);
  // A read error is not equivalent to no history; the bridge must fail closed and audit it.
  return client.execute({sql: `SELECT created_at, action FROM scanner_decisions
    WHERE symbol = ? ORDER BY created_at DESC LIMIT 30`, args: [symbol]});
}
