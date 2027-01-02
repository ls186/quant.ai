import {signalBatch} from "../scanner/portfolioSignals";
import type { Client, Row } from "@libsql/client";
import { digest } from "./policy";
import { duePositions } from "../services/decisionDispatch";
import { isPositionAutoManagePaused } from "../quant/executionContext";
import type { IExchangeClient } from "../services/exchangeClient";
import {readSnapshots} from "../database/portfolioArchive";
import type { Proposal } from "./planner";
import { initPortfolio } from "./store";

import type { PortfolioSnapshot } from "./snapshot";

export type WaitWindow = {
	kind?: "entry_window";
	parent: string;
	symbol: string;
	side: "long" | "short";
	low: number;
	high: number;
	until: number;
};

// A periodic wait can request one new evaluation on a favorable move.
// Scanner events must always return through the bridge with fresh evidence.
export function waitWindow(s: PortfolioSnapshot, plan: Proposal, now: number, intervalMinutes: number): WaitWindow | null {
	const age = now - s.asOf;
	if (!s.policy.waitRecheck || s.policy.trigger === "event" || s.signalBatch || s.reviewSignals ||
		!/^\d+$/.test(s.cycle) || s.blocks.length || !Number.isFinite(intervalMinutes) ||
		age < Math.max(5, intervalMinutes) * 60000 || age >= 3600000 ||
		plan.stance === "pause" || plan.nextReviewRuleId === "periodic" ||
		plan.choices.some(x => x.action === "select")) return null;
	const w = plan.choices.find(x => x.action === "wait" && x.ruleId === plan.nextReviewRuleId);
	const c = w && s.candidates.find(x => x.ruleId === w.ruleId && x.id === w.candidateId);
	if (!c || !c.budget.ok) return null;
	const {symbol,side,entry} = c.quote;
	const [low, high] = c.range;
	if (!(low > 0 && low < entry && entry < high)) return null;
	return {parent:s.snapshotId, symbol, side, until:s.asOf + 3600000,
		low:side === "long" ? low : (entry+high)/2,
		high:side === "long" ? (entry+low)/2 : high};
}

// A model-free skip can only request a fresh assessment after the next close.
// It carries no model intent or scanner authorization. Never reuse a hard block,
// an execution timing cooldown, or experimental ADX/MACD evidence as a trigger.
function entryGateWindow(row: Row, s: PortfolioSnapshot, now: number, minutes: number, gap: number): WaitWindow | null {
	const observed = Number(row.updated);
	const bar = 900_000;
	if (row.proposal != null || row.status !== "reviewed" || row.reason !== "no_eligible_entry" ||
		row.mode !== "execute" || s.policy.mode !== "execute" || !s.policy.waitRecheck || s.policy.trigger === "event" ||
		s.signalBatch || s.reviewSignals || s.recheck || !/^\d+$/.test(s.cycle) || s.blocks.length ||
		s.holdings.some(h => h.manageable) || s.orders.some(o => o.owner === "ai" && o.status === "resting") ||
		s.candidates.some(c => c.budget.ok) || !s.gateObservations?.length ||
		![observed, now, minutes, gap].every(Number.isSafeInteger) || minutes < 1 || gap <= minutes ||
		observed < s.asOf || observed >= s.expiresAt || row.as_of !== s.asOf || row.cycle !== s.cycle ||
		row.id !== s.snapshotId || row.environment !== s.environment || row.epoch !== s.epoch) return null;
	const nextClose = (Math.floor(observed / bar) + 1) * bar;
	const interval = Math.max(5,minutes) * 60_000;
	const until = Math.min(nextClose + bar, s.asOf + gap*60_000 - interval);
	if (now < Math.max(nextClose + 2000, s.asOf + interval) || now >= until) return null;
	const {snapshotId, ...body} = s;
	if (digest(body) !== snapshotId || digest(s.policy) !== s.policyHash) return null;
	const first = s.gateObservations.find(o => o.reason === "entry_window_wait");
	if (!first || !s.allowed.includes(first.symbol) ||
		!s.excluded.some(x => x.symbol === first.symbol && x.reason === first.reason)) return null;
	const {symbol,side,entry,range:[low,high]} = first;
	if ((side !== "long" && side !== "short") || ![low,entry,high].every(Number.isFinite) ||
		!(low > 0 && low < entry && entry < high)) return null;
	return {kind:"entry_window",parent:snapshotId,symbol,side,low,high,until};
}

