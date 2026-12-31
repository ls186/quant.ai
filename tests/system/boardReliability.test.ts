import assert from "node:assert/strict";
import { exchangeRateLimiter } from "../../src/services/exchangeRateLimiter";
import { sharedFeeds } from "../../src/marketDiscovery/runtime";
import { peekExistingScannerSeries } from "../../src/scanner/marketScanner";
import {
	fetchVenueBoardSnapshot,
	getBoardBudgetSnapshot,
	setMarketBoardTestOverrides,
	tryReserveBoardBudget,
} from "../../src/services/marketBoards/publicFeeds";
import { marketBoardRealtimeHub, MarketBoardRealtimeHub } from "../../src/services/marketBoards/realtimeHub";

async function testRollingReserve() {
	const clock = Date.now;
	const transport = globalThis.fetch;
	const start = clock() + 120_000;
	const symbols = ["BTC", "ETH", "XRP", "SOL", "DOGE", "LTC", "BNB", "AVAX", "LINK", "UNI",
		"ADA", "SUI", "DOT", "TRX", "ICP", "BCH", "XLM", "ETC", "AAVE", "NEAR"].map(baseAsset => ({
		symbol: `${baseAsset}USDT`, baseAsset, quoteAsset: "USDT", marginAsset: "USDT",
		contractType: "PERPETUAL", underlyingType: "COIN", status: "TRADING",
	}));
	let now = start;
	let tickerReads = 0;
	let samples = 0;
	setMarketBoardTestOverrides();
	const release = marketBoardRealtimeHub.acquireLease("budget", ["binance"]);
	try {
		Date.now = () => now;
		globalThis.fetch = async input => {
			const path = new URL(String(input)).pathname;
			if (path.endsWith("exchangeInfo")) return Response.json({ symbols });
			if (path.endsWith("openInterest")) {
				samples++;
				return Response.json({ openInterest: "300", time: now });
			}
			if (path.endsWith("24hr")) tickerReads++;
			return Response.json(symbols.map(({ symbol }) => ({
				symbol, time: now, closeTime: now, lastPrice: "100", quoteVolume: "9000000",
				bidPrice: "99.99", askPrice: "100.01", markPrice: "100", indexPrice: "100",
				fundingIntervalHours: 8, nextFundingTime: now + 300000, lastFundingRate: "0.0001",
			})));
		};
		for (let seconds = 0; seconds < 180; seconds += 5) {
			now = start + seconds * 1_000;
			const snapshots = await Promise.all(Array.from({ length: 8 }, () => fetchVenueBoardSnapshot("binance")));
			await new Promise(resolve => setImmediate(resolve));
			assert.ok(snapshots.every(s => s.health.ok && s.rows.length === symbols.length), `missing ticker at ${seconds}`);
			assert.ok(getBoardBudgetSnapshot("binance").marketUsed <= 165);
		}
		assert.equal(tickerReads, 9);
		assert.ok(samples > 0 && samples <= 24, "optional OI must fit in the actual spare quota");
	} finally {
		Date.now = clock;
		globalThis.fetch = transport;
		release();
		marketBoardRealtimeHub.teardownAllResources();
		setMarketBoardTestOverrides();
	}
}

function testOptionalReserve() {
	setMarketBoardTestOverrides();
	try {
		assert.equal(tryReserveBoardBudget("binance", false, 8), true);
		assert.equal(tryReserveBoardBudget("binance", false, 1), false, "keep 157 for the next REST window");
		assert.equal(tryReserveBoardBudget("binance", true, 1), true, "history has a separate budget");
		for (const ex of ["okx", "gate"] as const) {
			assert.equal(tryReserveBoardBudget(ex, false, 24), false, "sentiment cannot consume the whole market budget");
			assert.equal(tryReserveBoardBudget(ex, false, 1), true);
		}
	} finally {
		setMarketBoardTestOverrides();
	}
}

