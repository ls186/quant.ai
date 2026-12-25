import "./helpers/offlineTrading.mjs";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

Object.assign(process.env, {
	EXCHANGE: "binance",
	BINANCE_USE_TESTNET: "true",
	BINANCE_USE_WEBSOCKET: "false",
	TOKENIZED_STOCK_MODULE_ENABLED: "true",
	TOKENIZED_STOCK_CONTRACT_ENABLED: "true",
	TOKENIZED_STOCK_CONTRACT_WATCHLIST: "NVDAUSDT,COINUSDT,SPYUSDT,QQQUSDT",
	TOKENIZED_STOCK_CONTRACT_EXECUTION_MODE: "dry_run",
});

const { createClient } = await import("../../src/database/runtimeClient");
const { CREATE_TABLES_SQL } = await import("../../src/database/schema");
const { resolveThreeEngineMarginCaps } = await import("../../src/services/tokenizedStockContractConfig");
const { classifyTokenizedStockSession, computeNext15mBarCloseDelayMs } = await import(
	"../../src/services/tokenizedStockContractSession"
);
const { computeTokenizedStockContractSchedulerIntervalMs } = await import(
	"../../src/scheduler/tokenizedStockContractLoop"
);
const { runUsEquityLookaheadCheck } = await import("../../src/backtesting/backtestVerification");
const { getBinanceUsEquityCatalog } = await import("../../src/services/tokenizedStockContractUniverse");
const { observeEquities } = await import("../../src/marketDiscovery/equityAdapter");
const { readPolicy, previewPolicy, applyPolicy } = await import("../../src/system/instrumentPolicy");
const {
	upsertUsEquityEarningsEvents,
	getUsEquityEarningsBlackoutSymbols,
} = await import("../../src/services/usEquityEarningsCalendar");
const {
	checkUsEquityPreMarketSymbolEntry,
	resolveUsEquityPreMarketGate,
} = await import("../../src/services/usEquityPreMarketGate");
const { loadExternalUsEquitySma200Map } = await import("../../src/services/usEquityThreeEngines");
const { previewUsEquityBacktestApply, saveUsEquityBacktestRun } = await import(
	"../../src/services/usEquityBacktestLabService"
);
const { buildUsEquityPerformanceReport } = await import("../../src/services/usEquityRadarService");
const { computeTradingAnalytics } = await import("../../src/services/tradingAnalyticsService");
const { quantDb } = await import("../../src/quant/storage");

const tmpDir = mkdtempSync(join(tmpdir(), "us-equity-p0p1-"));
const dbUrl = `file:${join(tmpDir, "test.db").replaceAll("\\", "/")}`;

