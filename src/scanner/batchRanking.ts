import type { BridgeEvidence } from "./portfolioSignals";
export const signalLifetime = 90_000;
// Both the production bridge and read-only comparisons use the same ordering,
// freshness and direction-conflict rules. A conflict excludes the entire symbol.
export function rankSignalBatch<T>(items: T[], evidence: (item: T) => BridgeEvidence, now: number) {
	const fresh = items.filter((item) => {
		const age = now - evidence(item).timestamp;
		return age >= 0 && age < signalLifetime;
	});
	const directions = new Map<string, Set<string>>();
	for (const item of fresh) {
		const { symbol, side } = evidence(item);
		if (!directions.has(symbol)) directions.set(symbol, new Set());
		directions.get(symbol)!.add(side);
	}
	const rank = (e: BridgeEvidence) => ["S", "A", "B", "C"].indexOf(e.grade);
	fresh.sort((a, b) => {
		const x = evidence(a),
			y = evidence(b);
		return rank(x) - rank(y) || y.score - x.score || y.timestamp - x.timestamp;
	});
	return fresh
		.filter((item) => {
			const { symbol } = evidence(item);
			return directions.get(symbol)?.size === 1 && directions.delete(symbol);
		})
		.slice(0, 5);
}
