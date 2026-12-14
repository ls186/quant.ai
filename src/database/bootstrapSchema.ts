import {prepareRetentionIndexes} from './dataRetention';
import { SCANNER_DECISION_SCHEMA } from "./scannerDecisionSchema";
import { GATE_SHADOW_SCHEMA } from '../scanner/utils/gateShadowSchema';
import type { Client } from '@libsql/client';
import { CREATE_TABLES_SQL } from './schema';
import { ensureLegacyScannerForwardColumns } from './scannerLegacySchema';

/** Commit base DDL together: avoid per-object fsync and partially installed schema. */
export async function bootstrapSchema(client: Pick<Client, 'transaction'>): Promise<void> {
  const transaction = await client.transaction('write');
  try {
    const fresh = !(await transaction.execute(
      "SELECT 1 FROM sqlite_master WHERE type='table' AND name IN ('system_config','positions','agent_decisions','trades') LIMIT 1"
    )).rows.length;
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
    await prepareRetentionIndexes(transaction,undefined,true);
    await transaction.commit();
  } catch (error) {
    if (!transaction.closed) await transaction.rollback();
    throw error;
  } finally {
    transaction.close();
  }
}
