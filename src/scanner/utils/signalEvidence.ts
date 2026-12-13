import type { FilterResult, MarketData } from '../types';
import { directionFromFilterMetadata } from './signalDirection';

/** Common evidence scale, not a probability: threshold=60, 1.5x=80, 2x=100.
 * The weakest required condition determines strength; optional conditions are omitted.
 */
export function evidenceScore(requiredRatios: number[]): number {
  if (!requiredRatios.length || requiredRatios.some(r => !Number.isFinite(r) || r < 1)) return 0;
  return 60 + 40 * Math.min(1, Math.min(...requiredRatios) - 1);
}

/** Opt-in research input; the production default and symbol-specific floor remain fixed. */
export function effectivePriceThreshold(base: number, floor: number, data: MarketData): number {
  const scale = data.signalVolatilityScale ?? 1;
  if (!Number.isFinite(scale) || scale <= 0) throw new Error('Invalid signal volatility scale');
  return Math.max(floor, base * Math.max(0.25, Math.min(4, scale)));
}

export function evidenceDirection(result: FilterResult): 'long' | 'short' | undefined {
  return directionFromFilterMetadata(result.filterId, result.metadata);
}

/** Opposing directional evidence is never added to the same score, including layered scoring. */
export function directionalEvidence(results: FilterResult[]) {
  const unique = new Map<string, FilterResult>();
  const observedDirections = new Set<string>();
  for (const r of results) {
    const weight = r.filterWeight ?? 1;
    if (!r.matched || !Number.isFinite(r.score) || !Number.isFinite(weight) || weight <= 0) continue;
    const direction = evidenceDirection(r);
    if (direction) observedDirections.add(direction);
    // Duplicate IDs cannot manufacture independent confirmation; retain the weaker duplicate.
    const key = r.filterId || `unknown-${unique.size}`;
    if (!unique.has(key) || unique.get(key)!.score > r.score) unique.set(key, r);
  }
  const usable = [...unique.values()];
  const long = usable.filter(r => evidenceDirection(r) === 'long');
  const short = usable.filter(r => evidenceDirection(r) === 'short');
  const neutral = usable.filter(r => !evidenceDirection(r));
  const conflict = observedDirections.size > 1;
  const direction = conflict ? undefined : long.length ? 'long' as const : short.length ? 'short' as const : undefined;
  return { long, short, neutral, usable, conflict, direction,
    eligible: !conflict && direction !== undefined && usable.length >= 2 };
}

/** Same-direction MA remains context. Other filters still determine and can veto the direction. */
export function withMaAlignmentAsBackground(results: FilterResult[]): FilterResult[] {
  const otherResults = results.filter(result => result.filterId !== 'ma_alignment');
  const { direction } = directionalEvidence(otherResults);
  return results.filter(result => result.filterId !== 'ma_alignment' ||
    (direction !== undefined && evidenceDirection(result) === direction));
}

/** Background context cannot veto triggers; neutral quality checks never confirm direction. */
export function directionalEvidenceV2(results: FilterResult[]) {
  const legacy = directionalEvidence(results);
  const background = new Set(['ma_alignment', 'trend_channel']);
  const quality = new Set(['spread_quality', 'depth_quality']);
  const triggerIds = new Set(['breakout','momentum_surge','macd_cross','orderbook_imbalance','volume_ratio',
    'bollinger_squeeze','bollinger_squeeze_breakout','rsi_extreme','divergence','candle_pattern','open_interest_anomaly','oi_anomaly']);
  const triggers = legacy.usable.filter(r => triggerIds.has(r.filterId!) && evidenceDirection(r));
  const directions = new Set(results.filter(r=>r.matched&&Number.isFinite(r.score)&&Number.isFinite(r.filterWeight??1)&&
    (r.filterWeight??1)>0&&triggerIds.has(r.filterId!)&&evidenceDirection(r)).map(evidenceDirection));
  const conflict = directions.size > 1;
  const direction = directions.size === 1 ? evidenceDirection(triggers[0]) : undefined;
  const confirming = legacy.usable.filter(r => (triggerIds.has(r.filterId!) || background.has(r.filterId!)) && !quality.has(r.filterId!) && direction && evidenceDirection(r) === direction);
  const counterTrend = !!direction && legacy.usable.some(r => background.has(r.filterId!) && evidenceDirection(r) && evidenceDirection(r) !== direction);
  return { usable:legacy.usable.filter(r=>(!evidenceDirection(r) || triggerIds.has(r.filterId!) || background.has(r.filterId!)) &&
      (!background.has(r.filterId!) || !direction || !evidenceDirection(r) || evidenceDirection(r)===direction)),
    conflict, direction, counterTrend, evidenceCount: confirming.length,
    eligible: !conflict && !!direction && confirming.length >= 2,
    long: legacy.long.map(r => r.filterId), short: legacy.short.map(r => r.filterId) };
}
