import "./helpers/offlineTrading.mjs";
import { quantDb } from "../../src/quant/storage";
import { providerRetryAt } from "../../src/quant/aiProviderCooldown";
import { readOptionsMacroContext } from "../../src/services/optionsMacroService";
import { readRuntimeLlmConfig } from "../../src/agents/llmConfig";
import assert from "node:assert/strict";
import { ExchangeRateLimiter, WeightWindow, exchangeRateLimiter, publicWeight } from "../../src/services/exchangeRateLimiter";
import { createClient } from "@libsql/client";
import { getAllExchangeCapabilities, getExchangeCapabilities } from "../../src/services/exchangeCapabilities";
import {
	buildCrossExchangeArbRows,
	deleteBoardPreset,
	filterAndRankSingleBoard,
	getMarketBoardSnapshot,
	loadBoardPresets,
	resolveBoardSelections,
	saveBoardPreset,
	sortCrossExchangeRows,
	serializeBoardSnapshot,
} from "../../src/services/marketBoards/boardEngine";
import { clearSelectionStore, normalizeBoardSymbol } from "../../src/services/marketBoards/selectionStore";
import {
	analyzeBoardPortfolio,
	clearPortfolioAnalysisCache,
	computeBoardPortfolioQuant,
	deleteSavedPortfolioReport,
	getSavedPortfolioReport,
	listSavedPortfolioReports,
} from "../../src/services/marketBoards/portfolioAnalyzer";
import {
	setMarketBoardTestOverrides,
	fetchPublicHourlyCandles,
	fetchBoardOptionsMacro,
	fetchAllVenuesBoardSnapshots,
	fetchVenueBoardSnapshot,
	type RawVenueSnapshot,
} from "../../src/services/marketBoards/publicFeeds";
import type { MarketBoardExchange, MarketBoardRow } from "../../src/services/marketBoards/types";
import { createMarketBoardRoutes } from "../../src/api/marketBoardRoutes";
import { createBoardResearchRoutes } from "../../src/api/boardResearchRoutes";
import { computeCrossLegScenarioAccounting, CURATED_RULE_VERSION } from "../../src/services/marketBoards/curatedEngine";
import { defaultWatchRuntime, evaluateWatchAlertTransition } from "../../src/services/marketBoards/researchRegistry";
import {
	dedupeForwardEntryEvents,
	executeBoardResearchRun,
	validateWeightedManifestPool,
} from "../../src/services/marketBoards/researchRuns";
import {
	compileFormulaExpression,
	evaluateCompiledFormula,
	evaluateFormulaOnUniverse,
	FormulaValidationError,
} from "../../src/services/marketBoards/formulaEngine";
import {
	decodeBinanceBoardWsMessage,
	decodeGateBoardWsMessage,
	decodeOkxBoardWsMessage,
	MarketBoardRealtimeHub,
	marketBoardRealtimeHub,
} from "../../src/services/marketBoards/realtimeHub";
import {
	clearEnrichmentCaches,
	fetchPublicSymbolSentiment,
	refreshBinanceTopOiSamples,
	setEnrichmentTestOverride,
} from "../../src/services/marketBoards/enrichmentFeeds";
import { unifiedLabMutex } from "../../src/services/labMutex";

function makeRow(overrides: Partial<MarketBoardRow> & { symbol: string; exchange: MarketBoardExchange }): MarketBoardRow {
	const price = overrides.price ?? 100;
	const fr = overrides.fundingRate !== undefined ? overrides.fundingRate : 0.0001;
	const intervalHours = overrides.fundingIntervalHours ?? 8;
	const daily = fr !== null ? Number((fr * (24 / intervalHours) * 100).toFixed(4)) : null;
	const apr = daily !== null ? Number((daily * 365).toFixed(2)) : null;
	return {
		symbol: overrides.symbol,
		contract: `${overrides.symbol}_USDT`,
		exchange: overrides.exchange,
		assetClass: overrides.assetClass ?? "crypto_perp",
		price,
		bid: overrides.bid !== undefined ? overrides.bid : price * 0.9999,
		ask: overrides.ask !== undefined ? overrides.ask : price * 1.0001,
		spreadBps: overrides.spreadBps !== undefined ? overrides.spreadBps : 2.0,
		priceChange5m: overrides.priceChange5m ?? 0.5,
		priceChange15m: overrides.priceChange15m ?? 1.1,
		priceChange1h: overrides.priceChange1h ?? 2.0,
		priceChange24h: overrides.priceChange24h ?? 5.0,
		quoteVolume24h: overrides.quoteVolume24h ?? 80_000_000,
		quoteVolumeIsEstimate: overrides.quoteVolumeIsEstimate ?? false,
		high24h: overrides.high24h ?? price * 1.05,
		low24h: overrides.low24h ?? price * 0.95,
		amplitude24hPct: overrides.amplitude24hPct ?? 10.5,
		rangePos24h: overrides.rangePos24h ?? 0.6,
		fundingRate: fr,
		fundingIntervalHours: intervalHours,
		fundingDailyPct: daily,
		fundingAnnualizedPct: apr,
		nextFundingTimeMs: overrides.nextFundingTimeMs !== undefined ? overrides.nextFundingTimeMs : Date.now() + 3_600_000,
		markPrice: overrides.markPrice ?? price,
		indexPrice: overrides.indexPrice ?? price,
		basisBps: overrides.basisBps ?? 0,
		openInterestUsd: overrides.openInterestUsd !== undefined ? overrides.openInterestUsd : 40_000_000,
		oiChange15mPct: overrides.oiChange15mPct ?? 2.5,
		listedAtMs: overrides.listedAtMs ?? Date.now() - 120 * 86_400_000,
		listedDays: overrides.listedDays ?? 120,
		sparkline: overrides.sparkline ?? [price * 0.98, price * 0.99, price],
		tags: overrides.tags ?? [],
		observedAt: overrides.observedAt ?? Date.now(),
		bookAt: overrides.bookAt,
		fundingAt: overrides.fundingAt,
	};
}

function makeHourlyCandles(nowMs: number, count: number, basePrice: number, driftPerBar: number, waveAmp: number, phase = 0) {
	const hourMs = 3_600_000;
	const latestClosedOpen = Math.floor(nowMs / hourMs) * hourMs - hourMs;
	const rows = [];
	let price = basePrice;
	for (let i = count - 1; i >= 0; i--) {
		const tMs = latestClosedOpen - i * hourMs;
		const step = driftPerBar + Math.sin((count - i) * 0.35 + phase) * waveAmp;
		const o = price;
		const c = Math.max(0.01, o * (1 + step));
		const h = Math.max(o, c) * 1.006;
		const l = Math.min(o, c) * 0.994;
		rows.push({
			t: Math.floor(tMs / 1000),
			o,
			h,
			l,
			c,
			v: 10_000 + (i % 7) * 500,
			sum: 10_000 * c,
		});
		price = c;
	}
	return rows;
}

async function verifyFeedVersions() {
	const clock = Date.now;
	let now = clock();
	let offline = false;
	let missingPremium = false;
	let emptyDirectory = false;
	let calls = 0;
	let reads = 0;
	let price = 100;
	let staleBook = false;
	let staleTicker = false;
	Date.now = () => now;
	const db = createClient({ url: ":memory:" });
	await db.execute("CREATE TABLE positions (symbol TEXT, side TEXT, quantity REAL, exchange TEXT DEFAULT 'binance')");
	const counter = { execute: async (...args: Parameters<typeof db.execute>) => {
		reads++;
		return db.execute(...args);
	} } as Pick<typeof db, "execute">;
	try {
		setMarketBoardTestOverrides({ fetchJson: async (url, ex) => {
			calls++;
			const path = new URL(url).pathname;
			if (ex === "binance") {
				const coin = { symbol: "BBUSDT", baseAsset: "BB", status: "TRADING", quoteAsset: "USDT", marginAsset: "USDT", contractType: "PERPETUAL", underlyingType: "COIN" };
				const stock = { ...coin, baseAsset: "AAPL", symbol: "AAPLUSDT", contractType: "TRADIFI_PERPETUAL", underlyingType: "EQUITY" };
				if (path.endsWith("exchangeInfo")) return { symbols: emptyDirectory ? [] : [coin, stock] };
				if (path.endsWith("fundingInfo")) return [];
				if (path.endsWith("premiumIndex") && missingPremium) throw Error("unavailable");
				return [coin, stock].map(({ symbol }) => ({
					symbol, lastPrice: price, closeTime: staleTicker ? now - 99_000 : now, quoteVolume: 1e8,
					bidPrice: price - 0.01, askPrice: price + 0.01, priceChangePercent: 4,
					time: staleBook && path.endsWith("bookTicker") ? now - 61_000 : now,
					lastFundingRate: 0.001, nextFundingTime: now + 3_600_000,
				}));
			}
			if (ex === "gate") {
				if (offline) throw Error("unavailable");
				return ["BB", "XAU", "KR200", "UNCLASSIFIED"].map((base, i) => ({
					name: base + "_USDT", contract: base + "_USDT", contract_type: ["", "metals", "indices"][i],
					type: "direct", status: "trading", quanto_multiplier: 0.01, total_size: 100, funding_interval: 14400,
					funding_next_apply: Math.floor((now + 3_600_000) / 1000),
					funding_rate: -0.001, last: price, highest_bid: price - 0.02, lowest_ask: price + 0.02,
					volume_24h_quote: 1e8, cur_time: now, create_time: now / 1000 - 3600,
				}));
			}
			if (path.endsWith("candles")) {
				assert.equal(new URL(url).searchParams.get("limit"), "241");
				return { data: Array.from({ length: 241 }, (_, i) => [now - i * 3_600_000, 1, 2, 1, 2, 100, 100, 200, i ? "1" : "0"]) };
			}
			if (path.endsWith("index-tickers")) {
				return { data: ["BB", "XAU", "SOL", "UNCLASSIFIED"].map((base) => ({ instId: base + "-USDT", idxPx: 12, ts: now })) };
			}
			return { data: ["BB", "XAU", "SOL", "UNCLASSIFIED"].map((base, i) => ({
				instId: base + "-USDT-SWAP", state: "live", instCategory: ["3", "4", "1"][i],
				ctType: "linear", settleCcy: "USDT", ctValCcy: base, uly: base + "-USDT", ts: now,
				last: 12, markPx: 12.012, bidPx: 11.99, askPx: 12.01, volCcy24h: 1e7, oiUsd: 1e6,
				fundingRate: 0.0001, fundingTime: now + 3_600_000, nextFundingTime: now + 18_000_000,
			})) };
		} });
		const query = { scope: "cross", board: "cross_arb" } as const;
		const batch = await Promise.all(Array.from({ length: 32 }, () => getMarketBoardSnapshot(query, { db: counter })));
		assert.equal(calls, 13);
		assert.equal(reads, 1);
		assert.ok(batch.every(item => item === batch[0]));
		assert.equal(JSON.parse(serializeBoardSnapshot(batch[0])).crossRows.length, 1);
		assert.equal(batch[0].crossRows[0].venues.okx, undefined);
		assert.equal(batch[0].crossRows[0].longExchange, "gate");
		const all = await fetchAllVenuesBoardSnapshots();
		assert.deepEqual(all.okx.rows.map(r => r.symbol), ["SOL"]);
		assert.equal(all.okx.rows[0].basisBps, 10, "OKX index-tickers must compute genuine mark-vs-index basis");
		assert.deepEqual(all.gate.rows.map(r => r.symbol), ["BB"]);
		assert.equal(all.gate.rows[0].openInterestUsd, 100);
		assert.equal(all.gate.rows[0].listedDays, 0);
		assert.equal(all.okx.rows[0].fundingIntervalHours, 4);
		assert.deepEqual(all.binance.rows.map(r => r.symbol), ["BB"]);
		const equity = await getMarketBoardSnapshot({ scope: "binance", board: "us_equity" }, { activeExchange: "gate" });
		assert.deepEqual(equity.rows.map(r => r.symbol), ["AAPL"]);
		assert.equal(equity.rows[0].assetClass, "us_equity");
		await db.execute("CREATE TABLE tokenized_stock_contract_positions (symbol TEXT, side TEXT, quantity REAL, status TEXT, asset_class TEXT)");
		await db.execute("INSERT INTO tokenized_stock_contract_positions VALUES " +
			"('AAPLUSDT', 'long', 2, 'OPEN', 'tokenized_equity_derivative'), ('BBUSDT', 'short', 1, 'CLOSED', 'tokenized_equity_derivative')");
		await db.execute("INSERT INTO positions VALUES ('AAPL', 'short', 3, 'binance')");
		const active = await getMarketBoardSnapshot({ scope: "binance", board: "us_equity" }, { activeExchange: "binance", db });
		assert.ok(active.rows[0].tags.includes("held"));
		const research = await analyzeBoardPortfolio({
			scope: "binance", symbols: ["AAPL"], assetClass: "us_equity", includeMacro: false,
		}, { db, activeExchange: "binance", candlesReader: async () => [], fundingHistoryReader: async () => [] });
		assert.equal(research.quant.holdingsOverlap.activeHoldingsCount, 1);
		assert.equal(research.quant.holdingsOverlap.overlaps[0].heldSide, "long");
		assert.equal(research.quant.holdingsOverlap.coverage, "complete");
		assert.equal(calls, 13);
		assert.equal((await fetchPublicHourlyCandles("okx", "SOL")).length, 241);

		const momentum = { scope: "binance", board: "momentum_5m" } as const;
		assert.equal((await getMarketBoardSnapshot(momentum)).totalMatched, 0);
		for (let i = 1; i <= 10; i++) {
			now += 30_000;
			price += 1;
			const snap = await getMarketBoardSnapshot(momentum);
			if (i <= 9) assert.equal(snap.totalMatched, 0);
			if (i === 10) assert.equal(snap.rows[0].priceChange5m, 10);
		}
		now += 6 * 3_600_000;
		offline = true;
		price *= 2;
		const degraded = await getMarketBoardSnapshot(query);
		assert.equal(degraded.crossRows.length, 0);
		assert.equal(degraded.venueHealth.gate.ok, false);
		assert.ok(degraded.degradedNotice);
		assert.equal((await getMarketBoardSnapshot(momentum)).totalMatched, 0);

		offline = false;
		now += 31_000;
		missingPremium = true;
		const noFunding = await getMarketBoardSnapshot(query);
		assert.equal(noFunding.crossRows.length, 0);
		assert.ok(noFunding.venueHealth.binance.stale);
		const priceOnly = await getMarketBoardSnapshot({ ...query, board: "cross_spread" });
		assert.equal(priceOnly.crossRows[0].dailyFundingSpreadPct, null);
		assert.equal(priceOnly.crossRows[0].breakEvenDays, null);
		now += 31_000;
		missingPremium = false;
		staleBook = true;
		assert.equal((await getMarketBoardSnapshot(query)).crossRows.length, 0);
		now += 31_000;
		staleTicker = true;
		assert.equal((await fetchVenueBoardSnapshot("binance")).rows.length, 0);
		staleTicker = false;
		staleBook = false;
		now += 31_000;
		const beforeWs = await fetchVenueBoardSnapshot("binance");
		assert.equal(beforeWs.rows[0]?.price, price);
		const callsBeforeWs = calls;
		// P0-1 regression: live WS overlay patch MUST invalidate normalized REST cache immediately without extra REST calls!
		marketBoardRealtimeHub.ingestWsPatches([{ exchange: "binance", nativeContract: "BBUSDT", price: 987.65, observedAt: now + 500 }], now + 500);
		const afterWs = await fetchVenueBoardSnapshot("binance");
		assert.equal(afterWs.rows[0]?.price, 987.65, "WS overlay must bypass stale 20s REST normalized cache");
		assert.equal(calls, callsBeforeWs, "WS overlay merge must NOT trigger extra REST calls");
		marketBoardRealtimeHub.resetForTests();
		emptyDirectory = true;
		now += 16 * 60_000;
		assert.equal((await fetchVenueBoardSnapshot("binance")).rows.length, 0);
	} finally {
		Date.now = clock;
		db.close();
		setMarketBoardTestOverrides();
	}
}

function verifyPairChoice() {
	const a = makeRow({ symbol: "SOL", exchange: "binance", price: 102, fundingRate: -0.0001 });
	const b = makeRow({ symbol: "SOL", exchange: "gate", price: 100, fundingRate: 0.0001 });
	const c = makeRow({ symbol: "SOL", exchange: "okx", price: 110, fundingRate: 0, quoteVolume24h: 1000 });
	const venues = { binance: [a], gate: [b], okx: [c] };
	const [arb] = buildCrossExchangeArbRows(venues);
	assert.equal(arb.longExchange, "binance");
	assert.equal(arb.shortExchange, "gate");
	assert.ok(arb.estimatedRoundTripCostBps > 200);
	assert.ok(arb.breakEvenDays! > 30);
	const [spread] = buildCrossExchangeArbRows(venues, { board: "cross_spread" });
	assert.equal(spread.shortExchange, "okx");
	assert.equal(spread.longExchange, "gate");
	assert.equal(spread.minLegVolume24h, 1000);
	const [liquid] = buildCrossExchangeArbRows(venues, { board: "cross_spread", minVolume24h: 1e6 });
	assert.equal(liquid.shortExchange, "binance");
	assert.equal(liquid.longExchange, "gate");
	assert.ok(liquid.dailyFundingSpreadPct! < 0);
	assert.equal(liquid.breakEvenDays, null);
	for (const invalid of [{ bid: null }, { ask: null }, { spreadBps: null }, { price: 102000 },
		{ observedAt: Date.now() - 30_000 }, { bookAt: Date.now() - 61_000 }, { fundingAt: Date.now() - 80_000 }]) {
		assert.equal(buildCrossExchangeArbRows({ binance: [{ ...a, ...invalid }], gate: [b] }).length, 0);
	}
}

