import assert from 'node:assert/strict';
import { quoteShock } from '../../scripts/research/bookEntryReplay';
import { bookDecision, absorptionDecision, visibleFlow, crossedAt } from '../../scripts/research/bookEntryReplay';

const t = 100_000;
const book = (ms: number, b = 45, a = 55) => [ms, 1, 1, a, b, 2, 2, b, a];
const pair = [book(t - 32_000), book(t - 2_000)];
const opt = { turn: true, quote: true, alternateAllowed: true };
const test = (rows: number[][]) => bookDecision(rows, t, 'long', opt);
const flip = test(pair);
assert.equal(test([book(38_000), ...pair]).state, 'missing');
assert.equal(flip.side, 'short');
assert.equal(flip.offset, 3);
assert.equal(flip.snapshotMs, t - 2000);
assert.deepEqual(test([...pair, book(t - 1, 90, 10), book(t + 10)]), flip);
assert.equal(bookDecision(pair, t, 'short', opt).side, 'short');
assert.equal(bookDecision(pair, t, 'short', opt).offset, 3);
assert.equal(bookDecision(pair, t, 'long', {...opt, quote: false}).offset, 5);
for (const o of [{ turn: false }, { alternateAllowed: false }]) {
  const r = bookDecision(pair, t, 'long', { ...opt, ...o });
  assert.equal(r.side, 'long');
  assert.equal(r.offset, 7);
}
assert.equal(bookDecision(pair, t, 'long', { ...opt, near: true }).side, 'long');
assert.equal(bookDecision(pair, t, 'long', { ...opt, lagMs: 15_000 }).state, 'missing');
assert.throws(() => bookDecision(pair, t, 'short', { ...opt, lagMs: 0 }));
for (const bad of [[], [pair[1]], [book(10_000), book(54_999)], [book(1_000), pair[1]],
  [pair[1], pair[1]], [pair[1], pair[0]], [pair[0], book(98_000, 0)], [pair[0], book(98_000, NaN)]]) {
  const r = test(bad);
  assert.equal(r.state, 'missing');
  assert.equal(r.side, 'long');
  assert.equal(r.offset, 5);
}
assert.equal(test([book(10_000), book(55_000)]).side, 'short');
assert.equal(test([book(68_000, 90, 10), book(98_000)]).offset, 5);
assert.equal(test([book(68_000, 46, 54), book(98_000)]).state, 'mixed');

const prints: [number, number, number, boolean][] = [
  [82_999, 150, 100, false], [83_000, 100, 3, true], [97_999, 101, 2, false],
  [98_000, 99, 50, true], [100_000, 120, 50, false],
];
const flow = visibleFlow(prints, t);
assert.deepEqual(flow, { buyShare: 0.4, moveBps: (101/100-1)*10000 });
assert.equal(visibleFlow(prints.slice(3), t), null);
const absorbed = absorptionDecision('long', 'mixed', flow, true);
assert.equal(absorbed.offset, 3);
assert.equal(absorptionDecision('long', 'missing', flow, true).offset, 5);
assert.equal(absorptionDecision('long', 'adverse', flow, true).offset, 5);
const loss = { buyShare: 0.6, moveBps: 5 };
assert.equal(absorptionDecision('short', 'adverse', loss, true).side, 'long');
assert.equal(absorptionDecision('short', 'adverse', loss, false).side, 'short');
assert.equal(absorptionDecision('short', 'mixed', loss, true).side, 'short');
assert.equal(absorptionDecision('short', 'adverse', null, true).offset, 5);
const bucket: typeof prints = [[100, 100, 3, true], [200, 101, 2, false],
  [500, 99, 50, true], [501, 120, 50, false]];
assert.equal(crossedAt(bucket, 'long', 101, 1, 3), 100);
assert.equal(crossedAt(bucket, 'long', 101, 1, 4), 500);
assert.equal(crossedAt(bucket, 'short', 101, 1, 51), null);
assert.equal(crossedAt(bucket, 'short', 101, 1, 50), 501);
const burst: typeof prints = [[94_000, 100.1, 7, true], [98_999, 100.02, 3, false]];
assert.equal(quoteShock(burst, t, 'long', 100), true);
assert.equal(quoteShock([...burst, [99_000, 150, 1000, false]], t, 'long', 100), true);
assert.equal(quoteShock(burst, t + 1, 'long', 100), false);
assert.equal(quoteShock(burst, t, 'long', 99), false);
assert.equal(quoteShock(burst, t, 'short', 100.03), false);
assert.equal(quoteShock([[94_000, 99.9, 7, false], [98_999, 99.99, 3, true]], t, 'short', 100), true);
