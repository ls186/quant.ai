export type TokenizedStockMarketSession =
	| "premarket"
	| "regular"
	| "postmarket"
	| "overnight"
	| "closed";

export type TokenizedStockReferencePolicy = "hard_block" | "warn_and_tighten";

export interface TokenizedStockSessionInfo {
	session: TokenizedStockMarketSession;
	timeZone: "America/New_York";
	dayOfWeek: number;
	minutesOfDay: number;
	label: string;
}

export interface TokenizedStockSessionRiskProfile {
	allowNewEntries: boolean;
	sizeMultiplier: number;
	minConfidence: number;
	depthMultiplier: number;
	maxSpreadBps: number;
	referencePolicy: TokenizedStockReferencePolicy;
	llmIntervalMinutes: number;
}

const NY_PARTS_FMT = new Intl.DateTimeFormat("en-US", {
	timeZone: "America/New_York",
	year: "numeric",
	month: "2-digit",
	day: "2-digit",
	weekday: "short",
	hour: "2-digit",
	minute: "2-digit",
	hourCycle: "h23",
});

const NY_DAY_MAP: Record<string, number> = {
	Sun: 0,
	Mon: 1,
	Tue: 2,
	Wed: 3,
	Thu: 4,
	Fri: 5,
	Sat: 6,
};

// America/New_York UTC offset is always a whole number of hours (-5h EST / -4h EDT),
// so dayKey, dayOfWeek, and hour are invariant within any UTC hour bucket.
interface NyHourBucket {
	dayKey: string;
	dayOfWeek: number;
	hour: number;
}
const nyHourCache = new Map<number, NyHourBucket>();
const NY_HOUR_CACHE_MAX = 24_000;

function getNyHourBucket(ms: number): NyHourBucket {
	const hourKey = Math.floor(ms / 3_600_000);
	const cached = nyHourCache.get(hourKey);
	if (cached) return cached;
	const parts = NY_PARTS_FMT.formatToParts(new Date(hourKey * 3_600_000));
	let year = "";
	let month = "";
	let day = "";
	let weekday = "";
	let hourStr = "0";
	for (const p of parts) {
		if (p.type === "year") year = p.value;
		else if (p.type === "month") month = p.value;
		else if (p.type === "day") day = p.value;
		else if (p.type === "weekday") weekday = p.value;
		else if (p.type === "hour") hourStr = p.value;
	}
	const entry: NyHourBucket = {
		dayKey: `${year}-${month}-${day}`,
		dayOfWeek: NY_DAY_MAP[weekday] ?? 0,
		hour: Number.parseInt(hourStr, 10) || 0,
	};
	if (nyHourCache.size >= NY_HOUR_CACHE_MAX) {
		nyHourCache.clear();
	}
	nyHourCache.set(hourKey, entry);
	return entry;
}

// NYSE full-day market holidays (2026–2030), https://www.nyse.com/trade/hours-calendars
const NYSE_HOLIDAYS = new Set(
	[
		// 2026
		"2026-01-01", "2026-01-19", "2026-02-16", "2026-04-03", "2026-05-25",
		"2026-06-19", "2026-07-03", "2026-09-07", "2026-11-26", "2026-12-25",
		// 2027
		"2027-01-01", "2027-01-18", "2027-02-15", "2027-03-26", "2027-05-31",
		"2027-06-18", "2027-07-05", "2027-09-06", "2027-11-25", "2027-12-24",
		// 2028
		"2028-01-17", "2028-02-21", "2028-04-14", "2028-05-29", "2028-06-19",
		"2028-07-04", "2028-09-04", "2028-11-23", "2028-12-25",
		// 2029
		"2029-01-01", "2029-01-15", "2029-02-19", "2029-03-30", "2029-05-28",
		"2029-06-19", "2029-07-04", "2029-09-03", "2029-11-22", "2029-12-25",
		// 2030
		"2030-01-01", "2030-01-21", "2030-02-18", "2030-04-19", "2030-05-27",
		"2030-06-19", "2030-07-04", "2030-09-02", "2030-11-28", "2030-12-25",
	],
);

export function isNyseHoliday(dayKey: string): boolean {
	return NYSE_HOLIDAYS.has(dayKey);
}

function getNewYorkParts(date: Date): {
	dayKey: string;
	dayOfWeek: number;
	hour: number;
	minute: number;
} {
	const ms = date.getTime();
	const bucket = getNyHourBucket(ms);
	const remMs = ((ms % 3_600_000) + 3_600_000) % 3_600_000;
	return {
		dayKey: bucket.dayKey,
		dayOfWeek: bucket.dayOfWeek,
		hour: bucket.hour,
		minute: Math.floor(remMs / 60_000),
	};
}

export function classifyTokenizedStockSession(
	date: Date = new Date(),
): TokenizedStockSessionInfo {
	const { dayKey, dayOfWeek, hour, minute } = getNewYorkParts(date);
	const minutesOfDay = hour * 60 + minute;
	const isWeekday = dayOfWeek >= 1 && dayOfWeek <= 5 && !isNyseHoliday(dayKey);
	let session: TokenizedStockMarketSession = "closed";
	if (isWeekday) {
		if (minutesOfDay >= 4 * 60 && minutesOfDay < 9 * 60 + 30) {
			session = "premarket";
		} else if (minutesOfDay >= 9 * 60 + 30 && minutesOfDay < 16 * 60) {
			session = "regular";
		} else if (minutesOfDay >= 16 * 60 && minutesOfDay < 20 * 60) {
			session = "postmarket";
		} else {
			session = "overnight";
		}
	}
	const labelBySession: Record<TokenizedStockMarketSession, string> = {
		premarket: "盘前",
		regular: "盘中",
		postmarket: "盘后",
		overnight: "夜盘",
		closed: "休市",
	};
	return {
		session,
		timeZone: "America/New_York",
		dayOfWeek,
		minutesOfDay,
		label: labelBySession[session],
	};
}

