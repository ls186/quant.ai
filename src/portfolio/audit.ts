import type { Client } from "@libsql/client";
import type { QuoteRejection } from "./executionDiagnostics";
import { readBudgetRejection } from "./budgetRejection";

export const portfolioWindow = 50;

// Read only the action fields needed for the audit projection. Keep cycles
// one-to-one even if an imported ledger has multiple select actions.
export const auditActionsSql = `(SELECT json_group_array(json_object(
	'action',a.action,'status',a.status,'intent_id',a.intent_id,'target',a.target,
	'decision',CASE WHEN a.action='select' THEN a.decision END,
	'receipt',CASE WHEN a.action='select' THEN a.receipt END))
	FROM ai_portfolio_actions a WHERE a.cycle_id=c.id)`;

type Action = Record<string, unknown>;
type Cycle = {
	status: unknown; reason: unknown; mode: unknown; blocks?: unknown; actions: Action[];
	id?: unknown; plan?: unknown; candidates?: unknown;
};
type Authorization = {
	symbol: string; side: "long" | "short"; execution: "ioc" | "gtx";
	entry: unknown; range: unknown; candidateId: string;
};
const fillStates = new Set(["settled", "partially_filled", "filled"]);
const problems = new Set(["failed", "error", "unknown", "interrupted", "uncertain", "check_required", "rejected", "expired", "blocked"]);
const riskReasons = new Set(["portfolio_quote", "portfolio_price_changed", "price_changed",
	"portfolio_entry_budget", "portfolio_entry_blocked", "risk_budget_exceeded", "final_exposure_limit"]);
const positive = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n) && n > 0;

function record(value: unknown): Record<string, unknown> | null {
	try {
		const r = typeof value === "string" ? JSON.parse(value) : value;
		return r && typeof r === "object" && !Array.isArray(r) ? r as Record<string, unknown> : null;
	} catch { return null; }
}

// The plan, action target and snapshot must identify one authorization.
// As in planner.ts, omitted execution means IOC. Never infer it from price.
function authorization(c: Cycle, entry: Action): Authorization | null {
	const plan = record(c.plan);
	if (!Array.isArray(plan?.choices) || !Array.isArray(c.candidates)) return null;
	const selected = plan.choices.filter(x => x?.action === "select");
	const choice = selected[0], id = choice?.candidateId;
	if (selected.length !== 1 || typeof id !== "string" || !id || plan.preferred !== id ||
		entry.target !== "candidate:"+id || (plan.snapshotId !== undefined && plan.snapshotId !== c.id)) return null;
	const matches = c.candidates.filter(x => x?.id === id);
	const candidate = matches[0], quote = candidate?.quote;
	const execution = choice.execution === undefined ? "ioc" : choice.execution;
	if (matches.length !== 1 || typeof quote?.symbol !== "string" || !quote.symbol.trim() ||
		!["long","short"].includes(quote.side) || !["ioc","gtx"].includes(execution) ||
		(candidate.gtxOnly && execution !== "gtx")) return null;
	const decision = record(entry.decision);
	if (entry.decision != null && !decision) return null;
	if (decision?.proposal !== undefined) {
		const copy = record(decision.proposal);
		if (copy?.action !== "select" || copy.candidateId !== id ||
			(copy.execution === undefined ? "ioc" : copy.execution) !== execution) return null;
	}
	return {symbol:quote.symbol,side:quote.side,execution,entry:quote.entry,range:candidate.range,candidateId:id};
}

type Rejection = QuoteRejection & {symbol:string};
function readRejection(r: Record<string, unknown> | null, auth: Authorization | null): Rejection | null {
	// Reject mixed receipts (order id, dispatch intent, fill, etc.) and never
	// infer submission state from a release, reason code or missing receipt.
	if (!r || Object.keys(r).length !== 1 || auth?.execution !== "ioc") return null;
	const q = r.quoteRejection as Rejection | undefined;
	if (!q || Object.keys(q).length !== 10 || q.symbol !== auth.symbol || q.side !== auth.side ||
		q.snapshotPrice !== auth.entry || !Array.isArray(auth.range) || auth.range.length !== 2 ||
		q.low !== auth.range[0] || q.high !== auth.range[1] || q.stage !== "before_submission" ||
		!((q.side === "long" && q.bookSide === "ask") || (q.side === "short" && q.bookSide === "bid")) ||
		![q.low, q.high, q.snapshotPrice, q.price].every(positive) ||
		!(q.low <= q.snapshotPrice && q.snapshotPrice <= q.high && (q.price < q.low || q.price > q.high)) ||
		!Number.isSafeInteger(q.receivedAt) || !Number.isSafeInteger(q.blockedAt) ||
		q.receivedAt <= 0 || q.blockedAt < q.receivedAt || q.blockedAt > 8.64e15) return null;
	const {stage, symbol, side, bookSide, price, receivedAt, blockedAt, snapshotPrice, low, high} = q;
	return {stage, symbol, side, bookSide, price, receivedAt, blockedAt, snapshotPrice, low, high};
}

