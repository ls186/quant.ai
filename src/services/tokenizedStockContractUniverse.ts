import { getTradableUniverse } from "../system/tradableUniverse";
import {
	type IExchangeClient,
	createExchangeClient,
	createExchangeClientForExecutionMode,
	getExchangeType,
} from "./exchangeClient";
import {
	type TokenizedStockContractExecutionMode,
	type TokenizedStockContractRef,
	getTokenizedStockContractSettings,
	getUsEquitySector,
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
	lastPrice: number | null;
	changePercent24h: number | null;
	quoteVolume24h: number | null;
	orderSizeMin?: number;
	lotSize?: number;
	minNotional?: number;
	tickSize?: number;
	inWatchlist?: boolean;
}

export interface BinanceUsEquityCatalogResult {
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
		if (!isTradingStatus(status)) {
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
	if (!input.getContractInfo) return first;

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
	const num = Number(value);
	return Number.isFinite(num) ? num : null;
}

function registerDiscoveredEquityContracts(
	contracts: TokenizedStockUniverseContract[],
): void {
	const bases = contracts
		.map((raw) => normalizeTokenizedStockContract(getRawContractName(raw)).baseSymbol)
		.filter(Boolean);
	if (bases.length > 0) {
		registerDynamicTokenizedStockBaseSymbols(bases);
	}
}

async function loadExchangeEquityContracts(
	client: Partial<IExchangeClient>,
	exchange: "gate" | "okx" | "binance",
): Promise<TokenizedStockUniverseContract[]> {
	if (exchange === "binance" && typeof client.getTradFiEquityContracts === "function") {
		const tradFi = await client.getTradFiEquityContracts().catch(() => []);
		if (Array.isArray(tradFi) && tradFi.length > 0) {
			registerDiscoveredEquityContracts(tradFi as TokenizedStockUniverseContract[]);
			return tradFi as TokenizedStockUniverseContract[];
		}
	}
	const tradableUniverseEntries = await getTradableUniverse().catch(() => []);
	const exchangeContracts =
		tradableUniverseEntries.length > 0
			? []
			: ((await client.getAllContracts?.().catch(() => [])) as
					| TokenizedStockUniverseContract[]
					| undefined);
	return resolveTokenizedStockContractRawContracts({
		tradableUniverseEntries,
		exchangeContracts: Array.isArray(exchangeContracts) ? exchangeContracts : [],
	});
}

export async function getTokenizedStockContractUniverse(options?: {
	client?: Partial<IExchangeClient>;
	exchange?: "gate" | "okx" | "binance";
}): Promise<TokenizedStockUniverseResult> {
	const settings = await getTokenizedStockContractSettings();
	const exchange = options?.exchange || getExchangeType();
	const client =
		options?.client ||
		(settings.executionMode === "dry_run"
			? createExchangeClient()
			: createExchangeClientForExecutionMode(settings.executionMode));
	const contracts = await loadExchangeEquityContracts(client, exchange);
	return resolveTokenizedStockContractUniverse({
		watchlist: settings.watchlist,
		contracts: Array.isArray(contracts) ? contracts : [],
		exchange,
		getContractInfo: client.getContractInfo
			? (contract) => client.getContractInfo!(contract)
			: undefined,
	});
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
	const cacheKey = `${exchange}:${executionMode}`;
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
		(executionMode === "dry_run"
			? createExchangeClient()
			: createExchangeClientForExecutionMode(executionMode));
	const rawContracts = await loadExchangeEquityContracts(client, exchange);

	const tickerMap = new Map<
		string,
		{ lastPrice: number | null; changePercent24h: number | null; quoteVolume24h: number | null }
	>();
	if (typeof client.getWhitelistRankingTickers === "function") {
		const tickers = await client.getWhitelistRankingTickers(false).catch(() => []);
		for (const row of Array.isArray(tickers) ? tickers : []) {
			const symbol = String(row?.symbol || row?.contract || "").trim().toUpperCase();
			if (!symbol) continue;
			const norm = normalizeTokenizedStockContract(symbol);
			if (!norm.symbol) continue;
			tickerMap.set(norm.symbol, {
				lastPrice: toOptionalFinite(row.lastPrice ?? row.last ?? row.c),
				changePercent24h: toOptionalFinite(row.priceChangePercent ?? row.change_percentage),
				quoteVolume24h: toOptionalFinite(row.quoteVolume ?? row.volume_24h_quote),
			});
		}
	}

	const items: BinanceUsEquityCatalogItem[] = [];
	const seen = new Set<string>();
	for (const raw of rawContracts) {
		const norm = normalizeTokenizedStockContract(getRawContractName(raw));
		if (!norm.symbol || seen.has(norm.symbol)) continue;
		const status = normalizeStatus(raw) || "TRADING";
		if (!isTradingStatus(status)) continue;
		seen.add(norm.symbol);
		const ticker = tickerMap.get(norm.symbol);
		items.push({
			symbol: norm.symbol,
			contract: norm.contract,
			baseSymbol: norm.baseSymbol,
			status,
			contractType: String(raw.contractType || "TRADIFI_PERPETUAL"),
			underlyingType: String(raw.underlyingType || "EQUITY"),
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
		exchange,
		executionMode,
		items,
		presets,
		generatedAt: new Date().toISOString(),
	};
	if (!options?.client) {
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

const LEVERAGED_OR_INVERSE_ETFS = new Set([
	"SOXL",
	"SOXS",
	"TQQQ",
	"SQQQ",
	"SPXL",
	"SPXS",
	"UVXY",
	"SVXY",
	"NVDL",
	"NVDS",
	"TSLL",
	"TSLS",
	"CONL",
	"MSTU",
	"MSTX",
]);

const BLUE_CHIP_AND_ETF_BASES = new Set([
	"SPY",
	"QQQ",
	"NVDA",
	"MSFT",
	"AAPL",
	"AMZN",
	"GOOGL",
	"META",
	"TSLA",
	"AMD",
	"AVGO",
	"NFLX",
	"COIN",
	"MSTR",
	"PLTR",
]);

export async function recommendBinanceUsEquityWatchlist(options: {
	profile?: UsEquityWatchlistRecommendProfile;
	limit?: number;
	minVolume24hUsdt?: number;
	maxSpreadBps?: number;
	client?: Partial<IExchangeClient>;
} = {}): Promise<UsEquityWatchlistRecommendationResult> {
	const rawProfile = String(options.profile || "balanced").toLowerCase();
	const profile: UsEquityWatchlistRecommendProfile =
		rawProfile === "high_liquidity" ||
		rawProfile === "momentum" ||
		rawProfile === "low_vol_etf"
			? rawProfile
			: "balanced";
	const limit = Math.max(3, Math.min(10, Math.round(options.limit ?? 6)));
	const minVol = Math.max(
		0,
		options.minVolume24hUsdt ?? (profile === "high_liquidity" ? 30_000_000 : 10_000_000),
	);
	const maxSpreadBps = Math.max(2, Math.min(50, options.maxSpreadBps ?? 15));

	const settings = await getTokenizedStockContractSettings();
	const client =
		options.client ||
		(settings.executionMode === "dry_run"
			? createExchangeClient()
			: createExchangeClientForExecutionMode(settings.executionMode));
	const catalog = await getBinanceUsEquityCatalog({ client, forceRefresh: true });

	// Filter initial liquid pool
	let pool = catalog.items.filter((item) => {
		const vol = item.quoteVolume24h ?? 0;
		const px = item.lastPrice ?? 0;
		if (!(px > 0)) return false;
		if (profile !== "low_vol_etf" && vol < minVol) return false;
		if (profile === "balanced" && LEVERAGED_OR_INVERSE_ETFS.has(item.baseSymbol)) return false;
		if (profile === "low_vol_etf" && !BLUE_CHIP_AND_ETF_BASES.has(item.baseSymbol)) return false;
		return true;
	});
	// Fallback when testnet / quiet hours have lower 24h volume
	if (pool.length < limit) {
		pool = catalog.items
			.filter((item) => {
				if (profile === "balanced" && LEVERAGED_OR_INVERSE_ETFS.has(item.baseSymbol)) return false;
				return (item.lastPrice ?? 0) > 0 || BLUE_CHIP_AND_ETF_BASES.has(item.baseSymbol);
			})
			.slice(0, 24);
	}

	// Measure live bid-ask spread for top 18 candidates (in parallel batches of 6)
	const probePool = pool.slice(0, 18);
	const spreadMap = new Map<string, number | null>();
	if (typeof client.getOrderBook === "function") {
		for (let i = 0; i < probePool.length; i += 6) {
			await Promise.all(
				probePool.slice(i, i + 6).map(async (item) => {
					try {
						const ob: any = await client.getOrderBook!(item.contract, 5);
						const bid = Number(ob?.bids?.[0]?.p ?? ob?.bids?.[0]?.[0] ?? 0);
						const ask = Number(ob?.asks?.[0]?.p ?? ob?.asks?.[0]?.[0] ?? 0);
						if (bid > 0 && ask >= bid) {
							spreadMap.set(item.symbol, Number((((ask - bid) / ((ask + bid) / 2)) * 10000).toFixed(2)));
						} else {
							spreadMap.set(item.symbol, null);
						}
					} catch {
						spreadMap.set(item.symbol, null);
					}
				}),
			);
		}
	}

	const scored = probePool
		.map((item) => {
			const sector = getUsEquitySector(item.symbol);
			const vol = Math.max(0, item.quoteVolume24h ?? 0);
			const volM = vol / 1e6;
			const absChg = Math.abs(item.changePercent24h ?? 0);
			const spread = spreadMap.get(item.symbol) ?? null;
			const isCore = BLUE_CHIP_AND_ETF_BASES.has(item.baseSymbol);

			let score = 0;
			const volScore = Math.min(45, Math.log10(Math.max(1, volM)) * 16);
			const spreadScore = spread !== null ? Math.max(0, 25 - spread * 1.4) : 10;
			const sweetSpotMove = absChg >= 0.8 && absChg <= 8 ? 18 : absChg > 8 ? 8 : 10;

			if (profile === "high_liquidity") {
				score = volScore * 1.5 + spreadScore * 1.2 + (isCore ? 6 : 0);
			} else if (profile === "momentum") {
				score = volScore * 0.9 + spreadScore * 0.8 + Math.min(35, absChg * 4.5) + (isCore ? 4 : 0);
			} else if (profile === "low_vol_etf") {
				const calmBonus = absChg <= 3.5 ? 24 : Math.max(0, 20 - absChg * 2);
				score = volScore + spreadScore * 1.3 + calmBonus + (sector.id === "broad_etf" ? 12 : 6);
			} else {
				// balanced
				score = volScore + spreadScore + sweetSpotMove + (isCore ? 12 : 0);
			}
			if (spread !== null && spread > maxSpreadBps) {
				score -= 30;
			}

			const reasonParts: string[] = [];
			if (volM >= 1) reasonParts.push(`24h $${volM >= 100 ? volM.toFixed(0) : volM.toFixed(1)}M`);
			if (spread !== null) reasonParts.push(`点差 ${spread.toFixed(1)}bps`);
			if (item.changePercent24h !== null) {
				reasonParts.push(`24h ${item.changePercent24h >= 0 ? "+" : ""}${item.changePercent24h.toFixed(2)}%`);
			}
			return {
				symbol: item.symbol,
				baseSymbol: item.baseSymbol,
				sectorId: sector.id,
				sector: sector.label,
				lastPrice: item.lastPrice,
				quoteVolume24h: item.quoteVolume24h,
				changePercent24h: item.changePercent24h,
				spreadBps: spread,
				score: Number(score.toFixed(2)),
				reason: reasonParts.join(" · ") || sector.label,
			};
		})
		.sort((a, b) => b.score - a.score);

	// Sector diversification: at most 2 symbols per sector for balanced/low_vol_etf
	const maxPerSector = profile === "high_liquidity" ? 3 : 2;
	const sectorCounts = new Map<string, number>();
	const picked: UsEquityWatchlistRecommendationItem[] = [];
	for (const row of scored) {
		if (picked.length >= limit) break;
		const cnt = sectorCounts.get(row.sectorId) || 0;
		if (cnt >= maxPerSector && scored.length > limit) continue;
		sectorCounts.set(row.sectorId, cnt + 1);
		picked.push({
			symbol: row.symbol,
			baseSymbol: row.baseSymbol,
			sector: row.sector,
			lastPrice: row.lastPrice,
			quoteVolume24h: row.quoteVolume24h,
			changePercent24h: row.changePercent24h,
			spreadBps: row.spreadBps,
			score: row.score,
			reason: row.reason,
		});
	}
	if (picked.length < limit) {
		for (const row of scored) {
			if (picked.length >= limit) break;
			if (picked.some((p) => p.symbol === row.symbol)) continue;
			picked.push({
				symbol: row.symbol,
				baseSymbol: row.baseSymbol,
				sector: row.sector,
				lastPrice: row.lastPrice,
				quoteVolume24h: row.quoteVolume24h,
				changePercent24h: row.changePercent24h,
				spreadBps: row.spreadBps,
				score: row.score,
				reason: row.reason,
			});
		}
	}

	const summaryMap: Record<UsEquityWatchlistRecommendProfile, string> = {
		balanced: `均衡精选：剔除杠杆反向ETF，按24h成交额(≥$${(minVol / 1e6).toFixed(0)}M)、实时点差(≤${maxSpreadBps}bps)与跨板块分散自动筛选 Top ${picked.length}`,
		high_liquidity: `流动性优先：按币安实时 24h 成交额与最窄盘口点差筛选 Top ${picked.length} 最活跃美股合约`,
		momentum: `趋势动量优先：在高流动性池内筛选 24h 波幅活跃且点差达标的 Top ${picked.length} 趋势标的`,
		low_vol_etf: `稳健指数与蓝筹：聚焦 SPY/QQQ 宽基与高流动科技龙头，优先低点差与低波动 Top ${picked.length}`,
	};

	return {
		profile,
		watchlist: picked.map((p) => p.symbol).join(","),
		symbols: picked.map((p) => p.symbol),
		items: picked,
		criteriaSummary: summaryMap[profile],
		generatedAt: new Date().toISOString(),
	};
}
