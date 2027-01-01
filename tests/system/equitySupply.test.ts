import "./helpers/offlineTrading.mjs";
import assert from "node:assert/strict";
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
	TOKENIZED_STOCK_CONTRACT_EXECUTION_MODE: "dry_run",
	TOKENIZED_STOCK_CONTRACT_BUDGET_USDT: "500",
	TOKENIZED_STOCK_CONTRACT_MAX_CONCURRENT_POSITIONS: "6",
	TOKENIZED_STOCK_CONTRACT_DECISION_MODE: "quant_only",
	TOKENIZED_STOCK_CONTRACT_ENABLED_STRATEGIES:
		"xsec_momentum,crypto_proxy_zscore",
	TOKENIZED_STOCK_CONTRACT_PREMARKET_AI_ADVISOR: "false",
	TOKENIZED_STOCK_CONTRACT_PREMARKET_GATE_MODE: "off",
});
const { createClient } = await import("../../src/database/runtimeClient");
const db = createClient({ url: process.env.DATABASE_URL! });
const { CREATE_TABLES_SQL } = await import("../../src/database/schema");
await db.executeMultiple(CREATE_TABLES_SQL);
const { BinanceClient } = await import("../../src/services/binanceClient");
const { readPolicy, previewPolicy, applyPolicy } = await import(
	"../../src/system/instrumentPolicy"
);
const { captureUsEquityPortfolioSnapshot: capture } = await import(
	"../../src/services/tokenizedStockPortfolioPlanner"
);
const { alignedProxy, closedBars, tradingWindow, regularClose, completeDaily } =
	await import("../../src/marketDiscovery/equitySupply");
