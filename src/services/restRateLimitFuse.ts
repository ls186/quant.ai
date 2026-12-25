/**
 * 跨进程持久化 REST 429/418 限频熔断器（借鉴 TalyxTerminal sdk/rest_fuse.py）。
 *
 * 特性：
 * 1. 统一覆盖 Binance / OKX / Gate 三家交易所，按 `${exchange}:${group}` 与 `${exchange}:__public__` 维度记录冷却截止时间。
 * 2. 持久化到 SQLite (`exchange_rest_rate_limit_fuses`)，服务重启或子进程启动时通过 `hydrateRestRateLimitFuses(db)` 恢复活跃冷却窗口，避免重启撞墙触发 418 IP 封禁。
 * 3. 同一冷却周期仅首次宣布（`announcedFirst = true`），防止高并发下日志与告警风暴。
 * 4. 抛出携带二维错误语义（`execution: "not_started"`, `effects: "none"`）的 `RestRateLimitFuseError`，确保上游清晰区分“本地拒发”与“不确定是否成交”。
 */
import type { Client } from "@libsql/client";

export type FuseExchangeName = "binance" | "okx" | "gate";

export interface RestRateLimitFuseRecord {
	scope: string;
	exchange: FuseExchangeName;
	endpointGroup: string;
	retryAt: number;
	reason: string;
	announced: boolean;
	updatedAt: number;
}

export class RestRateLimitFuseError extends Error {
	readonly code = "REST_RATE_LIMIT_FUSE_OPEN";
	readonly execution = "not_started" as const;
	readonly effects = "none" as const;
	readonly scope: string;
	readonly exchange: FuseExchangeName;
	readonly endpointGroup: string;
	readonly retryAt: number;
	readonly reason: string;

	constructor(record: Pick<RestRateLimitFuseRecord, "scope" | "exchange" | "endpointGroup" | "retryAt" | "reason">) {
		const remainSec = Math.max(1, Math.ceil((record.retryAt - Date.now()) / 1000));
		super(
			`${record.exchange}/${record.endpointGroup} 限频熔断已开启（剩余 ${remainSec}s，原因: ${record.reason}），本地快速拒绝避免触发封禁`,
		);
		this.name = "RestRateLimitFuseError";
		this.scope = record.scope;
		this.exchange = record.exchange;
		this.endpointGroup = record.endpointGroup;
		this.retryAt = record.retryAt;
		this.reason = record.reason;
	}

	toContractError() {
		return {
			code: this.code,
			message: this.message,
			execution: this.execution,
			effects: this.effects,
			details: {
				scope: this.scope,
				exchange: this.exchange,
				endpointGroup: this.endpointGroup,
				retryAt: this.retryAt,
				reason: this.reason,
			},
		};
	}
}

export const PUBLIC_FUSE_GROUP = "__public__";

export function buildRestFuseScope(exchange: FuseExchangeName, endpointGroup: string): string {
	return `${exchange}:${endpointGroup}`;
}

const initializedDbs = new WeakSet<object>();

export async function ensureRestRateLimitFuseTable(db: Pick<Client, "execute">): Promise<void> {
	if (initializedDbs.has(db as unknown as object)) return;
	await db.execute(`
		CREATE TABLE IF NOT EXISTS exchange_rest_rate_limit_fuses (
			scope TEXT PRIMARY KEY,
			exchange TEXT NOT NULL,
			endpoint_group TEXT NOT NULL,
			retry_at INTEGER NOT NULL,
			reason TEXT NOT NULL,
			announced INTEGER NOT NULL DEFAULT 1,
			updated_at INTEGER NOT NULL
		)
	`);
	await db.execute(
		"CREATE INDEX IF NOT EXISTS idx_rest_fuses_retry_at ON exchange_rest_rate_limit_fuses(retry_at DESC)",
	);
	initializedDbs.add(db as unknown as object);
}

export class RestRateLimitFuseStore {
	private readonly memory = new Map<string, RestRateLimitFuseRecord>();
	private boundDb: Pick<Client, "execute"> | null = null;
	private pendingPersist: Promise<void> = Promise.resolve();