async function verifyAnalysisGuards(db: ReturnType<typeof createClient>, now: number, candles: Record<string, any[]>) {
	const base = { scope: "binance", mode: "rank", symbols: ["SOL"], includeMacro: false, includeHoldings: false, forceRefresh: true };
	const item = { symbol: "SOL", role: "core_long", suggestedWeightPct: 60, executionStyle: "gtx", rationale: "test", keyLevelNote: "test" };
	const answer = { stance: "neutral", headline: "test", summary: "test", riskAlerts: [], allocations: [item], evidenceIds: ["sym-SOL"] };
	const readers = {
		activeExchange: "binance" as const, now: () => now,
		candlesReader: async (_ex: MarketBoardExchange, sym: string) => candles[sym] ?? [],
		fundingHistoryReader: async () => [],
	};
	let calls = 0;
	let running = 0;
	let peak = 0;
	const app = createMarketBoardRoutes(db, () => undefined, {
		...readers,
		llmTransport: async () => {
			calls++;
			peak = Math.max(peak, ++running);
			await new Promise(resolve => setTimeout(resolve, 35));
			running--;
			return { model: "fixture", text: JSON.stringify(answer) };
		},
	});
	const send = async (stream: number, customFocus: string) => {
		const res = await app.request("/ai-analyze?stream=" + stream, {
			method: "POST", body: JSON.stringify({ ...base, customFocus }),
		});
		const text = await res.text();
		if (res.status === 200) assert.ok(text.includes('"llmStatus":"ok"'));
		return res.status;
	};
	for (const stream of [0, 1]) {
		calls = peak = 0;
		const results = await Promise.all(Array.from({ length: 6 }, (_, i) => send(stream, "job" + i)));
		assert.deepEqual(results.sort(), [200, 200, 429, 429, 429, 429]);
		assert.equal(peak, 2);
		assert.equal(calls, 2);
		calls = 0;
		const joined = await Promise.all(Array.from({ length: 6 }, (_, i) => send(i % 2, "same")));
		assert.ok(joined.every(status => status === 200));
		assert.equal(calls, 1);
	}

	let started!: () => void;
	const ready = new Promise<void>(resolve => { started = resolve; });
	let canceled = false;
	const abortApp = createMarketBoardRoutes(db, () => undefined, {
		...readers,
		llmTransport: async ({ signal }) => {
			started();
			await new Promise<void>((resolve, reject) => {
				const timeout = setTimeout(() => reject(Error("abort timeout")), 1_000);
				signal.addEventListener("abort", () => { canceled = true; clearTimeout(timeout); resolve(); }, { once: true });
			});
			throw Error("canceled");
		},
	});
	const controller = new AbortController();
	const response = abortApp.request("/ai-analyze", { method: "POST", signal: controller.signal, body: JSON.stringify(base) });
	await ready;
	controller.abort();
	await response;
	assert.ok(canceled);
	// Also release a slot if an upstream transport does not honor its signal.
	const hanging = createMarketBoardRoutes(db, () => undefined, {
		...readers, modelTimeoutMs: 15, llmTransport: () => new Promise(() => {}),
	});
	for (let i = 0; i < 3; i++) {
		const timedOut = await hanging.request("/ai-analyze", { method: "POST", body: JSON.stringify(base) });
		assert.equal(timedOut.status, 200);
		assert.equal(((await timedOut.json()) as any).report.llmStatus, "fallback_quant_only");
	}
	let entered!: () => void;
	const reading = new Promise<void>(resolve => { entered = resolve; });
	const stalled = createMarketBoardRoutes(db, () => undefined, {
		...readers, candlesReader: async () => { entered(); return new Promise(() => {}); },
	});
	const left = new AbortController();
	const pending = stalled.request("/ai-analyze", { method: "POST", signal: left.signal, body: JSON.stringify(base) });
	await reading;
	left.abort();
	assert.equal((await pending).status, 400);
	assert.deepEqual(await Promise.all([send(0, "free-1"), send(1, "free-2")]), [200, 200]);
	for (const invalid of [
		{ allocations: [{ ...item, symbol: "OTHER" }] },
		{ allocations: [item, item] },
		{ allocations: [{ ...item, role: "watch" }] },
		{ evidenceIds: ["invented"] },
		{ pairIdeas: [{ longSymbol: "SOL", shortSymbol: "SOL", longVenue: "gate", shortVenue: "gate", thesis: "test", riskNote: "test" }] },
	]) {
		const report = await analyzeBoardPortfolio(base, { ...readers,
			llmTransport: async () => ({ model: "fixture", text: JSON.stringify({ ...answer, ...invalid }) }),
		});
		assert.equal(report.llmStatus, "fallback_quant_only");
		assert.equal(report.ai, null);
	}
	const over = await analyzeBoardPortfolio({ ...base, symbols: ["SOL", "BTC"] }, { ...readers,
		llmTransport: async () => ({ model: "fixture", text: JSON.stringify({ ...answer, allocations: [item, { ...item, symbol: "BTC" }] }) }),
	});
	assert.equal(over.ai, null);
	const thirds = await analyzeBoardPortfolio({ ...base, symbols: ["SOL", "BTC", "HYPER"] }, {
		...readers, candlesReader: async () => candles.SOL, llmTransport: async () => ({ model: "fixture", text: "{}" }),
	});
	assert.deepEqual(thirds.quant.features.map(f => f.volatilityParityWeightPct).sort(), [33.3, 33.3, 33.4]);
	let modelCalls = 0;
	const transport = async () => {
		modelCalls++;
		return { model: "fixture", text: JSON.stringify(answer) };
	};
	const missing = await analyzeBoardPortfolio({ ...base, symbols: ["UNKNOWN"] }, { ...readers, llmTransport: transport });
	assert.equal(missing.quant.features[0].price, null);
	assert.equal(missing.quant.features[0].volatilityParityWeightPct, 0);
	assert.equal(modelCalls, 0);
	const shortHistory = await analyzeBoardPortfolio({ ...base, mode: "pair", symbols: ["SOL", "BTC"] }, {
		...readers, candlesReader: async () => candles.SOL.slice(-40), llmTransport: transport,
	});
	assert.equal(shortHistory.llmFallbackReason, "相关性样本不足");
	assert.equal(modelCalls, 0);
	// Exercise the actual SDK error path in the isolated database. The board
	// must honor a 429 locally without writing the trading provider cooldown.
	assert.match(process.env.DATABASE_URL ?? "", /offline-trading-import-/);
	await quantDb.execute("CREATE TABLE IF NOT EXISTS system_config (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL)");
	const original = globalThis.fetch;
	let attempts = 0;
	try {
		// Use the real SDK with an in-process response, including a truncated
		// provider completion. Neither the return nor the saved report may leak it.
		let completions = 0;
		for (const finish of ["length", "stop"]) {
			globalThis.fetch = async () => {
				completions++;
				return Response.json({
					id: "offline", object: "chat.completion", model: "offline-model", created: 1,
					choices: [{ index: 0, finish_reason: finish, message: { role: "assistant",
						content: finish === "stop" ? JSON.stringify(answer) : '{"headline":"PRIVATE_FRAGMENT' } }],
					usage: { prompt_tokens: 100, completion_tokens: 150, total_tokens: 250 },
				});
			};
			const result = await analyzeBoardPortfolio(base, { ...readers, boardDb: db });
			assert.equal(result.llmFinishReason, finish);
			assert.equal(result.llmStatus, finish === "stop" ? "ok" : "fallback_quant_only");
			assert.equal(result.llmFallbackCode, finish === "stop" ? undefined : "json_parse_error");
			assert.deepEqual(result.usage, { inputTokens: 100, outputTokens: 150 });
			const saved = await getSavedPortfolioReport(db, result.id);
			assert.equal(saved?.llmFinishReason, finish);
			assert(!JSON.stringify([saved, result]).includes("PRIVATE_FRAGMENT"));
		}
		assert.equal(completions, 2);
		globalThis.fetch = async () => {
			attempts++;
			return new Response(JSON.stringify({ error: { message: "rate limit", type: "limited" } }), {
				status: 429, headers: { "Content-Type": "application/json" },
			});
		};
		const config = await readRuntimeLlmConfig();
		assert.equal(await providerRetryAt(config), 0);
		const limited = await analyzeBoardPortfolio(base, readers);
		assert.equal(limited.llmStatus, "fallback_quant_only");
		assert.equal(limited.llmAttempted, true);
		const cooling = await analyzeBoardPortfolio(base, readers);
		assert.equal(cooling.llmAttempted, false);
		assert.match(cooling.llmFallbackReason ?? "", /冷却/);
		assert.equal(attempts, 1);
		assert.equal(await providerRetryAt(config), 0);
	} finally {
		globalThis.fetch = original;
	}
	const holdingsRequest = { ...base, includeHoldings: true, forceRefresh: false };
	const unavailable = await analyzeBoardPortfolio(holdingsRequest, { ...readers, llmTransport: transport });
	assert.equal(unavailable.quant.holdingsOverlap.coverage, "unavailable");
	assert.equal(unavailable.quant.holdingsOverlap.checked, false);
	const options = { ...readers, db, llmTransport: transport };
	const first = await analyzeBoardPortfolio(holdingsRequest, options);
	assert.equal(first.quant.features[0].rangePos10d, null);
	assert.equal(first.quant.features[0].fundingCrowdingZ, null);
	assert.equal((await analyzeBoardPortfolio(holdingsRequest, options)).cached, true);
	await db.execute("UPDATE positions SET quantity=1.5");
	assert.equal((await analyzeBoardPortfolio(holdingsRequest, options)).cached, false);
	for (let i = 0; i < 12; i++) {
		await db.execute({ sql: "INSERT INTO positions (symbol, side, quantity) VALUES (?, 'long', 1)", args: ["ASSET" + i] });
	}
	const partial = await analyzeBoardPortfolio(holdingsRequest, options);
	assert.equal(partial.quant.holdingsOverlap.coverage, "partial");
	assert.equal(partial.quant.holdingsOverlap.activeHoldingsCount, 13);
}

async function verifyAnalysisExpiry(venues: Record<MarketBoardExchange, RawVenueSnapshot>) {
	const originalNow = Date.now;
	let now = originalNow();
	Date.now = () => now;
	try {
		const start = now;
		const hourly = makeHourlyCandles(now, 160, 100, 0.0003, 0.01);
		setMarketBoardTestOverrides({
			snapshot: async ex => ({
				...venues[ex],
				rows: venues[ex].rows.map(row => ({ ...row, observedAt: ex === "okx" ? start - 15_000 : start })),
			}),
		});
		let modelCalls = 0;
		const report = await analyzeBoardPortfolio({
			scope: "cross", mode: "cross_arb", symbols: ["SOL"], includeHoldings: false, includeMacro: false, forceRefresh: true,
		}, {
			candlesReader: async () => { now += 26_000; return hourly; },
			fundingHistoryReader: async () => [],
			llmTransport: async () => { modelCalls++; throw Error("unexpected model call"); },
		});
		assert.equal(modelCalls, 0, "The short leg expired while fetching history");
		assert.equal(report.quant.features[0].crossArbSummary, null);
		assert.equal(report.quant.features[0].volatilityParityWeightPct, 0);
	} finally {
		Date.now = originalNow;
		setMarketBoardTestOverrides(undefined);
	}
}

async function verifyMacroIsolation() {
	const originalFetch = globalThis.fetch;
	let requests = 0;
	try {
		globalThis.fetch = async input => {
			requests++;
			const path = new URL(String(input)).pathname;
			const result = path.endsWith("exchangeInfo") ? {
				optionSymbols: ["BTC", "ETH"].map(sym => ({ symbol: sym + "-300101-10-C", expiryDate: Date.now() + 86_400_000 })),
			} : path.endsWith("index") ? { indexPrice: "10" } : [];
			return new Response(JSON.stringify(result));
		};
		const results = await Promise.all(Array.from({ length: 6 }, () => fetchBoardOptionsMacro()));
		assert.ok(results.every(r => r?.btc && r.eth));
		await fetchBoardOptionsMacro();
		assert.equal(requests, 6, "Coalesce option reads, including BTC and ETH public data");
		const cached = await readOptionsMacroContext({ transport: async () => new Response(null, { status: 503 }) });
		assert.equal(cached, null, "Research must never populate the trading macro cache");
	} finally {
		globalThis.fetch = originalFetch;
	}
}

async function verifyPublicQuota() {
	const getTime = Date.now;
	const originalFetch = globalThis.fetch;
	// Simulate a separate quiet minute. Exercise the real admission path,
	// mocking only the public transport (the feed override bypasses quotas).
	let now = getTime() + 61_000;
	const start = now;
	const live = [0, 0];
	let historical = 0;
	const endpoints = new Set<string>();
	try {
		setMarketBoardTestOverrides(undefined);
		Date.now = () => now;
		globalThis.fetch = async (input, init) => {
			const url = new URL(String(input));
			assert.equal(url.host, "fapi.binance.com");
			assert.equal(init?.method, "GET");
			const path = url.pathname;
			endpoints.add(path);
			if (path.endsWith("/klines")) {
				historical += publicWeight(path, { limit: Number(url.searchParams.get("limit")) });
			} else {
				live[Math.floor((now - start) / 60_000)] += publicWeight(path);
			}
			return new Response(path.endsWith("exchangeInfo") ? '{"symbols":[]}' : '[]');
		};
		for (let i = 0; i < 24; i++) {
			now = start + i * 5_000;
			await Promise.all(Array.from({ length: 32 }, () => fetchVenueBoardSnapshot("binance")));
		}
		assert.deepEqual(live, [157, 155]);
		const series = await Promise.allSettled(Array.from({ length: 17 }, (_, i) => fetchPublicHourlyCandles("binance", "ASSET" + i)));
		assert.equal(historical, 32);
		assert.equal(series.filter(x => x.status === "rejected").length, 1);
		assert.equal(endpoints.size, 6);
		for (const group of ["trading", "pendingOrders", "account"] as const) {
			assert.equal(exchangeRateLimiter.isCoolingDown("binance", group), false);
			await exchangeRateLimiter.acquire("binance", group);
		}
	} finally {
		Date.now = getTime;
		globalThis.fetch = originalFetch;
		setMarketBoardTestOverrides(undefined);
	}
}

