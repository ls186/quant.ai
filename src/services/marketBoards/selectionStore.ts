import { createHash, randomUUID } from "node:crypto";
import type {
	BoardCategory,
	CrossExchangeArbRow,
	InstrumentRef,
	MarketBoardExchange,
	MarketBoardQuery,
	MarketBoardRow,
	MarketBoardScope,
	SelectionRecord,
	SelectionResolveItem,
	SelectionResolveRequest,
	SelectionResolveResponse,
	SelectionSnapshotSummary,
} from "./types";

// Two generations of all simultaneous views, including all six directions.
// Retain only compact selection receipts, never full feeds or analysis reports.
export const MAX_BOARD_CLIENTS = 32;
const FRAME_GENERATION_SIZE = MAX_BOARD_CLIENTS * 100 * 6;
const FRAME_STORE_TTL_MS = 5 * 60_000;
const SESSION_STORE_MAX_PRINCIPALS = 256;
const SESSION_STORE_MAX_ITEMS = 64;
const SESSION_STORE_TTL_MS = 30 * 60_000;
const MAX_RESOLVE_ITEMS = 8;

const ALLOWED_RESOLVE_KEYS = new Set([
	"selectionIds",
	"legacySymbols",
	"scope",
	"board",
	"assetClass",
]);

const VALID_SCOPES = new Set<string>(["binance", "okx", "gate", "cross"]);
const VALID_BOARDS = new Set<string>([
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
	"cross_arb",
	"cross_spread",
]);

/**
 * Shared symbol normalizer for single-row, batch, and API inputs.
 * Preserves verified non-ASCII native contract bases (e.g. CJK symbols) while
 * rejecting pure-punctuation, `..`, whitespace, HTML/control chars, and >24 codepoints.
 */
export function normalizeBoardSymbol(raw: unknown): string | null {
	const cleaned = String(raw ?? "")
		.trim()
		.replace(/-USDT-SWAP$/i, "")
		.replace(/[-_]?USDT$/i, "")
		.trim();
	if (!cleaned) return null;
	const normalized = cleaned.replace(/[a-z]+/g, (m) => m.toUpperCase());
	if ([...normalized].length > 24) return null;
	if (normalized.includes("..")) return null;
	if (!/^(?=.*[\p{L}\p{N}])[\p{L}\p{N}._-]+$/u.test(normalized)) return null;
	return normalized;
}

export function buildSingleCandidateKey(
	row: Pick<MarketBoardRow, "exchange" | "assetClass" | "contract" | "symbol">,
	purpose = "neutral",
): string {
	const nativeId = row.contract || `${row.symbol}_USDT`;
	return `single:${row.exchange}:${row.assetClass}:${nativeId}:${purpose}`;
}

export function buildCrossCandidateKey(
	symbol: string,
	longExchange: MarketBoardExchange,
	shortExchange: MarketBoardExchange,
	purpose: "cross_arb" | "cross_spread",
): string {
	return `cross:${symbol}:${longExchange}->${shortExchange}:${purpose}`;
}

export function computeFilterHash(query: MarketBoardQuery): string {
	return createHash("sha256")
		.update(
			JSON.stringify({
				scope: query.scope,
				board: query.board,
				viewMode: query.viewMode || "raw",
				query: query.query || "",
				minVolume24h: query.minVolume24h ?? 0,
				maxSpreadBps: query.maxSpreadBps ?? null,
				excludeStablecoins: query.excludeStablecoins !== false,
				onlyPositiveArb: query.onlyPositiveArb === true,
				sortBy: query.sortBy || "",
				sortDir: query.sortDir || "",
				formulaMode: query.formulaMode || "field",
				weightedTemplateId: query.weightedTemplateId || "",
				expression: query.expression || "",
				missingPolicy: query.missingPolicy || "exclude",
			}),
		)
		.digest("hex")
		.slice(0, 12);
}

export function buildInstrumentRef(input: {
	venue: MarketBoardExchange;
	assetClass: "crypto_perp" | "us_equity";
	nativeInstrumentId: string;
	underlyingId: string;
	unitScale?: number;
	contractVersion?: string;
}): InstrumentRef {
	const unitScale = Number.isFinite(input.unitScale) && (input.unitScale as number) > 0 ? Number(input.unitScale) : 1;
	const contractVersion =
		input.contractVersion ||
		createHash("sha256")
			.update(`${input.venue}:${input.assetClass}:${input.nativeInstrumentId}:${unitScale}`)
			.digest("hex")
			.slice(0, 10);
	return {
		venue: input.venue,
		network: "mainnet",
		assetClass: input.assetClass,
		nativeInstrumentId: input.nativeInstrumentId,
		underlyingId: input.underlyingId,
		settleCcy: "USDT",
		type: "linear_perp",
		contractVersion,
		unitScale,
	};
}

