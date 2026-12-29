import {signalBatch} from "../scanner/portfolioSignals";
import type { Client } from "@libsql/client";
import type { IExchangeClient } from "../services/exchangeClient";
import {readSnapshots} from "../database/portfolioArchive";
import type { Proposal } from "./planner";
import { initPortfolio } from "./store";

import type { PortfolioSnapshot } from "./snapshot";

export type WaitWindow = {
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

export async function resolveRecheck(db: Pick<Client,"execute">, environment:string, epoch:string, parent:string, now:number, minutes:number) {
	const row = (await db.execute({
		sql:"SELECT * FROM ai_portfolio_cycles WHERE environment=? AND epoch=? AND cycle NOT LIKE 'alert-%' AND cycle NOT LIKE 'funding-%' ORDER BY as_of DESC LIMIT 1",
		args:[environment,epoch],
	})).rows[0];
	if (!row || row.id !== parent || !["reviewed","shadow"].includes(String(row.status)) || !row.proposal) throw Error("stale_wait");
	const [s] = await readSnapshots(db,[row]);
	const window = waitWindow(s,JSON.parse(String(row.proposal)),now,minutes);
	if (!window || window.parent !== parent) throw Error("stale_wait");
	return window;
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
			sql: `SELECT * FROM ai_portfolio_cycles WHERE environment=? AND epoch=? AND cycle NOT LIKE 'alert-%' AND cycle NOT LIKE 'funding-%' AND cycle NOT LIKE 'recheck-%' AND proposal IS NOT NULL ORDER BY as_of DESC LIMIT 1`,
			args: [environment, epoch],
		})
	).rows[0];
	if (!row || now - Number(row.as_of) < 60000) return null;
	const [s] = await readSnapshots(db,[row]);
	const plan = JSON.parse(String(row.proposal)) as Proposal;
	const due = new Set<string>();
	if (gapMinutes > 0 && now - s.asOf >= gapMinutes * 60000) {
		for (const h of s.holdings) if (h.manageable) due.add(h.symbol);
	}
	const window = !due.size && gapMinutes > 0 && ["reviewed","shadow"].includes(String(row.status)) ? waitWindow(s,plan,now,intervalMinutes) : null;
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
	} else if (!s.policy.waitRecheck && now - s.asOf < 3600000) {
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
