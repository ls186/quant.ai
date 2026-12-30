import { randomUUID } from "node:crypto";
import type { Client } from "@libsql/client";
import { isDiscoveryStable } from "../../scanner/dataAcquisition/discoveryRanking";
import { getAllExchangeCapabilities, getExchangeCapabilities } from "../exchangeCapabilities";
import { getExchangeType } from "../exchangeClient";
import { readBoardHoldings } from "./holdings";
import {
	fetchAllVenuesBoardSnapshots,
	fetchVenueBoardSnapshot,
	getVenueHealthSnapshot,
	MAX_LEG_SKEW_MS,
	MAX_QUOTE_AGE_MS,
	MAX_FUNDING_AGE_MS,
	recent,
	type RawVenueSnapshot,
} from "./publicFeeds";
import {
	buildCuratedCrossCandidates,
	CURATED_RULE_VERSION,
	evaluateCuratedSingleRow,
	sortCuratedSingleRows,
} from "./curatedEngine";
import {
	compileFormulaExpression,
	evaluateFormulaOnUniverse,
	extractCrossRowFormulaValues,
	extractSingleRowFormulaValues,
	FormulaValidationError,
	WEIGHTED_FORMULA_TEMPLATES,
} from "./formulaEngine";
import {
	buildResolveResponse,
	normalizeBoardSymbol,
	promoteSelection,
	registerCrossRowSelection,
	registerSingleRowSelection,
} from "./selectionStore";
import type {
	BoardCategory,
	BoardRowTag,
	CrossExchangeArbRow,
	CrossVenueLegQuote,
	MarketBoardExchange,
	MarketBoardPreset,
	MarketBoardQuery,
	MarketBoardRow,
	MarketBoardScope,
	MarketBoardSnapshotResponse,
	SelectionResolveItem,
	SelectionResolveRequest,
	SelectionResolveResponse,
	SelectionSnapshotSummary,
} from "./types";

const PRESETS_CONFIG_KEY = "market_boards:presets";
const MAX_PRESETS = 20;
const VENUES: readonly MarketBoardExchange[] = ["binance", "okx", "gate"];

export const SINGLE_BOARD_CATEGORIES = new Set<string>([
	"gainers",
	"losers",
	"volume",
	"funding_high",
	"funding_low",
	"funding_abs",
	"volatility",
	"spread",
	"momentum_5m",
	"oi",
	"new_listing",
	"us_equity",
]);

export const CROSS_BOARD_CATEGORIES = new Set<string>(["cross_arb", "cross_spread"]);

export function isCrossBoard(board: string): board is "cross_arb" | "cross_spread" {
	return CROSS_BOARD_CATEGORIES.has(board);
}

export function normalizeBoardScope(raw: unknown, fallback: MarketBoardScope = getExchangeType()): MarketBoardScope {
	const v = String(raw || "").trim().toLowerCase();
	if (v === "binance" || v === "okx" || v === "gate" || v === "cross") return v;
	return fallback;
}

export function normalizeBoardCategory(raw: unknown, scope: MarketBoardScope): BoardCategory {
	const v = String(raw || "").trim().toLowerCase();
	if (scope === "cross") {
		return v === "cross_spread" ? "cross_spread" : "cross_arb";
	}
	if (SINGLE_BOARD_CATEGORIES.has(v) || isCrossBoard(v)) return v as BoardCategory;
	return "gainers";
}

function round(n: number, digits = 2): number {
	return Number(n.toFixed(digits));
}

type VenueRows = Partial<Record<MarketBoardExchange, readonly MarketBoardRow[]>>;
type CrossOptions = Pick<MarketBoardQuery, "query" | "minVolume24h" | "maxSpreadBps" | "excludeStablecoins" | "onlyPositiveArb"> & {
	board?: "cross_spread" | "cross_arb";
	heldSymbols?: ReadonlySet<string>;
};

function legQuote(r: MarketBoardRow): CrossVenueLegQuote {
	return {
		exchange: r.exchange, price: r.price, bid: r.bid, ask: r.ask, spreadBps: r.spreadBps,
		fundingRate: r.fundingRate, fundingIntervalHours: r.fundingIntervalHours,
		dailyFundingPct: r.fundingDailyPct, annualizedFundingPct: r.fundingAnnualizedPct,
		nextFundingTimeMs: r.nextFundingTimeMs, quoteVolume24h: r.quoteVolume24h,
		openInterestUsd: r.openInterestUsd, basisBps: r.basisBps,
	};
}

function priceGapBps(high: number, low: number) {
	return round((high - low) * 20_000 / (high + low));
}

/**
 * Evaluate an explicitly ordered (long -> short) cross-exchange pair WITHOUT
 * swapping venues or reversing direction. Used by selection resolution and
 * portfolio analysis so locked user selections never drift silently.
 */
export function evaluateDirectedPair(
	long: MarketBoardRow,
	short: MarketBoardRow,
	priceBoard: boolean,
	now: number,
	venues: CrossExchangeArbRow["venues"],
): CrossExchangeArbRow | null {
	if (long.exchange === short.exchange || long.symbol !== short.symbol) return null;
	if (!recent(long.observedAt, MAX_QUOTE_AGE_MS, now) || !recent(short.observedAt, MAX_QUOTE_AGE_MS, now)) return null;
	if (!recent(long.bookAt ?? long.observedAt, MAX_QUOTE_AGE_MS, now) || !recent(short.bookAt ?? short.observedAt, MAX_QUOTE_AGE_MS, now)) return null;
	const times = [long.observedAt, short.observedAt, long.bookAt ?? long.observedAt, short.bookAt ?? short.observedAt];
	if (Math.max(...times) - Math.min(...times) > MAX_LEG_SKEW_MS) return null;
	if (!Number.isFinite(long.price) || !Number.isFinite(short.price) || long.price <= 0 || short.price <= 0) return null;
	if (Math.max(long.price, short.price) > 2 * Math.min(long.price, short.price)) return null;
	if (long.bid === null || long.ask === null || short.bid === null || short.ask === null ||
		long.spreadBps === null || short.spreadBps === null ||
		long.bid <= 0 || long.ask < long.bid || short.bid <= 0 || short.ask < short.bid) return null;

	const funded = [long, short].every(r => r.fundingRate !== null && r.fundingDailyPct !== null &&
		recent(r.fundingAt ?? r.observedAt, MAX_FUNDING_AGE_MS, now) &&
		(r.nextFundingTimeMs === null || r.nextFundingTimeMs > now));
	if (!priceBoard && !funded) return null;

	const lower = long.price <= short.price ? long : short;
	const higher = lower === long ? short : long;
	const daily = funded ? round(short.fundingDailyPct! - long.fundingDailyPct!, 6) : null;
	const annual = daily === null ? null : round(daily * 365);
	const volume = Math.min(long.quoteVolume24h, short.quoteVolume24h);
	const spread = Math.max(long.spreadBps, short.spreadBps);
	const entry = priceGapBps(short.bid, long.ask);
	const cost = round(Math.max(0, 12 + (long.spreadBps + short.spreadBps) / 2 - entry));
	const days = daily !== null && daily > 0 ? round(cost / (100 * daily)) : null;
	const mismatch = funded && long.fundingIntervalHours !== short.fundingIntervalHours;
	const grade = volume >= 50_000_000 && spread <= 4 ? "A" : volume >= 10_000_000 && spread <= 12 ? "B" : "C";
	const score = annual === null ? null : round(Math.max(0, Math.min(100,
		Math.min(55, Math.max(0, annual * 0.55)) + (grade === "A" ? 22 : grade === "B" ? 12 : 2) +
		Math.max(-12, Math.min(15, entry * 0.4)) +
		(days === null ? 0 : Math.max(0, Math.min(15, (14 - days) * 1.1))) - (mismatch ? 6 : 0)
	)), 1);
	const tags: BoardRowTag[] = [];
	if (mismatch) tags.push("settlement_mismatch");
	if (spread <= 2) tags.push("tight_spread");
	return {
		board: priceBoard ? "cross_spread" : "cross_arb",
		longInstrumentRef: long.instrumentRef,
		shortInstrumentRef: short.instrumentRef,
		symbol: long.symbol,
		exchangesCount: Object.keys(venues).length,
		venues,
		longExchange: long.exchange,
		shortExchange: short.exchange,
		longFundingRate: long.fundingRate,
		shortFundingRate: short.fundingRate,
		longIntervalHours: long.fundingIntervalHours,
		shortIntervalHours: short.fundingIntervalHours,
		dailyFundingSpreadPct: daily,
		annualizedSpreadPct: annual,
		entryPriceSpreadBps: entry,
		maxPriceSpreadBps: priceGapBps(higher.price, lower.price),
		highestPriceExchange: higher.exchange,
		lowestPriceExchange: lower.exchange,
		estimatedRoundTripCostBps: cost,
		breakEvenDays: days,
		minLegVolume24h: volume,
		liquidityGrade: grade,
		settlementMismatch: mismatch,
		arbScore: score,
		tags,
		observedAt: Math.min(...times),
	};
}

