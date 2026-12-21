import {
	barMs,
	scoreTrend,
	selectTrend,
	type TrendSample,
} from "../marketDiscovery/trendUniverse";
import {
	runMidTerm4hSimulation,
	type OhlcvBar,
	type QuantLabBacktestConfig,
} from "./quantLabBacktester";

export type HistoricalScope = {
	observedAt: number;
	allowed: readonly string[];
	// Exact archived observations are preferred. With no samples use only prior complete bars.
	samples?: readonly TrendSample[];
};
export function compareTrendUniverses(
	config: QuantLabBacktestConfig,
	bars: Map<string, OhlcvBar[]>,
	start: number,
	end: number,
	history: ReadonlyMap<number, HistoricalScope>,
	fixed: readonly string[],
	funding: Parameters<typeof runMidTerm4hSimulation>[5] = new Map(),
) {
	if (config.strategy === "range_reversion_15m_gtx") throw Error("4h_only");
	const views = new Map<number, Set<string>>(),
		baseline = new Map<number, Set<string>>();
	const source = new Map(
		[...bars].map(([s, rows]) => [s, new Map(rows.map((r) => [r.t, r]))]),
	);
	let previous: string[] = [],
		missing = 0,
		approximated = 0;
	for (let t = Math.ceil(start / barMs) * barMs; t <= end; t += barMs) {
		const scope = history.get(t);
		if (!scope || scope.observedAt > t || scope.observedAt < t - barMs) {
			missing++;
			previous = [];
			continue;
		}
		const allowed = new Set(
			scope.allowed.filter((s) => s !== "BTC" && config.symbols.includes(s)),
		);
		baseline.set(t, new Set(fixed.filter((s) => allowed.has(s))));
		const samples = (scope.samples ?? []).filter(
			(r) => allowed.has(r.symbol) && r.receivedAt <= scope.observedAt,
		);
		if (!scope.samples) {
			approximated++;
			for (const symbol of allowed) {
				const series = source.get(symbol);
				if (!series) continue;
				const raw: OhlcvBar[] = [];
				// Last full bar known during the pre-close preparation window ends at t - 4h.
				for (let open = t - 202 * barMs; open < t - barMs; open += barMs) {
					const part = [0, 1, 2, 3].map((i) => series.get(open + i * 3600000)!);
					if (!part.every(Boolean)) break;
					raw.push({
						t: open,
						o: part[0].o,
						c: part[3].c,
						h: Math.max(...part.map((r) => r.h)),
						l: Math.min(...part.map((r) => r.l)),
						v: part.reduce((n, r) => n + r.v, 0),
					});
				}
				try {
					samples.push(scoreTrend(symbol, raw, t - 1));
				} catch {
					continue;
				}
			}
		}
		previous = selectTrend(samples, t, previous).map((r) => r.symbol);
		views.set(t, new Set(previous));
	}
	const run = (pool: Map<number, Set<string>>) =>
		runMidTerm4hSimulation(
			config,
			bars,
			start,
			end,
			{ cachedSymbols: bars.size, fetchedSymbols: 0, startedAt: Date.now() },
			funding,
			(t) => pool.get(t) ?? new Set(),
		);
	return {
		fixed: run(baseline),
		dynamic: run(views),
		missing,
		approximated,
		views,
	};
}
