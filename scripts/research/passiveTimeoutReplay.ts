/** Offline price-path experiment. All times are UTC milliseconds. No exchange calls. */
type QuoteInput = {
  side: 'long' | 'short';
  qty: number;
  previousClose: number;
  previousVolume: number;
  tick: number;
  arrivalPrice: number;
  arrivalMs: number;
  expiry: number;
  target: number;
  intervalMs: 1000 | 60000;
  offsetBps: number;
};

type Quote = Pick<QuoteInput, 'qty' | 'expiry' | 'tick' | 'side' | 'intervalMs'> & {
  limit: number;
  earliestMs: number;
};

export function timeoutQuote(input: QuoteInput): Quote | null {
  const { side, qty, previousClose, previousVolume, tick, arrivalPrice, arrivalMs, expiry, target,
    intervalMs, offsetBps } = input;
  if (![qty, previousClose, previousVolume, tick, arrivalPrice, target, offsetBps].every(
    v => Number.isFinite(v) && v > 0)) return null;
  if (!Number.isSafeInteger(arrivalMs) || !Number.isSafeInteger(expiry) ||
    arrivalMs < expiry - 180000 || arrivalMs >= expiry) return null;
  const direction = side === 'long' ? 1 : -1;
  const ticks = previousClose * (1 + direction * offsetBps / 10000) / tick;
  const units = side === 'long' ? Math.ceil(ticks - 1e-8) : Math.floor(ticks + 1e-8);
  const limit = Number((units * tick).toPrecision(12));
  // Reject stale or marketable quotes. Never replace a closer protective target.
  if (!Number.isFinite(limit) || limit <= 0 ||
    direction * (limit - arrivalPrice) <= 0 || direction * (target - limit) <= 0) return null;
  const earliestMs = (Math.floor(arrivalMs / intervalMs) + 1) * intervalMs;
  if (earliestMs >= expiry) return null;
  return { side, qty, tick, limit, earliestMs, expiry, intervalMs };
}

type TradeBar = { time: number; high: number; low: number; volume: number; stopHit: boolean };

export function timeoutCross(q: Quote, bar: TradeBar, stress = false): boolean {
  if (!Number.isSafeInteger(bar.time) || bar.time % q.intervalMs || bar.time < q.earliestMs ||
    bar.time + q.intervalMs > q.expiry || bar.stopHit) return false;
  if (![bar.high, bar.low, bar.volume].every(Number.isFinite) ||
    bar.low <= 0 || bar.low > bar.high || bar.volume < q.qty * (stress ? 3 : 1)) return false;
  const through = q.side === 'long' ? bar.high - q.limit : q.limit - bar.low;
  const required = stress ? Math.max(q.tick, q.limit * 5 / 10000) : q.tick;
  return through >= required - q.tick * 1e-6;
}
