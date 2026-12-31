import assert from "node:assert/strict";
import { createMarketBoardRoutes } from "../../src/api/marketBoardRoutes";
import { evaluateDirectedPair, getMarketBoardSnapshot, previewBoardPreset } from "../../src/services/marketBoards/boardEngine";
import { buildDirectedUniverse, canReuseRanking, selectDirectedUniverse } from "../../src/services/marketBoards/crossRanking";
import { BoardBusyError, rankInWorker } from "../../src/services/marketBoards/rankingWorkerClient";
import { evaluateCuratedCrossCandidate } from "../../src/services/marketBoards/curatedEngine";
import { computeBoardPortfolioQuant } from "../../src/services/marketBoards/portfolioAnalyzer";
import { clearSelectionStore, buildInstrumentRef, lookupSelection, promoteSelection, registerCrossRowSelection,
	registerSingleRowSelection } from "../../src/services/marketBoards/selectionStore";
import { setMarketBoardTestOverrides } from "../../src/services/marketBoards/publicFeeds";
import type { MarketBoardExchange, MarketBoardRow } from "../../src/services/marketBoards/types";

const clock = Date.now;
const now = clock();
const cross = { scope: "cross", board: "cross_spread", viewMode: "curated", limit: 30 } as const;
const single = { scope: "binance", board: "volume", excludeStablecoins: false } as const;
const venues = ["binance", "okx", "gate"] as const;
function required<T>(value: T | undefined | null): T {
	assert.ok(value != null, "expected a result in the board fixture");
	return value;
}

function holdingsDb(symbol?: string) {
	const rows = symbol ? [{ symbol, quantity: 1, side: "long", length: 3 }] : [];
	return { execute: async () => ({
		columns: ["symbol", "quantity", "side"], columnTypes: ["TEXT", "REAL", "TEXT"],
		rows, rowsAffected: 0, lastInsertRowid: undefined, toJSON: () => ({ rows }),
	}) };
}

function quote(exchange: MarketBoardExchange, symbol = "BTC", patch: Partial<MarketBoardRow> = {}): MarketBoardRow {
	const price = { binance: 102, okx: 100, gate: 99 }[exchange];
	const fundingRate = { binance: -0.0005, okx: 0.0005, gate: 0.0001 }[exchange];
	const contract = symbol + { binance: "USDT", okx: "-USDT-SWAP", gate: "_USDT" }[exchange];
	return {
		symbol, contract, exchange, assetClass: "crypto_perp", price, bid: price - 0.01, ask: price + 0.01,
		instrumentRef: buildInstrumentRef({ venue: exchange, assetClass: "crypto_perp",
			nativeInstrumentId: contract, underlyingId: symbol }),
		spreadBps: 2, quoteVolume24h: 100_000_000, quoteVolumeIsEstimate: false,
		bookAt: now, observedAt: now, fundingAt: now, nextFundingTimeMs: now + 3_600_000,
		fundingRate, fundingIntervalHours: 8, fundingDailyPct: fundingRate * 300, fundingAnnualizedPct: fundingRate * 109500,
		priceChange5m: null, priceChange15m: null, priceChange1h: null, priceChange24h: 1, low24h: 95, high24h: 104,
		amplitude24hPct: 9, rangePos24h: 0.5, markPrice: price, indexPrice: price,
		basisBps: 0, openInterestUsd: 30_000_000, oiChange15mPct: null, listedAtMs: null, listedDays: null,
		sparkline: [], tags: [], ...patch,
	};
}

function market(n: number) {
	const data = new Map(venues.map(exchange => [exchange, {
		exchange, rows: Array.from({ length: n }, (_, i) => quote(exchange, `ASSET${String(i).padStart(4, "0")}`)),
		health: { exchange, ok: true, stale: false, symbolCount: n, coolingDown: false, fetchedAt: now,
			fundingFetchedAt: now, oiFetchedAt: now, error: null },
	}]));
	setMarketBoardTestOverrides({ snapshot: async exchange => required(data.get(exchange)) });
	return data;
}

