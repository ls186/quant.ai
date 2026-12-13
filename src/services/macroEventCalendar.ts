/**
 * 宏观事件日历：从多个来源同步 FOMC / CPI / 非农 / PCE / GDP 的发布时间，
 * 交叉校验后供风控窗口、新闻刷新调度和交易提示词使用。
 *
 * 来源（均为可选，任一失败都保留上次成功的数据）：
 * - Fed FOMC 日程页（官方 HTML，含明年全年会议）
 * - Fed calendar.json（官方，仅当月，含精确时间）
 * - FRED API release/dates（官方，CPI / 非农未来发布日期，需免费 key）
 * - BEA ICS（官方，PCE / GDP，含 UTC 时间）
 * - Forex Factory 本周 JSON（非官方，本周精确时间、预期值与前值；限流 2 次/5 分钟）
 * - 手动维护（配置项 MACRO_CALENDAR_MANUAL_EVENTS，优先级最高）
 */
import type { Client } from "@libsql/client";
import { createClient } from "../database/runtimeClient";
import { ensureNewsInsightTables } from "../database/newsInsightSchema";
import {
	type EventRiskMode,
	type EventWindowRule,
	EVENT_RISK_MODES,
	FRED_API_KEY_SETTING,
	MACRO_EVENT_DEFAULT_ET_TIME,
	MACRO_EVENT_KINDS,
	MACRO_EVENT_LABELS,
	type MacroEventKind,
	type ManualCalendarEntry,
	NEWS_CALENDAR_DEFAULTS,
	parseEventRiskWindows,
	parseManualCalendarEntries,
} from "../config/newsCalendarSettings";
import { fetchTrustedNewsFeed } from "./newsFeedTransport";
import { createLogger } from "../utils/loggerUtils";
import { getRuntimeString } from "../utils/runtimeConfig";

const logger = createLogger({ name: "macro-calendar", level: "info" });
const dbClient = createClient({ url: process.env.DATABASE_URL || "file:./.voltagent/trading.db" });

export type CalendarSource = "fed_html" | "fed_json" | "fred" | "bea" | "forex_factory";
export const CALENDAR_SOURCE_LABELS: Record<CalendarSource | "manual", string> = {
	fed_html: "Fed FOMC 日程页",
	fed_json: "Fed 日历 JSON",
	fred: "FRED API",
	bea: "BEA ICS",
	forex_factory: "Forex Factory 本周",
	manual: "手动维护",
};
const OFFICIAL_SOURCES = new Set<string>(["fed_html", "fed_json", "fred", "bea"]);
/** 精确时间的优先级：官方精确时间优先，其次非官方精确时间，最后按惯例时间。 */
const TIME_PRIORITY: string[] = ["fed_json", "bea", "forex_factory", "fed_html", "fred"];
const CALENDAR_HOSTS = new Set(["www.federalreserve.gov", "api.stlouisfed.org", "www.bea.gov", "nfs.faireconomy.media"]);
const FED_HTML_URL = "https://www.federalreserve.gov/monetarypolicy/fomccalendars.htm";
const FED_JSON_URL = "https://www.federalreserve.gov/json/calendar.json";
const BEA_ICS_URL = "https://www.bea.gov/news/schedule/ics/online-calendar-subscription.ics";
const FOREX_FACTORY_URL = "https://nfs.faireconomy.media/ff_calendar_thisweek.json";
const FRED_RELEASES: Array<[MacroEventKind, number]> = [["cpi", 10], ["nfp", 50]];
const FOREX_FACTORY_MIN_INTERVAL_MS = 55 * 60_000;
const FETCH_TIMEOUT_MS = 20_000;
const HORIZON_DAYS = 400;
const EXHAUSTION_DAYS = 45;
const CACHE_TTL_MS = 60_000;

export interface SourceEvent {
	source: CalendarSource;
	kind: MacroEventKind;
	dateKey: string;
	scheduledAt: string;
	exactTime: boolean;
	title?: string;
	forecast?: string;
	previous?: string;
	sep?: boolean;
}

export interface MacroEvent {
	id: string;
	kind: MacroEventKind;
	dateKey: string;
	scheduledAt: string;
	/** 各来源给出的不同时间（分钟精度），多于一个表示来源冲突，风控取并集。 */
	times: string[];
	title: string;
	sources: string[];
	confirmed: boolean;
	official: boolean;
	manual: boolean;
	sep: boolean;
	conflict?: string;
	forecast?: string;
	previous?: string;
}

