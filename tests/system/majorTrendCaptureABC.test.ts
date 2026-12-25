import "./helpers/offlineTrading.mjs";
import assert from "node:assert/strict";
Object.assign(process.env, {
	EXCHANGE: "binance",
	BINANCE_USE_TESTNET: "true",
	SCANNER_MARKET_DATA_SOURCE: "execution",
});
const { defaults } = await import("../../src/portfolio/policy");
const { buildPortfolioSnapshot } = await import("../../src/portfolio/snapshot");
type SnapshotInput = import("../../src/portfolio/snapshot").SnapshotInput;
const { SignalAggregator } = await import("../../src/scanner/signals/signalAggregator");
const { SignalScorer } = await import("../../src/scanner/signals/signalScorer");
const { SignalDeduplicator } = await import("../../src/scanner/signals/signalDeduplicator");
const { scannerWindowAt } = await import("../../src/backtesting/intelligentBacktest");
const { bindIndicatorSource } = await import("../../src/scanner/utils/indicatorComparison");
type SignalCandidate = import("../../src/scanner/types").SignalCandidate;

const now = Date.UTC(2026, 11, 25, 10, 0, 0);

function makeSteadyBars(opts: {
	endPrice: number;
	return24h: number;
	atr: number;
	phaseOffset?: number;
}) {
	const { endPrice, return24h, atr, phaseOffset = 0 } = opts;
	const start24 = endPrice / (1 + return24h);
	const slopePerHr = (endPrice - start24) / 24;
	return Array.from({ length: 73 }, (_, i) => {
		const hrsFromEnd = 72 - i;
		const base = endPrice - hrsFromEnd * slopePerHr;
		const wiggle = Math.sin((i + phaseOffset) * 1.1) * atr * 0.15;
		const c = Math.max(1, base + wiggle);
		return {
			t: now - (73 - i) * 3600000,
			o: c - slopePerHr * 0.4,
			h: c + atr * 0.45,
			l: c - atr * 0.45,
			c,
			v: 1000,
		};
	});
}

function makeMarket(symbol: string, hourly: ReturnType<typeof makeSteadyBars>) {
	const last = hourly[hourly.length - 1].c;
	return {
		symbol,
		hourly,
		observedAt: now,
		bid: Number((last * 0.9999).toFixed(2)),
		ask: Number(last.toFixed(2)),
		buyCapacity: 100000,
		sellCapacity: 100000,
		tick: 0.01,
		step: 0.001,
		min: 0.001,
		max: 10000,
		multiplier: 1,
		minNotional: 5,
		funding: 0.0001,
		openInterest: 1000000,
	};
}

function makeSnapshotInput(markets: ReturnType<typeof makeMarket>[], allowed: string[]): SnapshotInput {
	return {
		asOf: now,
		cycle: "abc-test",
		environment: "binance:testnet:fixture",
		epoch: "epoch-abc",
		markets,
		allowed,
		holdings: [],
		orders: [],
		account: {
			asOf: now,
			equity: 5000,
			wallet: 5000,
			available: 4800,
			aiSlots: 3,
			aiHeld: 0,
			aiReserved: 0,
			held: 0,
			reserved: 0,
			aiLeverage: 3,
			remainingLoss: null,
			blocked: false,
			warn: false,
			dailyLoss: 0,
			basis: "exchange_equity",
			maxPositions: 5,
		},
		policy: { ...defaults, mode: "execute" },
		blocks: [],
		events: [],
	};
}