	bindDatabase(db: Pick<Client, "execute"> | null): void {
		this.boundDb = db;
	}

	/** 从数据库恢复所有尚未过期的限频熔断记录（跨进程/重启保持冷却） */
	async hydrateFromDatabase(db: Pick<Client, "execute">, now = Date.now()): Promise<RestRateLimitFuseRecord[]> {
		this.boundDb = db;
		await ensureRestRateLimitFuseTable(db);
		const res = await db.execute({
			sql: `SELECT scope, exchange, endpoint_group, retry_at, reason, announced, updated_at
			      FROM exchange_rest_rate_limit_fuses
			      WHERE retry_at > ?
			      ORDER BY retry_at DESC`,
			args: [now],
		});
		const loaded: RestRateLimitFuseRecord[] = [];
		for (const row of res.rows as Array<Record<string, unknown>>) {
			const exchangeRaw = String(row.exchange || "").toLowerCase();
			if (exchangeRaw !== "binance" && exchangeRaw !== "okx" && exchangeRaw !== "gate") continue;
			const record: RestRateLimitFuseRecord = {
				scope: String(row.scope),
				exchange: exchangeRaw,
				endpointGroup: String(row.endpoint_group),
				retryAt: Number(row.retry_at),
				reason: String(row.reason || ""),
				announced: Number(row.announced ?? 1) !== 0,
				updatedAt: Number(row.updated_at ?? now),
			};
			const existing = this.memory.get(record.scope);
			if (!existing || record.retryAt > existing.retryAt) {
				this.memory.set(record.scope, record);
			}
			loaded.push(record);
		}
		return loaded;
	}

	/**
	 * 立即在内存开启/延长熔断，并异步持久化到已绑定 SQLite；返回是否为本冷却窗口首次触发。
	 */
	openFuseSync(input: {
		exchange: FuseExchangeName;
		endpointGroup: string;
		retryAt: number;
		reason: string;
		now?: number;
	}): { record: RestRateLimitFuseRecord; announcedFirst: boolean } {
		const now = input.now ?? Date.now();
		const scope = buildRestFuseScope(input.exchange, input.endpointGroup);
		const prev = this.memory.get(scope);
		const wasActive = Boolean(prev && prev.retryAt > now);
		const effectiveRetryAt = wasActive && prev ? Math.max(prev.retryAt, input.retryAt) : input.retryAt;
		const record: RestRateLimitFuseRecord = {
			scope,
			exchange: input.exchange,
			endpointGroup: input.endpointGroup,
			retryAt: effectiveRetryAt,
			reason: input.reason.slice(0, 240),
			announced: true,
			updatedAt: now,
		};
		this.memory.set(scope, record);
		if (this.boundDb) {
			const db = this.boundDb;
			this.pendingPersist = this.pendingPersist
				.then(() => this.persistRecord(db, record))
				.catch(() => {});
		}
		return { record, announcedFirst: !wasActive };
	}

	/** 确定性写入 SQLite（供重启恢复测试或需要等待落盘的场景使用） */
	async openFusePersistent(
		db: Pick<Client, "execute">,
		input: {
			exchange: FuseExchangeName;
			endpointGroup: string;
			retryAt: number;
			reason: string;
			now?: number;
		},
	): Promise<{ record: RestRateLimitFuseRecord; announcedFirst: boolean }> {
		this.boundDb = db;
		const res = this.openFuseSync(input);
		await this.persistRecord(db, res.record);
		return res;
	}

	async flush(): Promise<void> {
		await this.pendingPersist;
	}

