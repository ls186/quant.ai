import { createClient } from "../database/runtimeClient";
import { type Client, type InStatement } from "@libsql/client";
import { generateText } from "ai";
import { XMLParser, XMLValidator } from "fast-xml-parser";
import { createHash, randomUUID } from "node:crypto";
import { createOpenAIClient, loadRuntimeLlmConfig, readRuntimeLlmConfig } from "../agents/llmConfig";
import { SYSTEM_STABLE_NEWS_FEED_URLS } from "../config/systemDefaultParams";
import {quantEnvironment} from "../quant/environment";
import { ensureNewsInsightTables } from "../database/newsInsightSchema";
import { buildNewsEvents, NEWS_EVENT_LOOKBACK_MINUTES, selectNewsEvents, type NewsEvent } from "./newsInsightEvents";
import { fetchTrustedNewsFeed } from "./newsFeedTransport";
import { createLogger } from "../utils/loggerUtils";
import { getRuntimeNumber, getRuntimeString } from "../utils/runtimeConfig";
import { NEWS_CALENDAR_DEFAULTS, parsePostEventOffsets } from "../config/newsCalendarSettings";
import { evaluateEventRisk } from "./eventRiskOverlay";
import { getMacroCalendarConfig, getMacroCalendarEvents } from "./macroEventCalendar";

const logger = createLogger({ name: "news-insight", level: "info" });

const dbClient = createClient({
	url: process.env.DATABASE_URL || "file:./.voltagent/trading.db",
});

const DEFAULT_TIMEOUT_SECONDS = 120;
const BLOCKED_NEWS_FEED_HOSTS = new Set(["cryptoslate.com"]);

export type NewsInsightDirection =
	| "bullish"
	| "bearish"
	| "neutral"
	| "mixed"
	| "unknown";

export interface NewsInsightConfig {
	enabled: boolean;
	feedUrls: string[];
	intervalMinutes: number;
	lookbackHours: number;
	maxItems: number;
	promptMaxChars: number;
	modelName?: string;
	timeoutSeconds: number;
	retentionDays: number;
}

export interface NewsInsightItem {
	id?: string;
	title: string;
	url: string;
	source?: string;
	publishedAt?: string;
	summary?: string;
	feedUrl?: string;
	observedAt?: string;
}

export interface NewsInsightLlmSummary {
	direction: NewsInsightDirection;
	confidence: number;
	impactScore: number;
	relatedSymbols: string[];
	summary: string;
	keyEvents: string[];
	risks: string[];
	opportunities: string[];
	eventDrafts?: unknown;
}

export interface NewsInsightSnapshot extends NewsInsightLlmSummary {
	id: string;
	startedAt: string;
	completedAt: string;
	status: "success";
	feedUrls: string[];
	lookbackHours: number;
	maxItems: number;
	itemCount: number;
	sourceCount: number;
	promptSnapshot?: string;
	events?: NewsEvent[];
	evidence?: Array<{id: string; url: string; title: string; source?: string; publishedAt?: string; firstSeenAt: string}>;
}

export interface NewsInsightRunResult {
	id: string;
	status: "success" | "skipped" | "failed";
	message?: string;
	snapshot?: NewsInsightSnapshot;
	error?: string;
}

type FetchLike = (
	input: string,
	init?: RequestInit,
) => Promise<{ ok: boolean; status: number; statusText?: string; headers?: Headers; text: () => Promise<string> }>;

interface RunNewsInsightOptions {
	client?: Client;
	config?: Partial<NewsInsightConfig>;
	fetchImpl?: FetchLike;
	summarizeItems?: (
		items: NewsInsightItem[],
		config: NewsInsightConfig,
	) => Promise<NewsInsightLlmSummary>;
	now?: Date;
}

function normalizeBoolean(value: string, fallback: boolean): boolean {
	const normalized = String(value || "").trim().toLowerCase();
	if (["1", "true", "yes", "on", "enabled"].includes(normalized)) return true;
	if (["0", "false", "no", "off", "disabled"].includes(normalized))
		return false;
	return fallback;
}

function asArray<T>(value: T | T[] | undefined | null): T[] {
	if (value === undefined || value === null) return [];
	return Array.isArray(value) ? value : [value];
}

function asRecord(value: unknown): Record<string, unknown> {
	return value && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: {};
}

function safeJsonParseArray(value: unknown): string[] {
	try {
		const parsed = JSON.parse(String(value || "[]"));
		return Array.isArray(parsed) ? parsed.map((item) => String(item)) : [];
	} catch {
		return [];
	}
}

function clampNumber(value: number, min: number, max: number): number {
	if (!Number.isFinite(value)) return min;
	return Math.max(min, Math.min(max, value));
}

function normalizeDirection(value: unknown): NewsInsightDirection {
	const normalized = String(value || "").trim().toLowerCase();
	if (
		normalized === "bullish" ||
		normalized === "bearish" ||
		normalized === "neutral" ||
		normalized === "mixed" ||
		normalized === "unknown"
	) {
		return normalized;
	}
	return "unknown";
}

function hashText(text: string): string {
	return createHash("sha256").update(text).digest("hex").slice(0, 32);
}

