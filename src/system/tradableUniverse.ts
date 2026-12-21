import {needsDirectoryRecheck,directoryRechecked} from "./instrumentAvailability";
import {
	createExchangeClientForExecutionMode,
} from "../services/exchangeClient";
import { quantEnvironment } from "../quant/environment";
import { isTokenizedStockContractSymbol } from "../services/tokenizedStockContractConfig";
import { createLogger } from "../utils/loggerUtils";

const logger = createLogger({ name: "tradable-universe", level: "info" });

export interface TradableUniverseEntry {
	symbol: string;
	contract: string;
	exchange: "gate" | "okx" | "binance";
	status?: string;
	orderSizeMin?: number;
	orderSizeMax?: number;
	lotSize?: number;
	quantoMultiplier?: number;
	raw: RawContract;
}

type RawContract = Record<string, unknown>;

let cache: {
	ts: number;
	identity: string;
	expiresAt: number;
	entries: TradableUniverseEntry[];
	contracts: Set<string>;
} | null = null;
let inflight: { identity: string; promise: Promise<TradableUniverseEntry[]> } | null = null;

const DEFAULT_TTL_MS = 10 * 60 * 1000;

export async function getTradableUniverse(
	params: { forceRefresh?: boolean } = {},
): Promise<TradableUniverseEntry[]> {
	const now = Date.now();
	const environment = quantEnvironment(), exchange = environment.exchange, identity = environment.id;
	const duration = (value: string | undefined, fallback: number, minimum: number) => {
		const parsed = Number(value);
		return Number.isFinite(parsed) && parsed > 0 ? Math.min(86400000,Math.max(minimum,parsed)) : fallback;
	};
	const ttlMs = duration(process.env.TRADABLE_UNIVERSE_TTL_MS, DEFAULT_TTL_MS, 60000);
	const emptyTtlMs = duration(process.env.TRADABLE_UNIVERSE_EMPTY_TTL_MS, 60000, 10000);

	if (
		!params.forceRefresh && !needsDirectoryRecheck(identity,now) &&
		cache &&
		cache.identity === identity &&
		now >= cache.ts && now < cache.expiresAt && now - cache.ts < (cache.entries.length ? ttlMs : emptyTtlMs)
	) {
		return cache.entries;
	}

	if (inflight?.identity === identity) return inflight.promise;

	const request = { identity, promise: undefined as unknown as Promise<TradableUniverseEntry[]> };
	inflight = request;
	request.promise = (async () => {
		try {
			// Bind the read client to this environment; an order-routing singleton may predate a switch.
			const client = createExchangeClientForExecutionMode(environment.network);
			const contracts = await client.getAllContracts();
			if (!Array.isArray(contracts)) throw new Error("可交易合约返回格式无效");
			const entries = contracts
				.map((item) => normalizeContract(item, exchange))
				.filter((item): item is TradableUniverseEntry => !!item);
			if (quantEnvironment().id !== identity || inflight !== request) return [];
			const ts=Date.now();
			if(entries.length) directoryRechecked(identity,now);
			cache = { ts, expiresAt:ts+(entries.length?ttlMs:emptyTtlMs), identity, entries, contracts: new Set(entries.map(entry => entry.contract)) };
			if (entries.length === 0) {
				logger.warn(
					`可交易合约 universe 为空: exchange=${exchange}, rawCount=${Array.isArray(contracts) ? contracts.length : 0}`,
				);
			} else {
				logger.info(
					`可交易合约 universe 已刷新: exchange=${exchange}, count=${entries.length}`,
				);
			}
			return entries;
		} catch (error) {
			logger.warn(
				`刷新可交易合约 universe 失败，本次可用性未知: ${String(error)}`,
			);
			if (inflight === request && cache?.identity === identity) cache = null;
			return [];
		} finally {
			if (inflight === request) inflight = null;
		}
	})();

	return request.promise;
}

export async function getTradableBaseSymbols(
	params: { forceRefresh?: boolean } = {},
): Promise<string[]> {
	const entries = await getTradableUniverse(params);
	return Array.from(new Set(entries.map((entry) => entry.symbol))).sort();
}

