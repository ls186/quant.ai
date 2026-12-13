import { createHash } from "node:crypto";
import { prepareResearchDataset, replayQuantRules, type ResearchTrade } from "../../quant/researchReplay";
import { DEFAULT_QUANT_CONFIG, validateQuantConfig, type QuantConfig } from "../../quant/strategies";
import { validateResearchRules, type QuantEntryRules } from "../../quant/rules";
import type { QuantExitRisk } from "../../quant/exitPolicy";
import type { ResearchFunding } from "../../quant/researchFunding";
import type { SimulationInstrument } from "../../quant/simulationExecution";
import type { OhlcvCandle } from "../../backtesting/intelligentBacktest";
import { differingPaths } from "./aggregationReplayInput";

export type NativeQuantReplayInput = {
  protocol: 1;
  dataKind: "synthetic_fixture" | "historical_snapshot";
  symbol: string;
  source: string;
  regimeMode: "legacy";
  observedAt: number;
  candles: OhlcvCandle[];
  funding?: ResearchFunding;
  instrument?: SimulationInstrument;
  config: QuantConfig;
  exitRisk: QuantExitRisk;
  /** Explicit cost assumption, never inferred as zero from absence. */
  modelCostBpsPerTrade: number | null;
  baseline: QuantEntryRules;
  variant: QuantEntryRules;
};
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

/** Price-notional returns: replay PnL already includes fills, fees and funding. Do not deduct them again. */
export function nativeTradeLedger(trades: ResearchTrade[], modelCostBps: number | null, executionPriceCostFraction?: number) {
  if (modelCostBps !== null && (!Number.isFinite(modelCostBps) || modelCostBps < 0)) throw new Error("invalid_model_cost");
  if (executionPriceCostFraction !== undefined && (!Number.isFinite(executionPriceCostFraction) ||
    executionPriceCostFraction < 0 || executionPriceCostFraction >= 1)) throw new Error("invalid_execution_price_cost");
  return trades.map(trade => {
    const notional = trade.entry * trade.quantity;
    if (!(notional > 0) || ![notional, trade.pnl, trade.fee, trade.fundingNet].every(Number.isFinite) ||
      trade.exitTime < trade.entryTime || trade.fee < 0) throw new Error("invalid_native_trade");
    const nativeExit = ["stop_loss", "risk_stop", "take_profit", "max_holding"].includes(trade.reason);
    const sign=trade.side==="long"?1:-1, fraction=executionPriceCostFraction;
    const executionCostBps = fraction === undefined ? null : (trade.fee + sign * trade.quantity *
      ((trade.entry-trade.entry/(1+sign*fraction)) + (trade.exit/(1-sign*fraction)-trade.exit))) / notional * 10000;
    return {
      ...trade, nativeExit,
      exclusion: nativeExit ? null : "non_native_boundary_exit",
      returnBasis: "entry_price_notional" as const,
      netBpsBeforeModelCost: trade.pnl / notional * 10000,
      netBps: modelCostBps === null ? null : trade.pnl / notional * 10000 - modelCostBps,
      executionCostBps,
      fixedSetDoubleExecutionCostBps: modelCostBps === null || executionCostBps === null ? null :
        trade.pnl / notional * 10000 - modelCostBps - executionCostBps,
      feeBps: trade.fee / notional * 10000,
      fundingBps: trade.fundingNet / notional * 10000,
      mfeBps: trade.mfePct === undefined ? null : trade.mfePct * 10000,
      maeBps: trade.maePct === undefined ? null : trade.maePct * 10000,
      triggerToEntryMs: trade.entryTime - trade.signalTime,
    };
  });
}

