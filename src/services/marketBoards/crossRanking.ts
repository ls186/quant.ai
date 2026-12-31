import { isDiscoveryStable } from "../../scanner/dataAcquisition/discoveryRanking";
import { evaluateDirectedPair, legQuote, rankingExpiresAt } from "./crossPairs";
import { directedComparator, evaluateCuratedCrossCandidate } from "./curatedEngine";
import { evaluateFormulaOnUniverse, extractCrossRowFormulaValues, type FormulaEvaluationResult } from "./formulaEngine";
import type { CrossBoardCategory, CrossExchangeArbRow, MarketBoardExchange, MarketBoardQuery, MarketBoardRow } from "./types";
import { prepareCrossSelection } from "./selectionStore";

type DirectedRow = CrossExchangeArbRow & { candidateKey: string };
type AlternateSelection = ReturnType<typeof prepareCrossSelection>;
const selectionCache = new WeakMap<CrossExchangeArbRow, AlternateSelection>();

// Only ranking rows built from a specific public source revision can be shared.
// Explicit selections with user-supplied instrument references are always rehashed.
export function rankedSelection(row: CrossExchangeArbRow, board: CrossBoardCategory) {
	const hit = selectionCache.get(row);
	if (hit?.summary.board === board) return hit;
	const receipt = prepareCrossSelection(row, board);
	selectionCache.set(row, receipt);
	return receipt;
}

export type CrossQuery = MarketBoardQuery & { scope: "cross"; board: CrossBoardCategory; viewMode: "raw" | "curated" };
export type PublicRows = Record<MarketBoardExchange, MarketBoardRow[]>;
export type CrossRanking = FormulaEvaluationResult<CrossExchangeArbRow> & {
	totalRows: number;
	alternates?: Map<string, AlternateSelection>;
};

/** Only valid within a single immutable, unexpired universe. Query metadata and ages
 * are always sent anew. The ranking and every visible direction must match. */
export function canReuseRanking(previous: CrossRanking, next: CrossRanking) {
	if (!next.ranked.length || previous.ranked.length !== next.ranked.length) return false;
	return next.ranked.every((item, i) => {
		const before = previous.ranked[i];
		const a = before.row.curated?.alternateDirections;
		const b = item.row.curated?.alternateDirections;
		return before.candidateKey === item.candidateKey && before.score === item.score &&
			before.excludedReason === item.excludedReason && a && b && a.length === b.length &&
			a.every((v, j) => v.candidateKey === b[j].candidateKey);
	});
}

export type RankingFrame = {
	id: number;
	result?: CrossRanking;
	expiresAt: number;
	reuse?: { id: number; ages: Array<[number, number | null]> };
	error?: { code?: string; message?: string };
};

export function sortCrossExchangeRows(
	rows: CrossExchangeArbRow[],
	board: "cross_arb" | "cross_spread",
	sortBy?: string,
	sortDir?: "asc" | "desc",
): CrossExchangeArbRow[] {
	const list = [...rows];
	const dir = sortDir === "asc" ? 1 : -1;
	const field = sortBy || (board === "cross_spread" ? "maxPriceSpreadBps" : "annualizedSpreadPct");

	const sortValue = (r: CrossExchangeArbRow): number | null => {
		switch (field) {
			case "annualizedSpreadPct":
				return r.annualizedSpreadPct;
			case "dailyFundingSpreadPct":
				return r.dailyFundingSpreadPct;
			case "arbScore":
				return r.arbScore;
			case "breakEvenDays":
				return r.breakEvenDays;
			case "maxPriceSpreadBps":
				return r.maxPriceSpreadBps;
			case "entryPriceSpreadBps":
				return r.entryPriceSpreadBps;
			case "minLegVolume24h":
				return r.minLegVolume24h;
			default:
				return r.annualizedSpreadPct;
		}
	};

	list.sort((a, b) => {
		const va = sortValue(a);
		const vb = sortValue(b);
		if (va === null || vb === null) return va === vb ? 0 : va === null ? 1 : -1;
		if (va !== vb) return (va - vb) * dir;
		return b.minLegVolume24h - a.minLegVolume24h || a.symbol.localeCompare(b.symbol);
	});
	return list;
}

