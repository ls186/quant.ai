/**
 * Pure Paper Arbitrage Workbench API (`/api/arb-paper/*` — M2.2a, v2 Section 7 & 10.1).
 *
 * Security & Isolation Guarantees:
 * - Zero exchange credentials, zero request signing, zero live execution endpoints.
 * - Reads only public market-board snapshots (or explicit client-supplied paper specs/books)
 *   and writes simulated receipts strictly to the dedicated `arb-paper.db` storage (`arb_paper_runs`).
 * - Never writes to main `trading.db`.
 * - Per-principal isolation on `GET /runs` and `GET /runs/:id`.
 * - Bounded JSON body parsing (413 on oversize), strict schema allowlist, non-executable `paper_only` markers.
 */

import { createHash, randomUUID } from "node:crypto";
import type { Client } from "@libsql/client";
import { type Context, Hono } from "hono";
import { parseDecimal } from "../services/arbPaper/decimalMath";
import {
	buildPaperArbPreview,
	getDedicatedPaperArbDb,
	getPaperArbRun,
	listPaperArbRuns,
	savePaperArbRun,
	simulatePaperArbExecution,
} from "../services/arbPaper/simulator";
import {
	type ArbVenue,
	DEFAULT_ARB_RESIDUAL_LIMITS,
	type OrderbookLevel,
	type SizingAlignInput,
	type VenueContractSpec,
} from "../services/arbPaper/sizingAligner";
import { fetchAllVenuesBoardSnapshots, MAX_QUOTE_AGE_MS, recent } from "../services/marketBoards/publicFeeds";
import { normalizeBoardSymbol } from "../services/marketBoards/selectionStore";
import type { MarketBoardExchange, MarketBoardRow } from "../services/marketBoards/types";

const MAX_PAPER_BODY_BYTES = 32_768;
const ALLOWED_VENUES = new Set<ArbVenue>(["binance", "okx", "gate"]);

const ALLOWED_PREVIEW_KEYS = new Set([
	"economicSymbol",
	"symbol",
	"longExchange",
	"shortExchange",
	"longSpec",
	"shortSpec",
	"longAsks",
	"shortBids",
	"longBestBid",
	"shortBestAsk",
	"longMarkPrice",
	"shortMarkPrice",
	"targetNotionalUsdt",
	"slippageBps",
	"shortConservativeUpperPrice",
	"shortUpperBufferBps",
	"residualLimits",
	"maxRelativeResidualPct",
	"maxAbsoluteResidualUsdt",
	"minUtilizationPct",
	"maxSearchBudget",
	"stressShockPct",
	"longAvailableBalanceUsdt",
	"shortAvailableBalanceUsdt",
	"longLeverage",
	"shortLeverage",
	"previewTtlMs",
]);

const ALLOWED_SIMULATE_KEYS = new Set([
	...ALLOWED_PREVIEW_KEYS,
	"seed",
	"bookStressFactor",
]);

class PaperPayloadTooLargeError extends Error {}

function derivePrincipalKey(c: Context): string {
	const raw = c.req.header("Authorization") || c.req.header("Cookie") || "anon";
	return createHash("sha256").update(raw).digest("hex").slice(0, 16);
}

async function readBoundedJson(c: Context, maxBytes = MAX_PAPER_BODY_BYTES): Promise<Record<string, unknown>> {
	const contentLen = Number(c.req.header("Content-Length"));
	if (Number.isFinite(contentLen) && contentLen > maxBytes) {
		throw new PaperPayloadTooLargeError("请求体过大");
	}
	const bodyStream = c.req.raw.body;
	if (!bodyStream) {
		const text = await c.req.text();
		if (Buffer.byteLength(text, "utf8") > maxBytes) throw new PaperPayloadTooLargeError("请求体过大");
		const parsed = JSON.parse(text);
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("请求体必须为 JSON 对象");
		return parsed as Record<string, unknown>;
	}
	const reader = bodyStream.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			if (!value) continue;
			total += value.byteLength;
			if (total > maxBytes) {
				await reader.cancel().catch(() => {});
				throw new PaperPayloadTooLargeError("请求体过大");
			}
			chunks.push(value);
		}
	} finally {
		reader.releaseLock();
	}
	const text = Buffer.concat(chunks.map((ch) => Buffer.from(ch.buffer, ch.byteOffset, ch.byteLength))).toString("utf8");
	const parsed = JSON.parse(text);
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("请求体必须为 JSON 对象");
	return parsed as Record<string, unknown>;
}

