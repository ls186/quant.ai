import "./helpers/offlineTrading.mjs";
import assert from "node:assert/strict";
import {
	fetchAllVenuesBoardSnapshots, fetchVenueBoardSnapshot, getMarketBoardHubDiagnostics, setMarketBoardTestOverrides,
} from "../../src/services/marketBoards/publicFeeds";
import { refreshBinanceTopOiSamples, setEnrichmentTestOverride } from "../../src/services/marketBoards/enrichmentFeeds";
import { lookupSelection, registerSingleRowSelection } from "../../src/services/marketBoards/selectionStore";
import { resolveBoardSelections } from "../../src/services/marketBoards/boardEngine";
import { marketBoardRealtimeHub } from "../../src/services/marketBoards/realtimeHub";

const realNow = Date.now;
const start = Date.parse("2026-12-31T09:00:00Z");
let now = start, sampleAt = start - 1_000;
let price = 100, quantity = 100, unit = 0.01;
let missingUsd = false;
let requests = 0, samples = 0;
const pool = [{ symbol: "SOL", contract: "SOLUSDT", refPrice: price }];
const refresh = () => refreshBinanceTopOiSamples([{ ...pool[0], refPrice: price }], {
	budgetUsed: 0, budgetLimit: 165, coolingDown: false, requireActiveLease: false, now,
});
try {
	Date.now = () => now;
	setMarketBoardTestOverrides({ fetchJson: async (url, exchange) => {
		requests++;
		const path = new URL(url).pathname;
		if (exchange === "binance") {
			const symbol = "SOLUSDT";
			if (path.endsWith("exchangeInfo")) return { symbols: [{
				symbol, baseAsset: "SOL", status: "TRADING", quoteAsset: "USDT", marginAsset: "USDT",
				contractType: "PERPETUAL", underlyingType: "COIN",
			}] };
			if (path.endsWith("fundingInfo")) return [];
			return [{ symbol, lastPrice: price, closeTime: now, quoteVolume: 1e8, bidPrice: price - 1,
				askPrice: price + 1, time: now, lastFundingRate: 0.001, nextFundingTime: now + 3_600_000 }];
		}
		if (exchange === "gate") return [{
			name: "SOL_USDT", contract: "SOL_USDT", contract_type: "", type: "direct", status: "trading",
			quanto_multiplier: unit, total_size: quantity / unit, funding_interval: 14400,
			funding_next_apply: Math.floor((now + 3_600_000) / 1000), funding_rate: -0.001, last: price,
			highest_bid: price - 1, lowest_ask: price + 1, volume_24h_quote: 1e8, cur_time: sampleAt,
		}];
		return { data: [{
			instId: path.endsWith("index-tickers") ? "SOL-USDT" : "SOL-USDT-SWAP",
			state: "live", instCategory: "1", ctType: "linear", settleCcy: "USDT", ctValCcy: "SOL",
			uly: "SOL-USDT", ts: path.endsWith("open-interest") ? sampleAt : now, ctVal: unit,
			last: price, markPx: price, idxPx: price, bidPx: price - 1, askPx: price + 1, volCcy24h: 1e7,
			oi: unit ? quantity / unit : 75, oiUsd: missingUsd ? null : quantity * price,
			oiCcy: missingUsd ? "91" : null, fundingRate: 0.0001, fundingTime: now + 3_600_000,
			nextFundingTime: now + 18_000_000,
		}] };
	} });
	setEnrichmentTestOverride(async () => {
		samples++;
		return { symbol: "SOLUSDT", openInterest: String(quantity), time: sampleAt };
	});
	const idle = await refreshBinanceTopOiSamples(pool, { budgetUsed: 0, budgetLimit: 165, coolingDown: false, now });
	assert.equal(idle.sampledCount, 0);
	assert.equal(samples, 0);
	const coverage = await refresh();
	assert.deepEqual(getMarketBoardHubDiagnostics(now).binanceOiCoverage, coverage,
		"diagnostics must use the sampled pool, not a fixed denominator or unrelated cached symbols");
	const first = await fetchAllVenuesBoardSnapshots();
	assert.equal(requests, 13);
	for (const snap of Object.values(first)) {
		assert.equal(snap.rows.length, 1);
		const row = snap.rows[0];
		assert.equal(row.oiAt, sampleAt);
		assert.equal(row.openInterestBase, 100);
		assert.equal(row.openInterestUsd, 10_000);
		assert.equal(row.oiBaseChange15mPct, null);
		assert.equal(row.oiChange15mPct, null);
		assert.equal(snap.health.oiCoverage?.currentBaseCount, 1);
		assert.equal(snap.health.oiCoverage?.baseChange15mCount, 0);
	}
	// A second quote is not a new OI observation. A sample with a 13m gap cannot
	// become a 15m change after another two minutes of price-only updates.
	now = start + 13 * 60_000;
	sampleAt = now - 1_000;
	await refresh();
	await fetchVenueBoardSnapshot("binance");
	now = start + 15 * 60_000;
	const cached = (await fetchVenueBoardSnapshot("binance")).rows[0];
	assert.equal(cached.oiAt, sampleAt);
	assert.equal(cached.oiChange15mPct, null);
	assert.equal(cached.oiBaseChange15mPct, null);
	assert.equal(samples, 2);
	// USD notional rises even though base quantity falls. The two independent
	// OI points remain comparable without inventing a continuous price series.
	sampleAt = now - 1_000;
	quantity = 90;
	price = 120;
	await refresh();
	const second = await fetchAllVenuesBoardSnapshots();
	for (const snap of Object.values(second)) {
		const row = snap.rows[0];
		assert.equal(row.oiAt, sampleAt);
		assert.equal(row.oiWindowStartAt, start - 1_000);
		assert.equal(row.oiChange15mPct, 8, "preserve USD semantics for existing formulas");
		assert.equal(row.oiBaseChange15mPct, -10);
		assert.equal(row.priceChange15m, null);
		assert.deepEqual(snap.health.oiCoverage, {
			at: now, denominatorCount: 1, currentUsdCount: 1, currentBaseCount: 1,
			usdChange15mCount: 1, baseChange15mCount: 1,
		});
		const id = registerSingleRowSelection(row, { scope: row.exchange, board: "oi" }, 1, now).selectionId;
		const saved = lookupSelection(id, "test", now);
		assert.equal(saved?.summary.oiAt, sampleAt);
		assert.equal(saved?.summary.openInterestBase, 90);
		assert.equal(saved?.summary.openInterestUsd, 10_800);
		assert.equal(saved?.instrumentRef?.underlyingId, "SOL");
		assert.equal(saved?.instrumentRef?.unitScale, row.exchange === "binance" ? 1 : unit);
		const resolved = await resolveBoardSelections({ selectionIds: [id] }, {
			now, singleVenueSnapshots: { [row.exchange]: { ...snap, rows: [{ ...row, oiAt: sampleAt + 1 }] } },
		});
		assert.equal(resolved.response.items[0].status, "updated");
		assert.equal(resolved.response.items[0].original?.oiAt, sampleAt);
		assert.equal(resolved.response.items[0].current?.oiAt, sampleAt + 1);
	}
	// A new WS mark cannot move the REST observation or revalue its notional.
	const callsBefore = requests;
	marketBoardRealtimeHub.ingestWsPatches([{
		exchange: "gate", nativeContract: "SOL_USDT", observedAt: now, price: 150, markPrice: 150, fundingAt: now,
	}], now);
	const quote = (await fetchVenueBoardSnapshot("gate")).rows[0];
	assert.equal(quote.price, 150);
	assert.equal(quote.oiAt, sampleAt);
	assert.equal(quote.openInterestUsd, 10_800);
	assert.equal(requests, callsBefore);
	const shed = await refreshBinanceTopOiSamples([{ symbol: "BB", contract: "BBUSDT", refPrice: 10 }],
		{ budgetUsed: 155, budgetLimit: 165, coolingDown: false, now, requireActiveLease: false });
	assert.equal(shed.sampledCount, 0);
	assert.deepEqual(getMarketBoardHubDiagnostics(now).binanceOiCoverage, shed);
	assert.equal(samples, 3);
	// Refreshed metadata with a different multiplier must reset the comparison.
	now += 15 * 60_000;
	sampleAt = now - 1_000;
	unit = 0.1;
	for (const venue of ["okx", "gate"] as const) {
		const row = (await fetchVenueBoardSnapshot(venue)).rows[0];
		assert.equal(row.openInterestBase, 90);
		assert.equal(row.oiBaseChange15mPct, null);
		assert.equal(row.oiChange15mPct, null);
	}
	sampleAt = now - 300_000;
	const stale = await refresh();
	assert.equal(stale.sampledCount, 0);
	const emptyRow = (await fetchVenueBoardSnapshot("binance")).rows[0];
	assert.equal(emptyRow.openInterestBase, null);
	assert.equal(emptyRow.oiChange15mPct, null);
	const compact = JSON.parse(JSON.stringify(emptyRow));
	for (const key of ["oiAt", "oiWindowStartAt", "oiBaseChange15mPct"]) {
		assert(!Object.hasOwn(compact, key), "empty OI metadata should not expand every price-only row");
	}
	now += 15 * 60_000;
	sampleAt = now;
	unit = 0;
	const unknown = (await fetchVenueBoardSnapshot("okx")).rows[0];
	assert.equal(unknown.openInterestBase, null, "contract count requires a valid multiplier");
	assert.equal(unknown.oiBaseChange15mPct, null);
	assert.equal(unknown.openInterestUsd, 10_800);
	now += 31_000;
	sampleAt = now;
	missingUsd = true;
	const incomplete = await fetchVenueBoardSnapshot("okx");
	assert.equal(incomplete.rows[0].openInterestBase, 91);
	assert.equal(incomplete.rows[0].openInterestUsd, null);
	assert.equal(incomplete.health.stale, true, "missing USD cannot declare the OI ranking healthy");
	assert.equal(incomplete.health.oiCoverage?.currentBaseCount, 1);
	assert.equal(incomplete.health.oiCoverage?.currentUsdCount, 0);
	assert.equal(samples, 4, "diagnostics, selection and quotes must not request more Binance samples");
	console.log("Three-venue open interest clocks, units, windows and sampling limits passed");
} finally {
	Date.now = realNow;
	marketBoardRealtimeHub.teardownAllResources();
	setEnrichmentTestOverride(null);
	setMarketBoardTestOverrides();
}
