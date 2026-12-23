import assert from 'node:assert/strict';
import { timeoutQuote, timeoutCross } from '../../scripts/research/passiveTimeoutReplay';

const start = Date.UTC(2026, 10, 1);
const args = {
  side: 'long' as const, previousClose: 100, previousVolume: 1, tick: 0.01, qty: 2,
  arrivalPrice: 100.02, arrivalMs: start + 1000, expiry: start + 180000,
  target: 101, intervalMs: 1000 as const, offsetBps: 5,
};
const q = timeoutQuote(args);
assert.ok(q);
assert.equal(q.limit, 100.05);
assert.equal(q.earliestMs, start + 2000);
const trade = { time: start + 2000, high: 100.06, low: 100, volume: 2, stopHit: false };
assert.equal(timeoutCross(q, trade), true);
for (const field of [
  { time: start + 1000 }, { time: args.expiry }, { volume: 1.99 }, { high: 100.05 },
  { high: NaN }, { volume: 0 }, { stopHit: true },
]) assert.equal(timeoutCross(q, { ...trade, ...field }), false);
for (const field of [
  { arrivalPrice: 100.06 }, { target: 100.04 }, { tick: NaN }, { previousVolume: 0 },
  { arrivalMs: start - 1 }, { arrivalMs: args.expiry }, { qty: 0 }, { arrivalPrice: NaN },
]) assert.equal(timeoutQuote({ ...args, ...field }), null);
const short = timeoutQuote({
  ...args, side: 'short', target: 99, previousClose: 99.999, arrivalPrice: 100,
  arrivalMs: start, intervalMs: 60000,
});
assert.ok(short);
assert.equal(short.limit, 99.94);
assert.equal(short.earliestMs, start + 60000);
assert.equal(timeoutCross(short, { ...trade, time: start + 60000, low: 99.93 }), true);
assert.equal(timeoutCross(short, { ...trade, time: start + 60000, low: 99.94 }), false);
assert.equal(timeoutCross(q, trade, true), false);
assert.equal(timeoutCross(q, { ...trade, high: 100.11, volume: 6 }, true), true);
console.log('passiveTimeoutReplay passed');