interface StoredSelection {
	record: SelectionRecord;
	expiresAt: number;
}

// Tier 1: bounded short-lived frame buffer (zero DB writes per SSE frame, zero user/holding fields).
let frameStore = new Map<string, StoredSelection>();
let previousFrames = new Map<string, StoredSelection>();
// Tier 2: per-principal frozen selection pool (true LRU on both outer principal map & inner items, 30m TTL).
const sessionStore = new Map<string, Map<string, StoredSelection>>();

function lruSet<K, V>(map: Map<K, V>, key: K, value: V, maxSize: number): void {
	map.delete(key);
	if (map.size >= maxSize) {
		const oldest = map.keys().next().value;
		if (oldest !== undefined) map.delete(oldest);
	}
	map.set(key, value);
}

function lruTouch<K, V>(map: Map<K, V>, key: K): V | undefined {
	if (!map.has(key)) return undefined;
	const val = map.get(key)!;
	map.delete(key);
	map.set(key, val);
	return val;
}

function pruneExpired(map: Map<string, StoredSelection>, now: number): void {
	for (const [k, v] of map) {
		if (v.expiresAt <= now) map.delete(k);
	}
}

export function clearSelectionStore(): void {
	frameStore.clear();
	previousFrames.clear();
	sessionStore.clear();
}

function computeSelectionId(
	candidateKey: string,
	filterHash: string,
	summary: SelectionSnapshotSummary,
	evidence: unknown[],
): string {
	const digest = createHash("sha256")
		.update(JSON.stringify([candidateKey, filterHash, summary, evidence]))
		.digest("hex")
		.slice(0, 24);
	return `sel_${digest}`;
}

function rememberFrame(record: SelectionRecord, now: number) {
	// Rotate whole generations instead of scanning deleted Map entries for
	// every eviction during a full refresh.
	if (frameStore.size >= FRAME_GENERATION_SIZE && !frameStore.has(record.selectionId)) {
		previousFrames = frameStore;
		frameStore = new Map();
	}
	const existing = frameStore.get(record.selectionId) ?? previousFrames.get(record.selectionId);
	if (existing && existing.expiresAt > now) {
		existing.expiresAt = now + FRAME_STORE_TTL_MS;
		frameStore.set(record.selectionId, existing);
		return;
	}
	for (const key of ["instrumentRef", "longInstrumentRef", "shortInstrumentRef"] as const) {
		if (record[key] && !Object.isFrozen(record[key])) record[key] = Object.freeze({ ...record[key] });
	}
	Object.freeze(record.summary);
	Object.freeze(record);
	frameStore.set(record.selectionId, { record, expiresAt: now + FRAME_STORE_TTL_MS });
}

export function singleSelectionSummary(row: MarketBoardRow, board: MarketBoardQuery["board"], rank?: number): SelectionSnapshotSummary {
	return {
		symbol: row.symbol,
		scope: row.exchange,
		board,
		assetClass: row.assetClass,
		exchange: row.exchange,
		price: row.price,
		fundingRate: row.fundingRate,
		fundingAnnualizedPct: row.fundingAnnualizedPct,
		quoteVolume24h: row.quoteVolume24h,
		oiAt: row.oiAt ?? undefined,
		oiWindowStartAt: row.oiWindowStartAt,
		openInterestBase: row.oiAt != null ? row.openInterestBase : undefined,
		openInterestUsd: row.oiAt != null ? row.openInterestUsd : undefined,
		oiBaseChange15mPct: row.oiBaseChange15mPct,
		oiChange15mPct: row.oiAt != null ? row.oiChange15mPct : undefined,
		spreadBps: row.spreadBps,
		observedAt: row.observedAt,
		rank,
	};
}

export function registerSingleRowSelection(
	row: MarketBoardRow,
	query: MarketBoardQuery,
	rank: number,
	now = Date.now(),
	filterHash = computeFilterHash(query),
): { candidateKey: string; selectionId: string; instrumentRef: InstrumentRef } {
	const instrumentRef =
		row.instrumentRef ??
		buildInstrumentRef({
			venue: row.exchange,
			assetClass: row.assetClass,
			nativeInstrumentId: row.contract,
			underlyingId: row.symbol,
			unitScale: 1,
		});
	const candidateKey = buildSingleCandidateKey(row, "neutral");
	const summary = singleSelectionSummary(row, query.board, rank);
	const selectionId = computeSelectionId(candidateKey, filterHash, summary, [
		instrumentRef, row.bid, row.ask, row.bookAt, row.fundingAt, row.nextFundingTimeMs,
		row.fundingIntervalHours, row.priceChange5m, row.priceChange15m, row.priceChange1h, row.priceChange24h,
		row.openInterestUsd, row.oiChange15mPct, row.basisBps, row.amplitude24hPct, row.rangePos24h,
		row.listedDays, row.curated?.ruleVersion,
	]);
	const record: SelectionRecord = {
		selectionId,
		candidateKey,
		scope: row.exchange,
		board: query.board,
		assetClass: row.assetClass,
		symbol: row.symbol,
		filterHash,
		rank,
		selectedAt: now,
		observedAt: row.observedAt,
		instrumentRef,
		summary,
	};
	rememberFrame(record, now);
	return { candidateKey, selectionId, instrumentRef };
}

