import type {MigrationConnection} from './migrations';

/** Additive compatibility for existing forward tables, before dependent indexes are created. */
export async function ensureLegacyScannerForwardColumns(client: MigrationConnection): Promise<void> {
  const columns = await client.execute('PRAGMA table_info(scanner_forward_evaluations)');
  if (!columns.rows.length) return;
  const names = new Set(columns.rows.map(row => String(row.name)));
  const additions: Record<string, string> = {
    outcome_status: "TEXT DEFAULT 'pending'",
    outcome_price: 'REAL', outcome_return_pct: 'REAL', outcome_mfe_pct: 'REAL',
    outcome_mae_pct: 'REAL', outcome_success: 'INTEGER', outcome_checked_at: 'INTEGER',
    forward_dedupe_key: 'TEXT', forward_protocol: 'TEXT', outcome_evidence: 'TEXT',
    strategy_spec_id: 'INTEGER', strategy_spec_hash: 'TEXT',
    strategy_spec_application_id: 'INTEGER', strategy_spec_applied_at: 'TEXT',
  };
  for (const [name, definition] of Object.entries(additions)) {
    if (!names.has(name)) await client.execute(
      `ALTER TABLE scanner_forward_evaluations ADD COLUMN ${name} ${definition}`
    );
  }
}
