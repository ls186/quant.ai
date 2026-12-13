import { createHash, createHmac } from "node:crypto";
import { createLogger } from "../utils/loggerUtils";
import { getRuntimeNumber, getRuntimeString } from "../utils/runtimeConfig";
import { getChinaTimeISO } from "../utils/timeUtils";
import { telegramTransport } from "./telegramTransport";

const logger = createLogger({ name: "notification-service", level: "info" });

type NotificationLevel = "info" | "warn" | "error";

type NotificationEvent = {
	type: string;
	level?: NotificationLevel;
	title: string;
	message: string;
	data?: Record<string, unknown>;
	dedupKey?: string;
	dedupWindowMs?: number;
};

type NotificationConfig = {
	enabled: boolean;
	minLevel: NotificationLevel;
	webhookUrl: string;
	webhookSecret: string;
	telegramBotToken: string;
	telegramChatId: string;
	barkUrl: string;
	dedupWindowMs: number;
};

export type NotificationDeliveryResult = {
	attempted: number;
	delivered: number;
	failed: number;
	skipped: boolean;
};

const levelWeight: Record<NotificationLevel, number> = {
	info: 1,
	warn: 2,
	error: 3,
};

const REDACT_KEYS = new Set([
	"apikey",
	"api_key",
	"apiSecret",
	"api_secret",
	"secret",
	"password",
	"passphrase",
	"token",
	"authorization",
]);

const DEFAULT_DEDUP_WINDOW_MS = 30 * 60 * 1000;
const DEDUP_DEFAULT_TYPES = new Set([
	"system.error",
	"scanner.high_quality_signal",
	"market.spread_alert",
]);
const MAX_DEDUP_ENTRIES = 1000;
const DEDUP_RETENTION_MS = 24 * 60 * 60 * 1000;
const FINGERPRINT_DATA_KEYS = ["symbol", "side", "grade", "source"];
const notificationDedupState = new Map<
	string,
	{ lastSentAt: number; suppressed: number }
>();
const notificationDedupInFlight = new Set<string>();

function redact(value: unknown, depth = 0): unknown {
	if (value === null || value === undefined) return value;
	if (depth > 5) return "[MaxDepth]";
	if (Array.isArray(value))
		return value.slice(0, 50).map((item) => redact(item, depth + 1));
	if (typeof value === "object") {
		const out: Record<string, unknown> = {};
		for (const [key, item] of Object.entries(
			value as Record<string, unknown>,
		)) {
			out[key] =
				REDACT_KEYS.has(key) || REDACT_KEYS.has(key.toLowerCase())
					? "[REDACTED]"
					: redact(item, depth + 1);
		}
		return out;
	}
	return value;
}

function boolFromString(value: string): boolean {
	const normalized = value.trim().toLowerCase();
	return (
		normalized !== "false" &&
		normalized !== "0" &&
		normalized !== "off" &&
		normalized !== "no"
	);
}

async function getRuntimeBool(
	key: string,
	fallback: boolean,
): Promise<boolean> {
	const raw = await getRuntimeString(key, String(fallback));
	return boolFromString(raw);
}

async function getNotificationConfig(): Promise<NotificationConfig> {
	const webhookUrl = await getRuntimeString(
		"NOTIFICATION_WEBHOOK_URL",
		process.env.NOTIFICATION_WEBHOOK_URL || "",
	);
	const webhookSecret = await getRuntimeString(
		"NOTIFICATION_WEBHOOK_SECRET",
		process.env.NOTIFICATION_WEBHOOK_SECRET || "",
	);
	const telegramBotToken = await getRuntimeString(
		"NOTIFICATION_TELEGRAM_BOT_TOKEN",
		process.env.NOTIFICATION_TELEGRAM_BOT_TOKEN || "",
	);
	const telegramChatId = await getRuntimeString(
		"NOTIFICATION_TELEGRAM_CHAT_ID",
		process.env.NOTIFICATION_TELEGRAM_CHAT_ID || "",
	);
	const barkUrl = await getRuntimeString(
		"NOTIFICATION_BARK_URL",
		process.env.NOTIFICATION_BARK_URL || "",
	);
	const enabledFallback = Boolean(
		webhookUrl || barkUrl || (telegramBotToken && telegramChatId),
	);
	const enabled = await getRuntimeBool("NOTIFICATION_ENABLED", enabledFallback);
	const minLevel = (
		await getRuntimeString(
			"NOTIFICATION_MIN_LEVEL",
			process.env.NOTIFICATION_MIN_LEVEL || "info",
		)
	).toLowerCase() as NotificationLevel;
	const dedupWindowMs = Math.max(
		0,
		await getRuntimeNumber(
			"NOTIFICATION_DEDUP_WINDOW_MS",
			Number.parseInt(process.env.NOTIFICATION_DEDUP_WINDOW_MS || "", 10) ||
				DEFAULT_DEDUP_WINDOW_MS,
		),
	);
	return {
		enabled,
		minLevel: levelWeight[minLevel] ? minLevel : "info",
		webhookUrl,
		webhookSecret,
		telegramBotToken,
		telegramChatId,
		barkUrl,
		dedupWindowMs,
	};
}

