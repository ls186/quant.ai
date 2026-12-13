import type { BacktestProposal } from './intelligentBacktest';
import type { FilterResult } from '../scanner/types';
import { evidenceScore } from '../scanner/utils/signalEvidence';

export type ResearchStrategyFamily = 'trend_continuation' | 'mean_reversion' | 'mean_reversion_staged' | 'mean_reversion_reversal' | 'trend_pullback' | 'trend_pullback_structure' | 'trend_pullback_atr' | 'trend_pullback_level' | 'trend_pullback_atr_close' | 'trend_pullback_atr_midpoint' | 'trend_pullback_atr_hold' | 'trend_pullback_atr_progress';
export const FAMILY_CONFIRMATION = Object.freeze({ fastEma: 20, slowEma: 50,
  trendGapAtr: 0.25, trendSlopeAtr: 0.05, reversionStretchAtr: 1, reclaimAtr: 0.1 });
export interface FamilyContext {
  price: number; previousClose: number; rsi: number; previousRsi: number;
  fastEma: number; previousFastEma: number; slowEma: number; previousAtr: number;
}

/** Deterministic independent research candidates; no parameter fitting or deployment. */
export function buildResearchFamily(base: BacktestProposal, family: ResearchStrategyFamily): BacktestProposal {
  const proposal = structuredClone(base);
  proposal.filters = proposal.filters.filter(f => !f.id.startsWith('family_'));
  proposal.researchFamily = family;
  proposal.name = `${family}-evidence-v1`;
  proposal.reason = '独立策略族开发集研究；禁止应用，参数与实验预算预先固定';
  const keep = family === 'mean_reversion_reversal' ? [] : (family === 'trend_continuation' || family === 'trend_pullback' || family === 'trend_pullback_structure' || family === 'trend_pullback_atr' || family === 'trend_pullback_level' || family === 'trend_pullback_atr_close' || family === 'trend_pullback_atr_midpoint' || family === 'trend_pullback_atr_hold' || family === 'trend_pullback_atr_progress') ? ['momentum_surge', 'breakout', 'volume_ratio'] : ['volume_ratio'];
  for (const filter of proposal.filters) filter.enabled = keep.includes(filter.id);
  const rsi = base.filters.find(f => f.id === 'rsi_extreme');
  if (!rsi) throw new Error('研究策略需要原始 RSI 参数，不得隐式降低门槛');
  proposal.filters.push(...((family === 'trend_continuation' || family === 'trend_pullback' || family === 'trend_pullback_structure' || family === 'trend_pullback_atr' || family === 'trend_pullback_level' || family === 'trend_pullback_atr_close' || family === 'trend_pullback_atr_midpoint' || family === 'trend_pullback_atr_hold' || family === 'trend_pullback_atr_progress')
    ? [{ id: 'family_trend_alignment', name: '趋势同向确认', enabled: true, weight: 1, params: { ...FAMILY_CONFIRMATION } }]
    : [
      { id: 'family_rsi_setup', name: '前序 RSI 极值与恢复', enabled: true, weight: rsi.weight, params: { ...rsi.params } },
      { id: 'family_mean_reclaim', name: '偏离均值后价格回归确认', enabled: true, weight: 1, params: { ...FAMILY_CONFIRMATION } },
    ]));
  if (family === 'mean_reversion_reversal') proposal.filters.push({ id: 'family_reversal_confirmation', name: '反转结构与成交参与', enabled: true, weight: base.filters.find(f => f.id === 'volume_ratio')?.weight ?? 1, params: { ...REVERSAL_CONFIRMATION } });
  if (proposal.strategySpec) {
    proposal.strategySpec.name = proposal.name;
    proposal.strategySpec.family = (family === 'trend_continuation' || family === 'trend_pullback' || family === 'trend_pullback_structure' || family === 'trend_pullback_atr' || family === 'trend_pullback_level' || family === 'trend_pullback_atr_close' || family === 'trend_pullback_atr_midpoint' || family === 'trend_pullback_atr_hold' || family === 'trend_pullback_atr_progress') ? 'trend_following' : 'mean_reversion';
    proposal.strategySpec.entryRules = proposal.filters.filter(f => f.enabled).map(f => ({ filterId: f.id, weight: f.weight, params: f.params }));
  }
  return proposal;
}

