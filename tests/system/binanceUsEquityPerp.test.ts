import "./helpers/offlineTrading.mjs";
import "./helpers/verifiedBinance";
import { bindRuntimeOwner } from "../../src/quant/environment";
import type { ExecutionFill } from "../../src/services/executionFills";
import { ProtectiveStopTriggerCrossedError } from "../../src/services/protectiveStopConflict";
import assert from "node:assert/strict";
import { createClient } from "@libsql/client";

process.env.TRADING_ACCOUNT_ID = "offline-binanceUsEquityPerp";
Object.assign(process.env, {
	EXCHANGE: "binance",
	BINANCE_USE_TESTNET: "true",
	BINANCE_USE_WEBSOCKET: "false",
	TOKENIZED_STOCK_MODULE_ENABLED: "true",
	TOKENIZED_STOCK_CONTRACT_ENABLED: "true",
	TOKENIZED_STOCK_CONTRACT_WATCHLIST: "NVDAUSDT,TSLAUSDT,SPYUSDT,QQQUSDT",
	TOKENIZED_STOCK_CONTRACT_EXECUTION_MODE: "testnet",
	TOKENIZED_STOCK_CONTRACT_BUDGET_USDT: "500",
	TOKENIZED_STOCK_CONTRACT_MAX_LEVERAGE: "2",
	TOKENIZED_STOCK_CONTRACT_MAX_SYMBOL_MARGIN_PCT: "0.40",
	TOKENIZED_STOCK_CONTRACT_MAX_TOTAL_MARGIN_PCT: "0.80",
	TOKENIZED_STOCK_CONTRACT_RISK_PERCENT: "1.0",
	TOKENIZED_STOCK_CONTRACT_MAX_CONCURRENT_POSITIONS: "2",
});
delete process.env.TOKENIZED_STOCK_ALLOW_LIVE_EXECUTION;

const actualNow = Date.now;
const fixedNow = Date.parse("2026-12-04T15:00:00Z"); // Friday 10:00 ET (regular session)
Date.now = () => fixedNow;

const db = createClient({ url: process.env.DATABASE_URL! });
const { CREATE_TABLES_SQL } = await import("../../src/database/schema");
await db.executeMultiple(CREATE_TABLES_SQL);
await bindRuntimeOwner(db);

const { normalizeUnderlyingSymbol } = await import("../../src/services/stockReferencePriceProvider");
const {
	isTokenizedStockContractSymbol,
	isTokenizedStockLiveExecutionAllowed,
	registerDynamicTokenizedStockBaseSymbols,
} = await import("../../src/services/tokenizedStockContractConfig");
const { getBinanceUsEquityCatalog } = await import("../../src/services/tokenizedStockContractUniverse");
const { filterOutTokenizedStockExchangePositions } = await import("../../src/services/tokenizedStockOrderOwnership");
const { readBook } = await import("../../src/portfolio/capture");
const { portfolioPolicy } = await import("../../src/portfolio/policy");
const { initPortfolio } = await import("../../src/portfolio/store");
await initPortfolio(db);
const tradingService = await import("../../src/services/tokenizedStockContractTradingService");
const planner = await import("../../src/services/tokenizedStockPortfolioPlanner");
const { classifyTokenizedStockSession } = await import("../../src/services/tokenizedStockContractSession");
const { setRuntimeConfigOverrides, clearRuntimeConfigOverrides } = await import("../../src/utils/runtimeConfig");
const { quantEnvironment } = await import("../../src/quant/environment");

function makeHourlyCandles(startPrice: number, step: number, count = 75) {
	const out: Array<{ t: number; o: number; h: number; l: number; c: number; v: number }> = [];
	const baseTs = fixedNow - count * 3_600_000;
	let px = startPrice;
	for (let i = 0; i < count; i++) {
		const o = px;
		const c = px + step;
		out.push({
			t: baseTs + i * 3_600_000,
			o,
			h: Math.max(o, c) + Math.abs(step) * 0.5 + 0.5,
			l: Math.min(o, c) - Math.abs(step) * 0.5 - 0.5,
			c,
			v: 1000,
		});
		px = c;
	}
	return out;
}