// =========================================================================
// Test A1 & A2: BTC & BTC-led majors score positive + reserved shortlist slot
// =========================================================================
{
	// Use small-cap altcoins with higher volatility-normalized score than BTC/ETH so we test BOTH:
	// (1) BTC & ETH have positive scores (no longer 0 / negative under BTC-led rallies), AND
	// (2) even when 6 alts outscore majors, the reserved major slot guarantees BTC/ETH enters marketGate & final candidates!
	const markets = [
		makeMarket("BTC", makeSteadyBars({ endPrice: 50000, return24h: 0.045, atr: 800, phaseOffset: 0 })),
		makeMarket("ETH", makeSteadyBars({ endPrice: 1600, return24h: 0.032, atr: 28, phaseOffset: 1 })),
		makeMarket("ALT1", makeSteadyBars({ endPrice: 10, return24h: 0.074, atr: 0.11, phaseOffset: 2 })),
		makeMarket("ALT2", makeSteadyBars({ endPrice: 10, return24h: 0.073, atr: 0.11, phaseOffset: 3 })),
		makeMarket("ALT3", makeSteadyBars({ endPrice: 10, return24h: 0.072, atr: 0.11, phaseOffset: 4 })),
		makeMarket("ALT4", makeSteadyBars({ endPrice: 10, return24h: 0.071, atr: 0.11, phaseOffset: 5 })),
		makeMarket("ALT5", makeSteadyBars({ endPrice: 10, return24h: 0.070, atr: 0.11, phaseOffset: 6 })),
		makeMarket("ALT6", makeSteadyBars({ endPrice: 10, return24h: 0.069, atr: 0.11, phaseOffset: 7 })),
	];
	const allowed = markets.map((m) => m.symbol);
	const gatedSymbols: string[] = [];
	const snap = await buildPortfolioSnapshot(
		makeSnapshotInput(markets, allowed),
		async (symbol) => {
			gatedSymbols.push(symbol);
			return null;
		},
	);

	// 1. At least one major (BTC or ETH) must enter marketGate (bounded to 6 per side)
	assert.ok(
		gatedSymbols.includes("BTC") || gatedSymbols.includes("ETH"),
		`Expected at least 1 major in marketGate pool, got: ${gatedSymbols.join(",")}`,
	);
	assert.ok(gatedSymbols.length <= 6, `marketGate I/O bound must remain <= 6 per side, got ${gatedSymbols.length}`);

	// 2. Final shortlist (top 3 longs) must include at least 1 major with positive score
	const candSyms = snap.candidates.map((c) => c.quote.symbol);
	const majorCand = snap.candidates.find((c) => c.quote.symbol === "BTC" || c.quote.symbol === "ETH");
	assert.ok(majorCand, `Expected major reserved in final candidates, got: ${candSyms.join(",")}`);
	assert.ok(majorCand.score > 0, `Expected positive major score, got ${majorCand.score}`);
}

// =========================================================================
// Test B: Secondary 6H raised structure stop fallback after 12H V-bottom
// =========================================================================
{
	// Construct ETH bars: V-bottom 10 hours ago at 1528 (distance = 90 > 4.5 * ATR ~ 54),
	// followed by a raised 6H consolidation base at 1575 (distance = 43 <= 4.5 * ATR) and breakout to 1618.
	const bars = makeSteadyBars({ endPrice: 1618, return24h: 0.032, atr: 12, phaseOffset: 0 });
	// Place deep V-bottom wick 10h ago (index 62, inside slice(-12) but outside slice(-6))
	bars[62].l = 1528;
	// Keep last 6 bars (indices 67..72) cleanly above raised base 1575
	for (let i = 67; i <= 72; i++) {
		bars[i].o = 1585 + (i - 67) * 5;
		bars[i].c = 1590 + (i - 67) * 5.6;
		bars[i].h = bars[i].c + 5;
		bars[i].l = Math.max(1575, bars[i].o - 6);
	}
	bars[72].c = 1618;
	bars[72].h = 1621;

	const ethRaised = makeMarket("ETH", bars);
	const btcRef = makeMarket("BTC", makeSteadyBars({ endPrice: 50000, return24h: 0.04, atr: 600 }));
	const snapRaised = await buildPortfolioSnapshot(makeSnapshotInput([btcRef, ethRaised], ["BTC", "ETH"]));
	const ethCand = snapRaised.candidates.find((c) => c.quote.symbol === "ETH");
	assert.ok(
		ethCand,
		`Expected ETH with raised 6H base to pass structure check, excluded=${JSON.stringify(snapRaised.excluded)}`,
	);
	assert.ok(ethCand.quote.stop >= 1570 && ethCand.quote.stop < ethCand.quote.entry, `Unexpected ETH stop=${ethCand.quote.stop}`);

	// Negative control: if the last 6 bars ALSO plunged deeply (1460, > 4.5 * ATR), it MUST still reject as structure
	const barsNoBase = structuredClone(bars);
	barsNoBase[70].l = 1460;
	const ethNoBase = makeMarket("ETH", barsNoBase);
	const snapNoBase = await buildPortfolioSnapshot(makeSnapshotInput([btcRef, ethNoBase], ["BTC", "ETH"]));
	assert.ok(
		snapNoBase.excluded.some((e) => e.symbol === "ETH" && e.reason === "structure"),
		`Expected ETH without raised 6H base to still reject as structure, got cands=${snapNoBase.candidates.map((c) => c.quote.symbol)}`,
	);
}

