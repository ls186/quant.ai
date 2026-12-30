import { createHash, randomUUID } from "node:crypto";
import type { Client } from "@libsql/client";
import { type Context, Hono } from "hono";
import { quantEnvironment } from "../quant/environment";
import { getExchangeType } from "../services/exchangeClient";
import {
	evaluateDirectedPair,
	getMarketBoardSnapshot,
	isCrossBoard,
	normalizeBoardCategory,
	normalizeBoardScope,
	resolveBoardSelections,
} from "../services/marketBoards/boardEngine";
import { CURATED_RULE_VERSION } from "../services/marketBoards/curatedEngine";
import { getSavedPortfolioReport } from "../services/marketBoards/portfolioAnalyzer";
import { fetchAllVenuesBoardSnapshots, fetchVenueBoardSnapshot } from "../services/marketBoards/publicFeeds";
import {
	getResearchManifest,
	listBoardObservations,
	listResearchManifests,
	recordBoardObservation,
	registerImmutableManifest,
} from "../services/marketBoards/researchRegistry";
import {
	cancelBoardResearchRun,
	executeBoardResearchRun,
	getBoardResearchRun,
	listBoardResearchRuns,
	ResearchRunError,
	type RunExecutionDeps,
} from "../services/marketBoards/researchRuns";
import { normalizeBoardSymbol } from "../services/marketBoards/selectionStore";
import type {
	BoardResearchManifestCandidate,
	BoardResearchRunType,
	BoardViewMode,
	MarketBoardExchange,
	PortfolioAiAnalysisMode,
} from "../services/marketBoards/types";

const MAX_RESEARCH_BODY_BYTES = 16_384;
const ALLOWED_MANIFEST_KEYS = new Set([
	"parentManifestId",
	"scope",
	"board",
	"viewMode",
	"mode",
	"assetClass",
	"reportId",
	"selectionIds",
	"candidates",
	"costAssumptions",
	"evidenceSummary",
	"selectedAt",
]);
const ALLOWED_OBSERVATION_KEYS = new Set([
	"scope",
	"board",
	"viewMode",
	"minVolume24h",
	"maxSpreadBps",
	"excludeStablecoins",
	"bucketMinutes",
]);
const ALLOWED_RUN_KEYS = new Set([
	"manifestId",
	"researchRunType",
	"horizonsMinutes",
	"cooldownMinutes",
	"extraSlippageBps",
	"replayTier",
	"lookbackDays",
	"notionalPerLegUsdt",
	"initialBalancePerVenueUsdt",
	"maintenanceMarginRate",
	"feeBpsPerLeg",
	"stressShockBps",
	"actualRecords",
	"quoteDepthBySymbol",
]);

class ResearchPayloadTooLargeError extends Error {}

function derivePrincipalKey(c: Context): string {
	const raw = c.req.header("Authorization") || c.req.header("Cookie") || "anon";
	return createHash("sha256").update(raw).digest("hex").slice(0, 16);
}

