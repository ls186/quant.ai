import "./helpers/offlineTrading.mjs";
import { setRuntimeConfigOverrides } from "../../src/utils/runtimeConfig";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type OhlcvBar,
	runMidTerm4hSimulation,
	runQuantLabBacktest,
	runRange15mSimulation,
	validateQuantLabConfig,
} from "../../src/backtesting/quantLabBacktester";
import { quantDb } from "../../src/quant/storage";
import { CREATE_TABLES_SQL } from "../../src/database/schema";
import { createClient, isReadOnlySql } from "../../src/database/runtimeClient";
import { checkpointWal, ensureDatabaseWal } from "../../src/database/wal";
import { reclaimIncrementalVacuumPages } from "../../src/database/dataRetention";
import {
	evaluateIbsRsi2DailySignal,
	lookupExternalSma200,
} from "../../src/services/usEquityThreeEngines";
import { classifyTokenizedStockSession } from "../../src/services/tokenizedStockContractSession";
import { runUsEquityBacktest } from "../../src/services/usEquityBacktestService";

setRuntimeConfigOverrides({ ACCOUNT_GLOBAL_MAX_COMBINED_MARGIN_PCT: "0.90" });
const HOUR_MS = 3_600_000;
const MIN15_MS = 900_000;

// =========================================================================
// 1. P2-1: 加密回测引擎校准（资金费默认开启/含 BTC、4H GTX 同根插针打损、
//          4H TP1 禁同根连跳 TP2、15m 同根打损与生产对齐）
// =========================================================================
{
	const defaultCfg4h = validateQuantLabConfig({ strategy: "midterm_4h_ema20_gtx" });
	assert.equal(defaultCfg4h.applyRealFunding, true, "4H 单引擎回测默认必须启用真实资金费率");
	const explicitOff = validateQuantLabConfig({ strategy: "midterm_4h_ema20_gtx", applyRealFunding: false });
	assert.equal(explicitOff.applyRealFunding, false, "显式关闭 applyRealFunding 时必须尊重入参");

	// 1A. 构造 4H 上升趋势 + 回踩同根 1H 线先触及 EMA20 限价并击穿止损：必须计为止损亏损，严禁静默删单
	const startMs = Date.UTC(2026, 0, 1, 0);
	const warmupHours = 62 * 24;
	const testHours = 5 * 24;
	const totalHours = warmupHours + testHours;
	const btc: OhlcvBar[] = [];
	const ethWickSl: OhlcvBar[] = [];
	const ethSameBarTp2: OhlcvBar[] = [];
	const base = 1000 + warmupHours * 0.8;

	for (let i = 0; i < totalHours; i++) {
		const t = startMs + i * HOUR_MS;
		const btcP = 50000 + i * 25;
		btc.push({ t, o: btcP - 20, h: btcP + 60, l: btcP - 60, c: btcP, v: 1000 });

		const o0 = 1000 + i * 0.8;
		const rel = i - warmupHours;

		// 剧本 A：rel=0..3 触发挂单；rel=4 出现长下影直接打穿 EMA20 与止损（low 跌 250），随后继续上涨
		if (rel >= 0 && rel < 4) {
			ethWickSl.push({ t, o: base, h: base + 4, l: base - 2, c: base + 2, v: 500 });
		} else if (rel === 4) {
			ethWickSl.push({ t, o: base, h: base + 2, l: base - 250, c: base - 10, v: 900 });
		} else if (rel > 4) {
			const px = base + (rel - 4) * 2;
			ethWickSl.push({ t, o: px, h: px + 4, l: px - 2, c: px + 2, v: 500 });
		} else {
			ethWickSl.push({ t, o: o0, h: o0 + 3, l: o0 - 3, c: o0 + 0.6, v: 500 });
		}

		// 剧本 B：rel=4..7 温和回踩触及 EMA20 成交（不打损）；rel=8 单根巨阳同时跨过 +2R(TP1) 与 +4R(TP2)
		if (rel >= 0 && rel < 4) {
			ethSameBarTp2.push({ t, o: base, h: base + 4, l: base - 2, c: base + 2, v: 500 });
		} else if (rel >= 4 && rel < 8) {
			ethSameBarTp2.push({ t, o: base, h: base + 2, l: base - 40, c: base - 20, v: 500 });
		} else if (rel === 8) {
			// 单根冲高 +400 远超 TP1(+88) 与 TP2(+176)
			ethSameBarTp2.push({ t, o: base - 20, h: base + 400, l: base - 22, c: base + 350, v: 1200 });
		} else if (rel > 8) {
			const px = base + 350 + (rel - 8) * 1;
			ethSameBarTp2.push({ t, o: px, h: px + 5, l: px - 5, c: px + 1, v: 500 });
		} else {
			ethSameBarTp2.push({ t, o: o0, h: o0 + 3, l: o0 - 3, c: o0 + 0.6, v: 500 });
		}
	}

	const windowStartMs = startMs + warmupHours * HOUR_MS;
	const windowEndMs = startMs + (totalHours - 1) * HOUR_MS;
	const cfg4h = validateQuantLabConfig({
		strategy: "midterm_4h_ema20_gtx",
		symbols: ["ETH"],
		days: 60,
		folds: 2,
		initialEquity: 1000,
		riskPercent: 1.0,
		maxConcurrent: 1,
		minAdx: 15,
		minEr: 0.1,
		slAtrMult: 2.5,
		tpRMultiple: 4.0,
		applyRealFunding: false,
	});

	const wickRes = runMidTerm4hSimulation(
		cfg4h,
		new Map([["BTC", btc], ["ETH", ethWickSl]]),
		windowStartMs,
		windowEndMs,
		{ cachedSymbols: 2, fetchedSymbols: 0, startedAt: Date.now() },
	);
	assert.ok(wickRes.recentTrades.length >= 1, "4H GTX 同根插针穿透止损必须记录止损成交，不能静默删单");
	assert.equal(wickRes.recentTrades[0].exitReason, "stop_loss");
	assert.equal(wickRes.recentTrades[0].exitTime, wickRes.recentTrades[0].entryTime + HOUR_MS);
	assert.ok(wickRes.recentTrades[0].pnlUsdt < 0, "同根插针止损交易必须产生亏损");

	const tp2Res = runMidTerm4hSimulation(
		cfg4h,
		new Map([["BTC", btc], ["ETH", ethSameBarTp2]]),
		windowStartMs,
		windowEndMs,
		{ cachedSymbols: 2, fetchedSymbols: 0, startedAt: Date.now() },
	);
	const tp2Trade = tp2Res.recentTrades[0];
	assert.ok(tp2Trade, "巨阳场景必须产生成交");
	assert.equal(tp2Trade.partialTaken, true, "必须触发 TP1 减半");
	const giantBarTs = startMs + (warmupHours + 8) * HOUR_MS;
	assert.ok(
		tp2Trade.exitTime > giantBarTs + HOUR_MS,
		`TP1 触发当根 K 线禁止同根连跳 TP2（expected > ${giantBarTs + HOUR_MS}, got ${tp2Trade.exitTime}）`,
	);

	// 1B. BTC 在 symbols 列表内时，runQuantLabBacktest 必须拉取 BTC 资金费率
	const fundingRequested: string[] = [];
	await runQuantLabBacktest(
		{
			strategy: "midterm_4h_ema20_gtx",
			symbols: ["BTC"],
			days: 60,
			folds: 2,
			applyRealFunding: true,
		},
		{
			now: windowEndMs,
			persist: false,
			loadBars: async () => btc,
			loadFunding: async (sym) => {
				fundingRequested.push(sym);
				return [];
			},
		},
	);
	assert.ok(fundingRequested.includes("BTC"), "runQuantLabBacktest 不应跳过 BTC 的资金费率拉取");

	// 1C. 15m 震荡回归：成交当根 barNow 击穿止损必须立即按 stop_loss 结算
	const start15 = Date.UTC(2026, 2, 1, 0);
	const total15 = 320; // 80 hours (> 50h warmup for 1H SMA50)
	const btc15: OhlcvBar[] = [];
	const eth15: OhlcvBar[] = [];
	const sigIdx = 260; // closed bar triggers long bounce; bar sigIdx+1 is barNow
	for (let i = 0; i < total15; i++) {
		const t = start15 + i * MIN15_MS;
		// BTC 横盘低 ADX（确保不触发 BTC 瀑布拦截）
		const bPx = 50000 + Math.sin(i * 0.4) * 30;
		btc15.push({ t, o: bPx, h: bPx + 20, l: bPx - 20, c: bPx, v: 100 });

		// ETH 横盘震荡（1H ADX 极低），在 sigIdx-8..sigIdx-1 急跌 >2% 使 prevRsi14/prevRsi7 超卖，
		// 在 sigIdx 收阳拐头，在 sigIdx+1（barNow）先触及 -5bps 限价随后下杀击穿止损
		let o = 100 + Math.sin(i * 0.6) * 0.25;
		let c = o + Math.cos(i * 0.6) * 0.15;
		let h = Math.max(o, c) + 0.3;
		let l = Math.min(o, c) - 0.3;
		if (i >= sigIdx - 8 && i <= sigIdx - 1) {
			const step = i - (sigIdx - 8) + 1;
			o = 100 - (step - 1) * 0.38;
			c = 100 - step * 0.38; // 8 bars down => ~-3.04%
			h = o + 0.05;
			l = c - 0.05;
		} else if (i === sigIdx) {
			// 拐头阳线
			o = 96.96;
			c = 97.35;
			h = 97.45;
			l = 96.9;
		} else if (i === sigIdx + 1) {
			// barNow: 触及 limitPrice (~97.30) 并下探击穿止损 (~96.2)，随后收盘拉回高位
			o = 97.35;
			l = 94.0;
			h = 102.0;
			c = 101.5;
		}
		eth15.push({ t, o, h, l, c, v: 500 });
	}
	const cfg15 = validateQuantLabConfig({
		strategy: "range_reversion_15m_gtx",
		symbols: ["ETH"],
		days: 15,
		folds: 2,
		initialEquity: 200,
		riskPercent: 1.0,
		maxHourAdx: 35,
		rsi14Oversold: 40,
		rsi7Oversold: 30,
		min2hReturnPct: 1.5,
		rangeSlAtr: 1.5,
		rangeTargetAtr: 2.6,
		allowCounterTrend: true,
	});
	const res15 = runRange15mSimulation(
		cfg15,
		new Map([["BTC", btc15], ["ETH", eth15]]),
		start15 + 240 * MIN15_MS,
		start15 + (total15 - 1) * MIN15_MS,
		{ cachedSymbols: 2, fetchedSymbols: 0, startedAt: Date.now() },
	);
	const instantTrade15 = res15.recentTrades.find((tr) => tr.entryTime === start15 + (sigIdx + 1) * MIN15_MS);
	assert.ok(instantTrade15, "15m 回测必须在 barNow 产生成交");
	assert.equal(instantTrade15.exitReason, "stop_loss", "15m barNow 同根击穿止损必须立即止损，禁止乐观保留到止盈");
	assert.equal(instantTrade15.exitTime, instantTrade15.entryTime + MIN15_MS);
	assert.ok(instantTrade15.pnlUsdt < 0);
}

