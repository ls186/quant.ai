import assert from "node:assert/strict";
import { createDecisionDispatchRoutes } from "../../src/api/decisionDispatchRoutes";
import { createClient } from "@libsql/client";
import { CREATE_TABLES_SQL } from "../../src/database/schema";
import { defaults } from "../../src/portfolio/policy";
import {
	configuration,
	saveConfiguration,
	history,
} from "../../src/portfolio/store";
import { capturePortfolio } from "../../src/portfolio/capture";
import { baseline } from "../../src/portfolio/planner";
import { evaluatePortfolio } from "../../src/portfolio/runtime";
import { dispatchEventKey } from "../../src/services/decisionDispatch";
import { quantEnvironment } from "../../src/quant/environment";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const db = createClient({
	url:
		"file:" +
		join(mkdtempSync(join(tmpdir(), "portfolio-")), "test.db").replaceAll(
			"\\",
			"/",
		),
});
const now = Date.UTC(2026, 3, 20, 12);
try {
	await db.executeMultiple(CREATE_TABLES_SQL);
	assert.equal((await configuration(db)).policy.mode, "legacy");
	const config = await saveConfiguration(db, { ...defaults, mode: "shadow" });
	const client = {
		getPositions: async () => [],
		getPendingOrderRisk: async () => [],
		getFuturesAccount: async () => ({ total: 500, available: 450 }),
		getFuturesCandles: async (symbol: string) =>
			Array.from({ length: 80 }, (_, i) => {
				const c = 100 + (i - 79) * (symbol.startsWith("SOL") ? 0.06 : 0.01);
				return {
					t: now - (80 - i) * 3600000,
					o: c,
					h: c + 1,
					l: c - 1,
					c,
					v: 1,
				};
			}),
		getOrderBook: async () => ({
			bids: [{ p: 99.99, s: 10 }],
			asks: [{ p: 100, s: 10 }],
		}),
		getContractInfo: async () => ({
			priceTick: 0.01,
			lotSize: 0.001,
			orderSizeMin: 0.001,
			orderSizeMax: 100,
			quantoMultiplier: 1,
			minNotional: 5,
		}),
		getOpenInterest: async () => ({ openInterest: 50 }),
		getFundingRate: async () => ({ r: 0 }),
	};
	const capture = (cycle: string) =>
		capturePortfolio({
			db,
			client: client as any,
			...config,
			cycle,
			allowed: ["ETH", "SOL", "BTC"],
			now: () => now,
			eventRisk: async () => ({ blocked: false, reasons: [] }),
			risk: () =>
				({
					status: "verified",
					basis: "exchange_equity",
					currentEquity: 500,
					remainingLossCapacity: null,
					blockNew: false,
					warn: false,
					observedAt: new Date(now).toISOString(),
				}) as any,
		});
	const snapshot = await capture("1");
	assert.deepEqual(snapshot.blocks, []);
	assert.equal(snapshot.coverage, 1);
	assert.equal(snapshot.candidates.length, 3);
	const plan = baseline(snapshot);
	assert.notEqual(plan.preferred, "cash");
	let calls = 0;
	const deps = {
		now: () => now,
		assertCurrent: async () => {},
		complete: async (prompt: string) => {
			calls++;
			assert(prompt.includes(snapshot.snapshotId));
			return {
				text: JSON.stringify(plan),
				model: "fixture",
				usage: { tokens: 50 },
			};
		},
		execute: async () => {
			throw Error("shadow attempted execution");
		},
	};
	const result = await evaluatePortfolio(db, snapshot, deps);
	assert.equal(result.reasonCode, "portfolio_shadow");
	assert.equal(
		(await evaluatePortfolio(db, snapshot, deps)).reasonCode,
		"duplicate_cycle",
	);
	assert.equal(calls, 1);
	const rows = await history(db, quantEnvironment().id);
	assert.equal(rows.length, 1);
	assert.deepEqual(rows[0].plan, plan);
	assert.equal(rows[0].actions.length, 3);
	assert.equal((await history(db, "other")).length, 0);
	const changed = await capture("2");
	const invalid = await evaluatePortfolio(db, changed, {
		...deps,
		complete: async () => ({
			text: "truncated",
			model: "fixture",
			usage: null,
		}),
	});
	assert.equal(invalid.reasonCode, "portfolio_invalid_plan");
	const third = await capture("3");
	const failed = await evaluatePortfolio(db, third, {
		...deps,
		complete: async () => {
			throw Error("secret headers");
		},
	});
	assert.equal(failed.reasonCode, "portfolio_provider_failed");
	assert(
		!JSON.stringify(await history(db, quantEnvironment().id)).includes(
			"secret headers",
		),
	);
	for (const table of [
		"positions",
		"trades",
		"account_risk_reservations",
		"ai_position_theses",
	])
		assert.equal(
			(await db.execute("SELECT COUNT(*) n FROM " + table)).rows[0].n,
			0,
		);
	const event = (cycle: string) =>
		dispatchEventKey(
			"periodic",
			"ALL",
			{ dispatchKind: "portfolio", epoch: config.epoch, cycle },
			now,
		);
	assert.notEqual(event("1"), event("2"));
	assert.equal(event("1"), event("1"));
	const app = createDecisionDispatchRoutes(
		(c) =>
			c.req.header("authorization") === "fixture"
				? undefined
				: c.text("denied", 401),
		db,
	);
	assert.equal((await app.request("/portfolio")).status, 401);
	const headers = {
		authorization: "fixture",
		"content-type": "application/json",
	};
	const response = await app.request("/portfolio", { headers });
	const data = (await response.json()) as any;
	assert.equal(data.cycles.length, 3);
	assert.equal(data.policy.mode, "shadow");
	const { dueReview } = await import("../../src/portfolio/review");
	const { dayLoss } = await import("../../src/portfolio/loss");
	const next = await capture("wait");
	const waiting = baseline(next);
	waiting.preferred = "cash";
	const w = waiting.choices.find((c) => c.action === "select")!;
	w.action = "wait";
	const candidate = next.candidates.find((c) => c.id === w.candidateId)!;
	w.ruleId = candidate.ruleId;
	waiting.nextReviewRuleId = w.ruleId;
	const outcome = await evaluatePortfolio(db, next, {
		...deps,
		complete: async () => ({
			text: JSON.stringify(waiting),
			usage: null,
			model: "test",
		}),
	});
	assert(outcome.completed);
	await db.execute({
		sql: "UPDATE ai_portfolio_cycles SET as_of=as_of+1 WHERE id=?",
		args: [next.snapshotId],
	});
	const due = () =>
		dueReview(db, client as any, next.environment, next.epoch, now + 70000, 0);
	assert.deepEqual(await due(), [candidate.quote.symbol]);
	assert.deepEqual(await due(), []);
	await db.executeMultiple(
		"CREATE TABLE quant_funding_payments(environment TEXT,timestamp INTEGER,amount REAL); CREATE TABLE quant_owned_fills(environment TEXT,position_uid TEXT,order_id TEXT,type TEXT,timestamp INTEGER,pnl REAL,payload TEXT)",
	);
	await db.execute({
		sql: "INSERT INTO quant_funding_payments VALUES(?,?,-1),('other',?,-50)",
		args: [next.environment, now, now],
	});
	for (const type of ["open", "close"])
		await db.execute({
			sql: "INSERT INTO quant_owned_fills VALUES(?,'p',?,?,?,-3,?)",
			args: [
				next.environment,
				type,
				type,
				now,
				JSON.stringify({ quantity: 1, fee: 0.2 }),
			],
		});
	assert.equal(await dayLoss(db, next.environment, now), 4);
	const save = (policy: unknown, confirmation?: string, epoch = data.epoch) =>
		app.request("/portfolio", {
			headers,
			method: "PUT",
			body: JSON.stringify({ epoch, policy, confirmation }),
		});
	assert.equal((await save({ ...data.policy, leverage: 4 })).status, 400);
	assert.equal((await save({ ...data.policy, mode: "legacy" })).status, 200);
	assert.equal((await save(data.policy)).status, 409);
	assert.equal((await configuration(db)).policy.mode, "legacy");
	const execute = { ...data.policy, mode: "execute" };
	const current = (await configuration(db)).epoch;
	const phrase = "确认启用组合测试网执行";
	assert.equal((await save(execute, phrase, current)).status, 400);
	const { saveDispatchConfig, DISPATCH_DEFAULTS } = await import(
		"../../src/services/decisionDispatch"
	);
	await saveDispatchConfig(db, { ...DISPATCH_DEFAULTS, enabled: true });
	assert.equal((await save(execute, "", current)).status, 400);
	assert.equal((await save(execute, phrase, current)).status, 200);
	assert.equal((await save(execute, phrase, current)).status, 409);
	console.log(
		"PASS AI portfolio read-only capture, shadow audit, dedup, malformed model response, provider failure and isolation",
	);
} finally {
	db.close();
}
