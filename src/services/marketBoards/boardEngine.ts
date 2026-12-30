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
	const higher = lower === a ? b : a;
	const long = priceBoard || a.fundingDailyPct === b.fundingDailyPct ? lower :
		a.fundingDailyPct! < b.fundingDailyPct! ? a : b;
	const short = long === a ? b : a;
	const daily = funded ? round(short.fundingDailyPct! - long.fundingDailyPct!, 6) : null;
	const annual = daily === null ? null : round(daily * 365);
	const volume = Math.min(long.quoteVolume24h, short.quoteVolume24h);
	const spread = Math.max(long.spreadBps!, short.spreadBps!);
	const entry = priceGapBps(short.bid!, long.ask!);
	// Entry already crosses both books. Assume exit at equal mid prices,
	// paying half of each spread again. Fees are illustrative, not account rates.
	const cost = round(Math.max(0, 12 + (long.spreadBps! + short.spreadBps!) / 2 - entry));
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
		symbol: a.symbol, exchangesCount: Object.keys(venues).length, venues,
		longExchange: long.exchange, shortExchange: short.exchange,
		longFundingRate: long.fundingRate, shortFundingRate: short.fundingRate,
		longIntervalHours: long.fundingIntervalHours, shortIntervalHours: short.fundingIntervalHours,
		dailyFundingSpreadPct: daily, annualizedSpreadPct: annual, entryPriceSpreadBps: entry,
		maxPriceSpreadBps: priceGapBps(higher.price, lower.price),
		highestPriceExchange: higher.exchange, lowestPriceExchange: lower.exchange,
		estimatedRoundTripCostBps: cost, breakEvenDays: days, minLegVolume24h: volume,
		liquidityGrade: grade, settlementMismatch: mismatch, arbScore: score, tags,
		observedAt: Math.min(...times),
	};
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
	return { totalMatched: filtered.length, rows: filtered.slice(0, limit) };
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
			const allCross = sharedCrossRows(all, { ...query, board: arbBoard, heldSymbols });
			const sorted = sortCrossExchangeRows(allCross, arbBoard, query.sortBy, query.sortDir);
			const limit = Math.max(5, Math.min(100, Math.floor(Number(query.limit ?? 30) || 30)));
			const degradedNotice = VENUES.some(v => !all[v].health.ok || all[v].health.stale)
				? "部分交易所数据不完整，已排除不可用的报价或指标。"
				: undefined;

			return {
				scope: "cross",
				board: arbBoard,
				activeExchange,
				generatedAt: Date.now(),
				totalMatched: sorted.length,
				rows: [],
				crossRows: sorted.slice(0, limit),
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
		const ranked = filterAndRankSingleBoard(rows, { ...query, scope, board }, held);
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
			activeExchange,
			generatedAt: Date.now(),
			totalMatched: ranked.totalMatched,
			rows: ranked.rows,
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

async function readPresets(db: Pick<Client, "execute">): Promise<MarketBoardPreset[]> {
	const res = await db.execute({
		sql: "SELECT value FROM system_config WHERE key = ?",
		args: [PRESETS_CONFIG_KEY],
	});
	if (!res.rows.length) return [];
	const parsed = JSON.parse(String(res.rows[0].value));
	if (!Array.isArray(parsed)) throw new Error("invalid_board_presets");
	return parsed;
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
		name: string;
		scope: MarketBoardScope;
		board: BoardCategory;
		minVolume24h?: number;
		maxSpreadBps?: number | null;
		excludeStablecoins?: boolean;
		limit?: number;
		sortBy?: string;
		sortDir?: "asc" | "desc";
	},
): Promise<MarketBoardPreset[]> {
	const name = String(input.name || "").trim().slice(0, 40);
	if (!name) throw new Error("请输入榜单名称");
	const scope = normalizeBoardScope(input.scope);
	const board = normalizeBoardCategory(input.board, scope);
	const preset: MarketBoardPreset = {
		id: `mbp_${randomUUID().slice(0, 10)}`,
		name,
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
		createdAt: new Date().toISOString(),
	};

	return updatePresets(db, current => [preset, ...current.filter(p => p.name !== name)].slice(0, MAX_PRESETS));
}

export async function deleteBoardPreset(
	db: Pick<Client, "execute">,
	id: string,
): Promise<MarketBoardPreset[]> {
	return updatePresets(db, current => current.filter(p => p.id !== id));
}
