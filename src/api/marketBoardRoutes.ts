import { createHash } from "node:crypto";
import type { Client } from "@libsql/client";
import { type Context, Hono } from "hono";
import { streamSSE } from "hono/streaming";
import { quantEnvironment } from "../quant/environment";
import { getAllExchangeCapabilities } from "../services/exchangeCapabilities";
import { getExchangeType } from "../services/exchangeClient";
import {
	BoardBusyError,
	evaluateDirectedPair,
	serializeBoardSnapshot,
	deleteBoardPreset,
	getMarketBoardSnapshot,
	loadBoardPresets,
	normalizeBoardCategory,
	normalizeBoardScope,
	resolveBoardSelections,
	saveBoardPreset,
} from "../services/marketBoards/boardEngine";
import {
	deleteWatchlistItem,
	evaluatePrincipalWatchlist,
	extractWatchMetricFromRow,
	listWatchAlertEvents,
	listWatchlistItems,
	markAlertEventReviewed,
	upsertWatchlistItem,
} from "../services/marketBoards/researchRegistry";
import { normalizeBoardSymbol, parseSelectionResolveRequest } from "../services/marketBoards/selectionStore";
import {
	analyzeBoardPortfolio,
	computeBoardPortfolioQuant,
	parsePortfolioAiRequest,
	deleteSavedPortfolioReport,
	getSavedPortfolioReport,
	listSavedPortfolioReports,
	SelectionValidationError,
	type PortfolioAnalyzerDeps,
} from "../services/marketBoards/portfolioAnalyzer";
import { fetchAllVenuesBoardSnapshots, fetchVenueBoardSnapshot, getVenueHealthSnapshot } from "../services/marketBoards/publicFeeds";
import type {
	BoardViewMode,
	MarketBoardExchange,
	MarketBoardQuery,
	DeterministicPortfolioQuantReport,
	PortfolioAiAnalysisReport,
	WatchAlertCondition,
	WatchAlertMetric,
	WatchAlertOperator,
} from "../services/marketBoards/types";

const MAX_SSE_CLIENTS = 32;
const MAX_SNAPSHOT_CLIENTS = 32;
const MAX_CONCURRENT_AI_ANALYSES = 2;
const MAX_CONCURRENT_QUANT_PREVIEWS = 4;
const MAX_ANALYSIS_MS = 90_000;
const MAX_QUANT_PREVIEW_MS = 45_000;
const SSE_REVALIDATE_MS = 5 * 60_000;
const MAX_JSON_BODY_BYTES = 16_384;

function derivePrincipalKey(c: Context): string {
	const raw = c.req.header("Authorization") || c.req.header("Cookie") || "anon";
	return createHash("sha256").update(raw).digest("hex").slice(0, 16);
}

class PayloadTooLargeError extends Error {}

async function readBoundedJson(c: Context, maxBytes = MAX_JSON_BODY_BYTES): Promise<unknown> {
	const contentLen = Number(c.req.header("Content-Length"));
	if (Number.isFinite(contentLen) && contentLen > maxBytes) {
		throw new PayloadTooLargeError("请求体过大");
	}
	const bodyStream = c.req.raw.body;
	if (!bodyStream) {
		const text = await c.req.text();
		if (Buffer.byteLength(text, "utf8") > maxBytes) throw new PayloadTooLargeError("请求体过大");
		return JSON.parse(text);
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
				throw new PayloadTooLargeError("请求体过大");
			}
			chunks.push(value);
		}
	} finally {
		reader.releaseLock();
	}
	const text = Buffer.concat(chunks.map((ch) => Buffer.from(ch.buffer, ch.byteOffset, ch.byteLength))).toString("utf8");
	return JSON.parse(text);
}

let activeSseClients = 0;
let activeSnapshotClients = 0;
let activeAiAnalyses = 0;
let activeQuantPreviews = 0;
type QuantListener = (quant: DeterministicPortfolioQuantReport) => void;
type AnalysisJob = {
	controller: AbortController;
	listeners: Set<QuantListener>;
	quant?: DeterministicPortfolioQuantReport;
	result: Promise<PortfolioAiAnalysisReport>;
};
type QuantPreviewJob = {
	controller: AbortController;
	waiters: number;
	result: Promise<Awaited<ReturnType<typeof computeBoardPortfolioQuant>>>;
};

