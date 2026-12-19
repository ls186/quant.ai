import { createLogger } from "../utils/loggerUtils";

type ExchangeName = "gate" | "okx" | "binance";

export type ExchangeEndpointGroup =
	| "ticker"
	| "exchangeInfo"
	| "candles"
	| "orderbook"
	| "funding"
	| "openInterest"
	| "account"
	| "pendingOrders"
	| "trading"
	| "other";

type BucketState = {
	tokens: number;
	updatedAt: number;
	coolingDownUntil: number;
	lastRateLimitAt: number;
};

type BucketConfig = {
	capacity: number;
	refillPerSecond: number;
};

const logger = createLogger({ name: "exchange-rate-limiter", level: "info" });

// 中文注释：配置按官方限额打折，保留安全余量，避免全市场扫描和风控补数据互相抢额度。
const DEFAULT_CONFIG: Record<
	ExchangeName,
	Record<Exclude<ExchangeEndpointGroup, "pendingOrders">, BucketConfig> & Partial<Record<"pendingOrders", BucketConfig>>
> = {
	binance: {
		// Binance USD-M official limits: 2400 weight/min (40/s) + 300 orders/10s (30/s).
		// Keep ample safety headroom while eliminating unnecessary 1.25s/2s artificial client waits.
		ticker: { capacity: 25, refillPerSecond: 3 },
		exchangeInfo: { capacity: 10, refillPerSecond: 1 },
		candles: { capacity: 16, refillPerSecond: 6 },
		orderbook: { capacity: 16, refillPerSecond: 6 },
		funding: { capacity: 10, refillPerSecond: 3 },
		openInterest: { capacity: 10, refillPerSecond: 3 },
		account: { capacity: 12, refillPerSecond: 5 },
		pendingOrders: { capacity: 12, refillPerSecond: 6 },
		trading: { capacity: 10, refillPerSecond: 4 },
		other: { capacity: 15, refillPerSecond: 5 },
	},
	okx: {
		ticker: { capacity: 6, refillPerSecond: 2 },
		exchangeInfo: { capacity: 4, refillPerSecond: 1 },
		candles: { capacity: 6, refillPerSecond: 2 },
		orderbook: { capacity: 6, refillPerSecond: 2 },
		funding: { capacity: 4, refillPerSecond: 1 },
		openInterest: { capacity: 4, refillPerSecond: 1 },
		account: { capacity: 3, refillPerSecond: 1 },
		// OKX order-list & trading endpoints support 60 req/2s officially; keep safe headroom without choking order recovery.
		pendingOrders: { capacity: 12, refillPerSecond: 6 },
		trading: { capacity: 6, refillPerSecond: 3 },
		other: { capacity: 8, refillPerSecond: 3 },
	},
	gate: {
		ticker: { capacity: 20, refillPerSecond: 8 },
		exchangeInfo: { capacity: 15, refillPerSecond: 5 },
		candles: { capacity: 12, refillPerSecond: 4 },
		orderbook: { capacity: 12, refillPerSecond: 4 },
		funding: { capacity: 8, refillPerSecond: 2 },
		openInterest: { capacity: 6, refillPerSecond: 2 },
		account: { capacity: 8, refillPerSecond: 3 },
		pendingOrders: { capacity: 10, refillPerSecond: 4 },
		trading: { capacity: 6, refillPerSecond: 3 },
		other: { capacity: 10, refillPerSecond: 3 },
	},
};

class ExchangeRateLimiter {
	private readonly buckets = new Map<string, BucketState>();
	private readonly queueTail = new Map<string, Promise<void>>();

	async schedule<T>(
		exchange: ExchangeName,
		group: ExchangeEndpointGroup,
		fn: () => Promise<T>,
	): Promise<T> {
		await this.acquire(exchange, group);
		try {
			const result = await fn();
			return result;
		} catch (error) {
			if (isRateLimitError(error)) {
				this.noteRateLimit(exchange, group, error);
			}
			throw error;
		}
	}

	async acquire(
		exchange: ExchangeName,
		group: ExchangeEndpointGroup,
	): Promise<void> {
		const key = this.key(exchange, group);
		const previous = this.queueTail.get(key) || Promise.resolve();
		let release!: () => void;
		const current = new Promise<void>((resolve) => {
			release = resolve;
		});
		const tail = previous.then(() => current);
		this.queueTail.set(key, tail);
		await previous;
		try {
			await this.takeToken(exchange, group);
		} finally {
			release();
			if (this.queueTail.get(key) === tail) {
				this.queueTail.delete(key);
			}
		}
	}