async function run() {
	process.env.OPENAI_API_KEY = "offline-fixture";
	process.env.OPENAI_BASE_URL = "https://model.invalid/v1";
	process.env.AI_MODEL_NAME = "offline-model";
	const budget = new WeightWindow(100);
	assert.ok(budget.tryReserveSpare(0, 75));
	assert.equal(budget.tryReserveSpare(1, 40), false);
	assert.equal(budget.reserve(2, 25), 0, "rejected board work must not block remaining trading weight");
	assert.ok(budget.tryReserveSpare(60_003, 50));
	const limits = new ExchangeRateLimiter();
	for (const ex of ["binance", "okx", "gate"] as const) {
		const queued = limits.acquire(ex, "ticker");
		assert.equal(limits.tryAcquireSparePublic(ex, "ticker", 1), false);
		await queued;
		assert.ok(limits.tryAcquireSparePublic(ex, "ticker", 1));
		await limits.acquire(ex, "trading");
	}
	assert.equal(limits.tryAcquireSparePublic("binance", "ticker", 900), false);
	await verifyFeedVersions();
	verifyPairChoice();
	const now = Math.floor(Date.now() / 3_600_000) * 3_600_000 + 60_000;

	// 1. ExchangeCapabilities parity across Binance, OKX, Gate.io
	const allCaps = getAllExchangeCapabilities();
	assert.equal(allCaps.binance.supportsBulkFundingRate, true);
	assert.equal(allCaps.binance.supportsBulkOpenInterest, false);
	assert.equal(allCaps.binance.supportsTradFiEquityPerp, true);
	assert.equal(allCaps.okx.supportsBulkFundingRate, true);
	assert.equal(allCaps.okx.supportsBulkOpenInterest, true);
	assert.equal(allCaps.okx.supportsTradFiEquityPerp, false);
	assert.equal(allCaps.gate.supportsBulkFundingRate, true);
	assert.equal(allCaps.gate.supportsBulkOpenInterest, true);
	assert.equal(allCaps.gate.supportsListingTimestamp, true);
	assert.equal(getExchangeCapabilities("gate").supportsTradFiEquityPerp, false);

	// 2. Single-exchange ranking & filtering (stablecoin exclusion, minVol, held badge)
	const sampleRows: MarketBoardRow[] = [
		makeRow({ symbol: "SOL", exchange: "binance", price: 210, priceChange24h: 12.5, quoteVolume24h: 900_000_000, spreadBps: 1.2 }),
		makeRow({ symbol: "SUI", exchange: "binance", price: 4.2, priceChange24h: 18.2, quoteVolume24h: 350_000_000, spreadBps: 2.4, listedDays: 12 }),
		makeRow({ symbol: "USDC", exchange: "binance", price: 1.0, priceChange24h: 0.05, quoteVolume24h: 500_000_000, spreadBps: 0.5 }),
		makeRow({ symbol: "WLD", exchange: "binance", price: 2.1, priceChange24h: -6.5, quoteVolume24h: 120_000_000, spreadBps: 4.5, fundingRate: -0.0008 }),
		makeRow({ symbol: "THIN", exchange: "binance", price: 0.5, priceChange24h: 40.0, quoteVolume24h: 1_000_000, spreadBps: 25.0 }),
	];

	const gainers = filterAndRankSingleBoard(
		sampleRows,
		{ scope: "binance", board: "gainers", minVolume24h: 10_000_000, excludeStablecoins: true, limit: 10 },
		new Set(["SOL"]),
	);
	assert.deepEqual(gainers.rows.map((r) => r.symbol), ["SUI", "SOL"]);
	assert.ok(gainers.rows[1].tags.includes("held"), "held position symbol should be tagged");

	const losers = filterAndRankSingleBoard(sampleRows, { scope: "binance", board: "losers", limit: 10 });
	assert.deepEqual(losers.rows.map((r) => r.symbol), ["WLD"]);

	const newListings = filterAndRankSingleBoard(sampleRows, { scope: "binance", board: "new_listing", limit: 10 });
	assert.deepEqual(newListings.rows.map((r) => r.symbol), ["SUI"]);

	// 3. Cross-3-exchange funding arbitrage math & interval normalization (4h vs 8h!)
	const venueSnapshots: Record<MarketBoardExchange, RawVenueSnapshot> = {
		binance: {
			exchange: "binance",
			rows: [
				// SOL: 8h interval, +0.01% per 8h -> +0.03%/day
				makeRow({ symbol: "SOL", exchange: "binance", price: 210.0, bid: 209.98, ask: 210.02, spreadBps: 1.9, fundingRate: 0.0001, fundingIntervalHours: 8, quoteVolume24h: 900_000_000 }),
				// HYPER: 4h interval, +0.08% per 4h -> +0.48%/day (6 settlements/day!)
				makeRow({ symbol: "HYPER", exchange: "binance", price: 1.85, bid: 1.849, ask: 1.851, spreadBps: 10.8, fundingRate: 0.0008, fundingIntervalHours: 4, quoteVolume24h: 60_000_000 }),
				// BTC
				makeRow({ symbol: "BTC", exchange: "binance", price: 96000, fundingRate: 0.0001, fundingIntervalHours: 8, quoteVolume24h: 5_000_000_000 }),
			],
			health: { exchange: "binance", ok: true, stale: false, coolingDown: false, symbolCount: 3, fetchedAt: now, fundingFetchedAt: now, oiFetchedAt: null, error: null },
		},
		okx: {
			exchange: "okx",
			rows: [
				// SOL: 8h interval, +0.04% per 8h -> +0.12%/day
				makeRow({ symbol: "SOL", exchange: "okx", price: 210.2, bid: 210.18, ask: 210.22, spreadBps: 1.9, fundingRate: 0.0004, fundingIntervalHours: 8, quoteVolume24h: 450_000_000 }),
				// HYPER: 8h interval, -0.02% per 8h -> -0.06%/day (different interval than Binance 4h!)
				makeRow({ symbol: "HYPER", exchange: "okx", price: 1.845, bid: 1.844, ask: 1.846, spreadBps: 10.8, fundingRate: -0.0002, fundingIntervalHours: 8, quoteVolume24h: 45_000_000 }),
				makeRow({ symbol: "BTC", exchange: "okx", price: 96010, fundingRate: 0.00012, fundingIntervalHours: 8, quoteVolume24h: 3_000_000_000 }),
			],
			health: { exchange: "okx", ok: true, stale: false, coolingDown: false, symbolCount: 3, fetchedAt: now, fundingFetchedAt: now, oiFetchedAt: now, error: null },
		},
		gate: {
			exchange: "gate",
			rows: [
				// SOL: 8h interval, -0.01% per 8h -> -0.03%/day (BEST LONG venue for SOL!)
				makeRow({ symbol: "SOL", exchange: "gate", price: 209.9, bid: 209.88, ask: 209.92, spreadBps: 1.9, fundingRate: -0.0001, fundingIntervalHours: 8, quoteVolume24h: 180_000_000 }),
				makeRow({ symbol: "BTC", exchange: "gate", price: 95995, fundingRate: 0.00009, fundingIntervalHours: 8, quoteVolume24h: 1_200_000_000 }),
			],
			health: { exchange: "gate", ok: true, stale: false, coolingDown: false, symbolCount: 2, fetchedAt: now, fundingFetchedAt: now, oiFetchedAt: now, error: null },
		},
	};

	const crossRows = sortCrossExchangeRows(
		buildCrossExchangeArbRows({
			binance: venueSnapshots.binance.rows,
			okx: venueSnapshots.okx.rows,
			gate: venueSnapshots.gate.rows,
		}),
		"cross_arb",
	);

	assert.equal(crossRows.length, 3);
	// HYPER should rank #1: Binance 4h (+0.48%/day) - OKX 8h (-0.06%/day) = +0.54%/day -> 197.1% APR!
	assert.equal(crossRows[0].symbol, "HYPER");
	assert.equal(crossRows[0].longExchange, "okx");
	assert.equal(crossRows[0].shortExchange, "binance");
	assert.equal(crossRows[0].settlementMismatch, true);
	assert.ok(crossRows[0].dailyFundingSpreadPct !== null);
	assert.ok(Math.abs(crossRows[0].dailyFundingSpreadPct - 0.54) < 0.001, `expected 0.54%/day, got ${crossRows[0].dailyFundingSpreadPct}`);
	assert.ok(crossRows[0].breakEvenDays !== null && crossRows[0].breakEvenDays < 1, "fast break-even expected");

	// SOL should pair Gate (Long -0.03%/day) vs OKX (Short +0.12%/day) = +0.15%/day, no mismatch, Grade A!
	const solArb = crossRows.find((r) => r.symbol === "SOL")!;
	assert.equal(solArb.longExchange, "gate");
	assert.equal(solArb.shortExchange, "okx");
	assert.equal(solArb.settlementMismatch, false);
	assert.equal(solArb.liquidityGrade, "A");
	assert.ok(solArb.dailyFundingSpreadPct !== null);
	assert.ok(Math.abs(solArb.dailyFundingSpreadPct - 0.15) < 0.001);

	// 4. Snapshot capability degradation (us_equity on OKX must degrade cleanly)
	setMarketBoardTestOverrides({
		snapshot: async (ex) => venueSnapshots[ex],
	});
	const db = createClient({ url: ":memory:" });
	await db.execute(`CREATE TABLE positions (symbol TEXT, side TEXT, quantity REAL, exchange TEXT DEFAULT 'binance')`);
	await db.execute({ sql: `INSERT INTO positions (symbol, side, quantity) VALUES (?, ?, ?)`, args: ["BTC_USDT", "long", 0.5] });

	await db.execute("INSERT INTO positions VALUES ('SOL_USDT', 'short', 1, 'okx')");
	const eqOnOkx = await getMarketBoardSnapshot({ scope: "okx", board: "us_equity" }, { db, activeExchange: "okx" });
	assert.equal(eqOnOkx.rows.length, 0);
	assert.ok(eqOnOkx.degradedNotice && eqOnOkx.degradedNotice.includes("美股永续"));

	const crossSnap = await getMarketBoardSnapshot({ scope: "cross", board: "cross_arb", limit: 10 }, { db, activeExchange: "binance" });
	assert.equal(crossSnap.scope, "cross");
	assert.equal(crossSnap.crossRows[0].symbol, "HYPER");
	assert.ok(crossSnap.crossRows.find(r => r.symbol === "BTC")?.tags.includes("held"));
	assert.ok(!crossSnap.crossRows.find(r => r.symbol === "SOL")?.tags.includes("held"));
	const switched = await getMarketBoardSnapshot({ scope: "cross", board: "cross_arb" }, { db, activeExchange: "okx" });
	assert.ok(switched.crossRows.find(r => r.symbol === "SOL")?.tags.includes("held"));
	assert.ok(!switched.crossRows.find(r => r.symbol === "BTC")?.tags.includes("held"));

	// 5. Custom Board Presets CRUD
	const saved1 = await saveBoardPreset(db, { name: "跨所高年化套利", scope: "cross", board: "cross_arb", minVolume24h: 20_000_000, limit: 25 });
	assert.equal(saved1.length, 1);
	const loaded = await loadBoardPresets(db);
	assert.equal(loaded[0].name, "跨所高年化套利");
	const afterDel = await deleteBoardPreset(db, loaded[0].id);
	assert.equal(afterDel.length, 0);
	await Promise.all(["SOL", "ETH", "BTC"].map(name => saveBoardPreset(db, { name, scope: "gate", board: "volume" })));
	assert.deepEqual((await loadBoardPresets(db)).map(p => p.name).sort(), ["BTC", "ETH", "SOL"]);
	await db.execute("UPDATE system_config SET value='invalid' WHERE key='market_boards:presets'");
	await assert.rejects(saveBoardPreset(db, { name: "no-overwrite", scope: "gate", board: "volume" }));
	assert.equal((await db.execute("SELECT value FROM system_config WHERE key='market_boards:presets'")).rows[0].value, "invalid");
	await db.execute("DELETE FROM system_config WHERE key='market_boards:presets'");
	assert.deepEqual(await listSavedPortfolioReports(db), []);
	assert.equal((await db.execute("SELECT name FROM sqlite_master WHERE name='market_board_ai_reports'")).rows.length, 0);

	// 6. Portfolio AI Analyzer: Two-stage quant + correlation + holdings overlap + strict zod + evidenceIds + fallback
	clearPortfolioAnalysisCache();
	// SOL and BTC share identical phase -> high 72h correlation >= 0.75! HYPER has opposite phase -> low/negative correlation!
	const candlesMap: Record<string, any[]> = {
		BTC: makeHourlyCandles(now, 160, 90000, 0.0004, 0.012, 0),
		SOL: makeHourlyCandles(now, 160, 190, 0.0008, 0.018, 0.05),
		HYPER: makeHourlyCandles(now, 160, 1.5, 0.001, 0.025, Math.PI),
	};
	const fundingHist = Array.from({ length: 40 }, (_, i) => ({
		t: now - (40 - i) * 8 * 3_600_000,
		r: i === 39 ? 0.0008 : 0.0001 + (i % 3) * 0.00002,
	}));

	const stagesSeen: string[] = [];
	// Gate SOL moves with BTC while the short leg stays flat. Identical
	// returns on both venues would cancel rather than correlate with BTC.
	const quietShort = makeHourlyCandles(now, 160, 190, 0, 0);
	const report = await analyzeBoardPortfolio(
		{ symbols: ["SOL", "HYPER"], scope: "cross", mode: "cross_arb", includeHoldings: true, includeMacro: false },
		{
			db,
			activeExchange: "binance",
			now: () => now,
			candlesReader: async (ex, sym) => ex === "okx" && sym === "SOL" ? quietShort : candlesMap[sym] || [],
			fundingHistoryReader: async () => fundingHist,
			onStage: (evt) => stagesSeen.push(evt.stage),
			llmTransport: async () => ({
				model: "mock-deepseek-flash",
				finishReason: "stop",
				inputTokens: 600,
				outputTokens: 320,
				text: JSON.stringify({
					stance: "market_neutral",
					headline: "推荐 HYPER 与 SOL 跨所中性套利，注意 HYPER 结算周期错配",
					summary: "HYPER 跨所日化费率差达 0.54%，回本周期极短，但存在 4h/8h 结算错配需控制仓位；SOL 流动性为 A 级，适合作为底仓。",
					riskAlerts: ["HYPER 存在 Binance(4h) 与 OKX(8h) 结算周期错配风险", "SOL 与当前 BTC 多单高度正相关，方向性敞口需严格对冲"],
					allocations: [
						{
							symbol: "SOL",
							role: "hedge_long",
							suggestedWeightPct: 60,
							executionStyle: "gtx",
							rationale: "A 级流动性，Gate 做多 / OKX 做空净年化稳定。",
							keyLevelNote: "关注 209.5–210.5 区间双边挂单对齐",
							venueHint: "多Gate/空OKX",
						},
						{
							symbol: "HYPER",
							role: "core_long",
							suggestedWeightPct: 40,
							executionStyle: "gtx",
							rationale: "归一化费率差显著，但盘口点差偏宽，宜小仓分批。",
							keyLevelNote: "严格控制双腿入场滑点不超过 12bps",
							venueHint: "多OKX/空Binance",
						},
					],
					pairIdeas: [
						{
							longSymbol: "HYPER",
							shortSymbol: "HYPER",
							longVenue: "OKX",
							shortVenue: "Binance",
							thesis: "跨所费率套利收割 0.54%/日净利差",
							riskNote: "若 Binance 4h 费率快速回落至 0.01% 以下则双边离场",
						},
					],
					evidenceIds: ["correlation-matrix", "sym-SOL", "sym-HYPER", "fabricated-id-should-be-stripped"],
				}),
			}),
		},
	);

	assert.deepEqual(stagesSeen, ["quant", "complete"], "two-stage quant -> complete events must fire in order");
	assert.equal(report.llmStatus, "ok");
	assert.equal(report.model, "mock-deepseek-flash");
	assert.equal(report.quant.holdingsOverlap.checked, true);
	assert.equal(report.quant.holdingsOverlap.activeHoldingsCount, 1);
	assert.ok(
		report.quant.holdingsOverlap.overlaps.some((o) => o.candidateSymbol === "SOL" && o.heldSymbol === "BTC" && o.highOverlap),
		"SOL should trigger high 72h correlation overlap warning against held BTC long",
	);
	assert.ok(report.ai !== null);
	assert.ok(!report.ai!.evidenceIds.includes("fabricated-id-should-be-stripped"), "fabricated evidence IDs must be stripped");
	assert.ok(report.ai!.evidenceIds.includes("sym-SOL"));

	// Check saved history & cache hit
	const history = await listSavedPortfolioReports(db, 10);
	assert.equal(history.length, 1);
	const loadedReport = await getSavedPortfolioReport(db, report.id);
	assert.equal(loadedReport?.id, report.id);
	assert.equal(loadedReport?.llmSchemaVersion, 1);
	assert.equal(loadedReport?.llmFinishReason, "stop");
	assert.equal(loadedReport?.llmAttempted, true);
	assert.deepEqual(loadedReport?.usage, { inputTokens: 600, outputTokens: 320 });

	const cachedHit = await analyzeBoardPortfolio(
		{ symbols: ["SOL", "HYPER"], scope: "cross", mode: "cross_arb", includeHoldings: true, includeMacro: false },
		{ db, activeExchange: "binance", now: () => now + 5_000 },
	);
	assert.equal(cachedHit.cached, true, "identical ordered basket within 60s must hit cache");
	assert.equal(cachedHit.llmAttempted, false);
	assert.equal(report.llmAttempted, true, "cache hits must not mutate the saved report");

	// Reordered basket or different principal must NOT falsely hit another cache entry.
	const reorderedMiss = await analyzeBoardPortfolio(
		{ symbols: ["HYPER", "SOL"], scope: "cross", mode: "cross_arb", includeHoldings: true, includeMacro: false },
		{
			db,
			activeExchange: "binance",
			now: () => now + 5_000,
			candlesReader: async (_ex, sym) => candlesMap[sym] || [],
			fundingHistoryReader: async () => fundingHist,
			llmTransport: async () => {
				throw new Error("simulated miss");
			},
		},
	);
	assert.equal(reorderedMiss.cached, false, "reordered basket must not falsely hit cache");

	const otherPrincipalMiss = await analyzeBoardPortfolio(
		{ symbols: ["SOL", "HYPER"], scope: "cross", mode: "cross_arb", includeHoldings: true, includeMacro: false },
		{
			db,
			activeExchange: "binance",
			principalKey: "principal-B",
			now: () => now + 5_000,
			candlesReader: async (_ex, sym) => candlesMap[sym] || [],
			fundingHistoryReader: async () => fundingHist,
			llmTransport: async () => {
				throw new Error("simulated miss");
			},
		},
	);
	assert.equal(otherPrincipalMiss.cached, false, "different principal must not hit another user's cache");

	// Graceful LLM fallback test
	const fallbackReport = await analyzeBoardPortfolio(
		{ symbols: ["SOL", "HYPER"], scope: "cross", mode: "rank", includeHoldings: false, includeMacro: false, forceRefresh: true },
		{
			db,
			activeExchange: "binance",
			now: () => now,
			candlesReader: async (_ex, sym) => candlesMap[sym] || [],
			fundingHistoryReader: async () => fundingHist,
			llmTransport: async () => {
				throw new Error("simulated provider 429");
			},
		},
	);
	assert.equal(fallbackReport.llmStatus, "fallback_quant_only");
	assert.equal(fallbackReport.ai, null);
	assert.ok(fallbackReport.quant.features.length === 2, "deterministic quant report must still succeed when LLM fails");

	assert.equal(await deleteSavedPortfolioReport(db, report.id), true);

	// 7. HTTP Route contract & auth security test
	const app = createMarketBoardRoutes(
		db,
		(c) => (c.req.header("Authorization") === "Bearer ok-token" ? undefined : c.json({ success: false, message: "未授权" }, 401)),
		{
			activeExchange: "binance",
			candlesReader: async (_ex, sym) => candlesMap[sym] || [],
			fundingHistoryReader: async () => fundingHist,
			llmTransport: async () => ({
				model: "mock-model",
				text: JSON.stringify({
					stance: "neutral",
					headline: "测试路由研报",
					summary: "仅用于路由集成验证。",
					riskAlerts: ["测试风险提示"],
					allocations: [
						{ symbol: "SOL", role: "watch", suggestedWeightPct: 0, executionStyle: "wait", rationale: "观察", keyLevelNote: "210" },
					],
					evidenceIds: ["sym-SOL"],
				}),
			}),
		},
	);

	const unauthRes = await app.request("/snapshot?scope=binance&board=gainers");
	assert.equal(unauthRes.status, 401);

	const authHeaders = { Authorization: "Bearer ok-token" };
	const metaRes = await app.request("/meta", { headers: authHeaders });
	assert.equal(metaRes.status, 200);
	const metaJson = (await metaRes.json()) as any;
	assert.equal(metaJson.success, true);
	assert.equal(metaJson.capabilities.okx.supportsBulkOpenInterest, true);

	const snapRes = await app.request("/snapshot?scope=cross&board=cross_arb", { headers: authHeaders });
	assert.equal(snapRes.status, 200);
	const snapJson = (await snapRes.json()) as any;
	assert.equal(snapJson.snapshot.crossRows[0].symbol, "HYPER");

	const sseAnalyzeRes = await app.request("/ai-analyze?stream=1", {
		method: "POST",
		headers: { ...authHeaders, "Content-Type": "application/json", Accept: "text/event-stream" },
		body: JSON.stringify({ symbols: ["SOL"], scope: "binance", mode: "rank", includeHoldings: false, includeMacro: false, forceRefresh: true }),
	});
	assert.equal(sseAnalyzeRes.status, 200);
	const sseText = await sseAnalyzeRes.text();
	assert.ok(sseText.includes("event: quant"), "SSE analyze response must emit quant stage");
	assert.ok(sseText.includes("event: complete"), "SSE analyze response must emit complete stage");

	assert.ok(sseText.includes('"llmStatus":"ok"'));
	const subscriptions = Array.from({ length: 32 }, () => new AbortController());
	const streams = await Promise.all(subscriptions.map(controller => app.request("/stream?scope=cross", {
		headers: authHeaders, signal: controller.signal,
	})));
	assert.ok(streams.every(response => response.status === 200));
	assert.equal((await app.request("/stream?scope=cross", { headers: authHeaders })).status, 503);
	await Promise.all(streams.map(async (stream, i) => {
		const reader = stream.body!.getReader();
		const first = await reader.read();
		assert.match(new TextDecoder().decode(first.value), /event: snapshot/);
		subscriptions[i].abort();
		await reader.cancel();
	}));
	const meta = await (await app.request("/meta", { headers: authHeaders })).json() as any;
	assert.equal(meta.limits.activeSseClients, 0);
	const burst = await Promise.all(Array.from({ length: 40 }, () => app.request("/snapshot?scope=cross", { headers: authHeaders })));
	assert.equal(burst.filter(r => r.status === 429).length, 8);
	assert.equal(burst.filter(r => r.status === 200).length, 32);
	await verifyAnalysisGuards(db, now, candlesMap);
	await verifyAnalysisExpiry(venueSnapshots);
	await verifySelectionConsistencyM20(db, now, candlesMap, fundingHist);
	await verifyUsabilityM20Batch02(db, now, candlesMap, fundingHist);
	await verifyCuratedAndRegistryBatch03(db, now);
	await verifyLabHandoffAndForwardEvalBatch04(db, now);
	await verifyRealtimeHubFormulaAndSseV2Batch05(db, now);
	await verifyMacroIsolation();
	await verifyPublicQuota();
	db.close();
	quantDb.close();
	setMarketBoardTestOverrides(undefined);
	console.log("PASS marketBoards.test.ts");
}

