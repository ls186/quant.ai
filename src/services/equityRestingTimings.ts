import type { TokenizedStockRestingOrder } from "./tokenizedStockContractTradingService";

type Leg = Pick<TokenizedStockRestingOrder, "id" | "environment" | "executionMode" | "side" | "updatedAt">;
type Timing = {
	environment: string;
	source: "stream" | "poll" | "cancel";
	firstFillAt: number | null;
	lastFillAt: number | null;
	lookupAt: number;
	receiptAt: number;
	writeAt: number;
	committedAt: number;
	stopAt: number | null;
	takeProfitRequested: boolean;
	takeProfitAt: number | null;
};

// Unknown exchange times and clock skew must not become zero-latency samples.
function elapsed(from: number | null, to: number | null) {
	return from !== null && to !== null && to >= from ? to - from : null;
}

/** Bounded, process-local observations only. No database reads or trading callbacks. */
class EquityRestingTimings {
	private readonly fills = new Map<string, Timing>();
	private readonly pairs: { first: string; second: string; environment: string; ackGapMs: number }[] = [];

	pair(first: Leg, second: Leg) {
		if (first.executionMode === "dry_run" || first.executionMode !== second.executionMode ||
			first.environment !== second.environment || first.side === second.side || first.id === second.id) return;
		const ackGapMs = elapsed(Date.parse(first.updatedAt), Date.parse(second.updatedAt));
		if (ackGapMs === null) return;
		this.pairs.push({ first: first.id, second: second.id, environment: first.environment, ackGapMs });
		if (this.pairs.length > 8) this.pairs.shift();
	}

	record(id: string, timing: Timing) {
		this.fills.delete(id);
		this.fills.set(id, timing);
		if (this.fills.size > 32) this.fills.delete(this.fills.keys().next().value!);
	}

	snapshot(environment: string) {
		const fills = [...this.fills.values()].filter(t => t.environment === environment).slice(-16).map(t => ({
			source: t.source,
			committedAt: t.committedAt,
			fillToCheckMs: elapsed(t.lastFillAt, t.lookupAt),
			orderLookupMs: elapsed(t.lookupAt, t.receiptAt),
			tradeReadMs: elapsed(t.receiptAt, t.writeAt),
			ledgerWriteMs: elapsed(t.writeAt, t.committedAt),
			stopVerifiedMs: elapsed(t.committedAt, t.stopAt),
			fillToStopMs: elapsed(t.firstFillAt, t.stopAt),
			takeProfitRequested: t.takeProfitRequested,
			fillToTakeProfitMs: elapsed(t.firstFillAt, t.takeProfitAt),
		}));
		const pairs = this.pairs.filter(p => p.environment === environment).map(p => {
			const a = this.fills.get(p.first), b = this.fills.get(p.second);
			const firstFillGapMs = a?.environment === environment && b?.environment === environment &&
				a.firstFillAt !== null && b.firstFillAt !== null ? Math.abs(a.firstFillAt - b.firstFillAt) : null;
			return { ackGapMs: p.ackGapMs, firstFillGapMs };
		});
		return { fills, pairs };
	}
}

export const equityRestingTimings = new EquityRestingTimings();
