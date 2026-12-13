import type { Client } from '@libsql/client';
import { checkAccountSafety, clearAccountHaltAfterReconciliation, getAccountHalt } from './accountSafety';
import { NATIVE_PROTECTION_FAILURE_KEY } from './nativeProtectionFailure';
import { createLogger } from '../utils/loggerUtils';
import { isTransientReadHalt, recoverProtectedReadHalt, type ProtectedRecoveryClient } from './protectedHaltRecovery';
import { validateExchangePositions } from '../utils/positionStateUtils';
import { canRecoverOperationalHalt, isReconciledHaltRecoveryEnabled } from './operationalHaltPolicy';

const logger = createLogger({ name: 'automatic-halt-recovery', level: 'info' });
type RecoveryClient = Parameters<typeof clearAccountHaltAfterReconciliation>[1] & ProtectedRecoveryClient & {
  getFuturesAccount(): Promise<{total?: unknown; unrealisedPnl?: unknown}>;
};

/** Called after a complete native-protection inspection. Never clears unresolved submissions. */
export async function recoverTransientReadHalt(db: Client, client: RecoveryClient, now = Date.now()) {
  const candidate = await getAccountHalt(db);
  if (candidate && canRecoverOperationalHalt(candidate)) {
    if (!await isReconciledHaltRecoveryEnabled(db) || now-Date.parse(candidate.triggeredAt)<60_000) return false;
    const row=(await db.execute({sql:'SELECT value FROM system_config WHERE key=?',args:[NATIVE_PROTECTION_FAILURE_KEY]})).rows[0];
    await recoverProtectedReadHalt(db,client,candidate,row?String(row.value):undefined,now,true);
    logger.info({previousHalt:candidate,mode:'automatic_reconciled'},'订单恢复及账户、持仓、保护核验通过，自动解除技术性熔断');
    return true;
  }
  if (process.env.AUTO_RECOVER_TRANSIENT_READ_HALT === 'false') return false;
  const halt = await getAccountHalt(db);
  if (!halt || halt.closeRequired || halt.reason !== 'native_stop_verification_failed') return false;
  const age = now - Date.parse(halt.triggeredAt);
  if (!Number.isFinite(age) || age < 60_000) return false;
  const row = (await db.execute({sql:'SELECT value FROM system_config WHERE key=?',args:[NATIVE_PROTECTION_FAILURE_KEY]})).rows[0];
  if (!row) return false;
  const raw = String(row.value), failure = JSON.parse(raw);
  if (!isTransientReadHalt(halt, failure)) return false;
  // A healthy positions endpoint alone does not establish healthy account reads or acceptable equity.
  const accountHalt = await checkAccountSafety(db, await client.getFuturesAccount());
  if (JSON.stringify(accountHalt) !== JSON.stringify(halt)) return false;
  const positions = await client.getPositions(2, { forceRefresh: true });
  validateExchangePositions(positions);
  const protectedPositions = positions.some(position => Number(position.size) !== 0);
  if (protectedPositions) await recoverProtectedReadHalt(db, client, halt, raw, now);
  else await clearAccountHaltAfterReconciliation(db, client, halt, raw);
  logger.info({previousHalt: halt, mode:'automatic_transient_read', protectedPositions}, '交易所只读查询恢复，持仓及保护委托核验通过，自动解除账户熔断');
  return true;
}