function testFrozenQuote() {
	const l = quote("gate");
	const s = quote("okx");
	const first = required(evaluateDirectedPair(l, s, true, now, {}));
	const old = registerCrossRowSelection(first, cross, 1, l.instrumentRef, s.instrumentRef, now);
	promoteSelection(old.selectionId, "pinned", now);
	const fresh = required(evaluateDirectedPair(l, { ...s, bid: 98, bookAt: now + 1 }, true, now + 1, {}));
	const next = registerCrossRowSelection(fresh, cross, 1, l.instrumentRef, s.instrumentRef, now + 1);
	assert.notEqual(old.selectionId, next.selectionId);
	assert.equal(lookupSelection(old.selectionId, "late")?.summary.entryPriceSpreadBps, 98.49);
	assert.equal(lookupSelection(old.selectionId, "pinned")?.summary.entryPriceSpreadBps, 98.49);
	const same = registerCrossRowSelection(first, cross, 1, l.instrumentRef, s.instrumentRef, now + 2);
	assert.equal(same.selectionId, old.selectionId);
	assert.equal(lookupSelection(same.selectionId)?.selectedAt, now);
	const schema = registerCrossRowSelection(first, cross, 1, l.instrumentRef, { ...required(s.instrumentRef), unitScale: 100 }, now);
	assert.notEqual(schema.selectionId, old.selectionId);
	const a = registerSingleRowSelection(s, single, 1, now);
	const b = registerSingleRowSelection({ ...s, fundingRate: 0.05 }, single, 1, now);
	assert.notEqual(a.selectionId, b.selectionId);
}

function testNextEventOnly() {
	const l = quote("gate", "BTC", { fundingRate: 0.001, nextFundingTimeMs: now + 7.5 * 3600000 });
	const s = quote("okx", "BTC", { fundingRate: 0.0002, fundingIntervalHours: 1,
		nextFundingTimeMs: now + 0.5 * 3600000 });
	const pair = required(evaluateDirectedPair(l, s, false, now, {}));
	const analysis = evaluateCuratedCrossCandidate(pair, l, s, "cross_arb", now);
	assert.equal(analysis.nextWindowFundingBps, -8, "only the next prediction on each leg belongs in the base case");
	assert.equal(analysis.continuationFundingBps, 6, "repeated payments belong in a separate scenario");
	assert.equal(analysis.tier, "excluded", "a negative next window must not be review-ready");
}

async function testWholeUniverse() {
	const data = market(501);
	for (const ex of venues) required(data.get(ex)).rows[500] = quote(ex, "ZEC", { quoteVolume24h: 500_000_000 });
	const q = { ...single, formulaMode: "expression", expression: "quoteVolume24h", sortDir: "desc" } as const;
	const ranked = await getMarketBoardSnapshot(q);
	assert.equal(ranked.totalMatched, 501);
	assert.equal(ranked.rows[0].symbol, "ZEC");
	const preview = await previewBoardPreset(q);
	assert.equal(preview.topSamples[0].symbol, "ZEC");
	assert.equal(preview.totalCandidates, 501);
}

async function testFormulaDirection() {
	market(1);
	const q = { ...cross, board: "cross_arb", formulaMode: "expression", expression: "entryPriceSpreadBps",
		sortDir: "desc" } as const;
	const snapshot = await getMarketBoardSnapshot(q);
	const row = snapshot.crossRows[0];
	assert.equal(row.entryPriceSpreadBps, 98.49);
	assert.deepEqual([row.longExchange, row.shortExchange], ["gate", "okx"]);
	assert.equal(row.curated?.alternateDirections?.length, 5);
	const preview = await previewBoardPreset(q);
	assert.equal(preview.topSamples[0].score, 98.49);
	assert.equal(preview.matchedCount, 1);
}

async function testYieldAndExpiry() {
	market(150);
	let heartbeat = false;
	setImmediate(() => { heartbeat = true; });
	const result = await getMarketBoardSnapshot(cross);
	assert.equal(heartbeat, true, "allow the event loop to run during full-market computation");
	assert.equal(result.totalMatched, 150);
	Date.now = () => now + 41_000;
	assert.equal((await getMarketBoardSnapshot({ ...cross, minVolume24h: 1 })).totalMatched, 0);
}