function evaluatePair(
	a: MarketBoardRow, b: MarketBoardRow, priceBoard: boolean, now: number,
	venues: CrossExchangeArbRow["venues"],
): CrossExchangeArbRow | null {
	const times = [a.observedAt, b.observedAt, a.bookAt ?? a.observedAt, b.bookAt ?? b.observedAt];
	if (Math.max(...times) - Math.min(...times) > MAX_LEG_SKEW_MS) return null;
	// Do not guess a multiplier for 1000x contracts, renamed assets or forks.
	if (Math.max(a.price, b.price) > 2 * Math.min(a.price, b.price)) return null;
	const funded = [a, b].every(r => r.fundingRate !== null && r.fundingDailyPct !== null &&
		recent(r.fundingAt ?? r.observedAt, MAX_FUNDING_AGE_MS, now) &&
		(r.nextFundingTimeMs === null || r.nextFundingTimeMs > now));
	if (!priceBoard && !funded) return null;

	const lower = a.price <= b.price ? a : b;
	const long = priceBoard || a.fundingDailyPct === b.fundingDailyPct ? lower :
		a.fundingDailyPct! < b.fundingDailyPct! ? a : b;
	const short = long === a ? b : a;
	return evaluateDirectedPair(long, short, priceBoard, now, venues);
}

function buildPairs(byVenue: VenueRows, priceBoard: boolean) {
	const now = Date.now();
	const symbols = new Map<string, Map<MarketBoardExchange, MarketBoardRow>>();
	for (const ex of VENUES) {
		for (const row of byVenue[ex] ?? []) {
			if (row.exchange !== ex || row.assetClass !== "crypto_perp" ||
				!recent(row.observedAt, MAX_QUOTE_AGE_MS, now) || !recent(row.bookAt ?? row.observedAt, MAX_QUOTE_AGE_MS, now) ||
				!Number.isFinite(row.price) || row.price <= 0 || row.spreadBps === null ||
				!Number.isFinite(row.spreadBps) || row.bid === null || row.ask === null ||
				!Number.isFinite(row.bid) || !Number.isFinite(row.ask) || row.bid <= 0 || row.ask < row.bid) continue;
			const group = symbols.get(row.symbol) ?? new Map<MarketBoardExchange, MarketBoardRow>();
			group.set(ex, row);
			symbols.set(row.symbol, group);
		}
	}
	const pairs: CrossExchangeArbRow[][] = [];
	for (const group of symbols.values()) {
		if (group.size < 2) continue;
		const rows = [...group.values()];
		const venues: CrossExchangeArbRow["venues"] = {};
		for (const row of rows) venues[row.exchange] = legQuote(row);
		const candidates: CrossExchangeArbRow[] = [];
		for (let i = 0; i < rows.length; i++) {
			for (let j = i + 1; j < rows.length; j++) {
				const pair = evaluatePair(rows[i], rows[j], priceBoard, now, venues);
				if (pair) candidates.push(pair);
			}
		}
		if (candidates.length) pairs.push(candidates.sort((a, b) =>
			(priceBoard ? b.maxPriceSpreadBps - a.maxPriceSpreadBps : b.dailyFundingSpreadPct! - a.dailyFundingSpreadPct!)
			|| a.estimatedRoundTripCostBps - b.estimatedRoundTripCostBps || b.minLegVolume24h - a.minLegVolume24h));
	}
	return pairs;
}

function selectPairs(pairs: CrossExchangeArbRow[][], options: CrossOptions) {
	const q = options.query?.trim().toUpperCase();
	const results: CrossExchangeArbRow[] = [];
	for (const candidates of pairs) {
		const symbol = candidates[0].symbol;
		if (q && !symbol.includes(q)) continue;
		if (options.excludeStablecoins !== false && isDiscoveryStable(symbol)) continue;
		const row = candidates.find(r => {
			if (r.minLegVolume24h < (options.minVolume24h ?? 0)) return false;
			if (options.onlyPositiveArb && (r.dailyFundingSpreadPct ?? 0) <= 0) return false;
			const max = options.maxSpreadBps;
			return !max || max <= 0 || (r.venues[r.longExchange]!.spreadBps! <= max && r.venues[r.shortExchange]!.spreadBps! <= max);
		});
		if (row) results.push(options.heldSymbols?.has(symbol) ? { ...row, tags: [...row.tags, "held"] } : row);
	}
	return results;
}

export function buildCrossExchangeArbRows(byVenue: VenueRows, options: CrossOptions = {}) {
	return selectPairs(buildPairs(byVenue, options.board === "cross_spread"), options);
}

// Only cache immutable, normalized venue versions, never user filters or holdings.
const pairCache = new Map<string, { sources: VenueRows; pairs: CrossExchangeArbRow[][] }>();
export function sharedCrossRows(all: Record<MarketBoardExchange, RawVenueSnapshot>, options: CrossOptions) {
	const board = options.board ?? "cross_arb";
	let cached = pairCache.get(board);
	if (!cached || VENUES.some(v => cached!.sources[v] !== all[v].rows)) {
		const sources = { binance: all.binance.rows, okx: all.okx.rows, gate: all.gate.rows };
		cached = { sources, pairs: buildPairs(sources, board === "cross_spread") };
		pairCache.set(board, cached);
	}
	return selectPairs(cached.pairs, options);
}

export function sortCrossExchangeRows(
	rows: CrossExchangeArbRow[],
	board: "cross_arb" | "cross_spread",
	sortBy?: string,
	sortDir?: "asc" | "desc",
): CrossExchangeArbRow[] {
	const list = [...rows];
	const dir = sortDir === "asc" ? 1 : -1;
	const field = sortBy || (board === "cross_spread" ? "maxPriceSpreadBps" : "annualizedSpreadPct");

	const valueOf = (r: CrossExchangeArbRow): number | null => {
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
		const va = valueOf(a);
		const vb = valueOf(b);
		if (va === null || vb === null) return va === vb ? 0 : va === null ? 1 : -1;
		if (va !== vb) return (va - vb) * dir;
		return b.minLegVolume24h - a.minLegVolume24h || a.symbol.localeCompare(b.symbol);
	});
	return list;
}