// =========================================================================
// 2. P2-2: 美股三引擎回测校准（防前视 SMA200、豁免固定 TP/BE、资金费、L3/S3 并发）
// =========================================================================
{
	// 2A. lookupExternalSma200 排除当日收盘防前视偏差
	const smaMap = {
		AAPL: {
			"2026-10-08": { close: 220, sma200: 200 },
			"2026-10-09": { close: 180, sma200: 205 },
		},
	};
	const tMinus1 = lookupExternalSma200(smaMap, "AAPL", "2026-10-09", true);
	assert.deepEqual(tMinus1, { close: 220, sma200: 200 }, "excludeCurrentDay=true 必须严格取 T-1 收盘 SMA200");

	// evaluateIbsRsi2DailySignal 在 15:30 ET（盘中未收盘）默认排除当日 Yahoo 收盘
	const rthDailyBars = Array.from({ length: 20 }, (_, i) => {
		const dayNum = String(i + 1).padStart(2, "0");
		const isLast = i === 19;
		return {
			dayKey: isLast ? "2026-10-09" : `2026-09-${dayNum}`,
			open: isLast ? 210 : 215,
			high: isLast ? 212 : 218,
			low: isLast ? 202 : 212,
			close: isLast ? 202.5 : 215 - i * 0.2, // 202.5 > T-1 sma200(200), < T sma200(205)
			volume: 1000,
			barsCount: isLast ? 12 : 13,
			firstTs: Date.UTC(2026, 9, 1) + i * 86_400_000,
			lastTs: Date.UTC(2026, 9, 1) + i * 86_400_000 + (isLast ? 11 : 12) * 1_800_000,
		};
	});
	// 若误用当日 sma200=205 且当日 close=180 会被拒；按 T-1 sma200=200 且 last.close=202.5 > 200 应通过大势过滤
	const session1530Et = classifyTokenizedStockSession(new Date("2026-10-09T19:30:00Z")); // 15:30 EDT
	const ibsPreClose = evaluateIbsRsi2DailySignal({
		symbol: "AAPLUSDT",
		rthDailyBars,
		session: session1530Et,
		externalSma200Map: smaMap,
	});
	assert.equal(ibsPreClose.metrics?.sma200 ?? (ibsPreClose.signal ? 200 : null), 200);
	assert.ok(ibsPreClose.signal, "15:30 ET 应使用 T-1 SMA200=200 而非偷看当日 16:00 ET 收盘 SMA200=205");

	// 2B. 美股回测：三引擎豁免固定 TP 与 1.2R 保本止损，且计入永续资金费
	await quantDb.executeMultiple(CREATE_TABLES_SQL);
	const startEq = Date.parse("2026-10-05T00:00:00Z");
	const makeProxySeries = (btcFlag: boolean) =>
		Array.from({ length: 320 }, (_, i) => {
			const common = 0.0005 * i + 0.01 * Math.sin(i / 10);
			// i=240 产生正向残差极值（z 在 [2.4, 4.0) 区间）-> 触发 crypto_proxy_zscore 做空
			const residual = i === 240 ? 0.021 : 0.01 * Math.sin(i);
			const c = (btcFlag ? 60000 : 100) * Math.exp(common + (btcFlag ? 0 : residual));
			const o = c;
			// i=243 制造盘中大幅顺向低点，测试不会触发固定 take_profit 或 1.2R 移保本
			const l = !btcFlag && i === 243 ? c * 0.88 : Math.min(o, c) - 0.1;
			const h = Math.max(o, c) + 0.1;
			return { t: startEq + i * HOUR_MS, o, c, h, l, v: 1000 };
		});
	const proxyStock = makeProxySeries(false);
	const proxyBtc = makeProxySeries(true);
	const commonBtOpts = {
		symbols: ["COINUSDT"],
		days: 14,
		budgetUsdt: 500,
		executionStyle: "market" as const,
		enabledStrategies: ["crypto_proxy_zscore" as const],
		weekendGuardMode: "allow" as const,
		takeProfitRMultiple: 1.0,
		breakevenRMultiple: 0.5,
		disableCache: true,
		client: {
			getFuturesCandles: async (symbol: string, interval: string) =>
				interval !== "1h" ? [] : symbol === "BTC_USDT" ? proxyBtc : proxyStock,
		},
	};
	const btWithFunding = await runUsEquityBacktest({ ...commonBtOpts, fundingBpsPer8h: 2.0 });
	const btZeroFunding = await runUsEquityBacktest({ ...commonBtOpts, fundingBpsPer8h: 0 });
	const tFund = btWithFunding.trades[0];
	const tZero = btZeroFunding.trades[0];
	assert.ok(tFund && tZero, "crypto_proxy_zscore 必须产生交易");
	assert.notEqual(tFund.exitReason, "take_profit", "三引擎回测必须豁免固定 R 倍止盈（与实盘一致）");
	assert.notEqual(tFund.exitReason, "breakeven_stop", "三引擎回测必须豁免 1.2R 移保本（与实盘一致）");
	assert.equal(tZero.fundingUsdt, 0);
	assert.ok((tFund.fundingUsdt ?? 0) > 0, "正向资金费率下做空持仓应收到正向资金费");
	assert.ok(tFund.netPnlUsdt > tZero.netPnlUsdt, "计入资金费后净盈亏必须反映资金费现金流");

	// 2C. L3/S3 ranks six names, but all strategies share the configured contract cap.
	const xsecSymbols = [
		"NVDAUSDT", "AMDUSDT", "AVGOUSDT", "MSFTUSDT",
		"AMZNUSDT", "METAUSDT", "TSLAUSDT", "PLTRUSDT",
	];
	const xsecStart = Date.parse("2026-08-03T13:00:00Z"); // Monday 09:00 EDT
	const xsecHours = 45 * 24;
	const xsecBars = new Map<string, Array<{ t: number; o: number; h: number; l: number; c: number; v: number }>>();
	xsecSymbols.forEach((sym, idx) => {
		// 前 4 只温和上涨（强动量），后 4 只温和下跌（弱动量），确保 20 日横截面稳定选出 L3 + S3 = 6 只
		const drift = idx < 4 ? 0.00008 * (4 - idx) : -0.00008 * (idx - 3);
		const arr = Array.from({ length: xsecHours }, (_, h) => {
			const px = 100 * Math.exp(drift * h + 0.0015 * Math.sin(h / 7 + idx));
			return { t: xsecStart + h * HOUR_MS, o: px, h: px * 1.003, l: px * 0.997, c: px, v: 5000 };
		});
		xsecBars.set(sym, arr);
	});
	const replayXsec = (maxConcurrentPositions: number, restingMaxConcurrent?: number) => runUsEquityBacktest({
		symbols: xsecSymbols,
		days: 30,
		budgetUsdt: 1000,
		maxConcurrentPositions, restingMaxConcurrent,
		executionStyle: restingMaxConcurrent ? "gtx" : "market",
		enabledStrategies: ["xsec_momentum"],
		weekendGuardMode: "allow",
		disableCache: true,
		client: {
			getFuturesCandles: async (symbol: string, interval: string) => {
				if (interval !== "1h") return [];
				const norm = symbol.replace("_", "");
				return xsecBars.get(norm) || xsecBars.get("NVDAUSDT")!;
			},
		},
	});
	const oneResting = await replayXsec(6,1);
	assert.equal(oneResting.summary.gtxPlaced,0,"a single resting slot must not start a new pair");
	const twoResting = await replayXsec(6,2);
	assert(twoResting.summary.gtxPlaced > 0);
	assert.equal(twoResting.params.restingMaxConcurrent,2);
	for (const [limit, pairs] of [[2,1],[3,1],[1,0],[6,3]]) {
		const { trades } = await replayXsec(limit);
		if (!pairs) {
			assert.equal(trades.length, 0, "one slot cannot open a fresh pair");
			continue;
		}
		assert(trades.length > 0);
		const first = trades.map(t => t.entryTime).sort()[0];
		const batch = trades.filter(t => t.entryTime === first);
		assert.equal(batch.filter(t => t.side === "long").length, pairs);
		assert.equal(batch.filter(t => t.side === "short").length, pairs);
		for (const t of trades) {
			const open = trades.filter(x => x.entryTime <= t.entryTime && x.exitTime > t.entryTime);
			assert(new Set(open.map(x=>x.symbol)).size <= limit);
		}
	}
}