export function registerCrossRowSelection(
	row: CrossExchangeArbRow,
	query: MarketBoardQuery,
	rank: number,
	longInstrumentRef?: InstrumentRef,
	shortInstrumentRef?: InstrumentRef,
	now = Date.now(),
	filterHash = computeFilterHash(query),
): { candidateKey: string; selectionId: string } {
	const board: "cross_arb" | "cross_spread" = query.board === "cross_spread" ? "cross_spread" : "cross_arb";
	return registerPreparedSelection(prepareCrossSelection(row, board, longInstrumentRef, shortInstrumentRef), rank, now, filterHash);
}

// Alternate directions share the public quotes and cost model across filters. The worker
// computes the quote-dependent part once and transfers only what resolving an ID needs.
export function prepareCrossSelection(
	row: CrossExchangeArbRow, board: "cross_arb" | "cross_spread",
	longInstrumentRef = row.longInstrumentRef, shortInstrumentRef = row.shortInstrumentRef,
) {
	const candidateKey = buildCrossCandidateKey(row.symbol, row.longExchange, row.shortExchange, board);
	const summary: SelectionSnapshotSummary = {
		symbol: row.symbol,
		scope: "cross",
		board,
		assetClass: "crypto_perp",
		longExchange: row.longExchange,
		shortExchange: row.shortExchange,
		entryPriceSpreadBps: row.entryPriceSpreadBps,
		maxPriceSpreadBps: row.maxPriceSpreadBps,
		dailyFundingSpreadPct: row.dailyFundingSpreadPct,
		annualizedSpreadPct: row.annualizedSpreadPct,
		minLegVolume24h: row.minLegVolume24h,
		liquidityGrade: row.liquidityGrade,
		settlementMismatch: row.settlementMismatch,
		observedAt: row.observedAt,
	};
	const digest = createHash("sha256").update(JSON.stringify([
		candidateKey, summary, longInstrumentRef, shortInstrumentRef, row.venues[row.longExchange], row.venues[row.shortExchange],
		row.longFundingRate, row.shortFundingRate, row.curated?.ruleVersion,
		row.curated?.nextWindowFundingBps, row.curated?.continuationFundingBps,
	])).digest("hex");
	return { candidateKey, longInstrumentRef, shortInstrumentRef, summary, digest };
}

// Worker responses may share one quote across 32 filters. Keep one frozen
// copy per prepared direction and rank. Filter, ID and timestamps stay private
// to each receipt. A changed rank replaces this entry without mutating old IDs.
type PreparedSelection = ReturnType<typeof prepareCrossSelection>;
type FrozenQuote = Pick<SelectionRecord, "summary" | "longInstrumentRef" | "shortInstrumentRef">;
const frozenQuotes = new WeakMap<PreparedSelection, FrozenQuote>();

export function registerPreparedSelection(
	input: PreparedSelection, rank: number, now: number, filterHash: string,
) {
	const { candidateKey, longInstrumentRef, shortInstrumentRef, summary, digest } = input;
	let quote = frozenQuotes.get(input);
	if (!quote || quote.summary.rank !== rank) {
		quote = {
			longInstrumentRef: longInstrumentRef && Object.freeze({ ...longInstrumentRef }),
			shortInstrumentRef: shortInstrumentRef && Object.freeze({ ...shortInstrumentRef }),
			summary: Object.freeze({ ...summary, rank }),
		};
		frozenQuotes.set(input, quote);
	}
	const id = createHash("sha256").update(`${digest}:${filterHash}:${rank}`).digest("hex").slice(0, 24);
	const selectionId = `sel_${id}`;
	rememberFrame({
		selectionId, candidateKey, scope: "cross", board: summary.board, assetClass: "crypto_perp",
		symbol: summary.symbol, filterHash, rank, selectedAt: now, observedAt: summary.observedAt,
		longInstrumentRef: quote.longInstrumentRef, shortInstrumentRef: quote.shortInstrumentRef, summary: quote.summary,
	}, now);
	return { candidateKey, selectionId };
}