export interface MacroCalendarConfig {
	enabled: boolean;
	fedEnabled: boolean;
	beaEnabled: boolean;
	forexFactoryEnabled: boolean;
	fredApiKey: string;
	manualEntries: ManualCalendarEntry[];
	manualError?: string;
	windows: EventWindowRule[];
	windowsError?: string;
	mode: EventRiskMode;
}

type FetchLike = (url: string, init?: RequestInit) => Promise<{ ok: boolean; status: number; text: () => Promise<string> }>;

// ---------- 时区换算 ----------

const easternFormatter = new Intl.DateTimeFormat("en-US", {
	timeZone: "America/New_York", hourCycle: "h23",
	year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit",
});

function easternParts(ms: number) {
	const parts = Object.fromEntries(easternFormatter.formatToParts(new Date(ms)).map(part => [part.type, part.value]));
	return { y: Number(parts.year), m: Number(parts.month), d: Number(parts.day), h: Number(parts.hour) % 24, mi: Number(parts.minute) };
}

/** 美东墙上时间转 UTC，自动处理夏令时。 */
export function easternToUtc(date: string, time: string): Date {
	const [y, m, d] = date.split("-").map(Number);
	const [h, mi] = time.split(":").map(Number);
	const target = Date.UTC(y, m - 1, d, h, mi);
	let guess = target + 5 * 3_600_000;
	for (let i = 0; i < 3; i++) {
		const p = easternParts(guess);
		const diff = target - Date.UTC(p.y, p.m - 1, p.d, p.h, p.mi);
		if (diff === 0) break;
		guess += diff;
	}
	return new Date(guess);
}

/** UTC 时间对应的美东日期 YYYY-MM-DD。 */
export function easternDateKey(ms: number): string {
	const p = easternParts(ms);
	return `${p.y}-${String(p.m).padStart(2, "0")}-${String(p.d).padStart(2, "0")}`;
}

function pad(value: number) { return String(value).padStart(2, "0"); }

function conventionEvent(source: CalendarSource, kind: MacroEventKind, dateKey: string, extra: Partial<SourceEvent> = {}): SourceEvent {
	return {
		source, kind, dateKey,
		scheduledAt: easternToUtc(dateKey, MACRO_EVENT_DEFAULT_ET_TIME[kind]).toISOString(),
		exactTime: false,
		...extra,
	};
}

// ---------- 解析器（纯函数，便于测试） ----------

const MONTHS: Record<string, number> = {
	jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12,
};

function monthNumber(text: string): number | undefined {
	return MONTHS[text.trim().slice(0, 3).toLowerCase()];
}

/**
 * 解析 Fed FOMC 日程页。声明在会议第二天 14:00（美东）发布。
 * 页面结构变化导致当年或明年会议数量异常时抛错，不写入半成品。
 */
export function parseFomcCalendarHtml(html: string, now = new Date()): SourceEvent[] {
	const pieces = html.split(/(\d{4})\s+FOMC\s+Meetings/i);
	const currentYear = Number(easternDateKey(now.getTime()).slice(0, 4));
	const events: SourceEvent[] = [];
	const counts = new Map<number, number>();
	for (let i = 1; i + 1 < pieces.length; i += 2) {
		const year = Number(pieces[i]);
		if (year < currentYear || counts.has(year)) continue;
		const body = pieces[i + 1];
		const rowPattern = /fomc-meeting__month[^>]*>([\s\S]*?)<\/div>[\s\S]*?fomc-meeting__date[^>]*>([\s\S]*?)<\/div>/gi;
		let count = 0;
		for (const match of body.matchAll(rowPattern)) {
			const monthText = match[1].replace(/<[^>]+>/g, "").trim();
			const dateText = match[2].replace(/<[^>]+>/g, "").replace(/&nbsp;/g, " ").trim();
			if (/notation|unscheduled|cancel/i.test(dateText)) continue;
			const days = /^(\d{1,2})(?:\s*-\s*(\d{1,2}))?/.exec(dateText);
			if (!days) continue;
			const months = monthText.split("/").map(monthNumber);
			const firstDay = Number(days[1]);
			const lastDay = days[2] ? Number(days[2]) : firstDay;
			const month = months.length > 1 && lastDay < firstDay ? months[1] : months[0];
			if (!month || lastDay < 1 || lastDay > 31) continue;
			count++;
			const dateKey = `${year}-${pad(month)}-${pad(lastDay)}`;
			const event = conventionEvent("fed_html", "fomc", dateKey, { title: "FOMC 利率决议", sep: dateText.includes("*") });
			if (Date.parse(event.scheduledAt) >= now.getTime() - 86_400_000) events.push(event);
		}
		counts.set(year, count);
	}
	const current = counts.get(currentYear);
	if (current === undefined) throw new Error("FOMC 日程页未找到当年会议表，页面结构可能已变化");
	for (const [year, count] of counts) {
		if (year <= currentYear + 1 && (count < 7 || count > 9)) {
			throw new Error(`FOMC 日程页 ${year} 年解析到 ${count} 次会议，应为 7～9 次，页面结构可能已变化`);
		}
	}
	return events;
}

