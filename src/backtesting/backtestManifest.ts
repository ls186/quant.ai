import { identityHash, backtestBuildIdentity } from './experimentIdentity';
import { getBacktestEnv, getBacktestSnapshot } from "./configSnapshot";
import { createHash } from 'node:crypto';
import type { BacktestInput, OhlcvCandle } from './intelligentBacktest';
import { resolveFinalHoldoutFraction } from './strictWalkForward';
import { freezeStressPolicy, STRESS_MODEL_VERSION } from './executionModels/stressReport';

export const BACKTEST_ENGINE_VERSION = 'ohlcv-pullback-persistence-v14';

function candleHash(candles: OhlcvCandle[]): string {
  const hash = createHash('sha256');
  for (const c of candles) hash.update(JSON.stringify([c.timestamp, c.open, c.high, c.low, c.close, c.volume, c.funding_rate ?? null]) + '\n');
  return hash.digest('hex');
}

/** Record supplied data identity; a CSV alone cannot prove its exchange or network. */
export function buildBacktestManifest(input: BacktestInput) {
  const datasets = [
    { key: 'primary', timeframeMinutes: input.timeframeMinutes, candles: input.candles },
    ...Object.entries(input.multiTimeframeCandles || {}).sort(([a], [b]) => a.localeCompare(b)).map(([key, candles]) => ({ key, timeframeMinutes: undefined, candles })),
  ].map(({ key, timeframeMinutes, candles }) => ({
    key, timeframeMinutes, candles: candles.length,
    firstOpenTime: candles[0]?.timestamp, lastOpenTime: candles.at(-1)?.timestamp,
    sha256: candleHash(candles),
  }));
  const settings = {
    stressPolicy: freezeStressPolicy(), executionEvidenceHash: identityHash(input.executionEvidence || null),
    thresholdNormalization: input.thresholdNormalization,
    researchLegacyAntiChase: Boolean(input.researchLegacyAntiChase),
    defaultSlippagePercent: 0.18,
    symbol: input.symbol, timeframeMinutes: input.timeframeMinutes, horizonBars: input.horizonBars,
    feeRate: input.feeRate, minTrades: input.minTrades, minWinRate: input.minWinRate,
    minProfitFactor: input.minProfitFactor, minExpectancyPct: input.minExpectancyPct,
    topN: input.topN, maxGridSeeds: input.maxGridSeeds, proposalStyles: input.proposalStyles,
    oosValidation: input.oosValidation !== false, useLlm: input.useLlm,
    finalHoldoutFraction: input.oosValidation !== false ? resolveFinalHoldoutFraction() : null,
    walkForwardFolds: getBacktestEnv("INTELLIGENT_BACKTEST_WALK_FORWARD_FOLDS") || '3',
    generateAiProposals: Boolean(input.generateAiProposals), protection: input.protectionRuntimeOverrides,
  };
  const runtime: Record<string, string> = {};
  for (const key of [
    'TRADING_STRATEGY', 'MAX_LEVERAGE', 'MAX_POSITIONS', 'SCANNER_AUTO_MAX_POSITIONS_PER_SYMBOL',
    'INITIAL_BALANCE', 'INTELLIGENT_BACKTEST_SLIPPAGE_PERCENT', 'BACKTEST_SLIPPAGE_PERCENT', 'BACKTEST_FUNDING_INTERVAL_HOURS',
  ]) {
    if (getBacktestEnv(key) !== undefined) runtime[key] = getBacktestEnv(key)!;
  }
  const snapshot = getBacktestSnapshot();
  const dataFingerprint = identityHash({ symbol: input.symbol, datasets });
  const buildIdentity = backtestBuildIdentity();
  return {
    schemaVersion: 2,
    researchSchemaVersion: 1,
    stressModelVersion: STRESS_MODEL_VERSION,
    parentExperimentId: input.parentExperimentId,
    researchScopeId: identityHash({ symbol: input.symbol.replace(/[^a-z0-9]/gi, '').toUpperCase() }),
    artifactSchemaVersion: 2,
    experimentId: input.experimentId,
    evaluationTimeMs: input.evaluationTimeMs,
    attemptId: input.attemptId,
    buildIdentity,
    configHash: identityHash({ snapshot, settings }),
    searchSpaceHash: identityHash({ topN: input.topN, maxGridSeeds: input.maxGridSeeds, styles: input.proposalStyles }),
    strategyHash: identityHash(snapshot.strategyParams),
    resolvedConfig: snapshot,
    datasetId: dataFingerprint,
    metricVersion: 'margin-account-v1',
    executionModelVersion: 'ohlcv-next-open-v1',
    reproducibilityStatus: input.oosValidation !== false && buildIdentity !== 'unknown' ? 'complete' : 'partial',
    reproducibilityLimitations: [
      '仅使用K线模型，未回放生产扫描准入、LLM送审及成交链路。',
      ...(buildIdentity === 'unknown' ? ['构建身份不可读取'] : []), ...(input.oosValidation !== false ? [] : ['研究模式可能使用当前摘要或外部模型；模型响应已归档，但不承诺远端模型重放或无预训练泄漏'])],
    provenance: { exchange: 'unknown', network: 'unknown', marketType: 'unknown', symbol: input.symbol, timezone: 'UTC', priceType: 'unknown', fundingSource: 'caller_provided', collectionMethod: 'caller_provided_ohlcv' },
    engineVersion: BACKTEST_ENGINE_VERSION,
    source: 'caller_provided_ohlcv' as const,
    exchangeProvenanceVerified: false,
    datasets, settings, runtime,
    dataFingerprint,
    executionModel: 'signal_close_next_bar_open' as const,
    equityModel: 'fixed_initial_capital_close_mark_to_market' as const,
    capitalModel: 'reserve_configured_pyramid_budget_until_exit' as const,
    validationModel: input.oosValidation !== false ? 'past_only_reoptimization_final_holdout' as const : 'research_only' as const,
    fundingModel: 'previous_visible_rate_prorated' as const,
  };
}

export type BacktestManifest = ReturnType<typeof buildBacktestManifest>;
