import { readRiskDecisionObservation, type RiskDecisionObservation } from "./riskObservation";

export const RISK_CONFIG_SAMPLE_MS = 60_000;
export const RISK_CONFIG_EVENT = "risk_config_observed";
type Row = Record<string, unknown>;
const object = (v: unknown): Row => {
  try { if (typeof v === "string") return object(JSON.parse(v)); } catch { return {}; }
  return v !== null && typeof v === "object" && !Array.isArray(v) ? v as Row : {};
};

/** Replay recorded samples only. No interpolation of unobserved config or trading decisions. */
export function replayRiskConfigTimeline(rows: Row[], environment: string | null, positionUid: string, from: number | null, to: number) {
  const issues = new Set<string>();
  const streams = new Map<string, RiskDecisionObservation[]>();
  for (const row of rows) {
    if (row.status !== RISK_CONFIG_EVENT) continue;
    const p = object(row.payload), observation = readRiskDecisionObservation(p.riskObservation);
    const env = typeof p.environment === "string" ? p.environment : object(p.environment).id;
    if (env !== environment || p.positionUid !== positionUid) continue;
    if (!observation || !observation.resolution || observation.position.positionUid !== positionUid ||
        !Number.isSafeInteger(observation.observedAt) || observation.observedAt! <= 0 ||
        Date.parse(String(row.created_at)) !== observation.observedAt) {
      issues.add("invalid_config_sample"); continue;
    }
    if (observation.observedAt! >= to || from !== null && observation.observedAt! < from) continue;
    const stream = streams.get(observation.monitor) ?? [];
    stream.push(observation); streams.set(observation.monitor, stream);
  }
  const monitors = ["stop_loss", "trailing_stop", "partial_profit"].map(monitor => {
    const samples = (streams.get(monitor) ?? []).sort((a, b) => a.observedAt! - b.observedAt! || a.digest.localeCompare(b.digest));
    let previous: RiskDecisionObservation | undefined;
    let maxGapMs = 0;
    const seen = new Set<string>();
    const timeline = samples.flatMap(sample => {
      if (seen.has(sample.digest)) return [];
      seen.add(sample.digest);
      const at = sample.observedAt!;
      if (previous?.observedAt === at && previous.digest !== sample.digest) issues.add("same_time_conflicting_config_samples");
      const gapMs = previous ? at - previous.observedAt! : from === null ? null : at - from;
      if (gapMs !== null) maxGapMs = Math.max(maxGapMs, gapMs);
      const changedFields = previous ? Object.keys(sample.resolution!.effective).filter(k =>
        sample.resolution!.effective[k] !== previous!.resolution!.effective[k]) : [];
      const provenanceChanged = !!previous && previous.resolution!.configHash !== sample.resolution!.configHash;
      const entry = { observedAt: at, gapMs, kind: previous ? provenanceChanged ? "config_change" : "sample" : "first_sample",
        changedFields, observation: sample };
      previous = sample;
      return [entry];
    });
    const tailGapMs = previous ? to - previous.observedAt! : from === null ? null : to - from;
    if (tailGapMs !== null) maxGapMs = Math.max(maxGapMs, tailGapMs);
    return { monitor, samples: timeline.length, timeline, tailGapMs, maxGapMs: from === null && !previous ? null : maxGapMs,
      hasSamplingGap: !timeline.length || from === null || maxGapMs > RISK_CONFIG_SAMPLE_MS * 2 };
  });
  return { protocol: 1, scope: "sampled_effective_configuration", continuousHistoryProven: false,
    sampleIntervalMs: RISK_CONFIG_SAMPLE_MS, from, to, monitors, issues: [...issues].sort() };
}