	private async persistRecord(db: Pick<Client, "execute">, record: RestRateLimitFuseRecord): Promise<void> {
		await ensureRestRateLimitFuseTable(db);
		await db.execute({
			sql: `INSERT INTO exchange_rest_rate_limit_fuses
			        (scope, exchange, endpoint_group, retry_at, reason, announced, updated_at)
			      VALUES (?, ?, ?, ?, ?, 1, ?)
			      ON CONFLICT(scope) DO UPDATE SET
			        retry_at = MAX(exchange_rest_rate_limit_fuses.retry_at, excluded.retry_at),
			        reason = excluded.reason,
			        announced = 1,
			        updated_at = excluded.updated_at`,
			args: [
				record.scope,
				record.exchange,
				record.endpointGroup,
				record.retryAt,
				record.reason,
				record.updatedAt,
			],
		});
	}

	getActiveFuse(exchange: FuseExchangeName, endpointGroup: string, includePublic: boolean, now = Date.now()): RestRateLimitFuseRecord | null {
		const groupScope = buildRestFuseScope(exchange, endpointGroup);
		const pubScope = buildRestFuseScope(exchange, PUBLIC_FUSE_GROUP);
		const candidates: RestRateLimitFuseRecord[] = [];
		const gRec = this.memory.get(groupScope);
		if (gRec && gRec.retryAt > now) candidates.push(gRec);
		if (includePublic) {
			const pRec = this.memory.get(pubScope);
			if (pRec && pRec.retryAt > now) candidates.push(pRec);
		}
		if (candidates.length === 0) return null;
		candidates.sort((a, b) => b.retryAt - a.retryAt);
		return candidates[0];
	}

	getActiveUntil(exchange: FuseExchangeName, endpointGroup: string, includePublic: boolean, now = Date.now()): number {
		return this.getActiveFuse(exchange, endpointGroup, includePublic, now)?.retryAt ?? 0;
	}

	assertClosed(exchange: FuseExchangeName, endpointGroup: string, includePublic: boolean, now = Date.now()): void {
		const active = this.getActiveFuse(exchange, endpointGroup, includePublic, now);
		if (active) throw new RestRateLimitFuseError(active);
	}

	listInMemoryFuses(options: { activeOnly?: boolean; now?: number } = {}): RestRateLimitFuseRecord[] {
		const now = options.now ?? Date.now();
		const activeOnly = options.activeOnly !== false;
		const out: RestRateLimitFuseRecord[] = [];
		for (const rec of this.memory.values()) {
			if (!activeOnly || rec.retryAt > now) out.push({ ...rec });
		}
		return out.sort((a, b) => b.retryAt - a.retryAt);
	}

	clearMemory(): void {
		this.memory.clear();
	}
}

export async function listPersistedRateLimitFuses(
	db: Pick<Client, "execute">,
	options: { activeOnly?: boolean; now?: number; limit?: number } = {},
): Promise<RestRateLimitFuseRecord[]> {
	const now = options.now ?? Date.now();
	const activeOnly = options.activeOnly === true;
	const limit = Math.max(1, Math.min(100, Math.floor(options.limit ?? 30)));
	const tableExists = await db.execute(
		"SELECT 1 FROM sqlite_master WHERE type='table' AND name='exchange_rest_rate_limit_fuses' LIMIT 1",
	);
	if (tableExists.rows.length === 0) return [];
	const sql = activeOnly
		? `SELECT scope, exchange, endpoint_group, retry_at, reason, announced, updated_at
		   FROM exchange_rest_rate_limit_fuses
		   WHERE retry_at > ?
		   ORDER BY retry_at DESC LIMIT ?`
		: `SELECT scope, exchange, endpoint_group, retry_at, reason, announced, updated_at
		   FROM exchange_rest_rate_limit_fuses
		   ORDER BY retry_at DESC LIMIT ?`;
	const args = activeOnly ? [now, limit] : [limit];
	const res = await db.execute({ sql, args });
	return (res.rows as Array<Record<string, unknown>>).map((row) => ({
		scope: String(row.scope),
		exchange: String(row.exchange) as FuseExchangeName,
		endpointGroup: String(row.endpoint_group),
		retryAt: Number(row.retry_at),
		reason: String(row.reason || ""),
		announced: Number(row.announced ?? 1) !== 0,
		updatedAt: Number(row.updated_at ?? 0),
	}));
}

export const sharedRestRateLimitFuse = new RestRateLimitFuseStore();