/**
 * Derive realistic default contract specs & synthetic conservative depth ladder
 * from public market-board snapshots when caller uses quick-preview mode without raw L2 books.
 * Always annotates `dataGaps` explicitly so callers never mistake top-of-book estimates for full L2 depth.
 */
function inferSpecAndDepthFromPublicRow(
	exchange: ArbVenue,
	symbol: string,
	row: MarketBoardRow | undefined,
	side: "BUY" | "SELL",
	availableBalanceUsdt: number,
	leverage: number,
	dataGaps: string[],
): { spec: VenueContractSpec; levels: OrderbookLevel[]; bestCounterPrice: number | null; markPrice: number | null } {
	const price = row && row.price > 0 ? row.price : 0;
	const hasAsk = Boolean(row?.ask && row.ask > 0);
	const hasBid = Boolean(row?.bid && row.bid > 0);
	const bestAsk = hasAsk ? row!.ask! : price;
	const bestBid = hasBid ? row!.bid! : price;
	if (price > 0 && ((side === "BUY" && !hasAsk) || (side === "SELL" && !hasBid))) {
		dataGaps.push(`missing_top_of_book_fallback_to_last_price:${exchange}`);
	}
	dataGaps.push(`inferred_contract_spec_not_live_metadata:${exchange}`);

	// Infer sensible tick & contract precision for quick public paper preview
	const priceTick = price >= 10_000 ? "0.1"
		: price >= 100 ? "0.01"
		: price >= 1 ? "0.001"
		: price >= 0.01 ? "0.00001"
		: "0.0000001";

	// Venue-authentic native unit conventions (Binance=base, OKX/Gate=contracts)
	let nativeUnit: "base" | "contract" = "base";
	let contractSize = "1";
	let qtyStep = price >= 10_000 ? "0.001" : price >= 100 ? "0.01" : price >= 1 ? "0.1" : "1";
	if (exchange === "okx") {
		nativeUnit = "contract";
		contractSize = price >= 10_000 ? "0.01" : price >= 100 ? "0.1" : price >= 1 ? "1" : "10";
		qtyStep = "0.01";
	} else if (exchange === "gate") {
		nativeUnit = "contract";
		contractSize = price >= 10_000 ? "0.0001" : price >= 100 ? "0.01" : price >= 1 ? "0.1" : "1";
		qtyStep = "1";
	}

	const contractId = exchange === "binance"
		? `${symbol}USDT`
		: exchange === "okx"
			? `${symbol}-USDT-SWAP`
			: `${symbol}_USDT`;

	const spec: VenueContractSpec = {
		exchange,
		baseAsset: symbol,
		quoteAsset: "USDT",
		linear: true,
		contractId,
		nativeUnit,
		contractSize,
		underlyingScale: "1",
		qtyStep,
		minQty: qtyStep,
		maxQty: "10000000",
		minNotionalUsdt: exchange === "binance" ? "5" : "1",
		priceTick,
		ruleVersion: `public-inferred-${exchange}-v1`,
		status: price > 0 ? "TRADING" : "HALTED",
		takerFeeBps: exchange === "binance" ? 4.5 : exchange === "okx" ? 5 : 5,
		makerFeeBps: 2,
		maintenanceMarginRate: 0.005,
		maxLeverage: 20,
		riskTierLimitUsdt: 250_000,
		availableBalanceUsdt,
		unsettledFundingUsdt: 0,
		leverage,
		fundingIntervalHours: row?.fundingIntervalHours ?? 8,
		nextFundingTimeMs: row?.nextFundingTimeMs ?? null,
		fundingRate: row?.fundingRate ?? null,
	};

	const levels: OrderbookLevel[] = [];
	const refPx = side === "BUY" ? bestAsk : bestBid;
	if (refPx > 0) {
		// Conservative synthetic depth ladder derived from 24h quote volume (explicitly disclosed in dataGaps)
		const vol24h = row?.quoteVolume24h && row.quoteVolume24h > 0 ? row.quoteVolume24h : 5_000_000;
		const topLevelNotional = Math.max(1_000, Math.min(250_000, vol24h * 0.0005));
		const stepBps = [0, 2, 5, 10, 20];
		for (let i = 0; i < stepBps.length; i++) {
			const mult = side === "BUY" ? (1 + stepBps[i] / 10000) : (1 - stepBps[i] / 10000);
			const lvPx = refPx * mult;
			if (lvPx <= 0) continue;
			const lvNotional = topLevelNotional * (1 + i * 0.6);
			const lvBaseQty = lvNotional / lvPx;
			levels.push({
				price: lvPx.toFixed(8).replace(/\.?0+$/, ""),
				qty: lvBaseQty.toFixed(6).replace(/\.?0+$/, ""),
				qtyUnit: "base",
			});
		}
		dataGaps.push(`estimated_depth_ladder_from_public_top_of_book:${exchange}`);
	} else {
		dataGaps.push(`missing_public_quote:${exchange}:${symbol}`);
	}
	if (row && !recent(row.bookAt ?? row.observedAt, MAX_QUOTE_AGE_MS)) {
		dataGaps.push(`stale_public_quote:${exchange}`);
	}
	return {
		spec,
		levels,
		bestCounterPrice: side === "BUY" ? (bestBid > 0 ? bestBid : null) : (bestAsk > 0 ? bestAsk : null),
		markPrice: row?.markPrice && row.markPrice > 0 ? row.markPrice : null,
	};
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
	return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

function assertDecimalField(val: unknown, field: string, positive = true): string {
	if (typeof val !== "number" && typeof val !== "string") {
		throw new PaperValidationError(`字段 ${field} 必须为有效十进制数值`, 422);
	}
	const str = String(val).trim();
	if (!str || str.length > 36) {
		throw new PaperValidationError(`字段 ${field} 长度超出安全上限`, 422);
	}
	try {
		const dec = parseDecimal(str);
		if (dec.scale > 18) throw new PaperValidationError(`字段 ${field} 小数位数不得超过 18 位`, 422);
		if (positive && dec.value <= 0n) throw new PaperValidationError(`字段 ${field} 必须为正数`, 422);
		if (!positive && dec.value < 0n) throw new PaperValidationError(`字段 ${field} 不得为负数`, 422);
	} catch (err) {
		if (err instanceof PaperValidationError) throw err;
		throw new PaperValidationError(`字段 ${field} 不是合法十进制数`, 422);
	}
	return str;
}

function validateExplicitSpec(raw: Record<string, unknown>, label: string): VenueContractSpec {
	const exchange = String(raw.exchange ?? "").toLowerCase() as ArbVenue;
	if (!ALLOWED_VENUES.has(exchange)) {
		throw new PaperValidationError(`${label}.exchange 仅支持 binance / okx / gate`, 422);
	}
	const baseAsset = normalizeBoardSymbol(String(raw.baseAsset ?? ""));
	if (!baseAsset) throw new PaperValidationError(`${label}.baseAsset 缺失或无效`, 422);
	const quoteAsset = String(raw.quoteAsset ?? "").trim().toUpperCase();
	if (!quoteAsset) throw new PaperValidationError(`${label}.quoteAsset 缺失`, 422);
	if (typeof raw.linear !== "boolean") throw new PaperValidationError(`${label}.linear 必须为布尔值`, 422);
	const contractId = String(raw.contractId ?? "").trim();
	if (!contractId || contractId.length > 48) throw new PaperValidationError(`${label}.contractId 缺失或过长`, 422);
	const nativeUnit = raw.nativeUnit === "contract" ? "contract" : raw.nativeUnit === "base" ? "base" : null;
	if (!nativeUnit) throw new PaperValidationError(`${label}.nativeUnit 必须为 base 或 contract`, 422);
	const contractSize = assertDecimalField(raw.contractSize, `${label}.contractSize`, true);
	const underlyingScale = raw.underlyingScale !== undefined ? assertDecimalField(raw.underlyingScale, `${label}.underlyingScale`, true) : "1";
	const qtyStep = assertDecimalField(raw.qtyStep, `${label}.qtyStep`, true);
	const minQty = assertDecimalField(raw.minQty, `${label}.minQty`, false);
	const maxQty = assertDecimalField(raw.maxQty, `${label}.maxQty`, true);
	const minNotionalUsdt = assertDecimalField(raw.minNotionalUsdt ?? "0", `${label}.minNotionalUsdt`, false);
	const priceTick = assertDecimalField(raw.priceTick, `${label}.priceTick`, true);
	const status = String(raw.status ?? "TRADING").toUpperCase();
	if (!["TRADING", "MAINTENANCE", "DELISTING", "HALTED"].includes(status)) {
		throw new PaperValidationError(`${label}.status 不支持`, 422);
	}
	const takerFeeBps = Number(raw.takerFeeBps ?? 5);
	const mmr = Number(raw.maintenanceMarginRate ?? 0.005);
	const maxLev = Number(raw.maxLeverage ?? 20);
	const riskTier = Number(raw.riskTierLimitUsdt ?? 250_000);
	const availBal = Number(raw.availableBalanceUsdt);
	const leverage = Number(raw.leverage);
	if (!Number.isFinite(takerFeeBps) || takerFeeBps < 0 || takerFeeBps > 500) throw new PaperValidationError(`${label}.takerFeeBps 无效`, 422);
	if (!Number.isFinite(mmr) || mmr < 0 || mmr > 0.5) throw new PaperValidationError(`${label}.maintenanceMarginRate 无效`, 422);
	if (!Number.isFinite(maxLev) || maxLev <= 0 || maxLev > 125) throw new PaperValidationError(`${label}.maxLeverage 无效`, 422);
	if (!Number.isFinite(riskTier) || riskTier < 0) throw new PaperValidationError(`${label}.riskTierLimitUsdt 无效`, 422);
	if (!Number.isFinite(availBal) || availBal < 0) throw new PaperValidationError(`${label}.availableBalanceUsdt 必须为非负有限数`, 422);
	if (!Number.isFinite(leverage) || leverage <= 0 || leverage > 125) throw new PaperValidationError(`${label}.leverage 必须为有效正数`, 422);

	return {
		exchange,
		baseAsset,
		quoteAsset,
		linear: raw.linear,
		contractId,
		nativeUnit,
		contractSize,
		underlyingScale,
		qtyStep,
		minQty,
		maxQty,
		minNotionalUsdt,
		priceTick,
		ruleVersion: String(raw.ruleVersion ?? "custom-v1").slice(0, 48),
		status: status as VenueContractSpec["status"],
		takerFeeBps,
		makerFeeBps: raw.makerFeeBps !== undefined ? Number(raw.makerFeeBps) : undefined,
		maintenanceMarginRate: mmr,
		maxLeverage: maxLev,
		riskTierLimitUsdt: riskTier,
		availableBalanceUsdt: availBal,
		unsettledFundingUsdt: raw.unsettledFundingUsdt !== undefined && Number.isFinite(Number(raw.unsettledFundingUsdt)) ? Number(raw.unsettledFundingUsdt) : 0,
		leverage,
		fundingIntervalHours: raw.fundingIntervalHours != null ? Number(raw.fundingIntervalHours) : null,
		nextFundingTimeMs: raw.nextFundingTimeMs != null ? Number(raw.nextFundingTimeMs) : null,
		fundingRate: raw.fundingRate != null ? Number(raw.fundingRate) : null,
	};
}

function validateOrderbookLevels(raw: unknown, label: string): OrderbookLevel[] {
	if (!Array.isArray(raw)) throw new PaperValidationError(`${label} 必须为数组`, 422);
	if (raw.length > 200) throw new PaperValidationError(`${label} 档位数量不得超过 200`, 422);
	return raw.map((lv, i) => {
		if (!isPlainObject(lv)) throw new PaperValidationError(`${label}[${i}] 必须为对象`, 422);
		const price = assertDecimalField(lv.price, `${label}[${i}].price`, true);
		const qty = assertDecimalField(lv.qty, `${label}[${i}].qty`, true);
		const qtyUnit = lv.qtyUnit === "base" ? "base" : "native";
		return { price, qty, qtyUnit };
	});
}

async function resolvePaperSizingInput(
	body: Record<string, unknown>,
	deps: { fetchAllSnapshots?: typeof fetchAllVenuesBoardSnapshots } = {},
): Promise<{ input: SizingAlignInput; dataGaps: string[] }> {
	const dataGaps: string[] = [];
	const targetNotionalUsdt = Number(body.targetNotionalUsdt ?? 1000);
	if (!Number.isFinite(targetNotionalUsdt) || targetNotionalUsdt <= 0 || targetNotionalUsdt > 10_000_000) {
		throw new PaperValidationError("targetNotionalUsdt 必须为有效正数（≤ 10,000,000 USDT）", 422);
	}
	const slippageBps = Number(body.slippageBps ?? 15);
	if (!Number.isFinite(slippageBps) || slippageBps < 0 || slippageBps > 500) {
		throw new PaperValidationError("slippageBps 必须在 0 到 500 之间", 422);
	}
	const residualObj = isPlainObject(body.residualLimits) ? body.residualLimits : {};
	const maxRel = Number(residualObj.maxRelativeResidualPct ?? body.maxRelativeResidualPct ?? DEFAULT_ARB_RESIDUAL_LIMITS.maxRelativeResidualPct);
	const maxAbs = Number(residualObj.maxAbsoluteResidualUsdt ?? body.maxAbsoluteResidualUsdt ?? DEFAULT_ARB_RESIDUAL_LIMITS.maxAbsoluteResidualUsdt);
	if (!Number.isFinite(maxRel) || maxRel < 0 || maxRel > 50 || !Number.isFinite(maxAbs) || maxAbs < 0 || maxAbs > 100_000) {
		throw new PaperValidationError("残余限额参数无效", 422);
	}
	const minUtilizationPct = Number(body.minUtilizationPct ?? 0);
	if (!Number.isFinite(minUtilizationPct) || minUtilizationPct < 0 || minUtilizationPct > 100) {
		throw new PaperValidationError("minUtilizationPct 必须在 0 到 100 之间", 422);
	}
	// Cap API-layer search budget <= 20,000 to protect host event loop (P1-4)
	let maxSearchBudget: number | undefined;
	if (body.maxSearchBudget !== undefined) {
		const b = Number(body.maxSearchBudget);
		if (!Number.isInteger(b) || b < 1 || b > 20_000) {
			throw new PaperValidationError("maxSearchBudget 必须为 1 到 20000 之间的整数", 422);
		}
		maxSearchBudget = b;
	}

	// Mode A: Full explicit specs & books supplied (strict schema validation + RangeError protection)
	if (body.longSpec !== undefined || body.shortSpec !== undefined) {
		if (!isPlainObject(body.longSpec) || !isPlainObject(body.shortSpec)) {
			throw new PaperValidationError("显式试算模式需同时提供合法的 longSpec 与 shortSpec 对象", 422);
		}
		const longSpec = validateExplicitSpec(body.longSpec, "longSpec");
		const shortSpec = validateExplicitSpec(body.shortSpec, "shortSpec");
		if (longSpec.exchange === shortSpec.exchange) {
			throw new PaperValidationError("跨所套利的多空交易所必须不同", 422);
		}
		const economicSymbol = normalizeBoardSymbol(String(body.economicSymbol ?? body.symbol ?? longSpec.baseAsset ?? ""));
		if (!economicSymbol) throw new PaperValidationError("缺少有效标的 economicSymbol", 422);
		const longAsks = validateOrderbookLevels(body.longAsks ?? [], "longAsks");
		const shortBids = validateOrderbookLevels(body.shortBids ?? [], "shortBids");
		const optDec = (v: unknown, name: string) => (v != null ? assertDecimalField(v, name, true) : undefined);
		return {
			input: {
				economicSymbol,
				longSpec,
				shortSpec,
				longAsks,
				shortBids,
				longBestBid: optDec(body.longBestBid, "longBestBid"),
				shortBestAsk: optDec(body.shortBestAsk, "shortBestAsk"),
				longMarkPrice: optDec(body.longMarkPrice, "longMarkPrice"),
				shortMarkPrice: optDec(body.shortMarkPrice, "shortMarkPrice"),
				targetNotionalUsdt,
				slippageBps,
				shortConservativeUpperPrice: optDec(body.shortConservativeUpperPrice, "shortConservativeUpperPrice"),
				shortUpperBufferBps: body.shortUpperBufferBps !== undefined ? Number(body.shortUpperBufferBps) : undefined,
				residualLimits: { maxRelativeResidualPct: maxRel, maxAbsoluteResidualUsdt: maxAbs },
				minUtilizationPct,
				maxSearchBudget,
				stressShockPct: body.stressShockPct !== undefined ? Number(body.stressShockPct) : undefined,
				previewTtlMs: body.previewTtlMs !== undefined ? Number(body.previewTtlMs) : undefined,
			},
			dataGaps,
		};
	}

	// Mode B: Quick public-snapshot mode using symbol + longExchange + shortExchange
	const economicSymbol = normalizeBoardSymbol(String(body.economicSymbol ?? body.symbol ?? ""));
	const longExchange = String(body.longExchange ?? "binance").toLowerCase() as ArbVenue;
	const shortExchange = String(body.shortExchange ?? "okx").toLowerCase() as ArbVenue;
	if (!economicSymbol) {
		throw new PaperValidationError("缺少有效的标的符号 (symbol / economicSymbol)", 422);
	}
	if (!ALLOWED_VENUES.has(longExchange) || !ALLOWED_VENUES.has(shortExchange)) {
		throw new PaperValidationError("多空交易所仅支持 binance / okx / gate", 422);
	}
	if (longExchange === shortExchange) {
		throw new PaperValidationError("跨所套利的多空交易所必须不同", 422);
	}

	const rawLongAvail = body.longAvailableBalanceUsdt !== undefined ? Number(body.longAvailableBalanceUsdt) : Math.max(targetNotionalUsdt, 2000);
	const rawShortAvail = body.shortAvailableBalanceUsdt !== undefined ? Number(body.shortAvailableBalanceUsdt) : Math.max(targetNotionalUsdt, 2000);
	const rawLongLev = body.longLeverage !== undefined ? Number(body.longLeverage) : 3;
	const rawShortLev = body.shortLeverage !== undefined ? Number(body.shortLeverage) : 3;
	if (!Number.isFinite(rawLongAvail) || rawLongAvail <= 0 || rawLongAvail > 100_000_000) {
		throw new PaperValidationError("多腿虚拟可用余额必须为有效正数", 422);
	}
	if (!Number.isFinite(rawShortAvail) || rawShortAvail <= 0 || rawShortAvail > 100_000_000) {
		throw new PaperValidationError("空腿虚拟可用余额必须为有效正数", 422);
	}
	if (!Number.isFinite(rawLongLev) || rawLongLev <= 0 || rawLongLev > 20 || !Number.isFinite(rawShortLev) || rawShortLev <= 0 || rawShortLev > 20) {
		throw new PaperValidationError("纸面杠杆参数必须在 1 到 20 之间", 422);
	}

	const snaps = await (deps.fetchAllSnapshots ?? fetchAllVenuesBoardSnapshots)();
	const longRow = snaps[longExchange as MarketBoardExchange]?.rows.find((r) => r.symbol === economicSymbol && r.assetClass === "crypto_perp");
	const shortRow = snaps[shortExchange as MarketBoardExchange]?.rows.find((r) => r.symbol === economicSymbol && r.assetClass === "crypto_perp");

	const longBuilt = inferSpecAndDepthFromPublicRow(longExchange, economicSymbol, longRow, "BUY", rawLongAvail, rawLongLev, dataGaps);
	const shortBuilt = inferSpecAndDepthFromPublicRow(shortExchange, economicSymbol, shortRow, "SELL", rawShortAvail, rawShortLev, dataGaps);

	return {
		input: {
			economicSymbol,
			longSpec: longBuilt.spec,
			shortSpec: shortBuilt.spec,
			longAsks: longBuilt.levels,
			shortBids: shortBuilt.levels,
			longBestBid: longBuilt.bestCounterPrice,
			shortBestAsk: shortBuilt.bestCounterPrice,
			longMarkPrice: longBuilt.markPrice,
			shortMarkPrice: shortBuilt.markPrice,
			targetNotionalUsdt,
			slippageBps,
			residualLimits: { maxRelativeResidualPct: maxRel, maxAbsoluteResidualUsdt: maxAbs },
			minUtilizationPct,
			maxSearchBudget,
			stressShockPct: body.stressShockPct !== undefined ? Number(body.stressShockPct) : undefined,
			previewTtlMs: body.previewTtlMs !== undefined ? Number(body.previewTtlMs) : undefined,
		},
		dataGaps,
	};
}

class PaperValidationError extends Error {
	readonly status: 400 | 422;
	constructor(message: string, status: 400 | 422 = 422) {
		super(message);
		this.status = status;
	}
}

export interface ArbPaperRoutesOptions {
	/** Dedicated isolated paper-arbitrage DB (defaults to `data/arb-paper.db`, NEVER main `trading.db`). */
	paperDb?: Pick<Client, "execute">;
	isConfigReadOnly?: () => boolean;
	resolvePrincipalKey?: (c: Context) => string;
	fetchAllSnapshots?: typeof fetchAllVenuesBoardSnapshots;
}

/**
 * Pure Paper Arbitrage Workbench routes mounted at `/api/arb-paper`.
 */
export function createArbPaperRoutes(
	authorize: (context: Context) => Response | undefined,
	options: ArbPaperRoutesOptions = {},
) {
	const app = new Hono();
	const getDb = () => options.paperDb ?? getDedicatedPaperArbDb();
	const principalOf = (c: Context) => (options.resolvePrincipalKey ? options.resolvePrincipalKey(c) : derivePrincipalKey(c));

	function checkWritable(c: Context): Response | undefined {
		const isReadOnly = options.isConfigReadOnly
			? options.isConfigReadOnly()
			: (process.env.CONFIG_READ_ONLY === "true" || process.env.QUANT_CONFIG_READ_ONLY === "true");
		if (isReadOnly) {
			return c.json({ success: false, message: "当前为配置只读态，禁止写入纸面模拟账本（可继续只读预览）" }, 403);
		}
		return undefined;
	}

	app.post("/preview", async (c) => {
		const denied = authorize(c);
		if (denied) return denied;

		let body: Record<string, unknown>;
		try {
			body = await readBoundedJson(c);
		} catch (err) {
			if (err instanceof PaperPayloadTooLargeError) {
				return c.json({ success: false, message: "试算请求体过大" }, 413);
			}
			return c.json({ success: false, message: "请求体必须为合法 JSON 对象" }, 400);
		}
		for (const key of Object.keys(body)) {
			if (!ALLOWED_PREVIEW_KEYS.has(key)) {
				return c.json({ success: false, message: `不允许传入未声明字段: ${key}` }, 400);
			}
		}

		try {
			const { input, dataGaps } = await resolvePaperSizingInput(body, { fetchAllSnapshots: options.fetchAllSnapshots });
			const plan = buildPaperArbPreview(input, dataGaps);
			c.header("Cache-Control", "no-store");
			return c.json({
				success: true,
				requestId: `req_${randomUUID().slice(0, 12)}`,
				contractVersion: 2,
				asOf: Date.now(),
				coverage: plan.dataGaps.length === 0 ? "complete" : "partial",
				reasonCodes: plan.alignment.blockingReasons,
				data: plan,
			});
		} catch (err) {
			if (err instanceof PaperValidationError) {
				return c.json({ success: false, message: err.message }, err.status);
			}
			if (err instanceof RangeError || err instanceof TypeError) {
				return c.json({ success: false, message: "参数精度或格式超出安全范围" }, 422);
			}
			return c.json({ success: false, message: "纸面套利试算失败" }, 500);
		}
	});

	app.post("/simulate", async (c) => {
		const denied = authorize(c);
		if (denied) return denied;
		const locked = checkWritable(c);
		if (locked) return locked;

		let body: Record<string, unknown>;
		try {
			body = await readBoundedJson(c);
		} catch (err) {
			if (err instanceof PaperPayloadTooLargeError) {
				return c.json({ success: false, message: "模拟请求体过大" }, 413);
			}
			return c.json({ success: false, message: "请求体必须为合法 JSON 对象" }, 400);
		}
		for (const key of Object.keys(body)) {
			if (!ALLOWED_SIMULATE_KEYS.has(key)) {
				return c.json({ success: false, message: `不允许传入未声明字段: ${key}` }, 400);
			}
		}

		const seed = body.seed !== undefined ? Number(body.seed) : undefined;
		if (seed !== undefined && (!Number.isInteger(seed) || seed < 0 || seed > 0xffffffff)) {
			return c.json({ success: false, message: "随机种子 seed 必须为 0 到 4294967295 的整数" }, 422);
		}
		const bookStressFactor = body.bookStressFactor !== undefined ? Number(body.bookStressFactor) : undefined;
		if (bookStressFactor !== undefined && (!Number.isFinite(bookStressFactor) || bookStressFactor < 0 || bookStressFactor > 1)) {
			return c.json({ success: false, message: "bookStressFactor 必须在 0 到 1 之间" }, 422);
		}

		try {
			const { input, dataGaps } = await resolvePaperSizingInput(body, { fetchAllSnapshots: options.fetchAllSnapshots });
			const run = simulatePaperArbExecution(input, { seed, bookStressFactor, dataGaps });
			const principalKey = principalOf(c);
			await savePaperArbRun(getDb(), principalKey, run);
			c.header("Cache-Control", "no-store");
			return c.json({
				success: true,
				requestId: `req_${randomUUID().slice(0, 12)}`,
				contractVersion: 2,
				asOf: Date.now(),
				coverage: run.dataGaps.length === 0 ? "complete" : "partial",
				reasonCodes: run.alignment.blockingReasons,
				data: run,
			}, 201);
		} catch (err) {
			if (err instanceof PaperValidationError) {
				return c.json({ success: false, message: err.message }, err.status);
			}
			if (err instanceof RangeError || err instanceof TypeError) {
				return c.json({ success: false, message: "参数精度或格式超出安全范围" }, 422);
			}
			return c.json({ success: false, message: "纸面撮合模拟失败" }, 500);
		}
	});

	app.get("/runs", async (c) => {
		const denied = authorize(c);
		if (denied) return denied;
		const principalKey = principalOf(c);
		const limit = Number(c.req.query("limit") ?? 20);
		try {
			const runs = await listPaperArbRuns(getDb(), principalKey, Number.isFinite(limit) ? limit : 20);
			c.header("Cache-Control", "no-store");
			return c.json({
				success: true,
				requestId: `req_${randomUUID().slice(0, 12)}`,
				contractVersion: 2,
				asOf: Date.now(),
				coverage: "complete",
				reasonCodes: [],
				data: runs,
				runs,
			});
		} catch {
			return c.json({ success: false, message: "读取纸面模拟账本失败" }, 500);
		}
	});

	app.get("/runs/:id", async (c) => {
		const denied = authorize(c);
		if (denied) return denied;
		const principalKey = principalOf(c);
		try {
			const run = await getPaperArbRun(getDb(), principalKey, c.req.param("id"));
			if (!run) return c.json({ success: false, message: "纸面模拟记录不存在" }, 404);
			c.header("Cache-Control", "no-store");
			return c.json({
				success: true,
				requestId: `req_${randomUUID().slice(0, 12)}`,
				contractVersion: 2,
				asOf: Date.now(),
				coverage: run.dataGaps.length === 0 ? "complete" : "partial",
				reasonCodes: run.alignment.blockingReasons,
				data: run,
				run,
			});
		} catch {
			return c.json({ success: false, message: "读取纸面模拟详情失败" }, 500);
		}
	});

	// Hard-reject any live execution / apply attempts on paper routes (paired exact + wildcard routes per P1-4)
	const denyExec = (c: Context) => c.json({ success: false, message: "纸面套利通道无交易所签名与实盘下单权限" }, 403);
	const denyApply = (c: Context) => c.json({ success: false, message: "纸面套利通道禁止实盘应用操作" }, 403);
	app.all("/execute", denyExec);
	app.all("/execute/*", denyExec);
	app.all("/runs/:id/execute", denyExec);
	app.all("/runs/:id/execute/*", denyExec);
	app.all("/apply", denyApply);
	app.all("/apply/*", denyApply);
	app.all("/runs/:id/apply", denyApply);
	app.all("/runs/:id/apply/*", denyApply);

	return app;
}