// A resting order can already have a partial fill. A confirmed opening can
// also require attention. The flags drive both counts and filters.
export function auditCycle(c: Cycle, seen = new Set<string>()) {
	const entries = c.actions.filter(a => a.action === "select");
	const entry = entries[0], r = record(entry?.receipt);
	const auth = entry && entries.length === 1 ? authorization(c, entry) : null;
	const status = String(c.status), reason = String(c.reason);
	const released = status === "released" && entry?.status === "released";
	const reservationReleased = released && !!entry.intent_id;
	const closed = released && reason === "closed_after_fill";
	const uid = typeof r?.uid === "string" ? r.uid.trim() : "";
	const receiptUncertain = ["receipt_pending","pending_reconciliation","open_execution_uncertain","interrupted"].includes(reason) ||
		["receipt_pending","pending_reconciliation","open_execution_uncertain","interrupted"].includes(String(r?.reasonCode));
	const unfilled = !receiptUncertain && released && reason === "unfilled" && !!r?.orderId && r.quantity === 0 &&
		(r.state === undefined || ["unfilled","cancelled","expired","rejected"].includes(String(r.state)));
	const resting = status === "resting" && entry?.status === "resting";
	// Legacy standalone receipts can be evaluated without a plan, but an
	// available selection must always reconcile. A rejection needs both.
	const standalone = c.plan === undefined && c.candidates === undefined && !entry?.target;
	const method = auth?.execution ?? (standalone && resting ? "gtx" : undefined);
	// IOC and GTX projections do not always carry a state. When provided,
	// only affirmative evidence can accompany a positive opening quantity.
	const validStates = resting ? ["open","resting","partially_filled"] : ["filled","settled","partially_filled"];
	const validReasons = ["protected","closed_after_fill","partially_filled","filled","settled","portfolio_resting"];
	const uidParts = /^(.+)-(long|short)-medium_term-/.exec(uid);
	const consistent = !!r && (!!auth || standalone) && !receiptUncertain && !("quoteRejection" in r) && !("budgetRejection" in r) &&
		[r.state, r.status, r.intentState].every(v => v === undefined || (typeof v === "string" && validStates.includes(v))) &&
		[r.reasonCode, r.reason, c.reason].every(v => v == null || (typeof v === "string" && validReasons.includes(v))) &&
		(r.symbol === undefined || r.symbol === auth?.symbol) &&
		(r.side === undefined || r.side === auth?.side) &&
		(r.candidateId === undefined || r.candidateId === auth?.candidateId) &&
		(r.execution === undefined || r.execution === method) &&
		(r.bookSide === undefined || (auth && r.bookSide === (auth.side === "long" ? "ask" : "bid"))) &&
		(!uidParts || !auth || (uidParts[1] === auth.symbol && uidParts[2] === auth.side));
	const pending = resting && !!r?.orderId && method === "gtx" && consistent;
	const confirmed = consistent && c.mode === "execute" && entries.length === 1 && entry.status === status &&
		(fillStates.has(status) || closed || pending) && !!uid && positive(r?.quantity);
	const duplicate = confirmed && seen.has(uid);
	const filled = confirmed && !duplicate;
	if (filled) seen.add(uid);
	const budgetRejection = reason === "budget_changed" && c.mode === "execute" && entry?.intent_id && entry.status === status
		? readBudgetRejection(r,auth,status) : null;
	const risk = !!budgetRejection || riskReasons.has(reason) && (released ||
		((status === "rejected" || status === "blocked") && entry?.receipt == null));
	const quoteRejection = reservationReleased && reason === "portfolio_quote" && c.mode === "execute"
		? readRejection(r,auth) : null;
	const issue = duplicate || entries.length > 1 || closed || receiptUncertain ||
		(!!entry && !standalone && !auth) ||
		(fillStates.has(status) && !entry && !c.actions.some(a => fillStates.has(String(a.status)))) ||
		(Array.isArray(c.blocks) && c.blocks.some(b => ["daily_loss_unknown","inventory_mismatch","unverified_order","account_halt","unverified_position"].includes(b))) ||
		(problems.has(status) && !risk) ||
		c.actions.some(a => problems.has(String(a.status)) && !(risk && a === entry && (a.status === "rejected" || budgetRejection))) ||
		(!!entry && entry.status !== status && !["shadow","reviewed"].includes(status)) ||
		(!!entry && fillStates.has(String(entry.status)) && !confirmed) ||
		(status === "resting" && (!pending || (r?.quantity !== 0 && !confirmed))) ||
		(status === "released" && !unfilled && !(risk && (entry?.receipt == null || quoteRejection || budgetRejection)));
	const blocked = risk && !issue;
	const inactive = !issue && !filled && !pending && !blocked &&
		(status === "shadow" || (status === "reviewed" &&
			!c.actions.some(a => fillStates.has(String(a.status)))));
	const group = issue ? "issue" : blocked ? "blocked" : pending ? "pending" :
		filled ? "filled" : inactive ? "inactive" : "other";
	return {
		audit: { group, filled, pending, issue, blocked, inactive, duplicate, reservationReleased,
			quoteRejection: blocked ? quoteRejection : null, budgetRejection: blocked ? budgetRejection : null, unfilled },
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
		SELECT c.id,c.status,c.mode,c.reason,c.proposal,json_extract(c.snapshot,'$.candidates') candidates,
			json_extract(c.snapshot,'$.blocks') blocks,${auditActionsSql} actions
		FROM ai_portfolio_cycles c
		WHERE c.environment=? AND c.id IN (SELECT id FROM recent UNION SELECT value FROM json_each(?))
		ORDER BY c.as_of DESC,c.id DESC`,
		args:[environment,portfolioWindow,environment,JSON.stringify(page.map(c=>c.id))],
	});
	const seen = new Set<string>();
	const audits = new Map<unknown, ReturnType<typeof auditCycle>["audit"]>();
	for (const r of rows) {
		const {audit} = auditCycle({id:r.id,mode:r.mode,status:r.status,reason:r.reason,plan:r.proposal,candidates:JSON.parse(String(r.candidates ?? "[]")),
			blocks:JSON.parse(String(r.blocks ?? "[]")), actions:JSON.parse(String(r.actions))}, seen);
		audits.set(r.id,audit);
	}
	return page.map(c => ({...c, audit:audits.get(c.id)}));
}