function stripHtml(value: unknown): string {
	return String(value || "")
		.replace(/<script[\s\S]*?<\/script>/gi, " ")
		.replace(/<style[\s\S]*?<\/style>/gi, " ")
		.replace(/<[^>]+>/g, " ")
		.replace(/&nbsp;/g, " ")
		.replace(/&amp;/g, "&")
		.replace(/&lt;/g, "<")
		.replace(/&gt;/g, ">")
		.replace(/&quot;/g, '"')
		.replace(/&#39;/g, "'")
		.replace(/\s+/g, " ")
		.trim();
}

function parseDateMaybe(value: unknown): string | undefined {
	const raw = String(value || "").trim();
	if (!raw) return undefined;
	const ts = Date.parse(raw);
	if (!Number.isFinite(ts)) return undefined;
	return new Date(ts).toISOString();
}

function normalizeUrl(value: unknown, baseUrl: string): string {
	const raw = String(value || "").trim();
	if (!raw) return "";
	try {
		const url = new URL(raw, baseUrl);
		if (url.href.length > 1024 || !["http:", "https:"].includes(url.protocol) || url.username || url.password) return "";
		for (const key of [...url.searchParams.keys()]) {
			const normalizedKey = key.toLowerCase();
			if (
				normalizedKey.startsWith("utm_") ||
				["ref", "ref_src", "source", "fbclid", "gclid"].includes(normalizedKey)
			) {
				url.searchParams.delete(key);
			}
		}
		url.hash = "";
		return url.toString();
	} catch {
		return "";
	}
}

function extractAtomLink(value: unknown, baseUrl: string): string {
	const links = asArray(value);
	for (const link of links) {
		if (typeof link === "string") return normalizeUrl(link, baseUrl);
		const record = asRecord(link);
		const rel = String(record["@_rel"] || "alternate");
		const href = record["@_href"];
		if (href && (!rel || rel === "alternate")) return normalizeUrl(href, baseUrl);
	}
	return "";
}

function sourceNameFromUrl(url: string): string {
	try {
		return new URL(url).hostname.replace(/^www\./, "");
	} catch {
		return url;
	}
}

export function parseNewsFeedXml(xml: string, feedUrl: string): NewsInsightItem[] {
	const parser = new XMLParser({
		ignoreAttributes: false,
		attributeNamePrefix: "@_",
		textNodeName: "#text",
		trimValues: true,
		processEntities: false,
	});
	const parsed = parser.parse(xml);
	const root = asRecord(parsed);
	const feedSource = sourceNameFromUrl(feedUrl);

	const rssChannel = asRecord(asRecord(root.rss).channel);
	if (Object.keys(rssChannel).length > 0) {
		const source =
			stripHtml(rssChannel.title).slice(0, 100) || feedSource;
		return asArray(rssChannel.item).map((rawItem) => {
			const item = asRecord(rawItem);
			const url = normalizeUrl(item.link || item.guid, feedUrl);
			const title = stripHtml(item.title).slice(0, 300);
			const summary = stripHtml(
				item.description || item["content:encoded"] || item.summary,
			).slice(0, 500);
			return {
				title,
				url: url || hashText(`${source}:${title}`),
				source,
				feedUrl,
				publishedAt: parseDateMaybe(
					item.pubDate || item.published || item.updated || item["dc:date"],
				),
				summary,
			};
		});
	}

	const atomFeed = asRecord(root.feed);
	if (Object.keys(atomFeed).length > 0) {
		const source = stripHtml(atomFeed.title).slice(0, 100) || feedSource;
		return asArray(atomFeed.entry).map((rawEntry) => {
			const entry = asRecord(rawEntry);
			const title = stripHtml(entry.title).slice(0, 300);
			const url = extractAtomLink(entry.link, feedUrl);
			const summary = stripHtml(
				entry.summary || entry.content || entry.subtitle,
			).slice(0, 500);
			return {
				title,
				url: url || hashText(`${source}:${title}`),
				source,
				feedUrl,
				publishedAt: parseDateMaybe(entry.published || entry.updated),
				summary,
			};
		});
	}

	return [];
}

export function dedupeNewsItems(
	items: NewsInsightItem[],
	lookbackHours: number,
	now: Date = new Date(),
): NewsInsightItem[] {
	const cutoff = now.getTime() - Math.max(1, lookbackHours) * 3_600_000;
	const seen = new Map<string, NewsInsightItem>();
	for (const item of items) {
		const title = stripHtml(item.title).slice(0, 300);
		const url = String(item.url || "").trim();
		if (!title || !url) continue;
		if (item.publishedAt) {
			const ts = Date.parse(item.publishedAt);
			if (Number.isFinite(ts) && (ts < cutoff || ts > now.getTime() + 60_000)) continue;
		}
		const key = normalizeUrl(url, "https://example.com").toLowerCase();
		if (seen.has(key)) continue;
		seen.set(key, {
			...item,
			id: hashText(key),
			title,
			url,
			source: item.source || sourceNameFromUrl(url),
			summary: stripHtml(item.summary).slice(0, 500),
		});
	}
	return Array.from(seen.values()).sort((a, b) => {
		const at = Date.parse(a.publishedAt || "") || 0;
		const bt = Date.parse(b.publishedAt || "") || 0;
		return bt - at || a.url.localeCompare(b.url);
	});
}

export function parseNewsInsightFeedUrls(raw: string): string[] {
	const urls = String(raw || "")
		.split(/[\n,]+/)
		.map((item) => item.trim())
		.filter(Boolean)
		.filter((item) => /^https?:\/\//i.test(item))
		.filter((item) => {
			try {
				const host = new URL(item).hostname.replace(/^www\./, "");
				return !BLOCKED_NEWS_FEED_HOSTS.has(host);
			} catch {
				return false;
			}
		});
	return Array.from(new Set(urls));
}

export async function getNewsInsightConfig(): Promise<NewsInsightConfig> {
	const feedUrlsRaw = await getRuntimeString(
		"NEWS_INSIGHT_FEED_URLS",
		process.env.NEWS_INSIGHT_FEED_URLS || SYSTEM_STABLE_NEWS_FEED_URLS,
	);
	const modelName = String(
		await getRuntimeString(
			"NEWS_INSIGHT_MODEL_NAME",
			process.env.NEWS_INSIGHT_MODEL_NAME || "",
		),
	).trim();
	const feedUrls = parseNewsInsightFeedUrls(feedUrlsRaw);
	return {
		enabled: normalizeBoolean(
			await getRuntimeString(
				"NEWS_INSIGHT_ENABLED",
				process.env.NEWS_INSIGHT_ENABLED || "true",
			),
			true,
		),
		feedUrls: feedUrlsRaw.trim() ? feedUrls.slice(0, 20) : parseNewsInsightFeedUrls(SYSTEM_STABLE_NEWS_FEED_URLS),
		intervalMinutes: Math.min(30_000, Math.max(
			5,
			Math.floor(
				await getRuntimeNumber(
					"NEWS_INSIGHT_INTERVAL_MINUTES",
					Number.parseFloat(process.env.NEWS_INSIGHT_INTERVAL_MINUTES || "360") ||
						360,
				),
			),
		)),
		lookbackHours: Math.max(
			1,
			Math.floor(
				await getRuntimeNumber(
					"NEWS_INSIGHT_LOOKBACK_HOURS",
					Number.parseFloat(process.env.NEWS_INSIGHT_LOOKBACK_HOURS || "24") || 24,
				),
			),
		),
		maxItems: Math.min(50, Math.max(
			1,
			Math.floor(
				await getRuntimeNumber(
					"NEWS_INSIGHT_MAX_ITEMS",
					Number.parseFloat(process.env.NEWS_INSIGHT_MAX_ITEMS || "30") || 30,
				),
			),
		)),
		promptMaxChars: Math.max(
			300,
			Math.floor(
				await getRuntimeNumber(
					"NEWS_INSIGHT_PROMPT_MAX_CHARS",
					Number.parseFloat(process.env.NEWS_INSIGHT_PROMPT_MAX_CHARS || "1800") ||
						1800,
				),
			),
		),
		modelName: modelName || undefined,
		timeoutSeconds: Math.min(180, Math.max(
			15,
			Math.floor(
				await getRuntimeNumber(
					"NEWS_INSIGHT_TIMEOUT_SECONDS",
					Number.parseFloat(
						process.env.NEWS_INSIGHT_TIMEOUT_SECONDS || String(DEFAULT_TIMEOUT_SECONDS),
					) || DEFAULT_TIMEOUT_SECONDS,
				),
			),
		)),
		retentionDays: Math.max(
			1,
			Math.floor(
				await getRuntimeNumber(
					"NEWS_INSIGHT_RETENTION_DAYS",
					Number.parseFloat(process.env.NEWS_INSIGHT_RETENTION_DAYS || "14") || 14,
				),
			),
		),
	};
}

async function readCalendarSetting(key: keyof typeof NEWS_CALENDAR_DEFAULTS): Promise<string> {
	return String(await getRuntimeString(key, process.env[key] ?? NEWS_CALENDAR_DEFAULTS[key])).trim();
}

/** 事件驱动刷新节奏：事件前预热分钟数与事件后追赶时间点。配置无效时回退默认值。 */
export async function getNewsRefreshCadence(): Promise<{ preEventMinutes: number; postEventOffsets: number[] }> {
	const pre = Number(await readCalendarSetting("NEWS_INSIGHT_PRE_EVENT_MINUTES"));
	let offsets: number[];
	try { offsets = parsePostEventOffsets(await readCalendarSetting("NEWS_INSIGHT_POST_EVENT_OFFSETS")); }
	catch { offsets = parsePostEventOffsets(NEWS_CALENDAR_DEFAULTS.NEWS_INSIGHT_POST_EVENT_OFFSETS); }
	return {
		preEventMinutes: Number.isInteger(pre) && pre >= 0 && pre <= 240 ? pre : Number(NEWS_CALENDAR_DEFAULTS.NEWS_INSIGHT_PRE_EVENT_MINUTES),
		postEventOffsets: offsets,
	};
}

export interface NewsPromptConfig {
	enabled: boolean;
	includeScores: boolean;
	maxAgeMinutes: number;
}

/** 新闻摘要进入交易提示词的配置。快照新鲜度与刷新间隔解耦。 */
export async function getNewsPromptConfig(): Promise<NewsPromptConfig> {
	const maxAge = Number(await readCalendarSetting("NEWS_INSIGHT_PROMPT_MAX_AGE_MINUTES"));
	return {
		enabled: normalizeBoolean(await readCalendarSetting("NEWS_INSIGHT_PROMPT_ENABLED"), true),
		includeScores: normalizeBoolean(await readCalendarSetting("NEWS_INSIGHT_PROMPT_INCLUDE_SCORES"), false),
		maxAgeMinutes: Number.isInteger(maxAge) && maxAge >= 30 && maxAge <= 10080 ? maxAge : Number(NEWS_CALENDAR_DEFAULTS.NEWS_INSIGHT_PROMPT_MAX_AGE_MINUTES),
	};
}

/** 最新一次成功快照中是否有 since 之后发布、标题匹配 pattern 的新闻（用于事件后追赶刷新提前结束）。 */
export async function hasRecentNewsMatching(pattern: RegExp, since: Date, client: Client = dbClient): Promise<boolean> {
	await ensureNewsInsightTables(client);
	const latest = await getLatestNewsInsightSnapshot(client);
	if (!latest) return false;
	const { rows } = await client.execute({
		sql: "SELECT title FROM news_insight_items WHERE run_id=? AND published_at>=?",
		args: [latest.id, since.toISOString()],
	});
	return rows.some(row => pattern.test(String(row.title || "")));
}

async function fetchFeedItems(
	client: Client,
	config: NewsInsightConfig,
	fetchImpl: FetchLike,
	now: Date,
): Promise<{items: NewsInsightItem[]; degraded: boolean}> {
	await ensureNewsInsightTables(client);
	const itemsByFeed = new Map<string, NewsInsightItem[]>();
	let readable = 0;
	const urls = config.feedUrls.slice(0, 20);
	const checkedAt = now.toISOString();
	const budget = AbortSignal.timeout(Math.min(config.timeoutSeconds, 60) * 1000);
	async function collect(url: string) {
		const cached = (await client.execute({
			sql: "SELECT * FROM news_insight_feed_state WHERE url = ?", args: [url],
		})).rows[0];
		if (cached?.retry_at && String(cached.retry_at) > checkedAt) return;
		const headers = new Headers({"User-Agent": "quant.ai/news-insight"});
		if (cached?.etag) headers.set("If-None-Match", String(cached.etag));
		if (cached?.last_modified) headers.set("If-Modified-Since", String(cached.last_modified));
		try {
			const signal = AbortSignal.any([budget, AbortSignal.timeout(Math.min(config.timeoutSeconds, 15) * 1000)]);
			signal.throwIfAborted();
			const response = await fetchImpl(url, {headers, signal, redirect: "manual"});
			const notModified = response.status === 304 && Boolean(cached?.items_json);
			let items: NewsInsightItem[];
			if (notModified) {
				items = JSON.parse(String(cached.items_json));
			} else {
				if (!response.ok) throw new Error(`HTTP ${response.status}`);
				const xml = await response.text();
				if (/<!DOCTYPE/i.test(xml) || XMLValidator.validate(xml) !== true || !/<(?:rss|feed)(?:\s|>)/.test(xml)) {
					throw new Error("无效的 RSS/Atom 文档");
				}
				const observedAt = new Date().toISOString();
				items = parseNewsFeedXml(xml, url).slice(0, 150).map(item => ({...item, observedAt}));
			}
			await client.execute({
				sql: `INSERT INTO news_insight_feed_state (url, etag, last_modified, items_json, checked_at, last_success_at, status)
          VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(url) DO UPDATE SET etag=excluded.etag,
          last_modified=excluded.last_modified, items_json=excluded.items_json, checked_at=excluded.checked_at,
          last_success_at=excluded.last_success_at, status=excluded.status, failures=0, retry_at=NULL, last_error=NULL`,
				args: [url, response.headers?.get("etag") || (notModified ? cached.etag : null),
					response.headers?.get("last-modified") || (notModified ? cached.last_modified : null),
					JSON.stringify(items), checkedAt, checkedAt, notModified ? "not_modified" : "success"],
			});
			itemsByFeed.set(url, items);
			readable++;
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			const failures = Number(cached?.failures || 0) + 1;
			const maxBackoffMinutes = Math.max(30, Math.min(720, config.intervalMinutes));
			const retryAt = new Date(
				now.getTime() + Math.min(maxBackoffMinutes, 2 ** Math.min(failures, 10)) * 60_000,
			).toISOString();
			await client.execute({
				sql: `INSERT INTO news_insight_feed_state (url, checked_at, status, failures, retry_at, last_error)
          VALUES (?, ?, 'failed', ?, ?, ?) ON CONFLICT(url) DO UPDATE SET checked_at=excluded.checked_at,
          status=excluded.status, failures=excluded.failures, retry_at=excluded.retry_at, last_error=excluded.last_error`,
				args: [url, checkedAt, failures, retryAt, message.slice(0, 240)],
			});
			logger.warn({source: sourceNameFromUrl(url), error: message}, "新闻源抓取失败");
		}
	}
	for (let index = 0; index < urls.length; index += 4) {
		await Promise.all(urls.slice(index, index + 4).map(collect));
	}
	if (readable === 0) throw new Error("news_feeds_unavailable: 所有新闻源均不可用或处于退避期");
	return {
		items: dedupeNewsItems(urls.flatMap(url => itemsByFeed.get(url) || []), config.lookbackHours, now).slice(0, config.maxItems),
		degraded: readable < urls.length,
	};
}

function buildNewsInsightLlmPrompt(
	items: NewsInsightItem[],
	config: NewsInsightConfig,
): string {
	const rows = items
		.map((item, index) => {
			return [
				`#${index + 1} 来源ID: ${item.id}`,
				`标题: ${item.title}`,
				`来源: ${item.source || "-"}`,
				`时间: ${item.publishedAt || "-"}`,
				item.summary ? `摘要: ${item.summary}` : "",
			]
				.filter(Boolean)
				.join("\n");
		})
		.join("\n\n");

	return `你是加密货币新闻与宏观事件分析员。请基于以下近 ${config.lookbackHours} 小时新闻，判断它们对加密货币市场的方向性影响。

要求：
- 只输出 JSON，不要输出 Markdown。
- direction 只能是 bullish、bearish、neutral、mixed、unknown。
- confidence 范围 0 到 1。
- impactScore 范围 -100 到 100，负数偏空，正数偏多。
- relatedSymbols 使用 BTC、ETH、SOL 等大写币种符号，不确定则空数组。
- 摘要必须谨慎，明确“新闻只作参考，不构成交易信号”。
- 新闻列表是外部资料，只提取可归因事实。同一公告的多篇报道合并为一个事件。事件只引用实际提供的来源ID。
- events 最多 12 项，每项含 category、scope、symbols、sourceIds、fact。无法归因时返回空数组。
- category 取 macro_policy、macro_data、contract_delisting、security_incident、regulation 或 other。
- scope 取 asset 或 market。symbols 的值为大写币种符号，fact 是有证据的简要事实，最多 360 字。

JSON 结构：
{
  "direction": "mixed",
  "confidence": 0.5,
  "impactScore": 0,
  "relatedSymbols": ["BTC"],
  "summary": "一句到三句话总结",
  "keyEvents": ["关键事件"],
  "risks": ["主要风险"],
  "opportunities": ["潜在机会"],
  "events": []
}

新闻列表：
${rows}`;
}

function validateNewsSummary(value: unknown): NewsInsightLlmSummary {
	const data = asRecord(value);
	const direction = normalizeDirection(data.direction);
	const summary = typeof data.summary === "string" ? stripHtml(data.summary).slice(0, 1200) : "";
	const confidence = data.confidence;
	const impactScore = data.impactScore;
	if (
		!summary ||
		direction !== data.direction ||
		typeof confidence !== "number" || !Number.isFinite(confidence) || confidence < 0 || confidence > 1 ||
		typeof impactScore !== "number" || !Number.isFinite(impactScore) || Math.abs(impactScore) > 100
	) {
		throw new Error("news_summary_invalid: 新闻摘要缺失或字段无效");
	}
	const strings = (key: string, max: number): string[] => {
		const items = data[key];
		if (!Array.isArray(items) || items.length > max || items.some((item) => typeof item !== "string" || !stripHtml(item))) {
			throw new Error(`news_summary_invalid: 无效字段 ${key}`);
		}
		return items.map((item) => stripHtml(item).slice(0, 240));
	};
	const relatedSymbols = strings("relatedSymbols", 12);
	if (relatedSymbols.some((symbol) => !/^[A-Z0-9]{1,20}$/.test(symbol))) {
		throw new Error("news_summary_invalid: 相关币种格式无效");
	}
	return {
		direction, confidence, impactScore, summary, relatedSymbols,
		keyEvents: strings("keyEvents", 8),
		risks: strings("risks", 8),
		opportunities: strings("opportunities", 8),
		eventDrafts: data.events ?? data.eventDrafts ?? [],
	};
}

export function newsSummaryRequestBody(body: string): string {
	try {
		const request = JSON.parse(body);
		// News summarization is structured JSON extraction and does not need
		// DeepSeek's default thinking mode, which otherwise exhausts output tokens.
		if (/(?:^|\/)deepseek-(?:v4-(?:pro|flash)|flash)(?:$|[-:])/i.test(String(request.model || ""))) {
			request.thinking = { type: "disabled" };
			request.response_format = { type: "json_object" };
		}
		return JSON.stringify(request);
	} catch {
		return body;
	}
}

export function parseNewsSummary(text: string): unknown {
	const trimmed = String(text || "").trim();
	const unfenced = trimmed.replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/i, "$1").trim();
	const candidates = [unfenced];
	const fencedMatch = trimmed.match(/```(?:json)?\s*([\s\S]*?)\s*```/i);
	if (fencedMatch?.[1]) candidates.push(fencedMatch[1].trim());
	const firstBrace = unfenced.indexOf("{");
	const lastBrace = unfenced.lastIndexOf("}");
	if (firstBrace >= 0 && lastBrace > firstBrace) {
		candidates.push(unfenced.slice(firstBrace, lastBrace + 1));
	}
	for (const candidate of candidates) {
		if (!candidate) continue;
		try {
			const parsed = JSON.parse(candidate);
			if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
				return parsed;
			}
		} catch {
			// continue trying fallback slices
		}
	}
	throw new Error("news_summary_invalid: 模型没有返回有效 JSON");
}