export function evaluateFamilyEvidence(proposal: BacktestProposal, c: FamilyContext): FilterResult[] {
  if (!proposal.researchFamily) return [];
  const configs = proposal.filters.filter(f => f.enabled && f.id.startsWith('family_') && f.id !== 'family_reversal_confirmation');
  const valid = Object.values(c).every(Number.isFinite) && c.previousAtr > 0 && c.price > 0 && c.previousClose > 0;
  return configs.map(config => {
    const result = (matched: boolean, direction: 'long' | 'short' | undefined, ratios: number[], reason: string): FilterResult => ({
      filterId: config.id, filterWeight: config.weight, matched, score: matched ? evidenceScore(ratios) : 0,
      reason, metadata: { direction, requiredStrengthRatios: ratios, ...c },
    });
    if (!valid) return result(false, undefined, [], 'family_context_missing');
    if (config.id === 'family_trend_alignment') {
      const gap = c.fastEma - c.slowEma;
      const slope = c.fastEma - c.previousFastEma;
      const direction = gap > 0 && slope > 0 && c.price >= c.fastEma ? 'long'
        : gap < 0 && slope < 0 && c.price <= c.fastEma ? 'short' : undefined;
      const ratios = [Math.abs(gap) / c.previousAtr / config.params.trendGapAtr,
        Math.abs(slope) / c.previousAtr / config.params.trendSlopeAtr];
      return result(!!direction && ratios.every(x => x >= 1), direction, ratios, !direction ? 'trend_direction_not_aligned' : 'trend_strength_confirmation');
    }
    if (config.id === 'family_rsi_setup') {
      const low = config.params.rsiOversold, high = config.params.rsiOverbought;
      const direction = c.previousRsi < low && c.rsi > c.previousRsi && c.rsi < 50 ? 'long'
        : c.previousRsi > high && c.rsi < c.previousRsi && c.rsi > 50 ? 'short' : undefined;
      const ratios = direction === 'long' ? [1 + (low - c.previousRsi) / low]
        : direction === 'short' ? [1 + (c.previousRsi - high) / (100 - high)] : [];
      return result(!!direction, direction, ratios, 'prior_rsi_extreme_and_recovery_required');
    }
    if (config.id !== 'family_mean_reclaim') throw new Error(`未知策略确认规则：${config.id}`);
    const direction = c.previousClose < c.previousFastEma && c.price > c.previousClose && c.price < c.previousFastEma ? 'long'
      : c.previousClose > c.previousFastEma && c.price < c.previousClose && c.price > c.previousFastEma ? 'short' : undefined;
    const ratios = [Math.abs(c.previousClose - c.previousFastEma) / c.previousAtr / config.params.reversionStretchAtr,
      Math.abs(c.price - c.previousClose) / c.previousAtr / config.params.reclaimAtr];
    return result(!!direction && ratios.every(x => x >= 1), direction, ratios, !direction ? 'price_not_reclaiming_mean' : 'reclaim_or_stretch_insufficient');
  });
}

