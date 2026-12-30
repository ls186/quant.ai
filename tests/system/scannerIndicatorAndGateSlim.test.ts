import "./helpers/offlineTrading.mjs";
import assert from "node:assert/strict";
Object.assign(process.env, {
	EXCHANGE: "binance",
	BINANCE_USE_TESTNET: "true",
	SCANNER_MARKET_DATA_SOURCE: "execution",
});
const { quantDb: db } = await import("../../src/quant/storage");
await db.execute("CREATE TABLE IF NOT EXISTS system_config(key TEXT PRIMARY KEY,value TEXT,updated_at TEXT)");
await import("./helpers/verifiedBinance");
const { setWhitelist, setSymbolFilterMode } = await import("./helpers/legacyPolicyFixture");
await setWhitelist(["ALT1", "ALT2", "BTC", "ETH"]);
await setSymbolFilterMode("whitelist");

const { attachIndicators, prepareScannerIndicators, refreshSingleScannerIndicator } = await import("../../src/services/indicatorService");
const { scannerMarketDataCache: cache } = await import("../../src/services/scannerMarketDataCache");
const { SignalAggregator } = await import("../../src/scanner/signals/signalAggregator");
const { SignalScorer } = await import("../../src/scanner/signals/signalScorer");
const { SignalDeduplicator } = await import("../../src/scanner/signals/signalDeduplicator");
const { compactGateMetadataForStorage } = await import("../../src/scanner/utils/gateEvents");

const originalNow = Date.now;
const oldRead = cache.getCandles;
const step = 900000;
const through = Math.floor(originalNow() / step) * step;
const now = through + 15000;
const priceSource = { exchange: "binance", environment: "testnet", market: "linear_perpetual" } as const;
const bars = Array.from({ length: 121 }, (_, i) => ({
	t: through + (i - 120) * step,
	o: 1500 + i * 0.9,
	h: 1505 + i * 0.9,
	l: 1495 + i * 0.9,
	c: 1501 + i * 0.9,
	v: 1000,
}));