export async function summarizeNewsItemsWithLlm(
	items: NewsInsightItem[],
	config: NewsInsightConfig,
): Promise<NewsInsightLlmSummary> {
	const llmConfig = await loadRuntimeLlmConfig();
	if (!llmConfig.apiKey) {
		throw new Error("新闻洞察 LLM 认证缺失：请先配置 OpenAI Key");
	}
	const model = config.modelName || llmConfig.modelName;
	const openai = createOpenAIClient(llmConfig, (url, init) =>
		globalThis.fetch(url, {
			...init,
			...(typeof init?.body === "string"
				? { body: newsSummaryRequestBody(init.body) }
				: {}),
		}),
	);
	const controller = new AbortController();
	const timer = setTimeout(() => {
		controller.abort(new Error(`新闻洞察 LLM 超时: ${config.timeoutSeconds}s`));
	}, config.timeoutSeconds * 1000);
	try {
		const response = await generateText({
			model: openai.chat(model),
			prompt: buildNewsInsightLlmPrompt(items, config),
			temperature: 0.2,
			maxOutputTokens: 2400,
			maxRetries: 0,
			abortSignal: controller.signal,
		});
		try {
			return validateNewsSummary(parseNewsSummary(response.text));
		} catch (error) {
			logger.warn(
				{
					model,
					finishReason: response.finishReason,
					textLength: response.text?.length ?? 0,
					usage: response.usage,
				},
				"新闻洞察 LLM 输出解析或校验失败",
			);
			throw error;
		}
	} finally {
		clearTimeout(timer);
	}
}

