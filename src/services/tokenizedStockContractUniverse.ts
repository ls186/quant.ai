import { quantEnvironment } from "../quant/environment";
import { getTradableUniverse } from "../system/tradableUniverse";
import {
	type IExchangeClient,
	createExchangeClientForExecutionMode,
	getExchangeType,
} from "./exchangeClient";
import {
	type TokenizedStockContractExecutionMode,
	type TokenizedStockContractRef,
	getTokenizedStockContractSettings,
	normalizeTokenizedStockContract,
	registerDynamicTokenizedStockBaseSymbols,
} from "./tokenizedStockContractConfig";

export interface BinanceUsEquityPresetGroup {
	id: string;
	label: string;
	description: string;
	symbols: string[];
}

export const BINANCE_US_EQUITY_PRESETS: BinanceUsEquityPresetGroup[] = [
	{
		id: "tech_leaders",
		label: "科技龙头",
		description: "高流动性美股科技核心标的",
		symbols: [
			"NVDAUSDT",
			"TSLAUSDT",
			"AMZNUSDT",
			"METAUSDT",
			"GOOGLUSDT",
			"AAPLUSDT",
			"MSFTUSDT",
			"AMDUSDT",
			"PLTRUSDT",
			"MUUSDT",
		],
	},
	{
		id: "crypto_proxies",
		label: "加密概念",
		description: "与数字资产高度联动的上市标的",
		symbols: ["COINUSDT", "MSTRUSDT", "HOODUSDT", "CRCLUSDT"],
	},
	{
		id: "index_etfs",
		label: "宽基与ETF",
		description: "美股指数基准与行业 ETF 永续合约",
		symbols: ["SPYUSDT", "QQQUSDT", "SOXLUSDT", "SOXSUSDT", "INTCUSDT"],
	},
];

export interface BinanceUsEquityCatalogItem {
	symbol: string;
	contract: string;
	baseSymbol: string;
	status: string;
	contractType: string;
	underlyingType: string;
	underlyingSubType?: string[];
	listedAt?: number | null;
	listedDays?: number | null;
	lastPrice: number | null;
	changePercent24h: number | null;
	quoteVolume24h: number | null;
	orderSizeMin?: number;
	lotSize?: number;
	minNotional?: number;
	tickSize?: number;
	inWatchlist?: boolean;
}

type DirectoryStatus = "available" | "empty" | "unavailable";

export interface BinanceUsEquityCatalogResult {
	directoryStatus: DirectoryStatus;
	exchange: "gate" | "okx" | "binance";
	executionMode: TokenizedStockContractExecutionMode;
	items: BinanceUsEquityCatalogItem[];
	presets: Array<
		BinanceUsEquityPresetGroup & {
			availableSymbols: string[];
		}
	>;
	generatedAt: string;
}

const CATALOG_CACHE_TTL_MS = 60_000;
const catalogCache = new Map<
	string,
	{ expiresAt: number; data: BinanceUsEquityCatalogResult }
>();

export interface TokenizedStockUniverseContract {
	name?: string;
	contract?: string;
	symbol?: string;
	instId?: string;
	status?: string;
	state?: string;
	orderSizeMin?: number;
	orderSizeMax?: number;
	lotSize?: number;
	[key: string]: unknown;
}

export interface TokenizedStockTradableContract extends TokenizedStockContractRef {
	exchange: "gate" | "okx" | "binance";
	status: string;
	orderSizeMin?: number;
	orderSizeMax?: number;
	lotSize?: number;
	raw: TokenizedStockUniverseContract;
}

export interface TokenizedStockBlockedContract extends TokenizedStockContractRef {
	reasonCode:
		| "not_listed_on_exchange"
		| "exchange_not_trading"
		| "invalid_contract";
	reason: string;
	raw?: TokenizedStockUniverseContract;
}

export interface TokenizedStockUniverseResult {
	directoryStatus?: DirectoryStatus;
	exchange: "gate" | "okx" | "binance";
	tradable: TokenizedStockTradableContract[];
	blocked: TokenizedStockBlockedContract[];
	generatedAt: string;
}

type ContractInfoLoader = (contract: string) => Promise<TokenizedStockUniverseContract | null | undefined>;

export function resolveTokenizedStockContractRawContracts(input: {
	tradableUniverseEntries?: Array<{ raw?: TokenizedStockUniverseContract }>;
	exchangeContracts?: TokenizedStockUniverseContract[];
}): TokenizedStockUniverseContract[] {
	const cachedContracts = (input.tradableUniverseEntries || [])
		.map((entry) => entry.raw)
		.filter(
			(item): item is TokenizedStockUniverseContract =>
				!!item && typeof item === "object",
		);
	if (cachedContracts.length > 0) return cachedContracts;
	return Array.isArray(input.exchangeContracts) ? input.exchangeContracts : [];
}