/** Mandatory conditions cannot be bypassed by any other pair of matching filters. */
export function missingFamilyConditions(proposal: BacktestProposal, matched: FilterResult[]): string[] {
  if (!proposal.researchFamily) return [];
  const ids = new Set(matched.filter(r => r.matched && (r.filterWeight ?? 1) > 0).map(r => r.filterId));
  const required = (proposal.researchFamily === 'trend_continuation' || proposal.researchFamily === 'trend_pullback' || proposal.researchFamily === 'trend_pullback_structure' || proposal.researchFamily === 'trend_pullback_atr' || proposal.researchFamily === 'trend_pullback_level' || proposal.researchFamily === 'trend_pullback_atr_close' || proposal.researchFamily === 'trend_pullback_atr_midpoint' || proposal.researchFamily === 'trend_pullback_atr_hold' || proposal.researchFamily === 'trend_pullback_atr_progress')
    ? ['family_trend_alignment', 'volume_ratio'] : ['family_rsi_setup', 'family_mean_reclaim', proposal.researchFamily === 'mean_reversion_reversal' ? 'family_reversal_confirmation' : 'volume_ratio'];
  const missing = required.filter(id => !ids.has(id));
  if ((proposal.researchFamily === 'trend_continuation' || proposal.researchFamily === 'trend_pullback' || proposal.researchFamily === 'trend_pullback_structure' || proposal.researchFamily === 'trend_pullback_atr' || proposal.researchFamily === 'trend_pullback_level' || proposal.researchFamily === 'trend_pullback_atr_close' || proposal.researchFamily === 'trend_pullback_atr_midpoint' || proposal.researchFamily === 'trend_pullback_atr_hold' || proposal.researchFamily === 'trend_pullback_atr_progress') && !ids.has('momentum_surge') && !ids.has('breakout')) missing.push('momentum_or_breakout');
  return missing;
}

/** Fixed research protocol: closed-bar evidence only; no window optimization. */
export const STAGED_CONFIRMATION = Object.freeze({ reclaimWindowBars: 4, volumeWindowBars: 4 });
export class StagedReversionConfirmation {
  constructor(private readonly reversal = false) {}
  readonly diagnostics: Record<string, number> = {};
  private pending?: { direction: 'long' | 'short'; setupBar: number; extreme: number;
    setup: FilterResult; reclaim?: FilterResult; reclaimBar?: number };
  private count(event: string) { if (this.reversal) event = event.replace(/volume/g, 'confirmation'); this.diagnostics[event] = (this.diagnostics[event] || 0) + 1; }
  step(bar: number, c: FamilyContext, evidence: FilterResult[], volume?: FilterResult): FilterResult[] {
    const setup = evidence.find(r => r.filterId === 'family_rsi_setup');
    const reclaim = evidence.find(r => r.filterId === 'family_mean_reclaim');
    const empty = evidence.map(r => ({ ...r, matched: false, score: 0, reason: 'staged_confirmation_pending' }));
    let p = this.pending;
    if (p) {
      const expired = p.reclaimBar === undefined
        ? bar - p.setupBar > STAGED_CONFIRMATION.reclaimWindowBars
        : bar - p.reclaimBar > STAGED_CONFIRMATION.volumeWindowBars;
      const invalid = !Object.values(c).every(Number.isFinite) || c.previousAtr <= 0;
      const broken = p.direction === 'long' ? c.price < p.extreme : c.price > p.extreme;
      const crossed = p.direction === 'long' ? c.price >= c.previousFastEma || c.rsi >= 50
        : c.price <= c.previousFastEma || c.rsi <= 50;
      if (expired || invalid || broken || crossed) {
        this.count(expired ? (p.reclaimBar === undefined ? 'reclaim_timeout' : 'volume_timeout')
          : invalid ? 'invalid_context' : broken ? 'new_extreme' : 'mean_or_rsi_crossed');
        this.count(p.reclaimBar === undefined ? 'invalidated_before_reclaim' : 'invalidated_after_reclaim');
        this.pending = p = undefined;
      }
    }
    if (!p) {
      if (setup?.matched && (setup.metadata?.direction === 'long' || setup.metadata?.direction === 'short')) {
        this.pending = { direction: setup.metadata.direction, setupBar: bar, setup: structuredClone(setup),
          extreme: setup.metadata.direction === 'long' ? Math.min(c.price, c.previousClose) : Math.max(c.price, c.previousClose) };
        this.count('setups');
      }
      return empty;
    }
    if (p.reclaimBar === undefined) {
      if (bar > p.setupBar && reclaim?.matched && reclaim.metadata?.direction === p.direction) {
        p.reclaim = structuredClone(reclaim); p.reclaimBar = bar; this.count('reclaims');
      }
      return empty;
    }
    const continuing = p.direction === 'long' ? c.price > c.previousClose : c.price < c.previousClose;
    if (bar > p.reclaimBar && volume?.matched && volume.metadata?.direction === p.direction && continuing) {
      this.count('completed');
      this.pending = undefined; // Consume even if downstream grade/portfolio gates reject it.
      return [p.setup, p.reclaim!].map(r => ({ ...r, reason: 'staged_confirmation_complete',
        metadata: { ...r.metadata, setupBar: p.setupBar, reclaimBar: p.reclaimBar, confirmationBar: bar } }));
    }
    this.count(volume?.matched ? 'volume_direction_or_price_rejected' : 'waiting_volume');
    if (volume?.metadata?.volumeCondition === false) this.count('waiting_volume_ratio_insufficient');
    if (volume?.metadata?.priceCondition === false) this.count('waiting_volume_price_insufficient');
    if (volume?.metadata?.direction !== p.direction) this.count('waiting_volume_direction_mismatch');
    if (!continuing) this.count('waiting_price_not_continuing');
    return empty;
  }
  finish() { if (this.pending) { this.count('pending_at_boundary'); this.pending = undefined; } }
}