export function rankCrossField(baseRows: CrossExchangeArbRow[], effectiveQuery: CrossQuery): CrossRanking {
	const arbBoard = effectiveQuery.board;
	const ordered = effectiveQuery.viewMode === "curated"
		? (effectiveQuery.sortBy && effectiveQuery.sortBy !== "arbScore"
			? sortCrossExchangeRows(baseRows, arbBoard, effectiveQuery.sortBy, effectiveQuery.sortDir)
			: baseRows)
		: sortCrossExchangeRows(baseRows, arbBoard, effectiveQuery.sortBy, effectiveQuery.sortDir);

	const scoreField = effectiveQuery.sortBy || (arbBoard === "cross_spread" ? "maxPriceSpreadBps" : "arbScore");
	let available = 0;
	return {
		ranked: ordered.map((r) => {
			const vals = extractCrossRowFormulaValues(r);
			if (vals[scoreField] != null) available++;
			return {
				row: r,
				symbol: r.symbol,
				candidateKey: `${r.symbol}:${r.longExchange}->${r.shortExchange}`,
				score: vals[scoreField] ?? r.arbScore ?? null,
				excludedReason: null,
			};
		}),
		matchedCount: ordered.length,
		totalRows: ordered.length,
		totalCandidates: ordered.length,
		excludedBreakdown: {} as Record<string, number>,
		fieldCoverage: {
			[scoreField]: {
				available,
				total: ordered.length,
				coveragePct: ordered.length ? Number((available / ordered.length * 100).toFixed(1)) : 0,
			},
		},
		ruleSummary: effectiveQuery.viewMode === "curated" && !effectiveQuery.sortBy
			? `精选质量档排序（${arbBoard}）`
			: `字段排序：${scoreField}（${effectiveQuery.sortDir === "asc" ? "升序" : "降序"}）`,
		astStats: undefined,
	};
}


// These groups live only in the ranking worker. Account, user, watchlist and
// query filters never enter the shared price/fee scenario computations.
export function buildDirectedUniverse(sources: PublicRows, query: CrossQuery, now: number) {
	const instruments = new Map<string, Map<MarketBoardExchange, MarketBoardRow>>();
	for (const venue of Object.keys(sources) as MarketBoardExchange[]) {
		for (const row of sources[venue]) {
			if (row.assetClass !== "crypto_perp" || row.exchange !== venue) continue;
			const byVenue = instruments.get(row.symbol) ?? new Map();
			byVenue.set(venue, row);
			instruments.set(row.symbol, byVenue);
		}
	}
	const compare = directedComparator(query.board);
	const groups: DirectedRow[][] = [];
	// An isolated or skewed quote cannot change any direction as it ages.
	// Include every eligible leg before filtering, including off-screen alternatives.
	const participating = new Set<MarketBoardRow>();
	for (const [symbol, legs] of instruments) {
		if (legs.size < 2) continue;
		const venues: CrossExchangeArbRow["venues"] = {};
		for (const row of legs.values()) venues[row.exchange] = legQuote(row);
		const pairs: DirectedRow[] = [];
		for (const long of legs.values()) {
			for (const short of legs.values()) {
				if (long === short) continue;
				const pair = evaluateDirectedPair(long, short, query.board === "cross_spread", now, venues);
				if (!pair) continue;
				participating.add(long);
				participating.add(short);
				const candidateKey = `cross:${symbol}:${long.exchange}->${short.exchange}:${query.board}`;
				if (query.viewMode === "curated") {
					pair.curated = evaluateCuratedCrossCandidate(pair, long, short, query.board, now);
				}
				pairs.push(Object.assign(pair, { candidateKey }));
			}
		}
		if (pairs.length) groups.push(pairs.sort(compare));
	}
	return { groups, evaluatedAt: now, expiresAt: rankingExpiresAt([...participating], now) };
}

