import {createHash} from "node:crypto";
import {z} from "zod";

const eventDrafts = z.array(z.object({
	category: z.enum(["macro_policy", "macro_data", "contract_delisting", "security_incident", "regulation", "other"]),
	scope: z.enum(["asset", "market"]),
	symbols: z.array(z.string().regex(/^[A-Z0-9]{1,20}$/)).max(12),
	sourceIds: z.array(z.string()).min(1).max(12),
	fact: z.string().trim().min(1).max(360),
}).strict()).max(12);

type Category = z.infer<typeof eventDrafts>[number]["category"];
type Evidence = { id?: string; title: string; url: string; feedUrl?: string; publishedAt?: string };

export interface NewsEvent {
	id: string;
	category: Category;
	scope: "asset" | "market";
	symbols: string[];
	sourceIds: string[];
	fact: string;
	venue: string | null;
	verification: "official" | "unconfirmed";
	publishedAt: string | null;
	availableAt: string;
	expiresAt: string | null;
}

function hostname(raw?: string): string {
	try { return new URL(raw || "").hostname.replace(/^www\./, ""); }
	catch { return ""; }
}

function mention(title: string, symbol: string): boolean {
	return new RegExp(`(?:^|[^A-Z0-9])${symbol}(?:[^A-Z0-9]|USDT|$)`, "i").test(title);
}

function authority(item: Evidence, category: Category, symbols: string[]): string | null {
	const host = hostname(item.url);
	if (!host || host !== hostname(item.feedUrl)) return null;
	if (category === "macro_policy" && host === "federalreserve.gov" &&
		/\b(FOMC|federal funds rate|monetary policy)\b/i.test(item.title)) return "global";
	if (category === "macro_data" && host === "bls.gov" &&
		/\b(consumer price index|employment situation|CPI)\b/i.test(item.title)) return "global";
	const venue = {"binance.com": "binance", "okx.com": "okx", "gate.com": "gate", "gate.io": "gate"}[host];
	const officialPath = venue === "binance" ? /\/support\/announcement\// : venue === "okx" ? /\/help\// : /\/announcements?\//;
	if (category === "contract_delisting" && venue && officialPath.test(new URL(item.url).pathname) && /\b(delist|delisting|delisted)\b/i.test(item.title) &&
		/\b(futures|perpetual|contracts?|swap)\b/i.test(item.title)) {
		const delistClause = item.title.split(/\b(?:delist|delisting|delisted)\b/i)[1]?.split(/\b(?:list|launch|add|remove support for)\b/i)[0] || "";
		if (symbols.length && symbols.every(symbol => mention(delistClause, symbol))) return venue;
	}
	return null;
}

const timeToLive: Record<Category, number> = {
	macro_policy: 120, macro_data: 90, contract_delisting: 360,
	security_incident: 240, regulation: 240, other: 60,
};
export const NEWS_EVENT_LOOKBACK_MINUTES = Math.max(...Object.values(timeToLive));

export function buildNewsEvents(raw: unknown, items: Evidence[], available: Date): NewsEvent[] {
	const drafts = eventDrafts.parse(raw);
	const sources = new Map(items.map(item => [item.id, item]));
	const events: NewsEvent[] = [];
	for (const draft of drafts) {
		const ids = [...new Set(draft.sourceIds)];
		const evidence = ids.map(id => {
			const item = sources.get(id);
			if (!item) throw new Error("news_summary_invalid: 事件引用了本轮不存在的证据");
			return item;
		});
		const symbols = [...new Set(draft.symbols)].sort();
		const official = evidence.find(item => {
			const published = Date.parse(item.publishedAt || "");
			return Number.isFinite(published) && published <= available.getTime() && authority(item, draft.category, symbols);
		});
		const dates = evidence.map(item => Date.parse(item.publishedAt || ""))
			.filter(time => Number.isFinite(time) && time <= available.getTime());
		const published = official ? Date.parse(official.publishedAt!) : dates.length ? Math.min(...dates) : null;
		const venue = official ? authority(official, draft.category, symbols) : null;
		const key = official?.id || evidence[0].id!;
		const eventSymbols = venue === "global" ? [] : symbols;
		const identity = official ? [draft.category, key, venue] : [draft.category, key, symbols];
		const id = createHash("sha256").update(JSON.stringify(identity)).digest("hex").slice(0, 32);
		const duplicate = events.find(event => event.id === id);
		if (duplicate) {
			duplicate.sourceIds = [...new Set([...duplicate.sourceIds, ...ids])];
			continue;
		}
		events.push({
			id, category: draft.category, scope: venue === "global" ? "market" : venue ? "asset" : draft.scope,
			symbols: eventSymbols, sourceIds: ids, fact: draft.fact, venue,
			verification: official ? "official" : "unconfirmed",
			publishedAt: published === null ? null : new Date(published).toISOString(),
			availableAt: available.toISOString(),
			expiresAt: published === null ? null : new Date(published + timeToLive[draft.category] * 60_000).toISOString(),
		});
	}
	return events;
}

export function selectNewsEvents(events: NewsEvent[], symbols: string[], venue: string, now = new Date()): NewsEvent[] {
	const bases = new Set(symbols.map(symbol => symbol.toUpperCase().replace(/(?:[-_]?USDT)(?:[-_]?(?:SWAP|PERP))?$/, "")));
	return events.filter(event => event.verification === "official" &&
		event.expiresAt && Date.parse(event.expiresAt) > now.getTime() &&
		Date.parse(event.availableAt) <= now.getTime() &&
		(event.scope === "market" || (event.venue === venue && event.symbols.some(symbol => bases.has(symbol)))));
}
