import assert from "node:assert/strict";
import {
	defaults,
	allocate,
	PORTFOLIO_FALLBACK_TP_RR,
	computePortfolioFallbackTakeProfit,
} from "../../src/portfolio/policy";
import {
	buildPortfolioSnapshot,
	type SnapshotInput,
} from "../../src/portfolio/snapshot";
import {
	adjudicate,
	baseline,
	portfolioPrompt,
} from "../../src/portfolio/planner";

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
console.log(
	"PASS AI portfolio snapshot, ordering, coverage, scope, sizing, stale plans and strict protocol",
);