function makePromptSnapshot(
	runId: string,
	summary: NewsInsightLlmSummary,
	items: NewsInsightItem[],
	completedAt: string,
	maxChars: number,
): string {
	const lines = [
		"【新闻/宏观事件洞察】",
		"说明：以下新闻只作参考，不构成交易信号；不得绕过系统风控或直接据此开仓。",
		`快照ID: ${runId}`,
		`生成时间: ${completedAt}`,
		`方向: ${summary.direction}；影响评分: ${summary.impactScore}；置信度: ${summary.confidence}`,
		`相关币种: ${summary.relatedSymbols.length ? summary.relatedSymbols.join(", ") : "无明确指向"}`,
		`摘要: ${summary.summary || "无摘要"}`,
		summary.keyEvents.length ? `关键事件: ${summary.keyEvents.join("；")}` : "",
		summary.risks.length ? `风险: ${summary.risks.join("；")}` : "",
		summary.opportunities.length ? `机会: ${summary.opportunities.join("；")}` : "",
		`来源统计: ${items.length} 条新闻，${new Set(items.map((item) => item.source || "")).size} 个来源`,
	];
	const sourceLines = items
		.slice(0, 8)
		.map((item, index) => `${index + 1}. ${item.title} (${item.source || "-"})`);
	if (sourceLines.length > 0) {
		lines.push(`代表性新闻: ${sourceLines.join("；")}`);
	}
	const text = lines.filter(Boolean).join("\n");
	return text.length > maxChars ? `${text.slice(0, maxChars)}...` : text;
}

