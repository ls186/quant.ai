import type { Client } from "@libsql/client";
import type { QuoteRejection } from "./executionDiagnostics";

export const portfolioWindow = 50;

// Read only the action fields needed for the audit projection. Keep cycles
// one-to-one even if an imported ledger has multiple select actions.
export const auditActionsSql = `(SELECT json_group_array(json_object(
	'action',a.action,'status',a.status,'intent_id',a.intent_id,
	'receipt',CASE WHEN a.action='select' THEN a.receipt END))
	FROM ai_portfolio_actions a WHERE a.cycle_id=c.id)`;

type Action = Record<string, unknown>;
type Cycle = { status: unknown; reason: unknown; mode: unknown; blocks?: unknown; actions: Action[] };
const fillStates = new Set(["settled", "partially_filled", "filled"]);
const problems = new Set(["failed", "error", "unknown", "interrupted", "uncertain", "check_required", "rejected", "expired", "blocked"]);
const riskReasons = new Set(["portfolio_quote", "portfolio_price_changed", "price_changed",
	"portfolio_entry_budget", "portfolio_entry_blocked", "risk_budget_exceeded", "final_exposure_limit"]);
const positive = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n) && n > 0;

function readReceipt(action?: Action): Record<string, unknown> | null {
	try {
		const r = typeof action?.receipt === "string" ? JSON.parse(action.receipt) : action?.receipt;
		return r && typeof r === "object" && !Array.isArray(r) ? r : null;
	} catch { return null; }
}

function readRejection(r: Record<string, unknown> | null): QuoteRejection | null {
	// Reject mixed receipts (order id, dispatch intent, fill, etc.) and never
	// infer submission state from a release, reason code or missing receipt.
	if (!r || Object.keys(r).length !== 1) return null;
	const q = r.quoteRejection as QuoteRejection | undefined;
	if (!q || Object.keys(q).length !== 9 || q.stage !== "before_submission" ||
		!((q.side === "long" && q.bookSide === "ask") || (q.side === "short" && q.bookSide === "bid")) ||
		![q.low, q.high, q.snapshotPrice, q.price].every(positive) ||
		!(q.low <= q.snapshotPrice && q.snapshotPrice <= q.high && (q.price < q.low || q.price > q.high)) ||
		!Number.isSafeInteger(q.receivedAt) || !Number.isSafeInteger(q.blockedAt) ||
		q.receivedAt <= 0 || q.blockedAt < q.receivedAt || q.blockedAt > 8.64e15) return null;
	const {stage, side, bookSide, price, receivedAt, blockedAt, snapshotPrice, low, high} = q;
	return {stage, side, bookSide, price, receivedAt, blockedAt, snapshotPrice, low, high};
}

// A resting order can already have a partial fill. A confirmed opening can
// also require attention. The flags drive both counts and filters.
export function auditCycle(c: Cycle, seen = new Set<string>()) {
	const entries = c.actions.filter(a => a.action === "select");
	const entry = entries[0], r = readReceipt(entry);
	const status = String(c.status), reason = String(c.reason);
	const released = status === "released" && entry?.status === "released";
	const reservationReleased = released && !!entry.intent_id;
	const pending = status === "resting" && entry?.status === "resting" && !!r?.orderId;
	const closed = released && reason === "closed_after_fill";
	const uid = typeof r?.uid === "string" ? r.uid.trim() : "";
	const receiptUncertain = ["receipt_pending","pending_reconciliation","open_execution_uncertain","interrupted"].includes(reason) ||
		["uncertain","check_required","reconciling","unknown","failed","pending"].includes(String(r?.state)) ||
		["receipt_pending","pending_reconciliation","open_execution_uncertain"].includes(String(r?.reasonCode));
	const unfilled = !receiptUncertain && released && reason === "unfilled" && !!r?.orderId && r.quantity === 0;
	const confirmed = !receiptUncertain && c.mode === "execute" && entries.length === 1 && entry.status === status &&
		(fillStates.has(status) || closed || pending) && !!uid && positive(r?.quantity);
	const duplicate = confirmed && seen.has(uid);
	const filled = confirmed && !duplicate;
	if (filled) seen.add(uid);
	const risk = riskReasons.has(reason) && (released ||
		((status === "rejected" || status === "blocked") && entry?.receipt == null));
	const quoteRejection = reservationReleased && reason === "portfolio_quote" && c.mode === "execute"
		? readRejection(r) : null;
	const issue = duplicate || entries.length > 1 || closed || receiptUncertain ||
		(fillStates.has(status) && !entry && !c.actions.some(a => fillStates.has(String(a.status)))) ||
		(Array.isArray(c.blocks) && c.blocks.some(b => ["daily_loss_unknown","inventory_mismatch","unverified_order","account_halt","unverified_position"].includes(b))) ||
		(problems.has(status) && !risk) ||
		c.actions.some(a => problems.has(String(a.status)) && !(risk && a === entry && a.status === "rejected")) ||
		(!!entry && entry.status !== status && !["shadow","reviewed"].includes(status)) ||
		(!!entry && fillStates.has(String(entry.status)) && !confirmed) ||
		(status === "resting" && (!pending || (r?.quantity !== 0 && !confirmed))) ||
		(status === "released" && !unfilled && !(risk && (entry?.receipt == null || quoteRejection)));
	const blocked = risk && !issue;
	const inactive = !issue && !filled && !pending && !blocked &&
		(status === "shadow" || (status === "reviewed" &&
			!c.actions.some(a => fillStates.has(String(a.status)))));
	const group = issue ? "issue" : blocked ? "blocked" : pending ? "pending" :
		filled ? "filled" : inactive ? "inactive" : "other";
	return {
		audit: { group, filled, pending, issue, blocked, inactive, duplicate, reservationReleased,
			quoteRejection: blocked ? quoteRejection : null, unfilled },
		receipt: r,
	};
}

export function auditWindow<T extends Cycle>(cycles: T[]) {
	const seen = new Set<string>();
	return cycles.map(c => ({ ...c, audit: auditCycle(c, seen).audit }));
}

// A logs page or deep link may only contain the older copy of a receipt.
// Compare it against the same bounded window as the workbench, not the page.
export async function auditPage<T extends {id: unknown}>(db: Pick<Client,"execute">, environment:string, page:T[]) {
	if (!page.length) return [];
	const {rows} = await db.execute({
		sql: `WITH recent AS (
			SELECT id FROM ai_portfolio_cycles WHERE environment=? ORDER BY as_of DESC,id DESC LIMIT ?
		)
		SELECT c.id,c.status,c.mode,c.reason,json_extract(c.snapshot,'$.blocks') blocks,${auditActionsSql} actions
		FROM ai_portfolio_cycles c
		WHERE c.environment=? AND c.id IN (SELECT id FROM recent UNION SELECT value FROM json_each(?))
		ORDER BY c.as_of DESC,c.id DESC`,
		args:[environment,portfolioWindow,environment,JSON.stringify(page.map(c=>c.id))],
	});
	const seen = new Set<string>();
	const audits = new Map<unknown, ReturnType<typeof auditCycle>["audit"]>();
	for (const r of rows) {
		const {audit} = auditCycle({mode:r.mode,status:r.status,reason:r.reason,
			blocks:JSON.parse(String(r.blocks ?? "[]")), actions:JSON.parse(String(r.actions))}, seen);
		audits.set(r.id,audit);
	}
	return page.map(c => ({...c, audit:audits.get(c.id)}));
}