function normalizeStatus(raw?: TokenizedStockUniverseContract): string {
	return String(raw?.status || raw?.state || "")
		.trim()
		.toUpperCase();
}

function getRawContractName(raw: TokenizedStockUniverseContract): string {
	return String(raw.name || raw.contract || raw.symbol || raw.instId || "");
}

function isTradingStatus(status: string): boolean {
	if (!status) return true;
	return ["TRADING", "LIVE", "OPEN", "ENABLED"].includes(status);
}

function toNumber(value: unknown): number | undefined {
	const num = Number(value);
	return Number.isFinite(num) && num > 0 ? num : undefined;
}

export function filterTokenizedStockContracts(input: {
	watchlist: TokenizedStockContractRef[];
	contracts: TokenizedStockUniverseContract[];
	exchange: "gate" | "okx" | "binance";
}): TokenizedStockUniverseResult {
	const byContract = new Map<string, TokenizedStockUniverseContract>();
	for (const raw of input.contracts || []) {
		const normalized = normalizeTokenizedStockContract(getRawContractName(raw));
		if (!normalized.contract) continue;
		byContract.set(normalized.contract, raw);
	}
	const tradable: TokenizedStockTradableContract[] = [];
	const blocked: TokenizedStockBlockedContract[] = [];
	for (const item of input.watchlist) {
		if (!item.contract) {
			blocked.push({
				...item,
				reasonCode: "invalid_contract",
				reason: "合约符号无效",
			});
			continue;
		}
		const raw = byContract.get(item.contract);
		if (!raw) {
			blocked.push({
				...item,
				reasonCode: "not_listed_on_exchange",
				reason: "交易所合约列表中未找到该美股代币合约",
			});
			continue;
		}
		const status = normalizeStatus(raw);
		if (input.exchange === "binance" ? !verifiedEquity(raw) : !isTradingStatus(status)) {
			blocked.push({
				...item,
				reasonCode: "exchange_not_trading",
				reason: "交易所返回该合约当前不可交易",
				raw,
			});
			continue;
		}
		tradable.push({
			...item,
			exchange: input.exchange,
			status: status || "UNKNOWN",
			orderSizeMin: toNumber(raw.orderSizeMin ?? raw.order_size_min ?? raw.minSz),
			orderSizeMax: toNumber(raw.orderSizeMax ?? raw.order_size_max ?? raw.maxLmtSz),
			lotSize: toNumber(raw.lotSize ?? raw.lot_size ?? raw.lotSz),
			raw,
		});
	}
	return {
		exchange: input.exchange,
		tradable,
		blocked,
		generatedAt: new Date().toISOString(),
	};
}

export async function resolveTokenizedStockContractUniverse(input: {
	watchlist: TokenizedStockContractRef[];
	contracts: TokenizedStockUniverseContract[];
	exchange: "gate" | "okx" | "binance";
	getContractInfo?: ContractInfoLoader;
}): Promise<TokenizedStockUniverseResult> {
	const first = filterTokenizedStockContracts(input);
	if (input.exchange === "binance" || !input.getContractInfo) return first;

	const missing = first.blocked.filter(
		(item) => item.reasonCode === "not_listed_on_exchange",
	);
	if (!missing.length) return first;

	const recovered: TokenizedStockUniverseContract[] = [];
	for (const item of missing) {
		try {
			const info = await input.getContractInfo(item.contract);
			if (!info) continue;
			recovered.push({
				...info,
				name: getRawContractName(info) || item.contract,
			});
		} catch {
			// 中文注释：单合约详情失败时保留原 blocked 结果，避免误放行。
		}
	}
	if (!recovered.length) return first;

	return filterTokenizedStockContracts({
		watchlist: input.watchlist,
		contracts: [...input.contracts, ...recovered],
		exchange: input.exchange,
	});
}

function toOptionalFinite(value: unknown): number | null {
	if (typeof value!=="number" && (typeof value!=="string" || !value.trim())) return null;
	const num = Number(value);
	return Number.isFinite(num) ? num : null;
}

export function verifiedEquity(row: TokenizedStockUniverseContract): boolean {
	if (!row || typeof row.symbol !== "string" || !/^[A-Z0-9]+USDT$/.test(row.symbol)) return false;
	const contract = normalizeTokenizedStockContract(row.symbol).contract;
	return (!row.name || row.name === contract) && (!row.contract || row.contract === contract) &&
		row.contractType === "TRADIFI_PERPETUAL" && row.underlyingType === "EQUITY" &&
		row.quoteAsset === "USDT" && row.marginAsset === "USDT" && row.status === "TRADING" &&
		!row.inDelisting && !row.in_delisting;
}

function networkFor(mode: TokenizedStockContractExecutionMode) {
	return mode === "dry_run" ? quantEnvironment().network : mode;
}

