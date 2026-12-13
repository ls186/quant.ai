import { identityHash } from './experimentIdentity';
import type { IntelligentBacktestResult } from './intelligentBacktest';

export interface BacktestComparison {
  status: 'comparable' | 'conditional' | 'incompatible' | 'unknown';
  differences: Array<{ field: string; left: unknown; right: unknown }>;
  allowImprovementClaim: boolean;
}

/** Strategy/search changes are the independent variable, not automatic incompatibilities. */
export function compareBacktests(left: IntelligentBacktestResult, right: IntelligentBacktestResult): BacktestComparison {
  const a = left.manifest, b = right.manifest;
  const complete = (m: typeof a) => m?.schemaVersion === 2 && m.buildIdentity && m.buildIdentity !== 'unknown'
    && m.settings && m.resolvedConfig?.environment && m.dataFingerprint && m.metricVersion && m.executionModelVersion;
  if (!a || !b || !complete(a) || !complete(b) || !left.evidence || !right.evidence) {
    return { status: 'unknown', differences: [{ field: 'manifest', left: a?.schemaVersion ?? null, right: b?.schemaVersion ?? null }], allowImprovementClaim: false };
  }
  const differences: BacktestComparison['differences'] = [];
  let incompatible = false;
  const check = (field: string, x: unknown, y: unknown, hard = false) => {
    if (identityHash(x) !== identityHash(y)) { differences.push({ field, left: x, right: y }); incompatible ||= hard; }
  };
  for (const key of ['engineVersion', 'buildIdentity', 'metricVersion', 'executionModelVersion', 'equityModel', 'capitalModel', 'fundingModel'] as const) check(key, a[key], b[key], true);
  check('dataFingerprint', a.dataFingerprint, b.dataFingerprint);
  check('symbol', a.settings.symbol, b.settings.symbol, true);
  check('timeframe', a.settings.timeframeMinutes, b.settings.timeframeMinutes);
  check('feeRate', a.settings.feeRate, b.settings.feeRate);
  for (const key of ['INITIAL_BALANCE', 'MAX_LEVERAGE', 'MAX_POSITIONS', 'SCANNER_AUTO_MAX_POSITIONS_PER_SYMBOL', 'INTELLIGENT_BACKTEST_SLIPPAGE_PERCENT', 'BACKTEST_SLIPPAGE_PERCENT', 'BACKTEST_FUNDING_INTERVAL_HOURS']) check(key, a.resolvedConfig.environment[key], b.resolvedConfig.environment[key]);
  check('slippageAssumption', left.selected.slippageAssumption, right.selected.slippageAssumption);
  check('stressModelVersion', a.stressModelVersion, b.stressModelVersion);
  check('stressPolicy', a.settings.stressPolicy, b.settings.stressPolicy);
  check('executionEvidenceHash', a.settings.executionEvidenceHash, b.settings.executionEvidenceHash);
  check('validationModel', a.validationModel, b.validationModel);
  check('holdoutFraction', a.settings.finalHoldoutFraction, b.settings.finalHoldoutFraction);
  check('walkForwardFolds', a.settings.walkForwardFolds, b.settings.walkForwardFolds);
  check('qualityThresholds', left.qualityGate?.thresholds, right.qualityGate?.thresholds);
  check('protection', a.settings.protection, b.settings.protection);
  check('evidence', left.evidence?.status, right.evidence?.status);
  const status = incompatible ? 'incompatible' : differences.length ? 'conditional' : 'comparable';
  return { status, differences, allowImprovementClaim: status === 'comparable' };
}
