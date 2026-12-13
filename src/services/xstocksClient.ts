import { createClient } from "../database/runtimeClient";
import { type Client } from "@libsql/client";
import type {
	Instrument,
	TokenizedEquityProofOfReserves,
	TokenizedEquityQuote,
	TokenizedEquitySystemStatus,
} from "../types/instrument";
import { createLogger } from "../utils/loggerUtils";
import { getRuntimeString } from "../utils/runtimeConfig";

const logger = createLogger({ name: "xstocks-client", level: "info" });

const DEFAULT_XSTOCKS_API_BASE_URL = "https://api.xstocks.fi/api/v2";
const DEFAULT_PROVIDER = "xstocks";
const DEFAULT_NETWORK = "Solana";
const DEFAULT_XSTOCKS_REQUEST_TIMEOUT_MS = 8_000;

const dbClient = createClient({
	url: process.env.DATABASE_URL || "file:./.voltagent/trading.db",
});

let storageReady: Promise<void> | null = null;

type UnknownRecord = Record<string, unknown>;

type XStocksPage<T> = {
	nodes?: T[];
	page?: {
		currentPage?: number;
		hasNextPage?: boolean;
	};
};

type XStocksAsset = {
	id?: string;
	name?: string;
	symbol?: string;
	underlyingSymbol?: string;
	isTradingHalted?: boolean;
	deployments?: Array<{
		network?: string;
		stablecoins?: Array<{ symbol?: string; currency?: string }>;
	}>;
	[key: string]: unknown;
};

type XStocksMultiplier = {
	currentMultiplier?: number;
	newMultiplier?: number;
	activationDateTime?: number | string;
	reason?: string | null;
	[key: string]: unknown;
};

type XStocksProof = {
	symbol?: string;
	timestamp?: string | null;
	sharesHeld?: string | number | null;
	circulatingSupply?: string | number | null;
	holdings?: unknown[];
	[key: string]: unknown;
};

type XStocksSystemStatus = {
	status?: string;
	tradingHalted?: boolean;
	isTradingHalted?: boolean;
	reason?: string | null;
	[key: string]: unknown;
};

export function normalizeTokenizedEquitySymbol(input: string): string {
	const cleaned = String(input || "")
		.trim()
		.replace(/[/_-]?USD[T]?$/i, "")
		.replace(/[^a-zA-Z0-9]/g, "");
	if (!cleaned) return "";
	const withoutSuffix = cleaned.replace(/x$/i, "");
	return `${withoutSuffix.toUpperCase()}x`;
}

export function getTokenizedEquityInstrumentId(symbol: string): string {
	return `${DEFAULT_PROVIDER}:${normalizeTokenizedEquitySymbol(symbol)}`;
}

function asRecord(value: unknown): UnknownRecord {
	return value && typeof value === "object" && !Array.isArray(value)
		? (value as UnknownRecord)
		: {};
}

function safeNumber(value: unknown, fallback = 0): number {
	const num = Number(value);
	return Number.isFinite(num) ? num : fallback;
}

function optionalNumber(value: unknown): number | undefined {
	const num = Number(value);
	return Number.isFinite(num) ? num : undefined;
}

function normalizeBaseUrl(input: string): string {
	return String(input || DEFAULT_XSTOCKS_API_BASE_URL).replace(/\/+$/, "");
}

function encodeJson(value: unknown): string | null {
	if (value === undefined || value === null) return null;
	try {
		return JSON.stringify(value);
	} catch {
		return null;
	}
}

function parseReserveRatio(proof: XStocksProof): number | undefined {
	const sharesHeld = safeNumber(proof.sharesHeld, Number.NaN);
	const circulatingSupply = safeNumber(proof.circulatingSupply, Number.NaN);
	if (
		!Number.isFinite(sharesHeld) ||
		!Number.isFinite(circulatingSupply) ||
		circulatingSupply <= 0
	) {
		return undefined;
	}
	return sharesHeld / circulatingSupply;
}

export async function getXStocksApiBaseUrl(): Promise<string> {
	return normalizeBaseUrl(
		await getRuntimeString(
			"XSTOCKS_API_BASE_URL",
			process.env.XSTOCKS_API_BASE_URL || DEFAULT_XSTOCKS_API_BASE_URL,
		),
	);
}

export async function ensureXStocksStorage(
	client: Client = dbClient,
): Promise<void> {
	if (client !== dbClient) {
		await createXStocksTables(client);
		return;
	}
	if (!storageReady) {
		storageReady = createXStocksTables(client).catch((error) => {
			storageReady = null;
			throw error;
		});
	}
	await storageReady;
}

