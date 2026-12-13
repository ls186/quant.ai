import { createLogger } from "../utils/loggerUtils";
import {
	claimNewsInsightRefresh,
	getLatestNewsInsightSnapshot,
	getNewsInsightConfig,
	getNewsRefreshCadence,
	hasRecentNewsMatching,
	nextNewsFeedRetry,
	runNewsInsightScan,
	type NewsInsightRunResult,
} from "../services/newsInsightService";
import {
	getMacroCalendarConfig,
	getMacroCalendarEvents,
	getMacroCalendarStatus,
	notifyMacroCalendarWarnings,
	syncMacroCalendar,
	type MacroCalendarSyncResult,
	type MacroEvent,
} from "../services/macroEventCalendar";
import type { MacroEventKind } from "../config/newsCalendarSettings";
import { isTradingLoopsEnabled } from "../system/tradingLoopsSwitch";

const logger = createLogger({ name: "news-insight-scheduler", level: "info" });

const CALENDAR_SYNC_INTERVAL_MS = 12 * 3_600_000;
const CALENDAR_RETRY_MS = 30 * 60_000;
const EVENT_LOOKAHEAD_MS = 48 * 3_600_000;
const EVENT_TRIGGER_GRACE_MS = 60_000;

let timer: NodeJS.Timeout | null = null;
let running = false;
let nextRunAt: string | null = null;
let nextRunReason: string | null = null;
let scheduleVersion = 0;
let rescheduleCurrent: (() => Promise<void>) | null = null;

let calendarTimer: NodeJS.Timeout | null = null;
let calendarNextAt: string | null = null;
let calendarVersion = 0;
let lastCalendarSync: { at: string; result: MacroCalendarSyncResult } | null = null;

/** 已执行的事件刷新（eventId:offset）与已拿到发布结果的事件，进程内记忆即可。 */
const completedTriggers = new Set<string>();
const satisfiedEvents = new Set<string>();

const EVENT_KEYWORDS: Record<MacroEventKind, RegExp> = {
	fomc: /\b(FOMC|Fed(eral Reserve)?|federal funds|rate (decision|cut|hike)|Powell)\b/i,
	cpi: /\b(CPI|consumer price|inflation)\b/i,
	nfp: /\b(payrolls?|nonfarm|non-farm|jobs report|unemployment rate)\b/i,
	pce: /\b(PCE|personal (income|consumption|spending))\b/i,
	gdp: /\b(GDP|gross domestic product)\b/i,
};

export interface EventTrigger {
	at: number;
	key: string;
	eventId: string;
	kind: MacroEventKind;
	offset: number;
	label: string;
	eventTime: number;
}

/** 计算未来的事件驱动刷新时间点（纯函数）：事件前预热一次，事件后按偏移追赶。 */
export function computeEventTriggers(
	events: MacroEvent[],
	cadence: { preEventMinutes: number; postEventOffsets: number[] },
	now: number,
	done: ReadonlySet<string> = new Set(),
	satisfied: ReadonlySet<string> = new Set(),
): EventTrigger[] {
	const triggers: EventTrigger[] = [];
	const maxOffset = Math.max(0, ...cadence.postEventOffsets);
	for (const event of events) {
		const eventTime = Date.parse(event.scheduledAt);
		if (!Number.isFinite(eventTime) || eventTime > now + EVENT_LOOKAHEAD_MS || eventTime + maxOffset * 60_000 < now - EVENT_TRIGGER_GRACE_MS) continue;
		const offsets = [
			...(cadence.preEventMinutes > 0 ? [-cadence.preEventMinutes] : []),
			...cadence.postEventOffsets,
		];
		for (const offset of offsets) {
			const key = `${event.id}:${offset}`;
			const at = eventTime + offset * 60_000;
			if (at < now - EVENT_TRIGGER_GRACE_MS || done.has(key)) continue;
			if (offset > 0 && satisfied.has(event.id)) continue;
			triggers.push({ at, key, eventId: event.id, kind: event.kind, offset, eventTime, label: offset < 0 ? `T${offset}m` : `T+${offset}m` });
		}
	}
	return triggers.sort((a, b) => a.at - b.at);
}

async function nextEventTrigger(now: number): Promise<EventTrigger | undefined> {
	try {
		const calendar = await getMacroCalendarConfig();
		if (!calendar.enabled) return undefined;
		const [events, cadence] = await Promise.all([getMacroCalendarEvents(), getNewsRefreshCadence()]);
		return computeEventTriggers(events, cadence, now, completedTriggers, satisfiedEvents)[0];
	} catch (error) {
		logger.warn({ error }, "读取宏观日历失败，本轮只按常规间隔刷新");
		return undefined;
	}
}

