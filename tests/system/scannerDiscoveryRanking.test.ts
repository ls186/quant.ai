import assert from "node:assert/strict";
import { discoveryInteger, selectDiscoveryCandidates } from "../../src/scanner/dataAcquisition/discoveryRanking";

const now = 1800000000000;
const candidate = (symbol: string, volume24h: number, priceChange24h: number) => ({
  snapshot: { symbol: `${symbol}_USDT` }, metrics: { volume24h, priceChange24h },
});
const rows = [
  candidate("NEW", 10, 1),
  candidate("VOLUME", 1000, 0),
  candidate("UP", 100, 20),
  candidate("DOWN", 100, -30),
  candidate("OLD", 20, 2),
  candidate("USDC", 500000, 0.01), // stablecoin must be excluded in discovery
];
const dates = new Map([["NEW", now - 86400000], ["OLD", now - 90 * 86400000]]);
const options = { now, limit: 4, topN: 2, newTopN: 2, newDays: 30 };
const selected = selectDiscoveryCandidates(rows, dates, options);
// Liquidity-first weighted cycle covers all 4 sources in first 4 slots: volume -> gainers -> losers -> new_listing
assert.deepEqual(selected.map(c => c.snapshot.symbol), ["VOLUME_USDT", "UP_USDT", "DOWN_USDT", "NEW_USDT"]);
assert(selected[0].discoverySources.includes("volume"));
assert(selected[1].discoverySources.includes("gainers"));
assert(selected[2].discoverySources.includes("losers"));
assert.deepEqual(selected[3].discoverySources, ["new_listing"]);
assert(!selected.some(c => c.snapshot.symbol === "USDC_USDT"), "Stablecoin pairs must be excluded from discovery");

// Liquidity-first 50/20/20/10 distribution on a 20-slot pool & volume-sorted new listings
const bigRows = [
  ...Array.from({ length: 15 }, (_, i) => candidate(`VOL${i}`, 100_000 - i * 1000, 0)),
  ...Array.from({ length: 10 }, (_, i) => candidate(`GAIN${i}`, 500 + i, 30 - i)),
  ...Array.from({ length: 10 }, (_, i) => candidate(`LOSS${i}`, 500 + i, -(30 - i))),
  candidate("NEWTHIN", 50, 1),
  candidate("NEWLIQ", 900, 1),
];
const bigDates = new Map([["NEWTHIN", now - 3600_000], ["NEWLIQ", now - 86400_000]]);
const bigSelected = selectDiscoveryCandidates(bigRows, bigDates, {
  now, limit: 20, topN: 20, volumeTopN: 20, gainersTopN: 20, losersTopN: 20, newTopN: 10, newDays: 30,
});
assert.equal(bigSelected.length, 20);
const volCount = bigSelected.filter(c => c.snapshot.symbol.startsWith("VOL")).length;
assert(volCount >= 10, `Volume list should hold >=50% of 20-slot pool, got ${volCount}`);
const newPickIdx = bigSelected.findIndex(c => c.snapshot.symbol === "NEWLIQ_USDT");
const thinPickIdx = bigSelected.findIndex(c => c.snapshot.symbol === "NEWTHIN_USDT");
assert(newPickIdx >= 0 && (thinPickIdx < 0 || newPickIdx < thinPickIdx), "Higher-volume new listing must rank ahead of thin new listing");

// Deduplication, caps, missing/future/old listings, invalid data & config
assert.equal(selectDiscoveryCandidates([...rows, rows[0]], dates, options).length, 4);
assert.equal(selectDiscoveryCandidates(rows, dates, { ...options, limit: 0 }).length, 0);
assert.deepEqual(selectDiscoveryCandidates(rows, dates, { ...options, topN: 0, newTopN: 0 }), []);
assert.deepEqual(selectDiscoveryCandidates(rows, new Map([["NEW", now + 1000]]), { ...options, topN: 0 }), []);
assert.deepEqual(selectDiscoveryCandidates(rows, new Map(), { ...options, topN: 0 }), []);
assert.deepEqual(selectDiscoveryCandidates([candidate("BAD", NaN, 1), candidate("BAD2", 100, Infinity)], dates, options), []);
assert.equal(discoveryInteger("bad", 20, 100), 20);
assert.equal(discoveryInteger("-1", 20, 100), 20);
assert.equal(discoveryInteger("100000", 20, 100), 100);
assert.equal(discoveryInteger("0", 20, 100), 0);
console.log("PASS discovery rankings: liquidity-first 50/20/20/10 weighting, volume-sorted new listings, stablecoin exclusion, dedup & bounds");