async function createXStocksTables(client: Client): Promise<void> {
	await client.executeMultiple(`
CREATE TABLE IF NOT EXISTS instruments (
  id TEXT PRIMARY KEY,
  asset_class TEXT NOT NULL,
  symbol TEXT NOT NULL,
  underlying_symbol TEXT,
  venue TEXT NOT NULL,
  quote_asset TEXT NOT NULL,
  trading_mode TEXT NOT NULL,
  allow_short INTEGER NOT NULL DEFAULT 0,
  max_leverage REAL NOT NULL DEFAULT 1,
  multiplier REAL,
  compliance_status TEXT NOT NULL DEFAULT 'unknown',
  provider TEXT NOT NULL,
  raw_json TEXT,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS tokenized_equity_market_snapshots (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  instrument_id TEXT NOT NULL,
  symbol TEXT NOT NULL,
  provider TEXT NOT NULL,
  quote REAL,
  quote_asset TEXT NOT NULL DEFAULT 'USD',
  multiplier REAL,
  reserves_status TEXT,
  reserves_ratio REAL,
  proof_timestamp TEXT,
  raw_json TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_instruments_asset_class ON instruments(asset_class);
CREATE INDEX IF NOT EXISTS idx_instruments_symbol ON instruments(symbol);
CREATE INDEX IF NOT EXISTS idx_tokenized_snapshots_symbol_created ON tokenized_equity_market_snapshots(symbol, created_at DESC);
`);
}

export class XStocksClient {
	private readonly baseUrl: string;
	private readonly provider: string;
	private readonly network: string;
	private readonly client: Client;

	constructor(options: {
		baseUrl?: string;
		provider?: string;
		network?: string;
		client?: Client;
	} = {}) {
		this.baseUrl = normalizeBaseUrl(options.baseUrl || DEFAULT_XSTOCKS_API_BASE_URL);
		this.provider = options.provider || DEFAULT_PROVIDER;
		this.network = options.network || process.env.XSTOCKS_NETWORK || DEFAULT_NETWORK;
		this.client = options.client || dbClient;
	}

	static async create(options: {
		baseUrl?: string;
		provider?: string;
		network?: string;
		client?: Client;
	} = {}): Promise<XStocksClient> {
		return new XStocksClient({
			...options,
			baseUrl: options.baseUrl || (await getXStocksApiBaseUrl()),
		});
	}

	async listAssets(options: {
		pageSize?: number;
		pageLimit?: number;
		cache?: boolean;
	} = {}): Promise<Instrument[]> {
		const pageSize = Math.min(Math.max(Math.floor(options.pageSize || 100), 1), 100);
		const pageLimit = Math.max(Math.floor(options.pageLimit || 3), 1);
		const assets: XStocksAsset[] = [];
		for (let page = 0; page < pageLimit; page += 1) {
			const response = await this.request<XStocksPage<XStocksAsset>>(
				"/public/assets",
				{ page, pageSize },
			);
			assets.push(...(Array.isArray(response.nodes) ? response.nodes : []));
			if (!response.page?.hasNextPage) break;
		}
		const instruments = assets
			.map((asset) => this.assetToInstrument(asset))
			.filter((instrument) => instrument.symbol);
		if (options.cache !== false) {
			await ensureXStocksStorage(this.client);
			for (const instrument of instruments) await this.cacheInstrument(instrument);
		}
		return instruments;
	}

	async getAsset(symbol: string, cache = true): Promise<Instrument> {
		const normalized = normalizeTokenizedEquitySymbol(symbol);
		const asset = await this.request<XStocksAsset>(
			`/public/assets/${encodeURIComponent(normalized)}`,
		);
		const instrument = this.assetToInstrument(asset);
		if (cache) {
			await ensureXStocksStorage(this.client);
			await this.cacheInstrument(instrument);
		}
		return instrument;
	}

	async getMultiplier(symbol: string): Promise<XStocksMultiplier> {
		const normalized = normalizeTokenizedEquitySymbol(symbol);
		return this.request<XStocksMultiplier>(
			`/public/assets/${encodeURIComponent(normalized)}/multiplier`,
			{ network: this.network },
		);
	}

	async getMultiplierHistory(symbol: string, pageSize = 20): Promise<UnknownRecord[]> {
		const normalized = normalizeTokenizedEquitySymbol(symbol);
		const result = await this.request<XStocksPage<UnknownRecord>>(
			`/public/assets/${encodeURIComponent(normalized)}/multiplier/history`,
			{ network: this.network, page: 0, pageSize },
		);
		return Array.isArray(result.nodes) ? result.nodes : [];
	}

