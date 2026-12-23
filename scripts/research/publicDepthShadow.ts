/** Offline, read-only arithmetic for public partial depth and aggregate trade data.
 * No engine dependencies, networking, signing, order routing or account state. */
export type PublicLevel = readonly [price: number, quantity: number];
export type ShadowSide = "buy" | "sell";
export interface PublicDepth {
  readonly time: number;
  readonly bids: readonly PublicLevel[];
  readonly asks: readonly PublicLevel[];
}
export interface PublicPrint {
  readonly time: number;
  readonly id: number;
  readonly price: number;
  /** Excludes RPI trades. Missing normal quantity must never be inferred from a total. */
  readonly normalQty: number | null;
  readonly buyerIsMaker: boolean;
}

function positive(n: number) { return Number.isFinite(n) && n > 0; }
function validSide(side: string) { return side === "buy" || side === "sell"; }
function ordered(levels: readonly PublicLevel[], direction: number) {
  return levels.length > 0 && levels.every(([p, q], i) =>
    positive(p) && positive(q) && (i === 0 || direction * (p - levels[i - 1][0]) > 0));
}

export function usableBook(b: PublicDepth | undefined, at: number, maxAgeMs: number): b is PublicDepth {
  return !!b && Number.isSafeInteger(at) && Number.isSafeInteger(b.time) &&
    Number.isSafeInteger(maxAgeMs) && maxAgeMs >= 0 && b.time <= at && at - b.time <= maxAgeMs &&
    ordered(b.bids, -1) && ordered(b.asks, 1) && b.bids[0][0] < b.asks[0][0];
}

/** Simulate consuming only visible levels. Reject insufficient depth rather than extrapolating. */
export function sweepVisible(book: PublicDepth, side: ShadowSide, qty: number) {
  if (!validSide(side) || !positive(qty) || !usableBook(book, book.time, 0)) return null;
  const stack = side === "buy" ? book.asks : book.bids;
  const mid = (book.bids[0][0] + book.asks[0][0]) / 2;
  const sign = side === "buy" ? 1 : -1;
  let notional = 0, used = 0, left = qty;
  for (const [px, size] of stack) {
    const take = Math.min(left, size);
    notional += px * take;
    left -= take;
    used++;
    if (left <= qty * 1e-12) break;
  }
  if (left > qty * 1e-12) return null;
  const vwap = notional / qty;
  return { vwap, mid, levels: used, top: stack[0][0],
    topNotional: stack[0][0] * stack[0][1],
    fromTopBps: Math.max(0, sign * (vwap - stack[0][0]) / mid * 10000),
    fromMidBps: sign * (vwap - mid) / mid * 10000 };
}

export function outwardLimit(side: ShadowSide, reference: number, tick: number, offsetBps: number) {
  if (!validSide(side) || !positive(reference) || !positive(tick) ||
      !Number.isFinite(offsetBps) || offsetBps < 0 || offsetBps >= 10000) return null;
  const buy = side === "buy";
  const units = reference * (1 + (buy ? -1 : 1) * offsetBps / 10000) / tick;
  const value = (buy ? Math.floor(units + 1e-8) : Math.ceil(units - 1e-8)) * tick;
  return positive(value) ? Number(value.toPrecision(12)) : null;
}

export interface PassiveShadow {
  readonly side: ShadowSide;
  readonly limit: number;
  readonly qty: number;
  readonly tick: number;
  readonly arrival: number;
  readonly expiry: number;
  readonly skipMs: number;
  readonly maxAgeMs: number;
}

/** A through-print is evidence of a possible fill. A separate, at-limit FIFO
 * sensitivity counts same-price normal volume only against the visible queue.
 * Neither models hidden orders, cancellation priority, or matching guarantees. */
export function probePassive(order: PassiveShadow, arrivalBook: PublicDepth | undefined,
  prints: readonly PublicPrint[]) {
  const { side, limit, qty, tick, arrival, expiry, skipMs, maxAgeMs } = order;
  if (!validSide(side) || !positive(limit) || !positive(qty) || !positive(tick) ||
      Math.abs(limit / tick - Math.round(limit / tick)) > 1e-6 ||
      !Number.isSafeInteger(arrival) || !Number.isSafeInteger(expiry) ||
      !Number.isSafeInteger(skipMs) || skipMs < 0 || arrival + skipMs >= expiry)
    return { status: "invalid" } as const;
  if (!usableBook(arrivalBook, arrival, maxAgeMs)) return { status: "no_book" } as const;
  const buy = side === "buy", sign = buy ? 1 : -1;
  if (buy ? limit >= arrivalBook.asks[0][0] : limit <= arrivalBook.bids[0][0])
    return { status: "marketable" } as const;
  const same = buy ? arrivalBook.bids : arrivalBook.asks;
  const visible = sign * (limit - same[same.length - 1][0]) >= -tick * 1e-6;
  const ahead = visible ? same.find(([px]) => Math.abs(px - limit) <= tick * 1e-6)?.[1] ?? 0 : null;
  let touch: number | null = null, through: number | null = null, stress: number | null = null;
  let fifo: number | null = null, atLimit = 0, priorTime = -Infinity, priorId = -Infinity;
  for (const x of prints) {
    if (!Number.isSafeInteger(x.time) || !Number.isSafeInteger(x.id) ||
        x.time < priorTime || x.id <= priorId) return { status: "invalid_tape" } as const;
    priorTime = x.time;
    priorId = x.id;
    if (x.time < arrival + skipMs || x.time >= expiry ||
        x.buyerIsMaker !== buy || !positive(x.price) || x.normalQty == null || !positive(x.normalQty)) continue;
    const depth = sign * (limit - x.price), eps = tick * 1e-6;
    if (depth < -eps) continue;
    touch ??= x.time;
    if (Math.abs(depth) <= eps && ahead !== null) {
      atLimit += x.normalQty;
      if (atLimit >= ahead + qty) fifo ??= x.time;
    }
    if (depth >= tick - eps && x.normalQty >= qty) through ??= x.time;
    if (depth >= Math.max(tick, limit * 0.0005) - eps && x.normalQty >= qty * 3) stress ??= x.time;
  }
  return { status: "observed", ahead, touch, fifo, through, stress } as const;
}

/** Positive means the passive trade was favorable versus the later midpoint. */
export function markoutBps(side: ShadowSide, limit: number, book: PublicDepth | undefined,
  at: number, maxAgeMs: number) {
  if (!validSide(side) || !positive(limit) || !usableBook(book, at, maxAgeMs)) return null;
  const mid = (book.bids[0][0] + book.asks[0][0]) / 2;
  return (side === "buy" ? 1 : -1) * (mid - limit) / limit * 10000;
}