export async function isSymbolInTradableUniverse(
	symbol: string,
): Promise<boolean> {
	const normalized = normalizeBaseSymbol(symbol);
	if (!normalized) return false;
	const symbols = await getTradableBaseSymbols();
	return symbols.includes(normalized);
}

// Gate demo sometimes omits contract_type on equity and energy futures.
// Keep the venue-specific exceptions here, upstream of ranking AND entry checks.
const gateNonCrypto = new Set(["CL","XTI","CRWD","RKLB","SAMSUNG","SKHYNIX","SPCX","TENCENT","TSLAX"]);
export function cryptoContractKind(item:RawContract,exchange:TradableUniverseEntry["exchange"],base:string){
	if(exchange==="gate" && gateNonCrypto.has(base))return false;
	const tags=[item.contract_type,item.assetClass,item.underlyingType,item.instCategory,item.underlying_type];
	return !tags.some(tag=>/(?:stock|equity|equities|commodity|commodities|forex|tradfi|^rwa$)/i.test(String(tag??"")));
}
export function shouldIncludeInScannerUniverse(symbolOrContract: string): boolean {
	return !isTokenizedStockContractSymbol(symbolOrContract);
}

export function getCryptoDirectoryStatus(): "available" | "empty" | "unavailable" {
	const now = Date.now();
	if (!cache || cache.identity !== quantEnvironment().id || now < cache.ts || now >= cache.expiresAt)
		return "unavailable";
	const ttl = cache.entries.length
		? Math.max(60_000, Number(process.env.TRADABLE_UNIVERSE_TTL_MS) || DEFAULT_TTL_MS)
		: Math.max(10_000, Number(process.env.TRADABLE_UNIVERSE_EMPTY_TTL_MS) || 60_000);
	if (now - cache.ts >= ttl) return "unavailable";
	return cache.entries.length ? "available" : "empty";
}

export function isCachedBinanceCryptoContract(contract: string): boolean {
	return cache?.entries[0]?.exchange === "binance" && getCryptoDirectoryStatus() === "available" &&
		cache.contracts.has(contract);
}

export function getCachedTradableBaseSymbols(): string[] {
	return cache && getCryptoDirectoryStatus() === "available"
		? cache.entries.map((entry) => entry.symbol).sort() : [];
}

/** Discovery only: never trigger an additional instrument request for rankings. */
export function getCachedListingTimes(): Map<string, number> {
	const allowed = new Set(getCachedTradableBaseSymbols());
	const result = new Map<string, number>();
	for (const entry of cache?.entries || []) {
		if (!allowed.has(entry.symbol)) continue;
		const ts = Number(entry.raw.listedAt);
		if (Number.isFinite(ts) && ts > 0) result.set(entry.symbol, ts);
	}
	return result;
}

function normalizeContract(
	item: RawContract,
	exchange: "gate" | "okx" | "binance",
): TradableUniverseEntry | null {
	const rawContract = String(
		item?.name || item?.contract || item?.symbol || item?.instId || "",
	)
		.trim()
		.toUpperCase();
	const contract = toInternalContract(rawContract);
	if (!contract || !contract.endsWith("_USDT")) return null;

	if (!cryptoContractKind(item,exchange,normalizeBaseSymbol(contract))) return null;
	if (!isUsdtPerpetual(item, rawContract, exchange)) return null;
	if (!isActiveContract(item, exchange)) return null;

	const orderSizeMin = parsePositiveNumber(
		item?.orderSizeMin ?? item?.order_size_min ?? item?.minSz ?? item?.min_qty,
	);
	const orderSizeMax = parsePositiveNumber(
		item?.orderSizeMax ??
			item?.order_size_max ??
			item?.maxLmtSz ??
			item?.max_qty,
	);
	const lotSize = parsePositiveNumber(
		item?.lotSize ??
			item?.lot_size ??
			item?.lotSz ??
			item?.stepSize ??
			item?.step_size,
	);
	const quantoMultiplier = parsePositiveNumber(
		item?.quantoMultiplier ?? item?.quanto_multiplier ?? item?.ctVal,
	);

	if (orderSizeMin !== undefined && orderSizeMin <= 0) return null;
	if (lotSize !== undefined && lotSize <= 0) return null;

	return {
		symbol: normalizeBaseSymbol(contract),
		contract,
		exchange,
		status: normalizeStatus(item),
		orderSizeMin,
		orderSizeMax,
		lotSize,
		quantoMultiplier,
		raw: item,
	};
}