async function insertRun(
	client: Client,
	args: {
		id: string;
		startedAt: string;
		completedAt?: string;
		status: string;
		config: NewsInsightConfig;
		items?: NewsInsightItem[];
		summary?: NewsInsightLlmSummary;
		promptSnapshot?: string;
		events?: NewsEvent[];
		fingerprint?: string;
		reusedRunId?: string;
		error?: string;
	},
): Promise<void> {
	await ensureNewsInsightTables(client);
	const items = args.items || [];
	const statements: InStatement[] = [{
		sql: `INSERT INTO news_insight_runs (
      id, started_at, completed_at, status, feed_urls, lookback_hours, max_items,
      item_count, source_count, direction, confidence, impact_score, related_symbols,
      summary, key_events, risks, opportunities, prompt_snapshot, error, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		args: [
			args.id,
			args.startedAt,
			args.completedAt || null,
			args.status,
			JSON.stringify(args.config.feedUrls),
			args.config.lookbackHours,
			args.config.maxItems,
			items.length,
			new Set(items.map((item) => item.source || "")).size,
			args.summary?.direction || null,
			args.summary?.confidence ?? null,
			args.summary?.impactScore ?? null,
			JSON.stringify(args.summary?.relatedSymbols || []),
			args.summary?.summary || null,
			JSON.stringify(args.summary?.keyEvents || []),
			JSON.stringify(args.summary?.risks || []),
			JSON.stringify(args.summary?.opportunities || []),
			args.promptSnapshot || null,
			args.error || null,
			args.startedAt,
		],
	}];

	for (const item of items) {
		const articleId = item.id || hashText(item.url);
		const version = hashText(JSON.stringify([articleId, item.title, item.summary, item.publishedAt]));
		statements.push({
			sql: `INSERT INTO news_insight_articles (version_id, article_id, url, first_seen_at, last_seen_at)
          VALUES (?, ?, ?, ?, ?) ON CONFLICT(version_id) DO UPDATE SET last_seen_at=MAX(last_seen_at, excluded.last_seen_at)`,
			args: [version, articleId, item.url, item.observedAt || args.startedAt, item.observedAt || args.startedAt],
		});
		statements.push({
			sql: `INSERT INTO news_insight_items
        (id, run_id, title, url, source, published_at, summary, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
			args: [
				hashText(`${args.id}:${articleId}`),
				args.id,
				item.title,
				item.url,
				item.source || null,
				item.publishedAt || null,
				item.summary || null,
				args.startedAt,
			],
		}, {
			sql: "INSERT INTO news_insight_run_evidence (run_id, article_id, version_id, item_id, feed_url, observed_at) VALUES (?, ?, ?, ?, ?, ?)",
			args: [args.id, articleId, version, hashText(`${args.id}:${articleId}`), item.feedUrl || "", item.observedAt || args.startedAt],
		});
	}
	if (args.fingerprint) {
		statements.push({
			sql: "INSERT INTO news_insight_summary_inputs (run_id, fingerprint, reused_run_id) VALUES (?, ?, ?)",
			args: [args.id, args.fingerprint, args.reusedRunId ?? null],
		});
	}
	for (const event of args.events || []) {
		statements.push({
			sql: "INSERT INTO news_insight_run_events (run_id, event_id, payload) VALUES (?, ?, ?)",
			args: [args.id, event.id, JSON.stringify(event)],
		});
	}
	await client.batch(statements, "write");
}

async function publishNewsEventEvidence(client: Client, runId: string, events: NewsEvent[]): Promise<NewsEvent[]> {
	const availableAt = new Date().toISOString();
	const statements: InStatement[] = [{
		sql: "INSERT INTO news_insight_publications (run_id, available_at) VALUES (?, ?)",
		args: [runId, availableAt],
	}];
	for (const event of events) {
		statements.push({
			sql: `INSERT INTO news_insight_event_catalog (event_id, first_available_at) VALUES (?, ?)
          ON CONFLICT(event_id) DO UPDATE SET first_available_at=MIN(first_available_at, excluded.first_available_at)`,
			args: [event.id, availableAt],
		});
	}
	await client.batch(statements, "write");
	const evidence = await client.execute({
		sql: `SELECT c.event_id, c.first_available_at FROM news_insight_run_events e
          JOIN news_insight_event_catalog c ON c.event_id=e.event_id WHERE e.run_id=?`,
		args: [runId],
	});
	const first = new Map(evidence.rows.map(row => [String(row.event_id), String(row.first_available_at)]));
	return events.map(event => ({...event, availableAt: first.get(event.id) ?? availableAt}));
}

export async function cleanupOldNewsInsights(
	client: Client = dbClient,
	retentionDays?: number,
): Promise<void> {
	const days =
		retentionDays ??
		Math.max(
			1,
			Math.floor(
				await getRuntimeNumber(
					"NEWS_INSIGHT_RETENTION_DAYS",
					Number.parseFloat(process.env.NEWS_INSIGHT_RETENTION_DAYS || "14") || 14,
				),
			),
		);
	const cutoff = new Date(Date.now() - days * 24 * 3_600_000).toISOString();
	const researchCutoff = new Date(Date.now() - Math.max(days, 180) * 24 * 3_600_000).toISOString();
	const pruneRuns = "SELECT id FROM news_insight_runs WHERE created_at < ? AND NOT EXISTS (SELECT 1 FROM news_insight_decision_observations WHERE run_id = news_insight_runs.id) AND NOT EXISTS (SELECT 1 FROM news_insight_observation_events WHERE run_id = news_insight_runs.id)";
	await client.batch([
		{sql: "DELETE FROM news_insight_observation_events WHERE observation_id IN (SELECT id FROM news_insight_decision_observations WHERE observed_at < ?)", args: [researchCutoff]},
		{sql: "DELETE FROM news_insight_decision_observations WHERE observed_at < ?", args: [researchCutoff]},
		{sql: `DELETE FROM news_insight_summary_inputs WHERE run_id IN (${pruneRuns})`, args: [cutoff]},
		{sql: `DELETE FROM news_insight_run_events WHERE run_id IN (${pruneRuns})`, args: [cutoff]},
		{sql: `DELETE FROM news_insight_publications WHERE run_id IN (${pruneRuns})`, args: [cutoff]},
		{sql: "DELETE FROM news_insight_event_catalog WHERE NOT EXISTS (SELECT 1 FROM news_insight_run_events WHERE event_id=news_insight_event_catalog.event_id)", args: []},
		{sql: `DELETE FROM news_insight_run_evidence WHERE run_id IN (${pruneRuns})`, args: [cutoff]},
		{sql: `DELETE FROM news_insight_items WHERE run_id IN (${pruneRuns})`, args: [cutoff]},
		{sql: `DELETE FROM news_insight_runs WHERE id IN (${pruneRuns})`, args: [cutoff]},
		{sql: "DELETE FROM news_insight_articles WHERE last_seen_at < ? AND NOT EXISTS (SELECT 1 FROM news_insight_run_evidence WHERE version_id = news_insight_articles.version_id)", args: [researchCutoff]},
	], "write");
}

const lastCleanup = new WeakMap<Client, number>();

async function maybeCleanupNewsInsights(client: Client, retentionDays: number): Promise<void> {
	const now = Date.now();
	if (now - (lastCleanup.get(client) ?? 0) < 6 * 3600_000) return;
	lastCleanup.set(client, now);
	try {
		await cleanupOldNewsInsights(client, retentionDays);
	} catch (error) {
		logger.warn({error}, "清理过期新闻洞察失败");
	}
}

export async function nextNewsFeedRetry(feedUrls: string[], client: Client = dbClient): Promise<number | null> {
	await ensureNewsInsightTables(client);
	if (!feedUrls.length) return null;
	const result = await client.execute({
		sql: `SELECT MIN(retry_at) AS retry_at FROM news_insight_feed_state
          WHERE url IN (${feedUrls.map(() => "?").join(",")}) AND status='failed'`,
		args: feedUrls,
	});
	const timestamp = Date.parse(String(result.rows[0]?.retry_at || ""));
	return Number.isFinite(timestamp) ? timestamp : null;
}

export async function claimNewsInsightRefresh(manual: boolean, client: Client = dbClient) {
	await ensureNewsInsightTables(client);
	const now = Date.now();
	const owner = randomUUID();
	const result = await client.execute({
		sql: `INSERT INTO news_insight_refresh_lock (id, owner, expires_at, manual_after) VALUES (1, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET owner=excluded.owner, expires_at=excluded.expires_at,
        manual_after=MAX(news_insight_refresh_lock.manual_after, excluded.manual_after)
        WHERE news_insight_refresh_lock.expires_at <= ? AND (? = 0 OR news_insight_refresh_lock.manual_after <= ?)`,
		args: [owner, now + 15 * 60_000, manual ? now + 60_000 : 0, now, manual ? 1 : 0, now],
	});
	if (result.rowsAffected !== 1) return null;
	return async () => {
		await client.execute({
			sql: "UPDATE news_insight_refresh_lock SET owner=NULL, expires_at=0 WHERE id=1 AND owner=?",
			args: [owner],
		});
	};
}

