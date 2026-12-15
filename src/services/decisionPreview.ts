import { createHash, randomUUID } from "node:crypto";
import { buildAiSelectionPrompt, parseAiChoice, type AiChoice } from "../quant/aiSelector";
import { aiMarketSnapshot, buildQuantSelectionContext } from "../quant/aiMarketContext";
import { evaluateStrategies, validateQuantConfig, type QuantConfig } from "../quant/strategies";
import { quantEntryPlan, quantRiskMargin } from "../quant/entryPlan";
import { quantEntryDeviationLimits, quantSignalTimingBlock, liquidityMessage, type EntryDeviationLimits } from "../quant/entryGuard";
import { assertQuantLeverage } from "../quant/leverage";
import { sizeQuantSimulation } from "../quant/simulationExecution";
import { readEntryLiquidity } from "./scannerExecutionGuard";
import type { QuantAiUsage } from "../quant/aiCompletion";
import type { buildOperationalDiagnostics } from "./operationalDiagnostics";

export type PreviewMarket = "crypto" | "us_equity";
export type PreviewRequest = { symbol: string; runModel: boolean; market?: PreviewMarket };
export function parsePreviewRequest(value: unknown): PreviewRequest {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("预演请求必须为对象");
  const v = value as Record<string, unknown>;
  if (Object.keys(v).some(k => !["symbol", "runModel", "market"].includes(k)) ||
      typeof v.symbol !== "string" || !/^[A-Z0-9]{1,24}$/.test(v.symbol) ||
      (v.runModel !== undefined && typeof v.runModel !== "boolean") ||
      (v.market !== undefined && v.market !== "crypto" && v.market !== "us_equity")) {
    throw new Error("仅接受币种 symbol（如 BTC / NVDAUSDT）、market（crypto|us_equity）和布尔值 runModel");
  }
  return {
    symbol: v.symbol,
    runModel: v.runModel === true,
    ...(v.market === "us_equity" ? { market: "us_equity" as const } : {}),
  };
}
export type PreviewSnapshot = {
  observedAt: number; source: string; config: QuantConfig; configDigest: string;
  safetyDigest?: string;
  raw: any[]; hourly: any[]; btc?: any[];
  diagnostics: ReturnType<typeof buildOperationalDiagnostics>;
};
/** No order, account mutation, selector activation, or configuration-write capabilities. */
export type PreviewDependencies = {
  capture(symbol: string): Promise<PreviewSnapshot>;
  quote(symbol: string, side: "long" | "short", reference: number, config: QuantConfig, deviationLimits?: EntryDeviationLimits): Promise<{
    observedAt: number; source: string; instrument: unknown; book: Awaited<ReturnType<typeof readEntryLiquidity>>;
  }>;
  complete(prompt: string, onUsage: (usage: QuantAiUsage) => void): Promise<{ text: string; model: string }>;
  assertSnapshot(snapshot: PreviewSnapshot): Promise<void>;
  audit(id: string, record: unknown): Promise<void>;
  now?: () => number;
};
const digest = (v: unknown) => createHash("sha256").update(JSON.stringify(v)).digest("hex");

