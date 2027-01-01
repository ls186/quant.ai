import { priceXsec, xsecBatch, matchesXsecBatch, xsecPeerMargin, completeXsec, xsecEntryBlock, unmatchedXsecOrder } from "../../src/services/xsecExecution";
import assert from "node:assert/strict";
import {
	DEFAULT_US_EQUITY_ENABLED_STRATEGIES,
	US_EQUITY_THREE_ENGINE_STRATEGIES,
	parseEnabledQuantStrategies,
	normalizeTokenizedStockContractConfigPayload,
} from "../../src/services/tokenizedStockContractConfig";
import {
	buildRthDailyBarsFromCandles,
	computeCausalBtcResidualZScore,
	computeCrossSectionalMomentumPlan,
	evaluateCryptoProxyZScoreExit,
	evaluateCryptoProxyZScoreSignal,
	evaluateIbsRsi2DailySignal,
	evaluateIbsRsi2Exit,
	resolveThreeEngineTargetNotional,
	type ExternalUsEquitySma200Map,
	type RthDailyBar,
} from "../../src/services/usEquityThreeEngines";
import type { TokenizedStockSessionInfo } from "../../src/services/tokenizedStockContractSession";
import type { NormalizedEquityCandle } from "../../src/services/usEquityQuantEngine";

function makeClosingSession(): TokenizedStockSessionInfo {
	return {
		session: "regular",
		timeZone: "America/New_York",
		dayOfWeek: 3, // Wed
		minutesOfDay: 15 * 60 + 45, // 15:45 ET
		label: "盘中",
	};
}

function makeRthDailySeries(closes: number[], lastOverride?: Partial<RthDailyBar>): RthDailyBar[] {
	const baseMs = Date.parse("2026-10-01T20:00:00Z");
	return closes.map((c, idx) => {
		const ts = baseMs + idx * 86_400_000;
		const dayKey = new Date(ts).toISOString().slice(0, 10);
		const bar: RthDailyBar = {
			dayKey,
			open: c * 1.002,
			high: c * 1.015,
			low: c * 0.985,
			close: c,
			volume: 1000,
			lastTs: ts,
			barsCount: 20,
		};
		if (idx === closes.length - 1 && lastOverride) Object.assign(bar, lastOverride);
		return bar;
	});
}