export async function resolveRecheck(db: Pick<Client,"execute">, environment:string, epoch:string, parent:string, now:number, minutes:number, gapMinutes=0) {
	const row = (await db.execute({
		sql:"SELECT * FROM ai_portfolio_cycles WHERE environment=? AND epoch=? AND cycle NOT LIKE 'alert-%' AND cycle NOT LIKE 'funding-%' ORDER BY as_of DESC LIMIT 1",
		args:[environment,epoch],
	})).rows[0];
	if (!row || row.id !== parent || !["reviewed","shadow"].includes(String(row.status))) throw Error("stale_wait");
	const [s] = await readSnapshots(db,[row]);
	const window = row.proposal ? waitWindow(s,JSON.parse(String(row.proposal)),now,minutes)
		: entryGateWindow(row,s,now,minutes,gapMinutes);
	if (!window || window.parent !== parent) throw Error("stale_wait");
	return window;
}

// A skipped HOLD contains no model decision. Use live positions and the dispatch
// coverage clock, never the timestamp of the most recent skip or its entry signals.
async function dueSkippedHold(db: Client, row: Row, s: PortfolioSnapshot, now: number, gap: number, interval: number) {
	if (row.proposal != null || row.status !== "reviewed" || row.mode !== "execute" || s.policy.mode !== "execute" ||
		row.id !== s.snapshotId || row.environment !== s.environment || row.epoch !== s.epoch ||
		row.as_of !== s.asOf || row.cycle !== s.cycle || s.asOf > now ||
		![now, gap, interval].every(Number.isSafeInteger) || gap <= 0 || interval < 1) return null;
	const {snapshotId, ...body} = s;
	if (digest(body) !== snapshotId || digest(s.policy) !== s.policyHash) return null;
	const holdings = new Map(s.holdings.filter(h => h.manageable).map(h => [h.uid, h]));
	if (!holdings.size) return null;
	const positions = await duePositions(db, {gapMinutes: gap}, s.environment, now, undefined, holdings);
	const due = new Set<string>();
	for (const p of positions) {
		const h = holdings.get(p.position_uid);
		if (h && p.source === "llm" && p.opened_strategy === "portfolio" && !isPositionAutoManagePaused(p.intent_note) &&
			h.symbol === String(p.symbol).replace(/_USDT$/, "") && h.side === p.side)
			due.add(h.symbol);
	}
	if (!due.size) return null;
	// A single expiring claim per environment allows retry after failed dispatch.
	// Completed reviews update decision-coverage independently.
	const claim = await db.execute({
		sql: `INSERT INTO system_config(key,value,updated_at) VALUES(?,?,?)
		      ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at
		      WHERE CAST(system_config.value AS INTEGER)<=?`,
		args: ["portfolio-hold-review:" + s.environment, String(now), new Date(now).toISOString(), now - interval * 60_000],
	});
	return claim.rowsAffected ? {focusSymbols: [...due].sort()} : null;
}

