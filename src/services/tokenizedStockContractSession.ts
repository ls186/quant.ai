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

function getNewYorkParts(date: Date): {
	dayOfWeek: number;
	hour: number;
	minute: number;
} {
	const parts = new Intl.DateTimeFormat("en-US", {
		timeZone: "America/New_York",
		weekday: "short",
		hour: "2-digit",
		minute: "2-digit",
		hourCycle: "h23",
	}).formatToParts(date);
	const get = (type: string) =>
		parts.find((part) => part.type === type)?.value || "";
	const dayMap: Record<string, number> = {
		Sun: 0,
		Mon: 1,
		Tue: 2,
		Wed: 3,
		Thu: 4,
		Fri: 5,
		Sat: 6,
	};
	return {
		dayOfWeek: dayMap[get("weekday")] ?? 0,
		hour: Number.parseInt(get("hour") || "0", 10),
		minute: Number.parseInt(get("minute") || "0", 10),
	};
}

export function classifyTokenizedStockSession(
	date: Date = new Date(),
): TokenizedStockSessionInfo {
	const { dayOfWeek, hour, minute } = getNewYorkParts(date);
	const minutesOfDay = hour * 60 + minute;
	const isWeekday = dayOfWeek >= 1 && dayOfWeek <= 5;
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
