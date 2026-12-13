/**
 * 事件风控覆盖层：根据宏观事件日历判断当前是否处于事件窗口。
 * 影子记录与强制执行共用同一判定，保证评估的规则就是上线的规则。
 * 只会收紧风险：窗口内阻止新增风险，窗口外一律放行；日历缺失时放行（退回基础策略）。
 */
import type { Client } from "@libsql/client";
import type { EventRiskMode, EventWindowRule } from "../config/newsCalendarSettings";
import { MACRO_EVENT_LABELS } from "../config/newsCalendarSettings";
import { type MacroEvent, eventWindowRange, getMacroCalendarConfig, getMacroCalendarEvents } from "./macroEventCalendar";

export const EVENT_RISK_POLICY_VERSION = "event-overlay-v1";

export interface EventRiskWindowHit {
	eventId: string;
	kind: MacroEvent["kind"];
	label: string;
	scheduledAt: string;
	windowStart: string;
	windowEnd: string;
	phase: "pre" | "post";
	confirmed: boolean;
}

export interface EventRiskDecision {
	action: "allow" | "block";
	mode: EventRiskMode;
	/** 两种候选策略的反事实结果，供影子评估比较后再定方案。 */
	counterfactual: { fullBlock: "allow" | "block"; splitReduce: "allow" | "block" | "reduce" };
	protectiveHint: "tighten_stop" | "none";
	hits: EventRiskWindowHit[];
	reasons: string[];
	eventIds: string[];
	retryAt?: string;
	policyVersion: string;
}

const PRE_ALERT_MS = 2 * 3_600_000;

export function evaluateEventRisk(input: {
	events: MacroEvent[];
	rules: EventWindowRule[];
	mode: EventRiskMode;
	now?: Date;
	action?: "open" | "add" | "hold" | string;
}): EventRiskDecision {
	const now = (input.now || new Date()).getTime();
	const rules = new Map(input.rules.map(rule => [rule.kind, rule]));
	const hits: EventRiskWindowHit[] = [];
	let upcoming = false;
	let splitReduce: EventRiskDecision["counterfactual"]["splitReduce"] = "allow";
	for (const event of input.events) {
		const rule = rules.get(event.kind);
		if (!rule) continue;
		const range = eventWindowRange(event, rule);
		const anchor = Math.max(...(event.times.length ? event.times : [event.scheduledAt]).map(time => Date.parse(time)));
		if (now >= range.start - PRE_ALERT_MS && now < range.start) upcoming = true;
		if (now < range.start || now > range.end) continue;
		const phase = now < anchor ? "pre" : "post";
		hits.push({
			eventId: event.id,
			kind: event.kind,
			label: MACRO_EVENT_LABELS[event.kind],
			scheduledAt: event.scheduledAt,
			windowStart: new Date(range.start).toISOString(),
			windowEnd: new Date(range.end).toISOString(),
			phase,
			confirmed: event.confirmed,
		});
		// 分段方案：发布前到发布后 1/3 窗口内暂停，其余时段缩减为一半。
		const splitPoint = anchor + (rule.afterMinutes * 60_000) / 3;
		const candidate = now <= splitPoint ? "block" : "reduce";
		if (candidate === "block" || splitReduce === "allow") splitReduce = candidate;
	}
	const newRisk = input.action === undefined || ["open", "add"].includes(String(input.action));
	const inWindow = hits.length > 0;
	const reasons = hits.map(hit =>
		`${hit.label} 事件窗口（${hit.phase === "pre" ? "发布前" : "发布后冷却"}，至 ${hit.windowEnd}）${hit.confirmed ? "" : "，来源未确认"}`);
	const blocking = input.mode === "enforce" && newRisk && inWindow;
	return {
		action: blocking ? "block" : "allow",
		mode: input.mode,
		counterfactual: {
			fullBlock: newRisk && inWindow ? "block" : "allow",
			splitReduce: newRisk ? splitReduce : "allow",
		},
		protectiveHint: inWindow || upcoming ? "tighten_stop" : "none",
		hits,
		reasons,
		eventIds: hits.map(hit => hit.eventId),
		retryAt: inWindow ? hits.map(hit => hit.windowEnd).sort().at(-1) : undefined,
		policyVersion: EVENT_RISK_POLICY_VERSION,
	};
}

