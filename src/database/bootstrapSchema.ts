import { SCANNER_DECISION_SCHEMA } from "./scannerDecisionSchema";
import { GATE_SHADOW_SCHEMA } from '../scanner/utils/gateShadowSchema';
import type { Client } from '@libsql/client';
import { CREATE_TABLES_SQL } from './schema';
import { ensureLegacyScannerForwardColumns } from './scannerLegacySchema';

/** Commit base DDL together: avoid per-object fsync and partially installed schema. */
export async function bootstrapSchema(client: Pick<Client, 'transaction'>): Promise<void> {
  const transaction = await client.transaction('write');
  try {
    await ensureLegacyScannerForwardColumns(transaction);
    await transaction.executeMultiple(CREATE_TABLES_SQL);
    await transaction.executeMultiple(GATE_SHADOW_SCHEMA);
    await transaction.executeMultiple(SCANNER_DECISION_SCHEMA);
    await transaction.commit();
  } catch (error) {
    if (!transaction.closed) await transaction.rollback();
    throw error;
  } finally {
    transaction.close();
  }
}
