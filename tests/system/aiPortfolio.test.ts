import assert from "node:assert/strict";
import {
	defaults,
	allocate,
	classifyHtfExhaustion,
	PORTFOLIO_EXCLUDED_INDEX_SYMBOLS,
	PORTFOLIO_FALLBACK_TP_RR,
	computePortfolioFallbackTakeProfit,
} from "../../src/portfolio/policy";
import {
	buildPortfolioSnapshot,
	computeHigherTimeframeExhaustion,
	type SnapshotInput,
} from "../../src/portfolio/snapshot";
import {
	adjudicate,
	baseline,
	portfolioPrompt,
} from "../../src/portfolio/planner";

import { summarizePreviews } from "../../scripts/portfolio-gate-study";
const now = Date.UTC(2026, 0, 5);
const markets = ["BTC", "ETH", "SOL", "ADA"].map((symbol, index) => {
	const slope = [0.01, 0.02, 0.04, -0.05][index];
	const hourly = Array.from({ length: 73 }, (_, i) => {
		const c = 100 + (i - 72) * slope;
		return { t: now - (73 - i) * 3600000, o: c, h: c + 1, l: c - 1, c, v: 100 };
	});
	return {
		symbol,
		hourly,
		observedAt: now,
		bid: 99.99,
		ask: 100,
		buyCapacity: 400,
		sellCapacity: 300,
		tick: 0.01,
		step: 0.001,
		min: 0.001,
		max: 100,
		multiplier: 1,
		minNotional: 5,
		funding: null,
		openInterest: null,
	};
});
const input: SnapshotInput = {
	asOf: now,
	cycle: "c1",
	environment: "binance:testnet:fixture",
	epoch: "epoch",
	markets,
	allowed: ["SOL", "ETH", "ADA"],
	holdings: [
		{
			uid: "q1",
			symbol: "BTC",
			owner: "quant",
			strategy: "4h",
			side: "long",
			notional: 50,
			risk: 0.5,
			quantity: 0.5,
			entry: 100,
			mark: 100,
			protected: true,
			fingerprint: "fp",
			stop: 99,
			profile: "medium_term",
			canExit: false,
		},
	],
	account: {
		asOf: now,
		equity: 1000,
		wallet: 990,
		available: 500,
		aiSlots: 1,
		aiHeld: 0,
		aiReserved: 0,
		held: 1,
		reserved: 0,
		aiLeverage: 2,
		remainingLoss: null,
		blocked: false,
		warn: false,
		dailyLoss: 0,
		basis: "exchange_equity",
		maxPositions: 4,
	},
	policy: { ...defaults, mode: "shadow", leverage: 2 },
	orders: [],
	blocks: [],
	events: [],
};
const s = await buildPortfolioSnapshot(input);
{
	const snap = await buildPortfolioSnapshot({...input,cycle:"123",policy:{...input.policy,mode:"execute"}},
		async (symbol,_side,_margin,_leverage,study)=>{
			if(study) study.macd = {asOf:now,bandOpen:now,confirmedThrough:now,absolute:0.001,reference:0.1,relativePct:1,live:"wait",normalized:"degraded"};
			return symbol==="SOL" ? "entry_window_wait" : "execution_market_gate";
		});
	assert.equal(snap.candidates.length,0);
	const observed = snap.gateObservations?.find(item=>item.symbol==="SOL");
	assert.equal(observed?.reason,"entry_window_wait");
	assert.equal(observed?.diagnostics.macd?.normalized,"degraded");
	assert.equal(observed?.entry,100);
	assert.ok(observed && observed.range[0]<100 && observed.range[1]>100);
	assert.ok(Object.isFrozen(observed.diagnostics));
	assert.doesNotMatch(portfolioPrompt(snap), /gateObservations|relativePct/);
	assert.equal(s.gateObservations,undefined);
	const later = {...snap,asOf:now+3600000,gateObservations:undefined,
		universe:[{symbol:"SOL",closedThrough:now+3600000,last:101}]};
	const report=summarizePreviews([snap,later]);
	assert.equal(report.observedCycles,1);
	assert.equal(report.unobservedCycles,1);
	const changed=report.macd["wait->degraded"];
	assert.equal(changed.observations,snap.gateObservations!.length);
	assert.equal(changed.nextClose.count,1);
	assert.equal(changed.nextClose.meanDirectionalPct,1);
	assert.equal(changed.fourthClose.count,0);
	assert.equal(changed.fourthClose.meanDirectionalPct,null);
	const request = {...input,cycle:"recheck-"+snap.snapshotId,policy:{...snap.policy,resting:true},
		recheck:{kind:"entry_window" as const, parent:snap.snapshotId, symbol:"SOL", side:"long" as const,
			low:99.98,high:100.01,until:now+10000}};
	const repeated:string[]=[];
	const fresh = await buildPortfolioSnapshot(request,async symbol=>{repeated.push(symbol);return null;});
	assert.deepEqual(repeated,["SOL"]);
	assert.equal(fresh.candidates.length,1);
	assert.deepEqual(fresh.candidates[0].range,[99.98,100.01]);
	assert.equal(fresh.candidates[0].makerPrice,undefined,"no passive entry outside the original band");
	assert.equal(fresh.expiresAt,now+10000);
	const blocked=await buildPortfolioSnapshot(request,async ()=>"execution_market_gate");
	assert.equal(blocked.candidates.length,0);
	for(const override of [{side:"short" as const},{low:100.01},{until:now}]) {
		const invalid = await buildPortfolioSnapshot({...request,recheck:{...request.recheck,...override}},
			async ()=>{repeated.push("invalid"); return null;});
		assert.ok(invalid.excluded.some(item=>item.symbol==="SOL" && item.reason==="wait_scope"));
	}
	assert.deepEqual(repeated,["SOL"]);

}

