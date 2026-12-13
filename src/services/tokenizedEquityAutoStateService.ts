import { createClient } from "../database/runtimeClient";
import { type Client } from "@libsql/client";
import type { TokenizedEquityAutoState } from "../types/instrument";
import { getTokenizedEquityWatchlist } from "./tokenizedEquityDataSyncService";
import { normalizeTokenizedEquitySymbol } from "./xstocksClient";

const dbClient = createClient({
	url: process.env.DATABASE_URL || "file:./.voltagent/trading.db",
});

let storageReady: Promise<void> | null = null;

function encodeJson(value: unknown): string | null {
	if (value === undefined || value === null) return null;
	try {
		return JSON.stringify(value);
	} catch {
		return null;
	}
}

function decodeJson(value: unknown): Record<string, unknown> | undefined {
	if (typeof value !== "string" || !value.trim()) return undefined;
	try {
		const parsed = JSON.parse(value);
		return parsed && typeof parsed === "object" && !Array.isArray(parsed)
			? (parsed as Record<string, unknown>)
			: undefined;
	} catch {
		return undefined;
	}
}

async function ensureAutoStateStorage(
	client: Client = dbClient,
): Promise<void> {
	if (client !== dbClient) {
		await createAutoStateTables(client);
		return;
	}
	if (!storageReady) {
		storageReady = createAutoStateTables(client).catch((error) => {
			storageReady = null;
			throw error;
		});
	}
	await storageReady;
}

async function createAutoStateTables(client: Client): Promise<void> {
	await client.executeMultiple(`
CREATE TABLE IF NOT EXISTS tokenized_equity_auto_states (
  symbol TEXT PRIMARY KEY,
  last_signal_id TEXT,
  last_action TEXT NOT NULL,
  last_reason_code TEXT NOT NULL,
  last_reason TEXT NOT NULL,
  cooldown_until TEXT,
  last_buy_at TEXT,
  last_checked_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  metadata_json TEXT
);

CREATE INDEX IF NOT EXISTS idx_tokenized_auto_states_updated ON tokenized_equity_auto_states(updated_at DESC);
`);
}

function toAutoState(row: Record<string, unknown>): TokenizedEquityAutoState {
	return {
		symbol: normalizeTokenizedEquitySymbol(String(row.symbol || "")),
		lastSignalId: row.last_signal_id ? String(row.last_signal_id) : undefined,
		lastAction: String(row.last_action || "unknown"),
		lastReasonCode: String(row.last_reason_code || "unknown"),
		lastReason: String(row.last_reason || ""),
		cooldownUntil: row.cooldown_until ? String(row.cooldown_until) : undefined,
		lastBuyAt: row.last_buy_at ? String(row.last_buy_at) : undefined,
		lastCheckedAt: String(row.last_checked_at || row.updated_at || ""),
		updatedAt: String(row.updated_at || ""),
		metadata: decodeJson(row.metadata_json),
	};
}

export async function recordTokenizedEquityAutoState(input: {
	symbol: string;
	lastSignalId?: string;
	lastAction: string;
	lastReasonCode: string;
	lastReason: string;
	cooldownUntil?: string;
	lastBuyAt?: string;
	metadata?: Record<string, unknown>;
}): Promise<TokenizedEquityAutoState> {
	await ensureAutoStateStorage();
	const symbol = normalizeTokenizedEquitySymbol(input.symbol);
	if (!symbol) throw new Error("记录代币化股票自动状态需要 symbol");
	const now = new Date().toISOString();
	await dbClient.execute({
		sql: `INSERT INTO tokenized_equity_auto_states
		      (symbol, last_signal_id, last_action, last_reason_code, last_reason, cooldown_until, last_buy_at, last_checked_at, updated_at, metadata_json)
		      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		      ON CONFLICT(symbol) DO UPDATE SET
		        last_signal_id = excluded.last_signal_id,
		        last_action = excluded.last_action,
		        last_reason_code = excluded.last_reason_code,
		        last_reason = excluded.last_reason,
		        cooldown_until = COALESCE(excluded.cooldown_until, tokenized_equity_auto_states.cooldown_until),
		        last_buy_at = COALESCE(excluded.last_buy_at, tokenized_equity_auto_states.last_buy_at),
		        last_checked_at = excluded.last_checked_at,
		        updated_at = excluded.updated_at,
		        metadata_json = excluded.metadata_json`,
		args: [
			symbol,
			input.lastSignalId || null,
			input.lastAction,
			input.lastReasonCode,
			input.lastReason,
			input.cooldownUntil || null,
			input.lastBuyAt || null,
			now,
			now,
			encodeJson(input.metadata),
		],
	});
	const state = await getTokenizedEquityAutoState(symbol);
	if (!state) throw new Error("代币化股票自动状态写入后读取失败");
	return state;
}

export async function getTokenizedEquityAutoState(
	symbol: string,
): Promise<TokenizedEquityAutoState | undefined> {
	await ensureAutoStateStorage();
	const normalized = normalizeTokenizedEquitySymbol(symbol);
	if (!normalized) return undefined;
	const result = await dbClient.execute({
		sql: "SELECT * FROM tokenized_equity_auto_states WHERE symbol = ?",
		args: [normalized],
	});
	const row = result.rows[0] as Record<string, unknown> | undefined;
	return row ? toAutoState(row) : undefined;
}

export async function getTokenizedEquityAutoStates(
	symbols?: string[],
): Promise<TokenizedEquityAutoState[]> {
	await ensureAutoStateStorage();
	const watchlist = symbols?.length
		? symbols
				.map((item) => normalizeTokenizedEquitySymbol(item))
				.filter(Boolean)
		: await getTokenizedEquityWatchlist();
	const unique = Array.from(new Set(watchlist));
	if (unique.length === 0) return [];
	const placeholders = unique.map(() => "?").join(",");
	const result = await dbClient.execute({
		sql: `SELECT * FROM tokenized_equity_auto_states WHERE symbol IN (${placeholders})`,
		args: unique,
	});
	const bySymbol = new Map(
		(result.rows as unknown as Record<string, unknown>[]).map((row) => [
			normalizeTokenizedEquitySymbol(String(row.symbol || "")),
			toAutoState(row),
		]),
	);
	const now = new Date().toISOString();
	return unique.map(
		(symbol) =>
			bySymbol.get(symbol) || {
				symbol,
				lastAction: "never_checked",
				lastReasonCode: "no_state",
				lastReason: "尚未产生自动影子执行记录",
				lastCheckedAt: "",
				updatedAt: now,
			},
	);
}

export const __tokenizedEquityAutoStateTesting = {
	ensureAutoStateStorage,
};