/** Reuses native single-symbol strategy, entry sizing, funding and exit implementation. No live providers. */
export async function replayNativeQuantComparison(input: NativeQuantReplayInput) {
  if (input.protocol !== 1 || !["synthetic_fixture", "historical_snapshot"].includes(input.dataKind) ||
    !/^[A-Z0-9]+$/.test(input.symbol) || !/^(binance|okx|gate):(live|testnet)$/.test(input.source) ||
    !Number.isSafeInteger(input.observedAt) || input.observedAt <= 0) throw new Error("invalid_native_replay_identity");
  if (input.regimeMode !== "legacy") throw new Error("explicit_legacy_research_regime_required");
  if (!input.config || Object.keys(DEFAULT_QUANT_CONFIG).some(key => !Object.hasOwn(input.config,key)))
    throw new Error("complete_frozen_config_required");
  const config = validateQuantConfig(input.config);
  if (config.strategies.length !== 1 || config.selection !== "rules") throw new Error("single_rule_selected_strategy_required");
  if (!input.exitRisk || !(input.exitRisk.extremeRoiPercent < 0) || !(input.exitRisk.maxHoldingHours > 0) ||
    !Object.values(input.exitRisk).every(Number.isFinite)) throw new Error("explicit_frozen_exit_risk_required");
  if (input.modelCostBpsPerTrade !== null && (!Number.isFinite(input.modelCostBpsPerTrade) || input.modelCostBpsPerTrade < 0))
    throw new Error("explicit_model_cost_required");
  const changes = differingPaths(input.baseline, input.variant);
  if (changes.length !== 1) throw new Error("exactly_one_rule_change_required");
  validateResearchRules(input.baseline); validateResearchRules(input.variant);
  const relevant: Record<QuantConfig["strategies"][number], string[]> = { trend_pullback: ["pullbackVolume"], range_reversion: ["reversionDeviation"],
    volatility_breakout: ["breakoutVolume", "breakoutRange", "breakoutRangeAtr"], minute_scalp: [] };
  if (!relevant[config.strategies[0]].includes(changes[0])) throw new Error("rule_change_does_not_apply_to_strategy");
  for (const evidence of [input.funding, input.instrument]) if (evidence &&
    (evidence.source !== input.source || evidence.contract !== `${input.symbol}_USDT`)) throw new Error("native_replay_source_mismatch");
  const data = prepareResearchDataset(input.candles, config.timeframe, input.observedAt, input.funding, input.instrument);
  const arms = [];
  for (const [name, rules] of [["baseline", input.baseline], ["variant", input.variant]] as const) {
    const runs = [];
    for (const [segment, costFactor] of [["training", 1], ["validation", 1], ["validation", 2]] as const) {
      const replay = await replayQuantRules(data, config, rules, segment, costFactor, input.exitRisk, undefined, {frozenRegime:input.regimeMode});
      const ledger = nativeTradeLedger(replay.trades, input.modelCostBpsPerTrade,
        costFactor*(config.slippageBpsPerSide+config.maxSpreadBps/2)/10000);
      const settled = ledger.filter(trade => trade.nativeExit);
      const known = settled.flatMap(trade => trade.netBps === null ? [] : [trade.netBps]);
      const totalGains = known.filter(n => n > 0), totalLosses = known.filter(n => n < 0);
      const mean = (values: number[]) => values.length ? values.reduce((a,b) => a+b, 0) / values.length : null;
      runs.push({ segment, costFactor, ledger, nativeReplayMetrics: replay.metrics, assumptions: replay.assumptions,
        counts: { raw: ledger.length, nativeSettled: settled.length, boundaryExcluded: ledger.length-settled.length },
        priceReturnSummary: { samples: known.length, expectancyBps: mean(known),
          fixedSetDoubleExecutionCostBps: costFactor === 1 ?
            mean(settled.flatMap(trade=>trade.fixedSetDoubleExecutionCostBps===null?[]:[trade.fixedSetDoubleExecutionCostBps])) : null,
          winRate: known.length ? totalGains.length / known.length : null,
          payoffRatio: totalGains.length && totalLosses.length ? mean(totalGains)! / -mean(totalLosses)! : null },
        costEvidenceComplete: !!data.funding && !!data.instrument && input.modelCostBpsPerTrade !== null });
    }
    arms.push({ name, ruleHash: digest(rules), runs });
  }
  return { protocol: "native_quant_comparison_v1", dataKind: input.dataKind, symbol: input.symbol, source: input.source,
    inputHash: digest(input), datasetHash: data.hash, changes, config,
    split: { from: data.candles[data.startIndex].timestamp, at: data.candles[data.splitIndex].timestamp,
      through: data.candles.at(-1)!.timestamp+data.duration, fraction: 0.6, boundaryPolicy: "reset_flat_and_exclude_segment_end" },
    arms, fullDownstreamPassed: false, eligibleForPromotion: false,
    limitations: ["single_symbol_no_portfolio_competition", "no_ai_or_live_admission_proof",
      "source_declaration_not_endpoint_proof", "native_fixed_exit_not_dynamic_monitor_parity",
      "stress_regates_and_changes_sample_set_not_fixed_set_deduction",
      "native_replay_drawdown_includes_boundary_liquidation", "current_instrument_rules_not_historical_rules",
      "unknown_costs_remain_incomplete_even_when_numeric_returns_exist"] };
}
