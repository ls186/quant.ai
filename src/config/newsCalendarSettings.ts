/**
 * 新闻刷新节奏、宏观事件日历和事件风控窗口的配置定义。
 * 保存与应用共用同一套校验，运行时读取也使用同一套解析。
 */

export const MACRO_EVENT_KINDS = ["fomc", "cpi", "nfp", "pce", "gdp"] as const;
export type MacroEventKind = (typeof MACRO_EVENT_KINDS)[number];

export const MACRO_EVENT_LABELS: Record<MacroEventKind, string> = {
	fomc: "FOMC 利率决议",
	cpi: "CPI",
	nfp: "非农就业",
	pce: "PCE",
	gdp: "GDP",
};

/** 各类事件的惯例发布时间（美东时间）。 */
export const MACRO_EVENT_DEFAULT_ET_TIME: Record<MacroEventKind, string> = {
	fomc: "14:00",
	cpi: "08:30",
	nfp: "08:30",
	pce: "08:30",
	gdp: "08:30",
};

export const EVENT_RISK_MODES = ["off", "shadow", "enforce"] as const;
export type EventRiskMode = (typeof EVENT_RISK_MODES)[number];

export const NEWS_CALENDAR_DEFAULTS = {
	NEWS_INSIGHT_PRE_EVENT_MINUTES: "60",
	NEWS_INSIGHT_POST_EVENT_OFFSETS: "3,10,25,45",
	NEWS_INSIGHT_PROMPT_ENABLED: "true",
	NEWS_INSIGHT_PROMPT_INCLUDE_SCORES: "false",
	NEWS_INSIGHT_PROMPT_MAX_AGE_MINUTES: "390",
	MACRO_CALENDAR_ENABLED: "true",
	MACRO_CALENDAR_FED_ENABLED: "true",
	MACRO_CALENDAR_BEA_ENABLED: "true",
	MACRO_CALENDAR_FOREX_FACTORY_ENABLED: "true",
	MACRO_CALENDAR_MANUAL_EVENTS: "",
	EVENT_RISK_MODE: "shadow",
	EVENT_RISK_WINDOWS: "fomc:30:90,cpi:15:60,nfp:15:60,pce:15:60",
} as const;

export type NewsCalendarSettingKey = keyof typeof NEWS_CALENDAR_DEFAULTS;
export const NEWS_CALENDAR_SETTING_KEYS = Object.keys(NEWS_CALENDAR_DEFAULTS) as NewsCalendarSettingKey[];
/** FRED API key 属于密钥：不回显、不进配置备份，留空保存不覆盖。 */
export const FRED_API_KEY_SETTING = "FRED_API_KEY";

const BOOLEAN_KEYS = new Set<string>([
	"NEWS_INSIGHT_PROMPT_ENABLED",
	"NEWS_INSIGHT_PROMPT_INCLUDE_SCORES",
	"MACRO_CALENDAR_ENABLED",
	"MACRO_CALENDAR_FED_ENABLED",
	"MACRO_CALENDAR_BEA_ENABLED",
	"MACRO_CALENDAR_FOREX_FACTORY_ENABLED",
]);
const INTEGER_RANGES: Record<string, [number, number]> = {
	NEWS_INSIGHT_PRE_EVENT_MINUTES: [0, 240],
	NEWS_INSIGHT_PROMPT_MAX_AGE_MINUTES: [30, 10080],
};

export interface EventWindowRule {
	kind: MacroEventKind;
	beforeMinutes: number;
	afterMinutes: number;
}

export interface ManualCalendarEntry {
	kind: MacroEventKind;
	date: string;
	time: string;
	cancel: boolean;
	line: number;
}

function isKind(value: string): value is MacroEventKind {
	return (MACRO_EVENT_KINDS as readonly string[]).includes(value);
}

/** 解析事件后追赶刷新时间点，例如 "3,10,25,45"。 */
export function parsePostEventOffsets(raw: string): number[] {
	const text = String(raw ?? "").trim();
	if (!text) return [];
	const values = text.split(/[\s,，]+/).filter(Boolean).map(Number);
	if (values.length > 8) throw new Error("事件后刷新时间点最多 8 个");
	for (const value of values) {
		if (!Number.isInteger(value) || value < 1 || value > 240) throw new Error("事件后刷新时间点必须是 1～240 的整数分钟");
	}
	const sorted = [...new Set(values)].sort((a, b) => a - b);
	if (sorted.length !== values.length) throw new Error("事件后刷新时间点不能重复");
	return sorted;
}

