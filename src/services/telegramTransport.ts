/**
 * Telegram Bot API 可靠传输层。
 * 中文注释：集中处理超时、429 限流退避、文本分段和无敏感信息的运行状态。
 */

export type TelegramTransportStatus = {
	requests: number;
	successful: number;
	failed: number;
	rateLimited: number;
	lastError: string | null;
	lastSuccessAt: string | null;
	retryAfterAt: string | null;
};

export class TelegramTransportError extends Error {
	constructor(
		message: string,
		public readonly retryAfterMs?: number,
	) {
		super(message);
		this.name = "TelegramTransportError";
	}
}

type TelegramFetch = (
	input: string | URL | Request,
	init?: RequestInit,
) => Promise<Response>;

type TelegramTransportOptions = {
	fetchImpl?: TelegramFetch;
	sleep?: (ms: number) => Promise<void>;
	timeoutMs?: number;
};

const DEFAULT_TIMEOUT_MS = 15_000;
const TELEGRAM_MAX_TEXT_LENGTH = 4_096;

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

function toRetryAfterMs(payload: unknown): number {
	const seconds = Number(
		(payload as { parameters?: { retry_after?: unknown } } | undefined)
			?.parameters?.retry_after,
	);
	return Math.max(
		1_000,
		(Number.isFinite(seconds) && seconds > 0 ? seconds : 1) * 1_000,
	);
}

function toSafeErrorMessage(method: string, status?: number): string {
	return status
		? `Telegram ${method} HTTP ${status}`
		: `Telegram ${method} 请求失败`;
}

function isTelegramSuccessPayload(payload: unknown): boolean {
	return (
		typeof payload === "object" &&
		payload !== null &&
		(payload as { ok?: unknown }).ok === true
	);
}

export function splitTelegramText(
	text: string,
	maxLength = TELEGRAM_MAX_TEXT_LENGTH,
): string[] {
	const source = String(text || "") || "-";
	const limit = Math.max(1, Math.floor(maxLength));
	const chunks: string[] = [];
	let remaining = source;

	while (remaining.length > limit) {
		const newlineIndex = remaining.lastIndexOf("\n", limit - 1);
		const boundary = newlineIndex >= 0 ? newlineIndex + 1 : limit;
		chunks.push(remaining.slice(0, boundary));
		remaining = remaining.slice(boundary);
	}

	chunks.push(remaining);
	return chunks;
}

export class TelegramTransport {
	private readonly fetchImpl: TelegramFetch;
	private readonly sleep: (ms: number) => Promise<void>;
	private readonly timeoutMs: number;
	private status: TelegramTransportStatus = {
		requests: 0,
		successful: 0,
		failed: 0,
		rateLimited: 0,
		lastError: null,
		lastSuccessAt: null,
		retryAfterAt: null,
	};

	constructor(options: TelegramTransportOptions = {}) {
		this.fetchImpl = options.fetchImpl || fetch;
		this.sleep = options.sleep || sleep;
		this.timeoutMs = Math.max(
			1,
			Math.floor(options.timeoutMs || DEFAULT_TIMEOUT_MS),
		);
	}

	getStatus(): TelegramTransportStatus {
		return { ...this.status };
	}

	async sendText(
		token: string,
		chatId: string | number,
		text: string,
	): Promise<{ chunks: number; sent: number }> {
		const chunks = splitTelegramText(text);
		let sent = 0;
		for (const chunk of chunks) {
			await this.request(token, "sendMessage", {
				chat_id: chatId,
				text: chunk,
				disable_web_page_preview: true,
			});
			sent += 1;
		}
		return { chunks: chunks.length, sent };
	}

	async getUpdates<T>(
		token: string,
		body: Record<string, unknown>,
	): Promise<T> {
		const longPollSeconds = Number(body.timeout || 0);
		const requestTimeoutMs =
			Number.isFinite(longPollSeconds) && longPollSeconds > 0
				? Math.max(this.timeoutMs, Math.ceil(longPollSeconds * 1_000) + 5_000)
				: this.timeoutMs;
		return this.request<T>(token, "getUpdates", body, requestTimeoutMs);
	}

	async setMyCommands<T>(
		token: string,
		body: Record<string, unknown>,
	): Promise<T> {
		return this.request<T>(token, "setMyCommands", body);
	}

	private async request<T>(
		token: string,
		method: string,
		body: Record<string, unknown>,
		requestTimeoutMs = this.timeoutMs,
	): Promise<T> {
		let lastRateLimitMs: number | undefined;
		try {
			for (let attempt = 0; attempt < 2; attempt += 1) {
				this.status.requests += 1;
				const controller = new AbortController();
				const timeout = setTimeout(() => controller.abort(), requestTimeoutMs);
				try {
					const response = await this.fetchImpl(
						`https://api.telegram.org/bot${token}/${method}`,
						{
							method: "POST",
							headers: { "content-type": "application/json" },
							body: JSON.stringify(body),
							signal: controller.signal,
						},
					);
					let payload: unknown;
					try {
						payload = await response.json();
					} catch {
						throw new TelegramTransportError(toSafeErrorMessage(method));
					}
					if (response.status === 429) {
						lastRateLimitMs = toRetryAfterMs(payload);
						this.status.rateLimited += 1;
						this.status.retryAfterAt = new Date(
							Date.now() + lastRateLimitMs,
						).toISOString();
						if (attempt === 0) {
							await this.sleep(lastRateLimitMs);
							continue;
						}
						throw new TelegramTransportError(
							toSafeErrorMessage(method, response.status),
							lastRateLimitMs,
						);
					}
					if (!response.ok) {
						throw new TelegramTransportError(
							toSafeErrorMessage(method, response.status),
						);
					}
					if (!isTelegramSuccessPayload(payload)) {
						throw new TelegramTransportError(
							toSafeErrorMessage(method, response.status),
						);
					}
					this.status.successful += 1;
					this.status.lastSuccessAt = new Date().toISOString();
					this.status.lastError = null;
					this.status.retryAfterAt = null;
					return payload as T;
				} finally {
					clearTimeout(timeout);
				}
			}
			throw new TelegramTransportError("Telegram 请求失败", lastRateLimitMs);
		} catch (error) {
			this.status.failed += 1;
			this.status.lastError = toSafeErrorMessage(method);
			if (error instanceof TelegramTransportError) throw error;
			throw new TelegramTransportError(
				toSafeErrorMessage(method),
				lastRateLimitMs,
			);
		}
	}
}

export const telegramTransport = new TelegramTransport();

export function getTelegramTransportStatus(): TelegramTransportStatus {
	return telegramTransport.getStatus();
}