export type DirectedUniverse = ReturnType<typeof buildDirectedUniverse>;

export function selectDirectedUniverse(universe: DirectedUniverse, query: CrossQuery, now: number): CrossRanking {
	const filter = query.query?.trim().toUpperCase();
	const groups = new Map<string, DirectedRow[]>();
	const primary: CrossExchangeArbRow[] = [];
	for (const group of universe.groups) {
		const symbol = group[0].symbol;
		if (filter && !symbol.includes(filter)) continue;
		if (query.excludeStablecoins !== false && isDiscoveryStable(symbol)) continue;
		const matches = group.filter(pair => {
			if (pair.minLegVolume24h < (query.minVolume24h ?? 0)) return false;
			if (query.onlyPositiveArb && (pair.dailyFundingSpreadPct ?? 0) <= 0) return false;
			const max = query.maxSpreadBps;
			return !max || max <= 0 || ((pair.venues[pair.longExchange]?.spreadBps ?? Number.POSITIVE_INFINITY) <= max &&
				(pair.venues[pair.shortExchange]?.spreadBps ?? Number.POSITIVE_INFINITY) <= max);
		});
		if (!matches.length) continue;
		groups.set(symbol, matches);
		primary.push(matches[0]);
	}

	let result: CrossRanking;
	if (query.formulaMode === "expression" || query.formulaMode === "weighted_template") {
		// Compare eligible directions before reducing to one result per symbol.
		// A high score can never promote a failed hard gate over a qualified leg.
		const inputs = Array.from(groups.values()).flatMap(rows => rows
			.filter(row => row.curated?.tier === rows[0].curated?.tier)
			.map(row => ({ row, symbol: row.symbol, candidateKey: row.candidateKey, values: extractCrossRowFormulaValues(row) })));
		const scored = evaluateFormulaOnUniverse(inputs, "cross", { ...query, formulaMode: query.formulaMode });
		const seen = new Set<string>();
		const ranked = scored.ranked.filter(item => {
			if (seen.has(item.symbol)) return false;
			seen.add(item.symbol);
			return true;
		});
		result = { ...scored, ranked, totalCandidates: groups.size,
			matchedCount: ranked.filter(item => item.score !== null).length, totalRows: ranked.length };
	} else {
		result = rankCrossField(primary.sort(directedComparator(query.board)), query);
	}
	const limit = Math.max(5, Math.min(100, Math.floor(Number(query.limit ?? 30) || 30)));
	result.ranked = result.ranked.slice(0, limit);
	const alternates = new Map<string, AlternateSelection>();
	for (const item of result.ranked) {
		const row = item.row;
		if (!row.curated) continue;
		const elapsed = Math.max(0, now - universe.evaluatedAt);
		const matches = groups.get(row.symbol);
		if (!matches) throw new Error("missing_direction_group");
		const other = matches.filter(alt => alt !== row);
		const alternateDirections = other.map(alt => {
			if (!alt.curated) throw new Error("missing_curated_direction");
			alternates.set(alt.candidateKey, rankedSelection(alt, query.board));
			return {
				candidateKey: alt.candidateKey, longExchange: alt.longExchange, shortExchange: alt.shortExchange,
				tier: alt.curated.tier, entryPriceSpreadBps: alt.entryPriceSpreadBps,
				dailyFundingSpreadPct: alt.dailyFundingSpreadPct, annualizedSpreadPct: alt.annualizedSpreadPct,
				nextWindowFundingBps: alt.curated.nextWindowFundingBps ?? null,
				minLegVolume24h: alt.minLegVolume24h, gateFailures: alt.curated.gateFailures,
			};
		});
		item.row = { ...row, curated: { ...row.curated, quoteAgeMs: Math.max(0, now - row.observedAt),
			fundingAgeMs: row.curated.fundingAgeMs == null ? null : row.curated.fundingAgeMs + elapsed, alternateDirections } };
	}
	result.alternates = alternates;
	return result;
}
