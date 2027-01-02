import "./offlineTrading.mjs";
import assert from "node:assert/strict";

// Only for isolated system tests. Even in simulated GTX mode all market/account data is local.
export async function equitySupplyFixture(mockGtx = false) {
	const bases = [
		"NVDA",
		"AAPL",
		"MSFT",
		"AMD",
		"TSLA",
		"COIN",
		"SPY",
		"QQQ",
		"META",
	];
	Object.assign(process.env, {
		EXCHANGE: "binance",
		BINANCE_USE_TESTNET: "true",
		BINANCE_USE_WEBSOCKET: "false",
		TOKENIZED_STOCK_MODULE_ENABLED: "true",
		TOKENIZED_STOCK_CONTRACT_ENABLED: "true",
		TOKENIZED_STOCK_CONTRACT_WATCHLIST: bases.join(","),
		TOKENIZED_STOCK_CONTRACT_EXECUTION_MODE: mockGtx ? "testnet" : "dry_run",
		...(mockGtx && {
			TRADING_ACCOUNT_ID: "offline-gtx-check",
			TOKENIZED_STOCK_CONTRACT_RESTING_LIMIT_ENABLED: "true",
		}),
		TOKENIZED_STOCK_CONTRACT_BUDGET_USDT: "500",
		TOKENIZED_STOCK_CONTRACT_MAX_CONCURRENT_POSITIONS: mockGtx ? "2" : "6",
		TOKENIZED_STOCK_CONTRACT_DECISION_MODE: "quant_only",
		TOKENIZED_STOCK_CONTRACT_ENABLED_STRATEGIES:
			"xsec_momentum,crypto_proxy_zscore",
		TOKENIZED_STOCK_CONTRACT_PREMARKET_AI_ADVISOR: "false",
		TOKENIZED_STOCK_CONTRACT_PREMARKET_GATE_MODE: "off",
	});
	const { createClient } = await import("../../../src/database/runtimeClient");
	const db = createClient({ url: process.env.DATABASE_URL! });
	const { CREATE_TABLES_SQL } = await import("../../../src/database/schema");
	await db.executeMultiple(CREATE_TABLES_SQL);
	const { BinanceClient } = await import("../../../src/services/binanceClient");
	const { readPolicy, previewPolicy, applyPolicy } = await import(
		"../../../src/system/instrumentPolicy"
	);
	const { captureUsEquityPortfolioSnapshot: capture } = await import(
		"../../../src/services/tokenizedStockPortfolioPlanner"
	);
	const { alignedProxy, closedBars, tradingWindow, regularClose, completeDaily } =
		await import("../../../src/marketDiscovery/equitySupply");
	const { exchangeRateLimiter } = await import(
		"../../../src/services/exchangeRateLimiter"
	);
	exchangeRateLimiter.acquire = async () => {};
	const assetClass = "tokenized_equity_derivative";
	const now = Date.parse("2026-12-16T20:30:00Z");
	const H = 3600000;
	const raw = [...bases, "AMZN"].map((symbol) => ({
		symbol: symbol + "USDT",
		status: "TRADING",
		contractType: "TRADIFI_PERPETUAL",
		underlyingType: "EQUITY",
		quoteAsset: "USDT",
		marginAsset: "USDT",
		filters: [
			{
				filterType: "MARKET_LOT_SIZE",
				minQty: "0.01",
				stepSize: "0.01",
				maxQty: "10000",
			},
			{ filterType: "MIN_NOTIONAL", notional: "5" },
			{ filterType: "PRICE_FILTER", tickSize: "0.01" },
			{
				filterType: "LOT_SIZE",
				minQty: "0.01",
				stepSize: "0.01",
				maxQty: "10000",
			},
		],
	}));
	const feed = { missing: "", lag: false };
	const reads: string[] = [];
	(BinanceClient.prototype as any).fetchText = async (url: string) => {
		const u = new URL(url),
			p = u.searchParams,
			s = p.get("symbol"),
			tf = p.get("interval"),
			path = u.pathname.split("/").at(-1);
		reads.push([path, s, tf].join("|"));
		let data: any;
		if (path === "exchangeInfo") data = { symbols: raw };
		else if (path === "depth")
			data = { T: now, bids: [[99.99, 500]], asks: [[100.01, 500]] };
		else if (path === "premiumIndex") data = { markPrice: 100, indexPrice: 100 };
		else if (path === "24hr") data = { lastPrice: 100, quoteVolume: 5e7 };
		else if (path === "klines") {
			const step = tf === "1h" ? H : tf === "30m" ? H / 2 : H / 4;
			const end = p.has("endTime")
				? Number(p.get("endTime")) + 1
				: Math.floor(now / step) * step;
			const n = Number(p.get("limit"));
			data = Array.from({ length: n }, (_, i) => [
				end - (n - i) * step,
				99,
				101,
				98,
				99 + i * 0.001,
				100,
			]);
			if (s === feed.missing && tf === "30m") data = [];
			if (s === "BTCUSDT" && feed.lag) data.pop();
		} else throw Error("Unexpected fixture request " + path);
		return {
			res: new Response("", {
				status: 200,
				headers: { "Content-Type": "application/json" },
			}),
			text: JSON.stringify(data),
		};
	};
	const client: any = new BinanceClient("fixture", "fixture", true, false);
	client.getFuturesAccount = async () => ({ available: 1000, total: 1000 });
	const change = async (mode: "off" | "authorized" | "observe") => {
		const p = await readPolicy(assetClass);
		const preview = await previewPolicy({
			...p,
			deniedSymbols: ["META"],
			observedSymbols: ["AMZN"],
			equityDiscoveryMode: mode,
			recommendation: { limit: 3 },
		});
		assert(!preview.requiresConfirmation);
		await applyPolicy({
			previewId: preview.previewId,
			expectedRevision: p.revision,
		});
		reads.length = 0;
	};
	return { db, client, change, capture, now, H, reads, feed, alignedProxy, closedBars, tradingWindow, regularClose, completeDaily };
}
