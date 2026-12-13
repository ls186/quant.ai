import { createHash } from 'node:crypto';
import type { Client } from '@libsql/client';
import type { QuantOrderIntent } from './orderJournal';
import { inspectRecoveryOrder, recordQuantOrderObservation } from './orderObservation';
import { exchangeDecimal } from '../utils/exchangeDecimal';

export const SUBMISSION_RECEIPT_SQL = [
  `CREATE TABLE IF NOT EXISTS quant_order_submission_receipts (
    client_order_id TEXT PRIMARY KEY, payload TEXT NOT NULL, digest TEXT NOT NULL, observed_at INTEGER NOT NULL)`,
  `CREATE TRIGGER IF NOT EXISTS quant_submission_no_replace BEFORE INSERT ON quant_order_submission_receipts
    WHEN EXISTS(SELECT 1 FROM quant_order_submission_receipts WHERE client_order_id=NEW.client_order_id OR rowid=NEW.rowid)
    BEGIN SELECT RAISE(ABORT,'Submission receipts are immutable'); END`,
  `CREATE TRIGGER IF NOT EXISTS quant_submission_no_update BEFORE UPDATE ON quant_order_submission_receipts
    BEGIN SELECT RAISE(ABORT,'Submission receipts are immutable'); END`,
  `CREATE TRIGGER IF NOT EXISTS quant_submission_no_delete BEFORE DELETE ON quant_order_submission_receipts
    BEGIN SELECT RAISE(ABORT,'Submission receipts must be retained'); END`,
];
const digest = (text: string) => createHash('sha256').update(text).digest('hex');
function inspect(intent: QuantOrderIntent, receipt: any) {
  const request = JSON.parse(intent.request_json);
  if (!intent.environment.startsWith('binance:') || receipt?.clientOrderId !== intent.client_order_id)
    throw new Error('提交回执账户或客户端标识不一致');
  const observed = inspectRecoveryOrder(receipt, request, intent.order_id);
  const price = exchangeDecimal(receipt.fill_price, '提交回执成交均价');
  if (price < 0 || (observed.filledSize > 0 && price <= 0)) throw new Error('提交回执成交均价无效');
  return observed;
}

/** Only the adapter's explicit exchange receipt qualifies; a synthetic ACK never does. */
export async function saveSubmissionReceipt(db: Client, intent: QuantOrderIntent, receipt: unknown) {
  const observed = inspect(intent, receipt);
  const payload = JSON.stringify({protocol: 1, environment: intent.environment, clientOrderId: intent.client_order_id,
    request: intent.request_json, receipt});
  await db.execute({sql: 'INSERT INTO quant_order_submission_receipts(client_order_id,payload,digest,observed_at) VALUES(?,?,?,?)',
    args: [intent.client_order_id, payload, digest(payload), Date.now()]});
  await recordQuantOrderObservation(db, intent, observed);
}

/** A -2013 is never zero-fill evidence. Only a previously saved terminal response can replace it. */
export async function queryWithSubmissionReceipt(db: Client, intent: QuantOrderIntent, query: () => Promise<any>) {
  try { return await query(); }
  catch (error) {
    if (!intent.environment.startsWith('binance:') ||
        !(error instanceof Error) || !/^Binance GET \/fapi\/v1\/order failed: 400 \(code -2013\)/.test(error.message)) throw error;
    const row = (await db.execute({sql: 'SELECT * FROM quant_order_submission_receipts WHERE client_order_id=?',
      args: [intent.client_order_id]})).rows[0];
    if (!row) throw error;
    const payload = String(row.payload);
    if (digest(payload) !== row.digest) throw new Error('提交回执摘要不匹配');
    const proof = JSON.parse(payload);
    if (proof.protocol !== 1 || proof.environment !== intent.environment || proof.clientOrderId !== intent.client_order_id ||
        proof.request !== intent.request_json) throw new Error('提交回执与冻结委托不一致');
    const observed = inspect(intent, proof.receipt);
    if (!observed.isTerminal) throw error;
    await recordQuantOrderObservation(db, intent, observed);
    return proof.receipt;
  }
}