export function getSessionRiskProfile(
	info: TokenizedStockSessionInfo,
): TokenizedStockSessionRiskProfile {
	if (info.session === "regular") {
		return {
			allowNewEntries: true,
			sizeMultiplier: 1,
			minConfidence: 0.68,
			depthMultiplier: 4,
			maxSpreadBps: 35,
			referencePolicy: "hard_block",
			llmIntervalMinutes: 30,
		};
	}
	if (info.session === "premarket") {
		return {
			allowNewEntries: true,
			sizeMultiplier: 0.45,
			minConfidence: 0.76,
			depthMultiplier: 7,
			maxSpreadBps: 25,
			referencePolicy: "warn_and_tighten",
			llmIntervalMinutes: 60,
		};
	}
	if (info.session === "postmarket") {
		return {
			allowNewEntries: true,
			sizeMultiplier: 0.35,
			minConfidence: 0.78,
			depthMultiplier: 8,
			maxSpreadBps: 22,
			referencePolicy: "warn_and_tighten",
			llmIntervalMinutes: 90,
		};
	}
	if (info.session === "overnight") {
		return {
			allowNewEntries: true,
			sizeMultiplier: 0.3,
			minConfidence: 0.82,
			depthMultiplier: 10,
			maxSpreadBps: 18,
			referencePolicy: "warn_and_tighten",
			llmIntervalMinutes: 180,
		};
	}
	return {
		allowNewEntries: false,
		sizeMultiplier: 0,
		minConfidence: 0.9,
		depthMultiplier: 12,
		maxSpreadBps: 15,
		referencePolicy: "hard_block",
		llmIntervalMinutes: 360,
	};
}

/**
 * 判断是否处于美股周五尾盘防跳空窗口（周五美东 15:40 之后）或周末休市。
 */
export function isUsEquityPreWeekendWindow(info: TokenizedStockSessionInfo): boolean {
	if (info.session === "closed") return true;
	if (info.dayOfWeek === 5 && info.minutesOfDay >= 15 * 60 + 40) return true;
	return false;
}

/**
 * 判断是否处于美东常规盘开盘前 5 分钟（09:30-09:35）或收盘前 10 分钟（15:50-16:00）剧烈抖动期。
 */
export function isUsEquityOpenCloseNoiseWindow(info: TokenizedStockSessionInfo): boolean {
	if (info.session !== "regular") return false;
	const openNoise = info.minutesOfDay >= 9 * 60 + 30 && info.minutesOfDay < 9 * 60 + 35;
	const closeNoise = info.minutesOfDay >= 15 * 60 + 50 && info.minutesOfDay < 16 * 60;
	return openNoise || closeNoise;
}

/**
 * 获取美东自然日键（YYYY-MM-DD），用于日内 ORB 区间归集与单日限频。
 */
export function getUsEquityEasternDayKey(date: Date = new Date()): string {
	return getNyHourBucket(date.getTime()).dayKey;
}

/**
 * 美东常规盘 ORB 开盘前 30 分钟构筑区间（09:30–10:00 ET）。
 */
export function isUsEquityOrbRangeWindow(info: TokenizedStockSessionInfo): boolean {
	return info.session === "regular" && info.minutesOfDay >= 9 * 60 + 30 && info.minutesOfDay < 10 * 60;
}

/**
 * 美东常规盘 ORB 允许突破入场窗口（10:00–12:00 ET 早盘黄金 2 小时，避开 12:00–13:00 午盘低流动性假突破）。
 */
export function isUsEquityOrbEntryWindow(info: TokenizedStockSessionInfo): boolean {
	return info.session === "regular" && info.minutesOfDay >= 10 * 60 && info.minutesOfDay < 12 * 60;
}

/**
 * 判断是否处于需要对齐 15m K 线闭合时刻触发的常规盘 ORB 活跃窗口（美东 09:45–12:00 ET）
 * 或美东尾盘三引擎（IBS+RSI2 / 横截面动量再平衡）精准调度窗口（美东 15:15–16:00 ET）。
 */
export function isUsEquityOrbAlignedScheduleWindow(info: TokenizedStockSessionInfo): boolean {
	if (info.session !== "regular") return false;
	const orbWindow = info.minutesOfDay >= 9 * 60 + 45 && info.minutesOfDay < 12 * 60;
	const closingWindow = info.minutesOfDay >= 15 * 60 + 15 && info.minutesOfDay < 16 * 60;
	return orbWindow || closingWindow;
}

/**
 * 计算距离下一根 15m 闭合 K 线收盘后 +bufferMs 的延迟毫秒数，用于实盘精准对齐闭合棒避免漂移与未闭合棒失真。
 */
export function computeNext15mBarCloseDelayMs(nowMs = Date.now(), bufferMs = 6_000): number {
	const barMs = 15 * 60_000;
	const nextClose = (Math.floor(nowMs / barMs) + 1) * barMs + Math.max(1_000, bufferMs);
	return Math.max(5_000, nextClose - nowMs);
}

/**
 * 日内策略（如 ORB 30m）强制收盘前平仓窗口：美东 15:45 ET 及以后（或已进入盘后/休市）。
 */
export function isUsEquityIntradayCloseWindow(info: TokenizedStockSessionInfo): boolean {
	if (info.session === "regular") {
		return info.minutesOfDay >= 15 * 60 + 45;
	}
	return info.session === "postmarket" || info.session === "overnight" || info.session === "closed";
}