export const REVERSAL_CONFIRMATION = Object.freeze({ volumeLookback: 20, minParticipation: 1,
  minBodyAtr: 0.1, minCloseLocation: 0.65 });
export interface ReversalBar { open: number; high: number; low: number; close: number; volume: number }
/** Only a completed candle and preceding candles are accepted; no absolute momentum requirement. */
export function evaluateReversalConfirmation(current: ReversalBar, history: ReversalBar[], atr: number, weight: number): FilterResult {
  const prior = history.at(-1);
  const window = history.slice(-REVERSAL_CONFIRMATION.volumeLookback);
  const valid = window.length === REVERSAL_CONFIRMATION.volumeLookback && atr > 0 && Number.isFinite(atr)
    && [current, ...window].every(c => [c.open, c.high, c.low, c.close, c.volume].every(Number.isFinite) && c.low > 0 && c.volume >= 0
      && c.high >= Math.max(c.open, c.close) && c.low <= Math.min(c.open, c.close));
  const volumes = window.map(c => c.volume).sort((a, b) => a - b);
  const median = (volumes[9] + volumes[10]) / 2;
  const direction = valid && current.close > current.open && current.close > prior!.high ? 'long'
    : valid && current.close < current.open && current.close < prior!.low ? 'short' : undefined;
  const location = direction === 'long' ? (current.close - current.low) / (current.high - current.low)
    : direction === 'short' ? (current.high - current.close) / (current.high - current.low) : 0;
  const participation = median > 0 ? current.volume / median : 0;
  const bodyAtr = valid ? Math.abs(current.close - current.open) / atr : 0;
  const volumeCondition = participation >= REVERSAL_CONFIRMATION.minParticipation;
  const priceCondition = !!direction && bodyAtr >= REVERSAL_CONFIRMATION.minBodyAtr && location >= REVERSAL_CONFIRMATION.minCloseLocation;
  const ratios = [participation / REVERSAL_CONFIRMATION.minParticipation, bodyAtr / REVERSAL_CONFIRMATION.minBodyAtr,
    location / REVERSAL_CONFIRMATION.minCloseLocation];
  const matched = valid && volumeCondition && priceCondition;
  return { filterId: 'family_reversal_confirmation', filterWeight: weight, matched,
    score: matched ? evidenceScore(ratios) : 0, reason: !valid ? 'reversal_context_missing' : !direction ? 'prior_extreme_not_reclaimed'
      : !volumeCondition ? 'reversal_participation_insufficient' : !priceCondition ? 'reversal_body_or_close_location_insufficient' : 'reversal_confirmed',
    metadata: { direction, participation, medianVolume: median, bodyAtr, closeLocation: location, volumeCondition, priceCondition,
      requiredStrengthRatios: ratios, priorHigh: prior?.high, priorLow: prior?.low } };
}