	isCoolingDown(exchange: ExchangeName, group: ExchangeEndpointGroup): boolean {
		const state = this.buckets.get(this.key(exchange, group));
		return !!state && Date.now() < state.coolingDownUntil;
	}

	noteRateLimit(
		exchange: ExchangeName,
		group: ExchangeEndpointGroup,
		error?: unknown,
	): void {
		const key = this.key(exchange, group);
		const state = this.getState(exchange, group);
		const now = Date.now();
		const recent = now - state.lastRateLimitAt < 30_000;
		const cooldownMs = recent ? 60_000 : 15_000;
		state.coolingDownUntil = Math.max(state.coolingDownUntil, now + cooldownMs);
		state.lastRateLimitAt = now;
		logger.warn(
			`交易所接口进入限流冷却: ${exchange}/${group}, cooldown=${cooldownMs}ms, error=${formatError(error)}`,
		);
		this.buckets.set(key, state);
	}

	private async takeToken(
		exchange: ExchangeName,
		group: ExchangeEndpointGroup,
	): Promise<void> {
		const cfg = this.getConfig(exchange, group);
		while (true) {
			const now = Date.now();
			const state = this.getState(exchange, group, now);
			if (now < state.coolingDownUntil) {
				await sleep(Math.min(5000, state.coolingDownUntil - now));
				continue;
			}

			const elapsedSeconds = Math.max(0, (now - state.updatedAt) / 1000);
			state.tokens = Math.min(
				cfg.capacity,
				state.tokens + elapsedSeconds * cfg.refillPerSecond,
			);
			state.updatedAt = now;

			if (state.tokens >= 1) {
				state.tokens -= 1;
				this.buckets.set(this.key(exchange, group), state);
				return;
			}

			this.buckets.set(this.key(exchange, group), state);
			const waitMs = Math.max(
				50,
				Math.ceil(((1 - state.tokens) / cfg.refillPerSecond) * 1000),
			);
			await sleep(waitMs);
		}
	}

	private getState(
		exchange: ExchangeName,
		group: ExchangeEndpointGroup,
		now = Date.now(),
	): BucketState {
		const key = this.key(exchange, group);
		const existing = this.buckets.get(key);
		if (existing) return existing;
		const cfg = this.getConfig(exchange, group);
		const created: BucketState = {
			tokens: cfg.capacity,
			updatedAt: now,
			coolingDownUntil: 0,
			lastRateLimitAt: 0,
		};
		this.buckets.set(key, created);
		return created;
	}

	private getConfig(
		exchange: ExchangeName,
		group: ExchangeEndpointGroup,
	): BucketConfig {
		return DEFAULT_CONFIG[exchange]?.[group] || DEFAULT_CONFIG[exchange].other;
	}

	private key(exchange: ExchangeName, group: ExchangeEndpointGroup): string {
		return `${exchange}:${group}`;
	}
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

function formatError(error: unknown): string {
	if (!error) return "-";
	if (error instanceof Error) return error.message;
	return String(error);
}

function isRateLimitError(error: unknown): boolean {
	const text = error instanceof Error ? error.message : String(error || "");
	return /429|50011|TOO_MANY_REQUESTS|too many requests|rate limit|限流/i.test(
		text,
	);
}

export const exchangeRateLimiter = new ExchangeRateLimiter();

export function getCurrentExchangeForLimiter(): ExchangeName {
	const exchange = String(process.env.EXCHANGE || "gate").toLowerCase();
	if (exchange === "okx") return "okx";
	if (exchange === "binance") return "binance";
	return "gate";
}

export async function scheduleExchangeRequest<T>(
	group: ExchangeEndpointGroup,
	fn: () => Promise<T>,
	exchange: ExchangeName = getCurrentExchangeForLimiter(),
): Promise<T> {
	return exchangeRateLimiter.schedule(exchange, group, fn);
}

export function isExchangeEndpointCoolingDown(
	group: ExchangeEndpointGroup,
	exchange: ExchangeName = getCurrentExchangeForLimiter(),
): boolean {
	return exchangeRateLimiter.isCoolingDown(exchange, group);
}

export function noteExchangeRateLimit(
	group: ExchangeEndpointGroup,
	error?: unknown,
	exchange: ExchangeName = getCurrentExchangeForLimiter(),
): void {
	exchangeRateLimiter.noteRateLimit(exchange, group, error);
}