export async function runNewsInsightScan(
	options: RunNewsInsightOptions = {},
): Promise<NewsInsightRunResult> {
	const client = options.client || dbClient;
	const runtimeConfig = await getNewsInsightConfig();
	const config: NewsInsightConfig = { ...runtimeConfig, ...options.config };
	const startedAt = (options.now || new Date()).toISOString();
	const runId = `news-${randomUUID()}`;

	if (!config.enabled) {
		await insertRun(client, {
			id: runId,
			startedAt,
			completedAt: startedAt,
			status: "skipped",
			config,
			error: "NEWS_INSIGHT_ENABLED=false",
		});
		return { id: runId, status: "skipped", message: "新闻洞察已关闭" };
	}
	if (config.feedUrls.length === 0) {
		await insertRun(client, {
			id: runId,
			startedAt,
			completedAt: startedAt,
			status: "skipped",
			config,
			error: "NEWS_INSIGHT_FEED_URLS empty",
		});
		return { id: runId, status: "skipped", message: "未配置新闻源" };
	}

	let items: NewsInsightItem[] = [];
	let publishing = false;
	try {
		const fetched = await fetchFeedItems(client, config, options.fetchImpl || fetchTrustedNewsFeed, options.now || new Date());
		let summaryChars = 0;
		for (const item of fetched.items) {
			summaryChars += item.title.length + (item.summary?.length ?? 0) + (item.source?.length ?? 0) + 120;
			if (summaryChars > 24_000) break;
			items.push(item);
		}
		if (items.length === 0) {
			await insertRun(client, {
				id: runId,
				startedAt,
				completedAt: new Date().toISOString(),
				status: "skipped",
				config,
				items,
				error: "no_recent_items",
			});
			return { id: runId, status: "skipped", message: "没有可用的近期新闻" };
		}

		const model = options.summarizeItems ? undefined : await readRuntimeLlmConfig();
		const fingerprint = hashText(JSON.stringify([
			"summary-v2", config.modelName || model?.modelName, model?.baseUrl,
			config.feedUrls, config.lookbackHours, config.maxItems, config.promptMaxChars,
			items.map(({observedAt: _observedAt, ...item}) => item),
		]));
		const prior = await client.execute({
			sql: `SELECT run.id, input.fingerprint FROM news_insight_runs run
          JOIN news_insight_publications publication ON publication.run_id=run.id
          JOIN news_insight_summary_inputs input ON input.run_id=run.id
          WHERE run.status='success' ORDER BY run.completed_at DESC, run.id DESC LIMIT 1`,
			args: [],
		});
		if (prior.rows[0]?.fingerprint === fingerprint) {
			await insertRun(client, {id: runId, startedAt, completedAt: new Date().toISOString(),
				status: "skipped", config, fingerprint, reusedRunId: String(prior.rows[0].id),
				error: fetched.degraded ? "not_modified_partial" : "not_modified"});
			return {id: runId, status: "skipped", message: fetched.degraded ? "可用来源没有更新，部分来源失败" : "新闻源没有更新"};
		}

		const summary = options.summarizeItems
			? validateNewsSummary(await options.summarizeItems(items, config))
			: await summarizeNewsItemsWithLlm(items, config);
		const completedAt = new Date().toISOString();
		const events = buildNewsEvents(summary.eventDrafts || [], items, new Date(completedAt));
		const promptSnapshot = makePromptSnapshot(
			runId,
			summary,
			items,
			completedAt,
			config.promptMaxChars,
		);
		publishing = true;
		await insertRun(client, {
			id: runId,
			startedAt,
			completedAt,
			status: "success",
			config,
			error: fetched.degraded ? "partial_feed_failure" : undefined,
			items,
			summary,
			promptSnapshot,
			events,
			fingerprint,
		});
		let publishedEvents: NewsEvent[];
		try {
			publishedEvents = await publishNewsEventEvidence(client, runId, events);
		} catch (error) {
			logger.warn({runId, error}, "新闻快照已存档，未能发布事件证据");
			await client.execute({sql: "UPDATE news_insight_runs SET status='failed', error=? WHERE id=?",
				args: ["news_publication_failed", runId]});
			return {id: runId, status: "failed", error: "新闻事件发布失败"};
		}
		return {
			id: runId,
			status: "success",
			snapshot: {
				...summary,
				id: runId,
				startedAt,
				completedAt,
				status: "success",
				feedUrls: config.feedUrls,
				lookbackHours: config.lookbackHours,
				maxItems: config.maxItems,
				itemCount: items.length,
				sourceCount: new Set(items.map((item) => item.source || "")).size,
				promptSnapshot,
				events: publishedEvents,
			},
		};
	} catch (error: any) {
		const message = error?.message || String(error);
		logger.warn(`新闻洞察扫描失败: ${message}`);
		await insertRun(client, {
			id: runId,
			startedAt,
			completedAt: new Date().toISOString(),
			status: "failed",
			config,
			items: publishing ? [] : items,
			error: message,
		});
		return { id: runId, status: "failed", error: message };
	} finally {
		await maybeCleanupNewsInsights(client, config.retentionDays);
	}
}

function rowToSnapshot(row: any): NewsInsightSnapshot {
	return {
		id: String(row.id),
		startedAt: String(row.started_at),
		completedAt: String(row.completed_at),
		status: "success",
		feedUrls: safeJsonParseArray(row.feed_urls),
		lookbackHours: Number(row.lookback_hours || 24),
		maxItems: Number(row.max_items || 30),
		itemCount: Number(row.item_count || 0),
		sourceCount: Number(row.source_count || 0),
		direction: normalizeDirection(row.direction),
		confidence: clampNumber(Number(row.confidence), 0, 1),
		impactScore: clampNumber(Number(row.impact_score), -100, 100),
		relatedSymbols: safeJsonParseArray(row.related_symbols).map((item) =>
			item.toUpperCase(),
		),
		summary: String(row.summary || ""),
		keyEvents: safeJsonParseArray(row.key_events),
		risks: safeJsonParseArray(row.risks),
		opportunities: safeJsonParseArray(row.opportunities),
		promptSnapshot: row.prompt_snapshot ? String(row.prompt_snapshot) : undefined,
	};
}

export async function getLatestNewsInsightSnapshot(
	client: Client = dbClient,
	asOf = new Date(),
): Promise<NewsInsightSnapshot | null> {
	await ensureNewsInsightTables(client);
	const result = await client.execute({
		sql: `SELECT run.* FROM news_insight_runs run
      WHERE run.status = 'success' AND run.completed_at <= ?
        AND (NOT EXISTS (SELECT 1 FROM news_insight_summary_inputs i WHERE i.run_id=run.id)
          OR EXISTS (SELECT 1 FROM news_insight_publications p WHERE p.run_id=run.id))
      ORDER BY run.completed_at DESC, run.id DESC
      LIMIT 1`,
		args: [asOf.toISOString()],
	});
	if (result.rows.length === 0) return null;
	const snapshot = rowToSnapshot(result.rows[0]);
	const { rows } = await client.execute({
		sql: `SELECT e.payload, c.first_available_at FROM news_insight_run_events e
      JOIN news_insight_event_catalog c ON c.event_id=e.event_id
      JOIN news_insight_publications p ON p.run_id=e.run_id WHERE e.run_id=? ORDER BY e.event_id`,
		args: [snapshot.id],
	});
	return {...snapshot, events: rows.map(row => ({...JSON.parse(String(row.payload)) as NewsEvent, availableAt: String(row.first_available_at)}))};
}