function testOverlayClocks() {
	for (const exchange of ["binance", "okx", "gate"] as const) {
		const hub = new MarketBoardRealtimeHub();
		const now = Date.now();
		const ref = { exchange, nativeContract: "BTC" };
		hub.ingestWsPatches([{ ...ref, observedAt: now, price: 101, bookAt: now - 500,
			bid: 98, ask: 99, fundingAt: now, fundingRate: 0.001 }], now);
		hub.ingestWsPatches([{ ...ref, observedAt: now - 10_000, price: 77, bookAt: now,
			bid: 100, ask: 102, fundingAt: now - 5_000, fundingRate: -0.02 }], now);
		const overlay = hub.readWsOverlay(exchange, "BTC");
		assert.ok(overlay);
		assert.equal(overlay.price, 101);
		assert.equal(overlay.bid, 100);
		assert.equal(overlay.fundingRate, 0.001);
		const rev = hub.getOverlayRevision(exchange);
		assert.equal(hub.ingestWsPatches([{ ...ref, bid: 1, ask: 2, bookAt: now - 9_000 }], now), 0);
		assert.equal(hub.getOverlayRevision(exchange), rev);
		assert.equal(hub.readWsOverlay(exchange, "BTC")?.ask, 102);
	}
}

function testHotspotRotation() {
	for (const exchange of ["okx", "gate"] as const) {
		const channels = new Map<string, Set<string>>();
		const hub = new MarketBoardRealtimeHub({ wsFactory: () => ({
			readyState: 1, addEventListener() {}, close() {},
			send(data) {
				const msg = JSON.parse(data);
				const channel = msg.channel ?? msg.args[0].channel;
				const active = channels.get(channel) ?? new Set<string>();
				for (const id of msg.payload ?? msg.args.map((a: { instId: string }) => a.instId)) {
					if ((msg.op ?? msg.event) === "unsubscribe") active.delete(id);
					else active.add(id);
				}
				channels.set(channel, active);
			},
		}) });
		const release = hub.acquireLease("a", [exchange]);
		const removeOther = hub.acquireLease("b", [exchange], { [exchange]: ["PIN"] });
		for (let i = 0; i < 5; i++) {
			const list = Array.from({ length: 15 }, (_, j) => `COIN${15 * i + j}`);
			hub.updateLeaseHotspots("a", { [exchange]: list });
			assert.equal(channels.size, exchange === "gate" ? 2 : 1);
			for (const values of channels.values()) assert.deepEqual(values, new Set([...list, "PIN"]));
		}
		release();
		for (const values of channels.values()) assert.deepEqual(values, new Set(["PIN"]));
		removeOther();
		for (const values of channels.values()) assert.equal(values.size, 0);
		hub.teardownAllResources();
	}
}

function testHotspotRecovery() {
	const clock = Date.now;
	let now = clock();
	let attempts = 0;
	const ready: Array<() => void> = [];
	const closed: Array<() => void> = [];
	const hub = new MarketBoardRealtimeHub({ wsFactory: url => {
		const book = url.includes("@bookTicker");
		if (book && ++attempts === 1) throw new Error("fixture outage");
		return {
			readyState: 1, send() {}, close() {},
			addEventListener(type, fn) {
				if (book && type === "open") ready.push(() => fn({}));
				if (book && type === "close") closed.push(() => fn({}));
			},
		};
	} });
	const allowed = () => hub.isOptionalEnrichmentAllowed("binance", 10, 165, false);
	const topics = { binance: ["ETHUSDT"] };
	try {
		Date.now = () => now;
		hub.acquireLease("a", ["binance"], topics);
		assert.equal(allowed(), false);
		for (let i = 0; i < 32; i++) hub.updateLeaseHotspots("a", topics);
		assert.equal(attempts, 1, "a failed public socket must back off across viewers");
		now += 11_000;
		hub.updateLeaseHotspots("a", topics);
		assert.equal(attempts, 2);
		assert.equal(allowed(), false);
		ready[0]();
		assert.equal(allowed(), true, "a replacement book stream restores optional enrichment");
		closed[0]();
		hub.updateLeaseHotspots("a", topics);
		assert.equal(attempts, 2);
		assert.equal(allowed(), false);
		now += 11_000;
		hub.updateLeaseHotspots("a", topics);
		ready[0]();
		assert.equal(allowed(), false, "an obsolete socket cannot clear a newer failure");
		ready[1]();
		assert.equal(allowed(), true);
	} finally {
		hub.teardownAllResources();
		Date.now = clock;
	}
}