/** 解析 Fed calendar.json 中的 FOMC 会议（只覆盖当月，但带精确时间）。 */
export function parseFedCalendarJson(text: string, now = new Date()): SourceEvent[] {
	const data = JSON.parse(text.replace(/^\uFEFF/, ""));
	const events: SourceEvent[] = [];
	for (const item of Array.isArray(data?.events) ? data.events : []) {
		if (item?.type !== "FOMC" || !/^FOMC Meeting$/i.test(String(item?.title || "").trim())) continue;
		const month = /^(\d{4})-(\d{2})$/.exec(String(item.month || ""));
		const dayList = String(item.days || "").match(/\d{1,2}/g);
		const time = /(\d{1,2}):(\d{2})\s*([ap])\.?\s*m/i.exec(String(item.time || ""));
		if (!month || !dayList?.length) continue;
		const dateKey = `${month[1]}-${month[2]}-${pad(Number(dayList[dayList.length - 1]))}`;
		let etTime = MACRO_EVENT_DEFAULT_ET_TIME.fomc;
		if (time) {
			const hour = (Number(time[1]) % 12) + (time[3].toLowerCase() === "p" ? 12 : 0);
			etTime = `${pad(hour)}:${time[2]}`;
		}
		const scheduledAt = easternToUtc(dateKey, etTime).toISOString();
		if (Date.parse(scheduledAt) < now.getTime() - 86_400_000) continue;
		events.push({ source: "fed_json", kind: "fomc", dateKey, scheduledAt, exactTime: Boolean(time), title: "FOMC 利率决议" });
	}
	return events;
}

/** 解析 FRED release/dates 返回值。FRED 只给日期，时间按惯例 08:30（美东）。 */
export function parseFredReleaseDates(text: string, kind: MacroEventKind, now = new Date()): SourceEvent[] {
	const data = JSON.parse(text);
	if (!Array.isArray(data?.release_dates)) throw new Error("FRED 返回格式无效");
	const today = easternDateKey(now.getTime());
	const seen = new Set<string>();
	const events: SourceEvent[] = [];
	for (const row of data.release_dates) {
		const dateKey = String(row?.date || "");
		if (!/^\d{4}-\d{2}-\d{2}$/.test(dateKey) || dateKey < today || seen.has(dateKey)) continue;
		seen.add(dateKey);
		events.push(conventionEvent("fred", kind, dateKey, { title: MACRO_EVENT_LABELS[kind] }));
	}
	return events;
}

function parseIcsDate(line: string): number | null {
	const value = line.slice(line.indexOf(":") + 1).trim();
	const match = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z?)$/.exec(value);
	if (!match) return null;
	const [, y, m, d, h, mi, , zulu] = match;
	if (zulu) return Date.UTC(Number(y), Number(m) - 1, Number(d), Number(h), Number(mi));
	if (/TZID=America\/New_York/i.test(line)) return easternToUtc(`${y}-${m}-${d}`, `${h}:${mi}`).getTime();
	return null;
}

