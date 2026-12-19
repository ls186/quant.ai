import { createClient } from "../database/runtimeClient";
import { type Client } from "@libsql/client";
import type { TokenizedEquityReferencePrice } from "../types/instrument";
import { createLogger } from "../utils/loggerUtils";
import { getRuntimeNumber, getRuntimeString } from "../utils/runtimeConfig";

const logger = createLogger({ name: "stock-reference-price", level: "info" });

const DEFAULT_REFERENCE_PROVIDER = "stooq";
const DEFAULT_STOOQ_QUOTE_BASE_URL = "https://stooq.com/q/l/";
const DEFAULT_REFERENCE_MAX_AGE_MINUTES = 30;
const DEFAULT_STOOQ_REQUEST_TIMEOUT_MS = 6_000;

const dbClient = createClient({
	url: process.env.DATABASE_URL || "file:./.voltagent/trading.db",
});

let storageReady: Promise<void> | null = null;

type UnknownRecord = Record<string, unknown>;

export interface StockReferencePriceProvider {
	name: string;
	getReferencePrice(
		underlyingSymbol: string,
		options?: { maxAgeMinutes?: number },
	): Promise<TokenizedEquityReferencePrice>;
}

function safeNumber(value: unknown, fallback = 0): number {
	const num = Number(value);
	return Number.isFinite(num) ? num : fallback;
}

function asRecord(value: unknown): UnknownRecord {
	return value && typeof value === "object" && !Array.isArray(value)
		? (value as UnknownRecord)
		: {};
}

function encodeJson(value: unknown): string | null {
	if (value === undefined || value === null) return null;
	try {
		return JSON.stringify(value);
	} catch {
		return null;
	}
}

const LEGACY_XSTOCKS_UNDERLYING_ALIASES: Readonly<Record<string, string>> = {
	SPAX: "SPY",
	NVDX: "NVDA",
	TSLX: "TSLA",
	MSTRX: "MSTR",
	QQQX: "QQQ",
	APPLX: "AAPL",
	AAPLX: "AAPL",
	NVDAX: "NVDA",
	TSLAX: "TSLA",
	AMZNX: "AMZN",
	GOOGLX: "GOOGL",
	METAX: "META",
	MSFTX: "MSFT",
	COINX: "COIN",
	PLTRX: "PLTR",
	HOODX: "HOOD",
};

export function normalizeUnderlyingSymbol(input: string): string {
	const cleaned = String(input || "")
		.trim()
		.replace(/[/_]/g, ".")
		.replace(/[^a-zA-Z0-9.-]/g, "")
		.toUpperCase();
	if (!cleaned) return "";
	if (LEGACY_XSTOCKS_UNDERLYING_ALIASES[cleaned]) {
		return LEGACY_XSTOCKS_UNDERLYING_ALIASES[cleaned];
	}
	return cleaned;
}

function splitCsvLine(line: string): string[] {
	const cells: string[] = [];
	let current = "";
	let quoted = false;
	for (let index = 0; index < line.length; index += 1) {
		const char = line[index];
		if (char === '"') {
			if (quoted && line[index + 1] === '"') {
				current += '"';
				index += 1;
			} else {
				quoted = !quoted;
			}
			continue;
		}
		if (char === "," && !quoted) {
			cells.push(current);
			current = "";
			continue;
		}
		current += char;
	}
	cells.push(current);
	return cells.map((cell) => cell.trim());
}

