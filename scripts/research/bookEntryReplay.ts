/** Offline only. Input is a validated Binance bookDepth window, oldest first.
 * Each row is [ms, bidQty, askQty, bidNotional, askNotional] with the last
 * four fields repeated for 1% after 0.2%. No depth band represents queue rank.
 */
type Side = 'long' | 'short';
type Options = {
  turn: boolean;
  quote: boolean;
  alternateAllowed: boolean;
  near?: boolean;
  lagMs?: number;
};

export function bookDecision(rows: readonly (readonly number[])[], at: number, original: Side, options: Options) {
  const lag = options.lagMs ?? 2000;
  if (!Number.isSafeInteger(at) || !Number.isSafeInteger(lag) || lag < 2000) {
    throw new RangeError('Invalid snapshot cutoff');
  }
  const missing = { side: original, offset: 5, state: 'missing' as const, snapshotMs: null,
    previousMs: null, imbalance: null, previous: null };
  let a: readonly number[] | undefined, b: readonly number[] | undefined, c: readonly number[] | undefined;
  for (const row of rows) {
    if (row[0] > at - lag) continue;
    if (!Number.isSafeInteger(row[0]) || (c && row[0] <= c[0])) return missing;
    a = b;
    b = c;
    c = row;
  }
  if (!b || !c || at - c[0] > 45_000 || c[0] - b[0] < 15_000 || c[0] - b[0] > 45_000) return missing;
  const k = options.near ? 3 : 7;
  for (const i of [k, k + 1]) {
    for (const row of [b, c]) {
      if (![row[i - 2], row[i]].every(x => Number.isFinite(x) && x > 0)) return missing;
    }
    // A frozen side in consecutive archive snapshots cannot confirm persistent pressure.
    if (a && a[i] === b[i] && b[i] === c[i] && a[i - 2] === b[i - 2] && b[i - 2] === c[i - 2]) return missing;
  }
  const imbalanceOf = (r: readonly number[]) => (r[k] - r[k + 1]) / (r[k] + r[k + 1]);
  const previous = imbalanceOf(b), imbalance = imbalanceOf(c);
  const direction = original === 'long' ? 1 : -1;
  const x = previous * direction, y = imbalance * direction;
  const state = Math.max(x, y) <= -0.1 ? 'adverse' : Math.min(x, y) >= 0.1 ? 'support' : 'mixed';
  const flip = options.turn && options.alternateAllowed && state === 'adverse';
  const side: Side = flip ? (original === 'long' ? 'short' : 'long') : original;
  const offset = !options.quote || state === 'mixed' ? 5 : flip || state === 'support' ? 3 : 7;
  return { side, state, offset, snapshotMs: c[0], previousMs: b[0], imbalance, previous };
}

type Print = readonly [timeMs: number, price: number, volume: number, buyerMaker: boolean];
type Flow = { buyShare: number; moveBps: number };

/** Use only completed prints with a two second observation lag. */
export function visibleFlow(prints: readonly Print[], at: number): Flow | null {
  let first = 0, last = 0, total = 0, buys = 0, n = 0;
  for (const [ms, price, volume, seller] of prints) {
    if (ms < at - 17_000 || ms >= at - 2000) continue;
    if (!(price > 0 && volume > 0 && Number.isFinite(price + volume))) return null;
    if (!n++) first = price;
    last = price;
    total += volume;
    if (!seller) buys += volume;
  }
  return n >= 2 ? { buyShare: buys / total, moveBps: (last / first - 1) * 10000 } : null;
}

/** Test for price resilience under opposing aggressive volume, independent of passive size. */
export function absorptionDecision(original: Side, state: string, flow: Flow | null, alternateAllowed: boolean) {
  const fallback = { side: original, offset: 5 };
  if (!flow || state === 'missing' || !Number.isFinite(flow.moveBps) ||
    !(flow.buyShare >= 0 && flow.buyShare <= 1)) return fallback;
  const long = original === 'long';
  if (long ? flow.buyShare > 0.4 : flow.buyShare < 0.6) return fallback;
  const change = flow.moveBps * (long ? 1 : -1);
  if (change >= 0 && state !== 'adverse') return { side: original, offset: 3 };
  if (change <= -5 && state === 'adverse' && alternateAllowed) {
    const side: Side = long ? 'short' : 'long';
    return { side, offset: 5 };
  }
  return fallback;
}

/** Earliest through-price volume in a single execution bucket. No credit for touches. */
export function crossedAt(prints: readonly Print[], side: Side, limit: number, distance: number, qty: number) {
  const long = side === 'long';
  let cumulative = 0;
  for (const [ms, price, volume, seller] of prints) {
    if (seller !== long || (long ? limit - price : price - limit) < distance * (1 - 1e-8)) continue;
    cumulative += volume;
    if (cumulative >= qty * (1 - 1e-10)) return ms;
  }
  return null;
}

/** A single reprice request can be triggered before a fill. The caller keeps the
 * existing order live until the simulated cancellation is acknowledged. */
export function quoteShock(prints: readonly Print[], at: number, side: Side, limit: number) {
  const long = side === 'long';
  let first = 0, last = 0, total = 0, opposing = 0, count = 0;
  for (const [ms, price, qty, seller] of prints) {
    if (ms < at - 6000 || ms >= at - 1000) continue;
    if (!(price > 0 && qty > 0 && Number.isFinite(price + qty))) return false;
    if (!count++) first = price;
    last = price;
    total += qty;
    if (long === seller) opposing += qty;
  }
  if (count < 2 || opposing < 0.7 * total) return false;
  const d = long ? 1 : -1;
  const gap = d * (last / limit - 1) * 10000;
  return gap >= 0 && gap <= 4 && d * (last / first - 1) * 10000 <= -2;
}
