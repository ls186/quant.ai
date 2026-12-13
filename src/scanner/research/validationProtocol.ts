import { createHash } from "node:crypto";

export type ResearchManifest = {
  protocol: 1; variant: string; sourceHash: string; dataHash: string; universeHash: string;
  exitHash: string; costHash: string; capacityHash: string; codeHash: string; configHash: string; ruleHash: string;
  startAt: number; endAt: number; splitAt: number; freshHoldout: boolean;
};
export type ResearchOutcome = {
  candidateId: string; symbol: string; side: "long" | "short"; regime: string;
  observedAt: number; resolvedAt: number | null;
  evidence: "verified_native_exit" | "legacy" | "insufficient";
  status: "resolved" | "pending";
  fullDownstreamPassed: boolean; costComplete: boolean;
  netBps: number | null; executionCostBps: number | null;
  mfeBps: number | null; maeBps: number | null;
};
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const DAY = 86400000;
export function freezeResearchManifest(input: Omit<ResearchManifest, "protocol" | "splitAt">): ResearchManifest {
  if (![input.startAt, input.endAt].every(Number.isSafeInteger) || input.startAt <= 0 || input.endAt <= input.startAt) throw new Error("invalid_research_window");
  for (const key of ["variant", "sourceHash", "dataHash", "universeHash", "exitHash", "costHash", "capacityHash", "codeHash", "configHash", "ruleHash"] as const) {
    if (typeof input[key] !== "string" || !input[key].trim()) throw new Error(`missing_manifest_${key}`);
  }
  if (typeof input.freshHoldout !== "boolean") throw new Error("missing_holdout_provenance");
  return { ...input, protocol: 1, splitAt: Math.floor(input.startAt + (input.endAt - input.startAt) * 0.6) };
}
export function validateManifest(manifest: ResearchManifest) {
  const expected = freezeResearchManifest(manifest);
  if (manifest.protocol !== 1 || expected.splitAt !== manifest.splitAt) throw new Error("invalid_frozen_split");
}
export function comparisonKey(manifest: ResearchManifest) {
  validateManifest(manifest);
  return hash([manifest.sourceHash, manifest.dataHash, manifest.universeHash, manifest.exitHash,
    manifest.costHash, manifest.capacityHash, manifest.startAt, manifest.endAt, manifest.splitAt]);
}

/** Only settled native exits with complete costs may enter net-return validation. */
export function partitionOutcomes(rows: ResearchOutcome[], manifest: ResearchManifest) {
  validateManifest(manifest);
  const counts = { raw: rows.length, duplicate: 0, pending: 0, legacy: 0, insufficient: 0, downstreamRejected: 0, purged: 0, outsideWindow: 0 };
  const unique = new Map<string, string>();
  const development: ResearchOutcome[] = [], validation: ResearchOutcome[] = [];
  for (const row of rows) {
    if (!row.candidateId || !row.symbol || !["long", "short"].includes(row.side) || !row.regime || !Number.isSafeInteger(row.observedAt)) throw new Error("invalid_candidate_identity");
    const fingerprint = hash(row), previous = unique.get(row.candidateId);
    if (previous) {
      if (fingerprint !== previous) throw new Error("conflicting_duplicate_outcome");
      counts.duplicate++; continue;
    }
    unique.set(row.candidateId, fingerprint);
    if (row.observedAt < manifest.startAt || row.observedAt >= manifest.endAt) { counts.outsideWindow++; continue; }
    if (row.status === "pending") { counts.pending++; continue; }
    if (row.evidence === "legacy") { counts.legacy++; continue; }
    if (row.status !== "resolved" || row.evidence !== "verified_native_exit" || row.costComplete !== true ||
        !Number.isSafeInteger(row.resolvedAt) || row.resolvedAt! < row.observedAt ||
        typeof row.netBps !== "number" || !Number.isFinite(row.netBps) ||
        typeof row.executionCostBps !== "number" || !Number.isFinite(row.executionCostBps) || row.executionCostBps < 0) { counts.insufficient++; continue; }
    if (row.fullDownstreamPassed !== true) { counts.downstreamRejected++; continue; }
    if (row.resolvedAt! >= manifest.endAt || (row.observedAt < manifest.splitAt && row.resolvedAt! >= manifest.splitAt)) { counts.purged++; continue; }
    (row.observedAt < manifest.splitAt ? development : validation).push(row);
  }
  return { counts, development, validation };
}
const mean = (values: number[]) => values.length ? values.reduce((a, b) => a + b, 0) / values.length : null;