async function testCacheBoundaries() {
	for (const viewMode of ["raw", "curated"] as const) {
		Date.now = () => now;
		const data = market(1);
		const query = { ...cross, board: "cross_arb", viewMode } as const;
		for (const { rows } of data.values()) rows[0].nextFundingTimeMs = now + 300;
		assert.equal((await getMarketBoardSnapshot(query)).totalMatched, 1);
		Date.now = () => now + 300;
		assert.equal((await getMarketBoardSnapshot(query)).totalMatched, 0,
			`${viewMode} identical query must expire at settlement`);
		assert.equal((await getMarketBoardSnapshot({ ...query, minVolume24h: 1 })).totalMatched, 0,
			`${viewMode} shared pairs must expire at settlement`);
		Date.now = () => now;
		const old = market(1);
		for (const { rows } of old.values()) rows[0].observedAt = rows[0].bookAt = now - 40_000;
		assert.equal((await getMarketBoardSnapshot(query)).totalMatched, 1);
		Date.now = () => now + 1;
		assert.equal((await getMarketBoardSnapshot(query)).totalMatched, 0, "no extra second of stale quotes");
	}
}

function testOnlyPairedLegsExpireRanking() {
	const tail = { observedAt: now - 40_000, bookAt: now - 40_000 };
	const sources = {
		binance: [quote("binance"), quote("binance", "ONLY", tail), quote("binance", "SKEW", tail)],
		okx: [quote("okx"), quote("okx", "SKEW")],
		gate: [quote("gate", "BTC", tail)],
	};
	const universe = buildDirectedUniverse(sources, cross, now);
	assert.equal(universe.groups.length, 1);
	assert.equal(universe.groups[0].length, 2);
	assert.equal(universe.expiresAt, now + 40_001, "unpaired, skewed and unusable third legs cannot expire the result");
	sources.okx.push(quote("okx", "ONLY", tail));
	assert.equal(buildDirectedUniverse(sources, cross, now).expiresAt, now + 1, "even the last valid pair must expire on time");
}

async function testExpiryDuringRanking() {
	const funding = { ...cross, board: "cross_arb" } as const;
	const sources = {
		binance: [quote("binance"), quote("binance", "NEAR", { observedAt: now - 40_000, bookAt: now - 40_000 })],
		okx: [quote("okx"), quote("okx", "NEAR", { observedAt: now - 40_000, bookAt: now - 40_000 })],
		gate: [quote("gate", "BTC", { nextFundingTimeMs: now + 1 })],
	};
	// Freeze the time of delivery just beyond the original deadline, without sleeping.
	const responses = Promise.all([rankInWorker(sources, cross, now), rankInWorker(sources, funding, now)]);
	Date.now = () => now + 1;
	const [price, rates] = await responses;
	for (const result of [price, rates]) {
		assert.equal(result.evaluatedAt, now + 1);
		assert.equal(result.totalRows, 1);
		assert.equal(result.ranked[0].symbol, "BTC");
		assert.equal(result.ranked[0].row.curated?.quoteAgeMs, 1);
	}
	const best = rates.ranked[0].row;
	assert.equal(best.curated?.alternateDirections?.length, 1);
	assert.ok([best, ...required(best.curated?.alternateDirections)].every(r => r.longExchange !== "gate" && r.shortExchange !== "gate"));
}

async function testQueuedRankingClock() {
	const sources = { binance: [quote("binance")], okx: [quote("okx")], gate: [] };
	const jobs = Array.from({ length: 8 }, (_, i) => rankInWorker(sources, { ...cross, minVolume24h: i }, now));
	Date.now = () => now + 200;
	const [head, ...queued] = await Promise.all(jobs);
	assert.equal(head.evaluatedAt, now);
	for (const result of queued) {
		assert.equal(result.evaluatedAt, now + 200, "do not rewind the shared ranking clock for queued queries");
		assert.equal(result.ranked[0].row.curated?.quoteAgeMs, 200);
	}
}

