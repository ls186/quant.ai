import { createHash } from "node:crypto";
import type { IFilter, MarketData } from "../types";

export type EvaluationStatus = "pass" | "reject" | "not_evaluated" | "error";
export type CandleWindowEvidence = { rollingCount: number; boundedCount?: number; through: number; recovered: boolean };
export interface CandidateEvidence {
  protocol: 1;
  scanId: string;
  candidateId: string;
  identityScope: "observation";
  engine: "main_scanner";
  ruleVersion: "primary-prefilter-v1";
  configHash: string;
  observedAt: number;
  source: MarketData["priceSource"] | null;
  /** No trade association is inferred; consumers must use explicit order/fill identifiers. */
  filters: Record<string, { status: EvaluationStatus; reason?: string; candleRead?: CandleWindowEvidence }>;
}
export function candidateEvidence(scanId: string, data: MarketData, filters: IFilter[]): CandidateEvidence {
  const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
  const configHash = hash(filters.map(filter => filter.config));
  return { protocol: 1, scanId, candidateId: hash([scanId, data.symbol, data.priceSource ?? null, data.timestamp, configHash]),
    identityScope: "observation", engine: "main_scanner", ruleVersion: "primary-prefilter-v1",
    configHash, observedAt: data.timestamp, source: data.priceSource ?? null,
    filters: Object.fromEntries(filters.map(filter => [filter.config.id, { status: "not_evaluated" as const }])) };
}