function run() {
	// 1. RTH 日线合成必须剔除周末 K 线
	{
		const satMs = Date.parse("2026-12-12T15:00:00Z"); // Saturday 10:00 ET
		const monMs = Date.parse("2026-12-14T15:00:00Z"); // Monday 10:00 ET
		const candles: NormalizedEquityCandle[] = [
			{ t: satMs, o: 100, h: 105, l: 95, c: 102, v: 50 },
			{ t: satMs + 3600_000, o: 102, h: 106, l: 96, c: 103, v: 50 },
			{ t: satMs + 7200_000, o: 103, h: 107, l: 97, c: 104, v: 50 },
			{ t: monMs, o: 100, h: 102, l: 99, c: 101, v: 100 },
			{ t: monMs + 3600_000, o: 101, h: 104, l: 100, c: 103, v: 100 },
			{ t: monMs + 7200_000, o: 103, h: 105, l: 102, c: 104, v: 100 },
		];
		const daily = buildRthDailyBarsFromCandles(candles, 3);
		assert.equal(daily.length, 1);
		assert.equal(daily[0].dayKey, "2026-12-14");
		assert.equal(daily[0].high, 105);
		assert.equal(daily[0].low, 99);
	}

	// 2. IBS + RSI(2) 蓝筹恐慌均值回归：高于 SMA200 且超卖放行；低于 SMA200 拦截；非蓝筹跳过
	{
		const closes = [100, 101, 102, 103, 104, 105, 106, 107, 108, 109, 110, 111, 112, 113, 114, 115, 110, 106];
		const bars = makeRthDailySeries(closes, { open: 110, high: 111, low: 105.5, close: 106 }); // IBS = 0.5/5.5 = 0.09
		// Intraday decisions may only consume a previous completed daily SMA.
		const previousDay = bars[bars.length - 2].dayKey;
		const lastDay = bars[bars.length - 1].dayKey;
		const smaAbove: ExternalUsEquitySma200Map = { NVDA: { [previousDay]: { close: 110, sma200: 95 } } };
		const smaBelow: ExternalUsEquitySma200Map = { NVDA: { [previousDay]: { close: 110, sma200: 120 } } };

		const ok = evaluateIbsRsi2DailySignal({
			symbol: "NVDAUSDT",
			rthDailyBars: bars,
			session: makeClosingSession(),
			externalSma200Map: smaAbove,
		});
		assert.ok(ok.signal, `Expected IBS signal, got: ${ok.reason}`);
		assert.equal(ok.signal!.strategy, "ibs_rsi2_daily");
		assert.equal(ok.signal!.side, "long");
		assert.ok(ok.signal!.stopLoss < ok.signal!.entry);

		const blockedBear = evaluateIbsRsi2DailySignal({
			symbol: "NVDAUSDT",
			rthDailyBars: bars,
			session: makeClosingSession(),
			externalSma200Map: smaBelow,
		});
		assert.equal(blockedBear.signal, null);

		const skippedNonCore = evaluateIbsRsi2DailySignal({
			symbol: "TSLAUSDT",
			rthDailyBars: bars,
			session: makeClosingSession(),
			externalSma200Map: smaAbove,
		});
		assert.equal(skippedNonCore.signal, null);

		// 退出：次日收盘站上前日高点 111 -> 立即止盈
		const nextBars = [
			...bars,
			{ ...bars[bars.length - 1], dayKey: "2026-10-19", open: 107, high: 113, low: 106.5, close: 112.2 },
		];
		const exitRes = evaluateIbsRsi2Exit({ rthDailyBars: nextBars, entryDayKey: lastDay, holdingHours: 24 });
		assert.equal(exitRes.shouldExit, true);
		assert.equal(exitRes.reason, "ibs_prev_high");
	}

	// 3. 横截面动量 L3/S3：精确排序 + 同侧逆波动率权重和为 1.0
	{
		const syms = ["SPY", "QQQ", "NVDA", "TSLA", "MSFT", "AAPL", "GOOGL", "META", "AMZN", "AMD"];
		const rthDailyBySymbol: Record<string, RthDailyBar[]> = {};
		syms.forEach((s, idx) => {
			// idx 越高涨幅越大，后三只应为多头，前三只应为空头
			const drift = (idx - 4.5) * 0.008;
			const arr: number[] = [];
			let p = 100;
			for (let d = 0; d < 25; d++) {
				p = p * (1 + drift + ((d % 2 === 0 ? 1 : -1) * 0.003 * (1 + (idx % 3))));
				arr.push(p);
			}
			rthDailyBySymbol[`${s}USDT`] = makeRthDailySeries(arr);
		});
		const plan = computeCrossSectionalMomentumPlan({ rthDailyBySymbol, lookbackDays: 20, topK: 3 });
		assert.ok(plan);
		assert.equal(plan!.longTargets.length, 3);
		assert.equal(plan!.shortTargets.length, 3);
		const [long, other] = plan!.longTargets;
		const short = plan!.shortTargets[0];
		const ref = { ...short, price: 63.72, stopLoss: 68, takeProfit: 55.16 };
		const live = { bid: 62.05, ask: 62.06, price: 62.06 };
		const calibrated = priceXsec(ref, live, 0.01, 3, true)!;
		assert.deepEqual([calibrated.price, calibrated.stopLoss, calibrated.takeProfit], [62.08, 66.36, 53.52]);
		assert.equal(priceXsec(ref, {...live, price: 68}, 0.01, 3, true), null);
		assert.equal(priceXsec(ref, {...live, price: 55}, 0.01, 3, true), null);
		assert.equal(priceXsec(ref, {...live, ask: 62}, 0.01, 3, true), null);
		assert.equal(priceXsec(ref, live, 0.01, 0.001, true), null);
		const buy = priceXsec({...long, price: 274.41, stopLoss: 260, takeProfit: 303.23},
			{bid: 274, ask: 274.01, price: 274}, 0.01, 3, true)!;
		assert.equal(buy.price, 273.91);
		assert.equal(buy.stopLoss, 259.5);
		assert.deepEqual(xsecBatch(long, [other, short], [], 2), [long, short]);
		const costly = { ...long, budget:{marginUsdt:14.95} };
		const peer = { ...short, budget:{marginUsdt:16.98} };
		const cheap = { ...short, symbol:"OTHER", budget:{marginUsdt:7.04} };
		// Same portfolio as a normal and as an xsec entry, without increasing either limit.
		assert.deepEqual(xsecBatch(costly,[peer],[],2,10.9157),[]);
		assert.deepEqual(xsecBatch(costly,[peer],[],2,78.4157),[costly,peer]);
		const approved = [costly.symbol,peer.symbol];
		assert.equal(matchesXsecBatch([costly,peer],approved),true);
		assert.equal(matchesXsecBatch([costly,peer],[...approved,cheap.symbol]),false);
		assert.equal(matchesXsecBatch([peer,costly],approved),false);
		assert.equal(matchesXsecBatch([costly,peer],undefined),false);
		assert.equal(xsecPeerMargin([costly,peer],0,true),peer.budget.marginUsdt);
		assert.equal(xsecPeerMargin([costly,peer],1,true),0);
		assert.equal(xsecPeerMargin([costly,peer,costly,cheap],2,true),cheap.budget.marginUsdt);
		assert.equal(xsecPeerMargin([cheap],0,false),0);
		assert.throws(()=>xsecPeerMargin([costly],0,true),/xsec_capacity_or_pair_unavailable/);
		assert.throws(()=>xsecPeerMargin([costly,costly],0,true),/xsec_capacity_or_pair_unavailable/);
		assert.deepEqual(xsecBatch(costly,[{...peer,symbol:costly.symbol}],[],2,78.4157),[]);
		assert.deepEqual(xsecBatch(costly,[peer],[],2.5,78.4157),[]);
		assert.deepEqual(xsecBatch(costly,[peer,cheap],[],2,22),[costly,cheap]);
		assert.deepEqual(xsecBatch(costly,[peer],[],2,NaN),[]);
		assert.deepEqual(xsecBatch(costly,[peer],[],1,78),[]);
		assert.deepEqual(xsecBatch(cheap,[costly],[long],1,7.04),[cheap]);
		assert.deepEqual(xsecBatch(cheap,[costly],[long],1,7.03),[]);

		assert.deepEqual(xsecBatch(long, [short], [], 1), []);
		assert.deepEqual(xsecBatch(long, [other], [], 2), []);
		assert.deepEqual(xsecBatch(short, [other], [long], 1), [short]);
		const targets = [...plan!.longTargets, ...plan!.shortTargets];
		const fills = targets.map(t => ({...t, quantity: 1, requested: 1}));
		// An existing long must be paired before opening an unrelated new pair.
		assert.deepEqual(xsecBatch(short, [other, plan!.shortTargets[1]], [long], 3), [short]);
		const half = {...fills[0], quantity: 0.2};
		assert.equal(xsecEntryBlock(targets, [half, fills[3]], [], "long"), "xsec_quantity_mismatch");
		assert.equal(xsecEntryBlock(targets, [fills[0]], [short], "short"), "xsec_waiting_receipts");
		assert.equal(xsecEntryBlock(targets, [fills[0]], [], "long"), "xsec_need_short");
		assert.equal(xsecEntryBlock(targets, [fills[3]], [], "short"), "xsec_need_long");
		assert.equal(xsecEntryBlock(targets, [fills[0]], [], "short"), undefined);
		assert.equal(xsecEntryBlock(targets, [fills[0],fills[3]], [], "long"), undefined);
		assert.equal(xsecEntryBlock(targets, [{...fills[0],requested:NaN}], [], "short"), "xsec_quantity_mismatch");
		assert.equal(xsecEntryBlock(targets, [{...fills[0],symbol:"UNRANKED"}], [], "short"), "xsec_holdings_changed");
		const first = {type:"place_limit", success:true, state:"open", intentId:"new", side:"long" as const};
		const failed = {...first, side:"short" as const, success:false, state:"rejected", intentId:"other"};
		assert.equal(unmatchedXsecOrder([first,failed]),first);
		assert.equal(unmatchedXsecOrder([first]),first);
		assert.equal(unmatchedXsecOrder([first,{...failed, state:"reconciling"}]),undefined);
		assert.equal(unmatchedXsecOrder([first,{...failed, state:"open", success:true}]),undefined);
		assert.equal(unmatchedXsecOrder([{...first,state:"filled"},failed]),undefined);
		assert.equal(unmatchedXsecOrder([{...first, type:"open"},failed]),undefined);
		assert.equal(unmatchedXsecOrder([{...first,intentId:undefined},failed]),undefined);
		assert(completeXsec(targets, fills));
		// The ranking has six names, but a two-contract account settles one full pair.
		assert(completeXsec(targets, [fills[2], fills[4]], 2));
		assert(completeXsec(targets, [fills[2], fills[4]], 3));
		assert(!completeXsec(targets, [fills[0], fills[1]], 2));
		assert(!completeXsec(targets, [fills[0], fills[3]], 4));
		assert(!completeXsec(targets, [fills[0], fills[3]], 1));
		assert(!completeXsec(targets, [half, fills[3]], 2));
		assert(!completeXsec(targets, [fills[0], {...fills[3],symbol:"UNRANKED"}], 2));
		assert(!completeXsec(targets, fills, 2));
		assert(!completeXsec(targets, []));
		assert(!completeXsec(targets, fills.slice(0, 3)));
		assert(!completeXsec(targets, fills.slice(0, 5)));
		fills[0].quantity = 0.5;
		assert(!completeXsec(targets, fills));
		fills[0].quantity = 1.5;
		assert(!completeXsec(targets, fills));
		const longWeightSum = plan!.longTargets.reduce((s, t) => s + t.invVolWeight, 0);
		const shortWeightSum = plan!.shortTargets.reduce((s, t) => s + t.invVolWeight, 0);
		assert.ok(Math.abs(longWeightSum - 1) < 0.01);
		assert.ok(Math.abs(shortWeightSum - 1) < 0.01);
		assert.ok(plan!.longTargets[0].returnPct > plan!.shortTargets[0].returnPct);
	}

	// 4. 跨市场 BTC 因果 OLS 残差 Z-Score：正常联动 -> 最后一根 COIN 飙升偏离 -> 触发做空；回归后平仓
	{
		const t0 = Date.parse("2026-11-01T00:00:00Z");
		const btc: NormalizedEquityCandle[] = [];
		const coin: NormalizedEquityCandle[] = [];
		let b = 80000;
		for (let i = 0; i < 180; i++) {
			const t = t0 + i * 3_600_000;
			b = b * (1 + Math.sin(i * 0.15) * 0.004 + 0.0002);
			const noise = Math.cos(i * 0.7) * 0.003;
			let c = 200 * Math.pow(b / 80000, 1.5) * Math.exp(noise);
			if (i === 179) c = c * 1.0038; // 最后一根相对 BTC 显著高估 (+2.8~3.2 sigma)
			btc.push({ t, o: b, h: b * 1.002, l: b * 0.998, c: b, v: 100 });
			coin.push({ t, o: c, h: c * 1.003, l: c * 0.997, c, v: 100 });
		}
		const stats = computeCausalBtcResidualZScore(coin, btc, 168);
		assert.ok(stats);
		assert.ok(stats!.beta > 1.2 && stats!.beta < 1.8, `beta=${stats!.beta}`);
		assert.ok(stats!.zScore > 2.4 && stats!.zScore < 3.6, `z=${stats!.zScore}`);

		const sigRes = evaluateCryptoProxyZScoreSignal({ symbol: "COINUSDT", stockCandles1h: coin, btcCandles1h: btc, entryZ: 2.4, stopZ: 4.0 });
		assert.ok(sigRes.signal, `Expected zscore signal, got: ${sigRes.reason}`);
		assert.equal(sigRes.signal!.side, "short");

		// 极端 +6 sigma 脱钩应被防财报护栏拦截
		const extremeCoin = coin.map((bar, idx) => (idx === 179 ? { ...bar, c: bar.c * 1.02 } : bar));
		const extremeRes = evaluateCryptoProxyZScoreSignal({ symbol: "COINUSDT", stockCandles1h: extremeCoin, btcCandles1h: btc, entryZ: 2.4, stopZ: 4.0 });
		assert.equal(extremeRes.signal, null);

		const exitHit = evaluateCryptoProxyZScoreExit({
			side: "short",
			stats: { ...stats!, zScore: 0.15 },
			holdingHours: 12,
		});
		assert.equal(exitHit.shouldExit, true);
		assert.equal(exitHit.reason, "zscore_reverted");

		const hoodBlocked = evaluateCryptoProxyZScoreSignal({ symbol: "HOODUSDT", stockCandles1h: coin, btcCandles1h: btc });
		assert.equal(hoodBlocked.signal, null);
		const mstrBlocked = evaluateCryptoProxyZScoreSignal({ symbol: "MSTRUSDT", stockCandles1h: coin, btcCandles1h: btc });
		assert.equal(mstrBlocked.signal, null, "MSTR should be excluded from crypto_proxy_zscore");

		const xsecNotional = resolveThreeEngineTargetNotional({
			strategy: "xsec_momentum",
			baseCapital: 300,
			riskPercent: 1.0,
			stopPct: 0.12,
			sizeMultiplier: 1.0,
			maxSymbolNotional: 180,
			sideCount: 3,
		});
		const crossNotional = resolveThreeEngineTargetNotional({
			strategy: "crypto_proxy_zscore",
			baseCapital: 300,
			riskPercent: 1.0,
			stopPct: 0.025,
			sizeMultiplier: 1.0,
			maxSymbolNotional: 180,
		});
		assert.ok(xsecNotional >= 55 && xsecNotional <= 70, `xsecNotional=${xsecNotional}`);
		assert.ok(crossNotional <= 75.01, `crossNotional=${crossNotional}`);
	}

	// 5. Three-engine strategies are the default enabled set after retiring legacy 4 strategies, and remain individually toggleable
	{
		const fallback = parseEnabledQuantStrategies("");
		assert.deepEqual(fallback, [...DEFAULT_US_EQUITY_ENABLED_STRATEGIES]);
		for (const id of US_EQUITY_THREE_ENGINE_STRATEGIES) {
			assert.equal(fallback.includes(id), true, `${id} should default ON`);
		}
		const custom = parseEnabledQuantStrategies(["xsec_momentum", "ibs_rsi2_daily"]);
		assert.deepEqual(custom, ["xsec_momentum", "ibs_rsi2_daily"]);
		const normalized = normalizeTokenizedStockContractConfigPayload({
			enabled: true,
			watchlist: "SPYUSDT,QQQUSDT,NVDAUSDT,COINUSDT,MSTRUSDT",
			executionMode: "dry_run",
			budgetUsdt: 300,
			maxLeverage: 2,
			maxSymbolMarginPct: 0.22,
			maxTotalMarginPct: 0.8,
			liveEnabled: false,
			enabledStrategies: ["xsec_momentum", "ibs_rsi2_daily", "crypto_proxy_zscore"],
			maxHoldingHours: 360,
			maxConcurrentPositions: 8,
			maxSectorPositions: 4,
			restingMaxConcurrent: 6,
		});
		assert.deepEqual(normalized.enabledStrategies, ["xsec_momentum", "ibs_rsi2_daily", "crypto_proxy_zscore"]);
		assert.equal(normalized.maxHoldingHours, 360);
		assert.equal(normalized.maxConcurrentPositions, 8);
		assert.equal(normalized.maxSectorPositions, 4);
		assert.equal(normalized.restingMaxConcurrent, 6);
	}

	console.log("usEquityThreeEngines.test.ts: ALL PASSED");
}

run();
