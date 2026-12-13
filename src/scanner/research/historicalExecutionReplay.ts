import { createHash } from "node:crypto";
import { evaluateResearchStrategies, quantExecutionHistoryBars, DEFAULT_QUANT_CONFIG, validateQuantConfig } from "../../quant/strategies";
import { validateResearchRules, type QuantEntryRules } from "../../quant/rules";
import { prepareResearchDataset } from "../../quant/researchReplay";
import { replayPortfolioValidation, type PortfolioReplayInput, type PortfolioCandidate } from "./portfolioReplay";

export type HistoricalExecutionInput = Omit<PortfolioReplayInput, "frames"> & {
  rules: QuantEntryRules;
  observedAt: number;
  /** Exact-minute snapshots; never forward-fill account, instrument or book evidence. */
  observations: Array<{ at: number; source: string; entriesAllowed: boolean;
    externalPositions: number; pendingOrders: number;
    execution: Record<string, Pick<PortfolioCandidate, "quote" | "instrument">> }>;
};

/** One local tape drives discovery and shared-capital execution. Research signals are
 * adapted only inside the offline paper model; they are never sent to live tools. */
export async function replayHistoricalExecution(input: HistoricalExecutionInput) {
  if (input.protocol !== 1 || !["historical_snapshot","synthetic_fixture"].includes(input.dataKind) ||
    !/^(binance|okx|gate):(live|testnet)$/.test(input.source) ||
    !Number.isFinite(input.initialCashUsdt) || input.initialCashUsdt <= 0 ||
    !Number.isFinite(input.modelCostBpsPerTrade) || input.modelCostBpsPerTrade < 0)
    throw new Error("invalid_historical_input");
  if (!input.config || Object.keys(DEFAULT_QUANT_CONFIG).some(key => !Object.hasOwn(input.config, key)))
    throw new Error("complete_historical_config_required");
  const config = validateQuantConfig(input.config);
  if (config.execution !== "paper" || config.selection !== "rules") throw new Error("historical_paper_rules_only");
  validateResearchRules(input.rules);
  const symbols = Object.keys(input.candles).sort();
  if (!symbols.length || symbols.length > 50 || symbols.some(s => !/^[A-Z0-9]+$/.test(s)) ||
    !Number.isSafeInteger(input.observedAt)) throw new Error("invalid_historical_identity");
  const datasets = symbols.map(symbol => prepareResearchDataset(input.candles[symbol], "1m", input.observedAt));
  const first = datasets[0].candles;
  if (datasets.some(d => d.candles.length !== first.length ||
    d.candles[0].timestamp !== first[0].timestamp)) throw new Error("unaligned_historical_universe");
  const observations = new Map<number, HistoricalExecutionInput["observations"][number]>();
  for (const o of input.observations) {
    if (observations.has(o.at) || !Number.isSafeInteger(o.at) || o.at % 60000 ||
      o.at < first[0].timestamp || o.at > first.at(-1)!.timestamp ||
      o.source !== input.source || typeof o.entriesAllowed !== "boolean" ||
      !Number.isSafeInteger(o.externalPositions) || o.externalPositions < 0 ||
      !Number.isSafeInteger(o.pendingOrders) || o.pendingOrders < 0 || !o.execution)
      throw new Error("invalid_historical_account_observation");
    observations.set(o.at, o);
  }
  const duration = config.timeframe === "1m" ? 60000 : config.timeframe === "5m" ? 300000 : 900000;
  const tapes = datasets.map(data => {
    const bars = [];
    const count = duration / 60000;
    for (let i = 0; i + count <= data.candles.length; i++) {
      const batch = data.candles.slice(i, i + count);
      if (batch[0].timestamp % duration) continue;
      bars.push({ timestamp: batch[0].timestamp, open: batch[0].open, close: batch.at(-1)!.close,
        high: Math.max(...batch.map(b => b.high)), low: Math.min(...batch.map(b => b.low)),
        volume: batch.reduce((n, b) => n + b.volume, 0) });
    }
    return { bars, hourly: data.hourly };
  });
  const raw = (b: typeof first[number]) => ({ t: b.timestamp / 1000, o: b.open, h: b.high, l: b.low, c: b.close, v: b.volume });
  const discovery = [];
  const frames: PortfolioReplayInput["frames"] = [];
  for (const bar of first) {
    const at = bar.timestamp;
    if (at % duration) continue;
    const o = observations.get(at);
    const accountReason = !o ? "missing_account_snapshot" : !o.entriesAllowed ? "account_halted" :
      o.externalPositions || o.pendingOrders ? "external_occupancy_requires_full_allocation_adapter" : "verified_empty_external_account";
    const candidates: PortfolioCandidate[] = [];
    for (const [index, symbol] of symbols.entries()) {
      const tape = tapes[index];
      const closed = tape.bars.filter(b => b.timestamp + duration <= at);
      const hourly = tape.hourly.filter(b => b.timestamp + 3600000 <= at);
      if (closed.length < quantExecutionHistoryBars(config.timeframe) ||
        (config.timeframe !== "1m" && hourly.length < 50)) {
        discovery.push({at, symbol, accountReason, diagnostics: [], signals: [], unavailable: "warmup"});
        continue;
      }
      const evaluation = evaluateResearchStrategies(symbol,
        closed.slice(-quantExecutionHistoryBars(config.timeframe)).map(raw),
        hourly.slice(-80).map(raw),
        config, at, input.rules, "legacy");
      discovery.push({ at, symbol, accountReason, diagnostics: evaluation.diagnostics, signals: evaluation.signals });
      for (const signal of evaluation.signals) candidates.push({
        id: `${symbol}:${signal.strategy}:${signal.side}:${at}`,
        // Explicit offline-only compatibility adapter; original research tag retained in discovery.
        signal: { ...signal, ruleProfile: "standard" },
        ...o?.execution[symbol],
      });
    }
    frames.push({ at, entriesAllowed: accountReason === "verified_empty_external_account", candidates });
  }
  const missingFunding = symbols.filter(symbol => !input.funding?.[symbol]);
  const portfolio = missingFunding.length ? null : await replayPortfolioValidation({ ...input, frames });
  return { protocol: "historical_execution_v1", dataKind: input.dataKind, source: input.source,
    inputHash: createHash("sha256").update(JSON.stringify(input)).digest("hex"),
    discovery, portfolio, counts: { observations: discovery.length,
      candidates: frames.reduce((n, f) => n + f.candidates.length, 0), accountSnapshots: observations.size },
    unavailable: missingFunding.map(symbol => `${symbol}:missing_funding_coverage`),
    fullDownstreamPassed: false, eligibleForPromotion: false,
    limitations: ["rules_only_no_historical_ai", "paper_fill_model_not_exchange_bridge",
      "external_occupancy_blocks_instead_of_inventing_risk", "native_fixed_exits_not_dynamic_monitors",
      "research_signal_adaptation_offline_only", "source_declaration_not_endpoint_proof"] };
}
