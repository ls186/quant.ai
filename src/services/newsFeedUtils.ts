import { createHash } from "node:crypto";
import { XMLParser } from "fast-xml-parser";

export interface NewsFeedItem {
	id?: string;
	title: string;
	url: string;
	source?: string;
	publishedAt?: string;
	summary?: string;
}

type UnknownRecord = Record<string, unknown>;

function asArray<T>(value: T | T[] | undefined | null): T[] {
	if (value === undefined || value === null) return [];
	return Array.isArray(value) ? value : [value];
}

function asRecord(value: unknown): UnknownRecord {
	return value && typeof value === "object" && !Array.isArray(value)
		? (value as UnknownRecord)
		: {};
}

export function hashNewsText(text: string): string {
	return createHash("sha256").update(text).digest("hex").slice(0, 32);
}

export function stripNewsHtml(value: unknown): string {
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

export function normalizeNewsUrl(value: unknown, baseUrl: string): string {
	const raw = String(value || "").trim();
	if (!raw) return "";
	try {
		const url = new URL(raw, baseUrl);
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
		return raw;
	}
}

function extractAtomLink(value: unknown, baseUrl: string): string {
	for (const link of asArray(value)) {
		if (typeof link === "string") return normalizeNewsUrl(link, baseUrl);
		const record = asRecord(link);
		const rel = String(record["@_rel"] || "alternate");
		const href = record["@_href"];
		if (href && (!rel || rel === "alternate")) {
			return normalizeNewsUrl(href, baseUrl);
		}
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

export function parseNewsFeedXml(xml: string, feedUrl: string): NewsFeedItem[] {
	const parser = new XMLParser({
		ignoreAttributes: false,
		attributeNamePrefix: "@_",
		textNodeName: "#text",
		trimValues: true,
	});
	const parsed = parser.parse(xml);
	const root = asRecord(parsed);
	const feedSource = sourceNameFromUrl(feedUrl);

	const rssChannel = asRecord(asRecord(root.rss).channel);
	if (Object.keys(rssChannel).length > 0) {
		const source =
			stripNewsHtml(rssChannel.title) ||
			stripNewsHtml(rssChannel.link) ||
			feedSource;
		return asArray(rssChannel.item).map((rawItem) => {
			const item = asRecord(rawItem);
			const url = normalizeNewsUrl(item.link || item.guid, feedUrl);
			const title = stripNewsHtml(item.title);
			const summary = stripNewsHtml(
				item.description || item["content:encoded"] || item.summary,
			).slice(0, 500);
			return {
				title,
				url: url || hashNewsText(`${source}:${title}`),
				source,
				publishedAt: parseDateMaybe(
					item.pubDate || item.published || item.updated || item["dc:date"],
				),
				summary,
			};
		});
	}

	const atomFeed = asRecord(root.feed);
	if (Object.keys(atomFeed).length > 0) {
		const source = stripNewsHtml(atomFeed.title) || feedSource;
		return asArray(atomFeed.entry).map((rawEntry) => {
			const entry = asRecord(rawEntry);
			const title = stripNewsHtml(entry.title);
			const url = extractAtomLink(entry.link, feedUrl);
			const summary = stripNewsHtml(
				entry.summary || entry.content || entry.subtitle,
			).slice(0, 500);
			return {
				title,
				url: url || hashNewsText(`${source}:${title}`),
				source,
				publishedAt: parseDateMaybe(entry.published || entry.updated),
				summary,
			};
		});
	}

	return [];
}

export function dedupeNewsItems(
	items: NewsFeedItem[],
	lookbackHours: number,
	now: Date = new Date(),
): NewsFeedItem[] {
	const cutoff = now.getTime() - Math.max(1, lookbackHours) * 3_600_000;
	const seen = new Map<string, NewsFeedItem>();
	for (const item of items) {
		const title = stripNewsHtml(item.title);
		const url = String(item.url || "").trim();
		if (!title || !url) continue;
		if (item.publishedAt) {
			const ts = Date.parse(item.publishedAt);
			if (Number.isFinite(ts) && ts < cutoff) continue;
		}
		const key = normalizeNewsUrl(url, "https://example.com").toLowerCase();
		if (seen.has(key)) continue;
		seen.set(key, {
			...item,
			id: hashNewsText(key),
			title,
			url,
			source: item.source || sourceNameFromUrl(url),
			summary: stripNewsHtml(item.summary).slice(0, 500),
		});
	}
	return Array.from(seen.values()).sort((a, b) => {
		const at = Date.parse(a.publishedAt || "") || 0;
		const bt = Date.parse(b.publishedAt || "") || 0;
		return bt - at;
	});
}

export function parseNewsFeedUrls(
	raw: string,
	options: { blockedHosts?: Iterable<string> } = {},
): string[] {
	const blockedHosts = new Set(
		Array.from(options.blockedHosts || []).map((host) =>
			host.replace(/^www\./, "").toLowerCase(),
		),
	);
	const urls = String(raw || "")
		.split(/[\n,]+/)
		.map((item) => item.trim())
		.filter(Boolean)
		.filter((item) => /^https?:\/\//i.test(item))
		.filter((item) => {
			try {
				const host = new URL(item).hostname.replace(/^www\./, "").toLowerCase();
				return !blockedHosts.has(host);
			} catch {
				return false;
			}
		});
	return Array.from(new Set(urls));
}