	async getQuote(symbol: string, cache = true): Promise<TokenizedEquityQuote> {
		const normalized = normalizeTokenizedEquitySymbol(symbol);
		const [priceData, multiplier] = await Promise.all([
			this.request<UnknownRecord>(
				`/public/assets/${encodeURIComponent(normalized)}/price-data`,
			),
			this.getMultiplier(normalized).catch((error) => {
				logger.warn(
					`xStocks multiplier 获取失败 ${normalized}: ${
						error instanceof Error ? error.message : String(error)
					}`,
				);
				return {};
			}),
		]);
		const price = safeNumber(priceData.quote, 0);
		const currentMultiplier = safeNumber(
			(multiplier as XStocksMultiplier).currentMultiplier,
			1,
		);
		const quote: TokenizedEquityQuote = {
			symbol: normalized,
			instrumentId: getTokenizedEquityInstrumentId(normalized),
			price,
			quoteAsset: "USD",
			multiplier: currentMultiplier > 0 ? currentMultiplier : 1,
			provider: this.provider,
			venue: this.provider,
			timestamp: new Date().toISOString(),
			raw: {
				priceData,
				multiplier,
				network: this.network,
			},
		};
		if (cache) await this.cacheSnapshot(quote);
		return quote;
	}

	async getProofOfReserves(
		symbol: string,
		cache = true,
	): Promise<TokenizedEquityProofOfReserves> {
		const normalized = normalizeTokenizedEquitySymbol(symbol);
		const raw = await this.request<XStocksProof>(
			`/public/proof-of-reserves/${encodeURIComponent(normalized)}`,
		);
		const proof = this.normalizeProof(normalized, raw);
		if (cache) await this.cacheSnapshot(undefined, proof);
		return proof;
	}

	async getSystemStatus(
		symbol: string,
		cache = true,
	): Promise<TokenizedEquitySystemStatus> {
		const normalized = normalizeTokenizedEquitySymbol(symbol);
		const raw = await this.request<XStocksSystemStatus>(
			`/public/system/status/${encodeURIComponent(normalized)}`,
		);
		const tradingHalted =
			raw.tradingHalted === true || raw.isTradingHalted === true;
		const rawStatus = String(raw.status || "").toLowerCase();
		const status: TokenizedEquitySystemStatus["status"] = tradingHalted
			? "halted"
			: rawStatus.includes("restrict")
				? "restricted"
				: rawStatus.includes("ok") || rawStatus.includes("active")
					? "ok"
					: "unknown";
		const result: TokenizedEquitySystemStatus = {
			symbol: normalized,
			status,
			tradingHalted,
			reason: raw.reason ? String(raw.reason) : undefined,
			timestamp: new Date().toISOString(),
			raw: asRecord(raw),
		};
		if (cache) await this.cacheSnapshot(undefined, undefined, result);
		return result;
	}

	async getCachedInstruments(limit = 200): Promise<Instrument[]> {
		await ensureXStocksStorage(this.client);
		const result = await this.client.execute({
			sql: "SELECT * FROM instruments WHERE asset_class = ? ORDER BY symbol ASC LIMIT ?",
			args: ["tokenized_equity_spot", Math.max(1, Math.min(limit, 500))],
		});
		return result.rows.map((row) => ({
			id: String(row.id),
			assetClass: "tokenized_equity_spot",
			symbol: String(row.symbol),
			underlyingSymbol: row.underlying_symbol
				? String(row.underlying_symbol)
				: undefined,
			venue: String(row.venue || this.provider),
			quoteAsset: String(row.quote_asset || "USD"),
			tradingMode: "spot",
			allowShort: Number(row.allow_short || 0) === 1,
			maxLeverage: safeNumber(row.max_leverage, 1),
			multiplier:
				row.multiplier === null || row.multiplier === undefined
					? undefined
					: safeNumber(row.multiplier, 1),
			complianceStatus: String(row.compliance_status || "unknown") as Instrument["complianceStatus"],
			provider: String(row.provider || this.provider),
			raw: asRecord(row.raw_json ? JSON.parse(String(row.raw_json)) : undefined),
			updatedAt: String(row.updated_at || ""),
		}));
	}

	private async request<T>(
		path: string,
		query?: Record<string, string | number | boolean | undefined>,
	): Promise<T> {
		const url = new URL(`${this.baseUrl}${path}`);
		for (const [key, value] of Object.entries(query || {})) {
			if (value === undefined) continue;
			url.searchParams.set(key, String(value));
		}
		const response = await fetch(url.toString(), {
			headers: { Accept: "application/json" },
			signal: AbortSignal.timeout(DEFAULT_XSTOCKS_REQUEST_TIMEOUT_MS),
		});
		if (!response.ok) {
			throw new Error(`xStocks API ${response.status}: ${await response.text()}`);
		}
		return (await response.json()) as T;
	}