function parseStooqCsv(
	text: string,
	underlyingSymbol: string,
	maxAgeMinutes: number,
): TokenizedEquityReferencePrice {
	const lines = String(text || "")
		.trim()
		.split(/\r?\n/)
		.filter(Boolean);
	if (lines.length < 2) {
		throw new Error("Stooq 返回为空");
	}
	const headers = splitCsvLine(lines[0]).map((item) => item.toLowerCase());
	const values = splitCsvLine(lines[1]);
	const row = new Map<string, string>();
	headers.forEach((header, index) => row.set(header, values[index] || ""));
	const close = safeNumber(row.get("close"), Number.NaN);
	const open = safeNumber(row.get("open"), Number.NaN);
	const price = Number.isFinite(close) ? close : open;
	if (!Number.isFinite(price) || price <= 0) {
		throw new Error("Stooq 参考价无效");
	}
	const date = row.get("date") || "";
	const time = row.get("time") || "";
	const parsedTime = Date.parse(`${date}T${time || "00:00:00"}Z`);
	const timestamp = Number.isFinite(parsedTime)
		? new Date(parsedTime).toISOString()
		: new Date().toISOString();
	const ageMinutes = Math.max(0, (Date.now() - Date.parse(timestamp)) / 60_000);
	return {
		underlyingSymbol,
		price,
		currency: "USD",
		provider: "stooq",
		marketSession: "delayed",
		stale: ageMinutes > maxAgeMinutes,
		timestamp,
		ageMinutes,
		raw: Object.fromEntries(row.entries()),
	};
}

function toStooqTicker(underlyingSymbol: string): string {
	const symbol = normalizeUnderlyingSymbol(underlyingSymbol).toLowerCase();
	if (symbol.endsWith(".us")) return symbol;
	return symbol.includes(".") ? `${symbol.replace(/\./g, "-")}.us` : `${symbol}.us`;
}

class StooqReferencePriceProvider implements StockReferencePriceProvider {
	name = "stooq";

	async getReferencePrice(
		underlyingSymbol: string,
		options: { maxAgeMinutes?: number } = {},
	): Promise<TokenizedEquityReferencePrice> {
		const symbol = normalizeUnderlyingSymbol(underlyingSymbol);
		if (!symbol) throw new Error("缺少底层股票符号");
		const maxAgeMinutes = Math.max(
			1,
			Number(options.maxAgeMinutes || DEFAULT_REFERENCE_MAX_AGE_MINUTES),
		);
		const baseUrl = String(
			await getRuntimeString(
				"STOOQ_QUOTE_BASE_URL",
				process.env.STOOQ_QUOTE_BASE_URL || DEFAULT_STOOQ_QUOTE_BASE_URL,
			),
		);
		const url = new URL(baseUrl);
		url.searchParams.set("s", toStooqTicker(symbol));
		url.searchParams.set("f", "sd2t2ohlcv");
		url.searchParams.set("h", "");
		url.searchParams.set("e", "csv");
		const response = await fetch(url.toString(), {
			headers: { Accept: "text/csv,*/*" },
			signal: AbortSignal.timeout(DEFAULT_STOOQ_REQUEST_TIMEOUT_MS),
		});
		if (!response.ok) {
			throw new Error(`Stooq ${response.status}: ${await response.text()}`);
		}
		const reference = parseStooqCsv(
			await response.text(),
			symbol,
			maxAgeMinutes,
		);
		await cacheStockReferencePrice(reference);
		return reference;
	}
}

class UnsupportedReferencePriceProvider implements StockReferencePriceProvider {
	constructor(readonly name: string) {}

	async getReferencePrice(): Promise<TokenizedEquityReferencePrice> {
		throw new Error(`参考价 provider ${this.name} 尚未接入，请先使用 stooq`);
	}
}

export async function getReferenceMaxAgeMinutes(): Promise<number> {
	return Math.max(
		1,
		await getRuntimeNumber(
			"TOKENIZED_EQUITY_REFERENCE_MAX_AGE_MINUTES",
			Number.parseFloat(
				process.env.TOKENIZED_EQUITY_REFERENCE_MAX_AGE_MINUTES || "30",
			) || 30,
		),
	);
}

export async function getReferenceProviderName(): Promise<string> {
	return String(
		await getRuntimeString(
			"TOKENIZED_EQUITY_REFERENCE_PROVIDER",
			process.env.TOKENIZED_EQUITY_REFERENCE_PROVIDER ||
				DEFAULT_REFERENCE_PROVIDER,
		),
	).toLowerCase();
}

export async function createStockReferencePriceProvider(
	name?: string,
): Promise<StockReferencePriceProvider> {
	const provider = String(
		name || (await getReferenceProviderName()),
	).toLowerCase();
	if (provider === "stooq") return new StooqReferencePriceProvider();
	return new UnsupportedReferencePriceProvider(provider);
}

