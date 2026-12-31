import type { Transaction } from "@libsql/client";
import { addDec, cmpDec, parseDecimal } from "../services/arbPaper/decimalMath";
import type { AccountIdentityKey, ArbAccountingCoverage, ArbLegIntentRecord } from "./types";
import type {
	TransportAccountStateSnapshot, TransportFill, TransportFundingBill, TransportHistory, TransportHistoryRequest,
} from "./venueAdapters";

export type LegWindow = TransportHistoryRequest & { accountKey: AccountIdentityKey };

export interface AccountingEvidence {
	windows: LegWindow[];
	verificationStartedAt: number;
	intentIds: Set<string>;
	coverage: ArbAccountingCoverage;
	fills: Map<string, { intentId: string; fill: TransportFill }>;
	bills: Map<string, TransportFundingBill>;
	snapshots: Map<string, number>;
}

export function createEvidence(windows: LegWindow[], intents: ArbLegIntentRecord[], verificationStartedAt: number): AccountingEvidence {
	return {
		windows, verificationStartedAt, intentIds: new Set(intents.map(i => i.intentId)),
		coverage: { positions: true, orders: true, fills: true, fees: true, funding: true, conflictFree: true },
		fills: new Map(), bills: new Map(), snapshots: new Map(),
	};
}

export function inWindow(time: number, scope: LegWindow): boolean {
	return Number.isSafeInteger(time) && time >= scope.sinceMs && time <= scope.throughMs;
}

export function validId(value: unknown): value is string {
	return typeof value === "string" && value.length > 0 && value.trim() === value;
}

/** A response for a different identity/window cannot even be provisionally attributed. */
export function sameScope<T>(result: TransportHistory<T>, scope: LegWindow): boolean {
	return result.exchange === scope.exchange && result.network === scope.network &&
		result.accountKey === scope.accountKey && result.contractId === scope.contractId &&
		result.sinceMs === scope.sinceMs && result.throughMs === scope.throughMs && Array.isArray(result.records);
}

export function matchHistoryFill(intents: ArbLegIntentRecord[], scope: LegWindow, f: TransportFill) {
	if (!validId(f.exchangeFillId) || !validId(f.exchangeOrderId) || !inWindow(f.fillTimeMs, scope) ||
		(f.contractId != null && f.contractId !== scope.contractId) ||
		parseDecimal(f.fillBaseQty).value <= 0n || parseDecimal(f.fillPrice).value <= 0n) return null;
	const matches = intents.filter(i => i.exchange === scope.exchange && i.network === scope.network &&
		i.accountIdentityKey === scope.accountKey && i.contractId === scope.contractId && i.side === f.side &&
		(i.exchangeOrderId === f.exchangeOrderId || i.clientOrderId === f.clientOrderId) &&
		(!i.exchangeOrderId || i.exchangeOrderId === f.exchangeOrderId) &&
		(f.clientOrderId == null || i.clientOrderId === f.clientOrderId));
	return matches.length === 1 ? matches[0] : null;
}

export function checkSnapshot(evidence: AccountingEvidence, scope: LegWindow, snap: TransportAccountStateSnapshot) {
	if (snap.exchange !== scope.exchange || snap.network !== scope.network || snap.accountKey !== scope.accountKey ||
		!Number.isSafeInteger(snap.observedAt) || snap.observedAt < evidence.verificationStartedAt) return;
	evidence.snapshots.set(scope.exchange, snap.observedAt);
	// Inspect both sides including duplicates. A zero LONG must not hide a nonzero SHORT.
	evidence.coverage.positions &&= Array.isArray(snap.positions) && snap.positions.every(p =>
		validId(p.contractId) && (p.contractId !== scope.contractId || parseDecimal(p.baseQty).value === 0n));
	evidence.coverage.orders &&= Array.isArray(snap.openOrderIds) && !snap.openOrderIds.length &&
		Array.isArray(snap.openConditionalOrderIds) && !snap.openConditionalOrderIds.length;
}