const { exchangeRateLimiter } = await import(
	"../../src/services/exchangeRateLimiter"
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
let missing = "",
	lag = false;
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
		if (s === missing && tf === "30m") data = [];
		if (s === "BTCUSDT" && lag) data.pop();
	} else throw Error("Unexpected HTTP " + url);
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
try {
	assert.equal(regularClose("2026-12-25"), 0);
	assert.equal(regularClose("2029-01-05"), null);
	assert(tradingWindow(Date.parse("2026-11-27T17:30:00Z")).closing);
	const bars = Array.from({ length: 13 }, (_, i) => ({
		t: Date.parse("2026-12-15T14:30:00Z") + (i * H) / 2,
		o: 100,
		h: 101,
		l: 99,
		c: 100,
		v: 100,
	}));
	assert.equal(completeDaily(bars, now).length, 1);
	assert.equal(completeDaily(bars.slice(1), now).length, 0);
	assert.deepEqual(closedBars([{ ...bars[0], t: now }], H / 2, now), []);
	assert(!alignedProxy(bars, bars, now));
	await change("observe");
	const before = await capture({ client, nowMs: now });
	// The close receipt may only carry the execution scope. Recover the strategy
	// from the closed position and guard both the planner and the execution path.
	const stopAt = Date.now() - 60_000;
	const {quantEnvironment} = await import("../../src/quant/environment");
	const scope = quantEnvironment().id;
	const trading = await import("../../src/services/tokenizedStockContractTradingService");
	const stop = async (source: string, meta: object, at = stopAt) => {
		await db.execute({
			sql: `INSERT INTO tokenized_stock_contract_trades
				(position_id,timestamp,symbol,contract,side,type,quantity,price,margin_usdt,notional_usdt,leverage,source,metadata_json)
				VALUES ('proxy-stop',?,'COINUSDT','COIN_USDT','long','close',1,91,45.5,91,2,?,?)`,
			args:[new Date(at).toISOString(), source, JSON.stringify(meta)],
		});
	};
	await db.execute({
		sql: `INSERT INTO tokenized_stock_contract_positions
			(position_id,asset_class,symbol,contract,side,status,leverage,quantity,entry_price,mark_price,margin_usdt,notional_usdt,stop_loss,opened_at,updated_at,source,metadata_json)
			VALUES ('proxy-stop','tokenized_equity_derivative','COINUSDT','COIN_USDT','long','CLOSED',2,0,95,91,0,0,91,?,?,'us_equity_quant_ai:crypto_proxy_zscore:gtx',?)`,
		args: [new Date(stopAt - H).toISOString(), new Date(stopAt).toISOString(),
			JSON.stringify({strategy:"crypto_proxy_zscore", executionMode:"dry_run", executionEnvironment:scope})],
	});
	await stop("native_stop_triggered", {executionMode:"dry_run", executionEnvironment:scope});
	const proxyRisk = async (side:"long"|"short", strategy="crypto_proxy_zscore") =>
		(await trading.evaluateTokenizedStockContractRisk({
			strategy, symbol:"COINUSDT", side, marginUsdt:10, leverage:2, confidence:0.8,
			market:{price:95, bid:94.99, ask:95.01, markPrice:95, referencePrice:95, depthUsdt:1e5},
		})).reasons.map(x=>x.reasonCode);
	assert((await proxyRisk("long")).includes("equity_proxy_stop_cooldown"));
	assert(!(await proxyRisk("short")).includes("equity_proxy_stop_cooldown"));
	assert(!(await proxyRisk("long", "xsec_momentum")).includes("equity_proxy_stop_cooldown"));
	const {readProxyStops, proxyStopBlock} = await import("../../src/services/equityProxyCooldown");
	const clearStops = async () => db.execute("DELETE FROM tokenized_stock_contract_trades WHERE position_id='proxy-stop'");
	const stopped = async (t = stopAt + 60_000) => proxyStopBlock(await readProxyStops(db, "dry_run", scope, t),"COINUSDT","long");
	assert.equal(await stopped(stopAt+6*H-1),"equity_proxy_stop_cooldown");
	assert.equal(await stopped(stopAt+6*H),undefined);
	assert.equal(await stopped(stopAt-1),undefined);
	assert.equal(proxyStopBlock(await readProxyStops(db, "live", scope, stopAt+H),"COINUSDT","long"),undefined);
	assert.equal(proxyStopBlock(await readProxyStops(db, "dry_run", "other", stopAt+H),"COINUSDT","long"),undefined);
	await clearStops();
	await stop("native_take_profit", {note:"stop_loss",reason:"stop_loss"});
	await stop("equity_take_profit", {source:"equity_stop_loss"});
	await stop("exchange_external_close",{});
	assert.equal(await stopped(),undefined);
	await stop("equity_stop_loss",{});
	assert.equal(await stopped(),"equity_proxy_stop_cooldown");
	await clearStops();
	await stop("planner", {reason:"stop_loss"});
	assert.equal(await stopped(),"equity_proxy_stop_cooldown");
	await clearStops();
	await stop("native_stop_triggered", {executionMode:"live", executionEnvironment:"fixture-live"});
	assert.equal(proxyStopBlock(await readProxyStops(db,"live","fixture-live",stopAt+H),"COINUSDT","long"),"equity_proxy_stop_cooldown");
	assert.equal(await stopped(),undefined);
	await clearStops();
	await db.execute("DELETE FROM tokenized_stock_contract_positions WHERE position_id='proxy-stop'");
	const unavailable=await readProxyStops({execute:async()=>{throw Error("offline")}}, "live", scope, stopAt);
	assert.equal(proxyStopBlock(unavailable,"COINUSDT","long"),"equity_proxy_cooldown_unavailable");
	const control = reads.length;
	assert.equal(
		before.candidates.length,
		8,
		JSON.stringify([before.discovery, before.excluded, reads.slice(0, 6)]),
	);
	await change("authorized");
	const after = await capture({ client, nowMs: now });
	const actual = reads.length;
	assert.equal(after.candidates.length, 8, JSON.stringify(after.excluded));
	assert.equal(
		after.discovery?.xsec,
		"ranked",
		JSON.stringify(after.discovery),
	);
	assert.equal(after.xsecTargets?.length, 6);
	const ranked = after.candidates.filter(c => c.quantSignal?.strategy === "xsec_momentum");
	assert.equal(ranked.length, 6);
	for (const c of ranked) {
		assert(c.xsecQuote?.valid);
		assert.equal(c.quantSignal?.suggestedLimitPrice, c.side === "long" ? 99.96 : 100.05);
		assert.equal(c.quantSignal?.limitStopLoss, c.stopLoss);
		assert.equal(c.quantSignal?.limitTakeProfit, c.takeProfit);
	}
	assert.equal(after.discovery?.proxy, "aligned");
	assert(!reads.some((s) => s.includes("METAUSDT") || s.includes("AMZNUSDT")));
	assert(
		reads
			.filter((s) => s.includes("BTCUSDT"))
			.every((s) => s === "klines|BTCUSDT|1h"),
	);
	assert.equal(reads.filter((s) => s === "klines|SPYUSDT|30m").length, 2);
	assert.deepEqual(
		after.candidates.map((c) => c.symbol).sort(),
		before.candidates.map((c) => c.symbol).sort(),
	);
	console.log("P5 mocked HTTP reads", {
		control,
		actual,
		coverage: after.candidates.length,
	});
	assert(actual < control);
	// The last pair may fill after the final decision at 15:45 ET. Only the
	// most recent ranking in the same close window can settle that day's fills.
	const planner = await import("../../src/services/tokenizedStockPortfolioPlanner");
	await planner.listTokenizedStockCycles(1);
	const cap=after.xsecCapacity!;
	assert.equal(cap.maxConcurrentPositions,6);
	assert.equal(cap.remainingPositionSlots,cap.maxConcurrentPositions);
	assert(cap.remainingMarginUsdt>=350);
	assert.equal(cap.targetShortfall,0);
	const modelInput=planner.buildUsEquityPortfolioPrompt(after);
	assert(modelInput.includes('"xsecCapacity"'));
	assert(modelInput.includes('"xsecBatchSymbols"'));
	assert(ranked.filter(c=>c.budget.ok).every(c=> c.xsecBatchSymbols?.length && c.xsecBatchSymbols.length%2===0));

	const atClose = now + H / 2;
	const settled = {
		...after, asOf: atClose, asOfIso: new Date(atClose).toISOString(), executionMode: "testnet" as const,
		xsecTargets: [], discovery: {...after.discovery!, xsec:"outside_window", window:tradingWindow(atClose)},
	};
	const saveClosingCycle = async (offset: number, ranked: boolean) => {
		const asOf = now + offset, asOfIso = new Date(asOf).toISOString();
		const snapshot = {...after, asOf, asOfIso, executionMode: settled.executionMode,
			discovery:{...after.discovery!, at:asOf, xsec:ranked?"ranked":"incomplete"},
			xsecTargets:ranked?after.xsecTargets:[]};
		await db.execute({sql: `INSERT INTO tokenized_stock_contract_cycles
			(id,environment,execution_mode,session,status,model,snapshot_json,as_of,updated_at)
			VALUES (?,?,?,'regular','hold','fixture',?,?,?)`,
			args:[String(asOf),snapshot.environment,snapshot.executionMode,JSON.stringify(snapshot),asOfIso,asOfIso]});
	};
	await saveClosingCycle(0,true);
	assert.deepEqual(await planner.xsecSettlementTargets(settled), after.xsecTargets);
	assert.deepEqual(settled.xsecTargets, [], "past ranks must never be injected for new entries");
	assert.deepEqual(await planner.xsecSettlementTargets({...settled,environment:"different"}), []);
	assert.deepEqual(await planner.xsecSettlementTargets({...settled,executionMode:"dry_run"}), []);
	assert.deepEqual(await planner.xsecSettlementTargets({...settled,discovery:{...settled.discovery,revision:999}}), []);
	assert.deepEqual(await planner.xsecSettlementTargets({...settled,asOf:atClose+24*H}), []);
	await db.execute("INSERT INTO system_config (key,value,updated_at) VALUES ('us_equity:xsec_last_rebalance_day','2026-12-16',datetime('now'))");
	assert.deepEqual(await planner.xsecSettlementTargets(settled), [], "do not re-settle the same close every hour");
	await db.execute("DELETE FROM system_config WHERE key='us_equity:xsec_last_rebalance_day'");
	await saveClosingCycle(H/4,false);
	assert.deepEqual(await planner.xsecSettlementTargets(settled), [], "never skip an incomplete final ranking");
	const { dropUnclosedEquityCandles } = await import(
		"../../src/services/usEquityQuantEngine"
	);
	assert.deepEqual(
		dropUnclosedEquityCandles([{ ...bars[0], t: now }], H, now),
		[],
	);
	const beforeClose = Date.parse("2026-12-15T20:59:59Z");
	assert.equal(completeDaily(bars, beforeClose).length, 0);
	const early = Array.from({ length: 7 }, (_, i) => ({
		...bars[i],
		t: Date.parse("2026-11-27T14:30:00Z") + (i * H) / 2,
	}));
	assert.equal(
		completeDaily(early, Date.parse("2026-11-27T18:00:00Z")).length,
		1,
	);
	// Force a local minimum-order rejection on the second leg. Exercise the
	// planner, persisted receipts and cancellation code against dry-run orders.
	const originalInfo = client.getContractInfo;
	client.getContractInfo = async (contract: string) => {
		const info = await originalInfo.call(client, contract);
		const active = await db.execute("SELECT 1 FROM tokenized_stock_resting_orders WHERE status='open' LIMIT 1");
		return active.rows.length ? {...info, minNotional:1_000_000} : info;
	};
	const pair = await planner.runUsEquityPortfolioCycle({client, nowMs:now});
	client.getContractInfo = originalInfo;
	assert.deepEqual(pair.actions.map(a => [a.type, a.state]), [
		["place_limit", "open"], ["place_limit", "rejected"], ["cancel_limit", "cancelled"],
	], JSON.stringify([pair.status,pair.actions.map(a=>a.message),pair.proposal?.rejectedReasons]));
	assert.equal(pair.actions[0].intentId, pair.actions[2].intentId);
	assert.notEqual(pair.actions[0].side, pair.actions[1].side);
	assert.equal(pair.status,"cancelled");
	assert.deepEqual((await db.execute("SELECT status FROM tokenized_stock_resting_orders")).rows.map(r=>r.status),["cancelled"]);
	// The ranking and per-leg sizing stay the same when only a single pair fits.
	const {setRuntimeConfigOverrides,clearRuntimeConfigOverrides}=await import("../../src/utils/runtimeConfig");
	const limitKey = "TOKENIZED_STOCK_CONTRACT_MAX_CONCURRENT_POSITIONS";
	setRuntimeConfigOverrides({[limitKey]:"2"});
	const small = await capture({client, nowMs:now});
	assert.equal(small.account.maxConcurrentPositions,2);
	assert.equal(small.xsecCapacity?.maxConcurrentPositions,2);
	assert.equal(small.xsecCapacity?.maxBalancedTargetLegs,2);
	assert.deepEqual(small.xsecTargets,after.xsecTargets);
	const leaders = small.candidates.filter(c=>c.budget.ok && c.quantSignal?.strategy==="xsec_momentum");
	assert(leaders.length >= 2 && leaders.every(c=>c.xsecBatchSymbols?.length===2));
	for (const c of leaders) assert.equal(c.budget.quantity, ranked.find(t=>t.symbol===c.symbol)!.budget.quantity);
	const restingKey="TOKENIZED_STOCK_CONTRACT_RESTING_MAX_CONCURRENT";
	setRuntimeConfigOverrides({[restingKey]:"1"});
	const oneOrder = await capture({client,nowMs:now});
	assert.equal(oneOrder.xsecCapacity?.remainingOrderSlots,1);
	assert.equal(oneOrder.xsecCapacity?.remainingPositionSlots,2);
	assert(!oneOrder.candidates.some(c=>c.xsecBatchSymbols?.length),"one GTX slot cannot start a pair");
	const batchReview = planner.adjudicateUsEquityPlan({...small,account:oneOrder.account},{
		mode:"enter",select:{symbol:leaders[0].symbol,side:leaders[0].side,confidence:1},
	});
	assert(!batchReview.plan.select && batchReview.rejectedReasons.includes("max_concurrent_resting_orders"));
	clearRuntimeConfigOverrides([restingKey]);
	const partialLong = ranked.find(c => c.side === "long")!;
	await db.execute({sql: `INSERT INTO tokenized_stock_contract_positions
		(position_id,asset_class,symbol,contract,side,status,leverage,quantity,entry_price,mark_price,margin_usdt,notional_usdt,stop_loss,opened_at,updated_at,source,metadata_json)
		VALUES ('partial','tokenized_equity_derivative',?,?,'long','OPEN',2,0.2,100,100,10,20,90,?,?,'us_equity_quant:xsec_momentum',?)`,
		args:[partialLong.symbol,partialLong.contract,after.asOfIso,after.asOfIso,
			JSON.stringify({executionMode:"dry_run",requestedEntryQuantity:1})]});
	const partialFill = await capture({client,nowMs:now});
	const remaining = partialFill.candidates.filter(c=>c.quantSignal?.strategy==="xsec_momentum" && c.symbol!==partialLong.symbol);
	assert(remaining.length > 0);
	assert(remaining.every(c=>!c.budget.ok), "partial fill must not admit another pair");
	assert(remaining.some(c=>c.budget.reason==="xsec_quantity_mismatch"), JSON.stringify(remaining.map(c=>c.budget.reason)));
	await db.execute("UPDATE tokenized_stock_contract_positions SET quantity=1 WHERE position_id='partial'");
	const missingShort = await capture({client,nowMs:now});
	const repair = missingShort.candidates.filter(c=>c.quantSignal?.strategy==="xsec_momentum" && c.budget.ok);
	assert(repair.length > 0 && repair.every(c=>c.side==="short"),"only the missing side can lead a repair");
	assert(repair.every(c=>c.xsecBatchSymbols?.length===1));
	const pairedShort=repair[0];
	const hold = async (id:string,symbol:string,side:string,strategy:string,margin:number) => {
		await db.execute({sql: `INSERT INTO tokenized_stock_contract_positions
			(position_id,asset_class,symbol,contract,side,status,leverage,quantity,entry_price,mark_price,margin_usdt,notional_usdt,stop_loss,opened_at,updated_at,source,metadata_json)
			VALUES (?, 'tokenized_equity_derivative',?,?,?,'OPEN',2,1,100,100,?,20,?,?,?, ?,?)`,
			args:[id,symbol,symbol.replace("USDT","_USDT"),side,margin,side==="long"?90:110,
				after.asOfIso,after.asOfIso,"us_equity_quant:"+strategy,JSON.stringify({executionMode:"dry_run",strategy,requestedEntryQuantity:1})]});
	};
	await hold("pair-short",pairedShort.symbol,"short","xsec_momentum",6);
	const capped = await capture({client,nowMs:now});
	assert.equal(capped.account.openCount,2);
	assert.equal(capped.xsecCapacity?.remainingPositionSlots,0);
	assert(!capped.candidates.some(c=>c.budget.ok || c.xsecBatchSymbols?.length));
	assert.equal(capped.strategyExits?.length ?? 0,0);
	const spare = leaders.find(c=>!capped.holdings.some(h=>h.contract===c.contract))!;
	const stale = {...capped, candidates:small.candidates, xsecCapacity:after.xsecCapacity};
	const proposal = {mode:"enter", select:{symbol:spare.symbol,side:spare.side,confidence:1}};
	for (const xsecCapacity of [stale.xsecCapacity, undefined]) {
		const review = planner.adjudicateUsEquityPlan({...stale,xsecCapacity},proposal);
		assert(!review.plan.select && review.rejectedReasons.includes("max_concurrent_positions"));
	}
	const riskForSpare = async (strategy:string) => (await trading.evaluateTokenizedStockContractRisk({
		strategy, symbol:spare.symbol, side:spare.side, marginUsdt:10, leverage:2, confidence:0.8,
		market:{price:95,bid:94.99,ask:95.01,markPrice:95,referencePrice:95,depthUsdt:1e5},
	})).reasons.some(r=>r.reasonCode==="max_concurrent_positions");
	assert(await riskForSpare("xsec_momentum"));
	assert(await riskForSpare("us_equity_quant_ai:xsec_momentum"));
	assert(await riskForSpare("dashboard_manual"));
	setRuntimeConfigOverrides({[limitKey]:"3"});
	const three = await capture({client,nowMs:now});
	assert.equal(three.account.maxConcurrentPositions,3);
	assert.equal(three.xsecCapacity?.remainingPositionSlots,1);
	assert(!three.candidates.some(c=>c.xsecBatchSymbols?.length),"one free contract cannot start a pair");
	assert(!await riskForSpare("dashboard_manual"),"the third contract may be used by a single-leg entry");
	setRuntimeConfigOverrides({[limitKey]:"2"});
	const fullCycle=await planner.runUsEquityPortfolioCycle({client,nowMs:now+1000});
	assert.equal(fullCycle.actions.length,0,"a full portfolio cannot place a second pair");
	await hold("unrelated","OTHERUSDT","long","crypto_proxy_zscore",10.5843);
	const over = await capture({client,nowMs:now});
	assert.equal(over.account.openCount,3);
	assert.equal(over.xsecCapacity?.remainingPositionSlots,0);
	assert(!over.candidates.some(c=>c.budget.ok));
	assert.equal(over.strategyExits?.length ?? 0,0,"lower cap must not liquidate existing positions");
	assert(await riskForSpare("xsec_momentum"));
	// Reuse the cancelled fixture as a manual resting order. Its margin always
	// counts, but it only occupies an extra slot for a different contract.
	setRuntimeConfigOverrides({[limitKey]:"4"});
	const resting = async (symbol:string, status:string) => {
		await db.execute({
			sql:"UPDATE tokenized_stock_resting_orders SET symbol=?, contract=?, strategy=NULL, source='dashboard_manual_gtx', status=? WHERE id=?",
			args:[symbol,symbol.replace("USDT","_USDT"),status,pair.actions[0].intentId!],
		});
	};
	await resting(partialLong.symbol,"open");
	const duplicateContract = await capture({client,nowMs:now});
	assert.equal(duplicateContract.xsecCapacity?.remainingPositionSlots,1);
	assert(duplicateContract.account.usedMarginUsdt > over.account.usedMarginUsdt);
	assert(!await riskForSpare("dashboard_manual"));
	for (const status of ["preparing","uncertain","open"]) {
		await resting("EXTRAUSDT",status);
		assert(await riskForSpare("xsec_momentum"), status);
		const occupied = await capture({client,nowMs:now});
		assert.equal(occupied.xsecCapacity?.remainingPositionSlots,0);
		assert(!occupied.candidates.some(c=>c.budget.ok));
		const order=occupied.restingOrders[0];
		const cancel={orderId:order.id,action:"cancel",reason:"结构失效"};
		const manual=planner.adjudicateUsEquityPlan(occupied,{mode:"manage",orderReviews:[cancel]});
		assert(!manual.plan.orderReviews?.length,"AI may not cancel a manual or unconfirmed order");
		if (status!=="open") continue;
		const snapshot={
			...occupied, holdings:occupied.holdings.slice(0,1),
			restingOrders:[{...order,canCancel:true}],
			account:{...occupied.account,openCount:1,restingCount:1,maxConcurrentPositions:2,restingMaxConcurrent:1},
			candidates:[{...spare,xsecBatchSymbols:undefined,
				quantSignal:{...spare.quantSignal!,strategy:"ibs_rsi2_daily" as const,preferMarketExecution:false}}],
		};
		const replace={...proposal,orderReviews:[cancel]};
		const full=planner.adjudicateUsEquityPlan(snapshot,replace);
		assert.equal(full.plan.orderReviews?.length,1);
		assert(!full.plan.select && full.rejectedReasons.includes("max_concurrent_positions"),"a cancellation request releases nothing");
		const room={...snapshot,account:{...snapshot.account,maxConcurrentPositions:3}};
		assert.equal(planner.adjudicateUsEquityPlan(room,proposal).plan.select?.execution,"market","a full GTX quota alone cannot block an immediate entry");
		const limit=planner.adjudicateUsEquityPlan(room,{...replace,select:{...proposal.select,execution:"limit",limitPrice:spare.quantSignal?.suggestedLimitPrice}});
		assert(!limit.plan.select && limit.rejectedReasons.includes("max_concurrent_resting_orders"));
		const released={...snapshot,restingOrders:[],account:{...snapshot.account,restingCount:0}};
		assert.equal(planner.adjudicateUsEquityPlan(released,proposal).plan.select?.execution,"market");
	}
	await resting("EXTRAUSDT","cancelled");
	assert(!await riskForSpare("xsec_momentum"));
	clearRuntimeConfigOverrides([limitKey]);
	const second = await capture({client,nowMs:now});
	assert.equal(second.account.openCount,3);
	assert.equal(second.xsecCapacity?.remainingPositionSlots,3);
	assert.equal(second.xsecCapacity?.targetShortfall,1);
	assert.equal(second.xsecCapacity?.maxBalancedTargetLegs,4);
	assert.equal(second.xsecCapacity?.remainingMarginUsdt,323.4157);
	assert(second.candidates.some(c=> c.budget.ok && c.xsecBatchSymbols?.length===2));
	assert(planner.buildUsEquityPortfolioPrompt(second).includes('"remainingPositionSlots":3'));
	await hold("other-a","OTHER1USDT","long","ibs_rsi2_daily",1);
	await hold("other-b","OTHER2USDT","long","ibs_rsi2_daily",1);
	const odd=await capture({client,nowMs:now});
	assert.equal(odd.xsecCapacity?.remainingPositionSlots,1);
	assert(!odd.candidates.some(c=>c.quantSignal?.strategy==="xsec_momentum"&&c.budget.ok));
	await db.execute("DELETE FROM tokenized_stock_contract_positions WHERE position_id IN ('pair-short','unrelated','other-a','other-b')");

	await db.execute("DELETE FROM tokenized_stock_contract_positions WHERE position_id='partial'");
	await db.execute(`INSERT INTO tokenized_stock_contract_positions
	(position_id,asset_class,symbol,contract,side,status,leverage,quantity,entry_price,mark_price,margin_usdt,notional_usdt,stop_loss,opened_at,updated_at,source)
	VALUES ('legacy','tokenized_equity_derivative','SPYUSDT','SPY_USDT','long','OPEN',2,1,100,100,50,100,90,'2026-12-14T20:00:00Z','2026-12-14T20:00:00Z','us_equity_quant:xsec_momentum')`);
	await db.execute(`INSERT INTO tokenized_stock_resting_orders
	(id,environment,execution_mode,symbol,contract,side,limit_price,quantity,leverage,margin_usdt,notional_usdt,stop_loss,invalidation_price,runaway_price,ttl_minutes,expires_at,source,status,created_at,updated_at)
	VALUES ('pending','fixture','dry_run','METAUSDT','META_USDT','long',99,1,2,50,99,85,90,120,60,'2026-12-16T21:00:00Z','test','open','2026-12-16T20:00:00Z','2026-12-16T20:00:00Z')`);
	missing = "NVDAUSDT";
	lag = true;
	const partial = await capture({ client, nowMs: now });
	assert.equal(partial.discovery?.xsec, "incomplete");
	assert.equal(partial.discovery?.proxy, "misaligned");
	assert(
		!partial.candidates.some(
			(c) =>
				c.quantSignal?.strategy === "xsec_momentum" ||
				c.quantSignal?.strategy === "crypto_proxy_zscore",
		),
	);
	assert.equal(partial.discovery?.rebalanceExits.length, 0);
	const empty = await capture({
		client,
		nowMs: now,
		universe: {
			exchange: "binance",
			directoryStatus: "unavailable",
			tradable: [],
			blocked: [],
			generatedAt: new Date(now).toISOString(),
		},
	});
	assert.equal(empty.candidates.length, 0);
	assert(empty.holdings.some((h) => h.positionId === "legacy" && h.protected));
	assert(empty.restingOrders.some((o) => o.id === "pending"));
	const { adjudicateUsEquityPlan } = await import(
		"../../src/services/tokenizedStockPortfolioPlanner"
	);
	const choice = adjudicateUsEquityPlan(partial, {
		mode: "manage",
		exits: [{ positionId: "legacy", action: "close", reason: "rank" }],
	});
	assert(!choice.plan.exits.length);
	assert(choice.rejectedReasons.includes("incomplete_rebalance:legacy"));
	const { syncTokenizedStockRestingOrders } = await import(
		"../../src/services/tokenizedStockContractTradingService"
	);
	const mismatch = await syncTokenizedStockRestingOrders({
		client,
		nowMs: now,
	});
	assert.equal(mismatch.cancelled, 0);
	assert(
		mismatch.actions.some((a) =>
			a.detail.includes("resting_environment_mismatch"),
		),
	);
	await db.execute({
		sql: "UPDATE tokenized_stock_resting_orders SET environment=? WHERE id='pending'",
		args: [after.environment],
	});
	const result = await syncTokenizedStockRestingOrders({ client, nowMs: now });
	assert.equal(result.cancelled, 1);
	assert.equal(result.settled, 0);
	assert(empty.blocks.includes("no_eligible_contracts"));
	const { resolveTokenizedStockContractLoopDecision: decide } = await import(
		"../../src/scheduler/tokenizedStockContractLoop"
	);
	const { classifyTokenizedStockSession } = await import(
		"../../src/services/tokenizedStockContractSession"
	);
	const { evaluateTokenizedStockContractRisk: risk } = await import(
		"../../src/services/tokenizedStockContractTradingService"
	);
	const session = classifyTokenizedStockSession(
		new Date("2026-12-17T03:00:00Z"),
	);
	const decision = {
		settings: { enabled: true, watchlist: [] },
		session,
		universeTradableCount: 0,
		running: false,
	};
	assert(!decide(decision).shouldRun);
	assert(decide({ ...decision, hasActiveOrders: true }).shouldRun);
	assert(decide({ ...decision, hasManagedPositions: true }).shouldRun);
	assert(
		!decide({
			...decision,
			hasActiveOrders: true,
			globalTradingLoopsEnabled: false,
		}).shouldRun,
	);
	const riskInput = {
		symbol: "NVDAUSDT",
		side: "long" as const,
		leverage: 2,
		marginUsdt: 10,
		confidence: 0.94,
		strategy: "crypto_proxy_zscore",
		market: {
			price: 100,
			bid: 99.99,
			ask: 100.01,
			depthUsdt: 50000,
			referencePrice: 100,
		},
		session,
	};
	assert(
		(await risk(riskInput)).reasons.some(
			(r) => r.reasonCode === "outside_strategy_scope",
		),
	);
	assert(
		!(await risk({ ...riskInput, symbol: "COINUSDT" })).reasons.some((r) =>
			["outside_strategy_scope", "overnight_entries_disabled"].includes(
				r.reasonCode,
			),
		),
	);
	assert(
		(await risk({ ...riskInput, symbol: "BTCUSDT" })).reasons.some(
			(r) => r.reasonCode === "not_watchlisted",
		),
	);
	console.log("PASS equity supply");
} finally {
	db.close();
}
