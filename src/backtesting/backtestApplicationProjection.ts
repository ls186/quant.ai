import type { Client } from '../database/runtimeClient';
import type { BacktestProposal, backtestProposalWritePlan } from './intelligentBacktest';
import { identityHash } from './experimentIdentity';
import { captureBacktestConfig } from './configSnapshot';

export interface BacktestApplicationTarget { currentConfigHash?: string; baselineConfigHash?: string; targetConfigHash?: string }

const isLegacyApplicationRuntimeKey = (key: string) => !/secret|password|token|api.?key/i.test(key);
const isApplicationRuntimeKey = (key: string) => isLegacyApplicationRuntimeKey(key.replace(/^runtime:TOKENIZED_/, 'runtime:'));

export async function readBacktestApplicationRows(reader: Pick<Client, 'execute'>) {
  const tables = new Set((await reader.execute("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('scanner_config','system_config')")).rows.map(row => row.name));
  const filters = tables.has('scanner_config')
    ? (await reader.execute('SELECT filter_id,name,enabled,weight,params FROM scanner_config ORDER BY filter_id')).rows : [];
  const runtime = tables.has('system_config')
    ? (await reader.execute("SELECT key,value FROM system_config WHERE key LIKE 'runtime:%' ORDER BY key")).rows : [];
  return { filters, runtime, hasRuntime: tables.has('system_config') };
}

type ApplicationRows = Awaited<ReturnType<typeof readBacktestApplicationRows>>;

export async function backtestApplicationSnapshotHash({ filters, runtime }: ApplicationRows) {
  const { loadScannerConfig } = await import('../scanner/config');
  return identityHash({ filters, runtime: runtime.filter(row => isLegacyApplicationRuntimeKey(String(row.key))),
    scanner: await loadScannerConfig(runtime), snapshot: captureBacktestConfig() });
}

function applicationState(rows: ApplicationRows) {
  return {
    filters: new Map(rows.filters.map(row => [String(row.filter_id), [row.name, Number(row.enabled), Number(row.weight), row.params]])),
    runtime: new Map(rows.runtime.filter(row => isApplicationRuntimeKey(String(row.key))).map(row => [String(row.key), String(row.value)])),
  };
}

function applicationStateHash({ filters, runtime }: ReturnType<typeof applicationState>) {
  return identityHash({ filters: Object.fromEntries(filters), runtime: Object.fromEntries(runtime) });
}

export function persistedBacktestConfigurationHash(rows: ApplicationRows): string {
  return applicationStateHash(applicationState(rows));
}

export function projectBacktestApplication(
  proposal: BacktestProposal,
  plan: ReturnType<typeof backtestProposalWritePlan>,
  rows: ApplicationRows,
) {
  const state = applicationState(rows);
  const { filters, runtime } = state;
  const baselineConfigHash = applicationStateHash(state);
  for (const { args: [id, name, enabled, weight, params] } of plan.filters) {
    filters.set(id, [name, Number(enabled), weight, params]);
  }
  for (const { args: [key, value] } of [...plan.runtime, ...plan.protection]) {
    if (isApplicationRuntimeKey(key)) runtime.set(key, value);
  }
  const before = applicationState(rows);
  const changedWrites = [
    ...[...filters].filter(([id, value]) => identityHash(before.filters.get(id)) !== identityHash(value)).map(([id]) => `filter:${id}`),
    ...[...runtime].filter(([key, value]) => before.runtime.get(key) !== value).map(([key]) => key),
  ].sort();
  return { protocol: 'persisted_scanner_application_v1' as const, proposalHash: identityHash(proposal),
    baselineConfigHash, targetConfigHash: applicationStateHash(state), changedWrites };
}

export function assertBacktestApplicationTarget(projection: ReturnType<typeof projectBacktestApplication>, expected?: BacktestApplicationTarget) {
  if (expected?.baselineConfigHash !== undefined && expected.baselineConfigHash !== projection.baselineConfigHash) {
    throw new Error('当前配置已变更，请刷新应用预览后重试');
  }
  if (expected?.targetConfigHash !== undefined && expected.targetConfigHash !== projection.targetConfigHash) {
    throw new Error('目标配置已变更，请刷新应用预览后重试');
  }
}
