import { createHash } from 'node:crypto';
import type { Client } from '@libsql/client';
import { quantEnvironment } from './environment';
import { validateQuantConfig, type QuantConfig } from './strategies';
export const WORKBENCH_FIELDS = ['strategies', 'timeframe', 'direction', 'selection'] as const;
export async function quantConfigRevision(db: Pick<Client, 'execute'>) {
  const result = await db.execute("SELECT key,value,updated_at FROM system_config WHERE key IN ('runtime:MULTI_QUANT_CONFIG','quant:config_revision') ORDER BY key");
  return createHash('sha256').update(JSON.stringify([quantEnvironment().id,result.rows.map(r => [r.key,r.value,r.updated_at])])).digest('hex');
}
export type QuantConfigPrecondition = {
  revision: string;
  validatedAt: number;
  expiresAt: number;
  draft: { key: string; expected: string; applied: string };
};
export class QuantConfigRevisionConflict extends Error {
  constructor() { super('当前配置或账户环境已变化，请刷新后重试'); }
}
export async function assertExpectedQuantConfigRevision(db: Pick<Client, 'execute'>, expected: string) {
  if (await quantConfigRevision(db) !== expected) throw new QuantConfigRevisionConflict();
}
export function assertQuantConfigDeadline(precondition: QuantConfigPrecondition) {
  const now=Date.now();
  if (!Number.isFinite(precondition.validatedAt) || !Number.isFinite(precondition.expiresAt) ||
      precondition.expiresAt-precondition.validatedAt!==30*60000 || now<precondition.validatedAt || now>=precondition.expiresAt)
    throw new Error('草稿校验已过期，请重新校验');
}
export async function assertQuantConfigPrecondition(db: Pick<Client,'execute'>, config: QuantConfig, precondition: QuantConfigPrecondition) {
  assertQuantConfigDeadline(precondition);
  await assertExpectedQuantConfigRevision(db, precondition.revision);
  const draft=await db.execute({sql:'SELECT value FROM system_config WHERE key=?',args:[precondition.draft.key]});
  if (draft.rows[0]?.value!==precondition.draft.expected) throw new Error('草稿已变化或已应用，请刷新');
  const current=await db.execute("SELECT value FROM system_config WHERE key='runtime:MULTI_QUANT_CONFIG'");
  const base=validateQuantConfig(current.rows.length?JSON.parse(String(current.rows[0].value)):{},{allowInfeasibleSaved:true});
  for (const key of Object.keys(base) as (keyof QuantConfig)[]) {
    if (!WORKBENCH_FIELDS.includes(key as typeof WORKBENCH_FIELDS[number]) && JSON.stringify(config[key])!==JSON.stringify(base[key]))
      throw new Error(`工作台不允许覆盖当前运行模式、环境或风险预算：${key}`);
  }
}