// A wait never authorizes a delayed order.
export async function dueReview(
	db: Client,
	client: Pick<IExchangeClient, "getOrderBook">,
	environment: string,
	epoch: string,
	now: number,
	gapMinutes: number,
	intervalMinutes = 10,
) {
	await initPortfolio(db);
	const row = (
		await db.execute({
			sql: `SELECT * FROM ai_portfolio_cycles WHERE environment=? AND epoch=? AND cycle NOT LIKE 'alert-%' AND cycle NOT LIKE 'funding-%' AND cycle NOT LIKE 'recheck-%' AND (proposal IS NOT NULL OR (mode='execute' AND status='reviewed' AND reason IN ('no_eligible_entry','no_actionable_review'))) ORDER BY as_of DESC LIMIT 1`,
			args: [environment, epoch],
		})
	).rows[0];
	if (!row) return null;
	const skippedHold = row.reason === "no_actionable_review";
	if (skippedHold ? !(gapMinutes > 0) : now - Number(row.as_of) < 60000) return null;
	const [s] = await readSnapshots(db,[row]);
	if (skippedHold) return dueSkippedHold(db, row, s, now, gapMinutes, intervalMinutes);
	const plan = row.proposal ? JSON.parse(String(row.proposal)) as Proposal : null;
	const gateWindow = !plan && entryGateWindow(row,s,now,intervalMinutes,gapMinutes);
	if (!plan && !gateWindow) return null;
	const due = new Set<string>();
	if (gapMinutes > 0 && now - s.asOf >= gapMinutes * 60000) {
		for (const h of s.holdings) if (h.manageable) due.add(h.symbol);
	}
	const window = gateWindow || (plan && !due.size && gapMinutes > 0 && ["reviewed","shadow"].includes(String(row.status))
		? waitWindow(s,plan,now,intervalMinutes) : null);
	const key = (window ? "portfolio-recheck:" : "portfolio-review:") + s.snapshotId;
	if ((await db.execute({sql:"SELECT 1 FROM system_config WHERE key=?",args:[key]})).rows.length) return null;
	if (window) {
		const book = await client.getOrderBook(window.symbol + "_USDT", 5).catch(() => null);
		const bid = Number(book?.bids[0]?.p), ask = Number(book?.asks[0]?.p);
		const price = window.side === "long" ? ask : bid;
		if (!book || (book.exchangeTimestamp != null && !(Math.abs(now - Number(book.exchangeTimestamp)) <= 5000)) ||
			!(bid > 0 && ask >= bid && price >= window.low && price <= window.high &&
			((ask-bid)*20000)/(ask+bid) <= s.policy.maxSpreadBps)) return null;
		// Only the dispatch transaction can consume this wakeup.
		return {recheckOf:window.parent};
	} else if (plan && !s.policy.waitRecheck && now - s.asOf < 3600000) {
		for (const w of plan.choices.filter((w) => w.action === "wait")) {
			const c = s.candidates.find(
				(c) => c.ruleId === w.ruleId && c.id === w.candidateId,
			);
			if (!c) continue;
			const book = await client
				.getOrderBook(c.quote.symbol + "_USDT", 5)
				.catch(() => null);
			if (
				!book ||
				(book.exchangeTimestamp &&
					Math.abs(Number(book.exchangeTimestamp) - now) > 5000)
			)
				continue;
			const bid = Number(book.bids[0]?.p),
				ask = Number(book.asks[0]?.p);
			const px = c.quote.side === "long" ? ask : bid;
			if (
				bid > 0 &&
				ask >= bid &&
				px >= c.range[0] &&
				px <= c.range[1] &&
				((ask - bid) * 20000) / (ask + bid) <= s.policy.maxSpreadBps
			)
				due.add(c.quote.symbol);
		}
	}
	if (!due.size) return null;
	const claim = await db.execute({
		sql: "INSERT OR IGNORE INTO system_config(key,value,updated_at) VALUES(?,?,?)",
		args: [
			key,
			JSON.stringify([...due]),
			new Date(now).toISOString(),
		],
	});
	if (!claim.rowsAffected) return null;
	// Legacy rows may only contain volume observations. They cannot grant a bridge direction.
	const batch = signalBatch.safeParse(s.signalBatch);
	const original = batch.success ? batch.data.signals.filter(e => due.has(e.symbol)) : [];
	return {focusSymbols: [...due].sort(),
		...(original.length ? {reviewSignals: original.map(e => ({...e,readOnly:true}))} : {})};
}