function testMissingSubscriptionAck() {
	for (const exchange of ["okx", "gate"] as const) {
		const clock = Date.now;
		let now = clock();
		let closed = 0;
		let ack = false;
		const hub = new MarketBoardRealtimeHub({ wsFactory: () => {
			let message: ((ev: { data: string }) => void) | undefined;
			return {
				readyState: 1,
				addEventListener(type, listener) { if (type === "message") message = listener; },
				close() { closed++; },
				send(data) {
					if (!ack) return;
					const req = JSON.parse(data);
					if (req.args) {
						for (const arg of req.args) message?.({ data: JSON.stringify({ id: req.id, event: req.op, arg }) });
					} else {
						message?.({ data: JSON.stringify({ ...req, result: { status: "success" } }) });
					}
				},
			};
		} });
		try {
			Date.now = () => now;
			const topics = { [exchange]: ["PIN"] };
			hub.acquireLease("ack", [exchange]);
			hub.updateLeaseHotspots("ack", topics);
			now += 30_000;
			hub.updateLeaseHotspots("ack", topics);
			assert.equal(closed, 1, "abandon a socket with an unconfirmed remote subscription set");
			ack = true;
			now += 60_000;
			hub.updateLeaseHotspots("ack", topics);
			now += 30_000;
			hub.updateLeaseHotspots("ack", topics);
			assert.equal(closed, 1, "keep the acknowledged connection");
		} finally {
			Date.now = clock;
			hub.teardownAllResources();
		}
	}
}

function testScannerSource() {
	const keys = ["MARKET_DISCOVERY_MODE", "EXCHANGE", "BINANCE_USE_TESTNET", "SCANNER_MARKET_DATA_SOURCE", "SCANNER_USE_MAINNET"];
	const saved = Object.fromEntries(keys.map(k => [k, process.env[k]]));
	const original = Object.getOwnPropertyDescriptor(sharedFeeds, "aggregator");
	assert.ok(original);
	const current = sharedFeeds.current;
	const points = [{ ts: Date.now(), price: 10 }];
	try {
		Object.assign(process.env, { MARKET_DISCOVERY_MODE: "shared", EXCHANGE: "binance", BINANCE_USE_TESTNET: "true",
			SCANNER_MARKET_DATA_SOURCE: "binance_mainnet", SCANNER_USE_MAINNET: "false" });
		Object.defineProperty(sharedFeeds, "aggregator", { get: () => ({ readImmutableSeriesSnapshot: () => points }) });
		sharedFeeds.current = () => true;
		assert.deepEqual(peekExistingScannerSeries("BTC", "binance"), points);
		assert.equal(peekExistingScannerSeries("BTC", "okx"), null);
		sharedFeeds.current = () => false;
		assert.equal(peekExistingScannerSeries("BTC", "binance"), null, "obsolete scope must not seed quotes");
		sharedFeeds.current = () => true;
		process.env.SCANNER_MARKET_DATA_SOURCE = "execution";
		process.env.SCANNER_USE_MAINNET = "true";
		assert.equal(peekExistingScannerSeries("BTC", "binance"), null, "testnet prices must never enter public boards");
	} finally {
		for (const k of keys) {
			if (saved[k] === undefined) delete process.env[k];
			else process.env[k] = saved[k];
		}
		Object.defineProperty(sharedFeeds, "aggregator", original);
		sharedFeeds.current = current;
	}
}

async function testMergedClocks() {
	const now = Date.now();
	const t = now - 7000;
	try {
		setMarketBoardTestOverrides({ fetchJson: async (_url, ex) => ex === "gate" ? [{
			name: "BTC_USDT", contract: "BTC_USDT", type: "direct", contract_type: "", status: "trading",
			quanto_multiplier: 0.01, funding_interval: 14400, funding_next_apply: now + 3600000, funding_rate: 0.0003,
			cur_time: t, last: 100, highest_bid: 99, lowest_ask: 101,
		}] : { data: [{
			instId: "BTC-USDT-SWAP", state: "live", instCategory: "1", ctType: "linear", settleCcy: "USDT",
			ctValCcy: "BTC", uly: "BTC-USDT", ts: t, last: 100, bidPx: 99, askPx: 101,
			fundingRate: 0.0001, fundingTime: now + 3_600_000, nextFundingTime: now + 18_000_000,
		}] } });
		const hub = marketBoardRealtimeHub;
		for (const ex of ["gate", "okx"] as const) {
			assert.equal((await fetchVenueBoardSnapshot(ex)).rows.length, 1);
			const nativeContract = ex === "gate" ? "BTC_USDT" : "BTC-USDT-SWAP";
			hub.ingestWsPatches([{ exchange: ex, nativeContract, observedAt: now, price: 103, bookAt: t - 5000, bid: 50, ask: 52 }], now);
			const row = (await fetchVenueBoardSnapshot(ex)).rows[0];
			assert.equal(row.price, 103);
			assert.equal(row.bid, 99, ex);
			assert.equal(row.bookAt, t, `${ex} last trade must not refresh an older REST book`);
			assert.equal(row.fundingAt, t, `${ex} last trade must not refresh an older funding rate`);
			hub.ingestWsPatches([{ exchange: ex, nativeContract, bookAt: now - 2000, bid: 101, ask: 102 }], now);
			assert.equal((await fetchVenueBoardSnapshot(ex)).rows[0].bid, 101);
		}
		hub.ingestWsPatches([{ exchange: "gate", nativeContract: "BTC_USDT", fundingAt: now - 1000, fundingRate: 0.0004 }], now);
		const updated = (await fetchVenueBoardSnapshot("gate")).rows[0];
		assert.equal(updated.fundingAt, now - 1000);
		assert.equal(updated.fundingRate, 0.0004);
	} finally { setMarketBoardTestOverrides(); }
}