/** 解析 BEA ICS：Personal Income and Outlays → PCE，GDP 季度估计 → GDP。 */
export function parseBeaIcs(text: string, now = new Date()): SourceEvent[] {
	const unfolded = text.replace(/\r?\n[ \t]/g, "");
	const events: SourceEvent[] = [];
	for (const block of unfolded.split("BEGIN:VEVENT").slice(1)) {
		const lines = block.split(/\r?\n/);
		const summaryLine = lines.find(line => line.startsWith("SUMMARY"));
		const startLine = lines.find(line => line.startsWith("DTSTART"));
		if (!summaryLine || !startLine) continue;
		const summary = summaryLine.slice(summaryLine.indexOf(":") + 1).replace(/\\([,;\\])/g, "$1").replace(/\\n/gi, " ").trim();
		let kind: MacroEventKind | undefined;
		if (/^Personal Income and Outlays\b/i.test(summary)) kind = "pce";
		else if (/^(GDP|Gross Domestic Product)\b/i.test(summary) && !/\bby (State|County|Metro|Industry)/i.test(summary)) kind = "gdp";
		if (!kind) continue;
		const ms = parseIcsDate(startLine);
		if (ms === null || ms < now.getTime() - 86_400_000) continue;
		events.push({ source: "bea", kind, dateKey: easternDateKey(ms), scheduledAt: new Date(ms).toISOString(), exactTime: true, title: summary.slice(0, 120) });
	}
	return events;
}

const FOREX_FACTORY_TITLES: Array<[RegExp, MacroEventKind, boolean]> = [
	[/^CPI m\/m$/i, "cpi", true],
	[/^Core CPI m\/m$/i, "cpi", false],
	[/^CPI y\/y$/i, "cpi", false],
	[/^Non-Farm Employment Change$/i, "nfp", true],
	[/^Unemployment Rate$/i, "nfp", false],
	[/^Federal Funds Rate$/i, "fomc", true],
	[/^FOMC Statement$/i, "fomc", false],
	[/^Core PCE Price Index m\/m$/i, "pce", true],
	[/^(Advance|Prelim|Final) GDP q\/q$/i, "gdp", true],
];

/** 解析 Forex Factory 本周日历（非官方），返回本周美元高影响事件及预期值。 */
export function parseForexFactoryJson(text: string, now = new Date()): SourceEvent[] {
	const trimmed = text.trim();
	if (!trimmed.startsWith("[")) throw new Error("Forex Factory 返回的不是 JSON，可能触发了限流");
	const rows = JSON.parse(trimmed);
	const groups = new Map<string, SourceEvent>();
	for (const row of Array.isArray(rows) ? rows : []) {
		if (String(row?.country || "").toUpperCase() !== "USD") continue;
		const title = String(row?.title || "").trim();
		const rule = FOREX_FACTORY_TITLES.find(([pattern]) => pattern.test(title));
		const ms = Date.parse(String(row?.date || ""));
		if (!rule || !Number.isFinite(ms) || ms < now.getTime() - 86_400_000) continue;
		const [, kind, headline] = rule;
		const dateKey = easternDateKey(ms);
		const key = `${kind}:${dateKey}`;
		const existing = groups.get(key);
		const scheduledAt = new Date(ms).toISOString();
		const event: SourceEvent = existing ?? { source: "forex_factory", kind, dateKey, scheduledAt, exactTime: true, title };
		if (scheduledAt < event.scheduledAt) event.scheduledAt = scheduledAt;
		if (headline) {
			event.title = title;
			event.forecast = String(row?.forecast || "").trim() || undefined;
			event.previous = String(row?.previous || "").trim() || undefined;
		}
		groups.set(key, event);
	}
	return [...groups.values()];
}

// ---------- 合并与交叉校验 ----------

function minuteKey(iso: string) { return iso.slice(0, 16); }