async function testStaleRetryIsBounded() {
	const sources = {
		binance: [quote("binance", "FIRST", { nextFundingTimeMs: now + 1 }), quote("binance", "SECOND", { nextFundingTimeMs: now + 2 })],
		okx: [quote("okx", "FIRST"), quote("okx", "SECOND")],
		gate: [],
	};
	const query = { ...cross, board: "cross_arb" } as const;
	const first = rankInWorker(sources, query, now);
	let deliveries = 0;
	Date.now = () => now + Math.min(++deliveries, 2);
	await assert.rejects(first, BoardBusyError, "a second expiry must not send stale rows or keep retrying");
	Date.now = () => now + 2;
	assert.equal((await rankInWorker(sources, query, now + 2)).totalRows, 0);
}

async function testAlternateReceipts() {
	const data = market(1);
	const universe = buildDirectedUniverse({
		binance: required(data.get("binance")).rows, okx: required(data.get("okx")).rows, gate: required(data.get("gate")).rows,
	}, cross, now);
	const results = selectDirectedUniverse(universe, cross, now);
	const view = await getMarketBoardSnapshot(cross);
	const alternatives = required(view.crossRows[0].curated?.alternateDirections);
	assert.equal(alternatives.length, 5);
	for (const item of alternatives) {
		const row = required(universe.groups[0].find(r => r.candidateKey === item.candidateKey));
		const locked = required(lookupSelection(required(item.selectionId)));
		assert.equal(locked.summary.longExchange, row.longExchange);
		assert.deepEqual(locked.shortInstrumentRef, row.shortInstrumentRef);
		assert.equal(registerCrossRowSelection(row, cross, 1).selectionId, item.selectionId);
		const receipt = required(results.alternates?.get(item.candidateKey));
		assert.equal("curated" in receipt || "venues" in receipt, false, "no duplicate scenario or quote data across worker boundary");
	}
}

async function testSharedPublicFrame() {
	const data = market(10);
	const sources = { binance: required(data.get("binance")).rows, okx: required(data.get("okx")).rows, gate: required(data.get("gate")).rows };
	const universe = buildDirectedUniverse(sources, cross, now);
	const first = selectDirectedUniverse(universe, cross, now);
	const query = { ...cross, minVolume24h: 5 };
	const second = selectDirectedUniverse(universe, query, now + 500);
	assert.equal(canReuseRanking(first, second), true);
	const reduced = selectDirectedUniverse(universe, { ...query, onlyPositiveArb: true }, now);
	assert.equal(canReuseRanking(first, reduced), false, "alternate membership changed");
	const heldDb = holdingsDb(first.ranked[0].symbol);
	const a = await getMarketBoardSnapshot(cross, { db: heldDb, activeExchange: "binance" });
	assert.ok(a.crossRows[0].tags.includes("held"));
	Date.now = () => now + 500;
	const b = await getMarketBoardSnapshot(query);
	assert.equal(b.crossRows[0].tags.includes("held"), false, "public template must never contain holding tags");
	assert.equal(b.crossRows[0].curated?.quoteAgeMs, 500);
	assert.equal(b.crossRows[0].curated?.fundingAgeMs, 500);
	assert.notEqual(b.crossRows[0].selectionId, a.crossRows[0].selectionId);
	const c = await getMarketBoardSnapshot({ ...query, onlyPositiveArb: true });
	assert.equal(c.crossRows[0].curated?.alternateDirections?.length, 2);
	const revised = market(10);
	required(revised.get("gate")).rows[0].price = 104;
	const next = await getMarketBoardSnapshot(query);
	assert.equal(next.crossRows.find(r => r.symbol === "ASSET0000")?.venues.gate?.price, 104, "a new source must invalidate the template");
}