export function filterAndRankSingleBoard(
	rawRows: readonly MarketBoardRow[],
	query: MarketBoardQuery,
	heldSymbols?: ReadonlySet<string>,
	opts?: { unbounded?: boolean },
): { totalMatched: number; rows: MarketBoardRow[] } {
	const q = String(query.query || "").trim().toUpperCase();
	const minVol = Math.max(0, Number(query.minVolume24h ?? 0) || 0);
	const maxSpread =
		query.maxSpreadBps !== undefined && Number.isFinite(query.maxSpreadBps) && query.maxSpreadBps > 0
			? query.maxSpreadBps
			: null;
	const excludeStables = query.excludeStablecoins !== false;

	let filtered = rawRows
		.filter((r) => {
			if (q && !r.symbol.includes(q) && !(r.sectorLabel && r.sectorLabel.toUpperCase().includes(q))) return false;
			if (excludeStables && r.assetClass === "crypto_perp" && isDiscoveryStable(r.symbol)) return false;
			if (minVol > 0 && r.quoteVolume24h < minVol) return false;
			if (maxSpread !== null && (r.spreadBps === null || r.spreadBps > maxSpread)) return false;

			switch (query.board) {
				case "momentum_5m":
					return r.priceChange5m !== null;
				case "gainers":
					return r.priceChange24h > 0;
				case "losers":
					return r.priceChange24h < 0;
				case "funding_high":
					return r.fundingRate !== null && r.fundingRate > 0;
				case "funding_low":
					return r.fundingRate !== null && r.fundingRate < 0;
				case "funding_abs":
					return r.fundingRate !== null;
				case "spread":
					return r.spreadBps !== null;
				case "volatility":
					return r.amplitude24hPct !== null;
				case "oi":
					return r.openInterestUsd !== null && r.openInterestUsd > 0;
				case "new_listing":
					return r.listedDays !== null && r.listedDays <= 90;
				default:
					return true;
			}
		})
		.map((r) => {
			if (!heldSymbols?.has(r.symbol) || r.tags.includes("held")) return r;
			return { ...r, tags: [...r.tags, "held"] as BoardRowTag[] };
		});

	const defaultSort = (): { field: string; dir: 1 | -1 } => {
		switch (query.board) {
			case "gainers":
				return { field: "priceChange24h", dir: -1 };
			case "losers":
				return { field: "priceChange24h", dir: 1 };
			case "volume":
				return { field: "quoteVolume24h", dir: -1 };
			case "funding_high":
				return { field: "fundingAnnualizedPct", dir: -1 };
			case "funding_low":
				return { field: "fundingAnnualizedPct", dir: 1 };
			case "funding_abs":
				return { field: "absFundingAnnualized", dir: -1 };
			case "volatility":
				return { field: "amplitude24hPct", dir: -1 };
			case "spread":
				return { field: "spreadBps", dir: 1 };
			case "momentum_5m":
				return { field: "absMomentum5m", dir: -1 };
			case "oi":
				return { field: "openInterestUsd", dir: -1 };
			case "new_listing":
				return { field: "listedDays", dir: 1 };
			case "us_equity":
				return { field: "quoteVolume24h", dir: -1 };
			default:
				return { field: "quoteVolume24h", dir: -1 };
		}
	};

	const def = defaultSort();
	const sortField = query.sortBy || def.field;
	const dir: 1 | -1 = query.sortDir ? (query.sortDir === "asc" ? 1 : -1) : def.dir;

	const metric = (r: MarketBoardRow): number | null => {
		switch (sortField) {
			case "price":
				return r.price;
			case "priceChange24h":
				return r.priceChange24h;
			case "priceChange1h":
				return r.priceChange1h;
			case "priceChange5m":
				return r.priceChange5m;
			case "absMomentum5m":
				return r.priceChange5m === null ? null : Math.abs(r.priceChange5m);
			case "quoteVolume24h":
				return r.quoteVolume24h;
			case "fundingRate":
				return r.fundingRate;
			case "fundingAnnualizedPct":
				return r.fundingAnnualizedPct;
			case "absFundingAnnualized":
				return r.fundingAnnualizedPct === null ? null : Math.abs(r.fundingAnnualizedPct);
			case "amplitude24hPct":
				return r.amplitude24hPct;
			case "spreadBps":
				return r.spreadBps;
			case "openInterestUsd":
				return r.openInterestUsd;
			case "listedDays":
				return r.listedDays;
			case "basisBps":
				return r.basisBps === null ? null : Math.abs(r.basisBps);
			default:
				return r.quoteVolume24h;
		}
	};

	filtered = filtered.sort((a, b) => {
		const va = metric(a);
		const vb = metric(b);
		if (va === null || vb === null) return va === vb ? 0 : va === null ? 1 : -1;
		if (va !== vb) return (va - vb) * dir;
		return b.quoteVolume24h - a.quoteVolume24h || a.symbol.localeCompare(b.symbol);
	});

	const limit = Math.max(5, Math.min(100, Math.floor(Number(query.limit ?? 30) || 30)));
	return { totalMatched: filtered.length, rows: opts?.unbounded ? filtered : filtered.slice(0, limit) };
}

type BoardContext = { db?: Pick<Client, "execute">; activeExchange?: MarketBoardExchange };
const noDb = {};
type HeldView = { at: number; task: Promise<Set<string>> };
const heldByDb = new WeakMap<object, Map<string, HeldView>>();
const pendingByDb = new WeakMap<object, Map<string, Promise<MarketBoardSnapshotResponse>>>();
const serialized = new WeakMap<MarketBoardSnapshotResponse, string>();
// A held-symbol set lives for at most one second. Reuse the exact view and
// serialized SSE payload only while both the holdings and every feed match.
const views = new WeakMap<Set<string>, Map<string, {
	sources: RawVenueSnapshot[];
	response: MarketBoardSnapshotResponse;
}>>();

function cachedView(
	holdings: Set<string>, query: MarketBoardQuery, activeExchange: MarketBoardExchange,
	sources: RawVenueSnapshot[], render: () => MarketBoardSnapshotResponse,
) {
	const cache = views.get(holdings) ?? new Map<string, { sources: RawVenueSnapshot[]; response: MarketBoardSnapshotResponse }>();
	const key = JSON.stringify([activeExchange, query]);
	const previous = cache.get(key);
	if (previous && sources.every((source, index) => previous.sources[index] === source)) return previous.response;
	const response = render();
	const displayed = response.scope === "cross" ? response.crossRows : response.rows;
	if (displayed.length) response.observedAt = Math.min(...displayed.map(row => row.observedAt));
	if (cache.size >= 32) cache.delete(cache.keys().next().value!);
	cache.set(key, { sources, response });
	views.set(holdings, cache);
	return response;
}

function heldForDisplay(db: BoardContext["db"], activeExchange: MarketBoardExchange, assetClass: MarketBoardRow["assetClass"]) {
	const owner = db ?? noDb;
	const cache = heldByDb.get(owner) ?? new Map<string, HeldView>();
	const key = activeExchange + ":" + assetClass;
	const previous = cache.get(key);
	const now = Date.now();
	if (previous && previous.at <= now && now - previous.at < 1_000) return previous.task;
	const task = readBoardHoldings(db, activeExchange, assetClass).then(rows => new Set(rows?.map(row => row.symbol)));
	cache.set(key, { at: now, task });
	heldByDb.set(owner, cache);
	return task;
}

export function serializeBoardSnapshot(snapshot: MarketBoardSnapshotResponse) {
	const existing = serialized.get(snapshot);
	if (existing) return existing;
	const json = JSON.stringify(snapshot);
	serialized.set(snapshot, json);
	return json;
}

export class BoardBusyError extends Error {}

export async function getMarketBoardSnapshot(
	query: MarketBoardQuery, options: BoardContext = {},
): Promise<MarketBoardSnapshotResponse> {
	const owner = options.db ?? noDb;
	const pending = pendingByDb.get(owner) ?? new Map<string, Promise<MarketBoardSnapshotResponse>>();
	const key = JSON.stringify([options.activeExchange ?? getExchangeType(), query]);
	const existing = pending.get(key);
	if (existing) return existing;
	if (pending.size >= 32) throw new BoardBusyError("榜单请求繁忙，请稍后重试");
	const task = computeSnapshot(query, options);
	pending.set(key, task);
	pendingByDb.set(owner, pending);
	try {
		return await task;
	} finally {
		pending.delete(key);
	}
}