async function readBoundedJson(c: Context, maxBytes = MAX_RESEARCH_BODY_BYTES): Promise<Record<string, unknown>> {
	const contentLen = Number(c.req.header("Content-Length"));
	if (Number.isFinite(contentLen) && contentLen > maxBytes) {
		throw new ResearchPayloadTooLargeError("请求体过大");
	}
	const bodyStream = c.req.raw.body;
	if (!bodyStream) {
		const text = await c.req.text();
		if (Buffer.byteLength(text, "utf8") > maxBytes) throw new ResearchPayloadTooLargeError("请求体过大");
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
				throw new ResearchPayloadTooLargeError("请求体过大");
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

export interface BoardResearchRoutesOptions {
	activeExchange?: MarketBoardExchange;
	isConfigReadOnly?: () => boolean;
	resolvePrincipalKey?: (c: Context) => string;
	runDeps?: RunExecutionDeps;
}

/**
 * Independent research observation & immutable manifest routes (`/api/board-research`).
 * Strictly isolated from live trading tables & execution; zero `apply` capability.
 */
export function createBoardResearchRoutes(
	db: Pick<Client, "execute">,
	authorize: (context: Context) => Response | undefined,
	options: BoardResearchRoutesOptions = {},
) {
	const app = new Hono();
	const principalOf = (c: Context) => options.resolvePrincipalKey ? options.resolvePrincipalKey(c) : derivePrincipalKey(c);

	function checkWritable(c: Context): Response | undefined {
		const isReadOnly = options.isConfigReadOnly
			? options.isConfigReadOnly()
			: (process.env.CONFIG_READ_ONLY === "true" || process.env.QUANT_CONFIG_READ_ONLY === "true");
		if (isReadOnly) {
			return c.json({ success: false, message: "当前为配置只读态，禁止登记研究数据" }, 403);
		}
		return undefined;
	}

	app.get("/manifests", async (c) => {
		const denied = authorize(c);
		if (denied) return denied;
		const principalKey = principalOf(c);
		const limit = Number(c.req.query("limit") ?? 20);
		try {
			const manifests = await listResearchManifests(db, principalKey, Number.isFinite(limit) ? limit : 20);
			c.header("Cache-Control", "no-store");
			return c.json({
				success: true,
				requestId: `req_${randomUUID().slice(0, 12)}`,
				contractVersion: 2,
				asOf: Date.now(),
				manifests,
			});
		} catch {
			return c.json({ success: false, message: "读取研究清单失败" }, 500);
		}
	});

	app.get("/manifests/:id", async (c) => {
		const denied = authorize(c);
		if (denied) return denied;
		const principalKey = principalOf(c);
		const id = c.req.param("id");
		try {
			const manifest = await getResearchManifest(db, principalKey, id);
			if (!manifest) return c.json({ success: false, message: "研究清单不存在" }, 404);
			c.header("Cache-Control", "no-store");
			return c.json({
				success: true,
				requestId: `req_${randomUUID().slice(0, 12)}`,
				contractVersion: 2,
				asOf: Date.now(),
				manifest,
			});
		} catch {
			return c.json({ success: false, message: "读取研究清单详情失败" }, 500);
		}
	});

	app.post("/manifests", async (c) => {
		const denied = authorize(c);
		if (denied) return denied;
		const locked = checkWritable(c);
		if (locked) return locked;

		let body: Record<string, unknown>;
		try {
			body = await readBoundedJson(c);
		} catch (err) {
			if (err instanceof ResearchPayloadTooLargeError) {
				return c.json({ success: false, message: "研究清单请求体过大" }, 413);
			}
			return c.json({ success: false, message: "请求体必须为合法 JSON 对象" }, 400);
		}

		for (const key of Object.keys(body)) {
			if (!ALLOWED_MANIFEST_KEYS.has(key)) {
				return c.json({ success: false, message: `不允许传入未声明字段: ${key}` }, 400);
			}
		}

		const principalKey = principalOf(c);
		const activeExchange = options.activeExchange ?? getExchangeType();
		const rawScope = normalizeBoardScope(body.scope, activeExchange);
		const board = normalizeBoardCategory(body.board, rawScope);
		let scope = isCrossBoard(board) ? ("cross" as const) : rawScope;
		const viewMode: BoardViewMode = body.viewMode === "curated" ? "curated" : "raw";
		let assetClass: "crypto_perp" | "us_equity" = body.assetClass === "us_equity" || board === "us_equity"
			? "us_equity"
			: "crypto_perp";
		const allowedModes = new Set(["rank", "pair", "parity", "funding", "cross_arb", "board_selection"]);
		const mode = (typeof body.mode === "string" && allowedModes.has(body.mode)
			? body.mode
			: "board_selection") as PortfolioAiAnalysisMode | "board_selection";

		if (typeof body.parentManifestId === "string" && body.parentManifestId.trim()) {
			const parent = await getResearchManifest(db, principalKey, body.parentManifestId.trim());
			if (!parent) {
				return c.json({ success: false, message: "父研究清单不存在或无权引用" }, 404);
			}
		}

		const now = Date.now();
		const missingReasons: string[] = [];
		let candidates: BoardResearchManifestCandidate[] = [];
		let modelVersion: string | null = null;
		let quantReadyAt: number | null = null;
		let aiReadyAt: number | null = null;
		let reportId: string | null = null;
		let quantOnlyParityWeights: Record<string, number> | undefined;
		let aiWeights: Record<string, number> | null | undefined;

		// 1. Optional source: saved portfolio AI report (must belong to same principal & never storageFailed)
		if (typeof body.reportId === "string" && body.reportId.trim()) {
			const saved = await getSavedPortfolioReport(db, body.reportId.trim());
			if (!saved || saved.storageFailed) {
				return c.json({ success: false, message: "所引用的研报不存在或落盘失败，无法登记清单" }, 422);
			}
			if (saved.principalKey && saved.principalKey !== principalKey) {
				return c.json({ success: false, message: "无权引用其他主体的研报" }, 403);
			}
			scope = saved.scope;
			assetClass = saved.quant.features[0]?.assetClass ?? assetClass;
			reportId = saved.id;
			modelVersion = saved.model;
			quantReadyAt = saved.quant.observedAt;
			aiReadyAt = saved.llmStatus === "ok" ? Date.parse(saved.createdAt) : null;
			const allocMap = new Map((saved.ai?.allocations || []).map((a) => [a.symbol, a]));
			const liveAllForReport = saved.scope === "cross" ? await fetchAllVenuesBoardSnapshots().catch(() => null) : null;
			const liveSingleForReport = saved.scope !== "cross" ? await fetchVenueBoardSnapshot(saved.scope).catch(() => null) : null;
			quantOnlyParityWeights = {};
			aiWeights = saved.ai ? {} : null;
			for (const f of saved.quant.features) {
				quantOnlyParityWeights[f.symbol] = f.volatilityParityWeightPct;
				const alloc = allocMap.get(f.symbol);
				if (aiWeights && alloc) aiWeights[f.symbol] = alloc.suggestedWeightPct;
				const lRow = saved.scope === "cross" && f.crossArbSummary?.longExchange
					? liveAllForReport?.[f.crossArbSummary.longExchange]?.rows.find((r) => r.symbol === f.symbol && r.assetClass === "crypto_perp")
					: undefined;
				const sRow = saved.scope === "cross" && f.crossArbSummary?.shortExchange
					? liveAllForReport?.[f.crossArbSummary.shortExchange]?.rows.find((r) => r.symbol === f.symbol && r.assetClass === "crypto_perp")
					: undefined;
				const fSingleRows = (f.assetClass ?? assetClass) === "us_equity" ? (liveSingleForReport?.equities ?? []) : (liveSingleForReport?.rows ?? []);
				const fRow = saved.scope !== "cross"
					? fSingleRows.find((r) => r.symbol === f.symbol && r.assetClass === (f.assetClass ?? assetClass))
					: undefined;
				candidates.push({
					symbol: f.symbol,
					candidateKey: f.candidateKey || `${saved.scope}:${f.symbol}`,
					selectionId: f.selectionId ?? null,
					scope: saved.scope,
					board,
					assetClass: f.assetClass ?? assetClass,
					exchange: f.exchange,
					longExchange: f.crossArbSummary?.longExchange ?? null,
					shortExchange: f.crossArbSummary?.shortExchange ?? null,
					role: alloc?.role ?? null,
					weightPct: alloc ? alloc.suggestedWeightPct : f.volatilityParityWeightPct,
					observedAt: f.observedAt,
					price: f.price,
					bid: fRow?.bid ?? null,
					ask: fRow?.ask ?? null,
					longAsk: lRow?.ask ?? null,
					shortBid: sRow?.bid ?? null,
					fundingRate: fRow?.fundingRate ?? f.fundingRate ?? null,
					longFundingRate: lRow?.fundingRate ?? null,
					shortFundingRate: sRow?.fundingRate ?? null,
					longIntervalHours: lRow?.fundingIntervalHours ?? null,
					shortIntervalHours: sRow?.fundingIntervalHours ?? null,
					longNextFundingTimeMs: lRow?.nextFundingTimeMs ?? null,
					shortNextFundingTimeMs: sRow?.nextFundingTimeMs ?? null,
					entryPriceSpreadBps: f.crossArbSummary?.entryPriceSpreadBps ?? null,
					annualizedSpreadPct: f.crossArbSummary?.annualizedSpreadPct ?? null,
				});
			}
			if (saved.quant.quantCoverage?.missingSymbols?.length) {
				for (const m of saved.quant.quantCoverage.missingSymbols) {
					missingReasons.push(`${m.symbol}:${m.missingFields.join("/")}`);
				}
			}
		} else if (Array.isArray(body.selectionIds) && body.selectionIds.length > 0) {
			// 2. Live selectionIds resolved strictly by server (NEVER silently fall back to client candidates!)
			const ids = body.selectionIds.filter((x): x is string => typeof x === "string" && /^sel_[a-f0-9]{10,32}$/.test(x)).slice(0, 8);
			if (!ids.length) return c.json({ success: false, message: "selectionIds 格式无效" }, 400);
			const resolved = await resolveBoardSelections(
				{ selectionIds: ids, scope, assetClass },
				{ principalKey, now },
			);
			const liveAllVenues = scope === "cross" ? await fetchAllVenuesBoardSnapshots().catch(() => null) : null;
			const liveSingleSnap = scope !== "cross" ? await fetchVenueBoardSnapshot(scope).catch(() => null) : null;
			for (const item of resolved.response.items) {
				if (item.status === "selection_expired") {
					return c.json({ success: false, message: "候选快照已过期，请刷新榜单后重新登记" }, 409);
				}
				if (item.status === "unavailable" || !item.symbol) {
					missingReasons.push(`${item.inputId}:${item.reasonCode}`);
					continue;
				}
				const src = item.current || item.original;
				const lRow = scope === "cross" && src?.longExchange
					? liveAllVenues?.[src.longExchange]?.rows.find((r) => r.symbol === item.symbol && r.assetClass === "crypto_perp")
					: undefined;
				const sRow = scope === "cross" && src?.shortExchange
					? liveAllVenues?.[src.shortExchange]?.rows.find((r) => r.symbol === item.symbol && r.assetClass === "crypto_perp")
					: undefined;
				const singleRows = assetClass === "us_equity" ? (liveSingleSnap?.equities ?? []) : (liveSingleSnap?.rows ?? []);
				const fRow = scope !== "cross"
					? singleRows.find((r) => r.symbol === item.symbol && r.assetClass === assetClass)
					: undefined;
				candidates.push({
					symbol: item.symbol,
					candidateKey: item.candidateKey || `${scope}:${item.symbol}`,
					selectionId: item.selectionId,
					scope: src?.scope ?? scope,
					board: src?.board ?? board,
					assetClass: src?.assetClass ?? assetClass,
					exchange: src?.exchange ?? null,
					longExchange: src?.longExchange ?? null,
					shortExchange: src?.shortExchange ?? null,
					observedAt: src?.observedAt ?? now,
					price: src?.price ?? null,
					bid: fRow?.bid ?? null,
					ask: fRow?.ask ?? null,
					longAsk: lRow?.ask ?? null,
					shortBid: sRow?.bid ?? null,
					fundingRate: fRow?.fundingRate ?? null,
					longFundingRate: lRow?.fundingRate ?? null,
					shortFundingRate: sRow?.fundingRate ?? null,
					longIntervalHours: lRow?.fundingIntervalHours ?? null,
					shortIntervalHours: sRow?.fundingIntervalHours ?? null,
					longNextFundingTimeMs: lRow?.nextFundingTimeMs ?? null,
					shortNextFundingTimeMs: sRow?.nextFundingTimeMs ?? null,
					entryPriceSpreadBps: src?.entryPriceSpreadBps ?? null,
					annualizedSpreadPct: src?.annualizedSpreadPct ?? null,
				});
			}
		} else if (Array.isArray(body.candidates) && body.candidates.length > 0) {
			// 3. Explicit candidates verified strictly against live exchange snapshots (NEVER trust client quotes or forged selectionIds!)
			const allVenues = scope === "cross" ? await fetchAllVenuesBoardSnapshots() : null;
			const singleSnap = scope !== "cross" ? await fetchVenueBoardSnapshot(scope) : null;
			for (const raw of body.candidates.slice(0, 8)) {
				if (!raw || typeof raw !== "object") continue;
				const rec = raw as Record<string, unknown>;
				const sym = normalizeBoardSymbol(rec.symbol);
				if (!sym) return c.json({ success: false, message: "候选标的格式无效" }, 400);
				if (scope === "cross") {
					const longEx = (rec.longExchange === "binance" || rec.longExchange === "okx" || rec.longExchange === "gate") ? rec.longExchange : null;
					const shortEx = (rec.shortExchange === "binance" || rec.shortExchange === "okx" || rec.shortExchange === "gate") ? rec.shortExchange : null;
					if (!longEx || !shortEx || longEx === shortEx) {
						return c.json({ success: false, message: `跨所候选必须指定不同多空交易所: ${sym}` }, 400);
					}
					const lRow = allVenues?.[longEx]?.rows.find((r) => r.symbol === sym && r.assetClass === "crypto_perp");
					const sRow = allVenues?.[shortEx]?.rows.find((r) => r.symbol === sym && r.assetClass === "crypto_perp");
					if (!lRow || !sRow) {
						return c.json({ success: false, message: `实时行情中未找到跨所双腿合约: ${sym}` }, 422);
					}
					const pair = evaluateDirectedPair(lRow, sRow, board === "cross_spread", now, {});
					candidates.push({
						symbol: sym,
						candidateKey: `cross:${sym}:${longEx}->${shortEx}:${board}`,
						selectionId: null, // Never persist unverified client-supplied selectionId
						scope: "cross",
						board,
						assetClass: "crypto_perp",
						longExchange: longEx,
						shortExchange: shortEx,
						observedAt: Math.min(lRow.observedAt, sRow.observedAt),
						price: lRow.price,
						longAsk: lRow.ask,
						shortBid: sRow.bid,
						longFundingRate: lRow.fundingRate,
						shortFundingRate: sRow.fundingRate,
						longIntervalHours: lRow.fundingIntervalHours,
						shortIntervalHours: sRow.fundingIntervalHours,
						longNextFundingTimeMs: lRow.nextFundingTimeMs,
						shortNextFundingTimeMs: sRow.nextFundingTimeMs,
						entryPriceSpreadBps: pair?.entryPriceSpreadBps ?? null,
						annualizedSpreadPct: pair?.annualizedSpreadPct ?? null,
					});
				} else {
					const rows = assetClass === "us_equity" ? (singleSnap?.equities ?? []) : (singleSnap?.rows ?? []);
					const found = rows.find((r) => r.symbol === sym && r.assetClass === assetClass);
					if (!found) {
						return c.json({ success: false, message: `当前交易所实时行情中未找到标的: ${sym}` }, 422);
					}
					candidates.push({
						symbol: sym,
						candidateKey: `single:${scope}:${assetClass}:${found.contract || sym}`,
						selectionId: null,
						scope,
						board,
						assetClass,
						exchange: scope,
						observedAt: found.observedAt,
						price: found.price,
						bid: found.bid,
						ask: found.ask,
						fundingRate: found.fundingRate,
					});
				}
			}
		}

		if (candidates.length === 0) {
			return c.json({ success: false, message: "研究清单必须包含至少 1 个有效候选标的" }, 400);
		}

		// Capture same-timestamp comparison group (raw Top10 vs curated Top10) using actual snapshot scope
		let rawTopSymbols: string[] = [];
		let curatedTopSymbols: string[] = [];
		try {
			const [rawSnap, curatedSnap] = await Promise.all([
				getMarketBoardSnapshot({ scope, board, viewMode: "raw", limit: 10 }, { db, activeExchange }),
				getMarketBoardSnapshot({ scope, board, viewMode: "curated", limit: 10 }, { db, activeExchange }),
			]);
			rawTopSymbols = (rawSnap.scope === "cross" ? rawSnap.crossRows : rawSnap.rows).map((r) => r.symbol);
			curatedTopSymbols = (curatedSnap.scope === "cross" ? curatedSnap.crossRows : curatedSnap.rows).map((r) => r.symbol);
		} catch {
			missingReasons.push("comparison_snapshot_unavailable");
		}

		const costRaw = body.costAssumptions && typeof body.costAssumptions === "object"
			? (body.costAssumptions as Record<string, unknown>)
			: {};
		const evRaw = body.evidenceSummary && typeof body.evidenceSummary === "object"
			? (body.evidenceSummary as Record<string, unknown>)
			: {};

		const selectedAt = typeof body.selectedAt === "number" && Number.isFinite(body.selectedAt)
			? Math.min(now, Math.max(0, body.selectedAt))
			: now;

		try {
			const manifest = await registerImmutableManifest(db, {
				principalKey,
				environment: quantEnvironment().id,
				parentManifestId: typeof body.parentManifestId === "string" ? body.parentManifestId : null,
				scope,
				board,
				viewMode,
				mode,
				assetClass,
				ruleVersion: viewMode === "curated" ? CURATED_RULE_VERSION : "raw-v1",
				modelVersion,
				reportId,
				selectedAt,
				dataAvailableAt: now,
				quantReadyAt,
				aiReadyAt,
				firstTradableAt: null,
				candidates,
				comparisonGroup: {
					rawTopSymbols,
					curatedTopSymbols,
					...(quantOnlyParityWeights ? { quantOnlyParityWeights } : {}),
					...(aiWeights !== undefined ? { aiWeights } : {}),
				},
				costAssumptions: {
					feeBpsPerLeg: Number(costRaw.feeBpsPerLeg ?? 3),
					slippageBps: Number(costRaw.slippageBps ?? 0),
					referenceNotionalUsdt: Number(costRaw.referenceNotionalUsdt ?? 1000),
					fundingWindowHours: Number(costRaw.fundingWindowHours ?? 8),
				},
				missingReasons,
				evidenceSummary: {
					observationId: typeof evRaw.observationId === "string" ? evRaw.observationId : null,
					discoveryBatchId: typeof evRaw.discoveryBatchId === "string" ? evRaw.discoveryBatchId : null,
					discoveryReason: typeof evRaw.discoveryReason === "string" ? evRaw.discoveryReason : null,
					discoveryAccess: typeof evRaw.discoveryAccess === "string" ? evRaw.discoveryAccess : null,
					notes: typeof evRaw.notes === "string" ? evRaw.notes : null,
				},
			}, now);

			c.header("Cache-Control", "no-store");
			return c.json({
				success: true,
				requestId: `req_${randomUUID().slice(0, 12)}`,
				contractVersion: 2,
				asOf: now,
				manifest,
			}, 201);
		} catch (err) {
			return c.json({
				success: false,
				message: err instanceof Error ? err.message : "登记研究清单失败",
			}, 500);
		}
	});

	app.get("/observations", async (c) => {
		const denied = authorize(c);
		if (denied) return denied;
		const principalKey = principalOf(c);
		const limit = Number(c.req.query("limit") ?? 20);
		try {
			const observations = await listBoardObservations(db, principalKey, Number.isFinite(limit) ? limit : 20);
			c.header("Cache-Control", "no-store");
			return c.json({
				success: true,
				requestId: `req_${randomUUID().slice(0, 12)}`,
				contractVersion: 2,
				asOf: Date.now(),
				observations,
			});
		} catch {
			return c.json({ success: false, message: "读取观测记录失败" }, 500);
		}
	});

	// Periodic/explicit deduplicated board observation (never persists raw SSE frames)
	app.post("/observations", async (c) => {
		const denied = authorize(c);
		if (denied) return denied;
		const locked = checkWritable(c);
		if (locked) return locked;

		let body: Record<string, unknown>;
		try {
			body = await readBoundedJson(c);
		} catch (err) {
			if (err instanceof ResearchPayloadTooLargeError) {
				return c.json({ success: false, message: "请求体过大" }, 413);
			}
			return c.json({ success: false, message: "请求体必须为合法 JSON 对象" }, 400);
		}
		for (const key of Object.keys(body)) {
			if (!ALLOWED_OBSERVATION_KEYS.has(key)) {
				return c.json({ success: false, message: `不允许传入未声明字段: ${key}` }, 400);
			}
		}

		const principalKey = principalOf(c);
		const activeExchange = options.activeExchange ?? getExchangeType();
		const rawScope = normalizeBoardScope(body.scope, activeExchange);
		const board = normalizeBoardCategory(body.board, rawScope);
		const scope = isCrossBoard(board) ? ("cross" as const) : rawScope;
		const viewMode: BoardViewMode = body.viewMode === "curated" ? "curated" : "raw";
		const bucketMinutes = Number(body.bucketMinutes ?? 5);

		try {
			// Standardized board denominator (never polluted by ad-hoc user minVol/maxSpread filters!)
			const snapshot = await getMarketBoardSnapshot(
				{
					scope,
					board,
					viewMode,
					excludeStablecoins: true,
					limit: 15,
				},
				{ db, activeExchange },
			);
			const now = Date.now();
			const topCandidates = snapshot.scope === "cross"
				? snapshot.crossRows.map((r, i) => ({
					symbol: r.symbol,
					candidateKey: r.candidateKey || `cross:${r.symbol}:${r.longExchange}->${r.shortExchange}:${board}`,
					rank: i + 1,
					tier: r.curated?.tier,
					entryPriceSpreadBps: r.entryPriceSpreadBps,
					annualizedSpreadPct: r.annualizedSpreadPct,
				}))
				: snapshot.rows.map((r, i) => ({
					symbol: r.symbol,
					candidateKey: r.candidateKey || `single:${r.exchange}:${r.assetClass}:${r.symbol}`,
					rank: i + 1,
					tier: r.curated?.tier,
					price: r.price,
				}));
			const gaps: string[] = [];
			if (snapshot.degradedNotice) gaps.push(snapshot.degradedNotice);
			for (const [ex, h] of Object.entries(snapshot.venueHealth)) {
				if (!h.ok || h.stale) gaps.push(`${ex}:${!h.ok ? "unavailable" : "stale"}`);
			}

			const { observation, deduplicated } = await recordBoardObservation(db, {
				principalKey,
				environment: quantEnvironment().id,
				scope,
				board,
				viewMode,
				ruleVersion: snapshot.curatedRuleVersion || "raw-v1",
				observedAt: snapshot.observedAt ?? snapshot.generatedAt,
				dataAvailableAt: now,
				candidateCount: snapshot.totalMatched,
				topCandidates,
				gaps,
				bucketMinutes: Number.isFinite(bucketMinutes) ? bucketMinutes : 5,
			}, now);

			c.header("Cache-Control", "no-store");
			return c.json({
				success: true,
				requestId: `req_${randomUUID().slice(0, 12)}`,
				contractVersion: 2,
				asOf: now,
				deduplicated,
				observation,
			}, deduplicated ? 200 : 201);
		} catch {
			return c.json({ success: false, message: "记录观测快照失败" }, 500);
		}
	});

	// =========================================================================
	// INDEPENDENT RESEARCH RUNS & FORWARD EVALUATION (M3.1a — READ-ONLY, NO APPLY)
	// =========================================================================
	app.get("/runs", async (c) => {
		const denied = authorize(c);
		if (denied) return denied;
		const principalKey = principalOf(c);
		const limit = Number(c.req.query("limit") ?? 20);
		try {
			const runs = await listBoardResearchRuns(db, principalKey, Number.isFinite(limit) ? limit : 20);
			c.header("Cache-Control", "no-store");
			return c.json({
				success: true,
				requestId: `req_${randomUUID().slice(0, 12)}`,
				contractVersion: 2,
				asOf: Date.now(),
				runs,
			});
		} catch {
			return c.json({ success: false, message: "读取研究任务列表失败" }, 500);
		}
	});

	app.get("/runs/:id", async (c) => {
		const denied = authorize(c);
		if (denied) return denied;
		const principalKey = principalOf(c);
		try {
			const run = await getBoardResearchRun(db, principalKey, c.req.param("id"));
			if (!run) return c.json({ success: false, message: "研究任务不存在" }, 404);
			c.header("Cache-Control", "no-store");
			return c.json({
				success: true,
				requestId: `req_${randomUUID().slice(0, 12)}`,
				contractVersion: 2,
				asOf: Date.now(),
				run,
			});
		} catch {
			return c.json({ success: false, message: "读取研究任务详情失败" }, 500);
		}
	});

	app.post("/runs", async (c) => {
		const denied = authorize(c);
		if (denied) return denied;
		const locked = checkWritable(c);
		if (locked) return locked;

		let body: Record<string, unknown>;
		try {
			body = await readBoundedJson(c);
		} catch (err) {
			if (err instanceof ResearchPayloadTooLargeError) {
				return c.json({ success: false, message: "请求体过大" }, 413);
			}
			return c.json({ success: false, message: "请求体必须为合法 JSON 对象" }, 400);
		}
		for (const key of Object.keys(body)) {
			if (!ALLOWED_RUN_KEYS.has(key)) {
				return c.json({ success: false, message: `不允许传入未声明字段: ${key}` }, 400);
			}
		}

		const manifestId = typeof body.manifestId === "string" ? body.manifestId.trim() : "";
		if (!manifestId) {
			return c.json({ success: false, message: "缺少有效的 manifestId" }, 400);
		}
		const runType = String(body.researchRunType || "forward_eval") as BoardResearchRunType;
		const horizonsMinutes = Array.isArray(body.horizonsMinutes)
			? body.horizonsMinutes.map(Number).filter((n) => Number.isFinite(n) && n > 0)
			: undefined;

		// Validate optional R2/R3 inputs strictly (P1-5): block forged `actual_order_bill` from untrusted HTTP clients
		let sanitizedActualRecords: Array<{ recordId: string; timeMs: number; symbol: string; netPnlUsdt: number; feeUsdt: number; fundingUsdt: number; source: "forward_simulation" }> | undefined;
		if (body.actualRecords !== undefined) {
			if (!Array.isArray(body.actualRecords) || body.actualRecords.length > 100) {
				return c.json({ success: false, message: "actualRecords 必须为不超过 100 条的数组" }, 422);
			}
			sanitizedActualRecords = [];
			for (const rec of body.actualRecords) {
				if (!rec || typeof rec !== "object" || Array.isArray(rec)) {
					return c.json({ success: false, message: "actualRecords 元素格式无效" }, 422);
				}
				const r = rec as Record<string, unknown>;
				if (r.source === "actual_order_bill") {
					return c.json({ success: false, message: "禁止通过客户端接口伪造已核验的实盘成交或资金账单记录" }, 403);
				}
				const timeMs = Number(r.timeMs);
				const netPnlUsdt = Number(r.netPnlUsdt);
				const feeUsdt = Number(r.feeUsdt ?? 0);
				const fundingUsdt = Number(r.fundingUsdt ?? 0);
				if (typeof r.recordId !== "string" || !r.recordId.trim() || typeof r.symbol !== "string" || !r.symbol.trim()
					|| !Number.isFinite(timeMs) || !Number.isFinite(netPnlUsdt) || !Number.isFinite(feeUsdt) || !Number.isFinite(fundingUsdt)) {
					return c.json({ success: false, message: "actualRecords 存在无效数值或缺失字段" }, 422);
				}
				sanitizedActualRecords.push({
					recordId: r.recordId.trim().slice(0, 64),
					timeMs,
					symbol: r.symbol.trim().slice(0, 32),
					netPnlUsdt,
					feeUsdt,
					fundingUsdt,
					source: "forward_simulation",
				});
			}
		}

		let sanitizedQuoteDepth: Record<string, Array<{ observedAt: number; longAsk: number; longAskDepthUsdt: number; shortBid: number; shortBidDepthUsdt: number; disconnected?: boolean }>> | undefined;
		if (body.quoteDepthBySymbol !== undefined) {
			if (!body.quoteDepthBySymbol || typeof body.quoteDepthBySymbol !== "object" || Array.isArray(body.quoteDepthBySymbol)) {
				return c.json({ success: false, message: "quoteDepthBySymbol 必须为按标的索引的对象" }, 422);
			}
			sanitizedQuoteDepth = {};
			for (const [sym, frames] of Object.entries(body.quoteDepthBySymbol as Record<string, unknown>)) {
				if (!Array.isArray(frames) || frames.length > 200) {
					return c.json({ success: false, message: `quoteDepthBySymbol.${sym} 必须为不超过 200 帧的数组` }, 422);
				}
				const parsedFrames = [];
				for (const f of frames) {
					if (!f || typeof f !== "object" || Array.isArray(f)) {
						return c.json({ success: false, message: `quoteDepthBySymbol.${sym} 存在非法帧` }, 422);
					}
					const fr = f as Record<string, unknown>;
					const observedAt = Number(fr.observedAt);
					const longAsk = Number(fr.longAsk);
					const longAskDepthUsdt = Number(fr.longAskDepthUsdt);
					const shortBid = Number(fr.shortBid);
					const shortBidDepthUsdt = Number(fr.shortBidDepthUsdt);
					if (!Number.isFinite(observedAt) || !Number.isFinite(longAsk) || longAsk < 0
						|| !Number.isFinite(longAskDepthUsdt) || longAskDepthUsdt < 0
						|| !Number.isFinite(shortBid) || shortBid < 0
						|| !Number.isFinite(shortBidDepthUsdt) || shortBidDepthUsdt < 0) {
						return c.json({ success: false, message: `quoteDepthBySymbol.${sym} 包含非法盘口数值` }, 422);
					}
					parsedFrames.push({
						observedAt,
						longAsk,
						longAskDepthUsdt,
						shortBid,
						shortBidDepthUsdt,
						disconnected: Boolean(fr.disconnected),
					});
				}
				sanitizedQuoteDepth[sym] = parsedFrames;
			}
		}

		const principalKey = principalOf(c);
		try {
			const { run } = await executeBoardResearchRun(
				db,
				{
					principalKey,
					manifestId,
					researchRunType: runType,
					horizonsMinutes,
					cooldownMinutes: body.cooldownMinutes !== undefined ? Number(body.cooldownMinutes) : undefined,
					extraSlippageBps: body.extraSlippageBps !== undefined ? Number(body.extraSlippageBps) : undefined,
					replayTier: typeof body.replayTier === "string" ? body.replayTier as "R0" | "R1" | "R2" | "R3" : undefined,
					lookbackDays: body.lookbackDays !== undefined ? Number(body.lookbackDays) : undefined,
					notionalPerLegUsdt: body.notionalPerLegUsdt !== undefined ? Number(body.notionalPerLegUsdt) : undefined,
					initialBalancePerVenueUsdt: body.initialBalancePerVenueUsdt !== undefined ? Number(body.initialBalancePerVenueUsdt) : undefined,
					maintenanceMarginRate: body.maintenanceMarginRate !== undefined ? Number(body.maintenanceMarginRate) : undefined,
					feeBpsPerLeg: body.feeBpsPerLeg !== undefined ? Number(body.feeBpsPerLeg) : undefined,
					stressShockBps: body.stressShockBps !== undefined ? Number(body.stressShockBps) : undefined,
					actualRecords: sanitizedActualRecords,
					quoteDepthBySymbol: sanitizedQuoteDepth,
				},
				options.runDeps,
			);
			c.header("Cache-Control", "no-store");
			return c.json({
				success: true,
				requestId: `req_${randomUUID().slice(0, 12)}`,
				contractVersion: 2,
				asOf: Date.now(),
				run,
			}, 202);
		} catch (err) {
			if (err instanceof ResearchRunError) {
				return c.json({ success: false, message: err.message }, err.status as 400 | 403 | 404 | 409 | 422);
			}
			return c.json({ success: false, message: "启动研究任务失败" }, 500);
		}
	});

	app.post("/runs/:id/cancel", async (c) => {
		const denied = authorize(c);
		if (denied) return denied;
		// Allow cancelling an in-flight research run even in read-only mode so host mutex can always be released.
		const principalKey = principalOf(c);
		try {
			const res = await cancelBoardResearchRun(db, principalKey, c.req.param("id"));
			return c.json({ success: true, ...res });
		} catch (err) {
			if (err instanceof ResearchRunError) {
				return c.json({ success: false, message: err.message }, err.status as 400 | 403 | 404 | 409 | 422);
			}
			return c.json({ success: false, message: "取消研究任务失败" }, 500);
		}
	});

	// Hard-reject any live apply attempt on research routes or research runs (defense-in-depth per v2 Section 6.1)
	app.all("/runs/:id/apply/*", (c) => c.json({ success: false, message: "研究任务结果仅限只读验证，禁止进入实盘应用流程" }, 403));
	app.all("/runs/:id/apply", (c) => c.json({ success: false, message: "研究任务结果仅限只读验证，禁止进入实盘应用流程" }, 403));
	app.all("/apply/*", (c) => c.json({ success: false, message: "研究通道禁止任何实盘参数应用或下单操作" }, 403));
	app.all("/apply", (c) => c.json({ success: false, message: "研究通道禁止任何实盘参数应用或下单操作" }, 403));

	return app;
}
