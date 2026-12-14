import {signalBatch} from "../scanner/portfolioSignals";
import type { Client } from "@libsql/client";
import type { IExchangeClient } from "../services/exchangeClient";
import type { PortfolioSnapshot } from "./snapshot";
import type { Proposal } from "./planner";
import { initPortfolio } from "./store";

// A wait authorizes one fresh observation, never a delayed order.
export async function dueReview(
	db: Client,
	client: Pick<IExchangeClient, "getOrderBook">,
	environment: string,
	epoch: string,
	now: number,
	gapMinutes: number,
) {
	await initPortfolio(db);
	const row = (
		await db.execute({
			sql: `SELECT * FROM ai_portfolio_cycles WHERE environment=? AND epoch=? AND cycle NOT LIKE 'alert-%' AND cycle NOT LIKE 'funding-%' AND proposal IS NOT NULL ORDER BY as_of DESC LIMIT 1`,
			args: [environment, epoch],
		})
	).rows[0];
	if (!row || now - Number(row.as_of) < 60000) return null;
	const s = JSON.parse(String(row.snapshot)) as PortfolioSnapshot;
	if (
		(
			await db.execute({
				sql: "SELECT 1 FROM system_config WHERE key=?",
				args: ["portfolio-review:" + s.snapshotId],
			})
		).rows.length
	)
		return null;
	const plan = JSON.parse(String(row.proposal)) as Proposal;
	const due = new Set<string>();
	if (gapMinutes > 0 && now - s.asOf >= gapMinutes * 60000) {
		for (const h of s.holdings) if (h.manageable) due.add(h.symbol);
	}
	if (now - s.asOf < 3600000) {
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
			"portfolio-review:" + s.snapshotId,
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