async function computeSnapshot(query: MarketBoardQuery, options: BoardContext): Promise<MarketBoardSnapshotResponse> {
	const activeExchange = options.activeExchange ?? getExchangeType();
	const scope = normalizeBoardScope(query.scope, activeExchange);
	const board = normalizeBoardCategory(query.board, scope);
	const capabilities = getAllExchangeCapabilities();
	const heldSymbols = await heldForDisplay(options.db, activeExchange, board === "us_equity" ? "us_equity" : "crypto_perp");

	if (scope === "cross" || isCrossBoard(board)) {
		const all = await fetchAllVenuesBoardSnapshots();
		return cachedView(heldSymbols, query, activeExchange, VENUES.map(v => all[v]), () => {
			const arbBoard: "cross_arb" | "cross_spread" = board === "cross_spread" ? "cross_spread" : "cross_arb";
			const viewMode = query.viewMode === "curated" ? "curated" as const : "raw" as const;
			const effectiveQuery = { ...query, scope: "cross" as const, board: arbBoard, viewMode };
			const now = Date.now();
			const rankedCross = rankCrossBoardUniverse(all, arbBoard, effectiveQuery, heldSymbols, now);
			const sorted = rankedCross.ranked.map((it) => it.row);

			const limit = Math.max(5, Math.min(100, Math.floor(Number(query.limit ?? 30) || 30)));
			const crossRows = sorted.slice(0, limit).map((row, idx) => {
				const { candidateKey, selectionId } = registerCrossRowSelection(
					row,
					effectiveQuery,
					idx + 1,
					row.longInstrumentRef,
					row.shortInstrumentRef,
					now,
				);
				// Also register live selectionIds for every alternate directed pair so user can expand & lock any direction
				let curated = row.curated;
				if (curated?.alternateDirections?.length) {
					const altWithIds = curated.alternateDirections.map((alt) => {
						const longRow = all[alt.longExchange]?.rows.find((r) => r.symbol === row.symbol && r.assetClass === "crypto_perp");
						const shortRow = all[alt.shortExchange]?.rows.find((r) => r.symbol === row.symbol && r.assetClass === "crypto_perp");
						if (!longRow || !shortRow) return alt;
						const evalAlt = evaluateDirectedPair(longRow, shortRow, arbBoard === "cross_spread", now, row.venues);
						if (!evalAlt) return alt;
						const reg = registerCrossRowSelection(evalAlt, effectiveQuery, idx + 1, evalAlt.longInstrumentRef, evalAlt.shortInstrumentRef, now);
						return { ...alt, candidateKey: reg.candidateKey, selectionId: reg.selectionId };
					});
					curated = { ...curated, alternateDirections: altWithIds };
				}
				return { ...row, board: arbBoard, candidateKey, selectionId, ...(curated ? { curated } : {}) };
			});
			const degradedNotice = VENUES.some(v => !all[v].health.ok || all[v].health.stale)
				? "部分交易所数据不完整，已排除不可用的报价或指标。"
				: undefined;

			return {
				scope: "cross",
				board: arbBoard,
				viewMode,
				...(viewMode === "curated" ? { curatedRuleVersion: CURATED_RULE_VERSION } : {}),
				activeExchange,
				generatedAt: now,
				totalMatched: sorted.length,
				rows: [],
				crossRows,
				venueHealth: {
					binance: all.binance.health,
					okx: all.okx.health,
					gate: all.gate.health,
				},
				capabilities,
				degradedNotice,
			};
		});
	}

	const venueCaps = getExchangeCapabilities(scope);
	if (board === "us_equity") {
		if (!venueCaps.supportsTradFiEquityPerp) {
			return {
				scope,
				board,
				activeExchange,
				generatedAt: Date.now(),
				totalMatched: 0,
				rows: [],
				crossRows: [],
				venueHealth: getVenueHealthSnapshot(),
				capabilities,
				degradedNotice: "当前所选交易所不支持 TradFi 美股永续合约（已按能力声明优雅降级，请切换至 Binance 查看）。",
			};
		}
	}

	const snap: RawVenueSnapshot = await fetchVenueBoardSnapshot(scope);
	return cachedView(heldSymbols, query, activeExchange, [snap], () => {
		const rows = board === "us_equity" ? snap.equities ?? [] : snap.rows;
		const held = board === "us_equity" && scope !== activeExchange ? undefined : heldSymbols;
		const viewMode = query.viewMode === "curated" ? "curated" as const : "raw" as const;
		const effectiveQuery = { ...query, scope, board, viewMode };
		const now = Date.now();
		const limit = Math.max(5, Math.min(100, Math.floor(Number(query.limit ?? 30) || 30)));
		const rankedSingle = rankSingleBoardUniverse(rows, effectiveQuery, held, now);
		const totalMatched = rankedSingle.ranked.length;
		const rankedRows = rankedSingle.ranked.slice(0, limit).map((it) => it.row);
		const taggedRows = rankedRows.map((row, idx) => {
			const { candidateKey, selectionId, instrumentRef } = registerSingleRowSelection(row, effectiveQuery, idx + 1, now);
			return { ...row, candidateKey, selectionId, instrumentRef };
		});
		let degradedNotice: string | undefined;
		if (!snap.health.ok && !rows.length) {
			degradedNotice = "公开行情暂时不可用，正在等待重试。";
		} else if (board === "oi" && !venueCaps.supportsBulkOpenInterest) {
			degradedNotice = "当前交易所不支持批量持仓量，请切换至 OKX 或 Gate.io。";
		} else if (snap.health.stale) {
			degradedNotice = "部分交易所数据不完整，已排除不可用的报价或指标。";
		} else if (board === "momentum_5m" && !rows.some(r => r.priceChange5m !== null)) {
			degradedNotice = "正在积累连续行情，满 5 分钟后显示异动。";
		} else if (board === "us_equity" && !rows.length) {
			degradedNotice = "暂无有效的美股永续报价。";
		}

		return {
			scope,
			board,
			viewMode,
			...(viewMode === "curated" ? { curatedRuleVersion: CURATED_RULE_VERSION } : {}),
			activeExchange,
			generatedAt: now,
			totalMatched,
			rows: taggedRows,
			crossRows: [],
			venueHealth: getVenueHealthSnapshot(),
			capabilities,
			degradedNotice,
		};
	});
}

// ============================================================================
// CUSTOM BOARD FILTER PRESETS (STORED IN system_config)
// ============================================================================

async function ensureConfigTable(db: Pick<Client, "execute">): Promise<void> {
	await db.execute(`
		CREATE TABLE IF NOT EXISTS system_config (
			key TEXT PRIMARY KEY,
			value TEXT NOT NULL,
			updated_at TEXT NOT NULL
		)
	`);
}

export class PresetConflictError extends Error {
	readonly currentPresets: MarketBoardPreset[];
	constructor(message: string, currentPresets: MarketBoardPreset[]) {
		super(message);
		this.currentPresets = currentPresets;
	}
}

function normalizeStoredPreset(raw: any): MarketBoardPreset {
	const scope = normalizeBoardScope(raw?.scope);
	const board = normalizeBoardCategory(raw?.board, scope);
	const formulaMode = raw?.formulaMode === "weighted_template" || raw?.formulaMode === "expression"
		? raw.formulaMode
		: "field";
	return {
		id: String(raw?.id || `mbp_${randomUUID().slice(0, 10)}`),
		name: String(raw?.name || "").trim().slice(0, 40),
		schemaVersion: Number.isFinite(Number(raw?.schemaVersion)) ? Math.max(1, Math.floor(Number(raw.schemaVersion))) : 1,
		revision: Number.isFinite(Number(raw?.revision)) ? Math.max(1, Math.floor(Number(raw.revision))) : 1,
		scope,
		board,
		minVolume24h: Math.max(0, Number(raw?.minVolume24h ?? 0) || 0),
		maxSpreadBps:
			raw?.maxSpreadBps !== undefined && raw?.maxSpreadBps !== null && Number.isFinite(Number(raw.maxSpreadBps)) && Number(raw.maxSpreadBps) > 0
				? Number(raw.maxSpreadBps)
				: null,
		excludeStablecoins: raw?.excludeStablecoins !== false,
		limit: Math.max(5, Math.min(100, Math.floor(Number(raw?.limit ?? 30) || 30))),
		...(raw?.sortBy ? { sortBy: String(raw.sortBy).slice(0, 32) } : {}),
		...(raw?.sortDir === "asc" || raw?.sortDir === "desc" ? { sortDir: raw.sortDir } : {}),
		formulaMode,
		...(raw?.weightedTemplateId ? { weightedTemplateId: String(raw.weightedTemplateId).slice(0, 48) } : {}),
		...(raw?.expression ? { expression: String(raw.expression).slice(0, 256) } : {}),
		missingPolicy: raw?.missingPolicy === "bottom" ? "bottom" : "exclude",
		createdAt: String(raw?.createdAt || new Date().toISOString()),
		updatedAt: String(raw?.updatedAt || raw?.createdAt || new Date().toISOString()),
	};
}

