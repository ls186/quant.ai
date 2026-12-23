import { classifyTokenizedStockSession, isUsEquityOrbEntryWindow } from "./tokenizedStockContractSession";
// One budget from snapshot through all entry attempts, including reviews, exits and adapter queues.
export const EQUITY_ENTRY_TTL_MS = 60_000;
export const EQUITY_QUOTE_TTL_MS = 15_000;
export const EQUITY_MAX_CLOCK_SKEW_MS = 2_000;
const BAR_MS = 900_000;

export type EquityEntryWindow = {
	asOf: number;
	strategy?: string;
	barClose?: number;
	// Used only for historical dry runs. Exchange orders always use wall time.
	simulationStartedAt?: number;
	onChecked?: (elapsedMs: number, reason: string | null) => void;
};

export function equityEntryBlock(window: EquityEntryWindow, now: number): string | null {
	const { asOf, strategy, barClose } = window;
	if (!Number.isFinite(now) || !Number.isFinite(asOf) || now < asOf) return "equity_clock_invalid";
	if (now - asOf >= EQUITY_ENTRY_TTL_MS) return "equity_signal_expired";
	const session = classifyTokenizedStockSession(new Date(now));
	if (classifyTokenizedStockSession(new Date(asOf)).session !== session.session) return "equity_session_changed";
	if (strategy === "orb_30m_regular" && !isUsEquityOrbEntryWindow(session)) return "equity_orb_window_closed";
	const sourcePeriod =
		strategy === "xsec_momentum" || strategy === "ibs_rsi2_daily"
			? 86_400_000
			: strategy === "midterm_4h_trend" || strategy === "crypto_proxy_zscore"
				? 3_600_000
				: BAR_MS;
	if (barClose !== undefined && (!Number.isFinite(barClose) || barClose > asOf || now - barClose >= sourcePeriod))
		return "equity_source_bar_stale";
	if (Math.floor(now / BAR_MS) !== Math.floor(asOf / BAR_MS)) return "equity_bar_changed";
	return null;
}

export function checkEquityEntry(
	window: EquityEntryWindow | undefined,
	dryRun: boolean,
	quoteStartedAt?: number,
	exchangeTimestamp?: number | null,
) {
	const wall = Date.now();
	const now =
		dryRun && window?.simulationStartedAt !== undefined ? window.asOf + (wall - window.simulationStartedAt) : wall;
	// Binance exposes the book update time. Include both network delay and a stale upstream book.
	const requireBook = !dryRun && window !== undefined && quoteStartedAt !== undefined;
	const staleBook =
		!dryRun &&
		(requireBook || exchangeTimestamp !== undefined) &&
		(exchangeTimestamp == null ||
			!Number.isSafeInteger(exchangeTimestamp) ||
			exchangeTimestamp - wall > EQUITY_MAX_CLOCK_SKEW_MS ||
			wall - exchangeTimestamp >= EQUITY_QUOTE_TTL_MS);
	const staleQuote =
		staleBook ||
		(quoteStartedAt !== undefined &&
			(!Number.isFinite(quoteStartedAt) || wall < quoteStartedAt || wall - quoteStartedAt >= EQUITY_QUOTE_TTL_MS));
	const reason = (window && equityEntryBlock(window, now)) || (staleQuote ? "equity_quote_stale" : null);
	window?.onChecked?.(now - window.asOf, reason);
	return reason;
}