// =========================================================================
// 3. P2-3: SQLite 读写并发治理与空间回收
// =========================================================================
{
	// 3A. isReadOnlySql 判定边界
	assert.equal(isReadOnlySql("SELECT 1"), true);
	assert.equal(isReadOnlySql("/* comment */ WITH cte AS (SELECT 1 AS a) SELECT * FROM cte"), true);
	assert.equal(isReadOnlySql("WITH cte AS (SELECT 'DELETE' AS verb) SELECT * FROM cte"), true);
	assert.equal(isReadOnlySql("PRAGMA table_info(trades)"), true);
	assert.equal(isReadOnlySql("PRAGMA freelist_count"), true);
	assert.equal(isReadOnlySql("PRAGMA journal_mode"), true);
	assert.equal(isReadOnlySql("WITH cte AS (SELECT 1) DELETE FROM trades"), false);
	assert.equal(isReadOnlySql("WITH cte AS (SELECT 1) UPDATE trades SET id=1"), false);
	assert.equal(isReadOnlySql("PRAGMA journal_mode=WAL"), false);
	assert.equal(isReadOnlySql("PRAGMA wal_checkpoint(PASSIVE)"), false);
	assert.equal(isReadOnlySql("PRAGMA incremental_vacuum(64)"), false);
	assert.equal(isReadOnlySql("SELECT 1; DELETE FROM trades"), false);

	// 3B. 全新空库自动开启 auto_vacuum=INCREMENTAL + wal_autocheckpoint=1000，
	//     验证 WITH...SELECT 绕过单写队列、incremental_vacuum 回收页、checkpointWal 无锁泄漏
	const tmpDir = mkdtempSync(join(tmpdir(), "p2-sqlite-hardening-"));
	const dbUrl = `file:${join(tmpDir, "fresh.db").replaceAll("\\", "/")}`;
	const prevBusy = process.env.DATABASE_BUSY_RETRY_MS;
	process.env.DATABASE_BUSY_RETRY_MS = "1500";
	try {
		await ensureDatabaseWal(dbUrl);
		const c1 = createClient({ url: dbUrl });
		const c2 = createClient({ url: dbUrl });
		try {
			assert.equal(String((await c1.execute("PRAGMA journal_mode")).rows[0]?.journal_mode).toLowerCase(), "wal");
			assert.equal(Number((await c1.execute("PRAGMA auto_vacuum")).rows[0]?.auto_vacuum), 2, "全新空库必须默认启用 auto_vacuum=INCREMENTAL(2)");
			assert.equal(Number((await c1.execute("PRAGMA wal_autocheckpoint")).rows[0]?.wal_autocheckpoint), 1000, "连接必须配置 wal_autocheckpoint=1000");

			await c1.executeMultiple("CREATE TABLE kv(id INTEGER PRIMARY KEY, payload TEXT);");
			for (let i = 0; i < 80; i++) {
				await c1.execute({ sql: "INSERT INTO kv(payload) VALUES(?)", args: ["z".repeat(4000)] });
			}

			// 持有 c1 写事务期间，验证 c2 的 WITH...SELECT 与只读 PRAGMA 不被单写队列阻塞，而 UPDATE 会按预期超时
			const heldWrite = await c1.transaction("write");
			process.env.DATABASE_BUSY_RETRY_MS = "40";
			const impatientReaderWriter = createClient({ url: dbUrl });
			try {
				const cteRes = await impatientReaderWriter.execute(
					"WITH stats AS (SELECT COUNT(*) AS cnt FROM kv) SELECT cnt FROM stats",
				);
				assert.equal(Number(cteRes.rows[0]?.cnt), 80, "只读 WITH CTE 必须绕过写队列，在写事务期间立即返回");
				const pragmaRes = await impatientReaderWriter.execute("PRAGMA freelist_count");
				assert.ok(Number(pragmaRes.rows[0]?.freelist_count) >= 0, "只读 PRAGMA 必须绕过写队列");
				await assert.rejects(
					impatientReaderWriter.execute("UPDATE kv SET payload='x' WHERE id=1"),
					/write queue timeout/,
					"写语句必须继续受单写队列排队约束",
				);
			} finally {
				impatientReaderWriter.close();
				heldWrite.close();
				process.env.DATABASE_BUSY_RETRY_MS = "1500";
			}

			// 删除数据后验证 incremental_vacuum + checkpointWal(PASSIVE) 均生效且不残留写锁
			await c1.execute("DELETE FROM kv WHERE id <= 70");
			const vac = await reclaimIncrementalVacuumPages(c1, 64);
			assert.equal(vac.mode, 2);
			assert.ok(vac.reclaimedPages > 0, `增量回收必须释放空闲页，实际=${vac.reclaimedPages}`);

			const ckpt = await checkpointWal(c1, "PASSIVE");
			assert.equal(ckpt.mode, "PASSIVE");
			assert.equal(ckpt.busy, 0, "无并发读锁时 PASSIVE checkpoint 不应 busy");

			const tx = await c2.transaction("write");
			try {
				await tx.execute({ sql: "INSERT INTO kv(payload) VALUES(?)", args: ["after-ckpt"] });
				await tx.commit();
			} finally {
				tx.close();
			}
		} finally {
			c1.close();
			c2.close();
		}
	} finally {
		if (prevBusy === undefined) delete process.env.DATABASE_BUSY_RETRY_MS;
		else process.env.DATABASE_BUSY_RETRY_MS = prevBusy;
		try {
			rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
		} catch {}
	}
}

console.log("PASS P2 backtest calibration & SQLite concurrency/reclamation hardening");