/** 解析事件窗口，例如 "fomc:30:90,cpi:15:60"。未列出的类型只进提示词，不参与风控。 */
export function parseEventRiskWindows(raw: string): EventWindowRule[] {
	const text = String(raw ?? "").trim();
	if (!text) return [];
	const rules: EventWindowRule[] = [];
	for (const part of text.split(/[\s,，]+/).filter(Boolean)) {
		const [kindRaw, beforeRaw, afterRaw, extra] = part.split(":");
		const kind = String(kindRaw || "").toLowerCase();
		if (!isKind(kind) || extra !== undefined) throw new Error(`事件窗口格式无效：${part}，应为 类型:事件前分钟:事件后分钟`);
		const beforeMinutes = Number(beforeRaw);
		const afterMinutes = Number(afterRaw);
		if (!Number.isInteger(beforeMinutes) || beforeMinutes < 0 || beforeMinutes > 720 ||
			!Number.isInteger(afterMinutes) || afterMinutes < 0 || afterMinutes > 720) {
			throw new Error(`事件窗口分钟数必须是 0～720 的整数：${part}`);
		}
		if (rules.some(rule => rule.kind === kind)) throw new Error(`事件窗口类型重复：${kind}`);
		rules.push({kind, beforeMinutes, afterMinutes});
	}
	return rules;
}

/**
 * 解析手动维护的日历，一行一条：
 *   cpi 2027-01-13 08:30   新增或改期（美东时间，时间可省略）
 *   -cpi 2027-01-13        取消
 *   # 开头为注释
 */
export function parseManualCalendarEntries(raw: string): ManualCalendarEntry[] {
	const entries: ManualCalendarEntry[] = [];
	const lines = String(raw ?? "").split(/\r?\n/);
	if (lines.length > 200) throw new Error("手动日历最多 200 行");
	lines.forEach((source, index) => {
		const text = source.trim();
		if (!text || text.startsWith("#")) return;
		const match = /^(-?)([a-z]+)\s+(\d{4}-\d{2}-\d{2})(?:\s+(\d{1,2}):(\d{2}))?$/i.exec(text);
		const kind = match?.[2]?.toLowerCase() || "";
		if (!match || !isKind(kind)) {
			throw new Error(`手动日历第 ${index + 1} 行格式无效，应为 "cpi 2027-01-13 08:30" 或 "-cpi 2027-01-13"`);
		}
		const date = match[3];
		const [y, m, d] = date.split("-").map(Number);
		const check = new Date(Date.UTC(y, m - 1, d));
		if (check.getUTCFullYear() !== y || check.getUTCMonth() !== m - 1 || check.getUTCDate() !== d) {
			throw new Error(`手动日历第 ${index + 1} 行日期无效：${date}`);
		}
		let time = MACRO_EVENT_DEFAULT_ET_TIME[kind];
		if (match[4] !== undefined) {
			const hour = Number(match[4]);
			const minute = Number(match[5]);
			if (hour > 23 || minute > 59) throw new Error(`手动日历第 ${index + 1} 行时间无效`);
			time = `${String(hour).padStart(2, "0")}:${match[5]}`;
		}
		entries.push({kind, date, time, cancel: match[1] === "-", line: index + 1});
	});
	return entries;
}

/** 校验保存或应用的配置；返回错误信息，通过时返回 undefined。 */
export function validateNewsCalendarSettings(updates: Record<string, unknown>): string | undefined {
	for (const key of NEWS_CALENDAR_SETTING_KEYS) {
		if (!(key in updates)) continue;
		const value = updates[key];
		if (value !== null && typeof value === "object") return `${key} 格式无效`;
		const text = String(value ?? "").trim();
		if (BOOLEAN_KEYS.has(key)) {
			if (!["true", "false"].includes(text)) return `${key} 必须为 true 或 false`;
			continue;
		}
		const range = INTEGER_RANGES[key];
		if (range) {
			const num = Number(text);
			if (!text || !Number.isInteger(num) || num < range[0] || num > range[1]) return `${key} 必须为 ${range[0]}～${range[1]} 的整数`;
			continue;
		}
		try {
			if (key === "NEWS_INSIGHT_POST_EVENT_OFFSETS") parsePostEventOffsets(text);
			else if (key === "EVENT_RISK_WINDOWS") parseEventRiskWindows(text);
			else if (key === "MACRO_CALENDAR_MANUAL_EVENTS") parseManualCalendarEntries(String(value ?? ""));
			else if (key === "EVENT_RISK_MODE" && !(EVENT_RISK_MODES as readonly string[]).includes(text)) {
				return "EVENT_RISK_MODE 必须为 off、shadow 或 enforce";
			}
		} catch (error) {
			return (error as Error).message;
		}
	}
	if (FRED_API_KEY_SETTING in updates) {
		const text = String(updates[FRED_API_KEY_SETTING] ?? "").trim();
		if (text && !/^[a-z0-9]{32}$/.test(text)) return "FRED API key 应为 32 位小写字母或数字";
	}
	return undefined;
}