async function testCuratedHeartbeat() {
	const data = market(30);
	const db = holdingsDb();
	const app = createMarketBoardRoutes(db, () => undefined);
	const ctrl = new AbortController();
	const response = await app.request("/stream?scope=cross&board=cross_spread&viewMode=curated&diff=1&intervalSec=1", { signal: ctrl.signal });
	assert.equal(response.status, 200);
	const reader = required(response.body).getReader();
	const read = async () => new TextDecoder().decode((await reader.read()).value);
	try {
		const snap = await read();
		assert.match(snap, /event: snapshot/);
		assert.match(snap, /"viewMode":"curated"/);
		Date.now = () => now + 1200;
		const unchanged = await read();
		assert.match(unchanged.slice(0, 32), /event: (heartbeat|degraded)/);
		assert.ok(unchanged.length < snap.length / 5);
		const venue = required(data.get("gate"));
		const rows = [...venue.rows];
		// Worsen the last quote without shifting any other rank or receipt.
		rows[29] = { ...rows[29], bid: 98.9, bookAt: now + 2200 };
		data.set("gate", { ...venue, rows });
		Date.now = () => now + 2400;
		const changed = await read();
		assert.match(changed.slice(0, 30), /event: delta/);
		assert.match(changed, /"seq":2/);
		assert.match(changed, /"bid":98.9/);
		const parsed = JSON.parse(changed.split("data: ")[1].split("\n")[0]);
		assert.deepEqual(parsed.upserts.map((row: MarketBoardRow) => row.symbol), ["ASSET0029"]);
		console.log("SSE bytes", ...[snap, unchanged, changed].map(s => Buffer.byteLength(s)));
		assert.ok(changed.length < snap.length / 3);

		// A genuine reorder must refresh the receipts for every shifted row.
		const revised = [...rows];
		revised[0] = { ...rows[0], bid: 98.8, bookAt: now + 3400 };
		data.set("gate", { ...venue, rows: revised });
		Date.now = () => now + 3600;
		const reordered = await read();
		const event = JSON.parse(reordered.split("data: ")[1].split("\n")[0]);
		assert.equal(event.seq, 3);
		assert.match(event.order[0], /ASSET0001/);
		const current = event.upserts ?? event.crossRows;
		for (const [i, key] of event.order.entries()) {
			const row = current.find((r: {candidateKey: string}) => r.candidateKey === key);
			assert.equal(lookupSelection(row.selectionId)?.rank, i + 1);
		}
	} finally {
		ctrl.abort();
		await reader.cancel();
	}
}

async function testSingleVenueBurst() {
	market(520);
	let checks = 0;
	let running = true;
	const tick = () => { if (running) { checks++; setImmediate(tick); } };
	setImmediate(tick);
	try {
		const queries = Array.from({ length: 32 }, (_, i) => ({
			...single, formulaMode: "expression" as const, expression: "quoteVolume24h", minVolume24h: i,
		}));
		const snapshots = await Promise.all(queries.map(q => getMarketBoardSnapshot(q)));
		assert.ok(snapshots.every(s => s.totalMatched === 520 && s.rows.length === 30));
		assert.ok(checks > 1, "different single-venue filters must yield between computations");
		const overflow = await Promise.allSettled([...queries, { ...queries[0], minVolume24h: 33 }].map(q => previewBoardPreset(q)));
		assert.equal(overflow.filter(r => r.status === "rejected").length, 1);
	} finally { running = false; }
}

async function testSharedRawPrices() {
	market(20);
	const raw = { ...cross, viewMode: "raw" } as const;
	const a = (await getMarketBoardSnapshot(raw)).crossRows[0];
	const b = (await getMarketBoardSnapshot({ ...raw, minVolume24h: 20 })).crossRows[0];
	assert.notEqual(a.selectionId, b.selectionId);
	const original = required(lookupSelection(required(a.selectionId)));
	assert.ok(original.summary === lookupSelection(required(b.selectionId))?.summary, "reuse an identical quote at the same rank");
	const revised = market(20);
	required(revised.get("gate")).rows[0].ask = 99.5;
	const c = required((await getMarketBoardSnapshot(raw)).crossRows.find(r => r.symbol === a.symbol));
	assert.notEqual(a.selectionId, c.selectionId);
	assert.notEqual(original.summary.entryPriceSpreadBps, required(lookupSelection(required(c.selectionId))).summary.entryPriceSpreadBps);
}