async function verifySelectionConsistencyM20(
	db: Pick<ReturnType<typeof createClient>, "execute">,
	now: number,
	candlesMap: Record<string, any[]>,
	fundingHist: any[],
) {
	clearSelectionStore();
	clearPortfolioAnalysisCache();

	// Construct fixed 3-venue snapshot where:
	// - On cross_spread (with 20M/5bps filter), DRIFT selects long=binance (100.0) / short=gate (100.6)
	//   while OKX has higher price (101.2) but fails 5bps spread filter (spread=15bps)
	//   and on cross_arb (funding), DRIFT prefers long=gate (-0.0005) / short=binance (+0.0008) (REVERSED!).
	// - Non-ASCII native symbol "龙虾" exists on Binance & Gate.
	let driftFundingFlipped = false;
	const liveNow = Date.now();
	const makeVenues = (): Record<MarketBoardExchange, RawVenueSnapshot> => ({
		binance: {
			exchange: "binance",
			rows: [
				makeRow({
					symbol: "DRIFT", exchange: "binance", price: 100.0, bid: 99.99, ask: 100.01, spreadBps: 2.0,
					quoteVolume24h: 80_000_000, fundingRate: driftFundingFlipped ? -0.0006 : 0.0008, observedAt: liveNow,
				}),
				makeRow({
					symbol: "龙虾", exchange: "binance", price: 2.0, bid: 1.999, ask: 2.001, spreadBps: 10.0,
					quoteVolume24h: 35_000_000, fundingRate: 0.0005, observedAt: liveNow,
				}),
			],
			health: { exchange: "binance", ok: true, stale: false, coolingDown: false, symbolCount: 2, fetchedAt: liveNow, fundingFetchedAt: liveNow, oiFetchedAt: null, error: null },
		},
		okx: {
			exchange: "okx",
			rows: [
				makeRow({
					symbol: "DRIFT", exchange: "okx", price: 101.2, bid: 101.12, ask: 101.28, spreadBps: 15.8,
					quoteVolume24h: 5_000_000, fundingRate: 0.0001, observedAt: liveNow,
				}),
			],
			health: { exchange: "okx", ok: true, stale: false, coolingDown: false, symbolCount: 1, fetchedAt: liveNow, fundingFetchedAt: liveNow, oiFetchedAt: liveNow, error: null },
		},
		gate: {
			exchange: "gate",
			rows: [
				makeRow({
					symbol: "DRIFT", exchange: "gate", price: 100.6, bid: 100.59, ask: 100.61, spreadBps: 2.0,
					quoteVolume24h: 70_000_000, fundingRate: driftFundingFlipped ? 0.0007 : -0.0005, observedAt: liveNow,
				}),
				makeRow({
					symbol: "龙虾", exchange: "gate", price: 2.02, bid: 2.018, ask: 2.022, spreadBps: 19.8,
					quoteVolume24h: 25_000_000, fundingRate: -0.0003, observedAt: liveNow,
				}),
			],
			health: { exchange: "gate", ok: true, stale: false, coolingDown: false, symbolCount: 2, fetchedAt: liveNow, fundingFetchedAt: liveNow, oiFetchedAt: liveNow, error: null },
		},
	});

	setMarketBoardTestOverrides({ snapshot: async (ex) => makeVenues()[ex] });

	// 1. Filtered cross_spread selects DRIFT as long=binance / short=gate (NOT okx, NOT reversed funding legs)
	const spreadSnap = await getMarketBoardSnapshot(
		{ scope: "cross", board: "cross_spread", minVolume24h: 20_000_000, maxSpreadBps: 5, excludeStablecoins: true, limit: 30 },
		{ db, activeExchange: "binance" },
	);
	const driftSpread = spreadSnap.crossRows.find(r => r.symbol === "DRIFT");
	assert.ok(driftSpread?.selectionId, "cross_spread row must carry selectionId");
	assert.equal(driftSpread!.longExchange, "binance");
	assert.equal(driftSpread!.shortExchange, "gate");

	// 2. Unfiltered cross_arb selects DRIFT in REVERSED direction (long=gate / short=binance) AND includes 龙虾
	const arbSnap = await getMarketBoardSnapshot(
		{ scope: "cross", board: "cross_arb", excludeStablecoins: true, limit: 30 },
		{ db, activeExchange: "binance" },
	);
	const driftArb = arbSnap.crossRows.find(r => r.symbol === "DRIFT");
	const lobsterArb = arbSnap.crossRows.find(r => r.symbol === "龙虾");
	assert.ok(driftArb?.selectionId && lobsterArb?.selectionId);
	assert.equal(driftArb!.longExchange, "gate");
	assert.equal(driftArb!.shortExchange, "binance");
	assert.notEqual(driftSpread!.candidateKey, driftArb!.candidateKey, "reversed direction must produce distinct candidateKey");
	assert.equal(normalizeBoardSymbol("龙虾_USDT"), "龙虾");

	// 3. Analyzing the cross_spread selectionId MUST preserve long=binance / short=gate (ZERO silent swap/reversal!)
	const spreadReport = await analyzeBoardPortfolio(
		{
			symbols: ["DRIFT"],
			selectionIds: [driftSpread!.selectionId!],
			manifestVersion: 2,
			scope: "cross",
			mode: "cross_arb",
			includeHoldings: false,
			includeMacro: false,
		},
		{
			db,
			activeExchange: "binance",
			principalKey: "user-1",
			now: () => now,
			candlesReader: async () => candlesMap.SOL,
			fundingHistoryReader: async () => fundingHist,
			llmTransport: async () => ({
				model: "mock-m20",
				text: JSON.stringify({
					stance: "market_neutral",
					headline: "DRIFT 价差组合核验",
					summary: "锁定 Binance 多 / Gate 空方向一致。",
					riskAlerts: ["注意双腿基差变化"],
					allocations: [
						{ symbol: "DRIFT", role: "hedge_long", suggestedWeightPct: 50, executionStyle: "gtx", rationale: "保持原锁定方向", keyLevelNote: "100.0/100.6", venueHint: "多Binance/空Gate" },
					],
					pairIdeas: [
						{ longSymbol: "DRIFT", shortSymbol: "DRIFT", longVenue: "Binance", shortVenue: "Gate", thesis: "保持原腿", riskNote: "价差收敛" },
					],
					evidenceIds: ["sym-DRIFT"],
				}),
			}),
		},
	);
	assert.equal(spreadReport.llmStatus, "ok");
	assert.equal(spreadReport.quant.features[0].crossArbSummary?.longExchange, "binance", "must keep locked longExchange=binance");
	assert.equal(spreadReport.quant.features[0].crossArbSummary?.shortExchange, "gate", "must keep locked shortExchange=gate");
	assert.equal(spreadReport.quant.selectionAudit?.legacyReselected, false);

	// 4. Analyzing non-ASCII native symbol 龙虾 must NOT drop it silently!
	const lobsterReport = await analyzeBoardPortfolio(
		{
			symbols: ["龙虾"],
			selectionIds: [lobsterArb!.selectionId!],
			manifestVersion: 2,
			scope: "cross",
			mode: "cross_arb",
			includeHoldings: false,
			includeMacro: false,
		},
		{
			db,
			activeExchange: "binance",
			principalKey: "user-1",
			now: () => now,
			candlesReader: async () => candlesMap.SOL,
			fundingHistoryReader: async () => fundingHist,
			llmTransport: async () => { throw new Error("skip llm"); },
		},
	);
	assert.deepEqual(lobsterReport.symbols, ["龙虾"]);
	assert.equal(lobsterReport.quant.features[0].symbol, "龙虾");
	assert.equal(lobsterReport.quant.features[0].crossArbSummary?.longExchange, "gate");
	assert.equal(lobsterReport.quant.features[0].crossArbSummary?.shortExchange, "binance");

	// 5. Funding direction flips after selection -> resolve MUST keep original legs + flag no_longer_matches + offer alternate
	driftFundingFlipped = true;
	const flippedResolve = await resolveBoardSelections(
		{ selectionIds: [driftArb!.selectionId!], scope: "cross" },
		{ principalKey: "user-1", now: liveNow },
	);
	const flippedItem = flippedResolve.response.items[0];
	assert.equal(flippedItem.status, "no_longer_matches");
	assert.equal(flippedItem.reasonCode, "funding_direction_reversed");
	assert.equal(flippedItem.current?.longExchange, "gate", "original locked long leg must NOT auto-flip");
	assert.equal(flippedItem.current?.shortExchange, "binance", "original locked short leg must NOT auto-flip");
	assert.equal(flippedItem.alternateCandidate?.summary.longExchange, "binance", "alternate direction offered explicitly");

	// 6. HTTP route /selections/resolve + forged field rejection + 413 actual byte limit + expired selectionId
	const routeApp = createMarketBoardRoutes(
		db,
		(c) => (c.req.header("Authorization")?.startsWith("Bearer ") ? undefined : c.json({ success: false }, 401)),
		{ activeExchange: "binance", candlesReader: async () => candlesMap.SOL, fundingHistoryReader: async () => fundingHist },
	);
	const forgedRes = await routeApp.request("/selections/resolve", {
		method: "POST",
		headers: { Authorization: "Bearer tok-a", "Content-Type": "application/json" },
		body: JSON.stringify({ selectionIds: [driftArb!.selectionId!], price: 99999 }),
	});
	assert.equal(forgedRes.status, 400, "client-forged price must be rejected");

	const forgedCaseRes = await routeApp.request("/selections/resolve", {
		method: "POST",
		headers: { Authorization: "Bearer tok-a", "Content-Type": "application/json" },
		body: JSON.stringify({ selectionIds: [driftArb!.selectionId!], PrincipalKey: "hijack" }),
	});
	assert.equal(forgedCaseRes.status, 400, "unknown/case-varied fields must be rejected by strict allowlist");

	// Pure-punctuation symbol rejected; valid Unicode preserved
	assert.equal(normalizeBoardSymbol("___"), null);
	assert.equal(normalizeBoardSymbol(".."), null);
	assert.equal(normalizeBoardSymbol("BTC..ETH"), null);

	// Duplicate-symbol selectionIds with conflicting directions must be explicitly rejected (never silently dropped)
	const dupRes = await routeApp.request("/ai-analyze", {
		method: "POST",
		headers: { Authorization: "Bearer tok-a", "Content-Type": "application/json" },
		body: JSON.stringify({
			symbols: ["DRIFT"],
			selectionIds: [driftSpread!.selectionId!, driftArb!.selectionId!],
			scope: "cross",
			mode: "cross_arb",
		}),
	});
	assert.equal(dupRes.status, 422, "duplicate-symbol conflicting selectionIds must return 422");

	// Scope mismatch on selectionId must not silently cross-resolve
	const scopeMismatchRes = await routeApp.request("/selections/resolve", {
		method: "POST",
		headers: { Authorization: "Bearer tok-a", "Content-Type": "application/json" },
		body: JSON.stringify({ selectionIds: [driftSpread!.selectionId!], scope: "binance", assetClass: "us_equity" }),
	});
	assert.equal(scopeMismatchRes.status, 200);
	const scopeMismatchJson = (await scopeMismatchRes.json()) as any;
	assert.equal(scopeMismatchJson.items[0].status, "unavailable");
	assert.equal(scopeMismatchJson.items[0].reasonCode, "asset_class_mismatch");

	// Route-level multi-principal concurrent isolation: two tokens running concurrently must NOT share job or cache
	let concurrentCalls = 0;
	const multiPrincipalApp = createMarketBoardRoutes(
		db,
		(c) => (c.req.header("Authorization")?.startsWith("Bearer ") ? undefined : c.json({ success: false }, 401)),
		{
			activeExchange: "binance",
			candlesReader: async () => candlesMap.SOL,
			fundingHistoryReader: async () => fundingHist,
			llmTransport: async () => {
				concurrentCalls++;
				await new Promise((r) => setTimeout(r, 40));
				return {
					model: "mock-iso",
					text: JSON.stringify({
						stance: "neutral",
						headline: "多主体并发隔离",
						summary: "隔离校验通过。",
						riskAlerts: ["无"],
						allocations: [{ symbol: "DRIFT", role: "watch", suggestedWeightPct: 0, executionStyle: "wait", rationale: "观察", keyLevelNote: "100" }],
						evidenceIds: ["sym-DRIFT"],
					}),
				};
			},
		},
	);
	const [pa, pb] = await Promise.all([
		multiPrincipalApp.request("/ai-analyze", {
			method: "POST",
			headers: { Authorization: "Bearer user-alpha", "Content-Type": "application/json" },
			body: JSON.stringify({ symbols: ["DRIFT"], selectionIds: [driftSpread!.selectionId!], scope: "cross", mode: "cross_arb", includeHoldings: false, includeMacro: false }),
		}),
		multiPrincipalApp.request("/ai-analyze", {
			method: "POST",
			headers: { Authorization: "Bearer user-beta", "Content-Type": "application/json" },
			body: JSON.stringify({ symbols: ["DRIFT"], selectionIds: [driftSpread!.selectionId!], scope: "cross", mode: "cross_arb", includeHoldings: false, includeMacro: false }),
		}),
	]);
	assert.equal(pa.status, 200);
	assert.equal(pb.status, 200);
	assert.equal(concurrentCalls, 2, "two distinct principals must not share in-flight analysis jobs");
	const aId = ((await pa.json()) as { report: { id: string } }).report.id;
	const bId = ((await pb.json()) as { report: { id: string } }).report.id;
	assert.notEqual(aId, bId);
	const authA = { Authorization: "Bearer user-alpha" };
	const authB = { Authorization: "Bearer user-beta" };
	const aList = await multiPrincipalApp.request("/ai-reports", { headers: authA });
	assert.deepEqual(((await aList.json()) as { reports: { id: string }[] }).reports.map(r => r.id), [aId]);
	assert.equal((await multiPrincipalApp.request(`/ai-reports/${aId}`, { headers: authB })).status, 404);
	assert.equal((await multiPrincipalApp.request(`/ai-reports/${aId}`, { headers: authB, method: "DELETE" })).status, 404);
	assert.equal((await multiPrincipalApp.request(`/ai-reports/${aId}`, { headers: authA })).status, 200);
	const scopedResearch = createBoardResearchRoutes(db, () => undefined, { activeExchange: "binance" });
	const spoof = await scopedResearch.request("/manifests", {
		method: "POST", headers: { ...authB, "Content-Type": "application/json" },
		body: JSON.stringify({ scope: "cross", board: "cross_arb", mode: "cross_arb", reportId: aId }),
	});
	assert.equal(spoof.status, 422, "foreign report is indistinguishable from missing, even on manifest creation");
	assert.equal((await multiPrincipalApp.request(`/ai-reports/${aId}`, { headers: authA, method: "DELETE" })).status, 200);
	assert.equal((await multiPrincipalApp.request(`/ai-reports/${bId}`, { headers: authB })).status, 200);

	const expiredRes = await routeApp.request("/selections/resolve", {
		method: "POST",
		headers: { Authorization: "Bearer tok-a", "Content-Type": "application/json" },
		body: JSON.stringify({ selectionIds: ["sel_deadbeef00001111"] }),
	});
	assert.equal(expiredRes.status, 200);
	const expiredJson = (await expiredRes.json()) as any;
	assert.equal(expiredJson.items[0].status, "selection_expired");

	const hugeRes = await routeApp.request("/selections/resolve", {
		method: "POST",
		headers: { Authorization: "Bearer tok-a", "Content-Type": "application/json" },
		body: JSON.stringify({ selectionIds: ["sel_deadbeef00001111"], pad: "x".repeat(20_000) }),
	});
	assert.equal(hugeRes.status, 413, "oversized body must return 413 even without Content-Length");

	const hugePresetRes = await routeApp.request("/presets", {
		method: "POST",
		headers: { Authorization: "Bearer tok-a", "Content-Type": "application/json" },
		body: JSON.stringify({ name: "x".repeat(20_000) }),
	});
	assert.equal(hugePresetRes.status, 413, "oversized preset body must return 413");

	clearSelectionStore();
	clearPortfolioAnalysisCache();
}

