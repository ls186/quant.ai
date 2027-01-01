import { getExchangeCapabilities } from "./exchangeCapabilities";
import type { Client } from "@libsql/client";
import { recordCost, quoteExpiresAt } from "../marketDiscovery/cost";
import { createLogger } from "../utils/loggerUtils";
import {
	PUBLIC_FUSE_GROUP,
	RestRateLimitFuseStore,
	sharedRestRateLimitFuse,
} from "./restRateLimitFuse";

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
	Record<Exclude<ExchangeEndpointGroup, "pendingOrders">, BucketConfig> &
		Partial<Record<"pendingOrders", BucketConfig>>
> = {
	binance: {
		// Binance USD-M official limits: 2400 weight/min (40/s) + 300 orders/10s (30/s).
		// Keep ample safety headroom while eliminating unnecessary 1.25s/2s artificial client waits.
		ticker: { capacity: 25, refillPerSecond: 3 },
		exchangeInfo: { capacity: 10, refillPerSecond: 1 },
		candles: { capacity: 24, refillPerSecond: 12 },
		orderbook: { capacity: 24, refillPerSecond: 10 },
		// fundingRate and fundingInfo share 500 reads per IP per 5 minutes.
		funding: { capacity: 10, refillPerSecond: 1.3 },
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

export function binancePublicGroup(path: string): ExchangeEndpointGroup {
	if (path.endsWith("/fundingRate") || path.endsWith("/fundingInfo"))
		return "funding";
	if (path.endsWith("/exchangeInfo")) return "exchangeInfo";
	if (path.endsWith("/klines")) return "candles";
	if (path.endsWith("/depth")) return "orderbook";
	if (path.endsWith("/openInterest")) return "openInterest";
	if (path.includes("/ticker/") || path.endsWith("/premiumIndex"))
		return "ticker";
	return "other";
}
export function publicWeight(
	path: string,
	params: Record<string, string | number> = {},
) {
	const n = Number(params.limit ?? 500);
	if (path.endsWith("/klines"))
		return n < 100 ? 1 : n < 500 ? 2 : n <= 1000 ? 5 : 10;
	if (path.endsWith("/depth"))
		return n <= 50 ? 2 : n <= 100 ? 5 : n <= 500 ? 10 : 20;
	if (path.endsWith("/ticker/24hr")) return params.symbol ? 1 : 40;
	if (path.endsWith("/ticker/bookTicker")) return params.symbol ? 2 : 5;
	if (path.endsWith("/premiumIndex")) return params.symbol ? 1 : 10;
	return 1;
}
export function retryAt(
	headers: Pick<Headers, "get"> | undefined,
	now: number,
) {
	const ra = headers?.get("retry-after")?.trim();
	const retry = ra
		? /^\d+(?:\.\d+)?$/.test(ra)
			? now + Number(ra) * 1000
			: Date.parse(ra)
		: 0;
	const reset = Number(headers?.get("x-gate-ratelimit-reset-timestamp"));
	return Math.max(
		Number.isFinite(retry) ? retry : 0,
		Number.isFinite(reset) ? reset * (reset > 1e12 ? 1 : 1000) : 0,
	);
}
export class WeightWindow {
	private spent = 0;
	private ledger: { at: number; weight: number }[] = [];
	private waitingWeight = 0;
	private waitingUntil = 0;
	constructor(private readonly max = 1200) {}
	/** A read-only estimate. A waiting foreground request takes priority. */
	spareWeight(now: number): number {
		if (now < this.waitingUntil) return 0;
		let live = this.spent;
		for (const entry of this.ledger) {
			if (entry.at > now - 60_000) break;
			live -= entry.weight;
		}
		// Leave the last quarter of the shared window to normal callers.
		return Math.max(0, Math.floor(this.max * 0.75 - live));
	}

	tryReserveSpare(now: number, weight: number): boolean {
		return Number.isSafeInteger(weight) && weight > 0 &&
			weight <= this.spareWeight(now) && this.reserve(now, weight) === 0;
	}

	reserve(now: number, weight: number) {
		if (!Number.isSafeInteger(weight) || weight <= 0 || weight > this.max)
			throw new RangeError("invalid_weight");
		while (this.ledger.length && this.ledger[0].at <= now - 60000)
			this.spent -= this.ledger.shift()!.weight;
		if (now >= this.waitingUntil) {
			this.waitingWeight = 0;
			this.waitingUntil = 0;
		}
		// Prevent small-weight requests from starving a waiting high-weight request.
		if (
			this.waitingWeight > weight &&
			this.spent + weight + this.waitingWeight > this.max
		) {
			return this.ledger.length
				? Math.max(1, this.ledger[0].at + 60000 - now)
				: 1;
		}
		if (this.spent + weight > this.max) {
			let freed = 0;
			let readyAt = this.ledger[0].at + 60000;
			const needed = this.spent + weight - this.max;
			for (const entry of this.ledger) {
				freed += entry.weight;
				readyAt = entry.at + 60000;
				if (freed >= needed) break;
			}
			const wait = Math.max(1, readyAt - now);
			if (weight >= this.waitingWeight) {
				this.waitingWeight = weight;
				this.waitingUntil = now + Math.min(wait + 5000, 65000);
			}
			return wait;
		}
		if (weight >= this.waitingWeight) {
			this.waitingWeight = 0;
			this.waitingUntil = 0;
		}
		this.spent += weight;
		this.ledger.push({ at: now, weight });
		return 0;
	}
}
const market = (group: ExchangeEndpointGroup) =>
	!["trading", "account", "pendingOrders"].includes(group);
export class ExchangeRateLimiter {
	private readonly publicUntil = new Map<ExchangeName, number>();
	private readonly budget = new WeightWindow();
	private readonly buckets = new Map<string, BucketState>();
	private readonly queueTail = new Map<string, Promise<void>>();
	private readonly fuseStore: RestRateLimitFuseStore;

	constructor(fuseStore: RestRateLimitFuseStore = sharedRestRateLimitFuse) {
		this.fuseStore = fuseStore;
	}

	async hydratePersistedFuses(db: Pick<Client, "execute">, now = Date.now()): Promise<number> {
		const loaded = await this.fuseStore.hydrateFromDatabase(db, now);
		for (const rec of loaded) {
			if (rec.endpointGroup === PUBLIC_FUSE_GROUP) {
				this.publicUntil.set(
					rec.exchange,
					Math.max(this.publicUntil.get(rec.exchange) ?? 0, rec.retryAt),
				);
			} else {
				const group = rec.endpointGroup as ExchangeEndpointGroup;
				const state = this.getState(rec.exchange, group, now);
				state.coolingDownUntil = Math.max(state.coolingDownUntil, rec.retryAt);
				this.buckets.set(this.key(rec.exchange, group), state);
			}
		}
		if (loaded.length > 0) {
			logger.warn(
				{ count: loaded.length, scopes: loaded.map((r) => r.scope) },
				"已从数据库恢复活跃的交易所 REST 限频熔断冷却窗口",
			);
		}
		return loaded.length;
	}

	private publicHeadroom(exchange: ExchangeName, group: ExchangeEndpointGroup) {
		if (!market(group) || this.queueTail.has(this.key(exchange, group)) || this.isCoolingDown(exchange, group)) return;
		const now = Date.now();
		const cfg = this.getConfig(exchange, group);
		const state = this.getState(exchange, group, now);
		const tokens = Math.min(cfg.capacity, state.tokens + (now - state.updatedAt) * cfg.refillPerSecond / 1000);
		const available = Math.floor(tokens) - Math.ceil(cfg.capacity / 4);
		if (available > 0) return { state, tokens, available, now };
	}

	/** Each single-contract funding read costs one unit. The adapter still acquires it exactly once. */
	fundingPrefetchCapacity(exchange: ExchangeName): number {
		const room = this.publicHeadroom(exchange, "funding");
		if (!room) return 0;
		return getExchangeCapabilities(exchange).usesPublicWeightBudget
			? Math.min(room.available, this.budget.spareWeight(room.now))
			: room.available;
	}

	/** Non-queuing public reads only. Never change the normal acquire/schedule path. */
	tryAcquireSparePublic(
		exchange: ExchangeName,
		group: "ticker" | "exchangeInfo" | "funding" | "openInterest" | "candles",
		weight: number,
	): boolean {
		const room = this.publicHeadroom(exchange, group);
		if (!room) return false;
		const { state, tokens, now } = room;
		if (getExchangeCapabilities(exchange).usesPublicWeightBudget && !this.budget.tryReserveSpare(now, weight)) return false;
		state.tokens = tokens - 1;
		state.updatedAt = now;
		return true;
	}

	async schedule<T>(
		exchange: ExchangeName,
		group: ExchangeEndpointGroup,
		fn: () => Promise<T>,
		weight = 1,
	): Promise<T> {
		await this.acquire(exchange, group, weight);
		const began = Date.now();

		try {
			const result = await fn();
			return result;
		} catch (error) {
			if (isRateLimitError(error) && !this.isCoolingDown(exchange, group)) {
				this.noteRateLimit(exchange, group, error);
			}
			throw error;
		} finally {
			recordCost(exchange, group, "request", Date.now() - began);
		}
	}

	async acquire(
		exchange: ExchangeName,
		group: ExchangeEndpointGroup,
		weight = 1,
	): Promise<void> {
		const started = Date.now();
		const initialDeadline = quoteExpiresAt();
		if (
			initialDeadline !== undefined &&
			(started >= initialDeadline || this.isCoolingDown(exchange, group))
		)
			throw Error("quote_budget_expired");
		const key = this.key(exchange, group);
		const previous = this.queueTail.get(key) || Promise.resolve();
		let release!: () => void;
		const current = new Promise<void>((resolve) => {
			release = resolve;
		});
		const tail = previous.then(() => current);
		this.queueTail.set(key, tail);
		try {
			if (initialDeadline !== undefined) {
				const remaining = initialDeadline - Date.now();
				if (remaining <= 0) throw Error("quote_budget_expired");
				let timer: ReturnType<typeof setTimeout> | undefined;
				try {
					await Promise.race([
						previous,
						new Promise<never>((_, reject) => {
							timer = setTimeout(
								() => reject(Error("quote_budget_expired")),
								remaining,
							);
						}),
					]);
				} finally {
					if (timer) clearTimeout(timer);
				}
			} else {
				await previous;
			}
			await this.takeToken(exchange, group, weight);
			recordCost(exchange, group, "limiter_wait", Date.now() - started);
		} finally {
			release();
			if (this.queueTail.get(key) === tail) {
				this.queueTail.delete(key);
			}
		}
	}

	isCoolingDown(exchange: ExchangeName, group: ExchangeEndpointGroup): boolean {
		const now = Date.now();
		const state = this.buckets.get(this.key(exchange, group));
		const persistedUntil = this.fuseStore.getActiveUntil(exchange, group, market(group), now);
		return (
			now <
			Math.max(
				state?.coolingDownUntil ?? 0,
				market(group) ? (this.publicUntil.get(exchange) ?? 0) : 0,
				persistedUntil,
			)
		);
	}

	noteRateLimit(
		exchange: ExchangeName,
		group: ExchangeEndpointGroup,
		error?: unknown,
		headers?: Headers,
	): void {
		const key = this.key(exchange, group);
		const state = this.getState(exchange, group);
		const now = Date.now();
		const recent = now - state.lastRateLimitAt < 30_000;
		const reasonText = formatError(error);
		const cooldownMs = Math.max(
			retryAt(headers, now) - now,
			/HTTP 418/.test(reasonText) ? 120000 : recent ? 60000 : 15000,
		);
		const retryTarget = now + cooldownMs;
		recordCost(exchange, group, "limited");
		if (market(group) || exchange === "binance") {
			this.publicUntil.set(
				exchange,
				Math.max(this.publicUntil.get(exchange) ?? 0, retryTarget),
			);
			this.fuseStore.openFuseSync({
				exchange,
				endpointGroup: PUBLIC_FUSE_GROUP,
				retryAt: retryTarget,
				reason: reasonText,
				now,
			});
		}
		state.coolingDownUntil = Math.max(state.coolingDownUntil, retryTarget);
		state.lastRateLimitAt = now;
		const { announcedFirst } = this.fuseStore.openFuseSync({
			exchange,
			endpointGroup: group,
			retryAt: retryTarget,
			reason: reasonText,
			now,
		});
		if (announcedFirst) {
			logger.warn(
				`交易所接口进入持久化限流熔断: ${exchange}/${group}, cooldown=${cooldownMs}ms, error=${reasonText}`,
			);
		}
		this.buckets.set(key, state);
	}

	private async takeToken(
		exchange: ExchangeName,
		group: ExchangeEndpointGroup,
		weight: number,
	): Promise<void> {
		const cfg = this.getConfig(exchange, group);
		const failFast = String(process.env.REST_RATE_LIMIT_FUSE_FAIL_FAST || "").trim().toLowerCase() === "true";
		while (true) {
			const now = Date.now();
			const state = this.getState(exchange, group, now);
			const deadline = quoteExpiresAt();
			if (
				deadline !== undefined &&
				(now >= deadline || this.isCoolingDown(exchange, group))
			)
				throw Error("quote_budget_expired");
			if (failFast) {
				this.fuseStore.assertClosed(exchange, group, market(group), now);
			}
			const persistedUntil = this.fuseStore.getActiveUntil(exchange, group, market(group), now);
			const until = Math.max(
				state.coolingDownUntil,
				market(group) ? (this.publicUntil.get(exchange) ?? 0) : 0,
				persistedUntil,
			);
			if (now < until) {
				await sleep(Math.min(5000, until - now));
				continue;
			}

			const elapsedSeconds = Math.max(0, (now - state.updatedAt) / 1000);
			state.tokens = Math.min(
				cfg.capacity,
				state.tokens + elapsedSeconds * cfg.refillPerSecond,
			);
			state.updatedAt = now;

			if (state.tokens >= 1) {
				if (exchange === "binance" && market(group)) {
					const wait = this.budget.reserve(now, weight);
					if (wait) {
						if (deadline !== undefined && now + wait >= deadline)
							throw Error("quote_budget_expired");
						await sleep(Math.min(5000, wait));
						continue;
					}
				}
				state.tokens -= 1;
				this.buckets.set(this.key(exchange, group), state);
				return;
			}

			this.buckets.set(this.key(exchange, group), state);
			const waitMs = Math.max(
				50,
				Math.ceil(((1 - state.tokens) / cfg.refillPerSecond) * 1000),
			);
			if (deadline !== undefined && now + waitMs >= deadline)
				throw Error("quote_budget_expired");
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
	weight = 1,
): Promise<T> {
	return exchangeRateLimiter.schedule(exchange, group, fn, weight);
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
	headers?: Headers,
): void {
	exchangeRateLimiter.noteRateLimit(exchange, group, error, headers);
}

export async function hydrateExchangeRateLimitFuses(
	db: Pick<Client, "execute">,
	now = Date.now(),
): Promise<number> {
	return exchangeRateLimiter.hydratePersistedFuses(db, now);
}