async function loadExchangeEquityContracts(
	client: Partial<IExchangeClient>,
	exchange: "gate" | "okx" | "binance",
	mode: TokenizedStockContractExecutionMode,
): Promise<{ status: DirectoryStatus; contracts: TokenizedStockUniverseContract[] }> {
	if (exchange === "binance") {
		const environment = quantEnvironment();
		const network = networkFor(mode);
		const unavailable = { status: "unavailable" as const, contracts: [] };
		try {
			const rows = await client.getTradFiEquityContracts?.();
			if (!Array.isArray(rows) || quantEnvironment().id !== environment.id) return unavailable;
			const contracts = rows.filter(row => verifiedEquity(row) && row.network === network);
			if (environment.exchange === exchange && network === environment.network) {
				registerDynamicTokenizedStockBaseSymbols(contracts.map(row => row.symbol));
			}
			return { status: contracts.length ? "available" : rows.length ? "unavailable" : "empty", contracts };
		} catch {
			return unavailable;
		}
	}
	const tradableUniverseEntries = await getTradableUniverse().catch(() => []);
	const exchangeContracts =
		tradableUniverseEntries.length > 0
			? []
			: ((await client.getAllContracts?.().catch(() => [])) as
					| TokenizedStockUniverseContract[]
					| undefined);
	const contracts = resolveTokenizedStockContractRawContracts({
		tradableUniverseEntries,
		exchangeContracts: Array.isArray(exchangeContracts) ? exchangeContracts : [],
	});
	return { contracts, status: contracts.length ? "available" : "empty" };
}

export async function getVerifiedBinanceEquityDirectory(
	executionMode: TokenizedStockContractExecutionMode,
): Promise<{ status: DirectoryStatus; symbols: string[] }> {
	if (getExchangeType() !== "binance") return { status: "unavailable", symbols: [] };
	try {
		const client = createExchangeClientForExecutionMode(networkFor(executionMode));
		const { status, contracts } = await loadExchangeEquityContracts(client, "binance", executionMode);
		return { status, symbols: [...new Set(contracts.map(row => String(row.symbol)))].sort() };
	} catch {
		return { status: "unavailable", symbols: [] };
	}
}

export async function getTokenizedStockContractUniverse(options?: {
	client?: Partial<IExchangeClient>;
	exchange?: "gate" | "okx" | "binance";
}): Promise<TokenizedStockUniverseResult> {
	const settings = await getTokenizedStockContractSettings();
	const exchange = options?.exchange || getExchangeType();
	const client =
		options?.client ||
		createExchangeClientForExecutionMode(networkFor(settings.executionMode));
	const { contracts, status } = await loadExchangeEquityContracts(client, exchange, settings.executionMode);
	const result = await resolveTokenizedStockContractUniverse({
		watchlist: settings.watchlist,
		contracts: Array.isArray(contracts) ? contracts : [],
		exchange,
		getContractInfo: client.getContractInfo
			? (contract) => client.getContractInfo!(contract)
			: undefined,
	});
	return { ...result, directoryStatus: status };
}

