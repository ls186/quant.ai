import { quantEnvironment } from "../quant/environment";
import { TradingInstrumentUnavailableError } from "../services/orderSubmissionError";
import { createLogger } from "../utils/loggerUtils";
const log = createLogger({ name: "instrument-availability", level: "info" });
const retryMs = 5 * 60_000;
type RecordOfFailure = {
	symbol: string;
	source: "funding" | "candles";
	reason: string;
	detectedAt: number;
	retryAt: number;
};
const scopes = new Map<string, Map<string, RecordOfFailure>>();
export function policySymbol(raw: string) {
	return raw
		.trim()
		.toUpperCase()
		.replace(/(?:[-_]?USDT)(?:-SWAP)?$/, "");
}
// Only a confirmed instrument error can suspend entry. No exchange error text is persisted.
export function markUnavailable(
	scope: string,
	raw: string,
	source: RecordOfFailure["source"],
	error: unknown,
) {
	if (scope !== quantEnvironment().id) return false;
	const symbol = policySymbol(raw);
	if (!/^[A-Z0-9]{1,40}$/.test(symbol)) return false;
	const reason =
		error instanceof TradingInstrumentUnavailableError
			? "instrument_unavailable"
			: String(error instanceof Error ? error.message : error)
					.match(/\b(?:51001|CONTRACT_NOT_FOUND|CONTRACT_NO_COUNTER)\b/i)?.[0]
					.toUpperCase();
	if (!reason) return false;
	const now = Date.now();
	let rows = scopes.get(scope);
	if (!rows) {
		rows = new Map();
		scopes.set(scope, rows);
	}
	const previous = rows.get(symbol);
	if (previous && previous.retryAt > now) return true;
	const record = {
		symbol,
		source,
		reason,
		detectedAt: now,
		retryAt: now + retryMs,
	};
	rows.set(symbol, record);
	log.warn({ ...record, scope }, "合约暂不可用，暂停新增风险并等待目录复核");
	return true;
}
export function temporarilyUnavailable(base: string) {
	return scopes.get(quantEnvironment().id)?.has(base) ?? false;
}
export function temporaryRestrictions() {
	return Array.from(scopes.get(quantEnvironment().id)?.values() ?? [], (r) => ({
		...r,
	}));
}
export function needsDirectoryRecheck(scope: string, now: number) {
	for (const row of scopes.get(scope)?.values() ?? [])
		if (row.retryAt <= now) return true;
	return false;
}
// A response that was already in flight at the deadline cannot lift a restriction.
// A missing instrument remains blocked by the newly verified directory itself.
export function directoryRechecked(scope: string, startedAt: number) {
	const rows = scopes.get(scope);
	if (!rows) return;
	for (const [symbol, row] of rows)
		if (row.retryAt <= startedAt) rows.delete(symbol);
	if (!rows.size) scopes.delete(scope);
}
