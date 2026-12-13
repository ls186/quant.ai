import type {Client} from '@libsql/client';
import {riskConfigRevision} from './riskConfigRevision';
import {QuantEntryBlockedError} from './entryGuard';

export type QuantSignalConfig = {revision:string;runtimeConfigDigest:string};

/** Configuration and digest must come from the same SQLite read snapshot. */
export async function captureQuantSignalConfig(db:Client) {
  const {loadQuantConfig}=await import('./storage');
  const {withRuntimeConfigSnapshot}=await import('../utils/runtimeConfig');
  const revision=riskConfigRevision();
  const tx=await db.transaction('read');
  try {
    const snapshot=await withRuntimeConfigSnapshot(()=>loadQuantConfig(tx),tx);
    const evidence={revision,runtimeConfigDigest:snapshot.digest};
    assertQuantSignalConfigRevision(evidence);
    return {config:snapshot.value,evidence};
  } finally {await tx.rollback();tx.close();}
}

export function assertQuantSignalConfigRevision(evidence:QuantSignalConfig) {
  if(evidence.revision!==riskConfigRevision()) throw new QuantEntryBlockedError(
    'quant_entry_plan_changed','信号生成后进程风险配置已变化，等待新批次评估',
    {stage:'signal_config',...evidence});
}

export async function assertQuantSignalConfig(evidence:QuantSignalConfig,db:Pick<Client,'execute'>) {
  const {assertRuntimeConfigSnapshot,RuntimeConfigChangedError}=await import('../utils/runtimeConfig');
  assertQuantSignalConfigRevision(evidence);
  try {await assertRuntimeConfigSnapshot(evidence.runtimeConfigDigest,db);}
  catch(error) {
    if(!(error instanceof RuntimeConfigChangedError)) throw error;
    throw new QuantEntryBlockedError('quant_entry_plan_changed','信号生成后数据库配置已变化，等待新批次评估',
      {stage:'signal_config',...evidence});
  }
  assertQuantSignalConfigRevision(evidence);
}