async function verifyUsabilityM20Batch02(
	db: Pick<ReturnType<typeof createClient>, "execute">,
	now: number,
	candlesMap: Record<string, any[]>,
	fundingHist: any[],
) {
	clearSelectionStore();
	clearPortfolioAnalysisCache();

	const liveNow = Date.now();
	const venues: Record<MarketBoardExchange, RawVenueSnapshot> = {
		binance: {
			exchange: "binance",
			rows: [
				makeRow({
					symbol: "SOL", exchange: "binance", price: 150, bid: 149.95, ask: 150.05, spreadBps: 6.7,
					quoteVolume24h: 800_000_000, fundingRate: 0.0006, amplitude24hPct: 12.5, listedDays: 400, observedAt: liveNow,
				}),
				makeRow({
					symbol: "NOCANDLE", exchange: "binance", price: 5, bid: 4.99, ask: 5.01, spreadBps: 40,
					quoteVolume24h: 40_000_000, fundingRate: 0.0002, amplitude24hPct: 28.4, listedDays: 12, observedAt: liveNow,
				}),
				makeRow({
					symbol: "BTC", exchange: "binance", price: 50000, bid: 49999, ask: 50001, spreadBps: 0.4,
					quoteVolume24h: 1_000_000_000, fundingRate: 0.0001, amplitude24hPct: 4, listedDays: 900, observedAt: liveNow,
				}),
			],
			health: { exchange: "binance", ok: true, stale: false, coolingDown: false, symbolCount: 3, fetchedAt: liveNow, fundingFetchedAt: liveNow, oiFetchedAt: null, error: null },
		},
		okx: {
			exchange: "okx",
			rows: [
				makeRow({
					symbol: "SOL", exchange: "okx", price: 150.4, bid: 150.35, ask: 150.45, spreadBps: 6.6,
					quoteVolume24h: 500_000_000, fundingRate: -0.0002, observedAt: liveNow,
				}),
				makeRow({
					symbol: "NOCANDLE", exchange: "okx", price: 5.08, bid: 5.05, ask: 5.11, spreadBps: 118,
					quoteVolume24h: 25_000_000, fundingRate: -0.0001, observedAt: liveNow,
				}),
			],
			health: { exchange: "okx", ok: true, stale: false, coolingDown: false, symbolCount: 2, fetchedAt: liveNow, fundingFetchedAt: liveNow, oiFetchedAt: liveNow, error: null },
		},
		gate: {
			exchange: "gate",
			rows: [
				makeRow({
					symbol: "SOL", exchange: "gate", price: 149.8, bid: 149.75, ask: 149.85, spreadBps: 6.7,
					quoteVolume24h: 200_000_000, fundingRate: 0.0001, observedAt: liveNow,
				}),
			],
			health: { exchange: "gate", ok: true, stale: false, coolingDown: false, symbolCount: 1, fetchedAt: liveNow, fundingFetchedAt: liveNow, oiFetchedAt: liveNow, error: null },
		},
	};
	setMarketBoardTestOverrides({ snapshot: async (ex) => venues[ex] });

	// 1. Pure quant preview endpoint (/quant/preview) MUST run ZERO LLM calls, tolerate partial missing candles,
	//    report quantCoverage, and mark cross-venue candleSourceScope as long_leg_reference_only.
	let llmCalls = 0;
	const app = createMarketBoardRoutes(
		db,
		(c) => (c.req.header("Authorization")?.startsWith("Bearer ") ? undefined : c.json({ success: false }, 401)),
		{
			activeExchange: "binance",
			candlesReader: async (ex, sym) => sym !== "SOL" ? [] : ex === "binance" ? candlesMap.BTC : candlesMap.SOL,
			fundingHistoryReader: async (_ex, sym) => (sym === "SOL" ? fundingHist : []),
			llmTransport: async () => {
				llmCalls++;
				throw new Error("should_never_invoke_llm_in_quant_preview");
			},
		},
	);
	const previewRes = await app.request("/quant/preview", {
		method: "POST",
		headers: { Authorization: "Bearer batch02-u1", "Content-Type": "application/json" },
		body: JSON.stringify({
			symbols: ["SOL", "NOCANDLE"],
			scope: "cross",
			mode: "cross_arb",
			includeHoldings: false,
			includeMacro: false,
		}),
	});
	assert.equal(previewRes.status, 200);
	assert.equal(llmCalls, 0, "/quant/preview must make zero LLM calls");
	const previewJson = (await previewRes.json()) as any;
	assert.equal(previewJson.success, true);
	assert.equal(previewJson.quant.quantCoverage.total, 2);
	assert.equal(previewJson.quant.quantCoverage.complete, 1);
	assert.deepEqual(previewJson.quant.quantCoverage.missingSymbols.map((m: any) => m.symbol), ["NOCANDLE"]);
	const solFeat = previewJson.quant.features.find((f: any) => f.symbol === "SOL");
	const missFeat = previewJson.quant.features.find((f: any) => f.symbol === "NOCANDLE");
	assert.equal(solFeat.candleSourceScope, "long_leg_reference_only");
	assert.equal(solFeat.candleSourceVenue, "okx");
	assert.equal(solFeat.volatilityParityWeightPct, 100, "remaining valid symbol keeps full valid parity weight");
	assert.equal(missFeat.candleSourceScope, "unavailable");
	assert.equal(missFeat.volatilityParityWeightPct, 0);

	// Single-venue preview marks exact_single candle source
	const singlePrevRes = await app.request("/quant/preview", {
		method: "POST",
		headers: { Authorization: "Bearer batch02-u1", "Content-Type": "application/json" },
		body: JSON.stringify({ symbols: ["SOL"], scope: "binance", mode: "rank", includeHoldings: false, includeMacro: false }),
	});
	const singlePrevJson = (await singlePrevRes.json()) as any;
	assert.equal(singlePrevJson.quant.features[0].candleSourceScope, "exact_single");
	assert.equal(singlePrevJson.quant.features[0].candleSourceVenue, "binance");

	// Optional venue annotations are often null in otherwise valid JSON. A transport
	// may not synthesize missing legs, extend the evidence set or retry a paid request.
	const validAllocation = { symbol: "SOL", role: "core_long", suggestedWeightPct: 40, executionStyle: "gtx",
		rationale: "观察流动性", keyLevelNote: "观察支撑", venueHint: null };
	const validAnswer = { stance: "neutral", headline: "观察", summary: "仅用于研究", riskAlerts: [],
		allocations: [validAllocation], pairIdeas: null, evidenceIds: ["sym-SOL"] };
	let validationCalls = 0;
	let format = "";
	// Provide a complete history for the rank examples, including the symbol
	// whose missing data blocked model use in the earlier preview.
	const rankHistory: typeof candlesMap = { ...candlesMap, NOCANDLE: makeHourlyCandles(now, 160, 5, 0.0003, 0.012, 0.1) };
	const analyzeFixture = (value: unknown, symbols = ["SOL"]) => analyzeBoardPortfolio(
		{ symbols, scope: "binance", mode: "rank", includeHoldings: false, includeMacro: false, forceRefresh: true },
		{
			now: () => now, activeExchange: "binance",
			candlesReader: async (_, symbol) => rankHistory[symbol] ?? [], fundingHistoryReader: async () => fundingHist,
			llmTransport: async ({ system, prompt }) => {
				assert(prompt.includes(`allocations 必须恰好 ${symbols.length} 项`));
				validationCalls++;
				format = system;
				return { text: JSON.stringify(value), model: "mock", inputTokens: 120, outputTokens: 45, finishReason: "PRIVATE_PROVIDER_TEXT" };
			},
		},
	);
	const optionalFields = await analyzeFixture(validAnswer);
	assert.equal(optionalFields.llmStatus, "ok", "optional null annotations must not discard a valid report");
	assert.equal(optionalFields.llmFinishReason, "unknown");
	assert(!JSON.stringify(optionalFields).includes("PRIVATE_PROVIDER_TEXT"));
	assert.equal(optionalFields.ai?.allocations[0].venueHint, undefined);
	assert.deepEqual(optionalFields.ai?.pairIdeas, []);
	assert.equal(optionalFields.ai?.allocations[0].suggestedWeightPct, 40);
	assert.match(format, /"suggestedWeightPct":\s*\d/);
	assert.equal(validationCalls, 1);
	const invalidItem = async (item: Record<string, unknown>) =>
		analyzeFixture({ ...validAnswer, allocations: [{ ...validAllocation, ...item }] });
	for (const [patch, path] of [
		[{ suggestedWeightPct: "40%" }, "allocations.0.suggestedWeightPct"],
		[{ suggestedWeightPct: null }, "allocations.0.suggestedWeightPct"],
		[{ role: "PRIVATE_EXAMPLE" }, "allocations.0.role"],
		[{ keyLevelNote: " " }, "allocations.0.keyLevelNote"],
		[{ rationale: "x".repeat(241) }, "allocations.0.rationale"],
	] as const) {
		const failure = await invalidItem(patch);
		assert.equal(failure.llmFallbackCode, "schema_mismatch");
		assert.equal(failure.llmBilledInvalid, true);
		assert.equal(failure.llmValidationIssue?.path, path);
		assert.ok(failure.llmValidationIssue?.code);
		assert(!JSON.stringify(failure).includes("PRIVATE_EXAMPLE"));
		assert.equal(failure.ai, null);
	}
	const invalidSymbol = await invalidItem({ symbol: "OTHER" });
	assert.deepEqual(invalidSymbol.llmValidationIssue, { path: "allocations", code: "allocation_symbol" });
	assert.equal((await invalidItem({ role: "watch" })).llmValidationIssue?.code, "inactive_weight");
	assert.equal(validationCalls, 8);

	const basket = ["SOL", "BTC", "NOCANDLE"];
	const allocations = [
		validAllocation, { ...validAllocation, symbol: "BTC", suggestedWeightPct: 60 },
		{ ...validAllocation, symbol: "NOCANDLE", role: "watch", executionStyle: "wait", suggestedWeightPct: 0 },
	];
	const ranked = await analyzeFixture({ ...validAnswer, allocations }, basket);
	assert.equal(ranked.llmStatus, "ok", JSON.stringify([ranked.quant.symbols, ranked.llmFallbackCode, ranked.llmValidationIssue]));
	assert.deepEqual(ranked.ai?.allocations.map(a => a.suggestedWeightPct), [40, 60, 0]);
	assert.equal(ranked.llmWeightedSymbolCount, 2);
	const missing = await analyzeFixture({ ...validAnswer, allocations: allocations.slice(0, 2) }, basket);
	assert.deepEqual(missing.llmValidationIssue, { path: "allocations", code: "allocation_coverage" });
	const excess = await analyzeFixture({ ...validAnswer,
		allocations: [{ ...validAllocation, suggestedWeightPct: 41 }, ...allocations.slice(1)] }, basket);
	assert.deepEqual(excess.llmValidationIssue, { path: "allocations", code: "allocation_total" });
	assert.equal(validationCalls, 11, "no paid retries on invalid output");
	const allWatch = await invalidItem({ role: "watch", executionStyle: "wait", suggestedWeightPct: 0 });
	assert.equal(allWatch.llmStatus, "ok");
	assert.equal(allWatch.llmWeightedSymbolCount, 0);
	assert.equal(excess.llmWeightedSymbolCount, undefined);
	const skipped = await analyzeBoardPortfolio(
		{ symbols: ["NOCANDLE"], scope: "binance", mode: "rank", includeHoldings: false, includeMacro: false, forceRefresh: true },
		{ now: () => now, activeExchange: "binance", candlesReader: async () => [], fundingHistoryReader: async () => [],
			llmTransport: async () => { validationCalls++; throw Error("unexpected model call"); } },
	);
	assert.equal(skipped.llmAttempted, false);
	assert.equal(skipped.llmFallbackStage, "precheck");
	assert.equal(skipped.llmFinishReason, undefined);
	assert.equal(validationCalls, 12);

	// 2. Granular fallback codes + llmBilledInvalid
	const parseFail = await analyzeBoardPortfolio(
		{ symbols: ["SOL"], scope: "binance", mode: "rank", includeHoldings: false, includeMacro: false, forceRefresh: true },
		{
			now: () => now,
			activeExchange: "binance",
			candlesReader: async () => candlesMap.SOL,
			fundingHistoryReader: async () => fundingHist,
			llmTransport: async () => ({ text: "not json at all", model: "mock", inputTokens: 120, outputTokens: 45, finishReason: "length" }),
		},
	);
	assert.equal(parseFail.llmStatus, "fallback_quant_only");
	assert.equal(parseFail.llmFallbackCode, "json_parse_error");
	assert.equal(parseFail.llmFallbackStage, "parse");
	assert.equal(parseFail.llmBilledInvalid, true);
	assert.equal(parseFail.llmFinishReason, "length");
	assert.equal(parseFail.llmAttempted, true);
	assert.deepEqual(parseFail.usage, { inputTokens: 120, outputTokens: 45 });

	const schemaFail = await analyzeBoardPortfolio(
		{ symbols: ["SOL"], scope: "binance", mode: "rank", includeHoldings: false, includeMacro: false, forceRefresh: true },
		{
			now: () => now,
			activeExchange: "binance",
			candlesReader: async () => candlesMap.SOL,
			fundingHistoryReader: async () => fundingHist,
			llmTransport: async () => ({
				text: JSON.stringify({
					stance: "bullish", headline: "超额权重", summary: "测试", riskAlerts: [],
					allocations: [{ symbol: "SOL", role: "core_long", suggestedWeightPct: 120, executionStyle: "gtx", rationale: "r", keyLevelNote: "k" }],
					evidenceIds: ["sym-SOL"],
				}),
				model: "mock", inputTokens: 100, outputTokens: 50,
			}),
		},
	);
	assert.equal(schemaFail.llmFallbackCode, "schema_mismatch");
	assert.equal(schemaFail.llmBilledInvalid, true);

	const evidenceFail = await analyzeBoardPortfolio(
		{ symbols: ["SOL"], scope: "binance", mode: "rank", includeHoldings: false, includeMacro: false, forceRefresh: true },
		{
			now: () => now,
			activeExchange: "binance",
			candlesReader: async () => candlesMap.SOL,
			fundingHistoryReader: async () => fundingHist,
			llmTransport: async () => ({
				text: JSON.stringify({
					stance: "bullish", headline: "非法证据", summary: "测试", riskAlerts: [],
					allocations: [{ symbol: "SOL", role: "core_long", suggestedWeightPct: 50, executionStyle: "gtx", rationale: "r", keyLevelNote: "k" }],
					evidenceIds: ["forged-evidence-id"],
				}),
				model: "mock", inputTokens: 100, outputTokens: 50,
			}),
		},
	);
	assert.equal(evidenceFail.llmFallbackCode, "evidence_mismatch");
	assert.equal(evidenceFail.llmBilledInvalid, true);

	const legsFail = await analyzeBoardPortfolio(
		{ symbols: ["SOL"], scope: "cross", mode: "cross_arb", includeHoldings: false, includeMacro: false, forceRefresh: true },
		{
			now: () => now,
			activeExchange: "binance",
			candlesReader: async () => candlesMap.SOL,
			fundingHistoryReader: async () => fundingHist,
			llmTransport: async () => ({
				text: JSON.stringify({
					stance: "market_neutral", headline: "反转腿", summary: "测试", riskAlerts: [],
					allocations: [{ symbol: "SOL", role: "hedge_long", suggestedWeightPct: 50, executionStyle: "gtx", rationale: "r", keyLevelNote: "k" }],
					pairIdeas: [{ longSymbol: "SOL", shortSymbol: "SOL", longVenue: "binance", shortVenue: "okx", thesis: "wrong leg", riskNote: "r" }],
					evidenceIds: ["sym-SOL"],
				}),
				model: "mock", inputTokens: 100, outputTokens: 50,
			}),
		},
	);
	assert.equal(legsFail.llmFallbackCode, "legs_mismatch");
	assert.equal(legsFail.llmBilledInvalid, true);

	const timeoutFail = await analyzeBoardPortfolio(
		{ symbols: ["SOL"], scope: "binance", mode: "rank", includeHoldings: false, includeMacro: false, forceRefresh: true },
		{
			now: () => now,
			activeExchange: "binance",
			modelTimeoutMs: 30,
			candlesReader: async () => candlesMap.SOL,
			fundingHistoryReader: async () => fundingHist,
			llmTransport: async ({ signal }) => new Promise((_res, rej) => {
				signal.addEventListener("abort", () => rej(new Error("aborted")));
			}),
		},
	);
	assert.equal(timeoutFail.llmFallbackCode, "llm_timeout");
	assert.equal(timeoutFail.llmFallbackStage, "provider");

	// 3. DB persist failure sets storageFailed=true and MUST NOT cache the failed report
	let okTransportCalls = 0;
	const brokenDb = {
		execute: async () => { throw new Error("disk_full"); },
	};
	const storageFailOpts = {
		db: brokenDb,
		now: () => now,
		activeExchange: "binance" as const,
		candlesReader: async () => candlesMap.SOL,
		fundingHistoryReader: async () => fundingHist,
		llmTransport: async () => {
			okTransportCalls++;
			return {
				text: JSON.stringify({
					stance: "neutral", headline: "落盘失败验证", summary: "测试", riskAlerts: [],
					allocations: [{ symbol: "SOL", role: "watch", suggestedWeightPct: 0, executionStyle: "wait", rationale: "r", keyLevelNote: "k" }],
					evidenceIds: ["sym-SOL"],
				}),
				model: "mock", inputTokens: 50, outputTokens: 30,
			};
		},
	};
	const sf1 = await analyzeBoardPortfolio(
		{ symbols: ["SOL"], scope: "binance", mode: "rank", includeHoldings: false, includeMacro: false },
		storageFailOpts,
	);
	assert.equal(sf1.storageFailed, true);
	const sf2 = await analyzeBoardPortfolio(
		{ symbols: ["SOL"], scope: "binance", mode: "rank", includeHoldings: false, includeMacro: false },
		storageFailOpts,
	);
	assert.equal(sf2.cached, false, "report with storageFailed must not be served from cache");
	assert.equal(okTransportCalls, 2);

	// 4. Independent sort checks: entryPriceSpreadBps vs maxPriceSpreadBps, volatility (amplitude24hPct) & new_listing (listedDays)
	const crossByEntry = await getMarketBoardSnapshot(
		{ scope: "cross", board: "cross_arb", sortBy: "entryPriceSpreadBps", sortDir: "desc" },
		{ db, activeExchange: "binance" },
	);
	const crossByMax = await getMarketBoardSnapshot(
		{ scope: "cross", board: "cross_arb", sortBy: "maxPriceSpreadBps", sortDir: "desc" },
		{ db, activeExchange: "binance" },
	);
	assert.equal(crossByEntry.crossRows.length, 2);
	assert.equal(crossByMax.crossRows.length, 2);
	assert.ok((crossByEntry.crossRows[0].entryPriceSpreadBps ?? -Infinity) >= (crossByEntry.crossRows[1].entryPriceSpreadBps ?? -Infinity));
	assert.ok(crossByMax.crossRows[0].maxPriceSpreadBps >= crossByMax.crossRows[1].maxPriceSpreadBps);

	const volSnap = await getMarketBoardSnapshot({ scope: "binance", board: "volatility" }, { db, activeExchange: "binance" });
	assert.equal(volSnap.rows[0].symbol, "NOCANDLE", "volatility board sorts by amplitude24hPct desc");
	const newSnap = await getMarketBoardSnapshot({ scope: "binance", board: "new_listing" }, { db, activeExchange: "binance" });
	assert.equal(newSnap.rows[0].symbol, "NOCANDLE", "new_listing board sorts by listedDays asc and excludes >90d");
	assert.equal(newSnap.rows.length, 1);

	// 5. Provider SyntaxError (e.g. upstream 502 HTML) MUST classify as llm_unavailable/provider, NOT json_parse_error
	const providerHtmlFail = await analyzeBoardPortfolio(
		{ symbols: ["SOL"], scope: "binance", mode: "rank", includeHoldings: false, includeMacro: false, forceRefresh: true },
		{
			now: () => now,
			activeExchange: "binance",
			candlesReader: async () => candlesMap.SOL,
			fundingHistoryReader: async () => fundingHist,
			llmTransport: async () => { throw new SyntaxError("Unexpected token < in JSON at position 0"); },
		},
	);
	assert.equal(providerHtmlFail.llmFallbackCode, "llm_unavailable");
	assert.equal(providerHtmlFail.llmFallbackStage, "provider");
	assert.equal(providerHtmlFail.llmAttempted, true);
	assert.equal(providerHtmlFail.llmFinishReason, undefined);
	assert.equal(providerHtmlFail.llmBilledInvalid, undefined);

	// 6. Client abort during loadSeries MUST NOT emit unhandledRejection
	let unhandledCount = 0;
	const onUnhandled = () => { unhandledCount++; };
	process.on("unhandledRejection", onUnhandled);
	try {
		const abortCtrl = new AbortController();
		const slowPromise = computeBoardPortfolioQuant(
			{ symbols: ["SOL", "NOCANDLE"], scope: "binance", mode: "rank", includeHoldings: false, includeMacro: false },
			{
				signal: abortCtrl.signal,
				activeExchange: "binance",
				candlesReader: async () => {
					await new Promise((r) => setTimeout(r, 35));
					throw new Error("late_candle_error");
				},
				fundingHistoryReader: async () => [],
			},
		);
		setTimeout(() => abortCtrl.abort(new Error("client_disconnected")), 5);
		await assert.rejects(slowPromise);
		await new Promise((r) => setTimeout(r, 60));
		assert.equal(unhandledCount, 0, "aborted quant preview must not leak unhandledRejection");
	} finally {
		process.off("unhandledRejection", onUnhandled);
	}

	// 7. /quant/preview concurrency limit (4 slots -> 5th distinct principal returns 429) & server-side configReadOnly 403
	const slowPreviewApp = createMarketBoardRoutes(
		db,
		(c) => (c.req.header("Authorization")?.startsWith("Bearer ") ? undefined : c.json({ success: false }, 401)),
		{
			activeExchange: "binance",
			isConfigReadOnly: () => true,
			candlesReader: async () => {
				await new Promise((r) => setTimeout(r, 60));
				return candlesMap.SOL;
			},
			fundingHistoryReader: async () => fundingHist,
		},
	);
	const roPresetRes = await slowPreviewApp.request("/presets", {
		method: "POST",
		headers: { Authorization: "Bearer u-ro", "Content-Type": "application/json" },
		body: JSON.stringify({ name: "Blocked", scope: "binance", board: "gainers" }),
	});
	assert.equal(roPresetRes.status, 403, "server-side configReadOnly must reject preset writes with 403");
	const roDelRes = await slowPreviewApp.request("/presets/any", {
		method: "DELETE",
		headers: { Authorization: "Bearer u-ro" },
	});
	assert.equal(roDelRes.status, 403, "server-side configReadOnly must reject preset delete with 403");

	const previewBurst = await Promise.all(
		[1, 2, 3, 4, 5].map((n) => slowPreviewApp.request("/quant/preview", {
			method: "POST",
			headers: { Authorization: `Bearer preview-u-${n}`, "Content-Type": "application/json" },
			body: JSON.stringify({ symbols: ["SOL"], scope: "binance", mode: "rank", includeHoldings: false, includeMacro: false }),
		})),
	);
	assert.equal(previewBurst.filter((r) => r.status === 200).length, 4);
	assert.equal(previewBurst.filter((r) => r.status === 429).length, 1, "5th concurrent /quant/preview must hit 429");

	clearSelectionStore();
	clearPortfolioAnalysisCache();
}

