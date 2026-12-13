import { backtestProposalWritePlan, type BacktestProposal } from '../../backtesting/intelligentBacktest';
import { projectBacktestApplication, type readBacktestApplicationRows } from '../../backtesting/backtestApplicationProjection';
import { identityHash } from '../../backtesting/experimentIdentity';
import { loadScannerConfig, type ScannerRuntimeConfig } from '../config';
import { createDefaultFilters, FilterRegistry } from '../filters';
import { prepareCapturedAggregationReplay } from './capturedAggregationReplay';
import { aggregationFields, aggregationPolicies, deduplicatorFields, proposalReplayGate } from '../../backtesting/scannerReplayStages';

export async function prepareProposalScannerReplay(rawCapture: unknown, proposal: BacktestProposal,
  rows: Awaited<ReturnType<typeof readBacktestApplicationRows>>) {
  if (!proposal || !Array.isArray(proposal.filters) || !proposal.runtime || typeof proposal.runtime !== 'object') {
    throw new Error('invalid_scanner_replay_proposal');
  }
  if (proposal.researchOnly || proposal.researchFamily || proposal.strategySpec?.researchOnly) throw new Error('proposal_replay_research_only');
  if (new Set(proposal.filters.map(filter => filter.id)).size !== proposal.filters.length) throw new Error('proposal_replay_duplicate_filter');
  const input = prepareCapturedAggregationReplay(rawCapture, {});
  const capture = input.capture!;
  const plan = backtestProposalWritePlan(proposal);
  const projection = projectBacktestApplication(proposal, plan, rows);
  if (!rows.hasRuntime || capture.configurationStable !== true || capture.persistedConfigHash !== projection.baselineConfigHash ||
    capture.persistedConfigHashAfter !== projection.baselineConfigHash) {
    throw new Error('proposal_replay_baseline_mismatch');
  }

  const saved = new Map(rows.runtime.map(row => [String(row.key), String(row.value)]));
  const writes = new Map([...plan.runtime, ...plan.protection].map(({ args: [key, value] }) => [key, value]));
  const [prior, target] = await Promise.all([
    loadScannerConfig(rows.runtime),
    loadScannerConfig(Array.from(new Map([...saved, ...writes]), ([key, value]) => ({ key, value }))),
  ]);
  const variant = { aggregator: {} as Record<string, unknown>, deduplicator: {} as Record<string, unknown>,
    filters: {} as Record<string, { weight: number; enabled: boolean; params: Record<string, unknown> }>, runtime: {} as Record<string, string> };
  const modeledWrites: string[] = [];
  const unmodeledWrites: string[] = [];
  const runtimeEffectsUnverified = new Set<string>();
  // Hot application reloads the components. A known stored value and a different live value cannot certify that reload.
  for (const [fields, component] of [[aggregationFields, input.baseline.aggregator], [deduplicatorFields, input.baseline.deduplicator]] as const) {
    const captured = component as Record<string, unknown>;
    for (const [name, [property, field]] of Object.entries(fields as Record<string, [string, keyof ScannerRuntimeConfig]>)) {
      const key = `runtime:${name}`;
      if (saved.has(key) && identityHash(captured[property]) !== identityHash(prior[field])) runtimeEffectsUnverified.add(key);
    }
  }
  for (const [key, value] of writes) {
    const name = key.slice('runtime:'.length);
    const aggregation = (aggregationFields as Record<string, [string, keyof ScannerRuntimeConfig]>)[name];
    const deduplication = (deduplicatorFields as Record<string, [string, keyof ScannerRuntimeConfig]>)[name];
    if (aggregation) variant.aggregator[aggregation[0]] = target[aggregation[1]];
    if (deduplication) variant.deduplicator[deduplication[0]] = target[deduplication[1]];
    const policy = aggregationPolicies.has(name);
    if (policy) {
      variant.runtime[name] = value;
      // A process-local runtime override can take precedence over a persisted write.
      if (!Object.hasOwn(input.baseline.runtime, name) || input.baseline.runtime[name] !== saved.get(key)) runtimeEffectsUnverified.add(key);
    }
    if (aggregation || deduplication || policy) modeledWrites.push(key);
    else unmodeledWrites.push(key);
  }

  const registry = new FilterRegistry();
  for (const filter of createDefaultFilters()) {
    const starting = input.baseline.filters[filter.config.id];
    if (!starting) continue;
    filter.updateConfig(starting);
    registry.register(filter);
  }
  for (const {args: [id, , enabled, weight, params]} of plan.filters) {
    const filter = registry.get(id);
    if (!filter) { unmodeledWrites.push(`filter:${id}`); continue; }
    if (!registry.updateFilterConfig(id, { enabled, weight, params: JSON.parse(params) })) {
      throw new Error(`proposal_replay_invalid_filter:${id}`);
    }
    variant.filters[id] = { enabled: filter.config.enabled, weight: filter.config.weight, params: filter.config.params };
    modeledWrites.push(`filter:${id}`);
  }
  const modeledGates = Object.fromEntries(modeledWrites.flatMap(key => {
    const gate = proposalReplayGate(key);
    return gate ? [[key, gate] as const] : [];
  }));
  return { variant, binding: { projection, captureHash: capture.contentHash, modeledGates, modeledWrites: modeledWrites.sort(),
    unmodeledWrites: unmodeledWrites.sort(), runtimeEffectsUnverified: [...runtimeEffectsUnverified].sort() } };
}