/** 合并各来源与手动维护条目。手动条目优先；取消条目会移除对应事件。 */
export function mergeCalendarEvents(sourceEvents: SourceEvent[], manualEntries: ManualCalendarEntry[] = []): MacroEvent[] {
	const groups = new Map<string, SourceEvent[]>();
	for (const event of sourceEvents) {
		const key = `${event.kind}:${event.dateKey}`;
		groups.set(key, [...(groups.get(key) || []), event]);
	}
	const merged = new Map<string, MacroEvent>();
	for (const [id, list] of groups) {
		const sorted = [...list].sort((a, b) => TIME_PRIORITY.indexOf(a.source) - TIME_PRIORITY.indexOf(b.source));
		const primary = sorted[0];
		const sources = [...new Set(sorted.map(event => event.source))];
		const official = sources.some(source => OFFICIAL_SOURCES.has(source));
		const timeMap = new Map<string, string[]>();
		for (const event of sorted) {
			const key = minuteKey(event.scheduledAt);
			timeMap.set(key, [...(timeMap.get(key) || []), event.source]);
		}
		const times = [...timeMap.keys()].sort().map(key => `${key}:00.000Z`);
		const ff = sorted.find(event => event.source === "forex_factory");
		merged.set(id, {
			id, kind: primary.kind, dateKey: primary.dateKey,
			scheduledAt: `${minuteKey(primary.scheduledAt)}:00.000Z`,
			times,
			title: MACRO_EVENT_LABELS[primary.kind],
			sources,
			confirmed: official || sources.length >= 2,
			official,
			manual: false,
			sep: sorted.some(event => event.sep),
			conflict: times.length > 1
				? [...timeMap.entries()].map(([time, names]) => `${names.map(name => CALENDAR_SOURCE_LABELS[name as CalendarSource]).join("/")} ${time.slice(11)}Z`).join("；")
				: undefined,
			forecast: ff?.forecast,
			previous: ff?.previous,
		});
	}
	for (const entry of manualEntries) {
		const id = `${entry.kind}:${entry.date}`;
		if (entry.cancel) { merged.delete(id); continue; }
		const scheduledAt = easternToUtc(entry.date, entry.time).toISOString();
		const existing = merged.get(id);
		merged.set(id, {
			...(existing ?? { id, kind: entry.kind, dateKey: entry.date, title: MACRO_EVENT_LABELS[entry.kind], sources: [], official: false, sep: false }),
			scheduledAt, times: [scheduledAt],
			sources: [...new Set([...(existing?.sources || []), "manual"])],
			confirmed: true, manual: true, conflict: undefined,
		});
	}
	return [...merged.values()].sort((a, b) => a.scheduledAt.localeCompare(b.scheduledAt));
}

// ---------- 配置 ----------

async function readSetting(key: keyof typeof NEWS_CALENDAR_DEFAULTS): Promise<string> {
	return String(await getRuntimeString(key, process.env[key] ?? NEWS_CALENDAR_DEFAULTS[key]));
}

function asBoolean(value: string, fallback: boolean) {
	const text = value.trim().toLowerCase();
	if (text === "true") return true;
	if (text === "false") return false;
	return fallback;
}

export async function getMacroCalendarConfig(): Promise<MacroCalendarConfig> {
	const config: MacroCalendarConfig = {
		enabled: asBoolean(await readSetting("MACRO_CALENDAR_ENABLED"), true),
		fedEnabled: asBoolean(await readSetting("MACRO_CALENDAR_FED_ENABLED"), true),
		beaEnabled: asBoolean(await readSetting("MACRO_CALENDAR_BEA_ENABLED"), true),
		forexFactoryEnabled: asBoolean(await readSetting("MACRO_CALENDAR_FOREX_FACTORY_ENABLED"), true),
		fredApiKey: String(await getRuntimeString(FRED_API_KEY_SETTING, process.env[FRED_API_KEY_SETTING] || "")).trim(),
		manualEntries: [],
		windows: parseEventRiskWindows(NEWS_CALENDAR_DEFAULTS.EVENT_RISK_WINDOWS),
		mode: "shadow",
	};
	try { config.manualEntries = parseManualCalendarEntries(await readSetting("MACRO_CALENDAR_MANUAL_EVENTS")); }
	catch (error) { config.manualError = (error as Error).message; }
	try { config.windows = parseEventRiskWindows(await readSetting("EVENT_RISK_WINDOWS")); }
	catch (error) { config.windowsError = `${(error as Error).message}，已使用默认窗口`; }
	const mode = (await readSetting("EVENT_RISK_MODE")).trim().toLowerCase();
	config.mode = (EVENT_RISK_MODES as readonly string[]).includes(mode) ? mode as EventRiskMode : "shadow";
	return config;
}

// ---------- 存储 ----------