async function readPresets(db: Pick<Client, "execute">): Promise<MarketBoardPreset[]> {
	const res = await db.execute({
		sql: "SELECT value FROM system_config WHERE key = ?",
		args: [PRESETS_CONFIG_KEY],
	});
	if (!res.rows.length) return [];
	const parsed = JSON.parse(String(res.rows[0].value));
	if (!Array.isArray(parsed)) throw new Error("invalid_board_presets");
	return parsed.map(normalizeStoredPreset);
}

export async function loadBoardPresets(db: Pick<Client, "execute">): Promise<MarketBoardPreset[]> {
	return readPresets(db).catch(() => []);
}

// Serialize writes to this one preference on the existing single instance.
// Never replace a preset list with an empty one after a failed SELECT.
const presetWrites = new WeakMap<object, Promise<void>>();
async function updatePresets(
	db: Pick<Client, "execute">,
	change: (current: MarketBoardPreset[]) => MarketBoardPreset[],
) {
	const prior = presetWrites.get(db) ?? Promise.resolve();
	const work = prior.then(async () => {
		await ensureConfigTable(db);
		const next = change(await readPresets(db));
		await db.execute({
			sql: "INSERT INTO system_config (key, value, updated_at) VALUES (?, ?, ?) " +
				"ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at",
			args: [PRESETS_CONFIG_KEY, JSON.stringify(next), new Date().toISOString()],
		});
		return next;
	});
	const tail = work.then(() => {}, () => {});
	presetWrites.set(db, tail);
	try {
		return await work;
	} finally {
		if (presetWrites.get(db) === tail) presetWrites.delete(db);
	}
}

export async function saveBoardPreset(
	db: Pick<Client, "execute">,
	input: {
		id?: string;
		name: string;
		scope: MarketBoardScope;
		board: BoardCategory;
		minVolume24h?: number;
		maxSpreadBps?: number | null;
		excludeStablecoins?: boolean;
		limit?: number;
		sortBy?: string;
		sortDir?: "asc" | "desc";
		formulaMode?: "field" | "weighted_template" | "expression";
		weightedTemplateId?: string | null;
		expression?: string | null;
		missingPolicy?: "exclude" | "bottom";
		expectedRevision?: number;
	},
): Promise<MarketBoardPreset[]> {
	const name = String(input.name || "").trim().slice(0, 40);
	if (!name) throw new Error("请输入榜单名称");
	const scope = normalizeBoardScope(input.scope);
	const board = normalizeBoardCategory(input.board, scope);
	const formulaScope = scope === "cross" || isCrossBoard(board) ? "cross" : "single";
	const formulaMode = input.formulaMode === "weighted_template" || input.formulaMode === "expression"
		? input.formulaMode
		: "field";

	if (formulaMode === "weighted_template") {
		const tplId = String(input.weightedTemplateId || "").trim();
		const matched = WEIGHTED_FORMULA_TEMPLATES.find((t) => t.id === tplId && t.scope === formulaScope);
		if (!matched) {
			throw new FormulaValidationError("unknown_template", `未找到适用于当前榜单的加权模板: ${tplId}`);
		}
	} else if (formulaMode === "expression") {
		compileFormulaExpression(String(input.expression || ""), formulaScope);
	}

	const nowIso = new Date().toISOString();
	return updatePresets(db, (current) => {
		const existingById = input.id ? current.find((p) => p.id === input.id) : undefined;
		const existingByName = current.find((p) => p.name === name);
		// Prevent silently clobbering another preset when renaming to an already-taken name (P1-2)
		if (existingById && existingByName && existingById.id !== existingByName.id) {
			throw new PresetConflictError("同名自定义榜已存在，请先刷新或更换名称", current);
		}
		const existing = existingById ?? existingByName;
		if (existing) {
			// Strict optimistic concurrency: updating/overwriting an existing preset MUST present matching expectedRevision!
			const expected = input.expectedRevision !== undefined ? Math.floor(Number(input.expectedRevision)) : NaN;
			if (!Number.isFinite(expected) || (existing.revision ?? 1) !== expected) {
				throw new PresetConflictError("自定义榜已被其他会话更新，请先刷新后再保存", current);
			}
		}
		const nextRevision = existing ? (existing.revision ?? 1) + 1 : 1;
		const preset: MarketBoardPreset = {
			id: existing?.id ?? `mbp_${randomUUID().slice(0, 10)}`,
			name,
			schemaVersion: 2,
			revision: nextRevision,
			scope,
			board,
			minVolume24h: Math.max(0, Number(input.minVolume24h ?? 0) || 0),
			maxSpreadBps:
				input.maxSpreadBps !== undefined && input.maxSpreadBps !== null && Number.isFinite(Number(input.maxSpreadBps)) && Number(input.maxSpreadBps) > 0
					? Number(input.maxSpreadBps)
					: null,
			excludeStablecoins: input.excludeStablecoins !== false,
			limit: Math.max(5, Math.min(100, Math.floor(Number(input.limit ?? 30) || 30))),
			...(input.sortBy ? { sortBy: String(input.sortBy).slice(0, 32) } : {}),
			...(input.sortDir === "asc" || input.sortDir === "desc" ? { sortDir: input.sortDir } : {}),
			formulaMode,
			...(formulaMode === "weighted_template" && input.weightedTemplateId ? { weightedTemplateId: String(input.weightedTemplateId).trim() } : {}),
			...(formulaMode === "expression" && input.expression ? { expression: String(input.expression).trim() } : {}),
			missingPolicy: input.missingPolicy === "bottom" ? "bottom" : "exclude",
			createdAt: existing?.createdAt ?? nowIso,
			updatedAt: nowIso,
		};
		return [preset, ...current.filter((p) => p.id !== preset.id)].slice(0, MAX_PRESETS);
	});
}

/**
 * Single authoritative cross-venue ranking pipeline shared identically by BOTH
 * live `computeSnapshot` and read-only `previewBoardPreset` (guarantees Preview == Live invariant!).
 */