async function testFeedHealth() {
	const clock = Date.now;
	const transport = globalThis.fetch;
	const spare = exchangeRateLimiter.tryAcquireSparePublic;
	const now = Date.now();
	try {
		setMarketBoardTestOverrides({ fetchJson: async () => [{
			name: "ETH_USDT", contract: "ETH_USDT", type: "direct", contract_type: "", status: "trading",
			quanto_multiplier: 0.01, funding_interval: 14400, funding_next_apply: now + 3600000,
			cur_time: now - 90000, last: 100, highest_bid: 99, lowest_ask: 101,
		}] });
		const expired = await fetchVenueBoardSnapshot("gate");
		assert.equal(expired.rows.length, 0);
		assert.equal(expired.health.issue, "expired_quotes");
		setMarketBoardTestOverrides();
		exchangeRateLimiter.tryAcquireSparePublic = () => false;
		const wait = await fetchVenueBoardSnapshot("binance");
		assert.equal(wait.health.issue, "spare_wait");
		assert.equal(wait.health.coolingDown, false);
		exchangeRateLimiter.tryAcquireSparePublic = () => true;
		globalThis.fetch = async () => new Response("", { status: 429 });
		const rejected = await fetchVenueBoardSnapshot("binance");
		assert.equal(rejected.health.issue, "upstream_limit");
		assert.equal(rejected.health.coolingDown, true);
		assert.equal((await fetchVenueBoardSnapshot("binance")).health.issue, "upstream_limit");
		const hub = marketBoardRealtimeHub;
		const reasons = () => hub.getDiagnostics(ex => getBoardBudgetSnapshot(ex)).venues.binance.degradedReasons;
		assert.ok(reasons().includes("http_429"));
		const healthy = () => setMarketBoardTestOverrides({ fetchJson: async url => url.endsWith("exchangeInfo")
			? { symbols: [{ symbol: "ETHUSDT", baseAsset: "ETH", quoteAsset: "USDT", marginAsset: "USDT",
				contractType: "PERPETUAL", underlyingType: "COIN", status: "TRADING" }] }
			: [{ symbol: "ETHUSDT", time: Date.now(), closeTime: Date.now(), lastPrice: 100, quoteVolume: 9000000,
				bidPrice: 99.99, askPrice: 100.01, markPrice: 100, indexPrice: 100,
				lastFundingRate: 0.0001, nextFundingTime: Date.now() + 300000, fundingIntervalHours: 8 }] });
		healthy();
		assert.equal((await fetchVenueBoardSnapshot("binance")).health.coolingDown, true);
		assert.ok(reasons().includes("http_429"), "do not override the shared public cooldown");
		Date.now = () => now + 180_000;
		healthy();
		hub.markDegraded("binance", "ws_error");
		hub.markDegraded("binance", "http_418");
		const recovered = await fetchVenueBoardSnapshot("binance");
		assert.ok(recovered.health.ok && !recovered.health.stale && !recovered.health.coolingDown);
		assert.deepEqual(reasons(), ["ws_error"], "clear only expired HTTP feedback after successful refresh");
	} finally {
		Date.now = clock;
		marketBoardRealtimeHub.teardownAllResources();
		globalThis.fetch = transport;
		exchangeRateLimiter.tryAcquireSparePublic = spare;
		setMarketBoardTestOverrides();
	}
}

const checks = [testRollingReserve, testOptionalReserve, testOverlayClocks, testHotspotRotation, testHotspotRecovery, testMissingSubscriptionAck, testScannerSource, testMergedClocks, testFeedHealth];
let failures = 0;
for (const check of checks) {
	try {
		await check();
		console.log("PASS", check.name);
	} catch (error) {
		console.error("FAIL", check.name, String(error).slice(0, 250));
		failures++;
	}
}
process.exit(failures ? 1 : 0);