assert.deepEqual(s.blocks, []);
assert.equal(s.breadth, 2 / 3);
assert(Object.isFrozen(s.candidates[0].quote));
assert.equal(
	s.snapshotId,
	(
		await buildPortfolioSnapshot({
			...input,
			markets: [...markets].reverse(),
			allowed: [...input.allowed].reverse(),
		})
	).snapshotId,
);
assert(!portfolioPrompt(s).includes(input.environment));
const p = baseline(s);
const { entry } = adjudicate(s, p, now);
assert(entry);
assert.equal(entry.candidate.quote.symbol, "ADA");
assert.throws(()=>adjudicate(s,{...p,choices:p.choices.map(c=>c.action==="select" ?
	{...c,ruleId:entry.candidate.ruleId}:c)},now),/invalid_wait/);
const contract=JSON.parse(portfolioPrompt(s).split("严格遵守结构，附加字段禁止：")[1].split("\n")[0]);
const variants=contract.properties.choices.items.oneOf ?? contract.properties.choices.items.anyOf;
assert.equal(variants.length,3);
for(const variant of variants) {
	const waiting=variant.properties.action.const==="wait";
	assert.equal(!!variant.properties.ruleId,waiting);
	assert.equal(variant.required.includes("waitFor"),waiting);
}
assert(entry.sizing.risk <= 1);
const defensive = adjudicate(s, { ...p, stance: "defensive" }, now);
assert(defensive.entry && defensive.entry.sizing.risk <= 0.5);
assert.throws(() => adjudicate(s, { ...p, stance: "pause" }, now), /paused/);
assert.throws(() => adjudicate(s, p, s.expiresAt), /stale_plan/);
assert.throws(() => adjudicate(s, { ...p, force: true }, now), /invalid_plan/);
assert.throws(
	() => adjudicate(s, { ...p, snapshotId: "other" }, now),
	/unbound_evidence/,
);
assert.throws(
	() =>
		adjudicate(
			s,
			{ ...p, choices: [p.choices[0], ...p.choices.slice(0, -1)] },
			now,
		),
	/candidate_scope/,
);
assert.throws(
	() =>
		adjudicate(
			s,
			{ ...p, choices: p.choices.map((c) => ({ ...c, action: "select" })) },
			now,
		),
	/selection_conflict/,
);
assert.throws(
	() =>
		adjudicate(
			s,
			{
				...p,
				choices: p.choices.map((c) => ({ ...c, action: "wait", ruleId: "x" })),
			},
			now,
		),
	/invalid_wait/,
);
assert.throws(
	() =>
		adjudicate(
			s,
			{
				...p,
				reviews: [
					{
						positionUid: "q1",
						action: "close",
						thesis: "invalidated",
						evidenceIds: ["position-q1"],
					},
				],
			},
			now,
		),
	/review_scope/,
);
assert.throws(
	() => adjudicate({ ...s, blocks: ["tampered"] }, p, now),
	/snapshot_tampered/,
);
const full = await buildPortfolioSnapshot({
	...input,
	holdings: [{ ...input.holdings[0], owner: "ai", canExit: true }],
	account: { ...input.account, aiHeld: 1 },
});
const hold = baseline(full);
assert.equal(hold.reviews.length, 1);
assert.equal(adjudicate(full, hold, now).entry, null);
assert.throws(
	() => adjudicate(full, { ...hold, reviews: [] }, now),
	/review_scope/,
);
assert.throws(
	() =>
		adjudicate(
			full,
			{ ...hold, reviews: [{ ...hold.reviews[0], action: "close" }] },
			now,
		),
	/exit_evidence/,
);
const q = entry.candidate.quote;
for (const [change, reason] of [
	[{ aiSlots: 0 }, "ai_slots"],
	[{ aiReserved: 1 }, "ai_slots"],
	[{ maxPositions: 1 }, "account_slots"],
	[{ dailyLoss: 5 }, "daily"],
	[{ blocked: true }, "paused"],
] as const) {
	const res = allocate(
		input.policy,
		{ ...input.account, ...change },
		s.holdings,
		q,
		0,
		"normal",
	);
	assert(!res.ok && res.reason === reason);
}
const stale = await buildPortfolioSnapshot({
	...input,
	markets: markets.filter((m) => m.symbol !== "BTC"),
});
assert(stale.blocks.includes("market_coverage"));
assert.equal(baseline(stale).stance, "pause");
const missing = await buildPortfolioSnapshot({
	...input,
	holdings: [{ ...input.holdings[0], owner: "unknown", canExit: true }],
});
assert(missing.blocks.includes("unverified_position"));
assert.equal(missing.holdings[0].manageable, false);
// Non-AI quant holdings must not starve Portfolio AI's daily loss room when accountLoss still has capacity,
// while accountLoss and realized dailyLoss remain strictly enforced.
{
	const liveLikePolicy = { ...defaults, mode: "execute" as const, leverage: 2, tradeLoss: 2.2, aiLoss: 4.4, dailyLoss: 10, accountLoss: 15, marginLimit: 80 };
	const quantHeavyBook = [
		{ ...input.holdings[0], owner: "quant", risk: 9.88, notional: 120 },
	];
	const okAlloc = allocate(liveLikePolicy, { ...input.account, dailyLoss: 0 }, quantHeavyBook, q, 0, "normal");
	assert(okAlloc.ok && okAlloc.risk <= 2.2, "non-AI quant risk must not starve AI daily budget");
	const accountCapAlloc = allocate(liveLikePolicy, { ...input.account, dailyLoss: 0 }, [{ ...input.holdings[0], owner: "quant", risk: 15, notional: 200 }], q, 0, "normal");
	assert(!accountCapAlloc.ok && accountCapAlloc.reason === "account", "accountLoss must still cap cross-channel risk");
	const realizedDailyAlloc = allocate(liveLikePolicy, { ...input.account, dailyLoss: 10 }, [], q, 0, "normal");
	assert(!realizedDailyAlloc.ok && realizedDailyAlloc.reason === "daily", "realized dailyLoss must still block");
	const aiDailyAlloc = allocate({ ...liveLikePolicy, aiLoss: 12 }, { ...input.account, dailyLoss: 6 }, [{ ...input.holdings[0], owner: "ai", risk: 4.1, notional: 80 }], q, 0, "normal");
	assert(!aiDailyAlloc.ok && aiDailyAlloc.reason === "daily", "realized + AI open risk must still cap daily room");
}
// Non-AI quant resting orders must not suppress baseline rulePick, whereas AI resting orders must.
{
	const withQuantOrder = await buildPortfolioSnapshot({
		...input,
		orders: [{ id: "q-rest-1", symbol: "DOGE", side: "short", owner: "quant", strategy: "4h", notional: 40, risk: 0.5, remaining: 40, status: "resting" }],
		account: { ...input.account, reserved: 1, aiReserved: 0 },
	});
	assert.notEqual(baseline(withQuantOrder).preferred, "cash");
	const withAiOrder = await buildPortfolioSnapshot({
		...input,
		orders: [{ id: "ai-rest-1", symbol: "DOGE", side: "short", owner: "ai", strategy: "portfolio", notional: 40, risk: 0.5, remaining: 40, status: "resting" }],
		account: { ...input.account, reserved: 1, aiReserved: 1 },
	});
	assert.equal(baseline(withAiOrder).preferred, "cash");
}
// Prompt must explicitly enforce single-select cap right beside GTX guidance and preferred consistency.
{
	const restingSnap = await buildPortfolioSnapshot({
		...input,
		policy: { ...defaults, resting: true },
	});
	const restingPrompt = portfolioPrompt(restingSnap);
	assert(restingPrompt.includes("严禁同一轮 select 超过 1 个候选"), "prompt must forbid multi-select when multiple candidates pass budget");
	assert(restingPrompt.includes("严禁同时 select 两个及以上候选"), "prompt must forbid multi-select in GTX guidance");
	assert(restingPrompt.includes("若 0 个 select，preferred 只能填 cash 或 keep，严禁填任何 candidateId"), "prompt must state preferred invariant for zero-select plans");
	assert(restingPrompt.includes("90 分钟被动限价单"), "prompt must reflect 90-minute portfolio GTX TTL");
}
// AI Portfolio v2: structural stop floor, anti-chase overextension filter, pullback-aware scoring, and anti-churn weakening discipline.
{
	const mkHourly = (closes: number[], halfRange: number) =>
		closes.map((c, i) => ({
			t: now - (closes.length - i) * 3600000,
			o: c,
			h: c + halfRange,
			l: c - halfRange,
			c,
			v: 100,
		}));
	const mkMarket = (symbol: string, closes: number[], halfRange: number) => {
		const last = closes[closes.length - 1];
		return {
			symbol,
			hourly: mkHourly(closes, halfRange),
			observedAt: now,
			bid: Number((last - 0.01).toFixed(4)),
			ask: last,
			buyCapacity: 1000,
			sellCapacity: 1000,
			tick: 0.01,
			step: 0.001,
			min: 0.001,
			max: 1000,
			multiplier: 1,
			minNotional: 5,
			funding: null,
			openInterest: null,
		};
	};
	// BTC flat, ETH steady (+1% 24h), TIGHT has 0.4% 6-bar range & 0.8% ATR -> stop must be floored >= 1.5%.
	const btcCloses = Array.from({ length: 73 }, (_, i) => 100 + (i - 72) * 0.005);
	const ethCloses = Array.from({ length: 73 }, (_, i) => 100 + (i - 72) * 0.04);
	// TIGHT: rises gently then sits flat last 12 bars so raw 12-bar low is only ~0.4% below entry, ATR ~ 0.8%.
	const tightCloses = Array.from({ length: 73 }, (_, i) =>
		i < 48 ? 97 : i < 61 ? 97 + ((i - 48) / 13) * 3 : 100 + (i - 61) * 0.02,
	);
	// PUMP: vertical +10% 24h chase -> must be rejected as "overextended".
	const pumpCloses = Array.from({ length: 73 }, (_, i) =>
		i < 48 ? 100 : 100 + ((i - 48) / 24) * 10,
	);
	// PULLBACK vs STRETCH: both ~+2.4% 24h and same ATR, both eligible,
	// but PULLBACK sits near 1H EMA20 while STRETCH surged late in the last 6 bars.
	const pullbackCloses = Array.from({ length: 73 }, (_, i) =>
		i < 48 ? 100 : i < 62 ? 100 + ((i - 48) / 14) * 2.8 : 102.8 - ((i - 62) / 10) * 0.5,
	);
	pullbackCloses[72] = 102.4;
	pullbackCloses[71] = 102.35;
	pullbackCloses[70] = 102.3;
	pullbackCloses[69] = 102.25;
	pullbackCloses[68] = 102.2;
	const stretchCloses = Array.from({ length: 73 }, (_, i) =>
		i < 66 ? 100 : 100 + ((i - 66) / 6) * 2.4,
	);
	const v2Snap = await buildPortfolioSnapshot({
		...input,
		holdings: [],
		account: { ...input.account, held: 0 },
		markets: [
			mkMarket("BTC", btcCloses, 0.4),
			mkMarket("ETH", ethCloses, 0.4),
			mkMarket("TIGHT", tightCloses, 0.4),
			mkMarket("PUMP", pumpCloses, 0.5),
			mkMarket("PULLBACK", pullbackCloses, 0.5),
			mkMarket("STRETCH", stretchCloses, 0.5),
		],
		allowed: ["TIGHT", "PUMP", "PULLBACK", "STRETCH"],
	});
	assert(
		v2Snap.excluded.some((e) => e.symbol === "PUMP" && e.reason === "overextended"),
		`expected PUMP rejected as overextended, excluded=${JSON.stringify(v2Snap.excluded)}`,
	);
	const retryPump = await buildPortfolioSnapshot({
		...input,holdings:[],account:{...input.account,held:0},
		markets:[mkMarket("BTC",btcCloses,0.4),mkMarket("ETH",ethCloses,0.4),mkMarket("PUMP",pumpCloses,0.5)],
		allowed:["PUMP"],recheck:{kind:"entry_window",parent:"prior",symbol:"PUMP",side:"long",low:109,high:111,until:now+50000},
	});
	assert(retryPump.excluded.some(e=>e.symbol==="PUMP" && e.reason==="overextended"));
	const tightCand = v2Snap.candidates.find((c) => c.quote.symbol === "TIGHT");
	assert(tightCand, "expected TIGHT candidate");
	const tightStopPct = (tightCand.quote.entry - tightCand.quote.stop) / tightCand.quote.entry;
	assert(
		tightStopPct >= 0.0149,
		`expected structural stop floor >= 1.5%, got ${(tightStopPct * 100).toFixed(3)}%`,
	);
	const pbCand = v2Snap.candidates.find((c) => c.quote.symbol === "PULLBACK");
	const stCand = v2Snap.candidates.find((c) => c.quote.symbol === "STRETCH");
	assert(pbCand && stCand, "expected PULLBACK and STRETCH candidates");
	assert(
		pbCand.score > stCand.score,
		`expected PULLBACK (${pbCand.score.toFixed(3)}) to outrank STRETCH (${stCand.score.toFixed(3)})`,
	);

	// Anti-churn weakening discipline:
	// Build a market with -2.5% 4h drop (material) and another with -0.1% 4h dip (noise).
	const dropCloses = Array.from({ length: 73 }, (_, i) =>
		i < 68 ? 100 : 100 - ((i - 68) / 4) * 2.5,
	);
	const noiseCloses = Array.from({ length: 73 }, (_, i) =>
		i < 68 ? 100 : 100 - ((i - 68) / 4) * 0.1,
	);
	const baseHolding = {
		...input.holdings[0],
		owner: "ai",
		canExit: true,
		side: "long" as const,
		stop: 90,
		notional: 50,
		thesis: { id: "t1", invalidAt: 92, expires: now + 48 * 3600000, reason: "trend" },
	};
	const churnSnap = await buildPortfolioSnapshot({
		...input,
		markets: [
			mkMarket("BTC", btcCloses, 0.4),
			mkMarket("ETH", ethCloses, 0.4),
			mkMarket("DROP", dropCloses, 0.5),
			mkMarket("NOISE", noiseCloses, 0.5),
		],
		allowed: ["BTC", "ETH"],
		holdings: [
			{ ...baseHolding, uid: "h-noise", symbol: "NOISE", openedAtMs: now - 10 * 3600000 },
			{ ...baseHolding, uid: "h-young", symbol: "DROP", openedAtMs: now - 2 * 3600000 },
			{
				...baseHolding,
				uid: "h-cooldown",
				symbol: "DROP",
				openedAtMs: now - 10 * 3600000,
				lastReduceAtMs: now - 1 * 3600000,
			},
			{ ...baseHolding, uid: "h-dust", symbol: "DROP", openedAtMs: now - 10 * 3600000, notional: 16 },
			{ ...baseHolding, uid: "h-valid-weak", symbol: "DROP", openedAtMs: now - 10 * 3600000, notional: 50 },
			{
				...baseHolding,
				uid: "h-invalidated",
				symbol: "DROP",
				openedAtMs: now - 600000,
				notional: 12,
				thesis: { id: "t2", invalidAt: 98, expires: now + 48 * 3600000, reason: "broken" },
			},
		],
		account: { ...input.account, held: 6, aiHeld: 6, maxPositions: 8, aiSlots: 6 },
	});
	const evidenceOf = (uid: string) => churnSnap.holdings.find((h) => h.uid === uid)?.exitEvidence;
	assert.equal(evidenceOf("h-noise"), "intact", "tiny 4h dip must not mark weakening");
	assert.equal(evidenceOf("h-young"), "intact", "position held < 4h must not mark weakening");
	assert.equal(evidenceOf("h-cooldown"), "intact", "position reduced < 4h ago must stay in cooldown");
	assert.equal(evidenceOf("h-dust"), "intact", "dust notional must not mark weakening");
	assert.equal(evidenceOf("h-valid-weak"), "weakening", "mature non-dust position with material adverse 4h move must mark weakening");
	assert.equal(evidenceOf("h-invalidated"), "invalidated", "invalidated thesis must ALWAYS allow full close regardless of age/size");
}
// Deterministic 3.0R fallback take-profit helper must compute valid targets for long/short and guard edge cases.
{
	assert.equal(PORTFOLIO_FALLBACK_TP_RR, 3);
	assert.equal(computePortfolioFallbackTakeProfit("long", 0.02263, 0.02213), 0.02413);
	assert.equal(computePortfolioFallbackTakeProfit("short", 58.27, 61.51), 48.55);
	// Extreme wide-stop short clamps to a positive floor below entry rather than <= 0.
	assert.equal(computePortfolioFallbackTakeProfit("short", 1, 1.5), 0.1);
	// Invalid or inverted stops yield undefined.
	assert.equal(computePortfolioFallbackTakeProfit("long", 100, 101), undefined);
	assert.equal(computePortfolioFallbackTakeProfit("short", 100, 99), undefined);
	assert.equal(computePortfolioFallbackTakeProfit("long", 0, 10), undefined);
}
// Higher-timeframe 4H RSI14 + 10D range exhaustion guard & BTCDOM index exclusion
{
	assert(PORTFOLIO_EXCLUDED_INDEX_SYMBOLS.has("BTCDOM"));
	// Pure tier classification boundary tests
	assert.equal(classifyHtfExhaustion("short", undefined), "ok");
	assert.equal(classifyHtfExhaustion("short", { rsi4h: 24.9, rangePos10d: 0.4, windowHours: 240 }), "blocked");
	assert.equal(classifyHtfExhaustion("short", { rsi4h: 29.9, rangePos10d: 0.098, windowHours: 240 }), "blocked");
	assert.equal(classifyHtfExhaustion("short", { rsi4h: 33.5, rangePos10d: 0.18, windowHours: 240 }), "caution_gtx_only");
	assert.equal(classifyHtfExhaustion("short", { rsi4h: 43.8, rangePos10d: 0.201, windowHours: 240 }), "ok");
	assert.equal(classifyHtfExhaustion("long", { rsi4h: 75.5, rangePos10d: 0.6, windowHours: 240 }), "blocked");
	assert.equal(classifyHtfExhaustion("long", { rsi4h: 71.2, rangePos10d: 0.88, windowHours: 240 }), "blocked");
	assert.equal(classifyHtfExhaustion("long", { rsi4h: 68.5, rangePos10d: 0.84, windowHours: 240 }), "caution_gtx_only");
	assert.equal(classifyHtfExhaustion("long", { rsi4h: 50.8, rangePos10d: 0.403, windowHours: 240 }), "ok");
	assert.equal(classifyHtfExhaustion("long", { rsi4h: 37.9, rangePos10d: 0.028, windowHours: 240 }), "ok");

	// Helper gracefully returns undefined on legacy 73-bar fixtures
	assert.equal(computeHigherTimeframeExhaustion(markets[0].hourly), undefined);

	const mk240 = (symbol: string, closes: number[], halfRange = 0.4) => {
		const last = closes[closes.length - 1];
		return {
			symbol,
			hourly: closes.map((c, i) => ({
				t: now - (closes.length - i) * 3600000,
				o: c,
				h: c + halfRange,
				l: c - halfRange,
				c,
				v: 100,
			})),
			observedAt: now,
			bid: Number((last - 0.01).toFixed(4)),
			ask: last,
			buyCapacity: 1000,
			sellCapacity: 1000,
			tick: 0.01,
			step: 0.001,
			min: 0.001,
			max: 1000,
			multiplier: 1,
			minNotional: 5,
			funding: null,
			openInterest: null,
		};
	};
	// Flat BTC & ETH baselines over 240h
	const flat240 = Array.from({ length: 240 }, (_, i) => 100 + (i - 239) * 0.002);
	// BLEED: slow 10-day grind down (-0.06/h, only -1.4% 24h & -0.24% 4h so short-term anti-chase passes,
	// but 4H RSI14 collapses below 25 & sits at bottom of 10d range -> Tier 1 blocked "htf_exhausted").
	const bleed240 = Array.from({ length: 240 }, (_, i) => 115 - i * 0.06);
	// TOPGRIND: 2:1 up/down 4H stair-step so Wilder RSI14 converges cleanly near ~67 (in 65..69 caution zone)
	// and 10d rangePos sits >= 0.80 -> Tier 2 gtxOnly!
	const topGrind4h: number[] = [100];
	for (let b = 1; b < 60; b++) {
		const prev = topGrind4h[b - 1];
		// Two +0.20 bars followed by one -0.20 bar -> avgGain/avgLoss ~ 2.0 => RSI14 ~ 66.7; last 6 bars end up (+0.8% 24h)
		const delta = b % 3 === 0 ? -0.2 : 0.2;
		topGrind4h.push(Number((prev + delta).toFixed(4)));
	}
	const topGrind240 = Array.from({ length: 240 }, (_, i) => {
		const b = Math.floor(i / 4);
		const prev = b > 0 ? topGrind4h[b - 1] : topGrind4h[0];
		const cur = topGrind4h[b];
		const frac = ((i % 4) + 1) / 4;
		return Number((prev + (cur - prev) * frac).toFixed(4));
	});
	// MIDRANGE: rose early then dropped into middle of 10d range, now rising gently (+1.2% 24h) -> healthy Tier 0 ("ok")
	const mid240 = Array.from({ length: 240 }, (_, i) =>
		i < 80
			? 100 + i * 0.15
			: i < 200
				? 112 - (i - 80) * 0.12
				: 97.6 + (i - 200) * 0.06,
	);
	// Sanity-check generated series hit intended HTF tiers
	const bleedHtf = computeHigherTimeframeExhaustion(mk240("BLEED", bleed240).hourly);
	const topHtf = computeHigherTimeframeExhaustion(mk240("TOPGRIND", topGrind240).hourly);
	const midHtf = computeHigherTimeframeExhaustion(mk240("MIDRANGE", mid240).hourly);
	assert(bleedHtf && classifyHtfExhaustion("short", bleedHtf) === "blocked", `unexpected BLEED htf=${JSON.stringify(bleedHtf)}`);
	assert(topHtf && classifyHtfExhaustion("long", topHtf) === "caution_gtx_only", `unexpected TOPGRIND htf=${JSON.stringify(topHtf)}`);
	assert(midHtf && classifyHtfExhaustion("long", midHtf) === "ok", `unexpected MIDRANGE htf=${JSON.stringify(midHtf)}`);

	const htfSnap = await buildPortfolioSnapshot({
		...input,
		policy: { ...defaults, mode: "execute", resting: true, leverage: 2, marginLimit: 80 },
		holdings: [],
		account: { ...input.account, held: 0 },
		markets: [
			mk240("BTC", flat240),
			mk240("ETH", flat240),
			mk240("BTCDOM", mid240, 0.2),
			mk240("BLEED", bleed240, 0.5),
			mk240("TOPGRIND", topGrind240, 0.5),
			mk240("MIDRANGE", mid240, 0.5),
		],
		allowed: ["BTCDOM", "BLEED", "TOPGRIND", "MIDRANGE"],
	});
	assert(
		htfSnap.excluded.some((e) => e.symbol === "BTCDOM" && e.reason === "index_symbol"),
		`expected BTCDOM excluded as index_symbol, excluded=${JSON.stringify(htfSnap.excluded)}`,
	);
	assert(
		htfSnap.excluded.some((e) => e.symbol === "BLEED" && e.reason === "htf_exhausted"),
		`expected BLEED excluded as htf_exhausted, excluded=${JSON.stringify(htfSnap.excluded)}`,
	);
	const topCand = htfSnap.candidates.find((c) => c.quote.symbol === "TOPGRIND");
	const midCand = htfSnap.candidates.find((c) => c.quote.symbol === "MIDRANGE");
	assert(topCand && midCand, `expected TOPGRIND and MIDRANGE candidates, got ${JSON.stringify(htfSnap.candidates.map((c) => c.quote.symbol))}`);
	assert.equal(topCand.gtxOnly, true, "TOPGRIND caution candidate must set gtxOnly=true");
	assert.equal(midCand.gtxOnly, undefined, "MIDRANGE healthy candidate must not set gtxOnly");
	assert(htfSnap.universe.find((u) => u.symbol === "TOPGRIND")?.htf?.rsi4h !== undefined, "universe must expose htf metrics");
	assert(portfolioPrompt(htfSnap).includes("gtxOnly"), "prompt must highlight gtxOnly constraint");

	// Adjudicate MUST reject IOC on a gtxOnly candidate and accept GTX
	const makeTopPlan = (execution?: "ioc" | "gtx") => ({
		version: 1 as const,
		snapshotId: htfSnap.snapshotId,
		stance: "normal" as const,
		evidenceIds: ["account"],
		reviews: [],
		choices: htfSnap.candidates.map((c) =>
			c.id === topCand.id
				? {
						candidateId: c.id,
						action: "select" as const,
						reasonCode: "relative_strength" as const,
						...(execution ? { execution } : {}),
					}
				: { candidateId: c.id, action: "reject" as const, reasonCode: "risk" as const },
		),
		preferred: topCand.id,
		nextReviewRuleId: "periodic",
	});
	assert.throws(() => adjudicate(htfSnap, makeTopPlan("ioc"), now), /entry_method/);
	assert.throws(() => adjudicate(htfSnap, makeTopPlan(undefined), now), /entry_method/);
	const acceptedGtx = adjudicate(htfSnap, makeTopPlan("gtx"), now);
	assert.equal(acceptedGtx.entry?.maker, true);

	// When resting is disabled, a Tier 2 caution candidate cannot use GTX and must be excluded as htf_exhausted
	const noRestSnap = await buildPortfolioSnapshot({
		...input,
		policy: { ...defaults, mode: "execute", resting: false, leverage: 2, marginLimit: 80 },
		holdings: [],
		account: { ...input.account, held: 0 },
		markets: [
			mk240("BTC", flat240),
			mk240("ETH", flat240),
			mk240("TOPGRIND", topGrind240, 0.5),
		],
		allowed: ["TOPGRIND"],
	});
	assert(
		noRestSnap.excluded.some((e) => e.symbol === "TOPGRIND" && e.reason === "htf_exhausted"),
		`expected TOPGRIND excluded as htf_exhausted when resting=false, excluded=${JSON.stringify(noRestSnap.excluded)}`,
	);

	// Baseline selecting a gtxOnly winner must emit execution="gtx" and pass adjudicate
	const topOnlySnap = await buildPortfolioSnapshot({
		...input,
		policy: { ...defaults, mode: "execute", resting: true, leverage: 2, marginLimit: 80 },
		holdings: [],
		account: { ...input.account, held: 0 },
		markets: [
			mk240("BTC", flat240),
			mk240("ETH", flat240),
			mk240("TOPGRIND", topGrind240, 0.5),
		],
		allowed: ["TOPGRIND"],
	});
	const basePlan = baseline(topOnlySnap);
	const baseVerdict = adjudicate(topOnlySnap, basePlan, now);
	assert.equal(baseVerdict.entry?.maker, true);
}
console.log(
	"PASS AI portfolio snapshot, ordering, coverage, scope, sizing, stale plans and strict protocol",
);