try {
	await quantDb.executeMultiple(CREATE_TABLES_SQL);
	const db = createClient({ url: dbUrl });
	await db.executeMultiple(CREATE_TABLES_SQL);
	try {
		// =========================================================================
		// 1. P0: 三引擎统一保证金上限（实盘规划 / 下单风控 / 回测共享口径）
		// =========================================================================
		const xsecCaps = resolveThreeEngineMarginCaps({
			strategy: "xsec_momentum",
			maxSymbolMarginPct: 0.08,
			maxTotalMarginPct: 0.2,
			sessionSizeMultiplier: 1,
		});
		assert.equal(xsecCaps.symbolMarginPct, 0.3);
		assert.equal(xsecCaps.totalMarginPct, 0.7);

		const ibsCaps = resolveThreeEngineMarginCaps({
			strategy: "ibs_rsi2_daily",
			maxSymbolMarginPct: 0.08,
			maxTotalMarginPct: 0.2,
			sessionSizeMultiplier: 1,
		});
		assert.equal(ibsCaps.symbolMarginPct, 0.2);
		assert.equal(ibsCaps.totalMarginPct, 0.45);

		const proxyCaps = resolveThreeEngineMarginCaps({
			strategy: "crypto_proxy_zscore",
			maxSymbolMarginPct: 0.08,
			maxTotalMarginPct: 0.2,
			sessionSizeMultiplier: 0.5,
		});
		assert.equal(proxyCaps.symbolMarginPct, 0.15);
		assert.equal(proxyCaps.totalMarginPct, 0.45);

		// =========================================================================
		// 2. P0: 三引擎调度周期（常规早盘按 1H 对齐，尾盘 15:15-16:00 ET 按 15m 对齐）
		// =========================================================================
		const morningTs = Date.parse("2026-12-04T15:02:00Z"); // Fri 10:02:00 ET
		const morningSession = classifyTokenizedStockSession(new Date(morningTs));
		// 兼容旧调用（未传策略列表）保持原 15m 对齐
		assert.equal(
			computeTokenizedStockContractSchedulerIntervalMs(morningSession, morningTs),
			computeNext15mBarCloseDelayMs(morningTs, 6_000),
		);
		// 三引擎模式下早盘不再每 15m 空跑，而是对齐到下一根 1H 收盘 +6s（58m 6s）
		const threeEngineMorning = computeTokenizedStockContractSchedulerIntervalMs(
			morningSession,
			morningTs,
			["xsec_momentum", "ibs_rsi2_daily", "crypto_proxy_zscore"],
		);
		assert.equal(threeEngineMorning, 58 * 60_000 + 6_000);

		const closingTs = Date.parse("2026-12-04T20:20:00Z"); // Fri 15:20:00 ET
		const closingSession = classifyTokenizedStockSession(new Date(closingTs));
		const threeEngineClosing = computeTokenizedStockContractSchedulerIntervalMs(
			closingSession,
			closingTs,
			["xsec_momentum", "ibs_rsi2_daily"],
		);
		assert.equal(threeEngineClosing, 10 * 60_000 + 6_000, "尾盘触发窗必须对齐 15m 收盘 +6s");

		// =========================================================================
		// 3. P0: 回测严谨度截断验证必须透传 range.endTime（禁止丢参导致长周期截断）
		// =========================================================================
		const HOUR_MS = 3_600_000;
		const eqStart = Date.parse("2026-10-05T00:00:00Z");
		const makeEqSeries = (isBtc: boolean) =>
			Array.from({ length: 320 }, (_, i) => {
				const common = 0.0005 * i + 0.01 * Math.sin(i / 10);
				const residual = i === 180 ? 0.021 : 0.01 * Math.sin(i);
				const c = (isBtc ? 60000 : 100) * Math.exp(common + (isBtc ? 0 : residual));
				return { t: eqStart + i * HOUR_MS, o: c, h: c + 0.1, l: c - 0.1, c, v: 1000 };
			});
		const eqStock = makeEqSeries(false);
		const eqBtc = makeEqSeries(true);
		const observedEndTimes: number[] = [];
		const lookahead = await runUsEquityLookaheadCheck({
			cutFraction: 0.7,
			backtestInput: {
				symbols: ["COINUSDT"],
				days: 14,
				budgetUsdt: 500,
				executionStyle: "market",
				enabledStrategies: ["crypto_proxy_zscore"],
				weekendGuardMode: "allow",
				client: {
					getFuturesCandles: async (symbol: string, interval: string, _limit?: number, _retries?: number, range?: { endTime?: number }) => {
						if (range?.endTime !== undefined) observedEndTimes.push(range.endTime);
						return interval !== "1h" ? [] : symbol === "BTC_USDT" ? eqBtc : eqStock;
					},
				},
			},
		});
		assert.equal(lookahead.status, "clean");
		assert.ok(
			observedEndTimes.some((et) => et === lookahead.cutTime),
			`truncClient 必须把 cutTime(${lookahead.cutTime}) 通过 range.endTime 透传给行情客户端`,
		);

		// =========================================================================
		// 4. P1: 动态标的发现透传 listedAt/underlyingSubType + 成熟新股自动准入 + 30天新股隔离
		// =========================================================================
		const now = Date.now();
		const DAY_MS = 86_400_000;
		const mockClient: any = {
			getTradFiEquityContracts: async () => [
				{
					symbol: "NVDAUSDT",
					contractType: "TRADIFI_PERPETUAL",
					underlyingType: "EQUITY",
					underlyingSubType: ["SEMICONDUCTOR"],
					listedAt: now - 180 * DAY_MS,
					network: "testnet",
					status: "TRADING",
					quoteAsset: "USDT",
					marginAsset: "USDT",
				},
				{
					// 不在硬编码 REVIEWED_STANDARD 中，但已上市 45 天 -> 动态准入
					symbol: "ORCLUSDT",
					contractType: "TRADIFI_PERPETUAL",
					underlyingType: "EQUITY",
					underlyingSubType: ["SOFTWARE"],
					listedAt: now - 45 * DAY_MS,
					network: "testnet",
					status: "TRADING",
					quoteAsset: "USDT",
					marginAsset: "USDT",
				},
				{
					// 新上市仅 10 天 -> 新股冷却观察区
					symbol: "NEWIPOUSDT",
					contractType: "TRADIFI_PERPETUAL",
					underlyingType: "EQUITY",
					underlyingSubType: ["TECH"],
					listedAt: now - 10 * DAY_MS,
					network: "testnet",
					status: "TRADING",
					quoteAsset: "USDT",
					marginAsset: "USDT",
				},
				{
					// 无 listedAt 且未人工核验 -> unclassified
					symbol: "MYSTERYUSDT",
					contractType: "TRADIFI_PERPETUAL",
					underlyingType: "EQUITY",
					network: "testnet",
					status: "TRADING",
					quoteAsset: "USDT",
					marginAsset: "USDT",
				},
			],
			getWhitelistRankingTickers: async () => [
				{ symbol: "NVDAUSDT", lastPrice: 140, quoteVolume: 80_000_000, priceChangePercent: 2.1 },
				{ symbol: "ORCLUSDT", lastPrice: 185, quoteVolume: 55_000_000, priceChangePercent: 1.8 },
				{ symbol: "NEWIPOUSDT", lastPrice: 50, quoteVolume: 40_000_000, priceChangePercent: 5.0 },
				{ symbol: "MYSTERYUSDT", lastPrice: 20, quoteVolume: 30_000_000, priceChangePercent: 1.0 },
			],
			getOrderBook: async () => ({
				exchangeTimestamp: now,
				bids: [
					{ p: 100, s: 800 },
					{ p: 99.98, s: 800 },
				],
				asks: [
					{ p: 100.02, s: 800 },
					{ p: 100.04, s: 800 },
				],
			}),
		};

		const catalog = await getBinanceUsEquityCatalog({
			client: mockClient,
			exchange: "binance",
			executionMode: "dry_run",
			forceRefresh: true,
		});
		const orclItem = catalog.items.find((i) => i.symbol === "ORCLUSDT");
		assert.ok(orclItem, "目录应包含新上市 ORCLUSDT");
		assert.ok(orclItem.listedDays !== null && orclItem.listedDays !== undefined && orclItem.listedDays >= 44);
		assert.deepEqual(orclItem.underlyingSubType, ["SOFTWARE"]);

		const p0 = await readPolicy("tokenized_equity_derivative");
		const preview = await previewPolicy({
			...p0,
			equityDiscoveryMode: "observe",
			equityObserveScope: "catalog",
			recommendation: { limit: 6, maxPerSector: 2 },
		});
		await applyPolicy({ previewId: preview.previewId, expectedRevision: p0.revision });
		const obs = await observeEquities({ client: mockClient });
		const pickedOrcl = obs.items.find((i) => i.symbol === "ORCLUSDT");
		assert.ok(pickedOrcl, "上市满 30 天的 Binance TradFi 标的不应被硬编码卡死，应通过客观质量闸门动态入选");
		assert.equal(pickedOrcl.discoveryTier, "dynamic_verified");
		assert.ok(pickedOrcl.depthUsdt && pickedOrcl.depthUsdt > 100_000, "应采集盘口前 5 档深度 USDT");
		assert.equal(obs.excluded.newly_listed_cooling, 1, "上市未满 30 天的新合约应归入 newly_listed_cooling");
		assert.equal(obs.excluded.unclassified, 1, "缺少 listedAt 且未核验的合约仍应保持 unclassified");

		// =========================================================================
		// 5. P1: 结构化财报日历黑名单（合并进盘前闸门，无须依赖 LLM）
		// =========================================================================
		const upserted = await upsertUsEquityEarningsEvents(
			[
				{ symbol: "NVDAUSDT", reportDate: "2026-12-08", timing: "amc", source: "nasdaq_calendar" },
				{ symbol: "AAPLUSDT", reportDate: "2026-12-15", timing: "bmo", source: "nasdaq_calendar" },
			],
			db,
		);
		assert.equal(upserted, 2);
		const blackout = await getUsEquityEarningsBlackoutSymbols({
			dayKey: "2026-12-07",
			watchlistSymbols: ["NVDAUSDT", "AAPLUSDT", "COINUSDT"],
			disableNetwork: true,
			db,
		});
		assert.deepEqual(blackout.blockedSymbols, ["NVDAUSDT"], "次日财报的 NVDA 必须命中前 24h 黑名单");

		// 同步写入默认 DB 测试 resolveUsEquityPreMarketGate 合并（aiEnabled=false 依然强制生效）
		await upsertUsEquityEarningsEvents([
			{ symbol: "COINUSDT", reportDate: "2026-12-04", timing: "amc", source: "test_seed" },
		]);
		const spyBars = Array.from({ length: 140 }, (_, i) => ({
			t: eqStart + i * HOUR_MS,
			o: 500 + i * 0.1,
			h: 503 + i * 0.1,
			l: 497 + i * 0.1,
			c: 500 + i * 0.1,
			v: 1000,
		}));
		const gate = await resolveUsEquityPreMarketGate({
			dayKey: "2026-12-04",
			mode: "balanced",
			aiEnabled: false,
			spyBars1h: spyBars,
			qqqBars1h: spyBars,
			watchlistSymbols: ["NVDAUSDT", "COINUSDT"],
			contexts: {},
		});
		assert.ok(gate.blockedSymbols.includes("COINUSDT"), "盘前闸门即使关闭 AI 也必须合并结构化财报黑名单");
		const checkCoin = checkUsEquityPreMarketSymbolEntry({
			gate,
			symbol: "COINUSDT",
			side: "long",
			stockBars1h: spyBars,
		});
		assert.equal(checkCoin.allowed, false);
		assert.equal(checkCoin.reasonCode, "premarket_event_symbol_blocked");

		// =========================================================================
		// 6. P1: SMA200 多源兜底（Yahoo 429 时自动回退 Stooq 日线 CSV）
		// =========================================================================
		const stooqLines = ["Date,Open,High,Low,Close,Volume"];
		for (let i = 0; i < 220; i++) {
			const day = new Date(Date.parse("2026-01-02T12:00:00Z") + i * DAY_MS).toISOString().slice(0, 10);
			const close = (100 + i * 0.25).toFixed(2);
			stooqLines.push(`${day},${close},${close},${close},${close},1000000`);
		}
		const stooqCsv = stooqLines.join("\n");
		let stooqCalled = false;
		const smaMap = await loadExternalUsEquitySma200Map(["MSFTUSDT"], {
			forceRefresh: true,
			skipDiskCache: true,
			fetchImpl: (async (url: string | URL) => {
				const s = String(url);
				if (s.includes("yahoo.com")) {
					return new Response("Too Many Requests", { status: 429 });
				}
				if (s.includes("stooq.com")) {
					stooqCalled = true;
					return new Response(stooqCsv, { status: 200 });
				}
				return new Response("", { status: 404 });
			}) as typeof globalThis.fetch,
		});
		assert.equal(stooqCalled, true, "Yahoo 429 时必须自动回退 Stooq 日线 CSV");
		assert.ok(smaMap.MSFT && Object.keys(smaMap.MSFT).length >= 20, "Stooq 回退必须成功产出逐日 SMA200");

		// =========================================================================
		// 7. P1: 回测应用预览包含 maxLeverage 且落库剥离 allTrades
		// =========================================================================
		const fakeResult: any = {
			id: "eqbt_p0p1_check",
			generatedAt: new Date().toISOString(),
			durationMs: 10,
			params: {
				symbols: ["NVDAUSDT"],
				days: 60,
				budgetUsdt: 500,
				riskPercent: 1.0,
				maxLeverage: 3,
				stopAtrMult: 2.0,
				takeProfitRMultiple: 2.5,
				breakevenRMultiple: 1.2,
				maxHoldingHours: 240,
				maxConcurrentPositions: 6,
				maxSectorPositions: 2,
				folds: 4,
				executionStyle: "gtx",
				gtxTtlMinutes: 60,
				require4hAlignment: false,
				postSlCooldownMinutes: 0,
				enabledStrategies: ["xsec_momentum", "ibs_rsi2_daily", "crypto_proxy_zscore"],
				weekendGuardMode: "block_new",
				preMarketGateMode: "balanced",
				allowOvernightEntries: false,
				feeBpsPerSide: 4,
				slippageBpsPerSide: 2,
				fundingBpsPer8h: 1,
				label: "p0p1",
			},
			dataWindow: { startAt: "", endAt: "", interval: "1h", spyReturnPct: 0, qqqReturnPct: 0, cachedSymbols: 1, fetchedSymbols: 0 },
			summary: {
				initialEquity: 500, finalEquity: 560, totalTrades: 15, wins: 10, losses: 5,
				winRatePct: 66.7, profitFactor: 1.8, netPnlUsdt: 60, returnPct: 12,
				maxDrawdownUsdt: 20, maxDrawdownPct: 4, maxConsecutiveLosses: 2, calmarRatio: 3,
				positiveFolds: 3, totalFolds: 4, avgWinUsdt: 10, avgLossUsdt: -8,
				longTrades: 8, longPnlUsdt: 35, shortTrades: 7, shortPnlUsdt: 25,
				totalFeesUsdt: 3, avgHoldingHours: 24, expectancyR: 0.4, barsEvaluated: 500,
				gtxPlaced: 15, gtxFilled: 15, gtxFillRatePct: 100,
			},
			folds: [],
			byStrategy: [],
			bySymbol: [],
			bySector: [],
			equityCurve: [],
			trades: [],
			allTrades: [{ id: "should_not_persist_in_db" }],
			warnings: [],
		};
		await saveUsEquityBacktestRun(fakeResult, db);
		const rawSaved = (
			await db.execute({ sql: "SELECT result_json FROM us_equity_backtest_runs WHERE id = ?", args: [fakeResult.id] })
		).rows[0] as Record<string, unknown>;
		assert.ok(!String(rawSaved.result_json || "").includes("should_not_persist_in_db"), "落库必须剥离 allTrades 避免体积膨胀");

		const applyPreview = await previewUsEquityBacktestApply(fakeResult.id, db);
		assert.ok(
			applyPreview.diffs.some((d) => d.key === "TOKENIZED_STOCK_CONTRACT_MAX_LEVERAGE" && d.nextValue === "3"),
			"回测应用差异预览必须包含 TOKENIZED_STOCK_CONTRACT_MAX_LEVERAGE",
		);

		// =========================================================================
		// 8. P2: 美股分口径绩效归因与收益日历数据聚合（支持 dry_run / testnet / live 切换）
		// =========================================================================
		await db.execute(`
			CREATE TABLE IF NOT EXISTS tokenized_stock_contract_positions (
				position_id TEXT PRIMARY KEY,
				asset_class TEXT NOT NULL,
				symbol TEXT NOT NULL,
				contract TEXT NOT NULL,
				side TEXT NOT NULL,
				status TEXT NOT NULL,
				leverage REAL NOT NULL,
				quantity REAL NOT NULL,
				entry_price REAL NOT NULL,
				mark_price REAL NOT NULL,
				margin_usdt REAL NOT NULL,
				notional_usdt REAL NOT NULL,
				unrealized_pnl REAL NOT NULL DEFAULT 0,
				stop_loss REAL,
				take_profit REAL,
				native_stop_order_id TEXT,
				risk_usd REAL,
				max_holding_hours REAL,
				opened_at TEXT NOT NULL,
				updated_at TEXT NOT NULL,
				source TEXT NOT NULL,
				llm_decision_id TEXT,
				idempotency_key TEXT UNIQUE,
				metadata_json TEXT
			)
		`);
		await db.execute(`
			CREATE TABLE IF NOT EXISTS tokenized_stock_contract_trades (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				position_id TEXT NOT NULL,
				timestamp TEXT NOT NULL,
				symbol TEXT NOT NULL,
				contract TEXT NOT NULL,
				side TEXT NOT NULL,
				type TEXT NOT NULL,
				quantity REAL NOT NULL,
				price REAL NOT NULL,
				margin_usdt REAL NOT NULL,
				notional_usdt REAL NOT NULL,
				leverage REAL NOT NULL,
				source TEXT NOT NULL,
				order_id TEXT,
				idempotency_key TEXT UNIQUE,
				metadata_json TEXT
			)
		`);
		await db.execute({
			sql: `INSERT INTO tokenized_stock_contract_trades
				(position_id,timestamp,symbol,contract,side,type,quantity,price,margin_usdt,notional_usdt,leverage,source,metadata_json)
				VALUES
				('p-dry-1','2026-12-01T15:00:00Z','NVDAUSDT','NVDA_USDT','long','open',1,100,50,100,2,'us_equity_quant:xsec_momentum','{"executionMode":"dry_run","strategy":"xsec_momentum"}'),
				('p-dry-1','2026-12-03T15:00:00Z','NVDAUSDT','NVDA_USDT','long','close',1,112,50,112,2,'xsec_rebalance','{"executionMode":"dry_run","entryPrice":100,"realizedPnl":11.8,"fee":0.2,"reason":"rebalance"}'),
				('p-test-1','2026-12-02T15:00:00Z','COINUSDT','COIN_USDT','short','open',1,200,100,200,2,'us_equity_quant:crypto_proxy_zscore','{"executionMode":"testnet","strategy":"crypto_proxy_zscore"}'),
				('p-test-1','2026-12-02T20:00:00Z','COINUSDT','COIN_USDT','short','close',1,205,100,205,2,'stop_loss','{"executionMode":"testnet","entryPrice":200,"realizedPnl":-5.2,"fee":0.2,"reason":"stop_loss"}')`,
		});
		const perfAll = await buildUsEquityPerformanceReport({ mode: "all", db });
		assert.equal(perfAll.summary.totalClosedTrades, 2);
		assert.equal(perfAll.byModeCounts.dry_run, 1);
		assert.equal(perfAll.byModeCounts.testnet, 1);
		assert.equal(perfAll.calendarTrades.length, 2);
		assert.equal(perfAll.byStrategy.length, 2);

		const perfDry = await buildUsEquityPerformanceReport({ mode: "dry_run", db });
		assert.equal(perfDry.summary.totalClosedTrades, 1);
		assert.equal(perfDry.summary.netPnlUsdt, 11.8);
		assert.equal(perfDry.summary.winRatePct, 100);
		assert.equal(perfDry.calendarTrades[0].strategy, "xsec_momentum");

		// 10. Plan A: Unified Analytics (computeTradingAnalytics) supports US Equity equityMode breakdown
		const anlAll = await computeTradingAnalytics(db, {
			assetClass: "us_equity",
			equityMode: "all",
			range: "all",
		});
		assert.equal(anlAll.summary.totalTrades, 2, "equityMode=all should include both dry_run and testnet closes");
		assert.ok(Math.abs(anlAll.summary.netPnl - 6.6) < 1e-6);

		const anlDry = await computeTradingAnalytics(db, {
			assetClass: "us_equity",
			equityMode: "dry_run",
			range: "all",
		});
		assert.equal(anlDry.summary.totalTrades, 1, "equityMode=dry_run should isolate dry_run closes");
		assert.ok(Math.abs(anlDry.summary.netPnl - 11.8) < 1e-6);

		const anlTest = await computeTradingAnalytics(db, {
			assetClass: "us_equity",
			equityMode: "testnet",
			range: "all",
		});
		assert.equal(anlTest.summary.totalTrades, 1, "equityMode=testnet should isolate testnet closes");
		assert.ok(Math.abs(anlTest.summary.netPnl - -5.2) < 1e-6);

		const anlDefault = await computeTradingAnalytics(db, {
			assetClass: "us_equity",
			range: "all",
		});
		assert.equal(
			anlDefault.summary.totalTrades,
			1,
			"default equityMode (live_and_testnet) must remain backward-compatible and exclude dry_run",
		);
	} finally {
		db.close();
	}
} finally {
	try {
		rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
	} catch {}
}

console.log("PASS US Equity P0+P1 hardening: margin caps, 3-engine schedule, endTime verification, dynamic discovery, earnings blackout, Stooq SMA200 fallback & apply parity");