async function postJson(
	url: string,
	body: unknown,
	headers: Record<string, string> = {},
) {
	const controller = new AbortController();
	const timeout = setTimeout(() => controller.abort(), 15_000);
	try {
		const res = await fetch(url, {
			method: "POST",
			headers: { "content-type": "application/json", ...headers },
			body: JSON.stringify(body),
			signal: controller.signal,
		});
		if (!res.ok)
			throw new Error(
				`HTTP ${res.status}: ${await res.text().catch(() => "")}`,
			);
	} finally {
		clearTimeout(timeout);
	}
}

function formatValue(value: unknown): string {
	if (value === undefined || value === null || value === "") return "-";
	if (typeof value === "number")
		return Number.isFinite(value)
			? value.toFixed(Math.abs(value) >= 100 ? 2 : 4).replace(/\.0+$/, "")
			: "-";
	if (Array.isArray(value)) return value.map((item) => String(item)).join(", ");
	return String(value);
}

function formatDataLines(data?: Record<string, unknown>): string[] {
	if (!data) return [];
	const safe = redact(data) as Record<string, unknown>;
	const labels: Record<string, string> = {
		symbol: "币种",
		grade: "等级",
		score: "评分",
		side: "方向",
		price: "价格",
		triggerPrice: "触发价",
		leverage: "杠杆",
		pnl: "盈亏",
		fee: "手续费",
		filters: "过滤器",
		timestamp: "时间",
	};
	return Object.keys(labels)
		.filter((key) => safe[key] !== undefined)
		.map((key) => `${labels[key]}：${formatValue(safe[key])}`);
}

function levelLabel(level: NotificationLevel): string {
	if (level === "error") return "错误";
	if (level === "warn") return "警告";
	return "通知";
}

function normalizeFingerprintText(value: string): string {
	return value.trim().replace(/\s+/g, " ");
}

function buildStableDataFingerprintSuffix(
	data?: Record<string, unknown>,
): string {
	if (!data) return "";
	return FINGERPRINT_DATA_KEYS.filter((key) => data[key] !== undefined)
		.map((key) => `${key}=${normalizeFingerprintText(String(data[key]))}`)
		.join("|");
}

function buildNotificationFingerprint(
	event: NotificationEvent,
	level: NotificationLevel,
): string {
	const raw =
		event.dedupKey ||
		[
			event.type,
			level,
			normalizeFingerprintText(event.title),
			normalizeFingerprintText(event.message),
			buildStableDataFingerprintSuffix(event.data),
		].join("|");
	return createHash("sha256").update(raw).digest("hex");
}

function resolveDedupWindowMs(
	event: NotificationEvent,
	defaultWindowMs: number,
): number {
	if (event.dedupWindowMs !== undefined)
		return Math.max(0, event.dedupWindowMs);
	if (!DEDUP_DEFAULT_TYPES.has(event.type)) return 0;
	return defaultWindowMs;
}

function pruneDedupState(now: number): void {
	if (notificationDedupState.size <= MAX_DEDUP_ENTRIES) return;
	for (const [key, state] of notificationDedupState) {
		if (now - state.lastSentAt > DEDUP_RETENTION_MS) {
			notificationDedupState.delete(key);
		}
	}
	if (notificationDedupState.size <= MAX_DEDUP_ENTRIES) return;
	const overflow = notificationDedupState.size - MAX_DEDUP_ENTRIES;
	let removed = 0;
	for (const key of notificationDedupState.keys()) {
		notificationDedupState.delete(key);
		removed++;
		if (removed >= overflow) break;
	}
}

function shouldSuppressDuplicateNotification(
	event: NotificationEvent,
	level: NotificationLevel,
	dedupWindowMs: number,
	now: number,
): boolean {
	const windowMs = resolveDedupWindowMs(event, dedupWindowMs);
	if (windowMs <= 0) return false;

	pruneDedupState(now);
	const fingerprint = buildNotificationFingerprint(event, level);
	const state = notificationDedupState.get(fingerprint);
	if (state && now - state.lastSentAt < windowMs) {
		state.suppressed++;
		logger.debug(
			`抑制重复通知: type=${event.type}, title=${event.title}, suppressed=${state.suppressed}`,
		);
		return true;
	}

	return false;
}

function markDeliveredNotification(
	event: NotificationEvent,
	level: NotificationLevel,
	defaultWindowMs: number,
	now: number,
): void {
	const windowMs = resolveDedupWindowMs(event, defaultWindowMs);
	if (windowMs <= 0) return;
	const fingerprint = buildNotificationFingerprint(event, level);
	const state = notificationDedupState.get(fingerprint);
	if (state?.suppressed) {
		logger.info(
			`重复通知冷却结束，恢复发送: type=${event.type}, title=${event.title}, suppressed=${state.suppressed}`,
		);
	}
	notificationDedupState.set(fingerprint, { lastSentAt: now, suppressed: 0 });
}

