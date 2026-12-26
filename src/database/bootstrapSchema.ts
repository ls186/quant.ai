import {prepareRetentionIndexes} from './dataRetention';
import { SCANNER_EXECUTION_SCHEMA } from "./scannerExecutionSchema";
import { SCANNER_DECISION_SCHEMA } from "./scannerDecisionSchema";
import { GATE_SHADOW_SCHEMA } from '../scanner/utils/gateShadowSchema';
import type { Client } from '@libsql/client';
import { CREATE_TABLES_SQL } from './schema';
import { ensureLegacyScannerForwardColumns } from './scannerLegacySchema';

/** Commit base DDL together: avoid per-object fsync and partially installed schema. */
export async function bootstrapSchema(client: Pick<Client, 'transaction'>): Promise<void> {
  const transaction = await client.transaction('write');
  try {
    const hasCoreTables = (await transaction.execute(
      "SELECT 1 FROM sqlite_master WHERE type='table' AND name IN ('positions','agent_decisions','trades') LIMIT 1"
    )).rows.length > 0;
    const hasSystemConfig = (await transaction.execute(
      "SELECT 1 FROM sqlite_master WHERE type='table' AND name='system_config' LIMIT 1"
    )).rows.length > 0;
    // The atomic cold-start seed can precede portfolio initialization.
    const hasLegacyRuntime = hasSystemConfig && (await transaction.execute(
      `SELECT 1 FROM system_config WHERE key NOT LIKE 'startup:%' AND NOT (
        key IN ('account_history:origin','account_history:configured_seed','safety:execution_environment')
        AND EXISTS (SELECT 1 FROM system_config WHERE key='account_history:origin' AND value='new')
      ) LIMIT 1`
    )).rows.length > 0;
    const fresh = !hasCoreTables && !hasLegacyRuntime;
    await ensureLegacyScannerForwardColumns(transaction);
    await transaction.executeMultiple(CREATE_TABLES_SQL);
    // New installations use portfolio evaluation when the operator enables the AI loop.
    // Upgrades keep their existing selection, including the implicit legacy path.
    if (fresh) {
      const { portfolioKey } = await import('../portfolio/store');
      const { defaults } = await import('../portfolio/policy');
      await transaction.execute({
        sql: "INSERT OR IGNORE INTO system_config(key,value,updated_at) VALUES(?,?,?)",
        args: [portfolioKey, JSON.stringify({epoch:'initial',policy:{...defaults,mode:'shadow'}}), new Date().toISOString()],
      });
    }
    await transaction.executeMultiple(GATE_SHADOW_SCHEMA);
    await transaction.executeMultiple(SCANNER_DECISION_SCHEMA);
    await transaction.execute(SCANNER_EXECUTION_SCHEMA);
    const hasRestingTable = (await transaction.execute(
      "SELECT 1 FROM sqlite_master WHERE type='table' AND name='llm_resting_orders' LIMIT 1"
    )).rows.length > 0;
    if (hasRestingTable) {
      const cols = (await transaction.execute("PRAGMA table_info(llm_resting_orders)")).rows.map((r) => String(r.name));
      for (const col of ["owner", "decision_id", "strategy_version"]) {
        if (!cols.includes(col)) {
          await transaction.execute(`ALTER TABLE llm_resting_orders ADD COLUMN ${col} TEXT`);
        }
      }
      if (cols.includes("intent_note")) {
        await transaction.execute(
          "UPDATE llm_resting_orders SET owner='midterm_4h_trend' WHERE (owner IS NULL OR owner='') AND intent_note LIKE '%midterm_4h%'"
        );
      }
    }
    await prepareRetentionIndexes(transaction,undefined,true);
    await transaction.commit();
  } catch (error) {
    if (!transaction.closed) await transaction.rollback();
    throw error;
  } finally {
    transaction.close();
  }
}
