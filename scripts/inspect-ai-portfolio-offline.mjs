// Offline examples for docs/VERGEX_AI_LOOP_ZH.md. No model, orders or live data.
// Only formatting, correlation and sizing below use application code. The budget
// and one-slot policy are illustrative fixtures, not an execution authorizer.
import "../tests/system/helpers/safetyPreload.mjs";
import assert from "node:assert/strict";
import { quantCorrelation } from "../src/quant/correlation.ts";
import { calculateEntrySizing } from "../src/services/entryRiskSizing.ts";
import { formatPositionsCompact } from "../src/utils/promptOptimizer.ts";

const row = { symbol: "BTC", positionUid: "p1", side: "long", quantity: 1 };
function owner(fields) {
	return formatPositionsCompact([{ ...row, ...fields }])
		.split("\n")[1]
		.split("|")[2]
		.trim();
}
console.log("Ownership labels", {
	missing: owner({}),
	quant: owner({ source: "multi_quant" }),
	trend: owner({ source: "midterm_4h_trend" }),
});

const hour = 3600000;
const now = Date.UTC(2026, 0, 4, 12);
// Exactly 72 closed hourly returns. Two orthogonal synthetic patterns.
function candles(symbol) {
	if (symbol === "MISSING") return [];
	const pattern = symbol === "B" ? [1, 1, -1, -1] : [1, -1, 1, -1];
	let price = 100;
	return Array.from({ length: 73 }, (_, i) => {
		const o = price;
		if (i) price *= Math.exp(pattern[(i - 1) % 4] * 0.001);
		return {
			t: now - (73 - i) * hour,
			o,
			h: Math.max(o, price),
			l: Math.min(o, price),
			c: price,
			v: 1,
		};
	});
}
const book = [{ symbol: "BTC", side: "long", notional: 400, risk: 8 }];
async function estimate(symbol, exposures = book) {
	const group = await quantCorrelation(
		{ symbol, side: "long" },
		exposures,
		async (s) => candles(s),
		now,
	);
	const accountUsed = exposures.reduce((sum, p) => sum + p.risk, 0);
	const sizing = calculateEntrySizing({
		equity: 5000,
		riskPercent: 0.2,
		side: "long",
		entryPrice: 100,
		stopPrice: 98,
		leverage: 2,
		costBps: 24,
		riskCaps: [
			{ reason: "account", value: Math.max(0, 20 - accountUsed) },
			{ reason: "group", value: Math.max(0, 12 - group.usedRisk) },
		],
	});
	return {
		symbol,
		groupUsed: group.usedRisk,
		approved: sizing.approvedRiskUsdt,
		notional: Number(sizing.notional.toFixed(2)),
		margin: Number(sizing.margin.toFixed(2)),
	};
}
const results = await Promise.all(
	["A", "B", "MISSING"].map((s) => estimate(s)),
);
console.table(results);
assert.deepEqual(
	results.map((x) => x.groupUsed),
	[8, 0, 8],
);
assert.deepEqual(
	results.map((x) => x.approved),
	[4, 10, 4],
);
assert.deepEqual(
	results.map((x) => x.notional),
	[178.57, 446.43, 178.57],
);
// A pending close is not a released slot. A confirmed close needs a fresh plan.
function slotState({
	held,
	reserved,
	slotLimit,
	planRevision,
	accountRevision,
}) {
	if (planRevision !== accountRevision) return "replan";
	return held + reserved >= slotLimit ? "no_slot" : "slot_available";
}
const base = {
	held: 1,
	reserved: 0,
	slotLimit: 1,
	planRevision: 1,
	accountRevision: 1,
};
assert.equal(slotState(base), "no_slot");
assert.equal(slotState({ ...base, held: 0, reserved: 1 }), "no_slot");
assert.equal(slotState({ ...base, held: 0, accountRevision: 2 }), "replan");
assert.equal(
	slotState({ ...base, held: 0, accountRevision: 2, planRevision: 2 }),
	"slot_available",
);
assert.equal(slotState({ ...base, held: 0, slotLimit: 0 }), "no_slot");
// Counterfactual with extra slots. Include the first approval as a reservation.
const afterB = await estimate("A", [
	...book,
	{ symbol: "B", side: "long", risk: 10, notional: 10 / 0.0224 },
]);
assert.equal(afterB.approved, 2);
console.log("After reserving B", afterB);
console.log(
	"PASS synthetic correlation, sizing, reservation and one-slot examples",
);