export async function previewDecision(request: PreviewRequest, deps: PreviewDependencies) {
  request = parsePreviewRequest(request);
  const now = deps.now || Date.now, startedAt = now(), id = randomUUID();
  const snapshot = structuredClone(await deps.capture(request.symbol));
  const config = validateQuantConfig(snapshot.config, {allowInfeasibleSaved:true});
  if (!Number.isFinite(snapshot.observedAt) || snapshot.observedAt > now() || now() - snapshot.observedAt > 30000)
    throw new Error("预演快照已过期");
  const baseline = evaluateStrategies(request.symbol, snapshot.raw, snapshot.hourly, config, snapshot.observedAt);
  let btc: ReturnType<typeof aiMarketSnapshot> | undefined;
  if (snapshot.btc) { try { btc = aiMarketSnapshot(snapshot.btc, 3600000, snapshot.observedAt); } catch { /* Explicitly absent context. */ } }
  const context = buildQuantSelectionContext(request.symbol, snapshot.source, snapshot.raw, snapshot.hourly, config, baseline, snapshot.observedAt, btc);
  const prompt = buildAiSelectionPrompt(config, context, snapshot.observedAt);
  const frozen = { protocol: 1, scope: "quant_selector", request, snapshot, context, prompt, promptHash: digest(prompt), inputHash: digest(context) };
  // Persist intent before a potentially billable model call. Never write quant_ai_attempts or trading state.
  await deps.audit(id, { ...frozen, status: "started", startedAt });
  let usage: QuantAiUsage | undefined, choice: AiChoice | undefined, model: string | undefined, responseText: string | undefined;
  let modelError: string | undefined;
  if (request.runModel) {
    try {
      await deps.assertSnapshot(snapshot);
      const response = await deps.complete(prompt, value => { usage = value; });
      model = response.model;
      responseText = response.text;
      choice = parseAiChoice(response.text, config);
    } catch {
      // Provider errors may contain headers, credentials or raw HTTP bodies.
      modelError = "模型调用或结构化校验失败；未采纳返回结果，请检查模型配置、配额和响应格式";
    }
  }
  let snapshotChanged = false;
  try { await deps.assertSnapshot(snapshot); } catch { snapshotChanged = true; }
  if (now() - snapshot.observedAt > 30000) snapshotChanged = true;
  const accepted = !!choice && choice.confidence >= config.aiMinConfidence;
  const ruleProfile = accepted && config.aiRuleSelection === "bounded" ? choice!.ruleProfile || "standard" : "standard";
  const evaluation = evaluateStrategies(request.symbol, snapshot.raw, snapshot.hourly, config, snapshot.observedAt, ruleProfile);
  const signals = evaluation.signals.filter(signal => !request.runModel || (accepted ?
    choice!.strategies.includes(signal.strategy) && (choice!.direction === "both" || choice!.direction === signal.side) : config.aiFallback === "rules"));
  const candidates = [];
  for (const signal of signals) {
    try {
      if (snapshotChanged) throw new Error("运行配置或行情来源在预演期间变化，请重新预演");
      const deviationLimits = quantEntryDeviationLimits(signal, config.execution, snapshot.source);
      const quote = await deps.quote(request.symbol, signal.side, signal.entry, config, deviationLimits);
      if (quote.source !== snapshot.source || !Number.isFinite(quote.observedAt) || quote.observedAt > now() || now() - quote.observedAt > 15000)
        throw new Error("盘口来源不一致或快照已过期");
      const book = quote.book;
      if (!book.allowed || !Number.isFinite(book.spreadBps) || !Number.isFinite(book.depthUsdt) || book.spreadBps! > config.maxSpreadBps || book.depthUsdt! < config.minDepthUsdt)
        throw new Error(liquidityMessage(book, signal.side, { ...config, ...deviationLimits }));
      const timing = quantSignalTimingBlock(signal, {bid: book.bid, ask: book.ask}, now(), deviationLimits);
      if (timing) throw new Error(timing.message);
      assertQuantLeverage(config.leverage, quote.instrument);
      const entry = (signal.side === "long" ? book.ask : book.bid) * (1 + (signal.side === "long" ? 1 : -1) * config.slippageBpsPerSide / 10000);
      const plan = quantEntryPlan(signal, config, entry);
      const margin = quantRiskMargin(signal, config, entry);
      const sizing = sizeQuantSimulation(quote.instrument, entry, margin, config.leverage);
      candidates.push({ signal, status: "provisional" as const, plan, sizing, leverage: config.leverage, book,
        message: "单笔成本、止损预算和数量约束预估通过；尚非账户组合批准量" });
    } catch (error) {
      // Only local validation errors are exposed; transport errors are replaced by the quote adapter.
      candidates.push({ signal, status: "blocked" as const, message: error instanceof Error ? error.message : "候选检查失败" });
    }
  }
  try { await deps.assertSnapshot(snapshot); } catch { snapshotChanged = true; }
  if (now() - snapshot.observedAt > 30000) snapshotChanged = true;
  const diagnosticExpiry = Date.parse(snapshot.diagnostics.expiresAt);
  const diagnosticsUnknown = !Number.isFinite(diagnosticExpiry) || diagnosticExpiry <= now() ||
    !["blocked","close_only","unknown","degraded","waiting_signal"].includes(snapshot.diagnostics.state);
  if (snapshotChanged) {
    for (const candidate of candidates) {
      candidate.status = "blocked";
      candidate.message = "预演结束前配置、安全状态或快照已变化，先前单笔预估已失效";
    }
  }
  const result = { id, ...frozen, status: snapshotChanged ? "stale" : modelError ? "model_failed" : "completed",
    startedAt, completedAt: now(), durationMs: now() - startedAt, model: model || null, usage: usage || null, estimatedCostUsd: null,
    choice: choice || null, modelError: modelError || null, responseText: responseText || null,
    selection: !request.runModel ? "rules_preview" : accepted ? "single_call_proposal" : `fallback_${config.aiFallback}`,
    evaluation: {regime:evaluation.regime,reason:evaluation.reason,diagnostics:evaluation.diagnostics}, candidates,
    executionAuthorized: false as const, snapshotChanged,
    outcome: snapshotChanged ? "stale" : snapshot.diagnostics.state === "blocked" || snapshot.diagnostics.state === "close_only" ? "blocked" :
      diagnosticsUnknown || snapshot.diagnostics.state === "unknown" ? "unknown" :
      request.runModel && (!accepted && config.aiFallback === "pause" || accepted && choice!.strategies.length === 0) ? "blocked" :
      snapshot.diagnostics.state === "degraded" ? "degraded" : signals.length === 0 ? "waiting_signal" :
      candidates.every(c=>c.status === "blocked") ? "blocked" : "requires_execution_checks",
    unchecked: ["账户当前持仓、挂单、资金费及完整对账", "组合/相关性/日损失预算与风险百分比定仓", "账户杠杆档位及交易所实际杠杆确认", "原生保护与配置提交前复核", "连续模型选择确认及策略切换等待"],
    note: "量化策略选择器的只读预演。模型只提出建议，结果不写入正式选择状态；不调用交易工具、不下单、不改变已有持仓或风控。费用未知时不按零计算。" };
  await deps.audit(id, result);
  return result;
}