function rankCrossBoardUniverse(
	all: Record<MarketBoardExchange, RawVenueSnapshot>,
	arbBoard: "cross_arb" | "cross_spread",
	effectiveQuery: MarketBoardQuery & { scope: "cross"; board: "cross_arb" | "cross_spread"; viewMode: "raw" | "curated" },
	heldSymbols: ReadonlySet<string> | undefined,
	now: number,
) {
	let baseRows: CrossExchangeArbRow[];
	if (effectiveQuery.viewMode === "curated") {
		const grouped = new Map<string, MarketBoardRow[]>();
		for (const ex of VENUES) {
			for (const row of all[ex].rows) {
				if (row.exchange !== ex || row.assetClass !== "crypto_perp") continue;
				const list = grouped.get(row.symbol) ?? [];
				list.push(row);
				grouped.set(row.symbol, list);
			}
		}
		baseRows = buildCuratedCrossCandidates(
			grouped,
			arbBoard,
			now,
			evaluateDirectedPair,
			(rows) => {
				const vMap: CrossExchangeArbRow["venues"] = {};
				for (const r of rows) vMap[r.exchange] = legQuote(r);
				return vMap;
			},
			{
				query: effectiveQuery.query,
				minVolume24h: effectiveQuery.minVolume24h,
				maxSpreadBps: effectiveQuery.maxSpreadBps,
				onlyPositiveArb: effectiveQuery.onlyPositiveArb,
				excludeStablecoins: effectiveQuery.excludeStablecoins,
				isStable: isDiscoveryStable,
				heldSymbols,
			},
		);
	} else {
		baseRows = sharedCrossRows(all, { ...effectiveQuery, heldSymbols });
	}

	if (effectiveQuery.formulaMode === "weighted_template" || effectiveQuery.formulaMode === "expression") {
		// Deterministic pre-order so >500 cap and missingPolicy=bottom stay 100% identical between preview & live
		const deterministic = [...baseRows].sort((a, b) =>
			a.symbol.localeCompare(b.symbol) || `${a.longExchange}->${a.shortExchange}`.localeCompare(`${b.longExchange}->${b.shortExchange}`),
		);
		return evaluateFormulaOnUniverse(
			deterministic.map((r) => ({
				row: r,
				symbol: r.symbol,
				candidateKey: `${r.symbol}:${r.longExchange}->${r.shortExchange}`,
				values: extractCrossRowFormulaValues(r),
			})),
			"cross",
			{
				formulaMode: effectiveQuery.formulaMode,
				weightedTemplateId: effectiveQuery.weightedTemplateId,
				expression: effectiveQuery.expression,
				sortDir: effectiveQuery.sortDir ?? "desc",
				missingPolicy: effectiveQuery.missingPolicy,
			},
		);
	}

	const ordered = effectiveQuery.viewMode === "curated"
		? (effectiveQuery.sortBy && effectiveQuery.sortBy !== "arbScore"
			? sortCrossExchangeRows(baseRows, arbBoard, effectiveQuery.sortBy, effectiveQuery.sortDir)
			: baseRows)
		: sortCrossExchangeRows(baseRows, arbBoard, effectiveQuery.sortBy, effectiveQuery.sortDir);

	const scoreField = effectiveQuery.sortBy || (arbBoard === "cross_spread" ? "maxPriceSpreadBps" : "arbScore");
	return {
		ranked: ordered.map((r) => {
			const vals = extractCrossRowFormulaValues(r);
			return {
				row: r,
				symbol: r.symbol,
				candidateKey: `${r.symbol}:${r.longExchange}->${r.shortExchange}`,
				score: vals[scoreField] ?? r.arbScore ?? null,
				excludedReason: null,
			};
		}),
		matchedCount: ordered.length,
		totalCandidates: ordered.length,
		excludedBreakdown: {} as Record<string, number>,
		fieldCoverage: {
			[scoreField]: {
				available: ordered.filter((r) => extractCrossRowFormulaValues(r)[scoreField] != null).length,
				total: ordered.length,
				coveragePct: ordered.length > 0
					? Number(((ordered.filter((r) => extractCrossRowFormulaValues(r)[scoreField] != null).length / ordered.length) * 100).toFixed(1))
					: 0,
			},
		},
		ruleSummary: effectiveQuery.viewMode === "curated" && !effectiveQuery.sortBy
			? `精选质量档排序（${arbBoard}）`
			: `字段排序：${scoreField}（${effectiveQuery.sortDir === "asc" ? "升序" : "降序"}）`,
		astStats: undefined,
	};
}

/**
 * Single authoritative single-venue ranking pipeline shared identically by BOTH
 * live `computeSnapshot` and read-only `previewBoardPreset`.
 */
function rankSingleBoardUniverse(
	rows: MarketBoardRow[],
	effectiveQuery: MarketBoardQuery & { scope: MarketBoardExchange; board: BoardCategory; viewMode: "raw" | "curated" },
	held: ReadonlySet<string> | undefined,
	now: number,
) {
	const fullRanked = filterAndRankSingleBoard(rows, effectiveQuery, held, { unbounded: true });
	const baseRows = effectiveQuery.viewMode === "curated"
		? fullRanked.rows.map((row) => ({ ...row, curated: evaluateCuratedSingleRow(row, effectiveQuery.board, now) }))
		: fullRanked.rows;

	if (effectiveQuery.formulaMode === "weighted_template" || effectiveQuery.formulaMode === "expression") {
		const deterministic = [...baseRows].sort((a, b) => a.symbol.localeCompare(b.symbol));
		return evaluateFormulaOnUniverse(
			deterministic.map((r) => ({
				row: r,
				symbol: r.symbol,
				candidateKey: `${r.exchange}:${r.assetClass}:${r.contract || r.symbol}`,
				values: extractSingleRowFormulaValues(r),
			})),
			"single",
			{
				formulaMode: effectiveQuery.formulaMode,
				weightedTemplateId: effectiveQuery.weightedTemplateId,
				expression: effectiveQuery.expression,
				sortDir: effectiveQuery.sortDir ?? "desc",
				missingPolicy: effectiveQuery.missingPolicy,
			},
		);
	}

	const ordered = effectiveQuery.viewMode === "curated"
		? (effectiveQuery.sortBy ? baseRows : sortCuratedSingleRows(baseRows, effectiveQuery.board))
		: baseRows;

	const defaultFieldByBoard: Record<string, string> = {
		gainers: "priceChange24h",
		losers: "priceChange24h",
		volume: "quoteVolume24h",
		funding_high: "fundingAnnualizedPct",
		funding_low: "fundingAnnualizedPct",
		funding_abs: "fundingAnnualizedPct",
		volatility: "amplitude24hPct",
		spread: "spreadBps",
		momentum_5m: "priceChange5m",
		oi: "openInterestUsd",
		new_listing: "listedDays",
		us_equity: "quoteVolume24h",
	};
	const scoreField = effectiveQuery.sortBy || defaultFieldByBoard[effectiveQuery.board] || "priceChange24h";
	return {
		ranked: ordered.map((r) => ({
			row: r,
			symbol: r.symbol,
			candidateKey: `${r.exchange}:${r.assetClass}:${r.contract || r.symbol}`,
			score: extractSingleRowFormulaValues(r)[scoreField] ?? null,
			excludedReason: null,
		})),
		matchedCount: ordered.length,
		totalCandidates: ordered.length,
		excludedBreakdown: {} as Record<string, number>,
		fieldCoverage: {
			[scoreField]: {
				available: ordered.filter((r) => extractSingleRowFormulaValues(r)[scoreField] != null).length,
				total: ordered.length,
				coveragePct: ordered.length > 0
					? Number(((ordered.filter((r) => extractSingleRowFormulaValues(r)[scoreField] != null).length / ordered.length) * 100).toFixed(1))
					: 0,
			},
		},
		ruleSummary: effectiveQuery.viewMode === "curated" && !effectiveQuery.sortBy
			? `精选质量档排序（${effectiveQuery.board}）`
			: `字段排序：${scoreField}`,
		astStats: undefined,
	};
}

/**
 * Pure read-only formula & preset preview sharing the EXACT same evaluator & candidate universe
 * as live board ranking (v2 Section 5.3). NEVER mutates presets or database.
 */