function formatTelegramText(event: NotificationEvent): string {
	const level = event.level || "info";
	const lines = [
		`【${levelLabel(level)}】${event.title}`,
		`内容：${event.message}`,
	];
	const dataLines = formatDataLines(event.data);
	if (dataLines.length > 0) lines.push("", "详情：", ...dataLines);
	return lines.join("\n");
}

export async function sendNotification(
	event: NotificationEvent,
): Promise<NotificationDeliveryResult> {
	try {
		const config = await getNotificationConfig();
		const level = event.level || "info";
		if (!config.enabled || levelWeight[level] < levelWeight[config.minLevel])
			return { attempted: 0, delivered: 0, failed: 0, skipped: true };
		const now = Date.now();
		if (
			shouldSuppressDuplicateNotification(
				event,
				level,
				config.dedupWindowMs,
				now,
			)
		) {
			return { attempted: 0, delivered: 0, failed: 0, skipped: true };
		}
		const dedupWindowMs = resolveDedupWindowMs(
			event,
			config.dedupWindowMs,
		);
		const inFlightFingerprint =
			dedupWindowMs > 0 ? buildNotificationFingerprint(event, level) : null;
		if (
			inFlightFingerprint &&
			notificationDedupInFlight.has(inFlightFingerprint)
		) {
			logger.debug(
				`合并投递中的重复通知: type=${event.type}, title=${event.title}`,
			);
			return { attempted: 0, delivered: 0, failed: 0, skipped: true };
		}
		if (inFlightFingerprint)
			notificationDedupInFlight.add(inFlightFingerprint);

		try {
			const payload = {
				type: event.type,
				level,
				title: event.title,
				message: event.message,
				data: redact(event.data || {}),
				timestamp: getChinaTimeISO(),
			};

			const tasks: Promise<unknown>[] = [];
			if (config.webhookUrl) {
				const headers: Record<string, string> = {};
				if (config.webhookSecret) {
					headers["x-nof1-signature"] = createHmac(
						"sha256",
						config.webhookSecret,
					)
						.update(JSON.stringify(payload))
						.digest("hex");
				}
				tasks.push(postJson(config.webhookUrl, payload, headers));
			}
			if (config.telegramBotToken && config.telegramChatId) {
				tasks.push(
					telegramTransport.sendText(
						config.telegramBotToken,
						config.telegramChatId,
						formatTelegramText({ ...event, level }),
					),
				);
			}
			if (config.barkUrl) {
				tasks.push(
					postJson(config.barkUrl, {
						title: event.title,
						body: event.message,
						group: "quant.ai",
						level: level === "error" ? "critical" : "active",
					}),
				);
			}

			const results = await Promise.allSettled(tasks);
			const delivered = results.filter(
				(result) => result.status === "fulfilled",
			).length;
			if (delivered > 0)
				markDeliveredNotification(event, level, config.dedupWindowMs, now);
			for (const result of results) {
				if (result.status === "rejected")
					logger.warn(`通知发送失败: ${String(result.reason)}`);
			}
			return {
				attempted: results.length,
				delivered,
				failed: results.length - delivered,
				skipped: false,
			};
		} finally {
			if (inFlightFingerprint)
				notificationDedupInFlight.delete(inFlightFingerprint);
		}
	} catch (error) {
		logger.warn(`通知处理失败: ${String(error)}`);
		return { attempted: 0, delivered: 0, failed: 1, skipped: false };
	}
}

export function notifyTradeOpened(data: Record<string, unknown>) {
	return sendNotification({
		type: "trade.opened",
		level: "info",
		title: "开仓成功",
		message: `${data.symbol} ${data.side} ${data.leverage}x @ ${formatValue(data.price)}`,
		data,
	});
}

export function notifyTradeClosed(data: Record<string, unknown>) {
	const pnl = Number(data.pnl || 0);
	return sendNotification({
		type: "trade.closed",
		level: pnl < 0 ? "warn" : "info",
		title: "平仓成功",
		message: `${data.symbol} ${data.side} PnL ${pnl >= 0 ? "+" : ""}${pnl.toFixed(2)} USDT`,
		data,
	});
}

export function notifyScannerSignal(data: Record<string, unknown>) {
	return sendNotification({
		type: "scanner.high_quality_signal",
		level: "info",
		title: "Scanner 高分信号",
		message: `${data.symbol} ${data.grade} score=${formatValue(data.score)}`,
		data,
	});
}

export function notifySystemError(
	title: string,
	message: string,
	data?: Record<string, unknown>,
) {
	return sendNotification({
		type: "system.error",
		level: "error",
		title,
		message,
		data,
	});
}