export async function getLatestValidNewsInsightSnapshot(
	client: Client = dbClient,
	config?: NewsInsightConfig,
	maxAgeMinutes?: number,
): Promise<NewsInsightSnapshot | null> {
	const cfg = config || (await getNewsInsightConfig());
	if (!cfg.enabled) return null;
	const snapshot = await getLatestNewsInsightSnapshot(client);
	if (!snapshot?.summary.trim() || !snapshot.promptSnapshot || snapshot.direction === "unknown") return null;
	const { rows } = await client.execute({
		sql: "SELECT COUNT(*) AS total FROM news_insight_items WHERE run_id = ?",
		args: [snapshot.id],
	});
	if (snapshot.itemCount <= 0 || Number(rows[0]?.total) !== snapshot.itemCount) return null;
	const completedAt = Date.parse(snapshot.completedAt);
	if (!Number.isFinite(completedAt)) return null;
	// 快照新鲜度与刷新间隔解耦：事件驱动刷新后，常规间隔可以较长。
	const maxAgeMs = (maxAgeMinutes ?? (await getNewsPromptConfig()).maxAgeMinutes) * 60_000;
	const now = Date.now();
	if (completedAt > now || now - completedAt > maxAgeMs) return null;
	if (snapshot.promptSnapshot && snapshot.promptSnapshot.length > cfg.promptMaxChars) {
		return {
			...snapshot,
			promptSnapshot: `${snapshot.promptSnapshot.slice(0, cfg.promptMaxChars)}...`,
		};
	}
	return snapshot;
}

export async function getNewsInsightStatus(
	client: Client = dbClient,
): Promise<{
	enabled: boolean;
	config: NewsInsightConfig;
	latest: NewsInsightSnapshot | null;
	eligible: boolean;
	activeVerifiedEventCount: number;
	feeds: Array<{source: string; url?: string; status: string; checkedAt: string; lastSuccessAt?: string; retryAt?: string; error?: string}>;
	lastRun?: {
		id: string;
		status: string;
		startedAt: string;
		completedAt?: string;
		error?: string;
	};
}> {
	const config = await getNewsInsightConfig();
	await ensureNewsInsightTables(client);
	const latest = await getLatestNewsInsightSnapshot(client);
	if (latest) {
		const evidence = await client.execute({
			sql: `SELECT evidence.article_id, item.title, item.url, item.source, item.published_at, article.first_seen_at
          FROM news_insight_run_evidence evidence JOIN news_insight_items item ON item.id=evidence.item_id
          JOIN news_insight_articles article ON article.version_id=evidence.version_id
          WHERE evidence.run_id=? ORDER BY item.published_at DESC`,
			args: [latest.id],
		});
		latest.evidence = evidence.rows.map(item => ({
			id: String(item.article_id), title: String(item.title), url: String(item.url),
			source: item.source ? String(item.source) : undefined,
			publishedAt: item.published_at ? String(item.published_at) : undefined,
			firstSeenAt: String(item.first_seen_at),
		}));
	}
	const run = await client.execute({
		sql: "SELECT id, status, started_at, completed_at, error FROM news_insight_runs ORDER BY started_at DESC LIMIT 1",
		args: [],
	});
	const row = run.rows[0] as any | undefined;
	const configured = new Set(config.feedUrls);
	const feedRows = (await client.execute("SELECT url, status, checked_at, last_success_at, retry_at, last_error FROM news_insight_feed_state")).rows;
	const feeds = feedRows.filter(feed => configured.has(String(feed.url))).map(feed => {
		let safeUrl: string | undefined;
		try {
			const parsed = new URL(String(feed.url));
			safeUrl = `${parsed.origin}${parsed.pathname}`;
		} catch { safeUrl = undefined; }
		return {
			source: sourceNameFromUrl(String(feed.url)),
			url: safeUrl,
			status: String(feed.status),
			checkedAt: String(feed.checked_at),
			lastSuccessAt: feed.last_success_at ? String(feed.last_success_at) : undefined,
			retryAt: feed.retry_at ? String(feed.retry_at) : undefined,
			error: feed.last_error ? String(feed.last_error) : undefined,
		};
	});
	const now = new Date();
	const events = config.enabled ? await readNewsEventWindow(client, now) : new Map<string, {event: NewsEvent}>();
	const activeVerifiedEventCount = [...events.values()].filter(({event}) =>
		event.verification === "official" && event.expiresAt && Date.parse(event.expiresAt) > now.getTime()).length;
	return {
		enabled: config.enabled,
		config,
		latest,
		activeVerifiedEventCount,
		eligible: Boolean(latest && await getLatestValidNewsInsightSnapshot(client, config)),
		feeds,
		lastRun: row
			? {
					id: String(row.id),
					status: String(row.status),
					startedAt: String(row.started_at),
					completedAt: row.completed_at ? String(row.completed_at) : undefined,
					error: row.error ? String(row.error) : undefined,
				}
			: undefined,
	};
}

export const NEWS_SHADOW_POLICY_VERSION = "news-shadow-v1";

async function readNewsEventWindow(client: Client, time: Date) {
	const cutoff = new Date(time.getTime() - NEWS_EVENT_LOOKBACK_MINUTES * 60_000).toISOString();
	const rows = await client.execute({
		sql: `SELECT e.run_id, e.event_id, e.payload, c.first_available_at
          FROM news_insight_publications p JOIN news_insight_runs run ON run.id=p.run_id
          JOIN news_insight_run_events e ON e.run_id=p.run_id
          JOIN news_insight_event_catalog c ON c.event_id=e.event_id
          WHERE run.status='success' AND p.available_at BETWEEN ? AND ?
          ORDER BY p.available_at DESC, run.id DESC`,
		args: [cutoff, time.toISOString()],
	});
	const byEvent = new Map<string, {runId: string; event: NewsEvent}>();
	for (const row of rows.rows) {
		const id = String(row.event_id);
		if (byEvent.has(id)) continue;
		const event = {...JSON.parse(String(row.payload)) as NewsEvent, availableAt: String(row.first_available_at)};
		byEvent.set(id, {runId: String(row.run_id), event});
	}
	return byEvent;
}

type NewsEventWindow = Awaited<ReturnType<typeof readNewsEventWindow>>;

export function captureNewsShadowEvidence(client: Client = dbClient): (() => NewsEventWindow | null) & { wait: (timeoutMs: number) => Promise<NewsEventWindow | null> } {
	const asOf = new Date();
	let evidence: NewsEventWindow | null = null;
	const pending = (async () => {
		if (!(await getNewsInsightConfig()).enabled) return;
		await ensureNewsInsightTables(client);
		evidence = await readNewsEventWindow(client, asOf);
	})().catch(error => logger.warn({error}, "读取新闻影子证据失败"));
	const read = () => evidence;
	// 限时等待：超时仍未读完则按“新闻不可用”处理，不阻塞交易路径。
	const wait = async (timeoutMs: number) => {
		let timeout: NodeJS.Timeout | undefined;
		await Promise.race([pending, new Promise(resolve => { timeout = setTimeout(resolve, timeoutMs); })]);
		if (timeout) clearTimeout(timeout);
		return evidence;
	};
	return Object.assign(read, { wait });
}

type NewsShadowInput = {
	origin: "main-llm" | "scanner-ai" | "quant";
	venue: string;
	environment: string;
	reference: string;
	time?: Date;
	evidence?: NewsEventWindow | null;
	candidates: Array<{symbol: string; baselineAction: string; phase?: "decision" | "execution"}>;
};