try {
	Date.now = () => now;
	const fetched: string[] = [];
	cache.getCandles = async (symbol: string) => {
		fetched.push(symbol);
		return bars;
	};

	// 1. P0-1A: attachIndicators prioritizes majors (BTC, ETH) ahead of non-majors when budget is tight
	const items = ["ALT1_USDT", "ALT2_USDT", "BTC_USDT", "ETH_USDT"].map((symbol) => ({
		symbol,
		timestamp: now,
		price: 1610,
		priceSource,
	}));
	await attachIndicators(items, { maxFetchesPerRun: 2 });
	assert.deepEqual(
		fetched.slice(0, 2).sort(),
		["BTC_USDT", "ETH_USDT"],
		`Expected majors fetched first under tight budget, got: ${fetched.join(",")}`,
	);

	// 2. P0-1B: On-demand closed-indicator refresh recovers high-grade candidate at 15m rollover
	// Advance to next 15m boundary so cache is cold (awaiting_closed_snapshot)
	const nextThrough = through + step;
	const nextNow = nextThrough + 12000;
	Date.now = () => nextNow;
	const nextBars = Array.from({ length: 121 }, (_, i) => ({
		t: nextThrough + (i - 120) * step,
		o: 1500 + i * 0.9,
		h: 1505 + i * 0.9,
		l: 1495 + i * 0.9,
		c: 1501 + i * 0.9,
		v: 1000,
	}));
	cache.getCandles = async () => nextBars;

	const coldEth = prepareScannerIndicators([
		{ symbol: "ETH_USDT", timestamp: nextNow, price: 1612, priceSource, spreadPct: 0.0002, depth10BpsUsdt: 500000 },
	], nextNow)[0];
	assert.equal(coldEth.indicatorShadow?.reason, "awaiting_closed_snapshot");

	const filterResults = [
		{ filterId: "breakout", matched: true, score: 92, filterWeight: 1.5, reason: "up", metadata: { direction: "long", isHighBreakout: true, volumeConfirmed: true, volumeRatio: 1.4 } },
		{ filterId: "ma_alignment", matched: true, score: 92, filterWeight: 1.3, reason: "up", metadata: { direction: "long" } },
		{ filterId: "depth_quality", matched: true, score: 90, filterWeight: 1.0, reason: "ok", metadata: {} },
	];

	// With on-demand refresh OFF (unit-test strict default), cold candidate stays blocked
	const dedupOff = new SignalDeduplicator({ cooldownMs: 0 });
	dedupOff.stop();
	const aggOff = new SignalAggregator(new SignalScorer(), dedupOff, {
		enableForwardEvaluation: false,
		enableSVeto: false,
	});
	assert.equal((await aggOff.generateSignals([{ symbol: "ETH_USDT", timestamp: nextNow, marketData: coldEth, filterResults }])).length, 0);

	// With on-demand refresh ON (live MarketScanner setting), cold ETH recovers its verified closed snapshot and emits!
	const dedupOn = new SignalDeduplicator({ cooldownMs: 0 });
	dedupOn.stop();
	const aggOn = new SignalAggregator(new SignalScorer(), dedupOn, {
		enableForwardEvaluation: false,
		enableSVeto: false,
		onDemandIndicatorRefresh: refreshSingleScannerIndicator,
	});
	const recovered = await aggOn.generateSignals([{ symbol: "ETH_USDT", timestamp: nextNow, marketData: coldEth, filterResults }]);
	assert.equal(recovered.length, 1, "Expected on-demand closed indicator refresh to recover high-grade ETH signal");
	assert.equal(recovered[0].direction, "long");
	// One independent family cannot earn S, even when the layered baseline exceeded 90.
	assert.equal(recovered[0].grade, "A", "recovered entry must apply the same S cap as a warm snapshot");
	const warmEth = prepareScannerIndicators([coldEth], nextNow)[0];
	const {setRuntimeConfigOverrides, clearRuntimeConfigOverrides} = await import("../../src/utils/runtimeConfig");
	setRuntimeConfigOverrides({FORWARD_EVAL_ENABLED: true});
	const { scannerEventBus: bus } = await import("../../src/scanner/utils/eventBus");
	const observed: any[] = [];
	const capture = (e: unknown) => observed.push(e);
	bus.on("scanner:forward_evaluation", capture);
	const evaluate = async (marketData: typeof coldEth, breakoutScore: number,
		refresh = refreshSingleScannerIndicator, timestamp = nextNow) => {
		const dedup = new SignalDeduplicator({ cooldownMs: 0 });
		dedup.stop();
		const agg = new SignalAggregator(new SignalScorer(), dedup, {
			minGrade: "A", enableSVeto: false, onDemandIndicatorRefresh: refresh,
		});
		return agg.generateSignals([{ symbol: "ETH_USDT", timestamp, marketData,
			filterResults: [{...filterResults[0], score: breakoutScore}, ...filterResults.slice(1)] }]);
	};
	try {
		await evaluate(coldEth, 86);
		await evaluate(warmEth, 86);
		assert.equal(observed.length, 2);
		for (const {score, grade, evaluation} of observed) {
			assert.equal(grade, "A");
			assert.equal(score, 86);
			assert.equal(evaluation.atrInput.status, "validated");
			assert.equal(evaluation.atrInput.atr, 10);
			assert.equal(evaluation.scoreBreakdown.gradeGateScore, score);
			assert.equal(evaluation.scoreBreakdown.finalScore, score);
		}
		assert.equal(observed[0].evaluation.riskReward, observed[1].evaluation.riskReward);
		assert.equal(observed[0].evaluation.winProbability, observed[1].evaluation.winProbability);
		assert.equal(observed[0].evaluation.decision, observed[1].evaluation.decision);
		assert.deepEqual(await evaluate(coldEth, 68), []);
		assert.equal(observed.length, 2, "recovered C must fail the grade gate before forward capture");
		assert.equal(observed[0].evaluation.scoreBreakdown.indicatorRefresh.recovered, true);
		assert.equal(observed[1].evaluation.scoreBreakdown.indicatorRefresh, undefined);
		await evaluate(coldEth, 86, async () => ({...warmEth, price: 900, depth10BpsUsdt: 0}));
		assert.equal(observed.at(-1).candidate.marketData.price, coldEth.price, "do not replace the signal's price on refresh");
		assert.equal(observed.at(-1).candidate.marketData.depth10BpsUsdt, coldEth.depth10BpsUsdt);
		for (const [refresh, timestamp] of [
			[async () => { throw new Error("refresh failed"); }, nextNow],
			[async () => ({...warmEth, indicatorShadow:{...warmEth.indicatorShadow!, symbol:"BTC_USDT"}}), nextNow],
			[async () => warmEth, warmEth.indicatorShadow!.closedAt! - 1],
		] as const) {
			const before = observed.length;
			assert.deepEqual(await evaluate(coldEth, 86, refresh, timestamp), []);
			assert.equal(observed.length, before + 1);
			const { evaluation } = observed.at(-1);
			assert.equal(evaluation.scoreBreakdown.indicatorRefresh.recovered, false);
			assert.equal(evaluation.decision, "block");
			assert(evaluation.reasonCodes.includes("forward_indicator_unverified"));
		}
	} finally {
		bus.off("scanner:forward_evaluation", capture);
		clearRuntimeConfigOverrides(["FORWARD_EVAL_ENABLED"]);
	}

	// 3. P0-2: compactGateMetadataForStorage shrinks bloated routine metadata >70% while keeping report fields intact
	const verboseFilters = Object.fromEntries(
		Array.from({ length: 14 }, (_, i) => [`filter_${i}`, { status: "reject", reason: "非常详细的中文过滤原因说明".repeat(8) }]),
	);
	const bloatedEvent: any = {
		stage: "aggregator",
		gateId: "direction_evidence_gate",
		action: "block",
		reasonCode: "opposing_direction_evidence",
		symbol: "ETH_USDT",
		metadata: {
			long: ["breakout", "ma_alignment"],
			short: ["rsi_extreme"],
			gateShadow: {
				price: 1618.55,
				observedAt: nextNow,
				source: priceSource,
				scoreReachability: { maxPossible: 96, reachable: true },
				candidateEvidence: {
					protocol: 1,
					scanId: "scan-1",
					candidateId: "cand-123",
					source: priceSource,
					ruleVersion: "primary-prefilter-v1",
					filters: verboseFilters,
				},
				indicatorShadow: {
					status: "valid",
					reason: undefined,
					closedAt: nextThrough,
					values: { atr: 10, ema20: 1600, rsi: 76, macd: 1.2 },
					provenance: { basis: "configured_route", route: priceSource, status: "configured_route_match" },
				},
				rules: {
					structureEntry: { version: "structure-v1", family: "breakout", side: "long", eligible: true, conflict: true, extra: "x".repeat(400) },
					independentStructures: { bigBlob: "y".repeat(600) },
				},
			},
		},
	};
	const rawSize = JSON.stringify(bloatedEvent.metadata).length;
	const compacted = compactGateMetadataForStorage(bloatedEvent)!;
	const compactSize = JSON.stringify(compacted).length;
	assert.ok(compactSize < rawSize * 0.35, `Expected >65% storage reduction: raw=${rawSize}, compact=${compactSize}`);
	assert.equal((compacted.gateShadow as any).candidateEvidence.candidateId, "cand-123");
	assert.deepEqual((compacted.gateShadow as any).scoreReachability, { maxPossible: 96, reachable: true });
	assert.equal((compacted.gateShadow as any).rules.structureEntry.family, "breakout");
	assert.equal((compacted.gateShadow as any).indicatorShadow.status, "valid");
	assert.equal((compacted.gateShadow as any).candidateEvidence.filters, undefined);

	console.log(`PASS P0-1 & P0-2: major-first indicators, on-demand rollover recovery & gate metadata slimming (${rawSize}B -> ${compactSize}B)`);
} finally {
	Date.now = originalNow;
	cache.getCandles = oldRead;
	db.close();
}