async function replaceSourceEvents(client: Client, source: CalendarSource, events: SourceEvent[], now: Date) {
	const fetchedAt = now.toISOString();
	const from = new Date(now.getTime() - 2 * 86_400_000).toISOString();
	await client.batch([
		{ sql: "DELETE FROM macro_calendar_source_events WHERE source=? AND scheduled_at>=?", args: [source, from] },
		...events.map(event => ({
			sql: `INSERT OR REPLACE INTO macro_calendar_source_events
            (source, kind, date_key, scheduled_at, exact_time, title, forecast, previous, sep, fetched_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			args: [source, event.kind, event.dateKey, event.scheduledAt, event.exactTime ? 1 : 0, event.title ?? null,
				event.forecast ?? null, event.previous ?? null, event.sep ? 1 : 0, fetchedAt],
		})),
		{ sql: "DELETE FROM macro_calendar_source_events WHERE scheduled_at<?", args: [new Date(now.getTime() - 30 * 86_400_000).toISOString()] },
	], "write");
}

async function recordSourceState(client: Client, source: CalendarSource, now: Date, result: { ok: boolean; count?: number; error?: string }) {
	const iso = now.toISOString();
	await client.execute({
		sql: `INSERT INTO macro_calendar_source_state (source, last_attempt_at, last_success_at, last_error, event_count, failures)
          VALUES (?, ?, ?, ?, ?, ?)
          ON CONFLICT(source) DO UPDATE SET
            last_attempt_at=excluded.last_attempt_at,
            last_success_at=COALESCE(excluded.last_success_at, macro_calendar_source_state.last_success_at),
            last_error=excluded.last_error,
            event_count=CASE WHEN excluded.last_success_at IS NULL THEN macro_calendar_source_state.event_count ELSE excluded.event_count END,
            failures=CASE WHEN excluded.last_success_at IS NULL THEN macro_calendar_source_state.failures + 1 ELSE 0 END`,
		args: [source, iso, result.ok ? iso : null, result.ok ? null : (result.error || "未知错误").slice(0, 300), result.count ?? 0, result.ok ? 0 : 1],
	});
}

async function readSourceEvents(client: Client, from: Date): Promise<SourceEvent[]> {
	const { rows } = await client.execute({
		sql: `SELECT source, kind, date_key, scheduled_at, exact_time, title, forecast, previous, sep
          FROM macro_calendar_source_events WHERE scheduled_at>=? AND scheduled_at<=?`,
		args: [from.toISOString(), new Date(from.getTime() + HORIZON_DAYS * 86_400_000).toISOString()],
	});
	return rows
		.filter(row => (MACRO_EVENT_KINDS as readonly string[]).includes(String(row.kind)))
		.map(row => ({
			source: String(row.source) as CalendarSource,
			kind: String(row.kind) as MacroEventKind,
			dateKey: String(row.date_key),
			scheduledAt: String(row.scheduled_at),
			exactTime: Number(row.exact_time) === 1,
			title: row.title ? String(row.title) : undefined,
			forecast: row.forecast ? String(row.forecast) : undefined,
			previous: row.previous ? String(row.previous) : undefined,
			sep: Number(row.sep) === 1,
		}));
}

// ---------- 同步 ----------

let cache: { at: number; events: MacroEvent[] } | null = null;
let syncing: Promise<MacroCalendarSyncResult> | null = null;

export function invalidateMacroCalendarCache() { cache = null; }

export interface MacroCalendarSyncResult {
	ok: boolean;
	results: Array<{ source: CalendarSource; status: "success" | "failed" | "skipped"; count?: number; error?: string }>;
}

async function fetchText(fetchImpl: FetchLike, url: string, label: string): Promise<string> {
	const response = await fetchImpl(url, {
		headers: { "User-Agent": "quant.ai macro calendar", Accept: "*/*" },
		signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
	});
	// 不在错误信息里回显 URL，避免泄露 FRED key。
	if (!response.ok) throw new Error(`${label} HTTP ${response.status}`);
	return response.text();
}

const trustedFetch: FetchLike = (url, init) => fetchTrustedNewsFeed(url, init, CALENDAR_HOSTS);

export async function syncMacroCalendar(options: {
	client?: Client;
	fetchImpl?: FetchLike;
	now?: Date;
	config?: MacroCalendarConfig;
	force?: boolean;
} = {}): Promise<MacroCalendarSyncResult> {
	if (syncing && !options.client) return syncing;
	const run = (async (): Promise<MacroCalendarSyncResult> => {
		const client = options.client || dbClient;
		const fetchImpl = options.fetchImpl || trustedFetch;
		const now = options.now || new Date();
		const config = options.config || await getMacroCalendarConfig();
		await ensureNewsInsightTables(client);
		const results: MacroCalendarSyncResult["results"] = [];
		if (!config.enabled) return { ok: true, results };
		const stateRows = await client.execute("SELECT source, last_attempt_at FROM macro_calendar_source_state");
		const lastAttempt = new Map(stateRows.rows.map(row => [String(row.source), Date.parse(String(row.last_attempt_at || ""))]));
		const tasks: Array<[CalendarSource, boolean, () => Promise<SourceEvent[]>]> = [
			["fed_html", config.fedEnabled, async () => parseFomcCalendarHtml(await fetchText(fetchImpl, FED_HTML_URL, "Fed 日程页"), now)],
			["fed_json", config.fedEnabled, async () => parseFedCalendarJson(await fetchText(fetchImpl, FED_JSON_URL, "Fed 日历 JSON"), now)],
			["fred", Boolean(config.fredApiKey), async () => {
				const events: SourceEvent[] = [];
				for (const [kind, releaseId] of FRED_RELEASES) {
					const url = `https://api.stlouisfed.org/fred/release/dates?release_id=${releaseId}&api_key=${encodeURIComponent(config.fredApiKey)}&file_type=json&include_release_dates_with_no_data=true&sort_order=desc&limit=60`;
					events.push(...parseFredReleaseDates(await fetchText(fetchImpl, url, "FRED"), kind, now));
				}
				return events;
			}],
			["bea", config.beaEnabled, async () => parseBeaIcs(await fetchText(fetchImpl, BEA_ICS_URL, "BEA ICS"), now)],
			["forex_factory", config.forexFactoryEnabled, async () => parseForexFactoryJson(await fetchText(fetchImpl, FOREX_FACTORY_URL, "Forex Factory"), now)],
		];
		for (const [source, enabled, load] of tasks) {
			if (!enabled) { results.push({ source, status: "skipped" }); continue; }
			const previous = lastAttempt.get(source);
			if (source === "forex_factory" && !options.force && Number.isFinite(previous) && now.getTime() - (previous as number) < FOREX_FACTORY_MIN_INTERVAL_MS) {
				results.push({ source, status: "skipped", error: "限流保护：距上次请求不足 55 分钟" });
				continue;
			}
			try {
				const events = await load();
				await replaceSourceEvents(client, source, events, now);
				await recordSourceState(client, source, now, { ok: true, count: events.length });
				results.push({ source, status: "success", count: events.length });
			} catch (error) {
				const rawMessage = (error as Error)?.message || String(error);
				const message = config.fredApiKey ? rawMessage.replaceAll(config.fredApiKey, "***") : rawMessage;
				logger.warn({ source, error: message }, "宏观日历来源同步失败，保留上次数据");
				await recordSourceState(client, source, now, { ok: false, error: message });
				results.push({ source, status: "failed", error: message });
			}
		}
		if (!options.client) invalidateMacroCalendarCache();
		return { ok: results.every(result => result.status !== "failed"), results };
	})();
	if (!options.client) {
		syncing = run.finally(() => { syncing = null; });
		return syncing;
	}
	return run;
}