function parseSnapshotQuery(c: Context): MarketBoardQuery {
	const active = getExchangeType();
	const scope = normalizeBoardScope(c.req.query("scope"), active);
	const board = normalizeBoardCategory(c.req.query("board"), scope);
	const query = (c.req.query("query") || "").trim().slice(0, 32);
	const minVolRaw = Number(c.req.query("minVol") ?? c.req.query("minVolume24h") ?? 0);
	const minVolume24h = Number.isFinite(minVolRaw) && minVolRaw > 0 ? minVolRaw : 0;
	const maxSpreadRaw = c.req.query("maxSpreadBps");
	const maxSpreadBps =
		maxSpreadRaw !== undefined && maxSpreadRaw !== "" && Number.isFinite(Number(maxSpreadRaw)) && Number(maxSpreadRaw) > 0
			? Number(maxSpreadRaw)
			: undefined;
	const excludeStablecoins = c.req.query("excludeStables") !== "false";
	const onlyPositiveArb = c.req.query("onlyPositiveArb") === "true";
	const limitRaw = Number(c.req.query("limit") ?? 30);
	const limit = Number.isFinite(limitRaw) ? Math.max(5, Math.min(100, Math.floor(limitRaw))) : 30;
	const sortBy = (c.req.query("sortBy") || "").trim().slice(0, 32) || undefined;
	const sortDirRaw = (c.req.query("sortDir") || "").trim().toLowerCase();
	const sortDir = sortDirRaw === "asc" || sortDirRaw === "desc" ? sortDirRaw : undefined;
	const viewModeRaw = (c.req.query("viewMode") || "").trim().toLowerCase();
	const viewMode: BoardViewMode | undefined = viewModeRaw === "curated" ? "curated" : viewModeRaw === "raw" ? "raw" : undefined;
	return {
		scope,
		board,
		...(viewMode ? { viewMode } : {}),
		query,
		minVolume24h,
		maxSpreadBps,
		excludeStablecoins,
		onlyPositiveArb,
		limit,
		sortBy,
		sortDir,
	};
}