function toInternalContract(input: string): string {
	if (!input) return "";
	if (input.endsWith("-USDT-SWAP"))
		return `${input.replace("-USDT-SWAP", "")}_USDT`;
	if (input.endsWith("_USDT")) return input;
	if (input.endsWith("-USDT")) return input.replace("-USDT", "_USDT");
	if (input.endsWith("USDT")) return `${input.slice(0, -4)}_USDT`;
	return input.replace(/-/g, "_");
}

function normalizeBaseSymbol(input: string): string {
	return String(input || "")
		.trim()
		.toUpperCase()
		.replace(/[_-]?USDT$/i, "")
		.replace(/[-_]?PERP$/i, "")
		.replace(/[^A-Z0-9]/g, "");
}

function isUsdtPerpetual(
	item: RawContract,
	rawContract: string,
	exchange: "gate" | "okx" | "binance",
): boolean {
	if (exchange === "okx") {
		return (
			String(item.instId || rawContract).endsWith("-USDT-SWAP") &&
			toInternalContract(String(item.instId || rawContract)) === toInternalContract(rawContract) &&
			String(item?.instType || "SWAP").toUpperCase() === "SWAP"
		);
	}
	if (exchange === "binance") {
		const nativeId = rawContract.replace(/_USDT$/, "USDT");
		return (
			/^[A-Z0-9]+USDT$/.test(nativeId) &&
			(item.symbol === undefined || item.symbol === nativeId) &&
			(item.network === undefined || item.network === quantEnvironment().network) &&
			item.quoteAsset === "USDT" && item.marginAsset === "USDT" &&
			item.contractType === "PERPETUAL" && item.status === "TRADING" &&
			String(item.underlyingType).toUpperCase() !== "EQUITY"
		);
	}
	return rawContract.endsWith("_USDT") || rawContract.endsWith("USDT");
}

function isActiveContract(
	item: RawContract,
	exchange: "gate" | "okx" | "binance",
): boolean {
	if (item?.in_delisting === true || item?.inDelisting === true) return false;
	const status = normalizeStatus(item);
	if (!status) return true;

	if (exchange === "okx") return status === "LIVE" || status === "TRADING";
	if (exchange === "binance") return status === "TRADING";

	return ![
		"DELISTING",
		"PRE_DELIVERING",
		"DELIVERED",
		"SUSPENDED",
		"DISABLED",
		"CLOSED",
	].includes(status);
}

function normalizeStatus(item: RawContract): string {
	return String(
		item?.status ||
			item?.state ||
			item?.trade_status ||
			item?.tradeStatus ||
			"",
	)
		.trim()
		.toUpperCase();
}

function parsePositiveNumber(value: unknown): number | undefined {
	const n = Number.parseFloat(String(value ?? ""));
	return Number.isFinite(n) && n > 0 ? n : undefined;
}

export function cachedDirectory(){
 const status=getCryptoDirectoryStatus();
 return {status,identity:quantEnvironment().id,verifiedAt:status==="unavailable"?null:cache!.ts,
  symbols:getCachedTradableBaseSymbols(),listing:[...getCachedListingTimes()]};
}
export async function readTradableDirectory(params:{forceRefresh?:boolean}={}){
 const identity=quantEnvironment().id;
 await getTradableUniverse(params);
 if(identity!==quantEnvironment().id)return {identity,status:"unavailable" as const,verifiedAt:null,symbols:[],listing:[]};
 return cachedDirectory();
}