async function shouldRunStartupScan(intervalMinutes: number): Promise<boolean> {
	const latest = await getLatestNewsInsightSnapshot();
	if (!latest) return true;
	const completedAt = Date.parse(latest.completedAt);
	if (!Number.isFinite(completedAt)) return true;
	return Date.now() - completedAt >= Math.max(5, intervalMinutes) * 60_000;
}

async function runOnce(reason: string): Promise<NewsInsightRunResult> {
	if (running) {
		logger.info(`新闻洞察扫描正在执行，跳过本次触发: ${reason}`);
		return { id: "", status: "skipped", message: "新闻洞察扫描正在执行" };
	}
	running = true;
	let release: (() => Promise<void>) | null = null;
	try {
		if (reason !== "manual" && !(await isTradingLoopsEnabled())) {
			return {id: "", status: "skipped", message: "自动交易循环总开关已关闭"};
		}
		const config = await getNewsInsightConfig();
		if (!config.enabled) return {id: "", status: "skipped", message: "新闻洞察已关闭"};
		if (!config.feedUrls.length) return {id: "", status: "skipped", message: "未配置新闻源"};
		release = await claimNewsInsightRefresh(reason === "manual");
		if (!release) {
			return {id: "", status: "skipped", message: "已有刷新任务或手动刷新限频中，请稍后重试"};
		}
		const result = await runNewsInsightScan({ config });
		if (result.status === "success") {
			logger.info(`新闻洞察扫描完成(${reason}): ${result.id}`);
		} else {
			logger.info(`新闻洞察扫描未生成快照(${reason}): ${result.status} ${result.message || result.error || ""}`);
		}
		return result;
	} catch (error: any) {
		const message = error?.message || String(error);
		logger.warn(`新闻洞察扫描异常: ${message}`);
		return { id: "", status: "failed", error: message };
	} finally {
		try {
			await release?.();
		} catch (error) {
			logger.warn({error}, "释放新闻洞察任务租约失败");
		} finally {
			running = false;
		}
	}
}

/** 事件后追赶刷新：拿到发布后的相关报道即可提前结束该事件的剩余刷新。 */
async function markEventSatisfied(trigger: EventTrigger, result: NewsInsightRunResult): Promise<void> {
	if (trigger.offset <= 0 || result.status === "failed") return;
	try {
		if (await hasRecentNewsMatching(EVENT_KEYWORDS[trigger.kind], new Date(trigger.eventTime - 5 * 60_000))) {
			satisfiedEvents.add(trigger.eventId);
			logger.info(`已获取 ${trigger.eventId} 的发布后报道，跳过剩余追赶刷新`);
		}
	} catch (error) {
		logger.warn({ error }, "检查事件发布后报道失败");
	}
}