async function verifyCuratedAndRegistryBatch03(
	db: Pick<ReturnType<typeof createClient>, "execute">,
	now: number,
) {
	clearSelectionStore();
	clearPortfolioAnalysisCache();

	// 1. Exact v2 Section 4.2 discrete accounting verification example (-0.3012 USDT)
	const t0 = now;
	const tExit = t0 + 2 * 3_600_000;
	const acct = computeCrossLegScenarioAccounting({
		longEntryPrice: 100.0,
		shortEntryPrice: 100.2,
		longExitPrice: 100.05,
		shortExitPrice: 100.15,
		longQty: 10,
		shortQty: 10,
		feeBpsPerLeg: 3,
		entryTimeMs: t0,
		exitTimeMs: tExit,
		fundingEvents: [
			// Long leg settles once during holding window (positive rate 0.01% on 1000 USDT -> pays -0.1000)
			{ leg: "long", settlementTimeMs: t0 + 3_600_000, notionalUsdt: 1000, rate: 0.0001 },
			// Short leg settles AFTER exit -> MUST NOT be counted!
			{ leg: "short", settlementTimeMs: tExit + 2 * 3_600_000, notionalUsdt: 1000, rate: 0.0005 },
		],
	});
	assert.equal(acct.entrySpreadBps, 19.98);
	assert.equal(acct.pricePnlUsdt, 1.0);
	assert.equal(acct.totalFeeUsdt, -1.2012);
	assert.equal(acct.fundingCashflowUsdt, -0.1);
	assert.equal(acct.includedFundingEvents, 1);
	assert.equal(acct.excludedFutureFundingEvents, 1);
	assert.equal(acct.netPnlUsdt, -0.3012, "discrete accounting must exactly match v2 Section 4.2 example");
	assert.equal(acct.discreteBreakEvenEventIndex, null, "losing net scenario must NEVER claim break-even at event 0");
	assert.equal(acct.breakEvenLabel, "期内未覆盖 / 证据不足");

	// 1b. Micro-cap price precision (0.00001000 / 0.00001002, qty=100_000_000, same $1000 notional) -> exact -0.3012 USDT!
	const microAcct = computeCrossLegScenarioAccounting({
		longEntryPrice: 0.00001,
		shortEntryPrice: 0.00001002,
		longExitPrice: 0.000010005,
		shortExitPrice: 0.000010015,
		longQty: 100_000_000,
		shortQty: 100_000_000,
		feeBpsPerLeg: 3,
		entryTimeMs: t0,
		exitTimeMs: tExit,
		fundingEvents: [
			{ leg: "long", settlementTimeMs: t0 + 3_600_000, notionalUsdt: 1000, rate: 0.0001 },
			{ leg: "short", settlementTimeMs: tExit + 2 * 3_600_000, notionalUsdt: 1000, rate: 0.0005 },
		],
	});
	assert.equal(microAcct.entrySpreadBps, 19.98);
	assert.equal(microAcct.pricePnlUsdt, 1.0);
	assert.equal(microAcct.totalFeeUsdt, -1.2012);
	assert.equal(microAcct.fundingCashflowUsdt, -0.1);
	assert.equal(microAcct.netPnlUsdt, -0.3012, "micro-cap prices & large qty must preserve exact decimal precision");

	// Ultra-micro price 0.0000004 (meme perp) must NOT collapse to 0
	const memeAcct = computeCrossLegScenarioAccounting({
		longEntryPrice: 0.0000004,
		shortEntryPrice: 0.000000402,
		longExitPrice: 0.000000401,
		shortExitPrice: 0.000000401,
		longQty: 2_500_000_000,
		shortQty: 2_500_000_000,
		feeBpsPerLeg: 3,
		entryTimeMs: t0,
		exitTimeMs: tExit,
		fundingEvents: [],
	});
	assert.equal(memeAcct.pricePnlUsdt, 5.0);
	assert.ok(memeAcct.totalFeeUsdt < -1.2, "ultra-micro price fees must remain non-zero");

	// 2. 6-directed-pair enumeration + transparent multi-field ranking + live selectionIds for alternates
	const liveNow = Date.now();
	const venues: Record<MarketBoardExchange, RawVenueSnapshot> = {
		binance: {
			exchange: "binance",
			rows: [
				makeRow({
					symbol: "SOL", exchange: "binance", price: 150.0, bid: 149.98, ask: 150.02, spreadBps: 2.7,
					quoteVolume24h: 900_000_000, fundingRate: 0.0006, nextFundingTimeMs: liveNow + 3_600_000, observedAt: liveNow,
				}),
				makeRow({
					symbol: "THIN", exchange: "binance", price: 10.0, bid: 9.98, ask: 10.02, spreadBps: 40,
					quoteVolume24h: 1_000_000, fundingRate: 0.0012, nextFundingTimeMs: liveNow + 3_600_000, observedAt: liveNow,
				}),
			],
			health: { exchange: "binance", ok: true, stale: false, coolingDown: false, symbolCount: 2, fetchedAt: liveNow, fundingFetchedAt: liveNow, oiFetchedAt: null, error: null },
		},
		okx: {
			exchange: "okx",
			rows: [
				makeRow({
					symbol: "SOL", exchange: "okx", price: 150.15, bid: 150.13, ask: 150.17, spreadBps: 2.7,
					quoteVolume24h: 500_000_000, fundingRate: -0.0002, nextFundingTimeMs: liveNow + 3_600_000, observedAt: liveNow,
				}),
				makeRow({
					symbol: "THIN", exchange: "okx", price: 10.1, bid: 10.08, ask: 10.12, spreadBps: 40,
					quoteVolume24h: 900_000, fundingRate: -0.0005, nextFundingTimeMs: liveNow + 3_600_000, observedAt: liveNow,
				}),
			],
			health: { exchange: "okx", ok: true, stale: false, coolingDown: false, symbolCount: 2, fetchedAt: liveNow, fundingFetchedAt: liveNow, oiFetchedAt: liveNow, error: null },
		},
		gate: {
			exchange: "gate",
			rows: [
				makeRow({
					symbol: "SOL", exchange: "gate", price: 150.25, bid: 150.22, ask: 150.28, spreadBps: 4.0,
					quoteVolume24h: 200_000_000, fundingRate: 0.0001, nextFundingTimeMs: liveNow + 3_600_000, observedAt: liveNow,
				}),
			],
			health: { exchange: "gate", ok: true, stale: false, coolingDown: false, symbolCount: 1, fetchedAt: liveNow, fundingFetchedAt: liveNow, oiFetchedAt: liveNow, error: null },
		},
	};
	setMarketBoardTestOverrides({ snapshot: async (ex) => venues[ex] });

	const curatedCross = await getMarketBoardSnapshot(
		{ scope: "cross", board: "cross_arb", viewMode: "curated", limit: 30 },
		{ db, activeExchange: "binance" },
	);
	assert.equal(curatedCross.viewMode, "curated");
	assert.equal(curatedCross.curatedRuleVersion, CURATED_RULE_VERSION);
	assert.equal(curatedCross.crossRows[0].symbol, "SOL", "review_ready SOL must rank ahead of excluded THIN despite higher raw rate");
	assert.equal(curatedCross.crossRows[0].curated?.tier, "review_ready");
	assert.equal(curatedCross.crossRows[1].curated?.tier, "excluded");
	assert.ok((curatedCross.crossRows[0].curated?.topDrivers.length ?? 0) <= 3);
	assert.equal(curatedCross.crossRows[0].curated?.alternateDirections?.length, 5, "3-venue SOL must enumerate all 6 directed pairs (1 primary + 5 alternates)");
	const altDir = curatedCross.crossRows[0].curated!.alternateDirections![0];
	assert.ok(altDir.selectionId, "alternate directed combination must carry a live selectionId");
	const altResolved = await resolveBoardSelections(
		{ selectionIds: [altDir.selectionId!], scope: "cross" },
		{ principalKey: "u-alt", now: liveNow },
	);
	assert.equal(altResolved.response.items[0].current?.longExchange, altDir.longExchange);
	assert.equal(altResolved.response.items[0].current?.shortExchange, altDir.shortExchange);

	// 3. Watchlist alert state machine: threshold + dwell + quote-gap reset + hysteresis + cooldown + invalidation
	const cond = { metric: "entryPriceSpreadBps" as const, operator: "gte" as const, threshold: 10, hysteresis: 2, minDwellSec: 20, cooldownSec: 60 };
	let rt = defaultWatchRuntime();
	// t=0: crosses >= 10 -> starts dwelling, does NOT trigger yet
	let step = evaluateWatchAlertTransition(cond, rt, { value: 12, observedAt: 100_000 }, 100_000);
	assert.equal(step.triggered, false);
	assert.equal(step.next.status, "dwelling");
	rt = step.next;
	// t=50s (gap > 40s MAX_QUOTE_AGE_MS): stream interruption resets dwell timer!
	step = evaluateWatchAlertTransition(cond, rt, { value: 12, observedAt: 150_000 }, 150_000);
	assert.equal(step.triggered, false, "quote gap must reset dwell clock");
	assert.equal(step.next.dwellStartedAt, 150_000);
	rt = step.next;
	// t=171s (21s continuous dwell >= 20s): triggers ONCE!
	step = evaluateWatchAlertTransition(cond, rt, { value: 13, observedAt: 171_000 }, 171_000);
	assert.equal(step.triggered, true);
	assert.equal(step.next.status, "triggered");
	rt = step.next;
	// t=175s: drops to 9 (above threshold - hysteresis = 8) -> remains latched, no re-trigger
	step = evaluateWatchAlertTransition(cond, rt, { value: 9, observedAt: 175_000 }, 175_000);
	assert.equal(step.triggered, false);
	assert.equal(step.next.status, "triggered");
	rt = step.next;
	// t=180s: drops to 7 (< 8) -> exits hysteresis back to idle
	step = evaluateWatchAlertTransition(cond, rt, { value: 7, observedAt: 180_000 }, 180_000);
	assert.equal(step.next.status, "idle");
	rt = step.next;
	// t=185s -> t=210s: dwells 25s again, STILL within 60s cooldown from t=171s -> suppressed!
	rt = evaluateWatchAlertTransition(cond, rt, { value: 12, observedAt: 185_000 }, 185_000).next;
	step = evaluateWatchAlertTransition(cond, rt, { value: 12, observedAt: 210_000 }, 210_000);
	assert.equal(step.triggered, false, "cooldown must suppress re-trigger");
	// Missing/stale sample -> invalidated
	step = evaluateWatchAlertTransition(cond, rt, { value: null, observedAt: null }, 215_000);
	assert.equal(step.next.status, "invalidated");

	// 4. Independent /api/board-research routes (manifests, observations dedup, principal isolation, hard 403 on apply)
	const researchApp = createBoardResearchRoutes(
		db,
		(c) => (c.req.header("Authorization")?.startsWith("Bearer ") ? undefined : c.json({ success: false }, 401)),
		{ activeExchange: "binance" },
	);
	const emptyMfRes = await researchApp.request("/manifests", {
		method: "POST",
		headers: { Authorization: "Bearer u-a", "Content-Type": "application/json" },
		body: JSON.stringify({ scope: "cross", board: "cross_arb", candidates: [] }),
	});
	assert.equal(emptyMfRes.status, 400, "empty manifest must be rejected");

	const forgedMfRes = await researchApp.request("/manifests", {
		method: "POST",
		headers: { Authorization: "Bearer u-a", "Content-Type": "application/json" },
		body: JSON.stringify({ scope: "cross", board: "cross_arb", rawApiKey: "secret" }),
	});
	assert.equal(forgedMfRes.status, 400, "undeclared field must be rejected");

	const okMfRes = await researchApp.request("/manifests", {
		method: "POST",
		headers: { Authorization: "Bearer u-a", "Content-Type": "application/json" },
		body: JSON.stringify({
			scope: "cross",
			board: "cross_arb",
			viewMode: "curated",
			mode: "cross_arb",
			selectionIds: [curatedCross.crossRows[0].selectionId!],
		}),
	});
	assert.equal(okMfRes.status, 201);
	const okMfJson = (await okMfRes.json()) as any;
	assert.equal(okMfJson.manifest.immutable, true);
	assert.ok(okMfJson.manifest.comparisonGroup.rawTopSymbols.includes("SOL"));
	assert.ok(okMfJson.manifest.comparisonGroup.curatedTopSymbols.includes("SOL"));

	// Principal B cannot read Principal A's manifest
	const crossPrincipalRes = await researchApp.request(`/manifests/${okMfJson.manifest.manifestId}`, {
		headers: { Authorization: "Bearer u-b" },
	});
	assert.equal(crossPrincipalRes.status, 404, "manifest must be isolated per principal");

	// Deduplicated observations within same minute bucket
	const obs1 = await researchApp.request("/observations", {
		method: "POST",
		headers: { Authorization: "Bearer u-a", "Content-Type": "application/json" },
		body: JSON.stringify({ scope: "cross", board: "cross_arb", viewMode: "curated" }),
	});
	assert.equal(obs1.status, 201);
	const obs2 = await researchApp.request("/observations", {
		method: "POST",
		headers: { Authorization: "Bearer u-a", "Content-Type": "application/json" },
		body: JSON.stringify({ scope: "cross", board: "cross_arb", viewMode: "curated" }),
	});
	assert.equal(obs2.status, 200);
	const obs2Json = (await obs2.json()) as any;
	assert.equal(obs2Json.deduplicated, true, "repeat observation in same bucket must deduplicate");

	// Hard 403 on any /apply path
	const applyRes = await researchApp.request("/apply/preview", {
		method: "POST",
		headers: { Authorization: "Bearer u-a" },
	});
	assert.equal(applyRes.status, 403, "research routes must hard-reject apply");

	// 5. Watchlist HTTP endpoints + evaluate
	const boardApp = createMarketBoardRoutes(
		db,
		(c) => (c.req.header("Authorization")?.startsWith("Bearer ") ? undefined : c.json({ success: false }, 401)),
		{ activeExchange: "binance" },
	);
	const addW = await boardApp.request("/watchlist", {
		method: "POST",
		headers: { Authorization: "Bearer u-a", "Content-Type": "application/json" },
		body: JSON.stringify({
			candidateKey: curatedCross.crossRows[0].candidateKey,
			symbol: "SOL",
			scope: "cross",
			board: "cross_arb",
			longExchange: curatedCross.crossRows[0].longExchange,
			shortExchange: curatedCross.crossRows[0].shortExchange,
			condition: { metric: "annualizedSpreadPct", operator: "gte", threshold: 10, hysteresis: 1, minDwellSec: 0, cooldownSec: 60 },
		}),
	});
	assert.equal(addW.status, 200);
	const evalW = await boardApp.request("/watchlist/evaluate", {
		method: "POST",
		headers: { Authorization: "Bearer u-a" },
	});
	assert.equal(evalW.status, 200);
	const evalJson = (await evalW.json()) as any;
	assert.equal(evalJson.newlyTriggered.length, 1, "minDwellSec=0 crossing threshold must trigger alert event");

	// 6. Watchlist evaluation MUST support alternate cross directions & symbols dropped from gainers (>0 filter)
	const altDirection = curatedCross.crossRows[0].curated!.alternateDirections![0];
	const addAltW = await boardApp.request("/watchlist", {
		method: "POST",
		headers: { Authorization: "Bearer u-alt-eval", "Content-Type": "application/json" },
		body: JSON.stringify({
			candidateKey: altDirection.candidateKey,
			symbol: "SOL",
			scope: "cross",
			board: "cross_arb",
			longExchange: altDirection.longExchange,
			shortExchange: altDirection.shortExchange,
			condition: { metric: "annualizedSpreadPct", operator: "lte", threshold: 500, hysteresis: 1, minDwellSec: 0, cooldownSec: 60 },
		}),
	});
	assert.equal(addAltW.status, 200);
	const evalAltW = await boardApp.request("/watchlist/evaluate", {
		method: "POST",
		headers: { Authorization: "Bearer u-alt-eval" },
	});
	const evalAltJson = (await evalAltW.json()) as any;
	assert.notEqual(evalAltJson.items[0].runtime.status, "invalidated", "alternate cross direction must evaluate via evaluateDirectedPair, not invalidated");

	// 7. Unknown nextFundingTimeMs MUST hard-block cross_arb review_ready & emit nextWindowFundingBps = null
	const venuesWithNoClock: Record<MarketBoardExchange, RawVenueSnapshot> = {
		...venues,
		binance: {
			...venues.binance,
			rows: [
				...venues.binance.rows,
				makeRow({
					symbol: "NOCLOCK", exchange: "binance", price: 50, bid: 49.99, ask: 50.01, spreadBps: 4.0,
					quoteVolume24h: 200_000_000, fundingRate: 0.001, nextFundingTimeMs: null, observedAt: liveNow,
				}),
			],
		},
		okx: {
			...venues.okx,
			rows: [
				...venues.okx.rows,
				makeRow({
					symbol: "NOCLOCK", exchange: "okx", price: 50.02, bid: 50.01, ask: 50.03, spreadBps: 4.0,
					quoteVolume24h: 200_000_000, fundingRate: -0.0002, nextFundingTimeMs: liveNow + 3_600_000, observedAt: liveNow,
				}),
			],
		},
	};
	setMarketBoardTestOverrides({ snapshot: async (ex) => venuesWithNoClock[ex] });
	const noClockSnap = await getMarketBoardSnapshot(
		{ scope: "cross", board: "cross_arb", viewMode: "curated", limit: 30 },
		{ db, activeExchange: "binance" },
	);
	const noClockRow = noClockSnap.crossRows.find((r) => r.symbol === "NOCLOCK");
	assert.ok(noClockRow?.curated);
	assert.equal(noClockRow!.curated!.tier, "excluded", "missing nextFundingTimeMs must block review_ready/screened_only on cross_arb");
	assert.equal(noClockRow!.curated!.nextWindowFundingBps, null, "partial one-leg funding clock must not fabricate netWindowFundingBps");

	// 8. Forged candidate symbol, 413 body limit, and configReadOnly 403 on /board-research & /watchlist/evaluate
	const forgedCandRes = await researchApp.request("/manifests", {
		method: "POST",
		headers: { Authorization: "Bearer u-a", "Content-Type": "application/json" },
		body: JSON.stringify({
			scope: "binance",
			board: "gainers",
			candidates: [{ symbol: "NONEXISTENT999", candidateKey: "fake" }],
		}),
	});
	assert.equal(forgedCandRes.status, 422, "manifest must reject candidates missing from live snapshot");

	const hugeMfRes = await researchApp.request("/manifests", {
		method: "POST",
		headers: { Authorization: "Bearer u-a", "Content-Type": "application/json" },
		body: JSON.stringify({ scope: "cross", board: "cross_arb", pad: "x".repeat(20_000) }),
	});
	assert.equal(hugeMfRes.status, 413, "oversized manifest body must return 413");

	const roResearchApp = createBoardResearchRoutes(
		db,
		(c) => (c.req.header("Authorization")?.startsWith("Bearer ") ? undefined : c.json({ success: false }, 401)),
		{ activeExchange: "binance", isConfigReadOnly: () => true },
	);
	assert.equal((await roResearchApp.request("/manifests", { method: "POST", headers: { Authorization: "Bearer u-ro", "Content-Type": "application/json" }, body: JSON.stringify({ scope: "cross", board: "cross_arb" }) })).status, 403);
	const roBoardApp = createMarketBoardRoutes(
		db,
		(c) => (c.req.header("Authorization")?.startsWith("Bearer ") ? undefined : c.json({ success: false }, 401)),
		{ activeExchange: "binance", isConfigReadOnly: () => true },
	);
	assert.equal((await roBoardApp.request("/watchlist/evaluate", { method: "POST", headers: { Authorization: "Bearer u-ro" } })).status, 403);

	clearSelectionStore();
	clearPortfolioAnalysisCache();
}

