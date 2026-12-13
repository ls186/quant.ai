import { createHash } from "node:crypto";
import { partitionOutcomes, comparisonKey, type ResearchManifest, type ResearchOutcome } from "./validationProtocol";

export type ScoredOutcome = ResearchOutcome & { score: number };
/** Fixed bins and sample floors are protocol constants, never selected on validation returns. */
export function fitNetProbability(rows: ScoredOutcome[], manifest: ResearchManifest) {
  const partition = partitionOutcomes(rows, manifest);
  const scores = new Map(rows.map(row => [row.candidateId, row.score]));
  const usable = partition.development.filter(row => {
    const score = scores.get(row.candidateId);
    return typeof score === "number" && Number.isFinite(score) && score >= 0 && score <= 100;
  });
  const bins = Array.from({ length: 10 }, (_, index) => {
    const samples = usable.filter(row => Math.min(9, Math.floor(scores.get(row.candidateId)! / 10)) === index);
    return { index, samples: samples.length, probability: samples.length >= 30 ? samples.filter(row => row.netBps! > 0).length / samples.length : null };
  });
  const fields = { protocol: 1 as const, model: "fixed_score_bins_v1", target: "native_exit_net_positive",
    status: usable.length >= 100 ? "fitted" : "insufficient_samples",
    comparisonKey: comparisonKey(manifest), trainedBefore: manifest.splitAt, samples: usable.length,
    prior: usable.length ? usable.filter(row => row.netBps! > 0).length / usable.length : null, bins,
    use: "offline_shadow_only" };
  return { ...fields, hash: createHash("sha256").update(JSON.stringify(fields)).digest("hex") };
}
export function evaluateNetProbability(rows: ScoredOutcome[], manifest: ResearchManifest, model: ReturnType<typeof fitNetProbability>) {
  if (model.comparisonKey !== comparisonKey(manifest) || model.trainedBefore !== manifest.splitAt) throw new Error("calibration_protocol_mismatch");
  // Refit on the development partition only: a user-supplied model card cannot smuggle
  // validation labels or altered bin probabilities into the reported holdout score.
  if (JSON.stringify(model) !== JSON.stringify(fitNetProbability(rows, manifest))) throw new Error("calibration_model_not_reproducible");
  const scores = new Map(rows.map(row => [row.candidateId, row.score]));
  const validation = partitionOutcomes(rows, manifest).validation;
  const evaluated = validation.flatMap(row => {
    const score = scores.get(row.candidateId);
    if (model.status !== "fitted" || typeof score !== "number" || !Number.isFinite(score) || score < 0 || score > 100) return [];
    const bin = model.bins[Math.min(9, Math.floor(score / 10))], probability = bin.probability;
    return probability === null ? [] : [{ probability, label: row.netBps! > 0 ? 1 : 0, bin: bin.index }];
  });
  const mean = (values: number[]) => values.length ? values.reduce((a, b) => a + b, 0) / values.length : null;
  return { target: model.target, samples: evaluated.length, unavailable: validation.length - evaluated.length,
    brier: mean(evaluated.map(row => (row.probability - row.label) ** 2)),
    developmentPriorBrier: model.prior === null ? null : mean(evaluated.map(row => (model.prior! - row.label) ** 2)),
    reliability: model.bins.map(bin => {
      const matched = evaluated.filter(row => row.bin === bin.index);
      return { bin: bin.index, samples: matched.length, predicted: bin.probability, observed: mean(matched.map(row => row.label)) };
    }), admission: "unchanged" };
}