/** 读取合并后的日历（含手动条目），默认客户端结果缓存 60 秒。 */
export async function getMacroCalendarEvents(options: { client?: Client; now?: Date; config?: MacroCalendarConfig } = {}): Promise<MacroEvent[]> {
	const now = options.now || new Date();
	if (!options.client && !options.config && cache && Date.now() - cache.at < CACHE_TTL_MS) return cache.events;
	const client = options.client || dbClient;
	const config = options.config || await getMacroCalendarConfig();
	if (!config.enabled) return [];
	await ensureNewsInsightTables(client);
	const sourceEvents = await readSourceEvents(client, new Date(now.getTime() - 2 * 86_400_000));
	const events = mergeCalendarEvents(sourceEvents, config.manualEntries);
	if (!options.client && !options.config) cache = { at: Date.now(), events };
	return events;
}

// ---------- 状态与告警 ----------

export interface MacroCalendarStatus {
	enabled: boolean;
	mode: EventRiskMode;
	windows: EventWindowRule[];
	fredConfigured: boolean;
	upcoming: Array<MacroEvent & { label: string; windowStart?: string; windowEnd?: string; inRiskWindow: boolean }>;
	sources: Array<{ source: string; label: string; enabled: boolean; lastAttemptAt?: string; lastSuccessAt?: string; lastError?: string; eventCount: number; failures: number }>;
	warnings: string[];
}

export function eventWindowRange(event: MacroEvent, rule: EventWindowRule): { start: number; end: number } {
	const times = event.times.length ? event.times.map(time => Date.parse(time)) : [Date.parse(event.scheduledAt)];
	return {
		start: Math.min(...times) - rule.beforeMinutes * 60_000,
		end: Math.max(...times) + rule.afterMinutes * 60_000,
	};
}

