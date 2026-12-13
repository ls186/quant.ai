import { createHash } from 'node:crypto';
import { lstat, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { quantEnvironment } from '../quant/environment';
import { buildIdentity } from '../utils/buildIdentity';
import type { projectBacktestApplication } from './backtestApplicationProjection';
import { filterReplayGatePattern, proposalReplayGate } from './scannerReplayStages';

type Projection = ReturnType<typeof projectBacktestApplication>;
const sha256 = z.string().regex(/^[a-f0-9]{64}$/);
const reportSchema = z.object({
  protocol: z.literal('actual_aggregation_comparison_v1'),
  dataKind: z.literal('historical_snapshot'),
  replayBuildSourceHash: sha256,
  capture: z.object({
    contentHash: sha256,
    executionEnvironmentId: z.string(),
    status: z.literal('complete'),
    configurationStable: z.literal(true),
    build: z.object({ mode: z.literal('bundled'), sourceHash: sha256 }),
    baselineStageReplay: z.object({
      status: z.enum(['match', 'different', 'unknown']),
      matchedObservations: z.number().int().nonnegative(),
    }).optional(),
  }),
  counts: z.object({ observations: z.number().int().positive() }).optional(),
  proposalBinding: z.object({ captureHash: sha256, projection: z.object({
    protocol: z.literal('persisted_scanner_application_v1'),
    proposalHash: sha256, baselineConfigHash: sha256, targetConfigHash: sha256, changedWrites: z.array(z.string()),
  }) }),
  applicationReplay: z.object({
    scope: z.literal('configuration_gate_observation'),
    status: z.enum(['observed', 'incomplete', 'no_changes']),
    writes: z.array(z.object({
      key: z.string(), stage: z.union([z.enum(['grade', 'forward', 'cooldown', 'anti_chase']), z.string().regex(filterReplayGatePattern)]).optional(),
      status: z.string(), baseline: z.number().int().nonnegative(), variant: z.number().int().nonnegative(),
    })),
  }),
  dispatchEvidence: z.object({
    status: z.enum(['missing', 'baseline_mismatch', 'unchanged', 'changed']),
    aggregationOrderChanged: z.boolean(), recordedDispatches: z.number().int().nonnegative().optional(),
    cases: z.array(z.unknown()),
  }),
  sets: z.object({ added: z.array(z.string()), removed: z.array(z.string()) }),
  differences: z.array(z.object({ emittedChanged: z.boolean(), evidenceStatus: z.string() })),
});

export function liveBacktestReplayRequired() {
  const environment = quantEnvironment();
  return environment.network === 'live' && environment.account !== 'unconfigured';
}

export function evaluateBacktestReplayReport(raw: unknown, projection: Projection, environmentId: string, buildHash: string | null) {
  const parsed = reportSchema.safeParse(raw);
  if (!parsed.success) return 'invalid' as const;
  const report = parsed.data;
  const binding = report.proposalBinding.projection;
  if (binding.proposalHash !== projection.proposalHash || binding.baselineConfigHash !== projection.baselineConfigHash ||
    binding.targetConfigHash !== projection.targetConfigHash || report.capture.contentHash !== report.proposalBinding.captureHash ||
    report.capture.executionEnvironmentId !== environmentId || report.capture.build.sourceHash !== buildHash ||
    report.replayBuildSourceHash !== buildHash) return 'stale' as const;
  const keys = projection.changedWrites;
  const writes = new Map(report.applicationReplay.writes.map(row => [row.key, row]));
  if (binding.changedWrites.length !== keys.length || keys.some((key, index) => binding.changedWrites[index] !== key) ||
    report.applicationReplay.writes.length !== keys.length || writes.size !== keys.length) return 'invalid' as const;
  if (report.capture.baselineStageReplay?.status !== 'match' ||
    report.capture.baselineStageReplay.matchedObservations !== report.counts?.observations ||
    report.applicationReplay.status !== 'observed' || keys.some(key => {
    const row = writes.get(key);
    return row?.status !== 'observed_in_replay' || !row.stage || row.stage !== proposalReplayGate(key) || !row.baseline || !row.variant;
  }) || report.dispatchEvidence.status !== 'unchanged' || report.dispatchEvidence.aggregationOrderChanged ||
    report.dispatchEvidence.recordedDispatches === undefined || report.dispatchEvidence.cases.length ||
    report.sets.added.length || report.sets.removed.length ||
    report.differences.some(row => row.emittedChanged || row.evidenceStatus !== 'observed_in_replay')) return 'incomplete' as const;
  return 'verified' as const;
}

export async function inspectBacktestScannerReplay(projection: Projection) {
  const environment = quantEnvironment();
  if (environment.network !== 'live' || environment.account === 'unconfigured' || !projection.changedWrites.length)
    return { status: 'not_required' as const };
  // Controlled by the service operator. No HTTP caller can install or select a report path.
  const directory = process.env.BACKTEST_SCANNER_EVIDENCE_DIR?.trim() || './.voltagent/backtest-scanner-evidence';
  const file = join(directory, `${projection.proposalHash}.json`);
  try {
    const stats = await lstat(file);
    if (!stats.isFile() || stats.size > 32 * 1024 * 1024) return { status: 'invalid' as const };
    const bytes = await readFile(file);
    if (bytes.length > 32 * 1024 * 1024) return { status: 'invalid' as const };
    const status = evaluateBacktestReplayReport(JSON.parse(bytes.toString()), projection, environment.id, buildIdentity.sourceHash);
    return status === 'verified' ? { status, sha256: createHash('sha256').update(bytes).digest('hex') } : { status };
  } catch (error) {
    return { status: (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' as const : 'invalid' as const };
  }
}

export function scannerReplayBlockReason(review: Awaited<ReturnType<typeof inspectBacktestScannerReplay>>) {
  const messages = {
    missing: '缺少与本提案绑定的扫描回放证据',
    invalid: '扫描回放证据格式或身份无效',
    stale: '扫描回放证据与当前配置、账户或构建不一致',
    incomplete: '扫描回放证据未覆盖变更门控或信号执行变化',
  };
  return review.status === 'verified' || review.status === 'not_required' ? undefined : messages[review.status];
}

export class ScannerReplayApplicationError extends Error {}