/** 读取当前日历和配置后判定；日历关闭时返回 null。读取失败时放行并由调用方记录。 */
export async function evaluateCurrentEventRisk(
	action: "open" | "add" | "hold" | string,
	options: { client?: Client; now?: Date } = {},
): Promise<EventRiskDecision | null> {
	const config = await getMacroCalendarConfig();
	if (!config.enabled) return null;
	const events = await getMacroCalendarEvents({ client: options.client, now: options.now });
	return evaluateEventRisk({ events, rules: config.windows, mode: config.mode, now: options.now, action });
}

const beijingFormatter = new Intl.DateTimeFormat("zh-CN", {
	timeZone: "Asia/Shanghai", hourCycle: "h23", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit",
});

function beijing(ms: number): string {
	return beijingFormatter.format(new Date(ms)).replace(/\//g, "-");
}

function countdown(ms: number): string {
	const minutes = Math.max(0, Math.round(ms / 60_000));
	const hours = Math.floor(minutes / 60);
	return hours ? `${hours} 小时 ${minutes % 60} 分` : `${minutes} 分钟`;
}

const MODE_NOTE: Record<EventRiskMode, string> = {
	off: "事件风控已关闭，仅作提示",
	shadow: "影子模式，仅记录不拦截",
	enforce: "强制模式，窗口内新开仓和加仓会被拒绝",
};

/** 生成提示词中的【宏观事件日程】块；未来 48 小时内没有事件且不在窗口内时返回空字符串。 */
export function formatEventSchedulePrompt(input: {
	events: MacroEvent[];
	rules: EventWindowRule[];
	mode: EventRiskMode;
	now?: Date;
	hasPositions?: boolean;
	lookaheadHours?: number;
}): string {
	const now = (input.now || new Date()).getTime();
	const rules = new Map(input.rules.map(rule => [rule.kind, rule]));
	const horizon = now + (input.lookaheadHours ?? 48) * 3_600_000;
	const lines: string[] = [];
	let crossing = false;
	for (const event of input.events) {
		const at = Date.parse(event.scheduledAt);
		const rule = rules.get(event.kind);
		const range = rule ? eventWindowRange(event, rule) : undefined;
		const end = range?.end ?? at + 60 * 60_000;
		if (at > horizon || end < now) continue;
		const label = `${MACRO_EVENT_LABELS[event.kind]}${event.sep ? "（含经济预测/点阵图）" : ""}`;
		const when = at > now ? `${beijing(at)}（还有 ${countdown(at - now)}）` : `${beijing(at)}（已发布）`;
		let windowText = "仅提示，不设风控窗口";
		if (range) {
			const active = now >= range.start && now <= range.end;
			windowText = active
				? `当前处于事件窗口，至 ${beijing(range.end)}（${MODE_NOTE[input.mode]}）`
				: `事件窗口 ${beijing(range.start)}–${beijing(range.end)}（${MODE_NOTE[input.mode]}）`;
			if (active || range.start - now <= 2 * 3_600_000) crossing = true;
		}
		const extras = [
			event.forecast ? `预期 ${event.forecast}` : "",
			event.previous ? `前值 ${event.previous}` : "",
		].filter(Boolean).join("，");
		const flags = [
			extras ? `${extras}（Forex Factory，非官方）` : "",
			event.confirmed ? "" : "来源未确认",
			event.conflict ? "来源时间不一致，窗口已取并集" : "",
		].filter(Boolean).join("；");
		lines.push(`- ${label}：${when}；${windowText}${flags ? `；${flags}` : ""}`);
	}
	if (!lines.length) return "";
	if (input.hasPositions && crossing) {
		lines.push("- 当前持仓将跨越上述事件窗口：请评估是否收紧止损或降低仓位（系统不会自动修改保护单）");
	}
	return `
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
【宏观事件日程（北京时间）】
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
发布前后波动和滑点显著放大，止损容易被插针扫掉；事件结果以发布后的新闻为准，不要预判数据方向。
${lines.join("\n")}
`;
}
