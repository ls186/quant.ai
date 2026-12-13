import { getRuntimeString } from "../utils/runtimeConfig";
import {
	type TelegramTransportStatus,
	getTelegramTransportStatus,
} from "./telegramTransport";

export type TelegramHealthReasonCode =
	| "notification_disabled"
	| "telegram_bot_token_missing"
	| "telegram_chat_id_missing"
	| "ready";

export type TelegramHealthConfig = {
	enabled: boolean;
	botToken: string;
	chatId: string;
};

export type TelegramHealth = TelegramTransportStatus & {
	enabled: boolean;
	ready: boolean;
	reasonCode: TelegramHealthReasonCode;
	botTokenConfigured: boolean;
	chatIdConfigured: boolean;
};

function parseEnabled(value: string, fallback: boolean): boolean {
	if (!value.trim()) return fallback;
	return !["false", "0", "off", "no"].includes(value.trim().toLowerCase());
}

export function evaluateTelegramHealth(
	config: TelegramHealthConfig,
	transport: TelegramTransportStatus,
): TelegramHealth {
	const botTokenConfigured = Boolean(config.botToken.trim());
	const chatIdConfigured = Boolean(config.chatId.trim());
	let reasonCode: TelegramHealthReasonCode = "ready";
	if (!config.enabled) reasonCode = "notification_disabled";
	else if (!botTokenConfigured) reasonCode = "telegram_bot_token_missing";
	else if (!chatIdConfigured) reasonCode = "telegram_chat_id_missing";
	return {
		enabled: config.enabled,
		ready: reasonCode === "ready",
		reasonCode,
		botTokenConfigured,
		chatIdConfigured,
		...transport,
	};
}

export async function getTelegramHealth(): Promise<TelegramHealth> {
	const botToken = await getRuntimeString(
		"NOTIFICATION_TELEGRAM_BOT_TOKEN",
		process.env.NOTIFICATION_TELEGRAM_BOT_TOKEN || "",
	);
	const chatId = await getRuntimeString(
		"NOTIFICATION_TELEGRAM_CHAT_ID",
		process.env.NOTIFICATION_TELEGRAM_CHAT_ID || "",
	);
	const enabledFallback = Boolean(botToken && chatId);
	const enabled = parseEnabled(
		await getRuntimeString(
			"NOTIFICATION_ENABLED",
			process.env.NOTIFICATION_ENABLED || String(enabledFallback),
		),
		enabledFallback,
	);
	return evaluateTelegramHealth(
		{ enabled, botToken, chatId },
		getTelegramTransportStatus(),
	);
}