export async function ensureStockReferenceStorage(
	client: Client = dbClient,
): Promise<void> {
	if (client !== dbClient) {
		await createStockReferenceTables(client);
		return;
	}
	if (!storageReady) {
		storageReady = createStockReferenceTables(client).catch((error) => {
			storageReady = null;
			throw error;
		});
	}
	await storageReady;
}

async function createStockReferenceTables(client: Client): Promise<void> {
	await client.executeMultiple(`
CREATE TABLE IF NOT EXISTS tokenized_equity_reference_snapshots (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  underlying_symbol TEXT NOT NULL,
  price REAL NOT NULL,
  currency TEXT NOT NULL DEFAULT 'USD',
  provider TEXT NOT NULL,
  market_session TEXT NOT NULL DEFAULT 'unknown',
  stale INTEGER NOT NULL DEFAULT 0,
  raw_json TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_tokenized_reference_symbol_created ON tokenized_equity_reference_snapshots(underlying_symbol, created_at DESC);
`);
}

export async function cacheStockReferencePrice(
	reference: TokenizedEquityReferencePrice,
	client: Client = dbClient,
): Promise<void> {
	await ensureStockReferenceStorage(client);
	await client.execute({
		sql: `INSERT INTO tokenized_equity_reference_snapshots
		      (underlying_symbol, price, currency, provider, market_session, stale, raw_json, created_at)
		      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
		args: [
			normalizeUnderlyingSymbol(reference.underlyingSymbol),
			reference.price,
			reference.currency || "USD",
			reference.provider,
			reference.marketSession || "unknown",
			reference.stale ? 1 : 0,
			encodeJson(reference.raw),
			reference.timestamp || new Date().toISOString(),
		],
	});
}

export async function getCachedStockReferencePrice(
	underlyingSymbol: string,
	client: Client = dbClient,
): Promise<TokenizedEquityReferencePrice | undefined> {
	await ensureStockReferenceStorage(client);
	const symbol = normalizeUnderlyingSymbol(underlyingSymbol);
	if (!symbol) return undefined;
	const result = await client.execute({
		sql: `SELECT * FROM tokenized_equity_reference_snapshots
		      WHERE underlying_symbol = ?
		      ORDER BY created_at DESC, id DESC
		      LIMIT 1`,
		args: [symbol],
	});
	const row = result.rows[0];
	if (!row) return undefined;
	const timestamp = String(row.created_at || new Date().toISOString());
	const ageMinutes = Math.max(0, (Date.now() - Date.parse(timestamp)) / 60_000);
	const maxAgeMinutes = await getReferenceMaxAgeMinutes();
	return {
		underlyingSymbol: String(row.underlying_symbol || symbol),
		price: safeNumber(row.price, 0),
		currency: String(row.currency || "USD"),
		provider: String(row.provider || "unknown"),
		marketSession: String(
			row.market_session || "unknown",
		) as TokenizedEquityReferencePrice["marketSession"],
		stale: Number(row.stale || 0) === 1 || ageMinutes > maxAgeMinutes,
		timestamp,
		ageMinutes,
		raw: asRecord(row.raw_json ? JSON.parse(String(row.raw_json)) : undefined),
	};
}

export async function getStockReferencePrice(
	underlyingSymbol: string,
	options: {
		allowCached?: boolean;
		maxAgeMinutes?: number;
		provider?: string;
	} = {},
): Promise<TokenizedEquityReferencePrice> {
	const provider = await createStockReferencePriceProvider(options.provider);
	try {
		return await provider.getReferencePrice(underlyingSymbol, {
			maxAgeMinutes:
				options.maxAgeMinutes || (await getReferenceMaxAgeMinutes()),
		});
	} catch (error) {
		if (options.allowCached !== false) {
			const cached = await getCachedStockReferencePrice(underlyingSymbol);
			if (cached) {
				logger.warn(
					`参考价获取失败，使用缓存 ${underlyingSymbol}: ${
						error instanceof Error ? error.message : String(error)
					}`,
				);
				return cached;
			}
		}
		throw error;
	}
}

export const __stockReferenceTesting = {
	parseStooqCsv,
	toStooqTicker,
};