async function verifyLabHandoffAndForwardEvalBatch04(
	db: Pick<ReturnType<typeof createClient>, "execute">,
	now: number,
) {
	unifiedLabMutex.resetForTests();
	clearSelectionStore();
	clearPortfolioAnalysisCache();

	// 1. Entry event deduplication within cooldown (v2 Section 6.2)
	const deduped = dedupeForwardEntryEvents(
		[
			{ candidateKey: "single:binance:crypto_perp:SOL", direction: "core_long", eventAt: 1_000_000 },
			{ candidateKey: "single:binance:crypto_perp:SOL", direction: "core_long", eventAt: 1_000_000 + 10 * 60_000 },
			{ candidateKey: "single:binance:crypto_perp:SOL", direction: "core_long", eventAt: 1_000_000 + 45 * 60_000 },
		],
		30 * 60_000,
	);
	assert.equal(deduped.kept.length, 2, "within-cooldown repeat must merge; after-cooldown must be kept");
	assert.equal(deduped.mergedCount, 1);

	// 2. AI weighted pool validation: watch/avoid/zero-weight excluded, NEVER re-normalized to 100%
	const weightedPool = validateWeightedManifestPool({
		manifestId: "mf_test_w",
		parentManifestId: null,
		environment: "test",
		scope: "binance",
		board: "gainers",
		viewMode: "curated",
		mode: "rank",
		assetClass: "crypto_perp",
		ruleVersion: CURATED_RULE_VERSION,
		algorithmVersion: "test",
		modelVersion: "mock",
		reportId: null,
		selectedAt: now,
		dataAvailableAt: now,
		quantReadyAt: now,
		aiReadyAt: now,
		firstTradableAt: now,
		candidates: [
			{ symbol: "SOL", candidateKey: "k1", selectionId: null, scope: "binance", board: "gainers", assetClass: "crypto_perp", role: "core_long", weightPct: 35, observedAt: now, price: 150 },
			{ symbol: "ETH", candidateKey: "k2", selectionId: null, scope: "binance", board: "gainers", assetClass: "crypto_perp", role: "watch", weightPct: 0, observedAt: now, price: 3000 },
			{ symbol: "DOGE", candidateKey: "k3", selectionId: null, scope: "binance", board: "gainers", assetClass: "crypto_perp", role: "avoid", weightPct: 0, observedAt: now, price: 0.2 },
		],
		comparisonGroup: { rawTopSymbols: ["SOL"], curatedTopSymbols: ["SOL"] },
		costAssumptions: { feeBpsPerLeg: 3, slippageBps: 0, referenceNotionalUsdt: 1000, fundingWindowHours: 8 },
		missingReasons: [],
		evidenceSummary: {},
		immutable: true,
		createdAt: new Date(now).toISOString(),
	});
	assert.deepEqual(weightedPool.active.map((c) => c.symbol), ["SOL"]);
	assert.equal(weightedPool.excluded.length, 2);
	assert.equal(weightedPool.grossWeightPct, 35, "must NOT re-normalize 35% to 100%");
	assert.equal(weightedPool.netExposurePct, 35);
	assert.equal(weightedPool.overAllocated, false);
	assert.equal(weightedPool.cashPct, 65, "residual 65% must remain explicit cash");

	// 3. Forward evaluation separating evaluated vs unobserved vs untradable + horizon tolerance + undirected isolation
	const tSelect = Date.now() - 20 * 60_000; // 20m ago -> 15m elapsed & within 7.5m tolerance; 60m still unobserved!
	const tEval = Date.now();
	const liveVenues: Record<MarketBoardExchange, RawVenueSnapshot> = {
		binance: {
			exchange: "binance",
			rows: [
				makeRow({ symbol: "SOL", exchange: "binance", price: 150, bid: 149.95, ask: 150.05, spreadBps: 6.6, observedAt: tEval, bookAt: tEval - 3000, nextFundingTimeMs: tEval + 60_000 }),
				makeRow({ symbol: "GHOST", exchange: "binance", price: 10, bid: 9.99, ask: 10.01, spreadBps: 20, observedAt: tEval }),
			],
			health: { exchange: "binance", ok: true, stale: false, coolingDown: false, symbolCount: 2, fetchedAt: tEval, fundingFetchedAt: tEval, oiFetchedAt: null, error: null },
		},
		okx: {
			exchange: "okx",
			rows: [],
			health: { exchange: "okx", ok: true, stale: false, coolingDown: false, symbolCount: 0, fetchedAt: tEval, fundingFetchedAt: tEval, oiFetchedAt: null, error: null },
		},
		gate: {
			exchange: "gate",
			rows: [],
			health: { exchange: "gate", ok: true, stale: false, coolingDown: false, symbolCount: 0, fetchedAt: tEval, fundingFetchedAt: tEval, oiFetchedAt: null, error: null },
		},
	};
	setMarketBoardTestOverrides({ snapshot: async (ex) => liveVenues[ex] });

	const evalQuoteSnap: RawVenueSnapshot = {
		exchange: "binance",
		rows: [
			// SOL moved +2% (150 -> 153) with fresh quote; GHOST is missing at eval time -> untradable!
			makeRow({ symbol: "SOL", exchange: "binance", price: 153, bid: 152.95, ask: 153.05, spreadBps: 6.5, observedAt: tEval }),
		],
		health: liveVenues.binance.health,
	};

	const researchApp = createBoardResearchRoutes(
		db,
		(c) => (c.req.header("Authorization")?.startsWith("Bearer ") ? undefined : c.json({ success: false }, 401)),
		{
			activeExchange: "binance",
			runDeps: {
				now: () => tEval,
				quoteReader: async () => ({ singleSnap: evalQuoteSnap }),
			},
		},
	);

	// Register an immutable manifest for SOL + GHOST at tSelect (20m ago)
	const mfRes = await researchApp.request("/manifests", {
		method: "POST",
		headers: { Authorization: "Bearer b04-u1", "Content-Type": "application/json" },
		body: JSON.stringify({
			scope: "binance",
			board: "gainers",
			viewMode: "curated",
			mode: "rank",
			selectedAt: tSelect,
			candidates: [
				{ symbol: "SOL", candidateKey: "single:binance:crypto_perp:SOL" },
				{ symbol: "GHOST", candidateKey: "single:binance:crypto_perp:GHOST" },
			],
		}),
	});
	assert.equal(mfRes.status, 201);
	const frozen = ((await mfRes.json()) as any).manifest;
	const manifestId = frozen.manifestId;
	assert.equal(frozen.candidates[0].observedAt, tEval - 3000, "frozen executable quote includes the age of its order book");
	assert.equal(frozen.candidates[0].latestQuoteAt, tEval);
	assert.equal(frozen.candidates[0].nextFundingTimeMs, tEval + 60_000);
	assert.ok(frozen.dataAvailableAt >= tEval, "caller cannot backdate availability");

	// Reject unknown researchRunType (400)
	const badTypeRes = await researchApp.request("/runs", {
		method: "POST",
		headers: { Authorization: "Bearer b04-u1", "Content-Type": "application/json" },
		body: JSON.stringify({ manifestId, researchRunType: "auto_live_trade" }),
	});
	assert.equal(badTypeRes.status, 400);

	// Unified labOwner mutex blocks /runs with 409 while US Equity lab holds the host lease!
	const heldLease = unifiedLabMutex.tryAcquire("us_equity");
	assert.ok(heldLease);
	const busyRes = await researchApp.request("/runs", {
		method: "POST",
		headers: { Authorization: "Bearer b04-u1", "Content-Type": "application/json" },
		body: JSON.stringify({ manifestId, researchRunType: "forward_eval", horizonsMinutes: [15, 60] }),
	});
	assert.equal(busyRes.status, 409, "unifiedLabMutex must block board_research while us_equity is active");
	heldLease!.release();

	const { registerImmutableManifest, getResearchManifest } = await import("../../src/services/marketBoards/researchRegistry");

	// Run directed forward_eval (within 15m tolerance; 60m still unobserved)
	const directedMf = await registerImmutableManifest(db, {
		principalKey: "manual-b04",
		environment: "test",
		scope: "binance",
		board: "gainers",
		viewMode: "curated",
		mode: "rank",
		assetClass: "crypto_perp",
		ruleVersion: CURATED_RULE_VERSION,
		selectedAt: tSelect,
		dataAvailableAt: tSelect + 5_000,
		candidates: [
			{ symbol: "SOL", candidateKey: "single:binance:crypto_perp:SOL", selectionId: null, scope: "binance", board: "gainers", assetClass: "crypto_perp", role: "core_long", weightPct: 50, observedAt: tSelect, price: 150, bid: 149.95, ask: 150.05, nextFundingTimeMs: tEval + 3600000, fundingIntervalHours: 8 },
			{ symbol: "GHOST", candidateKey: "single:binance:crypto_perp:GHOST", selectionId: null, scope: "binance", board: "gainers", assetClass: "crypto_perp", role: "core_long", weightPct: 50, observedAt: tSelect, price: 10, bid: 9.99, ask: 10.01 },
		],
		comparisonGroup: { rawTopSymbols: ["SOL", "GHOST"], curatedTopSymbols: ["SOL"] },
	}, tSelect);
	// Verify persistence retains exact orderbook bid/ask fields on read-back (P0-R1)
	const reloadedDirectedMf = await getResearchManifest(db, "manual-b04", directedMf.manifestId);
	assert.equal(reloadedDirectedMf?.candidates[0]?.bid, 149.95, "persisted manifest must retain bid");
	assert.equal(reloadedDirectedMf?.candidates[0]?.ask, 150.05, "persisted manifest must retain ask");

	const { run: createdRun, done } = await executeBoardResearchRun(
		db,
		{
			principalKey: "manual-b04",
			manifestId: directedMf.manifestId,
			researchRunType: "forward_eval",
			horizonsMinutes: [15, 60],
		},
		{ now: () => tEval, quoteReader: async () => ({ singleSnap: evalQuoteSnap }) },
	);
	assert.equal(createdRun.canApplyToLive, false);
	const finished = await done;
	assert.equal(finished.status, "completed");
	assert.equal(finished.canApplyToLive, false);
	assert.ok(finished.result);
	const sol15 = finished.result!.outcomes.find((o) => o.symbol === "SOL" && o.horizonMin === 15);
	assert.equal(sol15?.entryPrice, 150.05, "directed long forward_eval must enter at persisted ask price");
	assert.equal(sol15?.evalPrice, 152.95, "directed long forward_eval must exit at live bid price");

	// Verify cross_arb persistence retains longAsk/shortBid/funding metadata AND accounts for discrete funding inside (firstTradableAt, evaluatedAt]
	const settleTs = tSelect + 10 * 60_000;
	const crossFundedMf = await registerImmutableManifest(db, {
		principalKey: "manual-b04",
		environment: "test",
		scope: "cross",
		board: "cross_arb",
		viewMode: "curated",
		mode: "cross_arb",
		assetClass: "crypto_perp",
		ruleVersion: CURATED_RULE_VERSION,
		selectedAt: tSelect,
		dataAvailableAt: tSelect,
		candidates: [
			{
				symbol: "SOL",
				candidateKey: "cross:SOL:okx->binance:cross_arb",
				selectionId: null,
				scope: "cross",
				board: "cross_arb",
				assetClass: "crypto_perp",
				longExchange: "okx",
				shortExchange: "binance",
				observedAt: tSelect,
				price: 100,
				longAsk: 100.0,
				shortBid: 100.0,
				longFundingRate: -0.0005, // long receives +0.05%
				shortFundingRate: 0.001,  // short receives +0.10%
				longIntervalHours: 8,
				shortIntervalHours: 8,
				longNextFundingTimeMs: settleTs,
				shortNextFundingTimeMs: settleTs,
				entryPriceSpreadBps: 0,
			},
		],
		comparisonGroup: { rawTopSymbols: ["SOL"], curatedTopSymbols: ["SOL"] },
	}, tSelect);
	const reloadedCrossMf = await getResearchManifest(db, "manual-b04", crossFundedMf.manifestId);
	assert.equal(reloadedCrossMf?.candidates[0]?.longAsk, 100);
	assert.equal(reloadedCrossMf?.candidates[0]?.shortBid, 100);
	assert.equal(reloadedCrossMf?.candidates[0]?.longNextFundingTimeMs, settleTs);
	const flatExitVenues = {
		binance: { ...liveVenues.binance, rows: [makeRow({ symbol: "SOL", exchange: "binance", price: 100, bid: 100, ask: 100, spreadBps: 0, observedAt: tEval })] },
		okx: { ...liveVenues.okx, rows: [makeRow({ symbol: "SOL", exchange: "okx", price: 100, bid: 100, ask: 100, spreadBps: 0, observedAt: tEval })] },
		gate: liveVenues.gate,
	};
	const fundedResult = async (fetcher: (url: string) => Promise<unknown>, mf = crossFundedMf) => {
		const run = await executeBoardResearchRun(
			db,
			{ principalKey: "manual-b04", manifestId: mf.manifestId, researchRunType: "forward_eval", horizonsMinutes: [15] },
			{ now: () => tEval, quoteReader: async () => ({ allVenues: flatExitVenues }), replayFetcher: fetcher, replayReserveBudget: () => true },
		);
		const { result } = await run.done;
		assert.ok(result);
		return result;
	};
	const okxRecord = (rate: number, markPrice?: number, fundingTime = settleTs) => ({
		instId: "SOL-USDT-SWAP", fundingTime, fundingRate: "-0.0005", realizedRate: rate, markPrice,
	});
	const binanceRecord = { symbol: "SOLUSDT", fundingTime: settleTs, fundingRate: "0.001", markPrice: "100" };
	const okxHistory = (...data: ReturnType<typeof okxRecord>[]) => ({ code: "0", data });
	const crossed = await fundedResult(async (url) => url.includes("okx") ? okxHistory(okxRecord(0.001, 110)) : [binanceRecord]);
	assert.equal(crossed.outcomes[0].netReturnBps, -13, "use realized rate and settlement mark even when the forecast has opposite sign");
	for (const read of [
		async () => { throw new Error("history unavailable"); },
		async (url: string) => url.includes("okx") ? okxHistory(okxRecord(0.001)) : [binanceRecord],
		async (url: string) => url.includes("okx") ? okxHistory() : [binanceRecord],
	]) {
		const missing = await fundedResult(read);
		assert.equal(missing.outcomes[0].fundingCashflowCovered, false);
		assert.equal(missing.outcomes[0].absMoveBps, 0);
		assert.equal(missing.outcomes[0].netPnlUsdt, null);
		assert.equal(missing.outcomes[0].netReturnBps, null);
		assert.equal(missing.counts.evaluated, 0);
		assert.equal(missing.coverageRate, 0);
		assert.equal(missing.avgNetReturnBps, null);
		assert.ok(missing.costSensitivity.every((p) => p.totalEvaluated === 0));
	}
	const newCross = (patch: Partial<typeof crossFundedMf.candidates[number]>) => registerImmutableManifest(db, {
		...crossFundedMf, principalKey: "manual-b04", candidates: [{ ...crossFundedMf.candidates[0], ...patch }],
	}, tSelect);
	const asyncMf = await newCross({ longNextFundingTimeMs: settleTs + 60_000 });
	const asyncFunding = await fundedResult(async (url) => url.includes("okx")
		? okxHistory(okxRecord(0.001, 110, settleTs + 60_000)) : [binanceRecord], asyncMf);
	assert.equal(asyncFunding.outcomes[0].netReturnBps, -13);
	const intervalMf = await newCross({ longIntervalHours: 0.1 });
	const asForecast = async (url: string) => url.includes("okx") ? okxHistory(okxRecord(-0.0005, 100)) : [binanceRecord];
	assert.equal((await fundedResult(asForecast, intervalMf)).outcomes[0].netReturnBps, null, "second expected settlement missing");
	for (const patch of [{ observedAt: tSelect - 3_600_000 }, { longAsk: null }, { shortBid: null }]) {
		assert.equal((await fundedResult(asForecast, await newCross(patch))).counts.untradable, 1);
	}
	const crossOut = (await fundedResult(asForecast)).outcomes[0];
	assert.equal(crossOut.status, "evaluated");
	assert.equal(crossOut.fundingCashflowCovered, true, "single known funding settlement inside window must be covered");
	// Price PnL = 0, discrete funding = +0.50 (long) + 1.00 (short) = +1.50 USDT (+15 bps), 4-leg fee @3bps = -1.20 USDT -> net = +0.30 USDT (+3 bps)
	assert.equal(crossOut.grossReturnBps, 15, "gross must include +15bps discrete funding");
	assert.equal(crossOut.netReturnBps, 3, "net must be +15bps funding minus 12bps 4-leg fees = +3bps");
	// At 15m horizon: SOL is evaluated, GHOST is untradable -> coverageRate = 1/(1+1) = 0.5
	assert.equal(finished.result!.counts.evaluated, 1);
	assert.equal(finished.result!.counts.untradable, 1);
	assert.equal(finished.result!.counts.unobserved, 0);
	assert.equal(finished.result!.coverageRate, 0.5);
	// At 60m horizon (20m elapsed < 60m): BOTH SOL and GHOST are strictly `unobserved`!
	const h60 = finished.result!.outcomes.filter((o) => o.horizonMin === 60);
	assert.equal(h60.length, 2);
	assert.ok(h60.every((o) => o.status === "unobserved"), "unelapsed 60m horizon must be strictly unobserved");
	assert.equal(finished.result!.verdict, "pending_verification", "small sample must report pending_verification");
	assert.equal(finished.result!.costSensitivity.length, 6);
	// Verify costSensitivity at 6bps (3bps/leg * 2) matches avgNetReturnBps!
	const sens6 = finished.result!.costSensitivity.find((s) => s.totalFeeBps === 6);
	assert.equal(sens6?.meanNetBps, finished.result!.avgNetReturnBps, "costSensitivity must match avgNetReturnBps at same fee tier");

	// Verify 5-hour-old manifest NEVER fakes a 15m horizon with live price (exceeds horizon tolerance -> untradable!)
	const tOld = tEval - 5 * 3_600_000;
	const oldMf = await registerImmutableManifest(db, {
		principalKey: "manual-b04",
		environment: "test",
		scope: "binance",
		board: "gainers",
		viewMode: "curated",
		mode: "rank",
		assetClass: "crypto_perp",
		ruleVersion: CURATED_RULE_VERSION,
		selectedAt: tOld,
		dataAvailableAt: tOld,
		candidates: [
			{ symbol: "SOL", candidateKey: "single:binance:crypto_perp:SOL", selectionId: null, scope: "binance", board: "gainers", assetClass: "crypto_perp", role: "core_long", weightPct: 50, observedAt: tOld, price: 150, bid: 149.95, ask: 150.05 },
		],
		comparisonGroup: { rawTopSymbols: ["SOL"], curatedTopSymbols: ["SOL"] },
	}, tOld);
	const oldRun = await (await executeBoardResearchRun(
		db,
		{ principalKey: "manual-b04", manifestId: oldMf.manifestId, researchRunType: "forward_eval", horizonsMinutes: [15] },
		{ now: () => tEval, quoteReader: async () => ({ singleSnap: evalQuoteSnap }) },
	)).done;
	assert.equal(oldRun.result!.counts.evaluated, 0, "5h-old manifest MUST NOT fake 15m horizon with live price");
	assert.equal(oldRun.result!.counts.untradable, 1);

	// Verify undirected volatility board NEVER fabricates positive netReturnBps or promising_needs_holdout
	const undirectedMf = await registerImmutableManifest(db, {
		principalKey: "manual-b04",
		environment: "test",
		scope: "binance",
		board: "volatility",
		viewMode: "raw",
		mode: "board_selection",
		assetClass: "crypto_perp",
		ruleVersion: CURATED_RULE_VERSION,
		selectedAt: tSelect,
		dataAvailableAt: tSelect,
		candidates: Array.from({ length: 6 }, (_, idx) => ({
			symbol: `SYM${idx}`,
			candidateKey: `single:binance:crypto_perp:SYM${idx}`,
			selectionId: null,
			scope: "binance" as const,
			board: "volatility" as const,
			assetClass: "crypto_perp" as const,
			role: null,
			weightPct: null,
			observedAt: tSelect,
			price: 100,
		})),
		comparisonGroup: { rawTopSymbols: ["SYM0"], curatedTopSymbols: ["SYM0"] },
	}, tSelect);
	const crashSnap: RawVenueSnapshot = {
		exchange: "binance",
		rows: Array.from({ length: 6 }, (_, idx) => makeRow({
			symbol: `SYM${idx}`, exchange: "binance", price: 90, bid: 89.95, ask: 90.05, spreadBps: 11, observedAt: tEval,
		})),
		health: liveVenues.binance.health,
	};
	const undirectedRun = await (await executeBoardResearchRun(
		db,
		{ principalKey: "manual-b04", manifestId: undirectedMf.manifestId, researchRunType: "forward_eval", horizonsMinutes: [15] },
		{ now: () => tEval, quoteReader: async () => ({ singleSnap: crashSnap }) },
	)).done;
	assert.equal(undirectedRun.result!.evaluationMode, "undirected_volatility");
	assert.equal(undirectedRun.result!.avgNetReturnBps, null, "undirected crash must NEVER become positive netReturnBps");
	assert.equal(undirectedRun.result!.avgAbsMoveBps, 1000, "10% crash must report 1000 bps absMoveBps");
	assert.equal(undirectedRun.result!.verdict, "pending_verification", "undirected run must NEVER output promising_needs_holdout");

	// Verify cross_arb missing entry book NEVER silently assumes 0 spread (marks untradable!)
	const crossNoSpreadMf = await registerImmutableManifest(db, {
		principalKey: "manual-b04",
		environment: "test",
		scope: "cross",
		board: "cross_arb",
		viewMode: "curated",
		mode: "cross_arb",
		assetClass: "crypto_perp",
		ruleVersion: CURATED_RULE_VERSION,
		selectedAt: tSelect,
		dataAvailableAt: tSelect,
		candidates: [
			{ symbol: "SOL", candidateKey: "cross:SOL:okx->binance:cross_arb", selectionId: null, scope: "cross", board: "cross_arb", assetClass: "crypto_perp", longExchange: "okx", shortExchange: "binance", observedAt: tSelect, price: 150, entryPriceSpreadBps: null },
		],
		comparisonGroup: { rawTopSymbols: ["SOL"], curatedTopSymbols: ["SOL"] },
	}, tSelect);
	const crossSnap = {
		binance: { ...liveVenues.binance, rows: [makeRow({ symbol: "SOL", exchange: "binance", price: 151, bid: 150.95, ask: 151.05, spreadBps: 6.6, observedAt: tEval })] },
		okx: { ...liveVenues.okx, rows: [makeRow({ symbol: "SOL", exchange: "okx", price: 151, bid: 150.95, ask: 151.05, spreadBps: 6.6, observedAt: tEval })] },
		gate: liveVenues.gate,
	};
	const crossMissingRun = await (await executeBoardResearchRun(
		db,
		{ principalKey: "manual-b04", manifestId: crossNoSpreadMf.manifestId, researchRunType: "forward_eval", horizonsMinutes: [15] },
		{ now: () => tEval, quoteReader: async () => ({ allVenues: crossSnap }) },
	)).done;
	assert.equal(crossMissingRun.result!.counts.untradable, 1, "cross_arb without longAsk/shortBid/entryPriceSpreadBps must be untradable");

	// Hard 403 on /runs/:id/apply and /runs/:id/apply/preview
	assert.equal((await researchApp.request(`/runs/${finished.runId}/apply`, { method: "POST", headers: { Authorization: "Bearer b04-u1" } })).status, 403);
	assert.equal((await researchApp.request(`/runs/${finished.runId}/apply/preview`, { method: "POST", headers: { Authorization: "Bearer b04-u1" } })).status, 403);

	// Service-level defense-in-depth rejects brr_* in QuantLab & US Equity apply previews
	const { previewQuantLabApply } = await import("../../src/backtesting/quantLabApply");
	await assert.rejects(() => previewQuantLabApply("brr_forged_1", db as any), /禁止进入实盘应用流程/);
	const { previewUsEquityBacktestApply } = await import("../../src/services/usEquityBacktestLabService");
	await assert.rejects(() => previewUsEquityBacktestApply("brr_forged_1", db as any), /禁止进入实盘应用流程/);

	// Principal isolation + cooperative cancellation (even in read-only mode!) via HTTP
	const slowApp = createBoardResearchRoutes(
		db,
		(c) => (c.req.header("Authorization")?.startsWith("Bearer ") ? undefined : c.json({ success: false }, 401)),
		{
			activeExchange: "binance",
			isConfigReadOnly: () => false,
			runDeps: {
				quoteReader: async () => {
					await new Promise((r) => setTimeout(r, 300));
					return { singleSnap: evalQuoteSnap };
				},
			},
		},
	);
	const startRes = await slowApp.request("/runs", {
		method: "POST",
		headers: { Authorization: "Bearer b04-u1", "Content-Type": "application/json" },
		body: JSON.stringify({ manifestId, researchRunType: "forward_eval" }),
	});
	assert.equal(startRes.status, 202);
	const startedRunId = ((await startRes.json()) as any).run.runId;
	// Principal B cannot inspect or cancel Principal A's run
	assert.equal((await slowApp.request(`/runs/${startedRunId}`, { headers: { Authorization: "Bearer b04-u2" } })).status, 404);
	assert.equal((await slowApp.request(`/runs/${startedRunId}/cancel`, { method: "POST", headers: { Authorization: "Bearer b04-u2" } })).status, 404);
	// Cancel via a read-only route instance must STILL succeed to release host mutex!
	const roCancelApp = createBoardResearchRoutes(
		db,
		(c) => (c.req.header("Authorization")?.startsWith("Bearer ") ? undefined : c.json({ success: false }, 401)),
		{ activeExchange: "binance", isConfigReadOnly: () => true },
	);
	const cancelRes = await roCancelApp.request(`/runs/${startedRunId}/cancel`, {
		method: "POST",
		headers: { Authorization: "Bearer b04-u1" },
	});
	assert.equal(cancelRes.status, 200);
	const cancelBody = (await cancelRes.json()) as any;
	assert.equal(cancelBody.status, "cancelled");
	await new Promise((r) => setTimeout(r, 60));
	assert.equal(unifiedLabMutex.current(), null, "cancelled research run must release unifiedLabMutex promptly");

	unifiedLabMutex.resetForTests();
	clearSelectionStore();
	clearPortfolioAnalysisCache();
}