export async function getMacroCalendarStatus(options: { client?: Client; now?: Date } = {}): Promise<MacroCalendarStatus> {
	const client = options.client || dbClient;
	const now = options.now || new Date();
	const config = await getMacroCalendarConfig();
	await ensureNewsInsightTables(client);
	const events = config.enabled ? await getMacroCalendarEvents({ client: options.client, now, config }) : [];
	const rules = new Map(config.windows.map(rule => [rule.kind, rule]));
	const horizon = now.getTime() + EXHAUSTION_DAYS * 86_400_000;
	const upcoming = events
		.filter(event => {
			const rule = rules.get(event.kind);
			const end = rule ? eventWindowRange(event, rule).end : Date.parse(event.scheduledAt);
			return end >= now.getTime() && Date.parse(event.scheduledAt) <= horizon;
		})
		.slice(0, 20)
		.map(event => {
			const rule = rules.get(event.kind);
			const range = rule ? eventWindowRange(event, rule) : undefined;
			return {
				...event,
				label: MACRO_EVENT_LABELS[event.kind],
				windowStart: range ? new Date(range.start).toISOString() : undefined,
				windowEnd: range ? new Date(range.end).toISOString() : undefined,
				inRiskWindow: Boolean(range && now.getTime() >= range.start && now.getTime() <= range.end),
			};
		});
	const { rows } = await client.execute("SELECT * FROM macro_calendar_source_state");
	const state = new Map(rows.map(row => [String(row.source), row]));
	const enabledBySource: Record<CalendarSource, boolean> = {
		fed_html: config.fedEnabled, fed_json: config.fedEnabled, fred: Boolean(config.fredApiKey),
		bea: config.beaEnabled, forex_factory: config.forexFactoryEnabled,
	};
	const sources = (Object.keys(enabledBySource) as CalendarSource[]).map(source => {
		const row = state.get(source);
		return {
			source, label: CALENDAR_SOURCE_LABELS[source], enabled: enabledBySource[source],
			lastAttemptAt: row?.last_attempt_at ? String(row.last_attempt_at) : undefined,
			lastSuccessAt: row?.last_success_at ? String(row.last_success_at) : undefined,
			lastError: row?.last_error ? String(row.last_error) : undefined,
			eventCount: Number(row?.event_count || 0),
			failures: Number(row?.failures || 0),
		};
	});
	const warnings: string[] = [];
	if (config.enabled) {
		if (config.manualError) warnings.push(`手动日历未生效：${config.manualError}`);
		if (config.windowsError) warnings.push(`事件窗口配置无效：${config.windowsError}`);
		if (!config.fredApiKey) warnings.push("未配置 FRED API key：CPI / 非农只能通过 Forex Factory 或手动维护提前获知");
		for (const rule of config.windows) {
			const covered = events.some(event => event.kind === rule.kind && Date.parse(event.scheduledAt) >= now.getTime() && Date.parse(event.scheduledAt) <= horizon);
			const expectLongHorizon = rule.kind === "fomc" || rule.kind === "pce" || rule.kind === "gdp" || Boolean(config.fredApiKey);
			if (!covered && expectLongHorizon) warnings.push(`宏观日历即将耗尽：${MACRO_EVENT_LABELS[rule.kind]} 未来 ${EXHAUSTION_DAYS} 天没有排期`);
		}
		for (const source of sources) {
			if (source.enabled && source.failures >= 3) warnings.push(`${source.label} 已连续失败 ${source.failures} 次：${source.lastError || "未知错误"}`);
		}
		for (const event of upcoming) {
			if (event.conflict) warnings.push(`${event.label} ${event.dateKey} 各来源时间不一致（${event.conflict}），风控窗口已取并集，请人工核对`);
		}
	}
	return { enabled: config.enabled, mode: config.mode, windows: config.windows, fredConfigured: Boolean(config.fredApiKey), upcoming, sources, warnings };
}

/** 按日去重推送日历告警，避免同一问题反复通知。 */
export async function notifyMacroCalendarWarnings(status: MacroCalendarStatus): Promise<void> {
	const alarms = status.warnings.filter(warning => !warning.startsWith("未配置 FRED"));
	if (!alarms.length) return;
	try {
		const { sendNotification } = await import("./notificationService");
		await sendNotification({
			type: "macro_calendar",
			level: "warn",
			title: "宏观事件日历需要核对",
			message: alarms.join("\n"),
			dedupKey: `macro_calendar:${alarms.join("|")}`,
			dedupWindowMs: 24 * 3_600_000,
		});
	} catch (error) {
		logger.warn({ error }, "发送宏观日历告警失败");
	}
}
