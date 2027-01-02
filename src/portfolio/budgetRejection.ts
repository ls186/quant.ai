import type { Client } from "@libsql/client";
import type { Side } from "./policy";

const sizingLimits = ["trade", "account", "ai", "daily", "group", "strategy", "safety",
	"available", "margin", "gross", "side", "symbol", "liquidity"];
const allocationReasons = new Set([...sizingLimits, "paused", "invalid_budget", "account_slots",
	"ai_slots", "symbol_occupied", "spread", "leverage", "minimum_order", "rounding"]);
const budgetChecks = ["quantity", "available", "gross", "side", "risk"] as const;
export type BudgetFailure = { check: typeof budgetChecks[number]; actual: number; ceiling: number };
export type BudgetRejection = {
	stage: "recheck";
	symbol: string;
	side: Side;
	execution: "gtx" | "ioc";
	reason: string;
	requested: number;
	allowed: number | null;
	capacity: number | null;
	spreadBps: number | null;
	limit: string | null;
	failures: BudgetFailure[];
};

// Only a matched, terminal, zero-fill receipt can explain a risk block. In
// particular a mixed/unknown receipt must stay visible as an execution issue.
export function readBudgetRejection(
	receipt: Record<string, unknown> | null,
	auth: {symbol:string; side:Side; execution:"gtx"|"ioc"} | null,
	status: string,
): BudgetRejection | null {
	const b = receipt?.budgetRejection as BudgetRejection | undefined;
	if (!auth || !receipt || !b || Object.keys(b).length !== 11 || b.stage !== "recheck" ||
		b.symbol !== auth.symbol || b.side !== auth.side || b.execution !== auth.execution ||
		!Number.isFinite(b.requested) || !(b.requested > 0) ||
		![b.capacity,b.spreadBps].every(n => n === null || Number.isFinite(n)) ||
		(b.reason !== "invalid_budget" && (b.capacity === null || b.capacity <= 0 ||
			b.spreadBps === null || b.spreadBps < 0)) ||
		!Array.isArray(b.failures)) return null;
	if (b.execution === "ioc") {
		if (status !== "released" || Object.keys(receipt).length !== 1) return null;
	} else if (status !== "failed" || receipt.execution !== "gtx" || receipt.requested !== b.requested ||
		receipt.orderId !== null || receipt.uid !== null || receipt.quantity !== 0 ||
		receipt.price !== null || receipt.fee !== null ||
		![receipt.limit, receipt.stopPrice].every(n => typeof n === "number" && Number.isFinite(n) && n > 0) ||
		Object.keys(receipt).some(k => !["execution","orderId","limit","requested","quantity",
			"price","stopPrice","expires","fee","uid","budgetRejection"].includes(k))) return null;
	if (b.reason !== "micro_drift")
		return allocationReasons.has(b.reason) && b.allowed === null && b.limit === null && !b.failures.length ? b : null;
	if (b.allowed === null || !Number.isFinite(b.allowed) || !(b.allowed > 0 && b.allowed < b.requested) ||
		(b.limit !== null && !sizingLimits.includes(b.limit)) || !b.failures.length || b.failures.length > budgetChecks.length ||
		b.failures.some(f => f?.check==="quantity") !== (b.requested > b.allowed * 1.05) ||
		new Set(b.failures.map(f => f?.check)).size !== b.failures.length ||
		b.failures.some(f => !f || Object.keys(f).length !== 3 || !budgetChecks.includes(f.check) ||
			![f.actual,f.ceiling].every(n => Number.isFinite(n) && n >= 0) || !(f.actual > f.ceiling) ||
			(f.check === "quantity" && (f.actual !== b.requested || f.ceiling !== b.allowed! * 1.05)))) return null;
	return b;
}

// The resting ledger already committed its failure and released the reservation.
// Enrich that projection atomically, never change an order, retry or reopen it.
export async function recordRestingBudgetRejection(
	db: Client, environment: string, cycle: string, id: string, evidence: BudgetRejection,
) {
	const tx = await db.transaction("write");
	try {
		const matched = await tx.execute({
			sql: `UPDATE ai_portfolio_actions SET receipt=json_set(receipt,'$.budgetRejection',json(?))
				WHERE cycle_id=? AND intent_id=? AND action='select' AND status='failed'
				AND json_extract(receipt,'$.execution')='gtx' AND json_extract(receipt,'$.orderId') IS NULL
				AND json_extract(receipt,'$.quantity')=0 AND json_extract(receipt,'$.budgetRejection') IS NULL
				AND EXISTS (SELECT 1 FROM llm_resting_orders o JOIN account_risk_reservations r ON r.id=o.id
					JOIN ai_portfolio_cycles c ON c.id=o.decision_id AND c.environment=o.environment
					WHERE o.id=? AND o.decision_id=? AND o.environment=? AND o.owner='portfolio'
					AND o.status='failed' AND o.order_id IS NULL AND o.filled_quantity=0 AND o.avg_fill_price IS NULL
					AND o.cancel_reason='budget_changed' AND r.status='released' AND r.remaining=0
					AND r.cycle_id=c.id AND r.environment=c.environment AND c.status='failed' AND c.reason='entry_denied')`,
			args:[JSON.stringify(evidence),cycle,id,id,cycle,environment],
		});
		if (matched.rowsAffected !== 1) {
			await tx.rollback();
			return false;
		}
		await tx.execute({sql:"UPDATE ai_portfolio_cycles SET reason='budget_changed' WHERE id=?", args:[cycle]});
		await tx.execute({
			sql:`UPDATE ai_portfolio_execution_steps SET reason='budget_changed'
				WHERE cycle_id=? AND stage='recheck' AND status='failed' AND reason='entry_denied'
				AND target=(SELECT target FROM ai_portfolio_actions WHERE cycle_id=? AND intent_id=? AND action='select')`,
			args:[cycle,cycle,id],
		});
		await tx.commit();
		return true;
	} finally {
		tx.close();
	}
}