export async function previewBoardPreset(
	input: {
		scope?: string;
		board?: string;
		viewMode?: "raw" | "curated";
		query?: string;
		minVolume24h?: number;
		maxSpreadBps?: number | null;
		excludeStablecoins?: boolean;
		onlyPositiveArb?: boolean;
		limit?: number;
		sortBy?: string;
		sortDir?: "asc" | "desc";
		formulaMode?: "field" | "weighted_template" | "expression";
		weightedTemplateId?: string;
		expression?: string;
		missingPolicy?: "exclude" | "bottom";
	},
) {
	const activeExchange = getExchangeType();
	const rawScope = normalizeBoardScope(input.scope, activeExchange);
	const board = normalizeBoardCategory(input.board, rawScope);
	const scope = isCrossBoard(board) ? ("cross" as const) : rawScope;
	const viewMode = input.viewMode === "curated" ? ("curated" as const) : ("raw" as const);
	const formulaMode = input.formulaMode === "weighted_template" || input.formulaMode === "expression"
		? input.formulaMode
		: "field";
	const searchQuery = String(input.query || "").trim().slice(0, 32);
	const now = Date.now();

	if (scope === "cross") {
		const all = await fetchAllVenuesBoardSnapshots();
		const arbBoard: "cross_arb" | "cross_spread" = board === "cross_spread" ? "cross_spread" : "cross_arb";
		const evalRes = rankCrossBoardUniverse(
			all,
			arbBoard,
			{
				scope: "cross",
				board: arbBoard,
				viewMode,
				query: searchQuery,
				minVolume24h: Math.max(0, Number(input.minVolume24h ?? 0) || 0),
				maxSpreadBps: input.maxSpreadBps && Number.isFinite(Number(input.maxSpreadBps)) ? Number(input.maxSpreadBps) : undefined,
				excludeStablecoins: input.excludeStablecoins !== false,
				onlyPositiveArb: Boolean(input.onlyPositiveArb),
				sortBy: input.sortBy,
				sortDir: input.sortDir,
				formulaMode,
				weightedTemplateId: input.weightedTemplateId,
				expression: input.expression,
				missingPolicy: input.missingPolicy,
			},
			undefined,
			now,
		);
		return {
			scope,
			board: arbBoard,
			formulaMode,
			totalCandidates: evalRes.totalCandidates,
			matchedCount: evalRes.matchedCount,
			excludedBreakdown: evalRes.excludedBreakdown,
			fieldCoverage: evalRes.fieldCoverage,
			ruleSummary: evalRes.ruleSummary,
			astStats: evalRes.astStats ?? null,
			topSamples: evalRes.ranked.slice(0, 5).map((item, idx) => ({
				rank: idx + 1,
				symbol: item.symbol,
				candidateKey: item.candidateKey,
				score: item.score,
				excludedReason: item.excludedReason,
				pair: `${item.row.longExchange.toUpperCase()}→${item.row.shortExchange.toUpperCase()}`,
				annualizedSpreadPct: item.row.annualizedSpreadPct,
				entryPriceSpreadBps: item.row.entryPriceSpreadBps,
			})),
		};
	}

	const snap = await fetchVenueBoardSnapshot(scope);
	const rows = board === "us_equity" ? snap.equities ?? [] : snap.rows;
	const evalRes = rankSingleBoardUniverse(
		rows,
		{
			scope,
			board,
			viewMode,
			query: searchQuery,
			minVolume24h: Math.max(0, Number(input.minVolume24h ?? 0) || 0),
			maxSpreadBps: input.maxSpreadBps && Number.isFinite(Number(input.maxSpreadBps)) ? Number(input.maxSpreadBps) : undefined,
			excludeStablecoins: input.excludeStablecoins !== false,
			sortBy: input.sortBy,
			sortDir: input.sortDir,
			formulaMode,
			weightedTemplateId: input.weightedTemplateId,
			expression: input.expression,
			missingPolicy: input.missingPolicy,
		},
		undefined,
		now,
	);
	return {
		scope,
		board,
		formulaMode,
		totalCandidates: evalRes.totalCandidates,
		matchedCount: evalRes.matchedCount,
		excludedBreakdown: evalRes.excludedBreakdown,
		fieldCoverage: evalRes.fieldCoverage,
		ruleSummary: evalRes.ruleSummary,
		astStats: evalRes.astStats ?? null,
		topSamples: evalRes.ranked.slice(0, 5).map((item, idx) => ({
			rank: idx + 1,
			symbol: item.symbol,
			candidateKey: item.candidateKey,
			score: item.score,
			excludedReason: item.excludedReason,
			price: item.row.price,
			priceChange24h: item.row.priceChange24h,
			fundingAnnualizedPct: item.row.fundingAnnualizedPct,
			spreadBps: item.row.spreadBps,
		})),
	};
}

export async function deleteBoardPreset(
	db: Pick<Client, "execute">,
	id: string,
): Promise<MarketBoardPreset[]> {
	return updatePresets(db, current => current.filter(p => p.id !== id));
}

// ============================================================================
// SELECTION RESOLUTION (M2.0: ZERO SILENT LEG SWAPS / REVERSALS / DROPS)
// ============================================================================