async function verifyRealtimeHubFormulaAndSseV2Batch05(
	db: Pick<ReturnType<typeof createClient>, "execute">,
	now: number,
) {
	clearSelectionStore();
	clearPortfolioAnalysisCache();
	clearEnrichmentCaches();
	marketBoardRealtimeHub.resetForTests();

	// 1. Safe AST Formula Compiler & Evaluator (v2 Section 5.3)
	const compiled = compileFormulaExpression("priceChange24h - spreadBps * 0.5 + clamp(fundingAnnualizedPct, -50, 50)", "single");
	assert.ok(compiled.nodeCount <= 64 && compiled.maxDepth <= 8);
	const okEval = evaluateCompiledFormula(compiled, { priceChange24h: 12, spreadBps: 4, fundingAnnualizedPct: 120 });
	assert.equal(okEval.value, 60, "12 - 2 + clamp(120, -50, 50) = 60");
	const divZero = evaluateCompiledFormula(compileFormulaExpression("priceChange24h / spreadBps", "single"), { priceChange24h: 10, spreadBps: 0 });
	assert.equal(divZero.value, null);
	assert.equal(divZero.reason, "division_by_zero");
	const missingEval = evaluateCompiledFormula(compiled, { priceChange24h: 12, spreadBps: null, fundingAnnualizedPct: 10 });
	assert.equal(missingEval.value, null, "missing field must NEVER silently turn into 0");
	assert.equal(missingEval.reason, "missing_field");
	assert.equal(missingEval.missingField, "spreadBps");

	// Reject forbidden constructs: eval/Function, Object.prototype names, member access, unknown field, >256 chars, >8 depth, >64 nodes
	assert.throws(() => compileFormulaExpression("eval(price)", "single"), FormulaValidationError);
	assert.throws(() => compileFormulaExpression("constructor(price, 0, 100)", "single"), FormulaValidationError, "Object.prototype.constructor MUST be rejected");
	assert.throws(() => compileFormulaExpression("toString(price, 0, 100)", "single"), FormulaValidationError, "Object.prototype.toString MUST be rejected");
	assert.throws(() => compileFormulaExpression("price.constructor", "single"), FormulaValidationError);
	assert.throws(() => compileFormulaExpression("entryPriceSpreadBps * 2", "single"), FormulaValidationError);
	assert.throws(() => compileFormulaExpression("price + ".repeat(40) + "price", "single"), FormulaValidationError);
	assert.throws(() => compileFormulaExpression("((((((((((price))))))))))", "single"), FormulaValidationError);
	assert.throws(() => compileFormulaExpression("price + price + price + price + price + price + price + price + price", "single"), FormulaValidationError, "left-leaning chain exceeding depth 8 must be rejected");

	// 2. Ranked-percentile template & Preview == Live Board exact-order invariant + 409 Preset Revision Conflict
	const tLive = Date.now();
	const rowsForFormula = [
		makeRow({ symbol: "AAA", exchange: "binance", price: 10, priceChange24h: 25, spreadBps: 2, quoteVolume24h: 500_000_000, observedAt: tLive }),
		makeRow({ symbol: "BBB", exchange: "binance", price: 20, priceChange24h: 15, spreadBps: 10, quoteVolume24h: 400_000_000, observedAt: tLive }),
		makeRow({ symbol: "CCC", exchange: "binance", price: 30, priceChange24h: 5, spreadBps: 1, quoteVolume24h: 800_000_000, observedAt: tLive }),
		makeRow({ symbol: "DDD", exchange: "binance", price: 40, priceChange24h: 2, spreadBps: 5, quoteVolume24h: 300_000_000, observedAt: tLive }),
		makeRow({ symbol: "EEE", exchange: "binance", price: 50, priceChange24h: 8, spreadBps: null, quoteVolume24h: 250_000_000, observedAt: tLive }),
	];
	const snapVenues: Record<MarketBoardExchange, RawVenueSnapshot> = {
		binance: {
			exchange: "binance",
			rows: rowsForFormula,
			health: { exchange: "binance", ok: true, stale: false, coolingDown: false, symbolCount: rowsForFormula.length, fetchedAt: tLive, fundingFetchedAt: tLive, oiFetchedAt: null, error: null },
		},
		okx: { exchange: "okx", rows: [], health: { exchange: "okx", ok: true, stale: false, coolingDown: false, symbolCount: 0, fetchedAt: tLive, fundingFetchedAt: tLive, oiFetchedAt: null, error: null } },
		gate: { exchange: "gate", rows: [], health: { exchange: "gate", ok: true, stale: false, coolingDown: false, symbolCount: 0, fetchedAt: tLive, fundingFetchedAt: tLive, oiFetchedAt: null, error: null } },
	};
	setMarketBoardTestOverrides({ snapshot: async (ex) => snapVenues[ex] });

	const b05App = createMarketBoardRoutes(
		db,
		(c) => (c.req.header("Authorization")?.startsWith("Bearer ") ? undefined : c.json({ success: false }, 401)),
		{ activeExchange: "binance" },
	);
	const expr = "priceChange24h - spreadBps * 2";
	const previewRes = await b05App.request("/presets/preview", {
		method: "POST",
		headers: { Authorization: "Bearer b05-u1", "Content-Type": "application/json" },
		body: JSON.stringify({ scope: "binance", board: "gainers", formulaMode: "expression", expression: expr, missingPolicy: "exclude" }),
	});
	assert.equal(previewRes.status, 200);
	const previewJson = (await previewRes.json()) as any;
	assert.equal(previewJson.preview.matchedCount, 4, "EEE with null spreadBps must be excluded, not turned into 0");
	assert.equal(previewJson.preview.excludedBreakdown["missing_field:spreadBps"], 1);
	const previewSymbols = previewJson.preview.topSamples.map((s: any) => s.symbol);

	const liveFormulaRes = await b05App.request(
		`/snapshot?scope=binance&board=gainers&formulaMode=expression&expression=${encodeURIComponent(expr)}&missingPolicy=exclude`,
		{ headers: { Authorization: "Bearer b05-u1" } },
	);
	assert.equal(liveFormulaRes.status, 200);
	const liveFormulaJson = (await liveFormulaRes.json()) as any;
	assert.deepEqual(
		liveFormulaJson.snapshot.rows.map((r: any) => r.symbol),
		previewSymbols,
		"Preview and live snapshot MUST produce identical ordering on same snapshot",
	);

	// Weighted template insufficient samples guard (< 5)
	const smallEval = evaluateFormulaOnUniverse(
		rowsForFormula.slice(0, 3).map((r) => ({ row: r, symbol: r.symbol, candidateKey: r.symbol, values: { priceChange24h: r.priceChange24h, quoteVolume24h: r.quoteVolume24h, spreadBps: r.spreadBps } })),
		"single",
		{ formulaMode: "weighted_template", weightedTemplateId: "single_momentum_quality" },
	);
	assert.equal(smallEval.matchedCount, 0);
	assert.ok(smallEval.excludedBreakdown["insufficient_samples(<5)"] === 1);

	// P0-3: field-mode preview on `spread` (ascending default) MUST match live snapshot exact order!
	const spreadPrev = await b05App.request("/presets/preview", {
		method: "POST",
		headers: { Authorization: "Bearer b05-u1", "Content-Type": "application/json" },
		body: JSON.stringify({ scope: "binance", board: "spread", formulaMode: "field" }),
	});
	const spreadLive = await b05App.request("/snapshot?scope=binance&board=spread", { headers: { Authorization: "Bearer b05-u1" } });
	assert.deepEqual(
		((await spreadPrev.json()) as any).preview.topSamples.map((s: any) => s.symbol),
		((await spreadLive.json()) as any).snapshot.rows.slice(0, 5).map((r: any) => r.symbol),
		"field-mode preview on spread board MUST match live ascending spread order",
	);

	// P1-7: invalid formula on /snapshot MUST return 400 (not 503)
	const badSnapFormula = await b05App.request(
		`/snapshot?scope=binance&board=gainers&formulaMode=expression&expression=${encodeURIComponent("eval(price)")}`,
		{ headers: { Authorization: "Bearer b05-u1" } },
	);
	assert.equal(badSnapFormula.status, 400);

	// Preset optimistic concurrency: omitting expectedRevision OR stale revision OR renaming into another preset MUST fail 409 (P1-2)
	const save1 = await b05App.request("/presets", {
		method: "POST",
		headers: { Authorization: "Bearer b05-u1", "Content-Type": "application/json" },
		body: JSON.stringify({ name: "AST榜", scope: "binance", board: "gainers", formulaMode: "expression", expression: expr }),
	});
	assert.equal(save1.status, 200);
	const p1 = ((await save1.json()) as any).presets.find((p: any) => p.name === "AST榜");
	assert.equal(p1.revision, 1);
	const omitRevOverwrite = await b05App.request("/presets", {
		method: "POST",
		headers: { Authorization: "Bearer b05-u1", "Content-Type": "application/json" },
		body: JSON.stringify({ name: "AST榜", scope: "binance", board: "gainers", formulaMode: "expression", expression: "priceChange24h" }),
	});
	assert.equal(omitRevOverwrite.status, 409, "omitting expectedRevision on existing preset MUST fail with 409");
	const save2 = await b05App.request("/presets", {
		method: "POST",
		headers: { Authorization: "Bearer b05-u1", "Content-Type": "application/json" },
		body: JSON.stringify({ id: p1.id, expectedRevision: 1, name: "AST榜", scope: "binance", board: "gainers", formulaMode: "expression", expression: "priceChange24h" }),
	});
	assert.equal(save2.status, 200);
	const p2 = ((await save2.json()) as any).presets.find((p: any) => p.name === "AST榜");
	assert.equal(p2.revision, 2);
	const staleSave = await b05App.request("/presets", {
		method: "POST",
		headers: { Authorization: "Bearer b05-u1", "Content-Type": "application/json" },
		body: JSON.stringify({ id: p1.id, expectedRevision: 1, name: "AST榜", scope: "binance", board: "gainers", formulaMode: "expression", expression: "spreadBps" }),
	});
	assert.equal(staleSave.status, 409, "stale expectedRevision must fail with 409 conflict");
	// Create second preset and ensure renaming p1 into pOther's name returns 409 without deleting pOther
	const saveOther = await b05App.request("/presets", {
		method: "POST",
		headers: { Authorization: "Bearer b05-u1", "Content-Type": "application/json" },
		body: JSON.stringify({ name: "其他榜", scope: "binance", board: "gainers" }),
	});
	assert.equal(saveOther.status, 200);
	const pOther = ((await saveOther.json()) as any).presets.find((p: any) => p.name === "其他榜");
	const renameCollide = await b05App.request("/presets", {
		method: "POST",
		headers: { Authorization: "Bearer b05-u1", "Content-Type": "application/json" },
		body: JSON.stringify({ id: p1.id, expectedRevision: 2, name: "其他榜", scope: "binance", board: "gainers" }),
	});
	assert.equal(renameCollide.status, 409, "renaming into an existing preset name MUST return 409 instead of deleting it");
	await deleteBoardPreset(db, p1.id);
	await deleteBoardPreset(db, pOther.id);

	// 3. Demand-leased MarketBoardRealtimeHub + injected WS transport + 3-venue WS decoders + 60s idle release + budget shedding
	let teardownCount = 0;
	const openedSockets: Array<{ url: string; closed: boolean; listeners: Record<string, Array<(ev: any) => void>> }> = [];
	const testHub = new MarketBoardRealtimeHub({
		idleReleaseMs: 60,
		onTeardown: () => { teardownCount++; },
		wsFactory: (url) => {
			const rec = { url, closed: false, listeners: {} as Record<string, Array<(ev: any) => void>> };
			openedSockets.push(rec);
			return {
				readyState: 1,
				send() {},
				close() { rec.closed = true; },
				addEventListener(type, fn) { (rec.listeners[type] ||= []).push(fn); },
			};
		},
	});
	testHub.setKnownContracts("binance", ["BTCUSDT", "ETHUSDT", "SOLUSDT"]);
	const relA = testHub.acquireLease("lease-a", ["binance"], { binance: ["BTCUSDT", "UNKNOWNUSDT"] }, tLive);
	const relB = testHub.acquireLease("lease-b", ["binance"], { binance: ["ETHUSDT", "SOLUSDT"] }, tLive);
	assert.ok(openedSockets.some((s) => s.url.includes("/market/stream")), "Binance hub must open /market/stream");
	assert.ok(openedSockets.some((s) => s.url.includes("/public/stream")), "Binance hotspots must open separate /public/stream");
	const mergedHotspots = testHub.getEffectiveHotspots("binance");
	assert.deepEqual(mergedHotspots, ["BTCUSDT", "ETHUSDT", "SOLUSDT"], "unknown contract rejected & fair round-robin merged");
	assert.ok(mergedHotspots.length <= 30);

	// Binance combined stream decoder: missing symbol NEVER refreshes its old clock!
	const bnPatches = decodeBinanceBoardWsMessage({
		stream: "!ticker@arr",
		data: [{ e: "24hrTicker", E: tLive, s: "BTCUSDT", c: "99000", P: "3.2", q: "5000000000" }],
	}, tLive);
	assert.equal(bnPatches.length, 1);
	assert.equal(testHub.ingestWsPatches(bnPatches, tLive), 1);
	assert.equal(testHub.readWsOverlay("binance", "BTCUSDT")?.price, 99000);
	assert.equal(testHub.readWsOverlay("binance", "ETHUSDT"), null, "omitted symbol must NOT fabricate or refresh overlay");

	const bnBook = decodeBinanceBoardWsMessage({ stream: "btcusdt@bookTicker", data: { e: "bookTicker", E: tLive + 500, s: "BTCUSDT", b: "98999", a: "99001" } }, tLive + 500);
	assert.equal(bnBook[0]?.bid, 98999);
	assert.equal(bnBook[0]?.ask, 99001);

	const okxAck = decodeOkxBoardWsMessage({ event: "subscribe", arg: { channel: "tickers", instId: "BTC-USDT-SWAP" } }, tLive);
	assert.equal(okxAck.ack, true);
	const okxTick = decodeOkxBoardWsMessage({ arg: { channel: "tickers" }, data: [{ instId: "BTC-USDT-SWAP", last: "99010", bidPx: "99009", askPx: "99011", ts: String(tLive) }] }, tLive);
	assert.equal(okxTick.patches[0]?.price, 99010);

	const gateTick = decodeGateBoardWsMessage({
		event: "update",
		channel: "futures.tickers",
		time_ms: tLive,
		result: [{ contract: "BTC_USDT", last: "99005", funding_rate: "0.0002", funding_next_apply: Math.floor((tLive + 3_600_000) / 1000) }],
	}, tLive);
	assert.equal(gateTick.patches[0]?.price, 99005);
	assert.ok((gateTick.patches[0]?.nextFundingTimeMs ?? 0) > tLive);

	// Priority budget shedding: Binance fallback 157/165 -> optional enrichment MUST be false!
	assert.equal(testHub.isOptionalEnrichmentAllowed("binance", 157, 165, false), false, "fallback 157/165 must shed OI & sentiment");
	assert.equal(testHub.isOptionalEnrichmentAllowed("binance", 40, 165, true), false, "coolingDown must shed optional enrichment");
	assert.equal(testHub.isOptionalEnrichmentAllowed("binance", 40, 165, false), true);

	// Releasing all leases tears down overlays & closes ALL isolated sockets after idleReleaseMs!
	relA();
	assert.equal(teardownCount, 0, "still 1 active lease");
	relB();
	await new Promise((r) => setTimeout(r, 110));
	assert.equal(teardownCount, 1, "idle timer must tear down all board-only resources after last lease exits");
	assert.ok(openedSockets.every((s) => s.closed), "all demand-leased sockets must close on idle teardown");
	assert.equal(testHub.readWsOverlay("binance", "BTCUSDT"), null);

	// P1-NEW regression: OKX socket starting in CONNECTING (readyState=0) MUST subscribe once 'open' fires!
	const okxSentFrames: string[] = [];
	let okxSockObj: { readyState: number; listeners: Record<string, Array<(ev: any) => void>> } | null = null;
	const okxHub = new MarketBoardRealtimeHub({
		idleReleaseMs: 60,
		wsFactory: () => {
			okxSockObj = { readyState: 0, listeners: {} };
			return {
				get readyState() { return okxSockObj!.readyState; },
				send(data: string) { okxSentFrames.push(data); },
				close() { okxSockObj!.readyState = 3; },
				addEventListener(type, fn) { (okxSockObj!.listeners[type] ||= []).push(fn); },
			};
		},
	});
	okxHub.setKnownContracts("okx", ["BTC-USDT-SWAP"]);
	const relOkx = okxHub.acquireLease("okx-l1", ["okx"], undefined, tLive);
	okxHub.updateLeaseHotspots("okx-l1", { okx: ["BTC-USDT-SWAP"] });
	assert.equal(okxSentFrames.length, 0, "must not send subscribe before socket is OPEN");
	okxSockObj!.readyState = 1;
	for (const fn of (okxSockObj!.listeners.open || [])) fn({});
	assert.equal(okxSentFrames.length, 1, "must send OKX subscribe immediately upon open after pre-open hotspot update");
	assert.match(okxSentFrames[0], /BTC-USDT-SWAP/);
	relOkx();
	okxHub.teardownAllResources();

	// 4. Binance Top-50 OI sampling (requires active lease!) & 3-venue raw public sentiment (budget-reserved!)
	let gateCalls = 0;
	setEnrichmentTestOverride(async (url, ex) => {
		if (ex === "binance" && url.includes("/fapi/v1/openInterest")) {
			return { openInterest: "1234.5" };
		}
		if (ex === "gate" && url.includes("/contract_stats")) {
			gateCalls++;
			return [{ time: Math.floor(tLive / 1000), lsr_account: 1.45, top_lsr_account: 1.62, top_lsr_size: 1.18, lsr_taker: 0.94 }];
		}
		if (ex === "okx") {
			if (url.includes("taker-volume")) return { data: [[String(tLive), "100", "125"]] };
			return { data: [[String(tLive), "1.32"]] };
		}
		return [];
	});
	// Zero active lease MUST refuse background Binance OI sampling (P0-2)
	const oiIdle = await refreshBinanceTopOiSamples(
		[{ symbol: "BTC", contract: "BTCUSDT", refPrice: 100_000 }],
		{ budgetUsed: 10, budgetLimit: 165, coolingDown: false, now: tLive },
	);
	assert.equal(oiIdle.sampledCount, 0);
	assert.equal(oiIdle.degradedReason, "no_active_lease");
	const relOi = marketBoardRealtimeHub.acquireLease("oi-test", ["binance"], undefined, tLive);
	const oiCov = await refreshBinanceTopOiSamples(
		[{ symbol: "BTC", contract: "BTCUSDT", refPrice: 100_000 }, { symbol: "ETH", contract: "ETHUSDT", refPrice: 3_000 }],
		{ budgetUsed: 20, budgetLimit: 165, coolingDown: false, now: tLive },
	);
	assert.equal(oiCov.sampledCount, 2);
	assert.equal(oiCov.denominatorCount, 2);
	assert.equal(oiCov.coveragePct, 100);
	const oiShed = await refreshBinanceTopOiSamples(
		[{ symbol: "SOL", contract: "SOLUSDT", refPrice: 200 }],
		{ budgetUsed: 155, budgetLimit: 165, coolingDown: false, now: tLive },
	);
	assert.equal(oiShed.degradedReason, "budget_shed");
	relOi();

	let reservedSentWeight = 0;
	const gateSent = await fetchPublicSymbolSentiment("gate", "BTC", {
		budgetUsed: 2,
		budgetLimit: 24,
		reserveWeight: (w) => { reservedSentWeight += w; return true; },
		now: tLive,
	});
	assert.equal(gateCalls, 1, "Gate sentiment MUST coalesce into 1 contract_stats call");
	assert.equal(reservedSentWeight, 1, "Gate sentiment MUST reserve 1 budget unit");
	assert.equal(gateSent.metrics.length, 4);
	assert.equal(gateSent.metrics.find((m) => m.key === "topPositionRatio")?.value, 1.18);

	// Exhausted reserveWeight MUST shed sentiment requests instead of bypassing budget (P0-2)
	const shedSent = await fetchPublicSymbolSentiment("binance", "SOL", {
		budgetUsed: 10,
		budgetLimit: 165,
		reserveWeight: () => false,
		now: tLive,
	});
	assert.ok(shedSent.metrics.every((m) => m.status === "budget_shed"));

	const okxSent = await fetchPublicSymbolSentiment("okx", "BTC", { budgetUsed: 2, budgetLimit: 24, now: tLive });
	assert.equal(okxSent.metrics.find((m) => m.key === "globalAccountRatio")?.granularity, "currency");
	assert.equal(okxSent.metrics.find((m) => m.key === "topPositionRatio")?.granularity, "contract");
	assert.equal(okxSent.metrics.find((m) => m.key === "takerBuySellRatio")?.value, 1.25);

	// 5. SSE v2 negotiation (`?diff=1&intervalSec=1`) emits schema=2 snapshot -> heartbeat -> delta
	const v2Ctrl = new AbortController();
	const v2Res = await b05App.request("/stream?scope=binance&board=gainers&diff=1&intervalSec=1", {
		headers: { Authorization: "Bearer b05-u1" },
		signal: v2Ctrl.signal,
	});
	assert.equal(v2Res.status, 200);
	const v2Reader = v2Res.body!.getReader();
	const chunk1 = new TextDecoder().decode((await v2Reader.read()).value);
	assert.match(chunk1, /event: snapshot/);
	assert.match(chunk1, /"schema":2/);
	assert.match(chunk1, /"seq":1/);
	// Wait 1.1s with unchanged data -> must emit heartbeat (NOT overwriting observedAt)
	const chunk2 = new TextDecoder().decode((await v2Reader.read()).value);
	assert.match(chunk2, /event: (heartbeat|degraded)/);
	// Mutate price in a fresh immutable snapshot -> next tick emits delta (or snapshot if smaller) with seq=2
	const tLive2 = Date.now();
	snapVenues.binance = {
		...snapVenues.binance,
		rows: rowsForFormula.map((r, i) => (i === 0 ? { ...r, price: 11.5, priceChange24h: 30, observedAt: tLive2 } : { ...r, observedAt: tLive2 })),
		health: { ...snapVenues.binance.health, fetchedAt: tLive2 },
	};
	const chunk3 = new TextDecoder().decode((await v2Reader.read()).value);
	assert.match(chunk3, /event: (delta|snapshot)/);
	assert.match(chunk3, /"seq":2/);
	v2Ctrl.abort();
	await v2Reader.cancel();

	// /hub/status returns diagnostics + formulaMeta
	const hubRes = await b05App.request("/hub/status", { headers: { Authorization: "Bearer b05-u1" } });
	assert.equal(hubRes.status, 200);
	const hubJson = (await hubRes.json()) as any;
	assert.ok(Array.isArray(hubJson.formulaMeta?.templates) && hubJson.formulaMeta.templates.length >= 3);

	setEnrichmentTestOverride(null);
	marketBoardRealtimeHub.resetForTests();
	clearSelectionStore();
	clearPortfolioAnalysisCache();
}

run().catch((err) => {
	setMarketBoardTestOverrides(undefined);
	console.error("FAIL marketBoards.test.ts:", err);
	process.exit(1);
});