	private assetToInstrument(asset: XStocksAsset): Instrument {
		const symbol = normalizeTokenizedEquitySymbol(String(asset.symbol || ""));
		const stablecoins = (asset.deployments || []).flatMap(
			(deployment) => deployment.stablecoins || [],
		);
		const quoteAsset =
			stablecoins.find((item) => String(item.symbol || "").toUpperCase() === "USDC")
				?.currency ||
			stablecoins[0]?.currency ||
			"USD";
		return {
			id: getTokenizedEquityInstrumentId(symbol),
			assetClass: "tokenized_equity_spot",
			symbol,
			underlyingSymbol: String(asset.underlyingSymbol || "").toUpperCase() || undefined,
			venue: this.provider,
			quoteAsset: String(quoteAsset || "USD").toUpperCase(),
			tradingMode: "spot",
			allowShort: false,
			maxLeverage: 1,
			complianceStatus: asset.isTradingHalted ? "halted" : "tradable",
			provider: this.provider,
			raw: asRecord(asset),
			updatedAt: new Date().toISOString(),
		};
	}

	private normalizeProof(
		symbol: string,
		raw: XStocksProof | null,
	): TokenizedEquityProofOfReserves {
		if (!raw || typeof raw !== "object") {
			return { symbol, status: "missing" };
		}
		const reserveRatio = parseReserveRatio(raw);
		const timestamp =
			typeof raw.timestamp === "string" && raw.timestamp ? raw.timestamp : undefined;
		let status: TokenizedEquityProofOfReserves["status"] = "unknown";
		if (reserveRatio !== undefined) status = reserveRatio >= 1 ? "ok" : "under_reserved";
		if (!timestamp) status = status === "unknown" ? "missing" : status;
		return {
			symbol,
			timestamp,
			sharesHeld: optionalNumber(raw.sharesHeld),
			circulatingSupply: optionalNumber(raw.circulatingSupply),
			reserveRatio,
			status,
			raw: asRecord(raw),
		};
	}

	private async cacheInstrument(instrument: Instrument): Promise<void> {
		await ensureXStocksStorage(this.client);
		await this.client.execute({
			sql: `INSERT INTO instruments
			      (id, asset_class, symbol, underlying_symbol, venue, quote_asset, trading_mode, allow_short, max_leverage, multiplier, compliance_status, provider, raw_json, updated_at)
			      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
			      ON CONFLICT(id) DO UPDATE SET
			        asset_class = excluded.asset_class,
			        symbol = excluded.symbol,
			        underlying_symbol = excluded.underlying_symbol,
			        venue = excluded.venue,
			        quote_asset = excluded.quote_asset,
			        trading_mode = excluded.trading_mode,
			        allow_short = excluded.allow_short,
			        max_leverage = excluded.max_leverage,
			        multiplier = COALESCE(excluded.multiplier, instruments.multiplier),
			        compliance_status = excluded.compliance_status,
			        provider = excluded.provider,
			        raw_json = excluded.raw_json,
			        updated_at = excluded.updated_at`,
			args: [
				instrument.id,
				instrument.assetClass,
				instrument.symbol,
				instrument.underlyingSymbol || null,
				instrument.venue,
				instrument.quoteAsset,
				instrument.tradingMode,
				instrument.allowShort ? 1 : 0,
				instrument.maxLeverage,
				instrument.multiplier ?? null,
				instrument.complianceStatus,
				instrument.provider || this.provider,
				encodeJson(instrument.raw),
				new Date().toISOString(),
			],
		});
	}

	private async cacheSnapshot(
		quote?: TokenizedEquityQuote,
		proof?: TokenizedEquityProofOfReserves,
		systemStatus?: TokenizedEquitySystemStatus,
	): Promise<void> {
		await ensureXStocksStorage(this.client);
		const symbol = quote?.symbol || proof?.symbol || systemStatus?.symbol;
		if (!symbol) return;
		await this.client.execute({
			sql: `INSERT INTO tokenized_equity_market_snapshots
			      (instrument_id, symbol, provider, quote, quote_asset, multiplier, reserves_status, reserves_ratio, proof_timestamp, raw_json, created_at)
			      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			args: [
				getTokenizedEquityInstrumentId(symbol),
				symbol,
				this.provider,
				quote?.price ?? null,
				quote?.quoteAsset || "USD",
				quote?.multiplier ?? null,
				proof?.status ?? null,
				proof?.reserveRatio ?? null,
				proof?.timestamp ?? null,
				encodeJson({
					quote: quote?.raw,
					proof: proof?.raw,
					systemStatus: systemStatus?.raw,
				}),
				new Date().toISOString(),
			],
		});
		if (quote?.multiplier) {
			await this.client.execute({
				sql: "UPDATE instruments SET multiplier = ?, updated_at = ? WHERE id = ?",
				args: [quote.multiplier, new Date().toISOString(), quote.instrumentId],
			});
		}
	}
}
