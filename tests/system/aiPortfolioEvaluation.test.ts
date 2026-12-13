import assert from "node:assert/strict";
import { evaluateStudy } from "../../src/portfolio/evaluation";
import { buildPortfolioSnapshot } from "../../src/portfolio/snapshot";
import { defaults } from "../../src/portfolio/policy";
import { baseline } from "../../src/portfolio/planner";
const day = 86400000,
	start = Date.UTC(2026, 0, 1);
const registration = {
	registeredAt: start - 1,
	initial: 1000,
	firstDay: start / day,
	days: 18,
	calibration: 4,
	embargo: 1,
	holdout: 6,
	block: 2,
	maxDrawdown: 10,
	maxTailLoss: 1,
	maxLatency: 2000,
	maxBlocked: 0,
	primary: "B-C",
	external: true,
	gtx: true,
	costBasis: "fixture",
};
const frames: any[] = [];
for (let i = 0; i < registration.days; i++) {
	const at = start + i * day;
	const s = await buildPortfolioSnapshot({
		environment: "paper",
		epoch: "f",
		cycle: String(i),
		asOf: at,
		policy: { ...defaults, mode: "shadow" },
		account: {
			basis: "paper",
			asOf: at,
			equity: 1000,
			wallet: 1000,
			available: 1000,
			dailyLoss: 0,
			remainingLoss: null,
			blocked: false,
			warn: false,
			maxPositions: 1,
			aiSlots: 1,
			aiLeverage: 1,
			held: 0,
			reserved: 0,
			aiHeld: 0,
			aiReserved: 0,
		},
		allowed: [],
		holdings: [],
		orders: [],
		markets: [],
		blocks: ["flat"],
		events: [],
	});
	const t = {
		observedAt: at,
		decidedAt: at + 100,
		model: "fixture",
		modelCost: 0,
		dataCost: 0,
		tokens: 0,
		fills: [],
		funding: 0,
		orders: [],
		cancelled: [],
		blocked: 0,
		unprotectedMs: 0,
		faults: 0,
	};
	const model = {
		...t,
		tokens: 10,
		modelCost: 0.02,
		snapshot: s,
		plan: baseline(s),
	};
	frames.push({
		at,
		end: at + day,
		regime: "range",
		marks: { SOL: 101 },
		traces: {
			A_queue: { ...t },
			A_touch: { ...t },
			B: { ...t, snapshot: s },
			C: { ...model },
			D: { ...model },
			E: { ...model },
			F: { ...model, externalAsOf: at },
		},
	});
}
const raw = { registration, frames };
const result = evaluateStudy(raw);
assert.equal(result.decision, "remain_shadow");
assert.equal(result.pairs.length, 6);
assert.equal(result.pairs[2].days, 12);
assert(result.pairs[2].ci![1] < 0);
assert.equal(result.lanes[3].tokens, 180);
const modify = (work: (first: any, second: any) => void) => {
	const copy = structuredClone(raw);
	work(copy.frames[0].traces, copy.frames[1].traces);
	return evaluateStudy(copy);
};
assert.equal(modify((t) => (t.C.modelCost = null)).pairs[2].mean, null);
assert.throws(() => modify((t) => t.F.externalAsOf++), /external_visibility/);
assert.throws(() => modify((t) => delete t.D), /missing_lane/);
assert.throws(() => modify((t) => (t.C.unprotectedMs = -1)));
assert.throws(
	() =>
		modify(
			(t) =>
				(t.A_queue.orders = [
					{ id: "p", symbol: "SOL", expires: start + day * 3, remaining: 1 },
				]),
		),
	/pending_reset/,
);
const fill = {
	id: "a",
	uid: "u",
	symbol: "SOL",
	side: "long",
	action: "open",
	quantity: 1,
	price: 100,
	fee: 0.1,
	multiplier: 1,
	stop: 98,
	at: start + 200,
};
assert.throws(() => modify((t) => (t.B.fills = [fill])), /unapproved_fill/);
const held = modify((t) => {
	t.A_touch.fills = [fill];
	t.A_touch.funding = -0.1;
});
assert.equal(held.lanes[1].openPositions, 1);
assert(Math.abs(held.lanes[1].net! - 0.8) < 1e-8);
assert.throws(
	() => modify((t) => (t.A_touch.fills = [fill, fill])),
	/invalid_fill/,
);
console.log(
	"PASS paired study, fees, funding, embargo, independent holdings, missing trajectories and GTX boundaries",
);