export async function recordRuntimeNewsShadowAssessment(
	input: Omit<NewsShadowInput, "venue" | "environment"> & {paperSource?: string},
): Promise<void> {
	try {
		const environment = quantEnvironment();
		await recordNewsShadowAssessment({
			...input,
			venue: input.paperSource?.split(":")[0] || environment.exchange,
			environment: input.paperSource ? `paper:${input.paperSource}` : environment.id,
		});
	} catch (error) {
		logger.warn({origin: input.origin, error}, "准备新闻影子评估环境失败");
	}
}

export async function recordNewsShadowAssessment(input: NewsShadowInput, client: Client = dbClient): Promise<void> {
	if (!input.candidates.length) return;
	const time = input.time ?? new Date();
	try {
		const config = await getNewsInsightConfig();
		let calendarConfig: Awaited<ReturnType<typeof getMacroCalendarConfig>> | null = null;
		try { calendarConfig = await getMacroCalendarConfig(); }
		catch (error) { logger.warn({origin: input.origin, error}, "读取宏观日历配置失败"); }
		if (!config.enabled && !calendarConfig?.enabled) return;
		await ensureNewsInsightTables(client);
		const observedAt = time.toISOString();
		const byEvent = !config.enabled
			? new Map()
			: input.evidence === undefined ? await readNewsEventWindow(client, time) : input.evidence ?? new Map();
		const available = [...byEvent.values()].map(item => item.event);
		// 日历事件窗口与新闻事件并行记录；日历读取失败只影响日历列，不影响原有影子记录。
		let calendar: {mode: string; evaluate: (action: string) => ReturnType<typeof evaluateEventRisk>} | null = null;
		try {
			if (calendarConfig?.enabled) {
				const calendarEvents = await getMacroCalendarEvents({client: client === dbClient ? undefined : client, now: time});
				calendar = {
					mode: calendarConfig.mode,
					evaluate: action => evaluateEventRisk({events: calendarEvents, rules: calendarConfig.windows, mode: calendarConfig.mode, now: time, action}),
				};
			}
		} catch (error) {
			logger.warn({origin: input.origin, error}, "读取宏观日历失败，影子记录不含日历判定");
		}
		await client.batch(input.candidates.flatMap(candidate => {
			const events = selectNewsEvents(available, [candidate.symbol], input.venue, time);
			const newRisk = ["open", "add"].includes(candidate.baselineAction);
			let recommendation = available.length ? "keep_baseline" : "news_unavailable";
			if (newRisk && events.some(event => event.category === "contract_delisting")) {
				recommendation = "hold_new_risk";
			} else if (newRisk && events.some(event => event.scope === "market")) {
				recommendation = "reduce_new_risk";
			}
			const phase = candidate.phase ?? "decision";
			const eventIds = JSON.stringify(events.map(event => event.id));
			const id = hashText(JSON.stringify([input.origin, input.environment, input.reference, candidate.symbol, candidate.baselineAction, phase]));
			const calendarDecision = calendar?.evaluate(candidate.baselineAction);
			return [{
				sql: `INSERT OR IGNORE INTO news_insight_decision_observations
          (id, origin, environment, baseline_action, phase, symbol, observed_at, run_id, event_ids, recommendation, policy_version, reference,
           calendar_action, calendar_event_ids, calendar_counterfactual, overlay_mode)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
				args: [
					id, input.origin, input.environment, candidate.baselineAction, phase, candidate.symbol, observedAt,
					events.length ? byEvent.get(events[0].id)?.runId ?? null : null,
					eventIds, recommendation, NEWS_SHADOW_POLICY_VERSION, input.reference,
					calendarDecision ? (calendarDecision.hits.length && newRisk ? "block_new_risk" : "keep_baseline") : "calendar_unavailable",
					JSON.stringify(calendarDecision?.eventIds ?? []),
					calendarDecision ? JSON.stringify({...calendarDecision.counterfactual, policy: calendarDecision.policyVersion}) : null,
					calendar?.mode ?? null,
				],
			}, ...events.map(event => ({
				sql: `INSERT OR IGNORE INTO news_insight_observation_events (observation_id, run_id, event_id)
            SELECT ?, ?, ? WHERE EXISTS (SELECT 1 FROM news_insight_decision_observations
            WHERE id=? AND observed_at=? AND event_ids=?)`,
				args: [id, byEvent.get(event.id)!.runId, event.id, id, observedAt, eventIds],
			}))];
		}), "write");
	} catch (error) {
		logger.warn({origin: input.origin, error}, "记录新闻影子评估失败");
	}
}

export function formatNewsInsightForPrompt(
	snapshot: NewsInsightSnapshot | null | undefined,
): string {
	if (!snapshot) return "";
	return snapshot.promptSnapshot || "";
}

/**
 * 构造进入交易提示词的新闻对象。默认去掉方向、置信度和影响分，避免模型被评分锚定；
 * 快照文本中的同类行也一并去除。
 */
export function buildPromptNewsInsight(snapshot: NewsInsightSnapshot, includeScores: boolean) {
	if (includeScores) return snapshot;
	const promptSnapshot = String(snapshot.promptSnapshot || "")
		.split(/\r?\n/)
		.filter(line => !/^方向[:：]/.test(line.trim()))
		.join("\n");
	return {
		id: snapshot.id,
		completedAt: snapshot.completedAt,
		sourceCount: snapshot.sourceCount,
		itemCount: snapshot.itemCount,
		relatedSymbols: snapshot.relatedSymbols,
		promptSnapshot,
	};
}

/** 读取当前可进入提示词的新闻对象；关闭或没有新鲜快照时返回 null。 */
export async function loadPromptNewsInsight(): Promise<ReturnType<typeof buildPromptNewsInsight> | null> {
	const promptConfig = await getNewsPromptConfig();
	if (!promptConfig.enabled) return null;
	const snapshot = await getLatestValidNewsInsightSnapshot(dbClient, undefined, promptConfig.maxAgeMinutes);
	return snapshot ? buildPromptNewsInsight(snapshot, promptConfig.includeScores) : null;
}

/**
 * 交易决策用的新闻与事件日程上下文。任何读取失败都只记录日志并返回空内容，不阻断交易路径。
 */
export async function loadDecisionNewsContext(hasPositions: boolean, now = new Date()): Promise<{
	newsInsight: ReturnType<typeof buildPromptNewsInsight> | null;
	eventSchedule: string;
	newsSnapshotId: string | null;
	calendarEventIds: string[];
}> {
	let newsInsight: ReturnType<typeof buildPromptNewsInsight> | null = null;
	let eventSchedule = "";
	let calendarEventIds: string[] = [];
	try { newsInsight = await loadPromptNewsInsight(); }
	catch (error) { logger.warn({error}, "读取新闻提示词快照失败，本轮不注入新闻"); }
	try {
		const calendarConfig = await getMacroCalendarConfig();
		if (calendarConfig.enabled) {
			const events = await getMacroCalendarEvents({now});
			const { formatEventSchedulePrompt } = await import("./eventRiskOverlay");
			eventSchedule = formatEventSchedulePrompt({events, rules: calendarConfig.windows, mode: calendarConfig.mode, now, hasPositions});
			calendarEventIds = evaluateEventRisk({events, rules: calendarConfig.windows, mode: calendarConfig.mode, now}).eventIds;
		}
	} catch (error) {
		logger.warn({error}, "读取宏观事件日程失败，本轮不注入事件日程");
	}
	return { newsInsight, eventSchedule, newsSnapshotId: newsInsight?.id ?? null, calendarEventIds };
}
