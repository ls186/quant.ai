import assert from "node:assert/strict";
import test from "node:test";
import { markoutBps, outwardLimit, probePassive, sweepVisible, usableBook, type PassiveShadow,
  type PublicDepth, type PublicPrint } from "../../scripts/research/publicDepthShadow";

const book: PublicDepth = { time: 1000, bids: [[99, 2], [98, 4]], asks: [[101, 2], [102, 3]] };
const order: PassiveShadow = { side: "buy", limit: 99, qty: 1, tick: 1, arrival: 1100,
  expiry: 2100, skipMs: 100, maxAgeMs: 100 };
const print = (time: number, price: number, normalQty: number | null = 1, buyerIsMaker = true):
  PublicPrint => ({ time, id: time, price, normalQty, buyerIsMaker });

test("stale, future, locked, crossed and unordered books are unusable", () => {
  assert(usableBook(book, 1100, 100));
  assert.equal(usableBook(book, 1101, 100), false);
  assert.equal(usableBook(book, 999, 100), false);
  for (const bids of [[[101, 1]], [[102, 1]], [[99, 1], [100, 1]], [[99, 0]], []] as [number, number][][])
    assert(!usableBook({ ...book, bids }, 1000, 0));
  assert.equal(probePassive(order, undefined, []).status, "no_book");
});

test("market sweeps account only for visible size and preserve side", () => {
  const buy = sweepVisible(book, "buy", 4);
  const sell = sweepVisible(book, "sell", 4);
  assert(buy && sell);
  assert.equal(buy.vwap, 101.5);
  assert.equal(sell.vwap, 98.5);
  for (const result of [buy, sell]) {
    assert.equal(result.levels, 2);
    assert.equal(result.fromTopBps, 50);
    assert.equal(result.fromMidBps, 150);
  }
  assert.equal(sweepVisible(book, "buy", 5.01), null);
  assert.equal(sweepVisible(book, "buy", NaN), null);
});

test("outward tick rounding and arrival-only post-only rejection", () => {
  assert.equal(outwardLimit("buy", 100, .1, 5), 99.9);
  assert.equal(outwardLimit("sell", 100, .1, 5), 100.1);
  assert.equal(outwardLimit("sell", 100, .1, 0), 100);
  assert.equal(outwardLimit("buy", 100, 0, 5), null);
  assert.equal(probePassive({ ...order, limit: 99.5 }, book, []).status, "invalid");
  assert.equal(probePassive({ ...order, limit: 101 }, book, []).status, "marketable");
  assert.equal(probePassive({ ...order, side: "sell" }, book, []).status, "marketable");
});

test("same-price FIFO is separate from crossing and needs visible queue plus own quantity", () => {
  const result = probePassive(order, book, [print(1200, 99, 2), print(1300, 99, 1)]);
  assert(result.status === "observed");
  assert.equal(result.ahead, 2);
  assert.equal(result.touch, 1200);
  assert.equal(result.fifo, 1300);
  assert.equal(result.through, null);
  const unknown = probePassive({ ...order, limit: 97 }, book, [print(1200, 97, 99)]);
  assert(unknown.status === "observed");
  assert.equal(unknown.ahead, null);
  assert.equal(unknown.fifo, null);
});

test("exclude arrival interval, expiry boundary, wrong side, insufficient and missing normal size", () => {
  const result = probePassive(order, book, [print(1199, 98, 5), print(1200, 98, 2, false),
    print(1300, 98, null), print(1400, 98, 0), print(1500, 98, .5), print(2100, 98, 3)]);
  assert(result.status === "observed");
  assert.equal(result.through, null);
  assert.equal(result.touch, 1500);
  assert.equal(probePassive(order, book, [print(1200, 98), print(1200, 98)]).status, "invalid_tape");
});

test("sell requires a buyer aggressor, stress needs three times observed quantity", () => {
  const result = probePassive({ ...order, limit: 101, side: "sell" }, book, [
    print(1200, 102, 10), print(1300, 102, 1, false), print(1400, 103, 3, false)]);
  assert(result.status === "observed");
  assert.equal(result.through, 1300);
  assert.equal(result.stress, 1400);
  const narrow = probePassive({ ...order, tick: .001 }, book, [print(1200, 98.999, 8)]);
  assert(narrow.status === "observed");
  assert.equal(narrow.through, 1200);
  assert.equal(narrow.stress, null);
});

test("markout is signed against the passive execution and omits future quotes", () => {
  assert.equal(markoutBps("sell", 101, book, 1100, 100), 1 / 101 * 10000);
  assert.equal(markoutBps("buy", 101, book, 1100, 100), -1 / 101 * 10000);
  assert.equal(markoutBps("buy", 101, book, 999, 100), null);
});
