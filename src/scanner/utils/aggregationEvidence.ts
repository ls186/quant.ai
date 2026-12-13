export const AGGREGATION_STAGES = [
  "direction", "dependencies", "scoring", "coverage", "temporal", "conflicts",
  "s_veto", "anti_chase", "grade", "forward", "cooldown", "emit",
] as const;
export type AggregationStage = typeof AGGREGATION_STAGES[number];
type StageResult = { status: "pass" | "reject" | "not_evaluated" | "error"; reason?: string };

/** Only reached stages can pass. Never extrapolate downstream admission from an upstream gate. */
export class AggregationEvidence {
  readonly protocol = 1;
  readonly stages = Object.fromEntries(AGGREGATION_STAGES.map(stage => [stage, { status: "not_evaluated" }])) as Record<AggregationStage, StageResult>;
  private active?: AggregationStage;
  private failed = false;
  fail() { this.failed = true; }
  enter(stage: AggregationStage) { this.active = stage; }
  finish(status: StageResult["status"], reason?: string) {
    if (this.active) this.stages[this.active] = { status, ...(reason ? { reason } : {}) };
    this.active = undefined;
  }
  snapshot() {
    const stages = structuredClone(this.stages);
    if (this.active) stages[this.active] = { status: "error", reason: "stage_did_not_complete" };
    const outcome = this.failed || Object.values(stages).some(stage => stage.status === "error") ? "error"
      : Object.values(stages).some(stage => stage.status === "reject") ? "reject"
      : stages.emit.status === "pass" ? "emitted" : "not_evaluated";
    return { protocol: this.protocol, scope: "aggregator_only", outcome, stages, executionStatus: "not_evaluated" };
  }
}
