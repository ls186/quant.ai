import type { ForwardEvaluation } from "../signals/forwardEvaluator";
import { captureForwardCostModel, freezeForwardCostModel, simulateForwardCosts, type ForwardCostCapture } from "./forwardCostModel";

type Quote = { price: number; bid?: number; ask?: number };

export function entryCostCapture(quote: Quote, raw: string | undefined, now: number): ForwardCostCapture {
  const capture = captureForwardCostModel(raw, now);
  const { bid, ask } = quote;
  if (capture.status !== "configured" || bid == null || ask == null || !(bid > 0 && ask >= bid)) return capture;
  const spreadBps = 20000 * (ask - bid) / (ask + bid);
  if (spreadBps <= capture.model.spreadBps) return capture;
  try {
    return { status: "configured", model: freezeForwardCostModel({ ...capture.model, spreadBps }, now) };
  } catch {
    return { status: "invalid", reason: "invalid_quote_spread", rawHash: capture.model.hash };
  }
}

// Favorable excursion estimate, not a probability-weighted forecast or a realized return.
export function entryCost(price: number, atr: number | undefined,
  evaluation: Pick<ForwardEvaluation, "direction" | "expectedReturnPct" | "atrReturnMultiple">,
  capture: ForwardCostCapture | undefined) {
  const version = "atr-cost-v1" as const;
  const unknown = { version, status: "unverified" as const };
  const { direction, expectedReturnPct, atrReturnMultiple } = evaluation;
  if (!direction || !atr || !atrReturnMultiple || capture?.status !== "configured" ||
    ![price, atr, expectedReturnPct, atrReturnMultiple].every(v => Number.isFinite(v) && v > 0)) return unknown;
  try {
    if (capture.model.version !== 1 || freezeForwardCostModel(capture.model, capture.model.capturedAt).hash !== capture.model.hash) return unknown;
  } catch { return unknown; }
  const atrPct = atr / price * 100;
  const grossPct = Math.min(expectedReturnPct, atrPct * atrReturnMultiple);
  const target = price * (1 + (direction === "long" ? 1 : -1) * grossPct / 100);
  const { netReturnPct } = simulateForwardCosts({ entryPrice: price, direction }, target, capture.model);
  if (netReturnPct === null) return unknown;
  const grossAtr = grossPct / atrPct;
  const netAtr = netReturnPct / atrPct;
  const costAtr = grossAtr - netAtr;
  if (![grossAtr, netAtr, costAtr, atrPct].every(Number.isFinite)) return unknown;
  return { version, status: netReturnPct > 1e-10 ? "covered" as const : "uncovered" as const,
    grossPct, netPct: netReturnPct, grossAtr, costAtr, netAtr };
}

export function applyEntryCost(evaluation: ForwardEvaluation, quote: Quote, capture: ForwardCostCapture) {
  evaluation.simulatedCostModel = capture;
  const check = entryCost(quote.price, evaluation.atrInput?.status === "validated" ? evaluation.atrInput.atr : undefined,
    evaluation, capture);
  evaluation.entryCost = check;
  if (check.status === "covered" || evaluation.decision === "block") return;
  evaluation.originalDecision ??= evaluation.decision;
  evaluation.decision = "block";
  evaluation.executionPolicy = "block";
  evaluation.riskFamilies = Array.from(new Set([...(evaluation.riskFamilies ?? []), "forward_quality"]));
  evaluation.reasonCodes = ["forward_cost_" + check.status, ...(evaluation.reasonCodes ?? []).filter(c => c !== "forward_pass")];
  evaluation.reasons.unshift(check.status === "uncovered" ? "预期空间不足以覆盖成本，仅观察" : "交易成本无法核验，仅观察");
}
