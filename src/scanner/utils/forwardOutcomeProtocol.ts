import { createHash } from 'node:crypto';

const MINUTE = 60_000;
export interface ForwardPriceSource {
  exchange: 'binance' | 'okx' | 'gate';
  environment: 'live' | 'testnet';
  market: 'linear_perpetual';
}
export interface ForwardOutcomeInput {
  symbol: string;
  source: ForwardPriceSource;
  observedAt: number;
  entryPrice: number;
  direction: 'long' | 'short';
  horizonMinutes: number;
}
export interface ForwardOutcomeProtocol extends ForwardOutcomeInput {
  version: 1;
  targetRule: 'first_minute_close_at_or_after_horizon';
  requestedTargetAt: number;
  targetAt: number;
  fullBarsStartAt: number;
  inputHash: string;
}
/** All adapters must supply normalized open timestamps in milliseconds and numeric OHLC. */
export interface ForwardOutcomeCandle {
  openAt: number;
  open: number;
  high: number;
  low: number;
  close: number;
}
// Compact proof for the interval [observedAt, fullBarsStartAt). Never use
// the whole first candle, which also contains prices preceding the signal.
export interface OpeningTrades {
  inputHash:string; firstId:number; lastId:number; count:number;
  firstAt:number; lastAt:number; high:number; low:number; digest:string;
}
export function openingTrades(protocol:ForwardOutcomeProtocol, rows:unknown):OpeningTrades | undefined {
  if (protocol.source.exchange!=="binance" || !Array.isArray(rows) || !rows.length || rows.length>=1000) return;
  let high=0,low=Infinity,previousTime=protocol.observedAt;
  const points:number[][]=[];
  for(const r of rows){
    const price=Number(r?.p);
    if(!Number.isSafeInteger(r?.a) || r.a<0 || (points.length && r.a!==rows[0].a+points.length)
      || !Number.isSafeInteger(r.T) || r.T<previousTime || r.T>=protocol.fullBarsStartAt
      || !Number.isFinite(price) || price<=0)return;
    high=Math.max(high,price); low=Math.min(low,price); previousTime=r.T;
    points.push([r.a,r.T,price]);
  }
  return {inputHash:protocol.inputHash,firstId:rows[0].a,lastId:rows[rows.length-1].a,count:rows.length,
    firstAt:rows[0].T,lastAt:previousTime,high,low,digest:hash(points)};
}

export type ForwardOutcomeResult =
  | { status: 'invalid'; reason: string }
  | { status: 'pending'; reason: 'not_due' | 'source_mismatch' | 'missing_candles'; missingOpenTimes?: number[] }
  | {
    status: 'resolved'; targetAt: number; resolvedAt: number; delayMs: number;
    outcomePrice: number; directionReturnPct: number;
    // Minute OHLC cannot reconstruct extrema during the first partial minute.
    mfePct: number | null; maePct: number | null;
    fullBarsMfePct: number; fullBarsMaePct: number; fullBarsStartAt: number;
    firstPartialMinuteMissing: boolean; candleCount: number; candleHash: string;
    inputHash: string; returnKind: 'direction_price_return_before_costs';
  };

