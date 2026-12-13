import assert from "node:assert/strict";
import { fixtureBinanceContracts } from "./helpers/binanceContract";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	DEFAULT_QUANT_CONFIG as defaults,
	validateQuantConfig,
	evaluateStrategies,
} from "../../src/quant/strategies";
async function main() {
	process.env.DATABASE_URL =
		"file:" +
		join(mkdtempSync(join(tmpdir(), "multi-quant-")), "test.db").replaceAll(
			"\\",
			"/",
		);
	process.env.EXCHANGE = "binance";
	process.env.BINANCE_USE_TESTNET = "true";
	process.env.SCANNER_MARKET_DATA_SOURCE = "binance_mainnet";
	// Isolate selector state tests from the shared missing-credential cooldown.
	process.env.OPENAI_API_KEY = "offline-selector-fixture";
	process.env.OPENAI_BASE_URL = "https://selector.invalid/v1";
	const now = Math.floor(Date.now() / 3600000) * 3600000 + 30000;
	const bars = (duration: number, trend = false) =>
		Array.from({ length: 101 }, (_, i) => {
			const c = trend ? 90 + i * 0.2 : 100;
			return {
				t: (Math.floor(now / duration) * duration - (101 - i) * duration) / 1000,
				o: String(c),
				c: String(c),
				// 保证结构目标在真实双边成本后仍满足盈亏比；窄波幅拒绝另有回归覆盖。
				h: String(c + 0.4),
				l: String(c - 0.4),
				v: "100",
				confirm: "1",
			};
		});
	const cfg = validateQuantConfig({
		...defaults,
		mode: "multi",
		marginUsdt: 20,
		maxTotalMarginUsdt: 20,
	});
	assert.equal(validateQuantConfig({}).mode, "legacy");
	for (const bad of [
		{ mode: "ai" },
 {mode:["multi"]},
		{ strategies: [] },
		{ strategies: ["unknown"] },
		{ leverage: 126 },
		{ feeBpsPerSide: 0 },
		{ marginUsdt: "20" },
		{ maxPositions: 1.5 },
		{ extra: true },
	])
		assert.throws(() => validateQuantConfig(bad));
	const hourly = bars(3600000),
		up = bars(3600000, true);
	const pullback = bars(900000);
	Object.assign(pullback.at(-2)!, {
		o: "99.8",
		c: "99.8",
		h: "100",
		l: "99.6",
	});
	Object.assign(pullback.at(-1)!, {
		o: "99.8",
		c: "100.2",
		h: "100.4",
		l: "99.6",
	});
	assert(
		evaluateStrategies("BTC", pullback, up, cfg, now).signals.some(
			(s) => s.strategy === "trend_pullback",
		),
	);
	const range = bars(900000);
	Object.assign(range.at(-2)!, { o: "98", c: "98", h: "98.2", l: "97.8" });
	Object.assign(range.at(-1)!, { o: "98", c: "98.3", h: "98.5", l: "97.9" });
	assert(
		evaluateStrategies("BTC", range, hourly, cfg, now).signals.some(
			(s) => s.strategy === "range_reversion",
		),
	);
	const breakout = bars(900000);
	Object.assign(breakout.at(-1)!, {
		o: "100",
		c: "100.8",
		h: "101",
		l: "99.8",
		v: "200",
	});
	const signals = evaluateStrategies("BTC", breakout, hourly, cfg, now).signals;
	assert(signals.some((s) => s.strategy === "volatility_breakout"));
	assert.equal(
		evaluateStrategies(
			"BTC",
			breakout,
			hourly,
			{ ...cfg, direction: "short" },
			now,
		).signals.length,
		0,
	);
	assert.throws(() =>
		evaluateStrategies("BTC", breakout.slice(0, -1), hourly, cfg, now),
	);
	assert.throws(() =>
		evaluateStrategies(
			"BTC",
			breakout.filter((_, i) => i !== 60),
			hourly,
			cfg,
			now,
		),
	);
	assert.deepEqual(
		evaluateStrategies(
			"BTC",
			[
				...breakout,
				{
					t: Math.floor(now / 900000) * 900,
					o: "1000",
					c: "1000",
					h: "1001",
					l: "999",
					v: "999",
					confirm: "0",
				},
			],
			hourly,
			cfg,
			now,
		).signals,
		signals,
	);
	const {
		quantExecutionContext,
		validateQuantExecution,
		quantHoldingHours,
	} = await import("../../src/quant/executionContext");
	const { assertQuantEnvironment } = await import("../../src/quant/environment");
	process.env.BINANCE_USE_TESTNET = "false";
	assert.throws(() => assertQuantEnvironment("testnet"));
	process.env.BINANCE_USE_TESTNET = "true";
	assert.equal(
		quantHoldingHours(
			JSON.stringify({ multiQuant: { maxHoldingHours: 1 } }),
			4,
		),
		1,
	);
	const signal = {
		...signals[0],
		entry: 100,
		barClose: Date.now() - 1000,
		expiresAt: Date.now() + 60000,
	};
	const client = {
		getContractInfo: async () => ({ quantoMultiplier: 0.01, orderSizeMin:1, orderSizeMax:100000, lotSize:1 }),
		getOrderBook: async () => ({
			bids: [{ p: 99.99, s: 200000 }],
			asks: [{ p: 100.01, s: 200000 }],
		}),
	};
	await quantExecutionContext.run({ signal, config: { ...cfg, execution: "testnet" } }, async () => {
		await validateQuantExecution("BTC", "long", client);
		const depthReads:number[]=[];
		await validateQuantExecution("BTC", "long", {...client,getOrderBook:async(depthContract:string,depth:number)=>{
			assert.equal(depthContract,"BTC_USDT");depthReads.push(depth);
			return {bids:Array.from({length:depth},(_,i)=>({p:99.999-i*0.0001,s:4000})),asks:Array.from({length:depth},(_,i)=>({p:100.001+i*0.0001,s:4000}))};
		}});
		assert.deepEqual(depthReads,[20,100],"Submission guard also expands truncated contract-unit depth");
		await assert.rejects(validateQuantExecution("ETH", "long", client));
		await assert.rejects(
			validateQuantExecution("BTC", "long", {
				...client,
				getContractInfo: async () => ({ quantoMultiplier: 0 }),
			}),
		);
	});
	assert.equal(quantExecutionContext.getStore(), undefined);
	const { SharedMarketDataCache } = await import(
		"../../src/services/SharedMarketDataCache"
	);
	const actualNow = Date.now;
	let clock = Math.floor(actualNow() / 60000) * 60000 + 10000;
	Date.now = () => clock;
	let calls = 0;
	const cache = new SharedMarketDataCache({
		ttlMs: 120000,
		minFetchIntervalMs: 0,
		clientFactory: () => ({
			getFuturesCandles: async () => {
				calls++;
				return [
					{
						t:
							(Math.floor(clock / 60000) * 60000 -
								(calls === 1 ? 120000 : 60000)) /
							1000,
						c: "100",
						confirm: "1",
					},
				];
			},
		}),
	});
	await cache.getCandles("CACHE_USDT", "1m", 1);
	assert.equal(calls, 1);
	clock += 1000;
	await cache.getCandles("CACHE_USDT", "1m", 1);
	assert.equal(calls, 1);
	clock += 1500;
	await cache.getCandles("CACHE_USDT", "1m", 1);
	assert.equal(
		calls,
		2,
		"missing latest closed bar must retry within seconds, not 120s",
	);
	Date.now = actualNow;
	const { quantDb, initQuantStorage, loadQuantConfig } = await import(
		"../../src/quant/storage"
	);
	await quantDb.execute(
		"CREATE TABLE system_config(key TEXT PRIMARY KEY,value TEXT,updated_at TEXT)",
	);
	await initQuantStorage();
	const { parseAiChoice, advanceAiState, refreshAiSelection, selectWithAi, nextAiAttemptAt } =
		await import("../../src/quant/aiSelector");
 assert.throws(()=>parseAiChoice("",cfg), /空正文/);
 assert.throws(()=>parseAiChoice('{"strategies":',cfg), /不完整/);
 assert.equal(nextAiAttemptAt({fingerprint:"x",attemptedAt:1000,error:"empty"},cfg),121000);
 assert.equal(nextAiAttemptAt({fingerprint:"x",attemptedAt:1000,error:"empty",consecutiveFailures:9},cfg),301000);
 assert.equal(nextAiAttemptAt({fingerprint:"x",attemptedAt:1000},cfg),1000+cfg.aiRefreshMinutes*60000);
	const choice = {
		strategies: ["trend_pullback" as const],
		direction: "long" as const,
		confidence: 0.9,
		entryReadiness:{status:"unknown" as const,reason:"fixture diagnostic"},reason: "uptrend",
	};
	assert.deepEqual(parseAiChoice(JSON.stringify(choice), cfg), choice);
	for (const [bad, message] of [
		[null, /JSON 对象/],
		[[choice], /JSON 对象/],
		[{ ...choice, leverage: 10 }, /未允许的字段/],
		[{ ...choice, confidence: "0.9" }, /置信度格式无效/],
		[{ ...choice, confidence: 1.1 }, /置信度格式无效/],
		[{ ...choice, confidence: -0.1 }, /置信度格式无效/],
		[{ ...choice, confidence: undefined }, /置信度格式无效/],
		[{ ...choice, strategies: ["arbitrary"] }, /不支持的策略/],
		[{ ...choice, strategies: "trend_pullback" }, /必须为数组/],
		[{ ...choice, strategies: ["trend_pullback", "trend_pullback"] }, /重复策略/],
		[{ ...choice, direction: "buy" }, /方向无效/],
		[{ ...choice, reason: "x".repeat(501) }, /理由无效/],
		[{ ...choice, ruleProfile: "standard" }, /未允许的字段/],
	] as const)
		assert.throws(() => parseAiChoice(JSON.stringify(bad), cfg), message);
	assert.throws(() => parseAiChoice(JSON.stringify(choice), { ...cfg, strategies: ["range_reversion"] }), /未启用的策略/);
	assert.throws(() => parseAiChoice(JSON.stringify({ ...choice, ruleProfile: "aggressive" }), { ...cfg, aiRuleSelection: "bounded" }), /规则档位无效/);
	assert.equal(parseAiChoice(JSON.stringify({ ...choice, confidence: cfg.aiMinConfidence }), cfg).confidence, cfg.aiMinConfidence);
	assert(advanceAiState(undefined, parseAiChoice(JSON.stringify({ ...choice, confidence: 0.849 }), cfg), { ...cfg, aiMinConfidence: 0.85 }, Date.now(), "test").lowConfidence);
	assert.deepEqual(parseAiChoice(JSON.stringify({ ...choice, strategies: [] }), cfg).strategies, []);
	const alternate = {
		...choice,
		strategies: ["range_reversion" as const],
		direction: "both" as const,
	};
	let ai = advanceAiState(undefined, choice, cfg, 100000, "fp");
	ai = advanceAiState(ai, alternate, cfg, 200000, "fp");
	assert.deepEqual(ai.active, choice);
	ai = advanceAiState(
		ai,
		alternate,
		cfg,
		100000 + cfg.aiMinHoldMinutes * 60000,
		"fp",
	);
	assert.deepEqual(ai.active, alternate);
	await refreshAiSelection("AI_TEST", cfg, { regime: "trend_up" }, async () =>
		JSON.stringify(choice),
	);
	assert.equal((await selectWithAi("AI_TEST", cfg, {})).source, "ai");
	await refreshAiSelection("AI_TEST", cfg, {}, async () => {
		throw new Error("simulated timeout");
	});
	assert.equal(
		(await selectWithAi("AI_TEST", { ...cfg, aiFallback: "pause" }, {}))
			.strategies.length,
		0,
	);
	assert.equal(
		(await selectWithAi("AI_TEST", cfg, {})).source,
		"fallback_rules",
	);
	const rejected = await refreshAiSelection("AI_TEST", cfg, {}, async () =>
		JSON.stringify({ ...choice, confidence: 0.62 }),
	);
	assert(rejected.lowConfidence);
	assert.equal(rejected.error, undefined);
	assert.match(rejected.notAdoptedReason!, /0\.62.*0\.7/);
	assert.deepEqual(rejected.active, choice, "Rejected refresh retains the last choice for audit only");
	assert.equal(rejected.confirmations, 0);
	const fallback = await selectWithAi("AI_TEST", cfg, {});
	assert.equal(fallback.source, "fallback_rules", "A rejected refresh must not continue using the old AI choice");
	assert.deepEqual(fallback.strategies, cfg.strategies);
	assert.equal(fallback.direction, "both");
	assert.equal(fallback.ruleProfile, "standard");
	assert.deepEqual((await selectWithAi("AI_TEST", { ...cfg, aiFallback: "pause" }, {})).strategies, []);
	const { saveQuantConfig, runMultiQuant, quantStatus } = await import(
		"../../src/quant/runtime"
	);
	const { scannerMarketDataCache } = await import(
		"../../src/services/scannerMarketDataCache"
	);
	const freshNow = Date.now();
	const freshBar = Math.floor(freshNow / 900000) * 900000;
	const liveBars = breakout.map((r, i) => ({
		...r,
		t: (freshBar - (101 - i) * 900000) / 1000,
	}));
	const liveHours = hourly.map((r, i) => ({
		...r,
		t: (Math.floor(freshNow / 3600000) * 3600000 - (101 - i) * 3600000) / 1000,
	}));
	scannerMarketDataCache.getCandles = async (_symbol, timeframe) =>
		timeframe === "1h" ? liveHours : liveBars;
	scannerMarketDataCache.getTicker = async () => ({
		price: 104,
		bid: 103.99,
		ask: 104.01,
	});
	let paperPrice = 100.8;
	let truncatedHistory = true;
	const boundedRequests: URL[] = [];
	globalThis.fetch = async (input) => {
		if (String(input).includes("/klines")) {
			const request = new URL(String(input));
			assert.equal(request.origin, "https://fapi.binance.com");
			assert.equal(request.searchParams.get("symbol"), "BTCUSDT");
			if (request.searchParams.get("interval") === "1h") {
				const hourlyBoundary = Math.floor(freshNow / 3600000) * 3600000;
				assert.equal(request.searchParams.get("endTime"), String(hourlyBoundary - 1));
				const closed = liveHours.filter(row => row.t * 1000 < hourlyBoundary).slice(-79);
				return new Response(JSON.stringify(closed.map(row => [row.t * 1000, row.o, row.h, row.l, row.c, row.v])));
			}
			boundedRequests.push(request);
			assert.equal(request.searchParams.get("interval"), "15m");
			assert.equal(request.searchParams.get("endTime"), String(freshBar - 1));
			const closed = liveBars.filter(row => row.t * 1000 < freshBar).slice(0, truncatedHistory ? -1 : undefined);
			return new Response(JSON.stringify(closed.map(row => [row.t * 1000, row.o, row.h, row.l, row.c, row.v])));
		}
		if (String(input).includes("/exchangeInfo")) return new Response(JSON.stringify(fixtureBinanceContracts(["BTCUSDT"])));
		if (String(input).includes("/premiumIndex")) return new Response(JSON.stringify({symbol:"BTCUSDT",markPrice:String(paperPrice),time:Date.now()}));
		assert(String(input).includes("/depth"));
		return new Response(
			JSON.stringify({
				bids: [[String(paperPrice-0.01), "2000"]],
				asks: [[String(paperPrice+0.01), "2000"]],
			}),
			{ status: 200 },
		);
	};
	await saveQuantConfig(cfg);
	assert.equal((await loadQuantConfig()).mode, "multi");
	const candleReader = scannerMarketDataCache.getCandles;
	const boundedReader = scannerMarketDataCache.getCandlesThrough;
	let scanCurrent = true, cancelledReads = 0;
	scannerMarketDataCache.getCandlesThrough = async (symbol, timeframe) => {
		assert.equal(symbol, "CANCEL_A_USDT");
		cancelledReads++;
		scanCurrent = false;
		return timeframe === "1h" ? liveHours : liveBars;
	};
	await runMultiQuant([{symbol:"CANCEL_A"},{symbol:"CANCEL_B"}], {isCurrent:()=>scanCurrent});
	assert.equal(cancelledReads, 2, "Stopping inside the first symbol fetch must prevent every later symbol");
	assert.equal((await quantDb.execute("SELECT COUNT(*) AS n FROM quant_paper_positions")).rows[0].n, 0);
	cancelledReads = 0;
	await runMultiQuant([{symbol:"CANCEL_QUEUE"}], {isCurrent:()=>false});
	assert.equal(cancelledReads, 0, "Cancelled queued scans must not fetch or execute");
	scannerMarketDataCache.getCandlesThrough = boundedReader;
	scannerMarketDataCache.getCandles = async (...args) => {
		const rows = await candleReader(...args);
		return args[0] === "BTC_USDT" && args[1] === "15m" ? rows.slice(0, -2) : rows;
	};
	await runMultiQuant([{ symbol: "BTC_USDT" }]);
	assert.equal(boundedRequests.length, 1);
	assert.equal((await quantDb.execute("SELECT COUNT(*) AS n FROM quant_events WHERE id LIKE 'evaluation:BTC:%'")).rows[0].n, 0);
	assert.equal((await quantDb.execute("SELECT COUNT(*) AS n FROM quant_paper_positions")).rows[0].n, 0);
	truncatedHistory = false;
	scannerMarketDataCache.clear("BTC_USDT");
	const statusForBtc = async () => (await quantDb.execute("SELECT status FROM quant_events WHERE id LIKE 'evaluation:BTC:%'")).rows[0]?.status;
	scannerMarketDataCache.getCandlesThrough = async (symbol, timeframe) => {
		if (symbol === "BUDGET_TIMEOUT_USDT") return new Promise(resolve => setTimeout(() => resolve([]), 900));
		return timeframe === "1h" ? liveHours : liveBars;
	};
	await runMultiQuant([{ symbol: "BTC_USDT" }, { symbol: "BUDGET_TIMEOUT_USDT" }], { marketReadBudgetMs: 800 });
	assert.equal(await statusForBtc(), "pending", "A later history timeout must leave an earlier candidate retryable");
	const fixtureFetch = globalThis.fetch;
	let releaseDepth: (() => void) | undefined;
	let depthTimer: ReturnType<typeof setTimeout> | undefined;
	globalThis.fetch = (input, init) => String(input).includes("/depth")
		? new Promise(resolve => {
			releaseDepth = () => resolve(fixtureFetch(input, init));
			depthTimer = setTimeout(releaseDepth, 1400);
		})
		: fixtureFetch(input, init);
	try {
		await runMultiQuant([{ symbol: "BTC_USDT" }], { marketReadBudgetMs: 1100 });
		assert(releaseDepth, "The same-bar retry must reach the fresh order book assessment");
		assert.equal(await statusForBtc(), "pending", "An order book timeout must leave the candidate retryable");
		assert.equal((await quantDb.execute("SELECT COUNT(*) AS n FROM quant_paper_positions")).rows[0].n, 0);
	} finally {
		clearTimeout(depthTimer);
		releaseDepth?.();
		globalThis.fetch = fixtureFetch;
		scannerMarketDataCache.getCandlesThrough = boundedReader;
	}
	await runMultiQuant([{ symbol: "BTC_USDT" }], { marketReadBudgetMs: 5000 });
	assert.equal(boundedRequests.length, 2, "Complete same-source history must resume evaluation in the same bar");
	assert.equal(await statusForBtc(), "evaluated", "Same-bar completion must promote the existing candidate once");
	assert.equal((await quantDb.execute("SELECT COUNT(*) AS n FROM quant_events WHERE id LIKE 'evaluation:BTC:%'")).rows[0].n, 1);
	scannerMarketDataCache.clear("BTC_USDT");
	scannerMarketDataCache.getCandles = candleReader;
	let positions = await quantDb.execute("SELECT * FROM quant_paper_positions");
	assert.equal(positions.rows.length, 1);
	// Exit monitoring now uses mark/depth evidence, not only the cached ticker.
	paperPrice = 104;
	await runMultiQuant([{ symbol: "BTC_USDT" }]);
	positions = await quantDb.execute("SELECT * FROM quant_paper_positions");
	assert.equal(positions.rows.length, 1, "same bar must not reopen");
	assert.equal(positions.rows[0].status, "closed");
	assert(Number(positions.rows[0].pnl) > 0);
	assert((await quantStatus()).summary.length > 0);
 const aiCfg = {...cfg, selection:"ai" as const, aiFallback:"pause" as const};
 await saveQuantConfig(aiCfg);
 await refreshAiSelection("BTC",aiCfg,{},async()=>{throw new Error("empty response");});
 await runMultiQuant([{symbol:"BTC_USDT"}]);
 const beforeRecovery = Number((await quantDb.execute("SELECT COUNT(*) AS n FROM quant_events WHERE id LIKE 'evaluation:BTC:%:policy:%'")).rows[0].n);
 await refreshAiSelection("BTC",aiCfg,{},async()=>JSON.stringify({...choice,strategies:["volatility_breakout"],direction:"both"}));
 await runMultiQuant([{symbol:"BTC_USDT"}]);
 const afterRecovery = Number((await quantDb.execute("SELECT COUNT(*) AS n FROM quant_events WHERE id LIKE 'evaluation:BTC:%:policy:%'")).rows[0].n);
 assert.equal(afterRecovery,beforeRecovery+1,"AI recovery must reevaluate the same closed bar");
 const beforeReadinessChange=Number((await quantDb.execute("SELECT COUNT(*) AS n FROM quant_paper_positions")).rows[0].n);
 await refreshAiSelection("BTC",aiCfg,{},async()=>JSON.stringify({...choice,strategies:["volatility_breakout"],direction:"both",entryReadiness:{status:"ready",reason:"diagnostic changed only"}}));
 await runMultiQuant([{symbol:"BTC_USDT"}]);
 assert.equal(Number((await quantDb.execute("SELECT COUNT(*) AS n FROM quant_events WHERE id LIKE 'evaluation:BTC:%:policy:%'")).rows[0].n),afterRecovery,"Readiness must not change policy identity or trigger same-bar reexecution");
 assert.equal(Number((await quantDb.execute("SELECT COUNT(*) AS n FROM quant_paper_positions")).rows[0].n),beforeReadinessChange,"Readiness change must not create duplicate orders");
 const originalCandles=scannerMarketDataCache.getCandles;
 const originalBoundedCandles=scannerMarketDataCache.getCandlesThrough;
 let executionReads=0;
 scannerMarketDataCache.getCandles=async(...args)=>{if(args[1]===aiCfg.timeframe)executionReads++;return originalCandles(...args);};
 scannerMarketDataCache.getCandlesThrough=async(...args)=>{
   if(args[1]===aiCfg.timeframe)executionReads++;
   return originalBoundedCandles.call(scannerMarketDataCache,...args);
 };
 await runMultiQuant([{symbol:"BTC_USDT"}]);
 assert.equal(executionReads,0,"An unchanged AI policy and closed bar must skip execution-candle loading");
 assert.equal(Number((await quantDb.execute("SELECT COUNT(*) AS n FROM quant_events WHERE id LIKE 'evaluation:BTC:%:policy:%'")).rows[0].n),afterRecovery);
 await saveQuantConfig({...aiCfg,minEdgeBps:aiCfg.minEdgeBps+1});
 await runMultiQuant([{symbol:"BTC_USDT"}]);
 assert.equal(executionReads,1,"A full configuration change must reevaluate within the same bar");
 assert.equal(Number((await quantDb.execute("SELECT COUNT(*) AS n FROM quant_events WHERE id LIKE 'evaluation:BTC:%:policy:%'")).rows[0].n),afterRecovery+1);
 scannerMarketDataCache.getCandles=originalCandles;
 scannerMarketDataCache.getCandlesThrough=originalBoundedCandles;
 assert.equal((await quantDb.execute("SELECT * FROM quant_paper_positions")).rows.length,1,"AI policy recovery must not duplicate an existing signal/order");
	await saveQuantConfig({ ...cfg, mode: "legacy" });
	assert.equal(await runMultiQuant([]), false);
	process.env.BINANCE_USE_TESTNET = "false";
	await assert.rejects(saveQuantConfig({ ...cfg, execution: "testnet" }));
	process.env.BINANCE_USE_TESTNET = "true";
	const { OkxClient } = await import("../../src/services/okxClient");
	const okx: any = Object.create(OkxClient.prototype);
	okx.request = async (method: string, path: string, query: any, body: any) => {
		assert.equal(method, "POST");
		assert.equal(query, undefined);
		assert(body);
		if (path.endsWith("order-algo")) {
			assert.equal(body.instId, "ETH-USDT-SWAP");
			assert.equal(body.slTriggerPx, "2000");
			return [{ algoId: "test", sCode: "0" }];
		}
		assert(Array.isArray(body));
		return [{ sCode: "0" }];
	};
	assert.equal(await okx.placeProtectiveStop("ETH_USDT", "long", 2000), "test");
	await okx.cancelProtectiveStop("ETH_USDT", "test");
 await saveQuantConfig(cfg);
 const {preTradeRiskCheck}=await import("../../src/tools/trading/tradeExecution");
 const oldRoute=await preTradeRiskCheck({symbol:"BTC",side:"long",leverage:2,amountUsdt:20,source:"scanner",riskProfile:"scalp",timeHorizon:"scalp"});assert.equal(oldRoute.reasonCode,"quant_mode_changed");
 const oversized=await quantExecutionContext.run({signal,config:cfg},()=>preTradeRiskCheck({symbol:"BTC",side:"long",leverage:2,amountUsdt:21,source:"scanner",riskProfile:"scalp",timeHorizon:"scalp"}));assert.equal(oversized.reasonCode,"quant_budget_exceeded");
	quantDb.close();
	console.log(
		"PASS: strategy signals, closed bars, mode persistence, paper lifecycle, deduplication, testnet guard, scoped execution and OKX POST bodies",
	);
}
main()
	.then(() => process.exit(0))
	.catch((e) => {
		console.error(e);
		process.exit(1);
	});