export const PULLBACK_CONFIRMATION = Object.freeze({ pullbackBars: 4, confirmationBars: 4, minRetrace: 0.25, maxRetrace: 0.75 });
/** Ordered, closed-bar pullback and recovery. Cached filters describe the setup, not current volume. */
export function classifyPullbackTrend(trend: FilterResult | undefined, direction: 'long' | 'short') {
  const m = trend?.metadata;
  if (!m || ![m.fastEma, m.slowEma, m.previousFastEma, m.price].every(Number.isFinite))
    return { state: 'unavailable', reasons: ['missing_trend_context'] };
  const sign = direction === 'long' ? 1 : -1;
  const reasons: string[] = [];
  if (sign * (m.fastEma - m.slowEma) <= 0) reasons.push('ema_order_reversed');
  if (sign * (m.price - m.slowEma) <= 0) reasons.push('slow_ema_crossed');
  if (sign * (m.fastEma - m.previousFastEma) <= 0) reasons.push('fast_ema_slope_softened');
  if (sign * (m.price - m.fastEma) < 0) reasons.push('fast_ema_crossed');
  if (!trend?.matched && !reasons.length) {
    if (m.requiredStrengthRatios?.[0] < 1) reasons.push('ema_gap_below_entry_threshold');
    if (m.requiredStrengthRatios?.[1] < 1) reasons.push('ema_slope_below_entry_threshold');
    if (!reasons.length) reasons.push('trend_strength_below_entry_threshold');
  }
  return { state: reasons.includes('ema_order_reversed') ? 'structure_broken'
    : reasons.includes('slow_ema_crossed') ? 'structure_warning'
    : trend?.matched && trend.metadata?.direction === direction ? 'strong' : 'normal_pullback', reasons,
    measurements: { fastEma: m.fastEma, slowEma: m.slowEma, price: m.price,
      signedSlope: sign * (m.fastEma - m.previousFastEma), entryStrengthRatios: m.requiredStrengthRatios } };
}
export const PULLBACK_DEPTH_RULES = Object.freeze({ atrMin: 0.5, atrMax: 1.5, levelToleranceAtr: 0.25, levelBreakAtr: 0.5, levelLookback: 20 });
export const PULLBACK_RECOVERY_RULES = Object.freeze({ minCloseProgressAtr: 0.1 });
export const PULLBACK_PERSISTENCE_RULES = Object.freeze({ observationBars: 1, retainedFraction: 0.5, progressAtr: 0.1 });
export type PullbackPersistenceMode = 'none' | 'hold' | 'progress';
export type PullbackRecoveryMode = 'extreme' | 'close' | 'midpoint';
export type PullbackDepthMode = 'body' | 'atr' | 'level';
export class TrendPullbackConfirmation {
  constructor(private readonly structuralWaiting = false, private readonly depthMode: PullbackDepthMode = 'body', private readonly recoveryMode: PullbackRecoveryMode = 'extreme', private readonly persistenceMode: PullbackPersistenceMode = 'none') {}
  private slowCrossBars = 0;
  readonly traces: Array<{ setupBar: number; bar: number; phase: string; retrace: number; depthMode: PullbackDepthMode; frozenAtr?: number; frozenLevel?: number; retraceAtr?: number; levelDistanceAtr?: number; depthMatched: boolean; tooDeep: boolean; recoveryPattern: boolean; recoveryMode: PullbackRecoveryMode; extremePriceConflict: boolean; extremeFeasibleRoomAtr?: number; closeProgressAtr?: number; midpointReclaimed: boolean; persistenceMode: PullbackPersistenceMode; firstRecoveryBar?: number; persistencePassed?: boolean; persistenceProgressAtr?: number; retainedRecoveryFraction?: number; betterEntryThanSignal: boolean; strictTrend: boolean; structure: ReturnType<typeof classifyPullbackTrend>; slowCrossBars: number; expired: boolean }> = [];
  readonly diagnostics: Record<string, number> = {};
  readonly events: Array<{ setupBar: number; pullbackBar?: number; confirmationBar?: number; firstRecoveryBar?: number; reason: string }> = [];
  private pending?: { bar: number; direction: 'long' | 'short'; open: number; close: number; filters: FilterResult[]; atr?: number; level?: number; pullbackBar?: number; recovery?: { bar: number; close: number; gain: number } };
  private count(key: string) { this.diagnostics[key] = (this.diagnostics[key] || 0) + 1; }
  step(bar: number, current: ReversalBar, previous: ReversalBar, trend: FilterResult | undefined,
    setup?: { direction: 'long' | 'short'; filters: FilterResult[]; atr?: number; level?: number }): FilterResult[] {
    const p = this.pending;
    if (p) {
      const sign = p.direction === 'long' ? 1 : -1;
      const body = sign * (p.close - p.open);
      const retrace = sign * (p.close - current.close) / body;
      const retraceAtr = p.atr ? sign * (p.close - current.close) / p.atr : undefined;
      const levelDistanceAtr = p.atr && p.level !== undefined ? sign * (current.close - p.level) / p.atr : undefined;
      const tooDeep = this.depthMode === 'body' ? retrace > PULLBACK_CONFIRMATION.maxRetrace
        : this.depthMode === 'atr' ? retraceAtr! > PULLBACK_DEPTH_RULES.atrMax : levelDistanceAtr! < -PULLBACK_DEPTH_RULES.levelBreakAtr;
      const depthMatched = this.depthMode === 'body' ? retrace >= PULLBACK_CONFIRMATION.minRetrace && retrace <= PULLBACK_CONFIRMATION.maxRetrace
        : this.depthMode === 'atr' ? retraceAtr! >= PULLBACK_DEPTH_RULES.atrMin && retraceAtr! <= PULLBACK_DEPTH_RULES.atrMax
        : retrace > 0 && Math.abs(levelDistanceAtr!) <= PULLBACK_DEPTH_RULES.levelToleranceAtr;
      const expired = p.pullbackBar === undefined ? bar - p.bar > PULLBACK_CONFIRMATION.pullbackBars
        : bar - p.pullbackBar > PULLBACK_CONFIRMATION.confirmationBars;
      const structure = classifyPullbackTrend(trend, p.direction);
      this.slowCrossBars = structure.state === 'structure_warning' ? this.slowCrossBars + 1 : 0;
      const strictTrend = !!trend?.matched && trend.metadata?.direction === p.direction;
      const previousExtreme = sign > 0 ? previous.high : previous.low;
      const extremePriceConflict = sign * (p.close - previousExtreme) <= 0;
      const extremeFeasibleRoomAtr = p.atr ? sign * (p.close - previousExtreme) / p.atr : undefined;
      const closeProgressAtr = p.atr ? sign * (current.close - previous.close) / p.atr : undefined;
      const midpointReclaimed = sign * (current.close - (previous.open + previous.close) / 2) > 0;
      const directionalBody = sign * (current.close - current.open) > 0;
      const recovered = directionalBody && (this.recoveryMode === 'extreme'
        ? sign * (current.close - previousExtreme) > 0
        : closeProgressAtr! >= PULLBACK_RECOVERY_RULES.minCloseProgressAtr && (this.recoveryMode !== 'midpoint' || midpointReclaimed));
      const persistenceProgressAtr = p.recovery ? sign * (current.close - p.recovery.close) / p.atr! : undefined;
      const retainedRecoveryFraction = p.recovery ? 1 + sign * (current.close - p.recovery.close) / p.recovery.gain : undefined;
      const persistencePassed = p.recovery ? (this.persistenceMode === 'hold'
        ? retainedRecoveryFraction! >= PULLBACK_PERSISTENCE_RULES.retainedFraction
        : persistenceProgressAtr! >= PULLBACK_PERSISTENCE_RULES.progressAtr) : undefined;
      this.traces.push({ setupBar: p.bar, bar, phase: p.recovery ? 'waiting_persistence' : p.pullbackBar === undefined ? 'waiting_pullback' : 'waiting_recovery',
        retrace, depthMode: this.depthMode, frozenAtr: p.atr, frozenLevel: p.level, retraceAtr, levelDistanceAtr, depthMatched, tooDeep, recoveryPattern: recovered, recoveryMode: this.recoveryMode, persistenceMode: this.persistenceMode, firstRecoveryBar: p.recovery?.bar, persistencePassed, persistenceProgressAtr, retainedRecoveryFraction, extremePriceConflict, extremeFeasibleRoomAtr, closeProgressAtr, midpointReclaimed, betterEntryThanSignal: retrace > 0, strictTrend, structure, slowCrossBars: this.slowCrossBars, expired });
      const invalidTrend = this.structuralWaiting
        ? structure.state === 'unavailable' || structure.state === 'structure_broken' || this.slowCrossBars >= 2
        : !strictTrend;
      if (expired || tooDeep || invalidTrend) {
        const reason = expired ? 'expired' : tooDeep ? (this.depthMode === 'level' ? 'level_broken' : 'too_deep')
          : this.structuralWaiting ? 'structure_lost' : 'trend_lost';
        this.count(reason); this.events.push({ setupBar: p.bar, pullbackBar: p.pullbackBar, firstRecoveryBar: p.recovery?.bar, reason }); this.pending = undefined;
        return [];
      }
      if (p.pullbackBar === undefined) {
        if (bar > p.bar && depthMatched) {
          p.pullbackBar = bar; this.count('pullbacks');
        }
        return [];
      }
      let ready = bar > p.pullbackBar && recovered && retrace > 0 && strictTrend && (this.depthMode !== 'level' || levelDistanceAtr! > 0);
      if (p.recovery) {
        const reason = bar !== p.recovery.bar + PULLBACK_PERSISTENCE_RULES.observationBars ? 'persistence_nonconsecutive'
          : !persistencePassed ? 'persistence_failed' : retrace <= 0 ? 'persistence_price_disadvantage'
          : !strictTrend ? 'persistence_trend_not_recovered' : undefined;
        if (reason) {
          this.count(reason);this.events.push({setupBar:p.bar,pullbackBar:p.pullbackBar,firstRecoveryBar:p.recovery.bar,reason});
          this.pending=undefined;return [];
        }
        ready = true;
      } else if (ready && this.persistenceMode !== 'none') {
        p.recovery={bar,close:current.close,gain:sign*(current.close-previous.close)};
        this.count('initial_recoveries');return [];
      }
      if (ready && trend) {
        this.count('completed'); this.pending = undefined;
        this.events.push({ setupBar: p.bar, pullbackBar: p.pullbackBar, confirmationBar: bar, firstRecoveryBar: p.recovery?.bar, reason: 'completed' });
        return p.filters.map(f => ({ ...(f.filterId === 'family_trend_alignment' ? trend : f),
          metadata: { ...(f.filterId === 'family_trend_alignment' ? trend.metadata : f.metadata),
            setupBar: p.bar, pullbackBar: p.pullbackBar, confirmationBar: bar, evidenceRole: f.filterId === 'family_trend_alignment' ? 'current_trend' : 'historical_setup' } }));
      }
      this.count('waiting_recovery'); return [];
    }
    if (setup && (setup.direction === 'long' ? current.close > current.open : current.close < current.open)) {
      this.pending = { bar, direction: setup.direction, open: current.open, close: current.close, filters: structuredClone(setup.filters), atr: setup.atr, level: setup.level };
      this.slowCrossBars = 0;
      this.count('setups');
      const sign = setup.direction === 'long' ? 1 : -1;
      const invalidReference = (this.depthMode !== 'body' || this.recoveryMode !== 'extreme') && (!Number.isFinite(setup.atr) || setup.atr! <= 0
        || (this.depthMode === 'level' && (!Number.isFinite(setup.level) || sign * (current.close - setup.level!) <= 0)));
      if (invalidReference) { this.count('reference_unavailable'); this.events.push({ setupBar: bar, reason: 'reference_unavailable' }); this.pending = undefined; }
    }
    return [];
  }
  finish() { if (this.pending) { this.count('pending_at_boundary'); this.events.push({ setupBar: this.pending.bar, pullbackBar: this.pending.pullbackBar, firstRecoveryBar: this.pending.recovery?.bar, reason: 'boundary' }); this.pending = undefined; } }
}
