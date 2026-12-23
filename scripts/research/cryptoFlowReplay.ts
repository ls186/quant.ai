/** Pure offline hypotheses for a 15-minute signal. No order or exchange integration. */
import assert from 'node:assert/strict';

type Side = 'long' | 'short';

export function assessFlow(rows: readonly (readonly number[])[], closeTime: number) {
  assert.equal(rows.length, 15);
  assert(Number.isSafeInteger(closeTime) && closeTime % 900000 === 0);
  for (const [index, row] of rows.entries()) {
    const [time, open, high, low, close, volume, buy, count] = row;
    assert.equal(time, closeTime - (15 - index) * 60000, 'Expected consecutive closed minutes');
    assert(row.length === 8 && row.every(Number.isFinite));
    assert(low > 0 && low <= Math.min(open, close) && Math.max(open, close) <= high);
    assert(volume >= 0 && buy >= 0 && buy <= volume && Number.isInteger(count) && count >= 0);
  }
  const last = rows[14][4];
  const high = Math.max(...rows.map(r => r[2])), low = Math.min(...rows.map(r => r[3]));
  function window(n: number) {
    const tail = rows.slice(-n);
    const volume = tail.reduce((a, r) => a + r[5], 0);
    const buy = tail.reduce((a, r) => a + r[6], 0);
    const share = volume > 0 ? buy / volume : 0.5;
    const move = (last / tail[0][1] - 1) * 10000;
    const direction = share >= 0.6 && move > 0 ? 1 : share <= 0.4 && move < 0 ? -1 : 0;
    return { share, move, direction };
  }
  return {
    location: high === low ? 0.5 : (last - low) / (high - low),
    recovery: high === low ? 0 : (last - rows[10][1]) / (high - low),
    meanRangeBps: rows.reduce((s, b) => s + (b[2] - b[3]) / b[1] * 10000, 0) / rows.length,
    lastFive: window(5),
    lastThree: window(3),
  };
}

/** Compare simultaneous candidates on the same completed 15-minute window. */
export function recoveryScore(flow: ReturnType<typeof assessFlow>, side: Side) {
  return (side === 'long' ? 1 : -1) * (flow.recovery - (2 * flow.lastFive.share - 1));
}

export function volatilityOffset(meanRangeBps: number, coefficient: number) {
  assert(Number.isFinite(meanRangeBps) && meanRangeBps >= 0);
  assert(Number.isFinite(coefficient) && coefficient > 0);
  return Math.max(2, Math.min(10, Math.round(meanRangeBps * coefficient)));
}

export function flowDecision(flow: ReturnType<typeof assessFlow>, original: Side, allowSwitch: boolean) {
  const { location, lastFive, lastThree } = flow;
  const side: Side = allowSwitch && lastFive.direction === 1 && location >= 0.75 ? 'long'
    : allowSwitch && lastFive.direction === -1 && location <= 0.25 ? 'short' : original;
  const alignment = (side === 'long' ? 1 : -1) * lastThree.direction;
  return { side, offset: alignment < 0 ? 8 : alignment > 0 ? 2 : 4 };
}

type Trigger = {
  side: Side; target: number; tick: number; qty: number; entryAt: number;
  entryStep: 1000 | 60000; at: number; expiry: number; arrival: number;
  high: number; low: number; volume: number; strict?: boolean;
};

/** Only called after the original TP fires and all protective exits have been checked. */
export function passiveTarget(x: Trigger): { action: 'original' | 'fallback' } | { action: 'maker'; price: number } {
  if (![x.target, x.tick, x.qty, x.arrival, x.high, x.low].every(n => Number.isFinite(n) && n > 0) ||
    x.high < x.low || ![x.at, x.expiry, x.entryAt].every(Number.isSafeInteger) ||
    x.at < x.entryAt + 2 * x.entryStep || x.at >= x.expiry - 180000) return { action: 'original' };
  const dir = x.side === 'long' ? 1 : -1;
  const ratio = x.target / x.tick;
  const price = Number(((dir === 1 ? Math.ceil(ratio - 1e-8) : Math.floor(ratio + 1e-8)) * x.tick).toPrecision(12));
  if (dir * (price - x.arrival) <= 0) return { action: 'original' };
  const depth = dir === 1 ? x.high - price : price - x.low;
  const minDepth = x.strict ? Math.max(x.tick, price * 0.0005) : x.tick;
  if (depth < minDepth - x.tick * 1e-6 || !Number.isFinite(x.volume) || x.volume < x.qty * (x.strict ? 3 : 1))
    return { action: 'fallback' };
  return { action: 'maker', price };
}