export async function resolveBoardSelections(
	request: SelectionResolveRequest,
	options: {
		principalKey?: string;
		now?: number;
		allVenues?: Record<MarketBoardExchange, RawVenueSnapshot> | null;
		singleVenueSnapshots?: Partial<Record<MarketBoardExchange, RawVenueSnapshot>>;
	} = {},
): Promise<{ response: SelectionResolveResponse; directedPairs: Map<string, CrossExchangeArbRow>; singleRows: Map<string, MarketBoardRow> }> {
	const now = options.now ?? Date.now();
	const principalKey = options.principalKey || "default";
	const items: SelectionResolveItem[] = [];
	const directedPairs = new Map<string, CrossExchangeArbRow>();
	const singleRows = new Map<string, MarketBoardRow>();

	let allVenues = options.allVenues ?? null;
	const singleCache: Partial<Record<MarketBoardExchange, RawVenueSnapshot>> = { ...(options.singleVenueSnapshots ?? {}) };

	const ensureAllVenues = async () => {
		if (!allVenues) allVenues = await fetchAllVenuesBoardSnapshots();
		return allVenues;
	};
	const ensureSingleVenue = async (ex: MarketBoardExchange) => {
		if (allVenues) return allVenues[ex];
		if (!singleCache[ex]) singleCache[ex] = await fetchVenueBoardSnapshot(ex);
		return singleCache[ex]!;
	};

	for (const id of request.selectionIds ?? []) {
		const record = promoteSelection(id, principalKey, now);
		if (!record) {
			items.push({
				inputId: id,
				selectionId: id,
				candidateKey: null,
				symbol: null,
				status: "selection_expired",
				reasonCode: "selection_expired",
				reason: "该候选来源引用已过期，请刷新榜单后重新对比选择。",
				original: null,
				current: null,
				alternateCandidate: null,
			});
			continue;
		}

		if (request.assetClass && record.assetClass !== request.assetClass) {
			items.push({
				inputId: id,
				selectionId: record.selectionId,
				candidateKey: record.candidateKey,
				symbol: record.symbol,
				status: "unavailable",
				reasonCode: "asset_class_mismatch",
				reason: "候选资产类别与当前分析上下文不一致，未静默替换。",
				original: record.summary,
				current: null,
				alternateCandidate: null,
			});
			continue;
		}
		if (request.scope && record.scope !== request.scope) {
			items.push({
				inputId: id,
				selectionId: record.selectionId,
				candidateKey: record.candidateKey,
				symbol: record.symbol,
				status: "unavailable",
				reasonCode: "scope_mismatch",
				reason: "候选所属视图范围与当前请求不一致，未静默替换。",
				original: record.summary,
				current: null,
				alternateCandidate: null,
			});
			continue;
		}

		const matchesRef = (row: MarketBoardRow, ref?: typeof record.instrumentRef) => {
			if (!ref || !row.instrumentRef) return true;
			return (
				row.instrumentRef.nativeInstrumentId === ref.nativeInstrumentId &&
				row.instrumentRef.unitScale === ref.unitScale &&
				row.instrumentRef.assetClass === ref.assetClass
			);
		};

		if (record.scope === "cross") {
			const venuesData = await ensureAllVenues();
			const longEx = record.summary.longExchange!;
			const shortEx = record.summary.shortExchange!;
			const board: "cross_arb" | "cross_spread" = record.board === "cross_spread" ? "cross_spread" : "cross_arb";
			const isPriceBoard = board === "cross_spread";

			const venueRowMap = new Map<MarketBoardExchange, MarketBoardRow>();
			const venuesQuotes: CrossExchangeArbRow["venues"] = {};
			for (const ex of VENUES) {
				const found = venuesData[ex].rows.find(
					r =>
						r.symbol === record.symbol &&
						r.assetClass === "crypto_perp" &&
						recent(r.observedAt, MAX_QUOTE_AGE_MS, now) &&
						recent(r.bookAt ?? r.observedAt, MAX_QUOTE_AGE_MS, now),
				);
				if (found) {
					venueRowMap.set(ex, found);
					venuesQuotes[ex] = legQuote(found);
				}
			}

			const longRow = venueRowMap.get(longEx);
			const shortRow = venueRowMap.get(shortEx);
			if (
				!longRow ||
				!shortRow ||
				!matchesRef(longRow, record.longInstrumentRef) ||
				!matchesRef(shortRow, record.shortInstrumentRef)
			) {
				items.push({
					inputId: id,
					selectionId: record.selectionId,
					candidateKey: record.candidateKey,
					symbol: record.symbol,
					status: "unavailable",
					reasonCode: "leg_unavailable",
					reason: `原锁定双腿（多 ${longEx.toUpperCase()} / 空 ${shortEx.toUpperCase()}）行情不可用或合约规格已变更，未自动替换为其他交易所。`,
					original: record.summary,
					current: null,
					alternateCandidate: null,
				});
				continue;
			}

			const directed = evaluateDirectedPair(longRow, shortRow, isPriceBoard, now, venuesQuotes);
			if (!directed) {
				items.push({
					inputId: id,
					selectionId: record.selectionId,
					candidateKey: record.candidateKey,
					symbol: record.symbol,
					status: "unavailable",
					reasonCode: "pair_quote_invalid",
					reason: "原锁定双腿报价过期、资金费缺失或双腿价差异常，当前不可复核。",
					original: record.summary,
					current: null,
					alternateCandidate: null,
				});
				continue;
			}

			directedPairs.set(record.selectionId, { ...directed, candidateKey: record.candidateKey, selectionId: record.selectionId });
			const currentSummary: SelectionSnapshotSummary = {
				symbol: directed.symbol,
				scope: "cross",
				board,
				assetClass: "crypto_perp",
				longExchange: directed.longExchange,
				shortExchange: directed.shortExchange,
				entryPriceSpreadBps: directed.entryPriceSpreadBps,
				maxPriceSpreadBps: directed.maxPriceSpreadBps,
				dailyFundingSpreadPct: directed.dailyFundingSpreadPct,
				annualizedSpreadPct: directed.annualizedSpreadPct,
				minLegVolume24h: directed.minLegVolume24h,
				liquidityGrade: directed.liquidityGrade,
				settlementMismatch: directed.settlementMismatch,
				observedAt: directed.observedAt,
			};

			// Check if another pair or reversed direction is now top-ranked (offered ONLY as optional alternate).
			const topAlternates = sharedCrossRows(venuesData, { board, excludeStablecoins: false });
			const topForSymbol = topAlternates.find(r => r.symbol === record.symbol);
			let alternateCandidate: SelectionResolveItem["alternateCandidate"] = null;
			if (topForSymbol && (topForSymbol.longExchange !== longEx || topForSymbol.shortExchange !== shortEx)) {
				const altReg = registerCrossRowSelection(
					topForSymbol,
					{ scope: "cross", board, excludeStablecoins: false },
					0,
					topForSymbol.longInstrumentRef,
					topForSymbol.shortInstrumentRef,
					now,
				);
				alternateCandidate = {
					selectionId: altReg.selectionId,
					candidateKey: altReg.candidateKey,
					summary: {
						symbol: topForSymbol.symbol,
						scope: "cross",
						board,
						assetClass: "crypto_perp",
						longExchange: topForSymbol.longExchange,
						shortExchange: topForSymbol.shortExchange,
						entryPriceSpreadBps: topForSymbol.entryPriceSpreadBps,
						maxPriceSpreadBps: topForSymbol.maxPriceSpreadBps,
						dailyFundingSpreadPct: topForSymbol.dailyFundingSpreadPct,
						annualizedSpreadPct: topForSymbol.annualizedSpreadPct,
						minLegVolume24h: topForSymbol.minLegVolume24h,
						liquidityGrade: topForSymbol.liquidityGrade,
						settlementMismatch: topForSymbol.settlementMismatch,
						observedAt: topForSymbol.observedAt,
					},
				};
			}

			const fundingFlipped =
				!isPriceBoard &&
				(record.summary.dailyFundingSpreadPct ?? 0) > 0 &&
				(directed.dailyFundingSpreadPct ?? 0) <= 0;
			const priceFlipped =
				isPriceBoard &&
				(record.summary.entryPriceSpreadBps ?? 0) > 0 &&
				(directed.entryPriceSpreadBps ?? 0) < 0;

			let status: SelectionResolveItem["status"] = "unchanged";
			let reasonCode = "ok";
			let reason = "原锁定双腿与方向一致。";
			if (fundingFlipped) {
				status = "no_longer_matches";
				reasonCode = "funding_direction_reversed";
				reason = "原锁定方向的资金费率差已转负或归零，保留原腿未自动反向。";
			} else if (priceFlipped) {
				status = "no_longer_matches";
				reasonCode = "price_edge_reversed";
				reason = "原锁定方向的入场价差已转负，保留原腿未自动反向。";
			} else if (alternateCandidate) {
				status = "superseded";
				reasonCode = "alternate_pair_ranked_higher";
				reason = "市场出现其他更优组合，已保留原锁定双腿并提供可选新候选。";
			} else if (
				directed.observedAt !== record.summary.observedAt ||
				directed.entryPriceSpreadBps !== record.summary.entryPriceSpreadBps ||
				directed.annualizedSpreadPct !== record.summary.annualizedSpreadPct
			) {
				status = "updated";
				reasonCode = "market_updated";
				reason = "原锁定双腿报价已刷新。";
			}

			items.push({
				inputId: id,
				selectionId: record.selectionId,
				candidateKey: record.candidateKey,
				symbol: record.symbol,
				status,
				reasonCode,
				reason,
				original: record.summary,
				current: currentSummary,
				alternateCandidate,
			});
			continue;
		}

		// Single-venue selection
		const venueSnap = await ensureSingleVenue(record.scope);
		const pool = record.assetClass === "us_equity" ? venueSnap.equities ?? [] : venueSnap.rows;
		const row = pool.find(
			r =>
				r.symbol === record.symbol &&
				r.assetClass === record.assetClass &&
				recent(r.observedAt, MAX_QUOTE_AGE_MS, now) &&
				recent(r.bookAt ?? r.observedAt, MAX_QUOTE_AGE_MS, now) &&
				matchesRef(r, record.instrumentRef),
		);
		if (!row) {
			items.push({
				inputId: id,
				selectionId: record.selectionId,
				candidateKey: record.candidateKey,
				symbol: record.symbol,
				status: "unavailable",
				reasonCode: "instrument_unavailable",
				reason: `目标交易所 ${record.scope.toUpperCase()} 当前无该合约新鲜报价。`,
				original: record.summary,
				current: null,
				alternateCandidate: null,
			});
			continue;
		}

		singleRows.set(record.selectionId, { ...row, candidateKey: record.candidateKey, selectionId: record.selectionId });
		const currentSummary: SelectionSnapshotSummary = {
			symbol: row.symbol,
			scope: row.exchange,
			board: record.board,
			assetClass: row.assetClass,
			exchange: row.exchange,
			price: row.price,
			fundingRate: row.fundingRate,
			fundingAnnualizedPct: row.fundingAnnualizedPct,
			quoteVolume24h: row.quoteVolume24h,
			spreadBps: row.spreadBps,
			observedAt: row.observedAt,
		};
		const unchanged =
			row.observedAt === record.summary.observedAt &&
			row.price === record.summary.price &&
			row.fundingRate === record.summary.fundingRate;
		items.push({
			inputId: id,
			selectionId: record.selectionId,
			candidateKey: record.candidateKey,
			symbol: record.symbol,
			status: unchanged ? "unchanged" : "updated",
			reasonCode: unchanged ? "ok" : "market_updated",
			reason: unchanged ? "候选快照未变化。" : "候选报价已更新。",
			original: record.summary,
			current: currentSummary,
			alternateCandidate: null,
		});
	}

	for (const rawSym of request.legacySymbols ?? []) {
		const sym = normalizeBoardSymbol(rawSym);
		if (!sym) continue;
		items.push({
			inputId: sym,
			selectionId: null,
			candidateKey: null,
			symbol: sym,
			status: "legacy_reselect_required",
			reasonCode: "legacy_reselect_required",
			reason: "旧草稿仅含币种名，请从实时榜单重新选择以锁定目标交易所与方向。",
			original: null,
			current: null,
			alternateCandidate: null,
		});
	}

	return { response: buildResolveResponse(items, now), directedPairs, singleRows };
}