/** Seeded date-block bootstrap; resample entire UTC dates, preserving same-day cross-symbol dependence. */
export function dateBlockInterval(rows: ResearchOutcome[], samples = 1000) {
  const days = new Map<number, number[]>();
  for (const row of rows) {
    const date = Math.floor(row.observedAt / DAY);
    days.set(date, [...(days.get(date) ?? []), row.netBps!]);
  }
  const blocks = [...days.entries()].sort((a, b) => a[0] - b[0]).map(([, values]) => values);
  if (blocks.length < 7) return { lower: null, upper: null, blocks: blocks.length, method: "utc_date_block_bootstrap_v1" };
  if (!Number.isInteger(samples) || samples < 100 || samples > 10000) throw new Error("invalid_bootstrap_count");
  let state = 20261020;
  const random = () => { state = (Math.imul(state, 1664525) + 1013904223) >>> 0; return state / 4294967296; };
  const estimates = Array.from({ length: samples }, () => {
    const values = Array.from({ length: blocks.length }, () => blocks[Math.floor(random() * blocks.length)]).flat();
    return mean(values)!;
  }).sort((a, b) => a - b);
  return { lower: estimates[Math.floor(samples * 0.025)], upper: estimates[Math.ceil(samples * 0.975) - 1],
    blocks: blocks.length, method: "utc_date_block_bootstrap_v1" };
}
export function summarizeOutcomes(rows: ResearchOutcome[]) {
  const values = rows.map(row => row.netBps!), positive = values.filter(value => value > 0), negative = values.filter(value => value < 0);
  const totalGains = positive.reduce((a, b) => a + b, 0), totalLoss = -negative.reduce((a, b) => a + b, 0);
  return { samples: rows.length, expectancyBps: mean(values), winRate: rows.length ? positive.length / rows.length : null,
    payoffRatio: positive.length && negative.length ? mean(positive)! / -mean(negative)! : null,
    profitFactor: totalLoss > 0 ? totalGains / totalLoss : null,
    fixedSetDoubleExecutionCostBps: mean(rows.map(row => row.netBps! - row.executionCostBps!)),
    mfeMeanBps: mean(rows.flatMap(row => typeof row.mfeBps === "number" && Number.isFinite(row.mfeBps) ? [row.mfeBps] : [])),
    maeMeanBps: mean(rows.flatMap(row => typeof row.maeBps === "number" && Number.isFinite(row.maeBps) ? [row.maeBps] : [])),
    interval: dateBlockInterval(rows) };
}
export function compareResearch(
  baseline: { manifest: ResearchManifest; rows: ResearchOutcome[] },
  variant: { manifest: ResearchManifest; rows: ResearchOutcome[] },
) {
  if (comparisonKey(baseline.manifest) !== comparisonKey(variant.manifest)) throw new Error("incomparable_source_window_cost_exit_or_capacity");
  const a = partitionOutcomes(baseline.rows, baseline.manifest), b = partitionOutcomes(variant.rows, variant.manifest);
  const oldIds = new Set(a.validation.map(row => row.candidateId)), newIds = new Set(b.validation.map(row => row.candidateId));
  const oldRows = new Map(a.validation.map(row => [row.candidateId, row]));
  for (const row of b.validation) {
    const previous = oldRows.get(row.candidateId);
    if (previous && (previous.symbol !== row.symbol || previous.side !== row.side || previous.observedAt !== row.observedAt)) {
      throw new Error("common_candidate_identity_mismatch");
    }
  }
  const commonBaseline = a.validation.filter(row => newIds.has(row.candidateId));
  const commonVariant = b.validation.filter(row => oldIds.has(row.candidateId));
  const pairedDifferences = commonVariant.map(row => ({ ...row, netBps: row.netBps! - oldRows.get(row.candidateId)!.netBps! }));
  const labels = [...new Set(b.validation.map(row => `${row.regime}|${row.side}`))].sort();
  return { protocol: 1, comparisonKey: comparisonKey(baseline.manifest), baseline: summarizeOutcomes(a.validation),
    variant: summarizeOutcomes(b.validation), denominators: { baseline: a.counts, variant: b.counts },
    development: { baseline: summarizeOutcomes(a.development), variant: summarizeOutcomes(b.development) },
    sets: { common: [...oldIds].filter(id => newIds.has(id)), added: [...newIds].filter(id => !oldIds.has(id)), removed: [...oldIds].filter(id => !newIds.has(id)) },
    setReturns: { commonBaseline: summarizeOutcomes(commonBaseline), commonVariant: summarizeOutcomes(commonVariant),
      added: summarizeOutcomes(b.validation.filter(row => !oldIds.has(row.candidateId))),
      removed: summarizeOutcomes(a.validation.filter(row => !newIds.has(row.candidateId))),
      pairedDelta: { samples: pairedDifferences.length, meanBps: mean(pairedDifferences.map(row => row.netBps!)),
        interval: dateBlockInterval(pairedDifferences) } },
    coverage: Object.fromEntries(labels.map(label => [label, summarizeOutcomes(b.validation.filter(row => `${row.regime}|${row.side}` === label))])),
    freshHoldout: baseline.manifest.freshHoldout && variant.manifest.freshHoldout,
    limitations: ["Candidate returns are not a capital-constrained portfolio replay", "Double execution cost does not assert funding/model stress coverage", "Regated stress evidence is separately required"] };
}
