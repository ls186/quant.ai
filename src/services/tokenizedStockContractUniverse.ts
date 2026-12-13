import { getTradableUniverse } from "../system/tradableUniverse";
import {
	createExchangeClient,
	createExchangeClientForExecutionMode,
	getExchangeType,
} from "./exchangeClient";
import {
	type TokenizedStockContractRef,
	getTokenizedStockContractSettings,
	normalizeTokenizedStockContract,
} from "./tokenizedStockContractConfig";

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

export async function getTokenizedStockContractUniverse(): Promise<TokenizedStockUniverseResult> {
	const settings = await getTokenizedStockContractSettings();
	const exchange = getExchangeType();
	const client = settings.executionMode === "dry_run"
		? createExchangeClient()
		: createExchangeClientForExecutionMode(settings.executionMode);
	const tradableUniverseEntries = await getTradableUniverse().catch(() => []);
	const exchangeContracts =
		tradableUniverseEntries.length > 0
			? []
			: ((await client.getAllContracts()) as
					| TokenizedStockUniverseContract[]
					| undefined);
	const contracts = resolveTokenizedStockContractRawContracts({
		tradableUniverseEntries,
		exchangeContracts: Array.isArray(exchangeContracts) ? exchangeContracts : [],
	});
	return resolveTokenizedStockContractUniverse({
		watchlist: settings.watchlist,
		contracts: Array.isArray(contracts) ? contracts : [],
		exchange,
		getContractInfo: (contract) => client.getContractInfo(contract),
	});
}