// =========================================================================
// Test C: Scanner major-only strong-trend RSI 75->85 buffer
// =========================================================================
{
	const step = 900000;
	const scanNow = Date.now();
	const closedThrough = Math.floor(scanNow / step) * step;
	const priceSource = { exchange: "binance", environment: "testnet", market: "linear_perpetual" } as const;
	const histBars = Array.from({ length: 121 }, (_, i) => ({
		timestamp: closedThrough + (i - 120) * step,
		open: 1500 + i * 0.9,
		high: 1505 + i * 0.9,
		low: 1495 + i * 0.9,
		close: 1501 + i * 0.9,
		volume: 1000,
	}));
	const deduplicator = new SignalDeduplicator({ cooldownMs: 0 });
	deduplicator.stop();
	const aggregator = new SignalAggregator(new SignalScorer(), deduplicator, {
		minGrade: "B",
		enableForwardEvaluation: false,
		enableLayeredScoring: false,
		enableConflictDetection: true,
		enableSVeto: false,
	});

	const makeCandidate = (symbol: string, rsiVal: number): SignalCandidate => {
		const rawShadow = scannerWindowAt(histBars, scanNow, symbol);
		const ema20Val = rawShadow.values?.ema20 ?? 1605;
		const atrVal = rawShadow.values?.atr ?? 10;
		const px = ema20Val + atrVal * 1.2;
		const marketDataBase: any = {
			symbol,
			timestamp: scanNow,
			price: px,
			priceChange5m: 0.4,
			priceChange15m: 0.9,
			priceChange1h: 1.4,
			ema20: ema20Val,
			atr: atrVal,
			rsi: rsiVal,
			volume5m: 1200,
			volumeAvg5m: 900,
			spreadPct: 0.0002,
			depth10BpsUsdt: 500000,
			priceSource,
		};
		const snapShadow = bindIndicatorSource(
			{
				...rawShadow,
				symbol,
				observedAt: scanNow,
				closedAt: closedThrough,
				values: { ...(rawShadow.values || {}), rsi: rsiVal, rsi7: rsiVal },
			} as any,
			marketDataBase,
			priceSource,
		);
		marketDataBase.indicatorShadow = snapShadow;
		return {
			symbol,
			timestamp: scanNow,
			marketData: marketDataBase,
			filterResults: [
				{
					filterId: "breakout",
					matched: true,
					score: 92,
					filterWeight: 1.5,
					reason: "向上突破(20周期)",
					metadata: { direction: "long", isHighBreakout: true, volumeConfirmed: true, volumeRatio: 1.35 },
				},
				{
					filterId: "ma_alignment",
					matched: true,
					score: 92,
					filterWeight: 1.3,
					reason: "主趋势(1h)确认，多周期均线3/3一致，方向多",
					metadata: { direction: "long" },
				},
				{
					filterId: "rsi_extreme",
					matched: true,
					score: 72,
					filterWeight: 0.8,
					reason: `RSI极度超买 ${rsiVal} (阈值75)`,
					metadata: { direction: "short", signalType: "short", zone: "extreme_overbought", rsi: rsiVal, rsiSellZone: 75, rsiBuyZone: 25 },
				},
			],
		};
	};

	// 1. Major ETH_USDT with strong MA alignment (92) + breakout + RSI 76.5 (<= 85) -> PASSES as long!
	const ethSignals = await aggregator.generateSignals([makeCandidate("ETH_USDT", 76.5)]);
	assert.equal(ethSignals.length, 1, "Expected major ETH_USDT strong-trend RSI 76.5 to pass buffer");
	assert.equal(ethSignals[0].direction, "long");

	// 2. Major ETH_USDT with extreme RSI 87 (> 85 ceiling) -> STILL BLOCKED!
	const ethExtreme = await aggregator.generateSignals([makeCandidate("ETH_USDT", 87.0)]);
	assert.equal(ethExtreme.length, 0, "Expected major ETH_USDT RSI 87 (>85) to remain blocked");

	// 3. Small-cap altcoin HEI_USDT with identical RSI 76.5 -> STILL BLOCKED (preserves g2_rsi_conflict_v1 altcoin guard)!
	const altBlocked = await aggregator.generateSignals([makeCandidate("HEI_USDT", 76.5)]);
	assert.equal(altBlocked.length, 0, "Expected small-cap altcoin HEI_USDT RSI 76.5 to remain strictly blocked");
}

console.log("PASS Major Trend Capture A+B+C: portfolio major scoring/reserved slot, 6H secondary structure stop, and scanner major-only RSI 75->85 buffer");
