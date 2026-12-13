import { settleForwardOutcome, type ForwardOutcomeCandle, type ForwardOutcomeProtocol } from './forwardOutcomeProtocol';

export type ScannerRetestCohort = 'short_cycle' | 'medium_1h';

export function freezeScannerRrRetest(input: { cohort: ScannerRetestCohort; floor: number; returnPct?: number; drawdownPct?: number }) {
  const { cohort, floor, returnPct, drawdownPct } = input;
  if (!['short_cycle', 'medium_1h'].includes(cohort) || !Number.isFinite(floor) || floor < 1.1)
    throw new Error('invalid_retest_policy');
  if (cohort === 'short_cycle') {
    if (typeof returnPct !== 'number' || typeof drawdownPct !== 'number' ||
        ![returnPct, drawdownPct].every(n => Number.isFinite(n) && n > 0 && n <= 8))
      throw new Error('invalid_retest_geometry');
    return { version: 1 as const, cohort, floor, horizonMinutes: 30, waitMinutes: 10, returnPct, drawdownPct };
  }
  return { version: 1 as const, cohort, floor, horizonMinutes: 60, waitMinutes: 20 };
}

type RetestPlan = ReturnType<typeof freezeScannerRrRetest>;
type Geometry = { stopPrice: number; targetPrice: number };
const MINUTE = 60000;
const NOTIONAL_USDT = 100;

function simulate(bars: ForwardOutcomeCandle[], geometry: Geometry, sign: number, protocol: ForwardOutcomeProtocol, plan: RetestPlan, costBps: number) {
  const { stopPrice, targetPrice } = geometry;
  const stopHit = (bar: ForwardOutcomeCandle) => sign > 0 ? bar.low <= stopPrice : bar.high >= stopPrice;
  const targetHit = (bar: ForwardOutcomeCandle) => sign > 0 ? bar.high >= targetPrice : bar.low <= targetPrice;
  const netRatio = (price: number) => {
    const risk = sign * (price - stopPrice);
    const cost = price * costBps / 10000;
    return risk > 0 && sign * (protocol.entryPrice - price) > 0
      ? (sign * (targetPrice - price) - cost) / (risk + cost) : 0;
  };
  for (let i = 0; i < plan.waitMinutes; i++) {
    const bar = bars[i];
    const next = bars[i + 1];
    if (next.openAt > protocol.observedAt + plan.waitMinutes * MINUTE) break;
    if (stopHit(bar) || targetHit(bar)) return { status: 'boundary_before_entry' as const };
    if (netRatio(bar.close) < plan.floor || netRatio(next.open) < plan.floor) continue;

    let exitAt = bars.at(-1)!.openAt + MINUTE;
    let exitPrice = bars.at(-1)!.close;
    let exit: 'stop' | 'target' | 'time' = 'time';
    for (const future of bars.slice(i + 1)) {
      if (!stopHit(future) && !targetHit(future)) continue;
      exitAt = future.openAt + MINUTE;
      if (stopHit(future)) {
        exitPrice = sign > 0 ? Math.min(stopPrice, future.open) : Math.max(stopPrice, future.open);
        exit = 'stop';
      } else {
        exitPrice = targetPrice;
        exit = 'target';
      }
      break;
    }
    const netReturnPct = 100 * sign * (exitPrice / next.open - 1) - costBps / 100;
    return { status: 'entered' as const, entryAt: next.openAt, entryPrice: next.open, netRewardRisk: netRatio(next.open),
      exitAt, exitPrice, exit, costBps, netReturnPct, netPnlUsdt: NOTIONAL_USDT * netReturnPct / 100 };
  }
  return { status: 'no_requalification' as const };
}

/** Uses only complete bars after observation and the geometry available at observation time. */
export function replayScannerRrRetest(plan: RetestPlan, protocol: ForwardOutcomeProtocol, candles: ForwardOutcomeCandle[],
  now: number, structure?: Geometry) {
  const invalid = (reason: string) => ({ status: 'invalid' as const, reason });
  try {
    const expected = freezeScannerRrRetest(plan);
    if (plan.version !== expected.version || plan.waitMinutes !== expected.waitMinutes ||
        plan.horizonMinutes !== expected.horizonMinutes || plan.horizonMinutes !== protocol.horizonMinutes)
      return invalid('retest_policy_mismatch');
  } catch { return invalid('invalid_retest_policy'); }
  const outcome = settleForwardOutcome(protocol, { symbol: protocol.symbol, source: protocol.source, candles, now });
  if (outcome.status !== 'resolved') return outcome;
  const sign = protocol.direction === 'long' ? 1 : -1;
  const geometry = plan.cohort === 'medium_1h' ? structure : {
    stopPrice: protocol.entryPrice * (1 - sign * plan.drawdownPct / 100),
    targetPrice: protocol.entryPrice * (1 + sign * plan.returnPct / 100),
  };
  if (!geometry || ![geometry.stopPrice, geometry.targetPrice].every(n => Number.isFinite(n) && n > 0) ||
      (protocol.entryPrice - geometry.stopPrice) * sign <= 0 || (geometry.targetPrice - protocol.entryPrice) * sign <= 0)
    return invalid('invalid_retest_geometry');
  const bars = [...new Map(candles.map(b => [b.openAt, b])).values()]
    .filter(b => b.openAt >= protocol.fullBarsStartAt && b.openAt < protocol.targetAt).sort((a, b) => a.openAt - b.openAt);
  return { status: 'resolved' as const, plan, geometry, notionalUsdt: NOTIONAL_USDT,
    funding: 'unverified' as const, firstPartialMinuteMissing: outcome.firstPartialMinuteMissing,
    base: simulate(bars, geometry, sign, protocol, plan, 30),
    stress: simulate(bars, geometry, sign, protocol, plan, 40) };
}