/** Check the final ledger inside the same write transaction that frees the active slot.
 * Reconciliation can run alongside private fills, late bills and new reduce intents. */
export async function verifyEvidence(
	tx: Transaction, evidence: AccountingEvidence, intents: ArbLegIntentRecord[], positionId: string, now: number, maxAgeMs: number,
): Promise<ArbAccountingCoverage> {
	const { coverage, windows, fills, bills, snapshots, intentIds } = evidence;
	for (const scope of windows) {
		const ts = snapshots.get(scope.exchange);
		if (ts == null || ts > now || now - ts > maxAgeMs || now - evidence.verificationStartedAt > maxAgeMs) {
			coverage.positions = coverage.orders = false;
		}
	}
	if (intents.length !== intentIds.size || intents.some(i => !intentIds.has(i.intentId))) coverage.fills = false;
	const ledger = await tx.execute({
		sql: "SELECT * FROM arb_leg_fills WHERE position_id=?", args: [positionId],
	});
	if (fills.size !== ledger.rows.length) coverage.fills = false;
	const totals = new Map<string, { qty: ReturnType<typeof parseDecimal>; fee: number }>();
	for (const row of ledger.rows) {
		const item = fills.get(`${row.exchange}:${row.exchange_fill_id}`);
		const scope = windows.find(w => w.exchange === row.exchange);
		if (!item || !scope || scope.network !== row.network || scope.accountKey !== row.account_key ||
			scope.contractId !== row.contract_id || item.intentId !== row.intent_id ||
			item.fill.side !== row.side || (row.exchange_order_id != null && item.fill.exchangeOrderId !== row.exchange_order_id) ||
			!inWindow(Number(row.fill_time_ms), scope) || cmpDec(parseDecimal(item.fill.fillBaseQty), parseDecimal(String(row.fill_base_qty))) ||
			cmpDec(parseDecimal(item.fill.fillPrice), parseDecimal(String(row.fill_price)))) {
			coverage.fills = false;
			continue;
		}
		if (item.fill.feeUsdt !== Number(row.fee_usdt)) coverage.fees = false;
		const total = totals.get(item.intentId) ?? { qty: parseDecimal(0), fee: 0 };
		total.qty = addDec(total.qty, parseDecimal(item.fill.fillBaseQty));
		total.fee += item.fill.feeUsdt;
		totals.set(item.intentId, total);
	}
	for (const i of intents) {
		const total = totals.get(i.intentId);
		const filled = parseDecimal(i.filledBaseQty);
		if (cmpDec(total?.qty ?? parseDecimal(0), filled) || cmpDec(filled, parseDecimal(i.requestedBaseQty)) > 0 ||
			!["FILLED", "CANCELLED_VERIFIED", "REJECTED_EXPLICIT"].includes(i.status) ||
			(i.status === "FILLED" && !total) || (i.status === "REJECTED_EXPLICIT" && total)) coverage.fills = false;
		if (Number((total?.fee ?? 0).toFixed(6)) !== Number(i.feeUsdt.toFixed(6))) coverage.fees = false;
	}
	coverage.fees &&= coverage.fills;
	const actual = await tx.execute({
		sql: "SELECT * FROM arb_funding_ledger WHERE position_id=? AND entry_kind='actual_bill'", args: [positionId],
	});
	if (bills.size !== actual.rows.length) coverage.funding = false;
	for (const row of actual.rows) {
		const bill = bills.get(`${row.exchange}:${row.external_bill_id}`);
		const scope = windows.find(w => w.exchange === row.exchange);
		if (!bill || !scope || scope.network !== row.network || scope.accountKey !== row.account_key ||
			scope.contractId !== row.contract_id || bill.amountUsdt !== Number(row.amount_usdt) ||
			bill.fundingTimeMs !== Number(row.funding_time_ms)) coverage.funding = false;
	}
	return coverage;
}