export async function getBinanceUsEquityCatalog(options?: {
	client?: Partial<IExchangeClient>;
	exchange?: "gate" | "okx" | "binance";
	executionMode?: TokenizedStockContractExecutionMode;
	watchlistSymbols?: string[];
	forceRefresh?: boolean;
}): Promise<BinanceUsEquityCatalogResult> {
	const settings = await getTokenizedStockContractSettings();
	const exchange = options?.exchange || getExchangeType();
	const executionMode = options?.executionMode || settings.executionMode;
	const cacheKey = `${exchange}:${executionMode}:${quantEnvironment().id}`;
	const watchlistSet = new Set(
		(options?.watchlistSymbols || settings.watchlist.map((item) => item.symbol)).map(
			(s) => normalizeTokenizedStockContract(s).symbol,
		),
	);
	const now = Date.now();
	const cached = !options?.client && !options?.forceRefresh ? catalogCache.get(cacheKey) : undefined;
	if (cached && cached.expiresAt > now) {
		return {
			...cached.data,
			items: cached.data.items.map((item) => ({
				...item,
				inWatchlist: watchlistSet.has(item.symbol),
			})),
		};
	}

	const client =
		options?.client ||
		createExchangeClientForExecutionMode(networkFor(executionMode));
	const { contracts: rawContracts, status: directoryStatus } = exchange === "binance"
		? await loadExchangeEquityContracts(client, exchange, executionMode)
		: { contracts: [], status: "unavailable" as const };

	const tickerMap = new Map<
		string,
		{ lastPrice: number | null; changePercent24h: number | null; quoteVolume24h: number | null }
	>();
	if (rawContracts.length && typeof client.getWhitelistRankingTickers === "function") {
		const tickers = await client.getWhitelistRankingTickers(false).catch(() => []);
		for (const row of Array.isArray(tickers) ? tickers : []) {
			const symbol = String(row?.symbol ?? "");
			if (!/^[A-Z0-9]+USDT$/.test(symbol)) continue;
			tickerMap.set(symbol, {
				lastPrice: toOptionalFinite(row.lastPrice ?? row.last ?? row.c),
				changePercent24h: toOptionalFinite(row.priceChangePercent ?? row.change_percentage),
				quoteVolume24h: toOptionalFinite(row.quoteVolume),
			});
		}
	}

	const items: BinanceUsEquityCatalogItem[] = [];
	const seen = new Set<string>();
	for (const raw of rawContracts) {
		const norm = normalizeTokenizedStockContract(getRawContractName(raw));
		if (!norm.symbol || seen.has(norm.symbol)) continue;
		const status = normalizeStatus(raw);
		if (!isTradingStatus(status)) continue;
		seen.add(norm.symbol);
		const ticker = tickerMap.get(norm.symbol);
		const rawListedAt = toOptionalFinite(raw.listedAt ?? raw.onboardDate);
		const listedAt = rawListedAt && rawListedAt > 0 ? Math.floor(rawListedAt) : null;
		const listedDays =
			listedAt !== null ? Math.max(0, Math.floor((now - listedAt) / 86_400_000)) : null;
		const underlyingSubType = Array.isArray(raw.underlyingSubType)
			? raw.underlyingSubType.map((s) => String(s)).filter(Boolean)
			: [];
		items.push({
			symbol: norm.symbol,
			contract: norm.contract,
			baseSymbol: norm.baseSymbol,
			status,
			contractType: String(raw.contractType || ""),
			underlyingType: String(raw.underlyingType || ""),
			underlyingSubType,
			listedAt,
			listedDays,
			lastPrice: ticker?.lastPrice ?? null,
			changePercent24h: ticker?.changePercent24h ?? null,
			quoteVolume24h: ticker?.quoteVolume24h ?? null,
			orderSizeMin: toNumber(raw.orderSizeMin ?? raw.order_size_min ?? raw.minSz),
			lotSize: toNumber(raw.lotSize ?? raw.lot_size ?? raw.lotSz),
			minNotional: toNumber(raw.minNotional ?? raw.min_notional),
			tickSize: toNumber(raw.tickSize ?? raw.order_price_round),
			inWatchlist: watchlistSet.has(norm.symbol),
		});
	}

	items.sort((a, b) => {
		const volDiff = (b.quoteVolume24h ?? -1) - (a.quoteVolume24h ?? -1);
		if (volDiff !== 0) return volDiff;
		return a.symbol.localeCompare(b.symbol);
	});

	const availableSet = new Set(items.map((item) => item.symbol));
	const presets = BINANCE_US_EQUITY_PRESETS.map((group) => ({
		...group,
		availableSymbols: group.symbols.filter((sym) => availableSet.has(sym)),
	}));

	const result: BinanceUsEquityCatalogResult = {
		directoryStatus,
		exchange,
		executionMode,
		items,
		presets,
		generatedAt: new Date().toISOString(),
	};
	if (!options?.client && directoryStatus === "unavailable") catalogCache.delete(cacheKey);
	if (!options?.client && directoryStatus !== "unavailable") {
		catalogCache.set(cacheKey, {
			expiresAt: now + CATALOG_CACHE_TTL_MS,
			data: result,
		});
	}
	return result;
}

export type UsEquityWatchlistRecommendProfile =
	| "balanced"
	| "high_liquidity"
	| "momentum"
	| "low_vol_etf";

export interface UsEquityWatchlistRecommendationItem {
	symbol: string;
	baseSymbol: string;
	sector: string;
	lastPrice: number | null;
	quoteVolume24h: number | null;
	changePercent24h: number | null;
	spreadBps: number | null;
	score: number;
	reason: string;
}

export interface UsEquityWatchlistRecommendationResult {
	profile: UsEquityWatchlistRecommendProfile;
	watchlist: string;
	symbols: string[];
	items: UsEquityWatchlistRecommendationItem[];
	criteriaSummary: string;
	generatedAt: string;
}

export async function recommendBinanceUsEquityWatchlist(options: {
	profile?: UsEquityWatchlistRecommendProfile;
	limit?: number;
	minVolume24hUsdt?: number;
	maxSpreadBps?: number;
	maxPerSector?: number;
	excludeLeveragedInverse?: boolean;
	equityObserveScope?: "selected"|"catalog";
	client?: Partial<IExchangeClient>;
} = {}): Promise<UsEquityWatchlistRecommendationResult> {
	const {observeEquities}=await import("../marketDiscovery/equityAdapter");
	return observeEquities(options);
}