export async function startNewsInsightScheduler(): Promise<void> {
	stopNewsInsightScheduler();
	const version = scheduleVersion;
	if (!(await isTradingLoopsEnabled())) {
		logger.info("自动交易循环总开关已关闭，不启动新闻洞察调度器");
		return;
	}
	await startMacroCalendarSync();
	if (version !== scheduleVersion) return;
	const config = await getNewsInsightConfig();
	if (!config.enabled || !config.feedUrls.length) return;
	const intervalMs = Math.max(5, config.intervalMinutes) * 60_000;
	let consecutiveFailures = 0;
	let regularState = Date.now() + intervalMs;
	async function schedule(regularAt: number, lastResult?: NewsInsightRunResult) {
		regularState = regularAt;
		let when = regularAt;
		if (lastResult?.status === "failed") {
			consecutiveFailures++;
			const backoffMs = Math.min(
				intervalMs,
				30 * 60_000 * 2 ** Math.min(consecutiveFailures - 1, 4),
			);
			when = Math.min(regularAt, Date.now() + backoffMs);
			if (String(lastResult.error || "").includes("news_feeds_unavailable")) {
				let retryAt: number | null = null;
				try { retryAt = await nextNewsFeedRetry(config.feedUrls); }
				catch (error) { logger.warn({error}, "读取新闻源退避状态失败"); }
				if (version !== scheduleVersion) return;
				if (retryAt !== null) {
					when = Math.min(regularAt, Math.max(retryAt, Date.now() + 5 * 60_000));
				}
			}
		} else if (lastResult) {
			consecutiveFailures = 0;
		}
		const trigger = await nextEventTrigger(Date.now());
		if (version !== scheduleVersion) return;
		const eventDriven = Boolean(trigger && trigger.at < when);
		when = eventDriven ? Math.max(Date.now() + 5_000, trigger!.at) : Math.max(Date.now() + 60_000, when);
		const reason = eventDriven ? `event:${trigger!.eventId}:${trigger!.label}` : "scheduled";
		if (timer) clearTimeout(timer);
		nextRunAt = new Date(when).toISOString();
		nextRunReason = reason;
		timer = setTimeout(async () => {
			timer = null;
			nextRunAt = null;
			nextRunReason = null;
			if (eventDriven) completedTriggers.add(trigger!.key);
			const result = await runOnce(reason);
			if (eventDriven) await markEventSatisfied(trigger!, result);
			if (version !== scheduleVersion) return;
			// 成功的事件刷新同样更新了快照，常规刷新从此刻重新计时。
			const refreshed = result.status === "success" || !eventDriven;
			await schedule(refreshed ? Date.now() + intervalMs : regularState, result);
		}, Math.max(0, when - Date.now()));
	}
	rescheduleCurrent = async () => {
		if (version !== scheduleVersion || running) return;
		await schedule(regularState);
	};
	const runOnStartup = await shouldRunStartupScan(config.intervalMinutes);
	if (version !== scheduleVersion) return;
	if (runOnStartup) {
		void runOnce("startup").then((result) => schedule(Date.now() + intervalMs, result));
	} else {
		await schedule(regularState);
	}
	logger.info(`新闻洞察调度器已启动，常规间隔 ${config.intervalMinutes} 分钟，宏观事件前后自动加密刷新`);
}

export function stopNewsInsightScheduler(): void {
	scheduleVersion++;
	nextRunAt = null;
	nextRunReason = null;
	rescheduleCurrent = null;
	stopMacroCalendarSync();
	if (timer) {
		clearTimeout(timer);
		timer = null;
		logger.info("新闻洞察调度器已停止");
	}
}

export async function restartNewsInsightScheduler(): Promise<void> {
	await startNewsInsightScheduler();
}

export async function runNewsInsightNow(): Promise<NewsInsightRunResult> {
	return runOnce("manual");
}

export function getNewsInsightSchedulerStatus(): {
	scheduled: boolean;
	running: boolean;
	nextRunAt: string | null;
	nextRunReason: string | null;
	calendarNextSyncAt: string | null;
	lastCalendarSync: { at: string; result: MacroCalendarSyncResult } | null;
} {
	return {
		scheduled: Boolean(timer),
		running,
		nextRunAt,
		nextRunReason,
		calendarNextSyncAt: calendarNextAt,
		lastCalendarSync,
	};
}

// ---------- 宏观日历同步 ----------

async function runCalendarSync(force: boolean): Promise<MacroCalendarSyncResult> {
	const result = await syncMacroCalendar({ force });
	lastCalendarSync = { at: new Date().toISOString(), result };
	try {
		await notifyMacroCalendarWarnings(await getMacroCalendarStatus());
	} catch (error) {
		logger.warn({ error }, "检查宏观日历状态失败");
	}
	// 日历变化后重新计算事件驱动的刷新时间。
	await rescheduleCurrent?.();
	return result;
}

async function startMacroCalendarSync(): Promise<void> {
	stopMacroCalendarSync();
	const version = calendarVersion;
	const config = await getMacroCalendarConfig();
	if (!config.enabled) return;
	const loop = async () => {
		if (version !== calendarVersion) return;
		let result: MacroCalendarSyncResult | null = null;
		try { result = await runCalendarSync(false); }
		catch (error) { logger.warn({ error }, "宏观日历同步异常"); }
		if (version !== calendarVersion) return;
		const delay = result && result.ok ? CALENDAR_SYNC_INTERVAL_MS : CALENDAR_RETRY_MS;
		calendarNextAt = new Date(Date.now() + delay).toISOString();
		calendarTimer = setTimeout(() => { calendarTimer = null; void loop(); }, delay);
	};
	void loop();
}

function stopMacroCalendarSync(): void {
	calendarVersion++;
	calendarNextAt = null;
	if (calendarTimer) {
		clearTimeout(calendarTimer);
		calendarTimer = null;
	}
}

/** 手动同步：不受交易总开关限制，但仍遵守 Forex Factory 的限流保护。 */
export async function syncMacroCalendarNow(): Promise<MacroCalendarSyncResult> {
	return runCalendarSync(false);
}