try {
	// 1. Underlying ticker normalization bugfix
	assert.equal(normalizeUnderlyingSymbol("NFLX"), "NFLX", "NFLX must NOT be stripped to NFL");
	assert.equal(normalizeUnderlyingSymbol("BX"), "BX", "BX must NOT be stripped to B");
	assert.equal(normalizeUnderlyingSymbol("NVDA"), "NVDA");
	assert.equal(normalizeUnderlyingSymbol("SPAX"), "SPY", "Legacy SPAX alias maps to SPY");
	assert.equal(normalizeUnderlyingSymbol("NVDX"), "NVDA", "Legacy NVDX alias maps to NVDA");

	// 2. Dynamic TradFi catalog discovery & scanner exclusion
	const mockCatalogClient: any = {
		getTradFiEquityContracts: async () => [
			{
				name: "NVDA_USDT",
				symbol: "NVDAUSDT",
				status: "TRADING",
				contractType: "TRADIFI_PERPETUAL",
				underlyingType: "EQUITY",
				network: "testnet", quoteAsset: "USDT", marginAsset: "USDT",
				orderSizeMin: 0.01,
				lotSize: 0.01,
				minNotional: 5,
				tickSize: 0.01,
			},
			{
				name: "NFLX_USDT",
				symbol: "NFLXUSDT",
				status: "TRADING",
				contractType: "TRADIFI_PERPETUAL",
				underlyingType: "EQUITY",
				network: "testnet", quoteAsset: "USDT", marginAsset: "USDT",
				orderSizeMin: 0.01,
				lotSize: 0.01,
				minNotional: 5,
				tickSize: 0.01,
			},
		],
		getWhitelistRankingTickers: async () => [
			{ symbol: "NVDAUSDT", lastPrice: "190.5", priceChangePercent: "3.2", quoteVolume: "750000000" },
			{ symbol: "NFLXUSDT", lastPrice: "910.0", priceChangePercent: "-0.8", quoteVolume: "120000000" },
		],
	};
	const catalog = await getBinanceUsEquityCatalog({
		client: mockCatalogClient,
		exchange: "binance",
		executionMode: "testnet",
	});
	assert.equal(catalog.items.length, 2, "Catalog should contain both TradFi equities");
	assert.equal(catalog.items[0].symbol, "NVDAUSDT", "Catalog should sort by 24h quote volume descending");
	assert.equal(isTokenizedStockContractSymbol("NFLXUSDT"), true, "Discovered NFLXUSDT must be dynamically isolated from crypto");
	registerDynamicTokenizedStockBaseSymbols(["CRCL"]);
	assert.equal(isTokenizedStockContractSymbol("CRCLUSDT"), true);
	assert.equal(isTokenizedStockContractSymbol("BTCUSDT"), false);
	assert.equal(isTokenizedStockLiveExecutionAllowed(), false, "Live execution env gate defaults closed");

	// Status is contract-scoped, including when exchange IDs overlap between symbols.
	const { externalEquityEntries } = await import("../../src/services/externalPositionPolicy");
	const { normalizeExchangeOpenOrders } = await import("../../src/utils/openOrdersFormat");
	const scopedOrders = normalizeExchangeOpenOrders([
		{ id:"123", contract:"DOGEUSDT", size:1, price:1 },
		{ id:"123", contract:"NVDA_USDT", size:1, price:100 },
		{ id:"123", contract:"ETH_USDT", clientOrderId:"same-client", size:1, price:100 },
		{ id:"456", contract:"SOL-USDT-SWAP", clientOrderId:"same-client", size:1, price:100 },
	].map(o => ({ ...o, timestamp: 1700000000000 })), [
		{ contract:"DOGE_USDT", orderId:"123", source:"llm_resting", stopLoss:0.9 },
		{ contract:"NVDAUSDT", orderId:"123", source:"us_equity_resting", stopLoss:90 },
		{ contract:"SOL", clientOrderId:"same-client", source:"quant_maker" },
	]);
	assert.deepEqual(scopedOrders.map(o => [o.source, o.stopLoss]), [
		["llm_resting", 0.9], ["us_equity_resting", 90], ["exchange", undefined], ["quant_maker", undefined],
	]);
	const visible = await externalEquityEntries(normalizeExchangeOpenOrders([
		{ id:"same", contract:"NVDA_USDT", size:1, price:100 },
		{ id:"another", clientOrderId:"managed", contract:"NVDA_USDT", size:1, price:100 },
		{ id:"same", contract:"TSLA_USDT", size:-2, price:100, filled:1, positionSide:"SHORT" },
		{ id:"crypto", contract:"BTC_USDT", size:1, price:100 },
		{ id:"reduce", contract:"NVDA_USDT", size:-1, price:100, is_reduce_only:true },
		{ id:"closing", contract:"NVDA_USDT", size:-1, price:100, positionSide:"LONG" },
		{ id:"sl", contract:"NVDA_USDT", size:-1, price:100, order_type:"stop_market" },
		{ id:"tp", contract:"NVDA_USDT", size:-1, price:100, order_type:"take_profit" },
	]), [{ id:"managed", orderId:"same", contract:"NVDA_USDT" }]);
	assert.deepEqual(visible.map(o => [o.contract,o.side,o.remainingQuantity]), [["TSLA_USDT","short",1]]);

	// 3. Real execution: native stop attachment, known crypto resting order coexistence, and cancel on close
	const envId = quantEnvironment().id;
	await db.execute(`
		CREATE TABLE IF NOT EXISTS llm_resting_orders (
			id TEXT PRIMARY KEY,
			environment TEXT NOT NULL,
			symbol TEXT NOT NULL,
			contract TEXT NOT NULL,
			side TEXT NOT NULL,
			order_id TEXT,
			limit_price REAL,
			quantity REAL,
			filled_quantity REAL DEFAULT 0,
			stop_loss REAL,
			owner TEXT,
			status TEXT NOT NULL,
			expires_at TEXT
		)
	`);
	await db.execute({
		sql: `INSERT INTO llm_resting_orders (id, environment, symbol, contract, side, order_id, limit_price, quantity, filled_quantity, stop_loss, owner, status, expires_at)
		      VALUES ('rest-zec-1', ?, 'ZEC', 'ZEC_USDT', 'long', 'crypto-rest-999', 42, 1, 0, 38, 'midterm_4h_trend', 'open', '2026-12-05T00:00:00Z')`,
		args: [envId],
	});

	let exchangeQty = 0;
	let orderSeq = 0;
	let stopSeq = 0;
	const orders = new Map<string, any>();
	const stops = new Map<string, { id: string; contract: string; side: "long" | "short"; triggerPrice: number; status: string }>();
	let failNextStop = false;

	const execClient: any = {
		getOpenConditionalOrders: async () => [],
		getFuturesAccount: async () => ({ total: "1000", unrealisedPnl: "0", available: "1000" }),
		getPendingOrderRisk: async () => [
			// Known crypto 4H resting order: must NOT block US equity open!
			{ id: "crypto-rest-999", contract: "ZECUSDT", kind: "regular", reduceOnly: false },
		],
		getPositions: async () =>
			exchangeQty
				? [{ contract: "NVDA_USDT", size: exchangeQty, positionSide: "LONG", leverage: 2, entryPrice: 190, markPrice: 192 }]
				: [],
		getContractInfo: async () => ({
			quantoMultiplier: 1,
			lotSize: 0.01,
			orderSizeMin: 0.01,
			marketOrderSizeMax: 1000,
			priceTick: 0.01,
			minNotional: 5,
		}),
		getFuturesTicker: async () => ({ last: 190, markPrice: 190, indexPrice: 190.05 }),
		getOrderBook: async () => ({ bids: [[189.98, 500]], asks: [[190.02, 500]] }),
		setLeverage: async () => ({ leverage: 2 }),
		placeOrder: async (req: any) => {
			await req.beforeSend?.();
			const id = `ord-${++orderSeq}`;
			exchangeQty = Number((exchangeQty + req.size).toFixed(8));
			orders.set(id, { id, req });
			return { id };
		},
		getOrder: async (id: string) => {
			const o = orders.get(id);
			return { id: o.id, clientOrderId: o.req.clientOrderId, contract: o.req.contract, size: o.req.size, left: 0, status: "finished", fill_price: 190 };
		},
		getOrderByClientId: async (cid: string) => {
			const o = [...orders.values()].find((row) => row.req.clientOrderId === cid);
			return { id: o.id, clientOrderId: o.req.clientOrderId, contract: o.req.contract, size: o.req.size, left: 0, status: "finished", fill_price: 190 };
		},
		getExecutionFills: async (contract: string, range: any) => {
			const o = orders.get(range.expectedOrder.id);
			return [
				{
					id: `${o.id}-fill`,
					orderId: o.id,
					contract,
					positionSide: "long",
					side: o.req.size > 0 ? "buy" : "sell",
					quantity: Math.abs(o.req.size),
					price: 190,
					fee: 0.02,
					feeCurrency: "USDT",
					timestamp: fixedNow,
				},
			];
		},
		placeProtectiveStop: async (contract: string, side: "long" | "short", triggerPrice: number) => {
			if (failNextStop) throw new ProtectiveStopTriggerCrossedError("Binance -2021");
			const id = `algo-sl-${++stopSeq}`;
			stops.set(id, { id, contract, side, triggerPrice, status: "open" });
			return id;
		},
		getProtectiveStop: async (_contract: string, orderId: string) => {
			const s = stops.get(orderId);
			if (!s || s.status !== "open") return null;
			return {
				id: s.id,
				contract: s.contract,
				active: true,
				side: s.side,
				triggerPrice: s.triggerPrice,
				markPrice: true,
				stopMarket: true,
				closeAll: true,
				reduceOnly: true,
				expiresAt: null,
			};
		},
		cancelProtectiveStop: async (_contract: string, orderId: string) => {
			const s = stops.get(orderId);
			if (s) s.status = "canceled";
			return { ok: true };
		},
	};

	// Cross-asset combined margin ceiling: when crypto positions already consume 88% of shared wallet
	// (available=120 out of total=1000), a new 60U US equity margin (projected 94% > 90% cap) must fail closed.
	const { getAccountHalt } = await import("../../src/services/accountSafety");
	const previousFloor = process.env.ACCOUNT_STOP_LOSS_USDT;
	for (const [floor, available] of [["0", "120"], ["1001", "120"], ["1001", "10"], ["0", "180"]]) {
		process.env.ACCOUNT_STOP_LOSS_USDT = floor;
		if (available === "180") await db.execute("INSERT OR REPLACE INTO system_config(key,value,updated_at) VALUES('runtime:ACCOUNT_GLOBAL_MAX_COMBINED_MARGIN_PCT','0.85',datetime('now'))");
		let reads = 0;
		const tightClient = {
			...execClient,
			getFuturesAccount: async () => { reads++; return { total: "1000", unrealisedPnl: "0", available }; },
		};
		const blockedRes = await tradingService.executeTokenizedStockContractOpen(
			{
				symbol: "NVDAUSDT",
				side: "long",
				leverage: 2,
				marginUsdt: 60,
				confidence: 0.85,
				stopLoss: 184.5,
				takeProfit: 204.0,
				riskUsd: 3.5,
				maxHoldingHours: 72,
				market: { price: 190, bid: 189.98, ask: 190.02, depthUsdt: 50_000, referencePrice: 190.05 },
				session: classifyTokenizedStockSession(new Date(fixedNow)),
				idempotencyKey: "nvda-open-combined-margin-cap-" + floor + "-" + available,
			},
			{ client: tightClient },
		);
		assert.equal(blockedRes.success, false, "Cross-asset combined margin > 90% must block US equity open");
		assert.equal(reads, 1);
		const halt = await getAccountHalt(db);
		if (floor === "0") {
			assert.match(String(blockedRes.message || ""), /联合保证金占用/);
			if (available === "180") {
				assert.match(String(blockedRes.message), /88.0%.*85%/);
				await db.execute("DELETE FROM system_config WHERE key='runtime:ACCOUNT_GLOBAL_MAX_COMBINED_MARGIN_PCT'");
			}
			assert.equal(halt, null);
		} else {
			assert.equal(halt?.reason, "account_equity_floor_reached");
			assert.equal(halt?.closeRequired, true);
			assert.equal(halt?.closeScope, "account");
			await db.execute("DELETE FROM system_config WHERE key='safety:account_halt'"); // isolated fixture
		}
		assert.equal(orderSeq, 0, "Blocked open must not send any exchange order");
	}

	if (previousFloor === undefined) delete process.env.ACCOUNT_STOP_LOSS_USDT;
	else process.env.ACCOUNT_STOP_LOSS_USDT = previousFloor;

	const openRes = await tradingService.executeTokenizedStockContractOpen(
		{
			symbol: "NVDAUSDT",
			side: "long",
			leverage: 2,
			marginUsdt: 60,
			confidence: 0.85,
			stopLoss: 184.5,
			takeProfit: 204.0,
			riskUsd: 3.5,
			maxHoldingHours: 72,
			market: { price: 190, bid: 189.98, ask: 190.02, depthUsdt: 50_000, referencePrice: 190.05 },
			session: classifyTokenizedStockSession(new Date(fixedNow)),
			idempotencyKey: "nvda-open-native-stop-1",
		},
		{ client: execClient },
	);
	assert.equal(openRes.success, true, `NVDA open should succeed alongside crypto 4H resting order: ${openRes.message}`);
	assert.ok(openRes.position?.nativeStopOrderId, "Native stop order ID must be attached and persisted");
	assert.equal(openRes.position?.stopLoss, 184.5);

	// 4. Cross-engine isolation: crypto readBook & crypto monitors must isolate NVDA_USDT
	const testPolicy = portfolioPolicy.parse({
		mode: "shadow",
		riskPercent: 0.5,
		costBps: 10,
		maxSpreadBps: 20,
		tradeLoss: 20,
		accountLoss: 60,
		aiLoss: 40,
		dailyLoss: 50,
		groupLoss: 30,
		strategyLoss: 40,
		grossLimit: 1000,
		sideLimit: 700,
		symbolLimit: 400,
		marginLimit: 200,
		leverage: 2,
		ttlSeconds: 180,
	});
	const book = await readBook(db, execClient, envId, testPolicy, fixedNow);
	assert.equal(book.blocks.includes("inventory_mismatch"), false, `Crypto readBook must not flag US equity as inventory_mismatch: ${book.blocks}`);
	assert(!book.blocks.includes("pending_order"));
	for (const [contract,kind] of [["BTCUSDT","regular"],["ZECUSDT","conditional"]]) {
		const conflict = await readBook(db, {
			...execClient, getPendingOrderRisk: async () => [{id:"crypto-rest-999",contract,kind,reduceOnly:false}],
		},envId,testPolicy,fixedNow);
		assert(conflict.blocks.includes("pending_order"),"an ID from another contract or order type cannot authorize an entry");
	}
	const eqHolding = book.holdings.find((h) => h.symbol === "NVDA");
	assert.ok(eqHolding, "Crypto readBook must see US equity exposure as read-only holding");
	assert.equal(eqHolding?.owner, "equity_perp");
	assert.equal(eqHolding?.canExit, false);
	assert.equal(eqHolding?.protected, true);

	const filteredForMonitors = await filterOutTokenizedStockExchangePositions(db, envId, [
		{ contract: "NVDA_USDT", size: exchangeQty, positionSide: "LONG" },
		{ contract: "BTC_USDT", size: 0.05, positionSide: "LONG" },
	]);
	assert.equal(filteredForMonitors.length, 1, "Crypto stop/trailing/partial monitors must skip US equity positions");
	assert.equal(filteredForMonitors[0].contract, "BTC_USDT");

	// Close NVDA position and verify native stop is cancelled cleanly
	const closeRes = await tradingService.executeTokenizedStockContractClose(
		{ positionId: openRes.position!.positionId, percent: 100, idempotencyKey: "nvda-close-1" },
		{ client: execClient },
	);
	assert.equal(closeRes.success, true, closeRes.message);
	assert.equal(stops.get(openRes.position!.nativeStopOrderId!)?.status, "canceled", "Native stop must be cancelled after full close");

	// Native stop placement failure must trigger automatic emergency close (zero naked position)
	failNextStop = true;
	const failedStopOpen = await tradingService.executeTokenizedStockContractOpen(
		{
			symbol: "NVDAUSDT",
			side: "long",
			leverage: 2,
			marginUsdt: 60,
			confidence: 0.85,
			stopLoss: 184.5,
			market: { price: 190, bid: 189.98, ask: 190.02, depthUsdt: 50_000, referencePrice: 190.05 },
			session: classifyTokenizedStockSession(new Date(fixedNow)),
			idempotencyKey: "nvda-open-stop-fail-1",
		},
		{ client: execClient },
	);
	assert.equal(failedStopOpen.success, false, "Failed native stop must return failure");
	assert.equal(exchangeQty, 0, "Emergency protective close must flatten exchange position when native stop fails");

	// Resting fills settle under a symbol lock. A failed stop must still use
	// the existing reduce-only close path without recursively taking that lock.
	const gtxId = "eqr00000000000000000001";
	const at = new Date(fixedNow).toISOString();
	await db.execute({
		sql: `INSERT INTO tokenized_stock_resting_orders
			(id,order_id,environment,execution_mode,symbol,contract,side,limit_price,quantity,leverage,margin_usdt,
			notional_usdt,stop_loss,invalidation_price,runaway_price,ttl_minutes,expires_at,source,status,created_at,updated_at)
			VALUES (?,'gtx-stop-fail',?,'testnet','NVDAUSDT','NVDA_USDT','long',190,0.5,2,47.5,95,184.5,185,199,60,?,'test','open',?,?)`,
		args: [gtxId, envId, new Date(fixedNow + 3600000).toISOString(), at, at],
	});
	exchangeQty = 0.5;
	orders.set("gtx-stop-fail", { id: "gtx-stop-fail", req: { clientOrderId: gtxId, contract: "NVDA_USDT", size: 0.5 } });
	const priorSequence = orderSeq;
	const failedGtx = await tradingService.syncTokenizedStockRestingOrders({ client: execClient, nowMs: fixedNow, onlyId: gtxId });
	assert.equal(exchangeQty, 0, "A verified terminal GTX fill must not defeat its own emergency stop-failure close");
	assert.equal(orderSeq, priorSequence + 1);
	assert.equal(orders.get(`ord-${orderSeq}`)?.req.reduceOnly, true);
	assert.equal(failedGtx.actions[0]?.action, "error");
	assert.match(failedGtx.actions[0]?.detail ?? "", /已触发紧急平仓/);
	assert.equal(await getAccountHalt(db), null);
	failNextStop = false;

	// The stop may already exist when the first verification times out.
	// After a confirmed emergency exit, never leave an untracked stop or
	// remove someone else's protection. Unknown results keep risk paused.
	const outcomes = [
		"active", "gone", "wrong-id", "unreadable", "cancel-pending", "reopened", "lost-ack",
		"wrong-price", "wrong-side", "triggering", "cancel-ack-lost", "lost-empty", "lost-terminal",
	] as const;
	for (const [index, outcome] of outcomes.entries()) {
		const entryId = "eqr2" + String(index).padStart(2, "0") + "0".repeat(17);
		const oid = "gtx-uncertain-" + index;
		await db.execute({
			sql: `INSERT INTO tokenized_stock_resting_orders
				(id,order_id,environment,execution_mode,symbol,contract,side,limit_price,quantity,leverage,margin_usdt,
				notional_usdt,stop_loss,invalidation_price,runaway_price,ttl_minutes,expires_at,source,status,created_at,updated_at)
				SELECT ?,?,environment,execution_mode,symbol,contract,side,limit_price,quantity,leverage,margin_usdt,
				notional_usdt,stop_loss,invalidation_price,runaway_price,ttl_minutes,expires_at,source,'open',created_at,updated_at
				FROM tokenized_stock_resting_orders WHERE id=?`,
			args: [entryId, oid, gtxId],
		});
		exchangeQty = 0.5;
		const before = orderSeq;
		orders.set(oid, { id: oid, req: { clientOrderId: entryId, contract: "NVDA_USDT", size: 0.5 } });
		const sid = "92233720368547757" + String(index).padStart(2, "0");
		const active = { id: sid, contract: "NVDA_USDT", side: "long" as const, active: true,
			triggerPrice: 184.5, markPrice: true, stopMarket: true, closeAll: true, reduceOnly: true, expiresAt: null };
		const canceled: string[] = [];
		let submission = "", queried = "";
		const result = await tradingService.syncTokenizedStockRestingOrders({
			nowMs: fixedNow, onlyId: entryId, client: {
				...execClient,
				getPositions: async () => outcome === "reopened" && exchangeQty === 0
					? [{ contract: active.contract, size: 1, positionSide: "LONG", leverage: 2, entryPrice: 190, markPrice: 192 }]
					: execClient.getPositions(),
				placeProtectiveStop: async (_name: string, _side: string, _price: number, clientId?: string) => {
					submission = clientId || "";
					if (outcome.startsWith("lost-")) throw Error("lost acknowledgement");
					return sid;
				},
				getProtectiveStop: async () => {
					if (outcome === "wrong-id") return { ...active, id: "someone-else" };
					if (exchangeQty || outcome === "unreadable") throw Error("lookup unavailable");
					if (outcome === "wrong-price") return { ...active, triggerPrice: 185 };
					if (outcome === "wrong-side") return { ...active, side: "short" as const };
					if (outcome === "triggering") return { ...active, active: false, unresolvedTrigger: true };
					return outcome === "gone" || (canceled.length && outcome !== "cancel-pending")
						? { ...active, active: false } : active;
				},
				// An empty list of open orders does not settle an ambiguous submission.
				findProtectiveStop: async () => outcome === "lost-empty" ? null : { ...active, id: "someone-else" },
				getProtectiveStopByClientId: async (_name: string, clientId: string) => {
					queried = clientId;
					return outcome === "lost-empty" ? null : { ...active, active: outcome !== "lost-terminal" };
				},
				cancelProtectiveStop: async (name: string, id: string) => {
					canceled.push(name + "/" + id + "/" + exchangeQty);
					if (outcome === "cancel-ack-lost") throw Error("lost cancellation acknowledgement");
				},
			},
		});
		assert.equal(result.actions[0]?.action, "error", outcome);
		assert.equal(exchangeQty, 0);
		assert.equal(orderSeq, before + 1);
		assert.equal(orders.get(`ord-${orderSeq}`)?.req.reduceOnly, true);
		assert.deepEqual(canceled, ["active", "cancel-pending", "cancel-ack-lost"].includes(outcome) ? ["NVDA_USDT/" + sid + "/0"] : [], outcome);
		const halt = await getAccountHalt(db);
		if (outcome === "active" || outcome === "gone" || outcome === "cancel-ack-lost" || outcome === "lost-terminal") {
			assert.equal(halt, null);
		} else {
			assert.match(halt?.reason ?? "", /^equity_resting_emergency_stop_unconfirmed:/, outcome);
			assert.equal(halt?.closeRequired, false);
			await db.execute("DELETE FROM system_config WHERE key='safety:account_halt'"); // isolated fixture
		}
		if (outcome === "lost-empty" || outcome === "lost-terminal") {
			assert.ok(submission);
			assert.equal(queried, submission);
		}
	}

	// Once the stop is verified, a failing optional TP adapter must never
	// divert this position into the emergency stop-failure close.
	const tpFailureId = "eqr10000000000000000002";
	await db.execute({
		sql: `INSERT INTO tokenized_stock_resting_orders
			(id,order_id,environment,execution_mode,symbol,contract,side,limit_price,quantity,leverage,margin_usdt,
			notional_usdt,stop_loss,take_profit,invalidation_price,runaway_price,ttl_minutes,expires_at,source,status,created_at,updated_at)
			SELECT ?,'gtx-tp-fail',environment,execution_mode,symbol,contract,side,limit_price,quantity,leverage,margin_usdt,
			notional_usdt,stop_loss,205,invalidation_price,runaway_price,ttl_minutes,expires_at,source,'open',created_at,updated_at
			FROM tokenized_stock_resting_orders WHERE id=?`,
		args: [tpFailureId, gtxId],
	});
	exchangeQty = 0.5;
	orders.set("gtx-tp-fail", { id: "gtx-tp-fail", req: { clientOrderId: tpFailureId, contract: "NVDA_USDT", size: 0.5 } });
	const failedTp = await tradingService.syncTokenizedStockRestingOrders({
		client: { ...execClient, get placeNativeTakeProfit() { throw Error("fixture: optional TP unavailable"); } },
		nowMs: fixedNow, onlyId: tpFailureId,
	});
	assert.equal(exchangeQty, 0.5, "TP failure must not close a protected position");
	assert.equal(failedTp.settled, 1);
	assert.equal(await getAccountHalt(db), null);
	const protectedPosition = (await db.execute("SELECT position_id,native_stop_order_id FROM tokenized_stock_contract_positions WHERE status='OPEN'")).rows[0];
	assert.equal(stops.get(String(protectedPosition.native_stop_order_id))?.status, "open");
	assert((await tradingService.executeTokenizedStockContractClose({ positionId: String(protectedPosition.position_id) }, { client: execClient })).success);
	assert.equal(exchangeQty, 0);

	// 5. Live env gate check
	setRuntimeConfigOverrides({
		TOKENIZED_STOCK_CONTRACT_EXECUTION_MODE: "live",
		TOKENIZED_STOCK_CONTRACT_LIVE_ENABLED: "true",
	});
	const liveBlockedRisk = await tradingService.evaluateTokenizedStockContractRisk({
		symbol: "NVDAUSDT",
		side: "long",
		leverage: 2,
		marginUsdt: 50,
		confidence: 0.9,
		market: { price: 190, bid: 189.98, ask: 190.02, depthUsdt: 50_000, referencePrice: 190 },
		session: classifyTokenizedStockSession(new Date(fixedNow)),
	});
	assert.equal(liveBlockedRisk.allowed, false, "Live execution without TOKENIZED_STOCK_ALLOW_LIVE_EXECUTION must be blocked");
	assert.ok(liveBlockedRisk.reasons.some((r) => r.reasonCode === "live_env_gate_closed"));

	// 6. Single-shot structured US Equity Portfolio Decision Planner (dry_run + SPY/QQQ benchmarks + adjudication + cycle persistence)
	setRuntimeConfigOverrides({
		TOKENIZED_STOCK_CONTRACT_EXECUTION_MODE: "dry_run",
		TOKENIZED_STOCK_CONTRACT_LIVE_ENABLED: "false",
		TOKENIZED_STOCK_CONTRACT_DECISION_MODE: "ai_only",
	});
	const plannerClient: any = {
		getTradFiEquityContracts: async () => [
			{ name: "NVDA_USDT", symbol: "NVDAUSDT", status: "TRADING", network: "testnet", contractType: "TRADIFI_PERPETUAL", underlyingType: "EQUITY", quoteAsset: "USDT", marginAsset: "USDT", orderSizeMin: 0.01, lotSize: 0.01, minNotional: 5, tickSize: 0.01 },
			{ name: "SPY_USDT", symbol: "SPYUSDT", status: "TRADING", network: "testnet", contractType: "TRADIFI_PERPETUAL", underlyingType: "EQUITY", quoteAsset: "USDT", marginAsset: "USDT", orderSizeMin: 0.01, lotSize: 0.01, minNotional: 5, tickSize: 0.01 },
			{ name: "QQQ_USDT", symbol: "QQQUSDT", status: "TRADING", network: "testnet", contractType: "TRADIFI_PERPETUAL", underlyingType: "EQUITY", quoteAsset: "USDT", marginAsset: "USDT", orderSizeMin: 0.01, lotSize: 0.01, minNotional: 5, tickSize: 0.01 },
		],
		getAllContracts: async () => [],
		getFuturesAccount: async () => ({ total: "1000", available: "1000" }),
		getContractInfo: async () => ({ quantoMultiplier: 1, lotSize: 0.01, orderSizeMin: 0.01, orderSizeMax: 1000, marketOrderSizeMax: 1000, priceTick: 0.01, minNotional: 5 }),
		getFuturesTicker: async (contract: string) => {
			if (contract === "SPY_USDT") return { last: 600, markPrice: 600, indexPrice: 600.05, fundingRate: 0.0001, quoteVolume24h: 200_000_000, changePercent24h: 0.4 };
			if (contract === "QQQ_USDT") return { last: 520, markPrice: 520, indexPrice: 520.02, fundingRate: 0.0001, quoteVolume24h: 300_000_000, changePercent24h: 0.8 };
			return { last: 195, markPrice: 195, indexPrice: 195.01, fundingRate: 0.00015, quoteVolume24h: 800_000_000, changePercent24h: 4.5 };
		},
		getOrderBook: async (contract: string) => {
			const px = contract === "SPY_USDT" ? 600 : contract === "QQQ_USDT" ? 520 : 195;
			return { bids: [[px - 0.02, 400]], asks: [[px + 0.02, 400]] };
		},
		getFuturesCandles: async (contract: string) => {
			if (contract === "SPY_USDT") return makeHourlyCandles(590, 0.14);
			if (contract === "QQQ_USDT") return makeHourlyCandles(510, 0.14);
			return makeHourlyCandles(180, 0.22);
		},
	};

	const cycle = await planner.runUsEquityPortfolioCycle({
		reason: "unit_test",
		client: plannerClient,
		nowMs: fixedNow,
		llmCompleter: async () => ({
			model: "deepseek-flash",
			usage: { totalTokens: 612, latencyMs: 420 },
			text: JSON.stringify({
				mode: "enter",
				select: {
					symbol: "NVDAUSDT",
					side: "long",
					confidence: 0.84,
					thesis: "NVDA 相对 QQQ 领涨，点差极窄，趋势延续",
					invalidation: "跌破小时 ATR 止损位",
				},
				exits: [],
				rationale: "美东常规盘开启，SPY/QQQ 同步走强，优先选择领涨标的 NVDAUSDT 做多。",
				waitFor: "跟踪止损与 2.5R 目标价。",
			}),
		}),
	});
	assert.equal(cycle.status, "executed", `Cycle should execute NVDAUSDT dry_run entry: ${cycle.reason}`);
	assert.equal(cycle.snapshot?.benchmarks.spy.available, true, "SPY benchmark must be populated");
	assert.equal(cycle.snapshot?.benchmarks.qqq.available, true, "QQQ benchmark must be populated");
	assert.equal(cycle.actions.some((a) => a.type === "open" && a.symbol === "NVDAUSDT" && a.success), true);

	// Adjudicator hard-guard checks (null stripping + confidence rejection)
	const lowConfAdj = planner.adjudicateUsEquityPlan(cycle.snapshot!, {
		mode: "enter",
		select: { symbol: "NVDAUSDT", side: "long", confidence: 0.35, thesis: "weak" },
		exits: null,
		rationale: "too weak",
	});
	assert.equal(lowConfAdj.plan.mode, "hold", "Low confidence must be rejected to hold");
	assert.ok(lowConfAdj.rejectedReasons.some((r) => r.startsWith("confidence_below_threshold")));

	const nullSelectAdj = planner.adjudicateUsEquityPlan(cycle.snapshot!, {
		mode: "hold",
		select: null,
		exits: [],
		rationale: "观望",
	});
	assert.equal(nullSelectAdj.source, "llm", "select: null must be stripped cleanly without falling back");
	assert.equal(nullSelectAdj.plan.mode, "hold");

	// Verify persistence
	const storedCycles = await planner.listTokenizedStockCycles(5);
	assert.equal(storedCycles.length, 1);
	assert.equal(storedCycles[0].id, cycle.id);

	// Verify syncTokenizedStockPositionProtections closes dry_run position when TP hits and persists realizedPnl
	const stateAfterOpen = await tradingService.getTokenizedStockContractState();
	assert.equal(stateAfterOpen.positions.length, 1);
	const tp = stateAfterOpen.positions[0].takeProfit!;
	const tpActions = await tradingService.syncTokenizedStockPositionProtections({
		client: { getFuturesTicker: async () => ({ markPrice: tp + 1, last: tp + 1 }) },
		nowMs: fixedNow + 60_000,
	});
	assert.equal(tpActions.some((a) => a.action === "take_profit_closed"), true, "Take profit monitor must close position on target hit");
	const stateAfterTpClose = await tradingService.getTokenizedStockContractState({ tradesLimit: 5 });
	const tpCloseTrade = stateAfterTpClose.trades.find((t) => t.type === "close");
	assert.ok(
		tpCloseTrade && Number(tpCloseTrade.metadata?.realizedPnl) > 0,
		`Close trade must persist positive realizedPnl on TP hit: ${JSON.stringify(tpCloseTrade?.metadata)}`,
	);

	// 6b. quant_ai strict gate: must block naked entry when quantSignal is null AND skip paid LLM when idle
	setRuntimeConfigOverrides({
		TOKENIZED_STOCK_CONTRACT_DECISION_MODE: "quant_ai",
	});
	let quantAiIdleLlmCalls = 0;
	const quantAiIdleCycle = await planner.runUsEquityPortfolioCycle({
		reason: "quant_ai_gate_test",
		client: plannerClient,
		nowMs: fixedNow + 70_000,
		llmCompleter: async () => {
			quantAiIdleLlmCalls += 1;
			return { text: "{}", model: "should-not-call", usage: {} };
		},
	});
	assert.equal(quantAiIdleLlmCalls, 0, "quant_ai must skip paid LLM when no quantSignal and no holdings/resting orders");
	assert.equal(quantAiIdleCycle.status, "hold");
	const nakedAiAttempt = planner.adjudicateUsEquityPlan(quantAiIdleCycle.snapshot!, {
		mode: "enter",
		select: { symbol: "NVDAUSDT", side: "long", confidence: 0.85, thesis: "naked chase" },
		exits: [],
		rationale: "attempt naked entry",
	});
	assert.equal(nakedAiAttempt.plan.mode, "hold", "quant_ai adjudicator must reject entry when quantSignal is null");
	assert.ok(nakedAiAttempt.rejectedReasons.includes("quant_ai_requires_quant_signal"));
	setRuntimeConfigOverrides({
		TOKENIZED_STOCK_CONTRACT_DECISION_MODE: "ai_only",
	});

	// 7. Native stop isolation (ensureNativeProtection) + external exchange stop-trigger auto-reconciliation
	const { ensureNativeProtection } = await import("../../src/services/nativeProtection");
	setRuntimeConfigOverrides({
		TOKENIZED_STOCK_CONTRACT_EXECUTION_MODE: "testnet",
		TOKENIZED_STOCK_CONTRACT_LIVE_ENABLED: "false",
	});
	const openForStopTest = await tradingService.executeTokenizedStockContractOpen(
		{
			symbol: "NVDAUSDT",
			side: "long",
			leverage: 2,
			marginUsdt: 60,
			confidence: 0.88,
			stopLoss: 184.5,
			takeProfit: 205,
			market: { price: 190, bid: 189.98, ask: 190.02, depthUsdt: 50_000, referencePrice: 190.05 },
			session: classifyTokenizedStockSession(new Date(fixedNow)),
			idempotencyKey: "nvda-open-reconcile-1",
		},
		{ client: execClient },
	);
	assert.equal(openForStopTest.success, true, openForStopTest.message);
	await ensureNativeProtection(db, execClient);
	assert.equal(await getAccountHalt(db), null, "Crypto ensureNativeProtection must ignore US equity position and never halt");

	// Replay the demo anomaly. A signed residual must never change sides or become
	// an ordinary partial reduction. Do not create another close or protective order.
	const { BinanceClient } = await import("../../src/services/binanceClient");
	for (const [side, amt] of [["LONG","-0.016"],["SHORT","0.016"]]) {
		const adapter = Object.assign(Object.create(BinanceClient.prototype), {
			positionsGeneration: 0, positionsReadSequence: 0,
			readPositionRisk: async () => [{symbol:"ETHUSDT",positionSide:side,positionAmt:amt}],
		});
		await assert.rejects(adapter.getPositions(0,{forceRefresh:true}),/方向与数量符号/);
	}
	const guarded = openForStopTest.position!;
	const orderCount = orders.size;
	const stopCount = stops.size;
	const stopClient = (actual: number, filled: number, child = "child") => ({
		...execClient,
		getPositions: async () => [],
		getProtectiveStop: async () => ({
			id: guarded.nativeStopOrderId!, contract:guarded.contract, active:false,
			side:guarded.side, triggerPrice:guarded.stopLoss!, markPrice:true, stopMarket:true,
			closeAll:true, reduceOnly:true, expiresAt:null,
			execution:{orderId:"child",clientOrderId:"sl",quantity:actual,triggeredAt:fixedNow+1000},
		}),
		getExecutionFills: async () => [{
			id:"stop-fill", orderId:child, contract:guarded.contract, positionSide:"long" as const,
			side:"sell" as const, quantity:filled, price:184.5,fee:.02,feeCurrency:"USDT",timestamp:Date.parse(guarded.openedAt)+1001,
		}],
	});
	const qty = guarded.quantity;
	const full = stopClient(qty, qty);
	const receipt = await full.getProtectiveStop();
	const { execution: _exec, ...withoutChild } = receipt;
	const { binanceProtectiveStop } = await import("../../src/services/protectiveStopDetails");
	for (const algoStatus of ["TRIGGERED","FINISHED"]) {
		const partialReceipt = binanceProtectiveStop({algoStatus, algoId:"123", symbol:"NVDAUSDT"}, "NVDA_USDT","123");
		assert.equal(partialReceipt?.unresolvedTrigger,true);
	}
	for (const [client, halt] of [
		[{...full, getProtectiveStop:async()=>null},false],
		[{...full, getProtectiveStop:async()=>{throw Error("timeout");}},false],
		[{...full, getProtectiveStop:async()=>({...withoutChild,unresolvedTrigger:true})},false],
		[{...full, getProtectiveStop:async()=>({...withoutChild,active:true})},false],
		[{...full, getProtectiveStop:async()=>withoutChild,getExecutionFills:async()=>[]},false],
		[{...full, getExecutionFills:async()=>(await full.getExecutionFills()).map((f: ExecutionFill)=>({...f,positionSide:"short" as const}))},false],
		[{...full, getExecutionFills:async()=>{
			const [half] = await stopClient(qty,qty/2).getExecutionFills();
			return [half,half];
		}},false],
		[stopClient(qty, qty, "unrelated"), false],
		[stopClient(qty, qty / 2), false],
		[stopClient(qty * 54 / 38, qty), true],
		[stopClient(qty, qty * 54 / 38), true],
		[{...execClient,getPositions:async()=>[{contract:guarded.contract,positionSide:"LONG",size:-.016}]},true],
	] as const) {
		const actions = await tradingService.syncTokenizedStockPositionProtections({client,nowMs:fixedNow+120000});
		assert.ok(actions.some(a=>a.action==="error"));
		assert.equal(Boolean(await getAccountHalt(db)),halt);
		const unchanged = await tradingService.getTokenizedStockContractState({tradesLimit:5});
		assert.equal(unchanged.positions.find(p=>p.positionId===guarded.positionId)?.quantity,qty);
		assert.equal(orders.size,orderCount);
		assert.equal(stops.size,stopCount);
		if (halt) await db.execute("DELETE FROM system_config WHERE key='safety:account_halt'"); // isolated fixture only
	}
	exchangeQty = 0;
	const stopEntry = stops.get(guarded.nativeStopOrderId!);
	if (stopEntry) stopEntry.status = "triggered";
	const reconActions = await tradingService.syncTokenizedStockPositionProtections({
		client: stopClient(qty, qty),
		nowMs: fixedNow + 120_000,
	});
	assert.equal(
		reconActions.some((a) => a.action === "external_stop_reconciled"),
		true,
		`Protection sync must auto-reconcile exchange-triggered native stop: ${JSON.stringify(reconActions)}`,
	);
	const afterReconState = await tradingService.getTokenizedStockContractState({ tradesLimit: 5 });
	assert.equal(afterReconState.positions.length, 0, "Position slot must be freed after native stop auto-reconciliation");
	const reconTrade = afterReconState.trades.find((t) => t.idempotencyKey === `eq-reconcile-${openForStopTest.position!.positionId}`);
	assert.ok(
		reconTrade && typeof reconTrade.metadata?.realizedPnl === "number" && Number(reconTrade.metadata?.realizedPnl) < 0,
		`Reconciled stop close trade must persist negative realizedPnl: ${JSON.stringify(reconTrade?.metadata)}`,
	);
	assert.equal(reconTrade?.source, "native_stop_triggered");
	assert.equal(reconTrade?.orderId, "child", "Reconciled stop close trade must record execution orderId, not algo stop id");

	// 7b. Native take-profit close reconciliation: when SL expired without execution and TP triggered,
	// trade must record source='native_take_profit' and the actual TP execution orderId (never the expired SL algo id).
	const openForTpTest = await tradingService.executeTokenizedStockContractOpen(
		{
			symbol: "NVDAUSDT",
			side: "long",
			leverage: 2,
			marginUsdt: 60,
			confidence: 0.88,
			stopLoss: 184.5,
			takeProfit: 205,
			market: { price: 190, bid: 189.98, ask: 190.02, depthUsdt: 50_000, referencePrice: 190.05 },
			session: classifyTokenizedStockSession(new Date(fixedNow)),
			idempotencyKey: "nvda-open-tp-reconcile-1",
		},
		{ client: execClient },
	);
	assert.equal(openForTpTest.success, true, openForTpTest.message);
	const tpGuarded = openForTpTest.position!;
	const fakeTpAlgoId = "algo-tp-100099";
	await db.execute({
		sql: "UPDATE tokenized_stock_contract_positions SET metadata_json = json_set(COALESCE(metadata_json,'{}'), '$.nativeTpOrderId', ?) WHERE position_id = ?",
		args: [fakeTpAlgoId, tpGuarded.positionId],
	});
	exchangeQty = 0;
	const syncTp = (visible: boolean) => tradingService.syncTokenizedStockPositionProtections({
		client: {
			...execClient,
			getPositions: async () => [],
			getProtectiveStop: async (_contract: string, id: string) =>
				id === tpGuarded.nativeStopOrderId
					? {
						id, contract: tpGuarded.contract, active: false,
						side: tpGuarded.side, triggerPrice: tpGuarded.stopLoss!, markPrice: true, stopMarket: true,
						closeAll: true, reduceOnly: true, expiresAt: null,
					}
					: !visible ? null : {
						id, contract: tpGuarded.contract, active: false,
						side: tpGuarded.side, triggerPrice: 205, markPrice: true, stopMarket: false,
						closeAll: true, reduceOnly: true, expiresAt: null,
						execution: { orderId: "exec-tp-143270068", clientOrderId: "tp", quantity: tpGuarded.quantity, triggeredAt: fixedNow + 2000 },
					},
			getExecutionFills: async () => [{
				id: "tp-fill-1", orderId: "exec-tp-143270068", contract: tpGuarded.contract, positionSide: "long" as const,
				side: "sell" as const, quantity: tpGuarded.quantity, price: 205, fee: 0.02, feeCurrency: "USDT", timestamp: Date.parse(tpGuarded.openedAt) + 2001,
			}],
		},
		nowMs: fixedNow + 180_000,
	});
	const pendingTp = await syncTp(false);
	assert.equal(pendingTp.some(a => a.action === "external_stop_reconciled"), false, "Missing TP details must not be booked as a manual close");
	const tpReconActions = await syncTp(true);
	assert.equal(tpReconActions.some((a) => a.action === "external_stop_reconciled"), true);
	const afterTpState = await tradingService.getTokenizedStockContractState({ tradesLimit: 10 });
	const tpTrade = afterTpState.trades.find((t) => t.idempotencyKey === `eq-reconcile-${tpGuarded.positionId}`);
	assert.equal(tpTrade?.source, "native_take_profit", "Triggered native TP must record source='native_take_profit'");
	assert.equal(tpTrade?.orderId, "exec-tp-143270068", "Triggered native TP must record real execution orderId, never expired SL algo id");
	assert.ok(typeof tpTrade?.metadata?.realizedPnl === "number" && Number(tpTrade.metadata.realizedPnl) > 0);

	// 8. US Equity Post-Only (GTX) resting limit order lifecycle (dry_run fill + expiry + AI limit/orderReviews adjudication)
	setRuntimeConfigOverrides({
		TOKENIZED_STOCK_CONTRACT_EXECUTION_MODE: "dry_run",
		TOKENIZED_STOCK_CONTRACT_LIVE_ENABLED: "false",
		TOKENIZED_STOCK_CONTRACT_RESTING_LIMIT_ENABLED: "true",
		TOKENIZED_STOCK_CONTRACT_RESTING_MAX_CONCURRENT: "2",
		TOKENIZED_STOCK_CONTRACT_RESTING_MAX_TTL_MINUTES: "120",
		TOKENIZED_STOCK_CONTRACT_RESTING_MAX_DISTANCE_PCT: "3.0",
	});
	const nonPassiveRes = await tradingService.placeTokenizedStockRestingOrder(
		{
			symbol: "NVDAUSDT",
			side: "long",
			limitPrice: 195.5, // >= ask -> must be rejected as non-passive
			stopLoss: 185,
			leverage: 2,
			marginUsdt: 50,
			confidence: 0.85,
			session: classifyTokenizedStockSession(new Date(fixedNow)),
			market: { price: 195, bid: 194.98, ask: 195.02, depthUsdt: 50_000, referencePrice: 195 },
		},
		{ client: plannerClient, nowMs: fixedNow },
	);
	assert.equal(nonPassiveRes.success, false, "Non-passive long GTX order above ask must be rejected");
	assert.equal(nonPassiveRes.reasonCode, "limit_not_passive");

	// A late polling tick must expire a closing signal before considering a simulated touch.
	const closingNow = Date.parse("2026-12-29T20:15:06Z");
	Date.now = () => closingNow;
	try {
		const closingInput = {
			symbol: "NVDAUSDT", side: "long", limitPrice: 193, stopLoss: 186, takeProfit: 207,
			leverage: 2, marginUsdt: 50, confidence: 0.86, ttlMinutes: 120, strategy: "xsec_momentum",
			session: classifyTokenizedStockSession(new Date(closingNow)),
			market: { price: 195, bid: 194.98, ask: 195.02, depthUsdt: 50_000, referencePrice: 195 },
			xsecBounds: {signalRefPrice: 193, stopLoss: 186, takeProfit: 207},
		} as const;
		const breached = await tradingService.placeTokenizedStockRestingOrder({
			...closingInput, market: {...closingInput.market, bid: 185.99, ask: 186.01, price: 186},
		}, {client: plannerClient, nowMs: closingNow});
		assert.equal(breached.reasonCode,"equity_price_changed");
		const closingOrder = await tradingService.placeTokenizedStockRestingOrder(closingInput,
			{client: plannerClient, nowMs: closingNow});
		assert.equal(closingOrder.success,true,closingOrder.message);
		assert.equal(closingOrder.order?.limitPrice,194.92);
		assert.equal(closingOrder.order?.stopLoss,187.92);
		assert.equal(closingOrder.order?.invalidationPrice,187.92);
		assert.equal(closingOrder.order?.takeProfit,208.92);
		assert.equal(closingOrder.order?.metadata?.signalRefPrice,193);
		assert.ok(closingOrder.order!.marginUsdt <= 50);
		assert.equal(closingOrder.order?.expiresAt,"2026-12-29T20:59:00.000Z");
		const afterClose = Date.parse("2026-12-29T21:00:10Z");
		Date.now = () => afterClose;
		const expired = await tradingService.syncTokenizedStockRestingOrders({
			client: {getFuturesTicker: async () => ({last:192.9,markPrice:192.9})}, nowMs: afterClose,
		});
		assert.equal(expired.settled,0);
		assert.equal(expired.cancelled,1);
		assert.equal(expired.actions[0].action,"expired");
	} finally { Date.now = () => fixedNow; }

	const dryRestRes = await tradingService.placeTokenizedStockRestingOrder(
		{
			symbol: "NVDAUSDT",
			side: "long",
			limitPrice: 193.0,
			stopLoss: 186.0,
			takeProfit: 207.0,
			leverage: 2,
			marginUsdt: 50,
			confidence: 0.86,
			ttlMinutes: 60,
			strategy: "midterm_4h_trend",
			source: "us_equity_quant_ai:midterm_4h_trend:gtx",
			llmDecisionId: "fixture-planner",
			session: classifyTokenizedStockSession(new Date(fixedNow)),
			market: { price: 195, bid: 194.98, ask: 195.02, depthUsdt: 50_000, referencePrice: 195 },
		},
		{ client: plannerClient, nowMs: fixedNow },
	);
	assert.equal(dryRestRes.success, true, `Dry-run GTX order should succeed: ${dryRestRes.message}`);
	assert.equal(dryRestRes.order?.status, "open");

	// Capture snapshot should see active resting order & adjudicator should validate orderReviews cancel
	const snapWithRest = await planner.captureUsEquityPortfolioSnapshot({
		client: plannerClient,
		nowMs: fixedNow + 10_000,
	});
	assert.equal(snapWithRest.restingOrders.length, 1);
	const reviewAdj = planner.adjudicateUsEquityPlan(snapWithRest, {
		mode: "manage",
		orderReviews: [{ orderId: dryRestRes.order!.id, action: "cancel", reason: "结构变化撤单" }],
		exits: [],
		rationale: "撤销不再占优的回踩挂单",
	});
	assert.equal(reviewAdj.plan.mode, "manage");
	assert.equal(reviewAdj.plan.orderReviews?.length, 1);
	const tracked = dryRestRes.order!;
	assert.equal(snapWithRest.restingOrders[0].canCancel, true);
	assert(!tradingService.canPlannerCancelRestingOrder({...tracked,filledQuantity:0.01}));
	assert(!tradingService.canPlannerCancelRestingOrder({...tracked,metadata:{autoManagePaused:true}}));
	assert(!tradingService.canPlannerCancelRestingOrder({...tracked,source:"dashboard_manual_reprice"}));
	assert(!tradingService.canPlannerCancelRestingOrder({...tracked,status:"uncertain"}));
	const staleCancel = await tradingService.cancelTokenizedStockRestingOrder(
		{id:tracked.id,reason:"planner_cancel:test"},
		{client:plannerClient,nowMs:fixedNow,plannerReview:{contract:tracked.contract,orderId:"stale",executionMode:"dry_run"}},
	);
	assert.equal(staleCancel.success,false);
	assert.equal(staleCancel.cancelledCount,0);
	assert.equal((await tradingService.listTokenizedStockRestingOrders({activeOnly:true}))[0].id,tracked.id);

	// Dry-run price touches limit -> auto-fill into open position
	const fillSync = await tradingService.syncTokenizedStockRestingOrders({
		client: { getFuturesTicker: async () => ({ last: 192.9, markPrice: 192.9 }) },
		nowMs: fixedNow + 30_000,
	});
	assert.equal(fillSync.settled, 1, "Dry-run GTX order must auto-fill when mark <= limitPrice");
	const stateAfterRestFill = await tradingService.getTokenizedStockContractState();
	assert.equal(stateAfterRestFill.positions.length, 1, "Filled GTX order must open US equity position");
	assert.equal(stateAfterRestFill.positions[0].entryPrice, 193.0);

	// Adjudicator approves valid passive limit selection when slot is available
	const limitAdj = planner.adjudicateUsEquityPlan(cycle.snapshot!, {
		mode: "enter",
		select: {
			symbol: "NVDAUSDT",
			side: "long",
			execution: "limit",
			limitPrice: 193.5,
			ttlMinutes: 90,
			confidence: 0.85,
			thesis: "回踩挂单",
		},
		exits: [],
		rationale: "挂 Maker 限价单",
	});
	assert.equal(limitAdj.plan.mode, "enter");
	assert.equal(limitAdj.plan.select?.execution, "limit");
	assert.equal(limitAdj.plan.select?.limitPrice, 193.5);
	const xsecSnapshot = structuredClone(cycle.snapshot!);
	const leg = xsecSnapshot.candidates.find(c => c.symbol === "NVDAUSDT")!;
	leg.quantSignal = { ...leg.quantSignal!, strategy:"xsec_momentum", side:"long",
		suggestedLimitPrice:194.92, limitStopLoss:187.92, preferMarketExecution:false };
	const stale = planner.adjudicateUsEquityPlan(xsecSnapshot, {
		mode:"enter", exits:[], rationale:"fixture",
		select:{...limitAdj.plan.select, limitPrice:193, invalidationPrice:180},
	});
	assert.equal(stale.plan.select?.limitPrice,194.92);
	assert.equal(stale.plan.select?.invalidationPrice,187.92);

	// 7. Regression: buildUsEquityPortfolioPrompt must strip stale non-passive suggestedLimitPrice
	//    while preserving valid passive suggestedLimitPrice on the live orderbook.
	const staleShortSnapshot: any = {
		...cycle.snapshot!,
		candidates: [
			{
				...cycle.snapshot!.candidates[0],
				symbol: "COINUSDT",
				side: "short",
				price: 96.47,
				bid: 96.41,
				ask: 96.52,
				stopLoss: 96.85,
				takeProfit: 90.0,
				quantSignal: {
					strategy: "crypto_proxy_zscore",
					side: "short",
					suggestedLimitPrice: 94.37, // stale closed-bar price <= bid -> must be stripped
					score: 0.78,
					rewardRisk: 2.1,
					edgeBps: 45,
					reason: "zscore mean reversion",
				},
			},
			{
				...cycle.snapshot!.candidates[0],
				symbol: "MSTRUSDT",
				side: "short",
				price: 100.0,
				bid: 99.95,
				ask: 100.05,
				stopLoss: 103.5,
				takeProfit: 93.0,
				quantSignal: {
					strategy: "crypto_proxy_zscore",
					side: "short",
					suggestedLimitPrice: 100.1, // valid passive above ask and below stopLoss -> kept
					score: 0.75,
					rewardRisk: 2.0,
					edgeBps: 40,
					reason: "zscore mean reversion",
				},
			},
		],
	};
	const promptText = planner.buildUsEquityPortfolioPrompt(staleShortSnapshot);
	assert.ok(promptText.includes('"symbol":"COINUSDT"') && promptText.includes('"suggestedLimitPrice":null'),
		"Prompt must null out stale non-passive suggestedLimitPrice (COINUSDT 94.37 <= bid 96.41)");
	assert.ok(promptText.includes('"symbol":"MSTRUSDT"') && promptText.includes('"suggestedLimitPrice":100.1'),
		"Prompt must preserve valid live-passive suggestedLimitPrice (MSTRUSDT 100.1)");

	// 8. Regression: BinanceClient testnet setLeverage retries transient leverage=0 readback lag
	//    and still fails strictly if symbolConfig never converges.
	const { BinanceClient: BinanceClientClass } = await import("../../src/services/binanceClient");
	let readAttempts = 0;
	const testnetLeverageMock: any = Object.assign(Object.create(BinanceClientClass.prototype), {
		isTestnet: true,
		testnetLeverageReadbackDelays: [0, 5, 5, 5, 5, 5, 5],
		preparationGeneration: 0,
		toBinanceSymbol: (c: string) => c.replace("_", ""),
		ensureModes: async () => ({ hedgeMode: true, marginType: "CROSSED", leverage: 0, maxNotionalValue: 100000 }),
		signedFetch: async () => ({ symbol: "COINUSDT", leverage: "2", maxNotionalValue: "100000" }),
		getTradingConfiguration: async () => {
			readAttempts++;
			if (readAttempts === 1) {
				throw new Error("Binance 合约交易配置不可核验，禁止下单 (COINUSDT, leverage=0)");
			}
			return { hedgeMode: true, marginType: "CROSSED", leverage: 2, maxNotionalValue: 100000 };
		},
	});
	const retriedLev = await testnetLeverageMock.setLeverage("COIN_USDT", 2);
	assert.equal(retriedLev.leverage, "2", "Testnet setLeverage should succeed after transient leverage=0 read-back lag");
	assert.equal(readAttempts, 2, "Testnet setLeverage should retry read-back once until leverage converges");

	// Stale non-zero default leverage lag (e.g. AGTUSDT 20x -> 2x on Binance testnet symbolConfig replica)
	let staleLagAttempts = 0;
	const staleLagMock: any = Object.assign(Object.create(BinanceClientClass.prototype), {
		isTestnet: true,
		testnetLeverageReadbackDelays: [0, 5, 5, 5, 5, 5, 5],
		preparationGeneration: 0,
		toBinanceSymbol: (c: string) => c.replace("_", ""),
		ensureModes: async () => ({ hedgeMode: true, marginType: "CROSSED", leverage: 20, maxNotionalValue: 2500000 }),
		signedFetch: async () => ({ symbol: "AGTUSDT", leverage: "2", maxNotionalValue: "2500000" }),
		getTradingConfiguration: async () => {
			staleLagAttempts++;
			return {
				hedgeMode: true,
				marginType: "CROSSED",
				leverage: staleLagAttempts < 5 ? 20 : 2,
				maxNotionalValue: 2500000,
			};
		},
	});
	const agtRetried = await staleLagMock.setLeverage("AGT_USDT", 2);
	assert.equal(agtRetried.leverage, "2", "Testnet setLeverage must converge when symbolConfig lags with stale 20x for >4 reads");
	assert.equal(staleLagAttempts, 5);

	let stuckAttempts = 0;
	const stuckTestnetMock: any = Object.assign(Object.create(BinanceClientClass.prototype), {
		isTestnet: true,
		testnetLeverageReadbackDelays: [0, 5, 5, 5, 5, 5, 5],
		preparationGeneration: 0,
		toBinanceSymbol: (c: string) => c.replace("_", ""),
		ensureModes: async () => ({ hedgeMode: true, marginType: "CROSSED", leverage: 0, maxNotionalValue: 100000 }),
		signedFetch: async () => ({ symbol: "COINUSDT", leverage: "2", maxNotionalValue: "100000" }),
		getTradingConfiguration: async () => {
			stuckAttempts++;
			throw new Error("Binance 合约交易配置不可核验，禁止下单 (COINUSDT, leverage=0)");
		},
	});
	await assert.rejects(
		() => stuckTestnetMock.setLeverage("COIN_USDT", 2),
		/leverage=0/,
		"Testnet setLeverage must still fail strictly if leverage=0 persists across all retries",
	);
	assert.equal(stuckAttempts, 7, "Testnet setLeverage should exhaust bounded 7-attempt read-back retry");

	console.log("Binance US Equity Perpetual full unit & integration test suite PASSED");
} finally {
	clearRuntimeConfigOverrides([
		"TOKENIZED_STOCK_CONTRACT_EXECUTION_MODE",
		"TOKENIZED_STOCK_CONTRACT_LIVE_ENABLED",
		"TOKENIZED_STOCK_CONTRACT_DECISION_MODE",
		"TOKENIZED_STOCK_CONTRACT_RESTING_LIMIT_ENABLED",
		"TOKENIZED_STOCK_CONTRACT_RESTING_MAX_CONCURRENT",
		"TOKENIZED_STOCK_CONTRACT_RESTING_MAX_TTL_MINUTES",
		"TOKENIZED_STOCK_CONTRACT_RESTING_MAX_DISTANCE_PCT",
	]);
	Date.now = actualNow;
	db.close();
}