export function createMarketBoardRoutes(
	db: Pick<Client, "execute">,
	authorize: (context: Context) => Response | undefined,
	analyzerDeps?: Omit<PortfolioAnalyzerDeps, "db" | "onStage"> & {
		isConfigReadOnly?: () => boolean;
		resolvePrincipalKey?: (c: Context) => string;
	},
) {
	const app = new Hono();
	const jobs = new Map<string, AnalysisJob>();
	const previewJobs = new Map<string, QuantPreviewJob>();
	const principalOf = (c: Context) => analyzerDeps?.resolvePrincipalKey ? analyzerDeps.resolvePrincipalKey(c) : derivePrincipalKey(c);

	function checkConfigWritable(c: Context): Response | undefined {
		const isReadOnly = analyzerDeps?.isConfigReadOnly
			? analyzerDeps.isConfigReadOnly()
			: (process.env.CONFIG_READ_ONLY === "true" || process.env.QUANT_CONFIG_READ_ONLY === "true");
		if (isReadOnly) {
			return c.json({ success: false, message: "当前为配置只读态，禁止修改或删除配置数据" }, 403);
		}
		return undefined;
	}

	// Synchronous admission after parsing. The slot belongs to the job,
	// isolated per principal, network, model & preserving exact candidate order & versions.
	function acquireAnalysis(request: ReturnType<typeof parsePortfolioAiRequest>, principalKey: string) {
		const key = JSON.stringify([
			principalKey,
			quantEnvironment().network,
			process.env.AI_MODEL_NAME || "",
			analyzerDeps?.activeExchange ?? getExchangeType(),
			request.manifestVersion ?? 1,
			request,
		]);
		const existing = jobs.get(key);
		if (existing) return existing.listeners.size < MAX_SSE_CLIENTS && !existing.controller.signal.aborted ? existing : null;
		if (activeAiAnalyses >= MAX_CONCURRENT_AI_ANALYSES) return null;
		activeAiAnalyses++;
		const controller = new AbortController();
		const timeout = setTimeout(() => controller.abort(), MAX_ANALYSIS_MS);
		const listeners = new Set<QuantListener>();
		const job: AnalysisJob = {
			controller, listeners,
			result: Promise.resolve().then(() => analyzeBoardPortfolio(request, {
				...analyzerDeps, db, principalKey, signal: controller.signal,
				onStage(event) {
					if (event.stage !== "quant") return;
					job.quant = event.quant;
					for (const notify of listeners) notify(event.quant);
				},
			})).finally(() => {
				clearTimeout(timeout);
				jobs.delete(key);
				activeAiAnalyses--;
			}),
		};
		// A disconnected client may never reach the await after the SSE handshake.
		void job.result.catch(() => undefined);
		jobs.set(key, job);
		return job;
	}

	function acquireQuantPreview(request: ReturnType<typeof parsePortfolioAiRequest>, principalKey: string) {
		const key = JSON.stringify([
			principalKey,
			quantEnvironment().network,
			analyzerDeps?.activeExchange ?? getExchangeType(),
			request.manifestVersion ?? 1,
			request,
		]);
		const existing = previewJobs.get(key);
		if (existing) {
			if (existing.waiters >= MAX_SSE_CLIENTS || existing.controller.signal.aborted) return null;
			existing.waiters++;
			return existing;
		}
		if (activeQuantPreviews >= MAX_CONCURRENT_QUANT_PREVIEWS) return null;
		activeQuantPreviews++;
		const controller = new AbortController();
		const timeout = setTimeout(() => controller.abort(), MAX_QUANT_PREVIEW_MS);
		const job: QuantPreviewJob = {
			controller,
			waiters: 1,
			result: Promise.resolve().then(() => computeBoardPortfolioQuant(request, {
				...analyzerDeps,
				db,
				principalKey,
				signal: controller.signal,
			})).finally(() => {
				clearTimeout(timeout);
				if (previewJobs.get(key) === job) previewJobs.delete(key);
				activeQuantPreviews = Math.max(0, activeQuantPreviews - 1);
			}),
		};
		void job.result.catch(() => undefined);
		previewJobs.set(key, job);
		return job;
	}

	app.get("/meta", async (c) => {
		const denied = authorize(c);
		if (denied) return denied;
		try {
			const presets = await loadBoardPresets(db);
			return c.json({
				success: true,
				activeExchange: getExchangeType(),
				capabilities: getAllExchangeCapabilities(),
				venueHealth: getVenueHealthSnapshot(),
				presets,
				limits: {
					maxSymbolsPerAnalysis: 8,
					maxSnapshotClients: MAX_SNAPSHOT_CLIENTS,
					activeSseClients,
					maxSseClients: MAX_SSE_CLIENTS,
				},
			});
		} catch (error) {
			return c.json(
				{ success: false, message: "读取榜单元数据失败" },
				500,
			);
		}
	});

	app.get("/snapshot", async (c) => {
		const denied = authorize(c);
		if (denied) return denied;
		if (activeSnapshotClients >= MAX_SNAPSHOT_CLIENTS) {
			return c.json({ success: false, message: "榜单请求繁忙，请稍后重试" }, 429);
		}
		activeSnapshotClients++;
		try {
			const query = parseSnapshotQuery(c);
			const snapshot = await getMarketBoardSnapshot(query, { db });
			c.header("Cache-Control", "no-store");
			c.header("Content-Type", "application/json; charset=utf-8");
			return c.body('{"success":true,"snapshot":' + serializeBoardSnapshot(snapshot) + "}");
		} catch (error) {
			return c.json(
				{ success: false, message: error instanceof BoardBusyError ? error.message : "读取实时榜单失败" },
				error instanceof BoardBusyError ? 429 : 503,
			);
		} finally {
			activeSnapshotClients--;
		}
	});

	app.get("/stream", async (c) => {
		const denied = authorize(c);
		if (denied) return denied;
		if (activeSseClients >= MAX_SSE_CLIENTS) {
			return c.json({ success: false, message: "实时榜单流连接数已达上限，请稍后重试" }, 503);
		}

		const query = parseSnapshotQuery(c);
		const reqInterval = Number(c.req.query("intervalSec") ?? (query.scope === "cross" ? 8 : 5));
		const intervalMs = Math.max(3, Math.min(30, Number.isFinite(reqInterval) ? Math.floor(reqInterval) : 5)) * 1000;

		c.header("X-Accel-Buffering", "no");
		c.header("Cache-Control", "no-store, no-transform");

		activeSseClients++;
		return streamSSE(c, async (stream) => {
			let closed = false;
			let timer: ReturnType<typeof setInterval> | undefined;
			let expiry: ReturnType<typeof setTimeout> | undefined;
			let pushing = false;
			let finish!: () => void;
			const done = new Promise<void>((resolve) => {
				finish = () => {
					if (closed) return;
					closed = true;
					resolve();
				};
			});

			stream.onAbort(finish);
			c.req.raw.signal.addEventListener("abort", finish, { once: true });
			if (c.req.raw.signal.aborted) finish();

			const pushSnapshot = async () => {
				if (closed || pushing) return;
				pushing = true;
				try {
					const snapshot = await getMarketBoardSnapshot(query, { db });
					if (closed) return;
					await stream.writeSSE({
						event: "snapshot",
						data: serializeBoardSnapshot(snapshot),
						retry: 5000,
					});
				} catch (err) {
					if (!closed) {
						await stream
							.writeSSE({
								event: "error",
								data: JSON.stringify({
									message: err instanceof BoardBusyError ? err.message : "实时榜单刷新失败",
								}),
							})
							.catch(finish);
					}
				} finally {
					pushing = false;
				}
			};

			try {
				expiry = setTimeout(finish, SSE_REVALIDATE_MS);
				void pushSnapshot();
				timer = setInterval(() => {
					void pushSnapshot();
				}, intervalMs);
				await done;
			} finally {
				c.req.raw.signal.removeEventListener("abort", finish);
				if (timer) clearInterval(timer);
				if (expiry) clearTimeout(expiry);
				activeSseClients = Math.max(0, activeSseClients - 1);
			}
		});
	});

	app.get("/presets", async (c) => {
		const denied = authorize(c);
		if (denied) return denied;
		const presets = await loadBoardPresets(db);
		return c.json({ success: true, presets });
	});

	app.post("/presets", async (c) => {
		const denied = authorize(c);
		if (denied) return denied;
		const locked = checkConfigWritable(c);
		if (locked) return locked;
		try {
			const body = (await readBoundedJson(c)) as Parameters<typeof saveBoardPreset>[1];
			const presets = await saveBoardPreset(db, body);
			return c.json({ success: true, presets });
		} catch (error) {
			if (error instanceof PayloadTooLargeError) {
				return c.json({ success: false, message: "请求体过大" }, 413);
			}
			return c.json(
				{ success: false, message: error instanceof Error && error.message === "请输入榜单名称" ? error.message : "保存失败" },
				400,
			);
		}
	});

	app.delete("/presets/:id", async (c) => {
		const denied = authorize(c);
		if (denied) return denied;
		const locked = checkConfigWritable(c);
		if (locked) return locked;
		const id = c.req.param("id");
		try {
			const presets = await deleteBoardPreset(db, id);
			return c.json({ success: true, presets });
		} catch {
			return c.json({ success: false, message: "删除失败" }, 500);
		}
	});

	app.post("/selections/resolve", async (c) => {
		const denied = authorize(c);
		if (denied) return denied;
		let req: ReturnType<typeof parseSelectionResolveRequest>;
		try {
			req = parseSelectionResolveRequest(await readBoundedJson(c));
		} catch (error) {
			if (error instanceof PayloadTooLargeError) {
				return c.json({ success: false, message: "解析请求过大" }, 413);
			}
			const message = error instanceof SyntaxError ? "请求体必须为合法 JSON" :
				error instanceof Error ? error.message : "候选解析参数无效";
			return c.json({ success: false, message }, 400);
		}
		try {
			const principalKey = principalOf(c);
			const { response } = await resolveBoardSelections(req, { principalKey });
			c.header("Cache-Control", "no-store");
			return c.json({ success: true, ...response });
		} catch {
			return c.json({ success: false, message: "候选解析失败，请稍后重试" }, 503);
		}
	});

	// Pure deterministic quant preview (ZERO LLM calls, $0 cost, matches WRITE_OVERLAY_SKIP_RE `/preview`)
	app.post("/quant/preview", async (c) => {
		const denied = authorize(c);
		if (denied) return denied;
		let request: ReturnType<typeof parsePortfolioAiRequest>;
		try {
			request = parsePortfolioAiRequest(await readBoundedJson(c));
		} catch (error) {
			if (error instanceof PayloadTooLargeError) {
				return c.json({ success: false, message: "分析请求过大" }, 413);
			}
			const message = error instanceof SyntaxError ? "请求体必须为合法 JSON" :
				error instanceof Error ? error.message : "量化预检参数无效";
			return c.json({ success: false, message }, 400);
		}
		if (c.req.raw.signal.aborted) return c.json({ success: false, message: "请求已取消" }, 400);
		const principalKey = principalOf(c);
		const job = acquireQuantPreview(request, principalKey);
		if (!job) {
			return c.json({ success: false, message: "纯量化预检并发已达上限，请稍后再试" }, 429);
		}
		let detached = false;
		const releaseWaiter = () => {
			if (detached) return;
			detached = true;
			job.waiters = Math.max(0, job.waiters - 1);
			if (job.waiters === 0) job.controller.abort();
		};
		c.req.raw.signal.addEventListener("abort", releaseWaiter, { once: true });
		try {
			const computed = await job.result;
			c.header("Cache-Control", "no-store");
			return c.json({
				success: true,
				contractVersion: 2,
				quant: computed.quant,
				durationMs: Math.max(1, Date.now() - computed.startedAt),
			});
		} catch (err) {
			if (c.req.raw.signal.aborted) return c.json({ success: false, message: "请求已取消" }, 400);
			if (err instanceof SelectionValidationError) {
				return c.json({ success: false, message: err.message }, err.status as 400 | 409 | 422);
			}
			return c.json({ success: false, message: "纯量化预计算失败" }, 500);
		} finally {
			c.req.raw.signal.removeEventListener("abort", releaseWaiter);
			releaseWaiter();
		}
	});

	app.post("/ai-analyze", async (c) => {
		const denied = authorize(c);
		if (denied) return denied;
		let request: ReturnType<typeof parsePortfolioAiRequest>;
		try {
			request = parsePortfolioAiRequest(await readBoundedJson(c));
		} catch (error) {
			if (error instanceof PayloadTooLargeError) {
				return c.json({ success: false, message: "分析请求过大" }, 413);
			}
			const message = error instanceof SyntaxError ? "请求体必须为合法 JSON" :
				error instanceof Error ? error.message : "AI 组合分析失败";
			return c.json({ success: false, message }, 400);
		}
		const signal = c.req.raw.signal;
		if (signal.aborted) return c.json({ success: false, message: "请求已取消" }, 400);
		const principalKey = principalOf(c);
		const job = acquireAnalysis(request, principalKey);
		if (!job) return c.json({ success: false, message: "已有 AI 组合分析正在运行，请等待当前分析完成后再试" }, 429);
		let deliver: QuantListener | undefined;
		const notify: QuantListener = quant => deliver?.(quant);
		job.listeners.add(notify);
		const detach = () => {
			signal.removeEventListener("abort", detach);
			if (job.listeners.delete(notify) && !job.listeners.size) job.controller.abort();
		};
		signal.addEventListener("abort", detach, { once: true });
		const wantsStream = c.req.query("stream") === "1" ||
			(c.req.header("Accept") || "").toLowerCase().includes("text/event-stream");
		if (!wantsStream) {
			try {
				return c.json({ success: true, report: await job.result });
			} catch (err) {
				if (signal.aborted) return c.json({ success: false, message: "请求已取消" }, 400);
				if (err instanceof SelectionValidationError) {
					return c.json({ success: false, message: err.message }, err.status as 400 | 409 | 422);
				}
				return c.json({ success: false, message: "AI 组合分析失败" }, 500);
			} finally {
				detach();
			}
		}

		c.header("X-Accel-Buffering", "no");
		c.header("Cache-Control", "no-store, no-transform");
		return streamSSE(c, async (stream) => {
			stream.onAbort(detach);
			try {
				await stream.writeSSE({
					event: "progress",
					data: JSON.stringify({ stage: "collecting", message: "正在采集行情与 1H K 线..." }),
				});
				if (!job.listeners.has(notify)) return;
				deliver = quant => {
					void stream.writeSSE({ event: "quant", data: JSON.stringify({ stage: "quant", quant }) }).catch(detach);
				};
				if (job.quant) deliver(job.quant);
				const report = await job.result;
				if (job.listeners.has(notify)) {
					await stream.writeSSE({ event: "complete", data: JSON.stringify({ stage: "complete", report }) });
				}
			} catch {
				if (job.listeners.has(notify)) {
					await stream.writeSSE({ event: "error", data: JSON.stringify({ message: "AI 组合分析失败" }) }).catch(detach);
				}
			} finally {
				detach();
			}
		});
	});

	app.get("/ai-reports", async (c) => {
		const denied = authorize(c);
		if (denied) return denied;
		const limit = Number(c.req.query("limit") ?? 15);
		const reports = await listSavedPortfolioReports(db, Number.isFinite(limit) ? limit : 15);
		return c.json({ success: true, reports });
	});

	app.get("/ai-reports/:id", async (c) => {
		const denied = authorize(c);
		if (denied) return denied;
		const report = await getSavedPortfolioReport(db, c.req.param("id"));
		if (!report) return c.json({ success: false, message: "未找到该分析报告" }, 404);
		return c.json({ success: true, report });
	});

	app.delete("/ai-reports/:id", async (c) => {
		const denied = authorize(c);
		if (denied) return denied;
		const locked = checkConfigWritable(c);
		if (locked) return locked;
		const deleted = await deleteSavedPortfolioReport(db, c.req.param("id"));
		return c.json({ success: true, deleted });
	});

	// =========================================================================
	// WATCHLIST & IN-APP ALERT RULES (M2.1a — ZERO EXTERNAL NOTIFICATIONS)
	// =========================================================================
	const ALLOWED_WATCH_KEYS = new Set([
		"candidateKey", "symbol", "scope", "board", "assetClass",
		"longExchange", "shortExchange", "ruleVersion", "condition", "enabled", "notes",
	]);
	const ALLOWED_ALERT_METRICS = new Set<WatchAlertMetric>([
		"price", "priceChange24h", "spreadBps", "fundingAnnualizedPct", "entryPriceSpreadBps", "annualizedSpreadPct",
	]);

	const ALLOWED_CROSS_METRICS = new Set<WatchAlertMetric>(["entryPriceSpreadBps", "annualizedSpreadPct"]);
	const ALLOWED_SINGLE_METRICS = new Set<WatchAlertMetric>(["price", "priceChange24h", "spreadBps", "fundingAnnualizedPct"]);

	function parseWatchCondition(raw: unknown, scope: string): WatchAlertCondition | null {
		if (raw === null || raw === undefined) return null;
		if (typeof raw !== "object" || Array.isArray(raw)) throw new Error("提醒条件格式无效");
		const rec = raw as Record<string, unknown>;
		const metric = String(rec.metric || "") as WatchAlertMetric;
		if (!ALLOWED_ALERT_METRICS.has(metric)) throw new Error("不支持的提醒指标");
		if (scope === "cross" && !ALLOWED_CROSS_METRICS.has(metric)) throw new Error("跨所候选仅支持入场价差或年化费率差指标");
		if (scope !== "cross" && !ALLOWED_SINGLE_METRICS.has(metric)) throw new Error("单所候选不支持跨所套利指标");
		const operator = String(rec.operator || "") as WatchAlertOperator;
		if (operator !== "gte" && operator !== "lte") throw new Error("不支持的提醒比较方向");
		const threshold = Number(rec.threshold);
		if (!Number.isFinite(threshold)) throw new Error("提醒阈值必须为有效数字");
		const rawHyst = rec.hysteresis === undefined || rec.hysteresis === null || rec.hysteresis === "" ? 0 : Number(rec.hysteresis);
		if (!Number.isFinite(rawHyst) || rawHyst < 0) throw new Error("退出滞后必须为非负有限数字");
		const minDwellRaw = Number(rec.minDwellSec ?? 15);
		const cooldownRaw = Number(rec.cooldownSec ?? 300);
		const minDwellSec = Number.isFinite(minDwellRaw) ? Math.max(0, Math.min(3600, Math.floor(minDwellRaw))) : 15;
		const cooldownSec = Number.isFinite(cooldownRaw) ? Math.max(10, Math.min(86400, Math.floor(cooldownRaw))) : 300;
		return { metric, operator, threshold, hysteresis: rawHyst, minDwellSec, cooldownSec };
	}

	app.get("/watchlist", async (c) => {
		const denied = authorize(c);
		if (denied) return denied;
		const principalKey = principalOf(c);
		try {
			const [items, events] = await Promise.all([
				listWatchlistItems(db, principalKey),
				listWatchAlertEvents(db, principalKey, 30),
			]);
			c.header("Cache-Control", "no-store");
			return c.json({ success: true, items, events });
		} catch {
			return c.json({ success: false, message: "读取关注列表失败" }, 500);
		}
	});

	app.post("/watchlist", async (c) => {
		const denied = authorize(c);
		if (denied) return denied;
		const locked = checkConfigWritable(c);
		if (locked) return locked;
		let raw: unknown;
		try {
			raw = await readBoundedJson(c);
		} catch (err) {
			if (err instanceof PayloadTooLargeError) return c.json({ success: false, message: "请求体过大" }, 413);
			return c.json({ success: false, message: "请求体必须为合法 JSON" }, 400);
		}
		if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
			return c.json({ success: false, message: "关注参数格式无效" }, 400);
		}
		const body = raw as Record<string, unknown>;
		for (const k of Object.keys(body)) {
			if (!ALLOWED_WATCH_KEYS.has(k)) return c.json({ success: false, message: `不允许传入未声明字段: ${k}` }, 400);
		}
		const symbol = normalizeBoardSymbol(body.symbol);
		if (!symbol) return c.json({ success: false, message: "标的格式无效" }, 400);
		const active = analyzerDeps?.activeExchange ?? getExchangeType();
		const scope = normalizeBoardScope(body.scope, active);
		const board = normalizeBoardCategory(body.board, scope);
		const assetClass = body.assetClass === "us_equity" || board === "us_equity" ? "us_equity" : "crypto_perp";
		const candidateKey = typeof body.candidateKey === "string" && body.candidateKey.trim()
			? body.candidateKey.trim().slice(0, 128)
			: `${scope}:${symbol}:${board}`;
		const validVenue = (v: unknown): MarketBoardExchange | null =>
			v === "binance" || v === "okx" || v === "gate" ? v : null;
		let condition: WatchAlertCondition | null = null;
		try {
			condition = parseWatchCondition(body.condition, scope);
		} catch (err) {
			return c.json({ success: false, message: err instanceof Error ? err.message : "提醒条件无效" }, 400);
		}
		const principalKey = principalOf(c);
		try {
			const item = await upsertWatchlistItem(db, principalKey, {
				candidateKey,
				symbol,
				scope,
				board,
				assetClass,
				longExchange: validVenue(body.longExchange),
				shortExchange: validVenue(body.shortExchange),
				ruleVersion: typeof body.ruleVersion === "string" ? body.ruleVersion.slice(0, 48) : "watch-v1",
				condition,
				enabled: body.enabled !== false,
				notes: typeof body.notes === "string" ? body.notes : "",
			});
			const items = await listWatchlistItems(db, principalKey);
			return c.json({ success: true, item, items });
		} catch (err) {
			return c.json({ success: false, message: err instanceof Error ? err.message : "保存关注项失败" }, 400);
		}
	});

	app.delete("/watchlist/:id", async (c) => {
		const denied = authorize(c);
		if (denied) return denied;
		const locked = checkConfigWritable(c);
		if (locked) return locked;
		const principalKey = principalOf(c);
		const deleted = await deleteWatchlistItem(db, principalKey, c.req.param("id"));
		if (!deleted) return c.json({ success: false, message: "未找到该关注项" }, 404);
		const items = await listWatchlistItems(db, principalKey);
		return c.json({ success: true, items });
	});

	// In-app alert evaluation while page is open (zero external webhooks/messages).
	// Evaluates directly against full raw venue snapshots (NEVER truncated at Top 100 or filtered by gainers/primary-direction!).
	app.post("/watchlist/evaluate", async (c) => {
		const denied = authorize(c);
		if (denied) return denied;
		const locked = checkConfigWritable(c);
		if (locked) return locked;
		const principalKey = principalOf(c);
		try {
			const current = await listWatchlistItems(db, principalKey);
			if (!current.some((w) => w.enabled && w.condition)) {
				const events = await listWatchAlertEvents(db, principalKey, 30);
				return c.json({ success: true, items: current, newlyTriggered: [], events });
			}
			const needsCross = current.some((w) => w.enabled && w.condition && w.scope === "cross");
			const singleVenuesNeeded = new Set<MarketBoardExchange>();
			for (const w of current) {
				if (w.enabled && w.condition && w.scope !== "cross") singleVenuesNeeded.add(w.scope);
			}
			const allVenues = needsCross ? await fetchAllVenuesBoardSnapshots() : null;
			const singleSnaps = new Map<MarketBoardExchange, Awaited<ReturnType<typeof fetchVenueBoardSnapshot>>>();
			await Promise.all(
				[...singleVenuesNeeded].map(async (ex) => {
					const snap = allVenues ? allVenues[ex] : await fetchVenueBoardSnapshot(ex).catch(() => null);
					if (snap) singleSnaps.set(ex, snap);
				}),
			);
			const evalNow = Date.now();

			const evalResult = await evaluatePrincipalWatchlist(db, principalKey, (item) => {
				if (!item.condition) return { value: null, observedAt: null, invalidReason: "未配置提醒条件" };
				if (item.scope === "cross") {
					if (!allVenues || !item.longExchange || !item.shortExchange || item.longExchange === item.shortExchange) {
						return { value: null, observedAt: null, invalidReason: "跨所双腿行情不可用" };
					}
					const lRow = allVenues[item.longExchange]?.rows.find((r) => r.symbol === item.symbol && r.assetClass === "crypto_perp");
					const sRow = allVenues[item.shortExchange]?.rows.find((r) => r.symbol === item.symbol && r.assetClass === "crypto_perp");
					if (!lRow || !sRow) {
						return { value: null, observedAt: null, invalidReason: "原方向跨所候选当前不可用" };
					}
					const evaluated = evaluateDirectedPair(lRow, sRow, item.board === "cross_spread", evalNow, {});
					if (!evaluated) {
						return { value: null, observedAt: null, invalidReason: "原方向双腿报价已过期或偏斜超限" };
					}
					return extractWatchMetricFromRow(item.condition.metric, evaluated);
				}
				const snap = singleSnaps.get(item.scope);
				if (!snap) return { value: null, observedAt: null, invalidReason: "交易所公开行情暂不可用" };
				const rows = item.assetClass === "us_equity" ? (snap.equities ?? []) : snap.rows;
				const match = rows.find((r) => r.symbol === item.symbol && r.assetClass === item.assetClass);
				if (!match) return { value: null, observedAt: null, invalidReason: "当前交易所未找到该标的" };
				return extractWatchMetricFromRow(item.condition.metric, match);
			}, evalNow);
			const events = await listWatchAlertEvents(db, principalKey, 30);
			c.header("Cache-Control", "no-store");
			return c.json({
				success: true,
				items: evalResult.items,
				newlyTriggered: evalResult.newlyTriggered,
				events,
			});
		} catch {
			return c.json({ success: false, message: "评估关注提醒失败" }, 500);
		}
	});

	app.post("/watchlist/alerts/:id/review", async (c) => {
		const denied = authorize(c);
		if (denied) return denied;
		const locked = checkConfigWritable(c);
		if (locked) return locked;
		let note = "";
		try {
			const raw = await readBoundedJson(c);
			if (raw && typeof raw === "object" && !Array.isArray(raw)) {
				note = String((raw as Record<string, unknown>).reviewNote || "").slice(0, 200);
			}
		} catch (err) {
			if (err instanceof PayloadTooLargeError) return c.json({ success: false, message: "请求体过大" }, 413);
		}
		const principalKey = principalOf(c);
		const ok = await markAlertEventReviewed(db, principalKey, c.req.param("id"), note);
		const events = await listWatchAlertEvents(db, principalKey, 30);
		return c.json({ success: ok, events });
	});

	return app;
}