function sourceKey(source: ForwardPriceSource): string {
  if (!source || !['binance', 'okx', 'gate'].includes(source.exchange)
    || !['live', 'testnet'].includes(source.environment) || source.market !== 'linear_perpetual') {
    throw new Error('invalid_source');
  }
  return `${source.exchange}:${source.environment}:${source.market}`;
}
function hash(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

/** Freeze before observing future candles. Rounding is explicit, at most 59,999 ms. */
export function freezeForwardOutcome(input: ForwardOutcomeInput): ForwardOutcomeProtocol {
  const source = sourceKey(input.source);
  if (!input.symbol || input.symbol.trim() !== input.symbol) throw new Error('invalid_symbol');
  if (!Number.isSafeInteger(input.observedAt) || input.observedAt <= 0) throw new Error('invalid_observed_at');
  if (!Number.isFinite(input.entryPrice) || input.entryPrice <= 0) throw new Error('invalid_entry_price');
  if (!['long', 'short'].includes(input.direction)) throw new Error('invalid_direction');
  if (!Number.isInteger(input.horizonMinutes) || input.horizonMinutes < 1 || input.horizonMinutes > 1440) {
    throw new Error('invalid_horizon');
  }
  const requestedTargetAt = input.observedAt + input.horizonMinutes * MINUTE;
  const targetAt = Math.ceil(requestedTargetAt / MINUTE) * MINUTE;
  const fullBarsStartAt = Math.ceil(input.observedAt / MINUTE) * MINUTE;
  if (!Number.isSafeInteger(targetAt)) throw new Error('invalid_target');
  const targetRule = 'first_minute_close_at_or_after_horizon' as const;
  return {
    symbol: input.symbol, source: { ...input.source }, observedAt: input.observedAt,
    entryPrice: input.entryPrice, direction: input.direction, horizonMinutes: input.horizonMinutes,
    version: 1, targetRule, requestedTargetAt, targetAt, fullBarsStartAt,
    inputHash: hash([1, input.symbol, source, input.observedAt, input.entryPrice, input.direction,
      input.horizonMinutes, targetRule, requestedTargetAt, targetAt, fullBarsStartAt]),
  };
}

/** No ticker fallback, interpolation, mutable runtime source selection, or order execution. */
export function settleForwardOutcome(
  protocol: ForwardOutcomeProtocol,
  evidence: { source: ForwardPriceSource; symbol: string; candles: ForwardOutcomeCandle[]; now: number; opening?: OpeningTrades },
): ForwardOutcomeResult {
  let expected: ForwardOutcomeProtocol;
  try {
    expected = freezeForwardOutcome(protocol);
    if (protocol.version !== 1 || protocol.targetRule !== expected.targetRule
      || protocol.inputHash !== expected.inputHash || protocol.targetAt !== expected.targetAt
      || protocol.requestedTargetAt !== expected.requestedTargetAt || protocol.fullBarsStartAt !== expected.fullBarsStartAt) {
      return { status: 'invalid', reason: 'protocol_mismatch' };
    }
    if (sourceKey(evidence.source) !== sourceKey(protocol.source) || evidence.symbol !== protocol.symbol) {
      return { status: 'pending', reason: 'source_mismatch' };
    }
  } catch (error) {
    return { status: 'invalid', reason: error instanceof Error ? error.message : 'invalid_protocol' };
  }
  if (!Number.isSafeInteger(evidence.now) || evidence.now <= 0) return { status: 'invalid', reason: 'invalid_now' };
  if (evidence.now < protocol.targetAt) return { status: 'pending', reason: 'not_due' };
  if (!Array.isArray(evidence.candles)) return { status: 'invalid', reason: 'invalid_candles' };
  const byOpen = new Map<number, ForwardOutcomeCandle>();
  for (const candle of evidence.candles) {
    if (!candle || !Number.isSafeInteger(candle.openAt) || candle.openAt % MINUTE !== 0) {
      return { status: 'invalid', reason: 'invalid_candle_time' };
    }
    // Exclude the first partial minute and any bar closing after the frozen target.
    if (candle.openAt < protocol.fullBarsStartAt || candle.openAt >= protocol.targetAt) continue;
    if (![candle.open, candle.high, candle.low, candle.close].every(n => Number.isFinite(n) && n > 0)
      || candle.high < Math.max(candle.open, candle.close, candle.low)
      || candle.low > Math.min(candle.open, candle.close, candle.high)) {
      return { status: 'invalid', reason: 'invalid_candle_prices' };
    }
    const previous = byOpen.get(candle.openAt);
    if (previous && (previous.open !== candle.open || previous.high !== candle.high
      || previous.low !== candle.low || previous.close !== candle.close)) {
      return { status: 'invalid', reason: 'conflicting_duplicate_candle' };
    }
    byOpen.set(candle.openAt, candle);
  }
  const missingOpenTimes: number[] = [];
  const ordered: ForwardOutcomeCandle[] = [];
  for (let at = protocol.fullBarsStartAt; at < protocol.targetAt; at += MINUTE) {
    const candle = byOpen.get(at);
    if (!candle) missingOpenTimes.push(at);
    else ordered.push(candle);
  }
  if (missingOpenTimes.length) return { status: 'pending', reason: 'missing_candles', missingOpenTimes };
  const outcomePrice = ordered[ordered.length - 1].close;
  const high = Math.max(protocol.entryPrice, ...ordered.map(c => c.high));
  const low = Math.min(protocol.entryPrice, ...ordered.map(c => c.low));
  const short = protocol.direction === 'short';
  const fullBarsMfePct = 100 * (short ? protocol.entryPrice - low : high - protocol.entryPrice) / protocol.entryPrice;
  const fullBarsMaePct = 100 * (short ? protocol.entryPrice - high : low - protocol.entryPrice) / protocol.entryPrice;
  const directionReturnPct = 100 * (outcomePrice - protocol.entryPrice) / protocol.entryPrice * (short ? -1 : 1);
  if (![fullBarsMfePct, fullBarsMaePct, directionReturnPct].every(Number.isFinite)) {
    return { status: 'invalid', reason: 'nonfinite_result' };
  }
  const opening=evidence.opening;
  if(opening && (protocol.source.exchange!=="binance" || opening.inputHash!==protocol.inputHash ||
    ![opening.firstAt,opening.lastAt,opening.count,opening.firstId,opening.lastId].every(Number.isSafeInteger) ||
    opening.firstAt<protocol.observedAt || opening.lastAt>=protocol.fullBarsStartAt || opening.lastAt<opening.firstAt ||
    opening.firstId<0 || opening.count!==opening.lastId-opening.firstId+1 || opening.count<1 || opening.count>=1000 ||
    !Number.isFinite(opening.high) || !Number.isFinite(opening.low) || opening.low<=0 || opening.high<opening.low ||
    !/^[a-f0-9]{64}$/.test(opening.digest)))return {status:"invalid",reason:"invalid_opening_trades"};
  const firstPartialMinuteMissing = protocol.observedAt !== protocol.fullBarsStartAt && !opening;
  const pathHigh=Math.max(high,opening?.high ?? high), pathLow=Math.min(low,opening?.low ?? low);
  const mfe=100*(short ? protocol.entryPrice-pathLow : pathHigh-protocol.entryPrice)/protocol.entryPrice;
  const mae=100*(short ? protocol.entryPrice-pathHigh : pathLow-protocol.entryPrice)/protocol.entryPrice;
  if(!Number.isFinite(mfe) || !Number.isFinite(mae))return {status:"invalid",reason:"nonfinite_result"};
  return {
    status: 'resolved', targetAt: protocol.targetAt, resolvedAt: evidence.now, delayMs: evidence.now - protocol.targetAt,
    outcomePrice, directionReturnPct,
    mfePct: firstPartialMinuteMissing ? null : mfe,
    maePct: firstPartialMinuteMissing ? null : mae,
    fullBarsMfePct, fullBarsMaePct, fullBarsStartAt: protocol.fullBarsStartAt, firstPartialMinuteMissing,
    candleCount: ordered.length,
    candleHash: hash([...ordered.map(c => [c.openAt, c.open, c.high, c.low, c.close]),
      ...(opening ? [[opening.digest,opening.firstId,opening.lastId,opening.count,opening.firstAt,opening.lastAt,opening.high,opening.low]] : [])]),
    inputHash: protocol.inputHash, returnKind: 'direction_price_return_before_costs',
  };
}