async function testConnectionCapacity() {
	market(100);
	const snapshots = await Promise.all(Array.from({ length: 32 }, (_, i) =>
		getMarketBoardSnapshot({ ...cross, minVolume24h: 1 + i, limit: 100 })));
	const ids = snapshots.flatMap(s => s.crossRows.flatMap(r =>
		[required(r.selectionId), ...required(r.curated?.alternateDirections).map(a => required(a.selectionId))]));
	assert.equal(new Set(ids).size, 19_200);
	assert.equal(ids.filter(id => !lookupSelection(id)).length, 0, "simultaneously visible rows must remain selectable");
	const pinned = snapshots.map(s => {
		const first = required(s.crossRows[0].curated?.alternateDirections?.[0]?.selectionId);
		return required(lookupSelection(first));
	});
	assert.equal(new Set(pinned.map(p => p.filterHash)).size, 32);
	assert.ok(pinned.every(p => Object.isFrozen(p.summary) && Object.isFrozen(p.longInstrumentRef)));
	assert.equal(new Set(pinned.map(p => p.summary)).size, 1, "share only the immutable quote and rank across filters");
	assert.equal(new Set(pinned.map(p => p.shortInstrumentRef)).size, 1);
}

function portfolioDeps() {
	return {
		activeExchange: "binance" as const,
		db: holdingsDb("BTC"),
		fundingHistoryReader: async () => Array.from({ length: 80 }, (_, i) =>
			({ r: 0.0001 + Math.sin(i) * 0.0002, t: now - (80 - i) * 28_800_000 })),
		candlesReader: async (ex: MarketBoardExchange) => Array.from({ length: 144 }, (_, i) => {
			const c = 100 + Math.sin(i / 2) * (ex === "binance" ? 1 : 2);
			return { t: (Math.floor(now / 3600000) - 144 + i) * 3600, o: 100, h: 103, l: 97, c, v: 10_000 };
		}),
	};
}

async function testHeldFunding() {
	const data = market(1);
	required(data.get("binance")).rows[0] = quote("binance");
	const snapshot = await getMarketBoardSnapshot(single);
	const input = { scope: "binance", symbols: ["BTC"], selectionIds: [required(snapshot.rows[0].selectionId)],
		manifestVersion: 2, includeMacro: false, mode: "funding" };
	const { quant } = await computeBoardPortfolioQuant({ ...input, includeHoldings: true }, portfolioDeps());
	assert.equal(quant.features[0].fundingSamples, 79);
	assert.notEqual(quant.features[0].fundingCrowdingZ, null);
}

async function testPairedRisk() {
	const data = market(1);
	required(data.get("binance")).rows[0] = quote("binance", "BTC", { price: 99, ask: 99.01, bid: 98.99 });
	required(data.get("okx")).rows[0] = quote("okx");
	const snapshot = await getMarketBoardSnapshot(cross);
	const input = { scope: "cross", symbols: ["BTC"], selectionIds: [required(snapshot.crossRows[0].selectionId)],
		manifestVersion: 2, includeHoldings: true, includeMacro: false, mode: "cross_arb" };
	const { quant } = await computeBoardPortfolioQuant(input, portfolioDeps());
	const overlap = quant.holdingsOverlap.overlaps[0];
	assert.ok(required(overlap.correlation72h) < -0.99, "short leg dominates the pair, despite the shared underlying");
	assert.ok(required(quant.features[0].pairVolatility72hPct) > 0);
	const deps = portfolioDeps();
	const missing = await computeBoardPortfolioQuant(input,
		{ ...deps, candlesReader: async ex => ex === "okx" ? [] : deps.candlesReader(ex) });
	assert.equal(missing.quant.holdingsOverlap.coverage, "partial");
	assert.equal(missing.quant.holdingsOverlap.overlaps[0].correlation72h, null);
	assert.equal(missing.quant.features[0].volatilityParityWeightPct, 0);
}

let failures = 0;
for (const check of [testFrozenQuote, testNextEventOnly, testWholeUniverse, testFormulaDirection, testYieldAndExpiry, testCacheBoundaries,
	testOnlyPairedLegsExpireRanking, testExpiryDuringRanking, testQueuedRankingClock, testStaleRetryIsBounded,
	testAlternateReceipts, testSharedPublicFrame, testCuratedHeartbeat, testSingleVenueBurst, testSharedRawPrices, testConnectionCapacity, testHeldFunding, testPairedRisk]) {
	try {
		Date.now = () => now;
		await check();
		console.log("PASS", check.name);
	} catch (error) {
		console.error("FAIL", check.name, String(error).slice(0, 250));
		failures++;
	} finally {
		Date.now = clock;
		clearSelectionStore();
		setMarketBoardTestOverrides();
	}
}
process.exit(failures ? 1 : 0);