export function lookupSelection(
	selectionId: string,
	principalKey = "default",
	now = Date.now(),
): SelectionRecord | null {
	const userMap = lruTouch(sessionStore, principalKey);
	if (userMap) {
		const hit = lruTouch(userMap, selectionId);
		if (hit && hit.expiresAt > now) return hit.record;
		if (hit) userMap.delete(selectionId);
	}
	const frameHit = frameStore.get(selectionId) ?? previousFrames.get(selectionId);
	if (frameHit && frameHit.expiresAt > now) return frameHit.record;
	if (frameHit) {
		frameStore.delete(selectionId);
		previousFrames.delete(selectionId);
	}
	return null;
}

export function promoteSelection(
	selectionId: string,
	principalKey = "default",
	now = Date.now(),
): SelectionRecord | null {
	const record = lookupSelection(selectionId, principalKey, now);
	if (!record) return null;
	let userMap = lruTouch(sessionStore, principalKey);
	if (!userMap) {
		userMap = new Map();
		lruSet(sessionStore, principalKey, userMap, SESSION_STORE_MAX_PRINCIPALS);
	} else {
		pruneExpired(userMap, now);
	}
	lruSet(userMap, selectionId, { record, expiresAt: now + SESSION_STORE_TTL_MS }, SESSION_STORE_MAX_ITEMS);
	return record;
}

export function parseSelectionResolveRequest(raw: unknown): SelectionResolveRequest {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
		throw new Error("解析请求必须为 JSON 对象");
	}
	const body = raw as Record<string, unknown>;
	for (const key of Object.keys(body)) {
		if (!ALLOWED_RESOLVE_KEYS.has(key)) {
			throw new Error(`不允许的请求字段: ${key}`);
		}
	}

	const selectionIds: string[] = [];
	const seenIds = new Set<string>();
	if (body.selectionIds !== undefined) {
		if (!Array.isArray(body.selectionIds)) {
			throw new Error("selectionIds 必须为数组");
		}
		if (body.selectionIds.length > MAX_RESOLVE_ITEMS) {
			throw new Error(`单次最多解析 ${MAX_RESOLVE_ITEMS} 个候选标识`);
		}
		for (const rawId of body.selectionIds) {
			const id = String(rawId || "").trim();
			if (!/^sel_[a-f0-9]{10,32}$/.test(id)) {
				throw new Error("包含无效的候选标识格式");
			}
			if (seenIds.has(id)) continue;
			seenIds.add(id);
			selectionIds.push(id);
		}
	}

	const legacySymbols: string[] = [];
	const seenSyms = new Set<string>();
	if (body.legacySymbols !== undefined) {
		if (!Array.isArray(body.legacySymbols)) {
			throw new Error("legacySymbols 必须为数组");
		}
		if (body.legacySymbols.length > MAX_RESOLVE_ITEMS) {
			throw new Error(`单次最多解析 ${MAX_RESOLVE_ITEMS} 个币种`);
		}
		for (const rawSym of body.legacySymbols) {
			const sym = normalizeBoardSymbol(rawSym);
			if (!sym) throw new Error("包含无效的合约名称格式");
			if (seenSyms.has(sym)) continue;
			seenSyms.add(sym);
			legacySymbols.push(sym);
		}
	}

	if (!selectionIds.length && !legacySymbols.length) {
		throw new Error("请提供至少 1 个待解析的候选标识");
	}
	if (selectionIds.length + legacySymbols.length > MAX_RESOLVE_ITEMS) {
		throw new Error(`单次最多解析 ${MAX_RESOLVE_ITEMS} 个候选`);
	}

	let scope: MarketBoardScope | undefined;
	if (body.scope !== undefined) {
		const s = String(body.scope).trim().toLowerCase();
		if (!VALID_SCOPES.has(s)) throw new Error("无效的 scope 参数");
		scope = s as MarketBoardScope;
	}
	let board: BoardCategory | undefined;
	if (body.board !== undefined) {
		const b = String(body.board).trim().toLowerCase();
		if (!VALID_BOARDS.has(b)) throw new Error("无效的 board 参数");
		board = b as BoardCategory;
	}
	let assetClass: "crypto_perp" | "us_equity" | undefined;
	if (body.assetClass !== undefined) {
		if (body.assetClass !== "crypto_perp" && body.assetClass !== "us_equity") {
			throw new Error("无效的 assetClass 参数");
		}
		assetClass = body.assetClass;
	}
	return { selectionIds, legacySymbols, scope, board, assetClass };
}

export function buildResolveResponse(items: SelectionResolveItem[], now = Date.now()): SelectionResolveResponse {
	return {
		requestId: `req_${randomUUID().slice(0, 12)}`,
		contractVersion: 2,
		asOf: now,
		items,
	};
}
