import {limits,supplyStatus} from "./equitySupply";
import {MAX_EXCHANGE_CLOCK_SKEW_MS} from "./quality";
import {getTokenizedStockContractSettings} from "../services/tokenizedStockContractConfig";
import {withConsumer} from "./cost";
import { isTokenizedStockModuleEnabled } from "../config/tokenizedStockModule";
import { quantEnvironment } from "../quant/environment";
import { readPolicy, policyBlock } from "../system/instrumentPolicy";
import {
	US_EQUITY_SECTOR_MAP,
	type TokenizedStockContractExecutionMode,
} from "../services/tokenizedStockContractConfig";
import {
	getBinanceUsEquityCatalog,
	type BinanceUsEquityCatalogItem,
} from "../services/tokenizedStockContractUniverse";
import {
	type IExchangeClient,
	createExchangeClientForExecutionMode,
} from "../services/exchangeClient";
import {
	preferences,
	type Recommendation,
	type EquityPreferences,
} from "./equityPreferences";
const LEVERAGED_OR_INVERSE_ETFS = new Set([
	"KORU",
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

// Product review covers core US equities/ETFs; newly listed Binance TRADIFI_PERPETUAL/EQUITY contracts
// with verified onboardDate >= MIN_DYNAMIC_LISTED_DAYS are dynamically admitted via objective quality gates.
const REVIEWED_STANDARD = new Set(
	"NVDA AMD MU INTC TSM AVGO ARM COIN MSTR HOOD CRCL RIOT MARA IBIT AAPL MSFT AMZN META GOOGL GOOG TSLA NFLX PLTR SPY QQQ IWM DIA EWJ".split(
		" ",
	),
);
const MIN_DYNAMIC_LISTED_DAYS = 30;
const asset = "tokenized_equity_derivative";
const PROBE_LIMIT = 18;
const QUOTE_TTL = 30000;
type Policy = Awaited<ReturnType<typeof readPolicy>>;
type Options = Record<string, unknown> & { client?: Partial<IExchangeClient> };
type Row = BinanceUsEquityCatalogItem & {
	access: string;
	sector: string;
	sectorId: string;
	discoveryTier: "reviewed" | "dynamic_verified" | "cooling" | "unclassified";
	spreadBps: number | null;
	depthUsdt: number | null;
	quoteTime: number | null;
	excluded: string | null;
	score: number;
	reason: string;
};
const supported = () =>
	isTokenizedStockModuleEnabled() && quantEnvironment().exchange === "binance";
function isLeveragedOrInverseName(base: string, subTypes?: string[]): boolean {
	if (LEVERAGED_OR_INVERSE_ETFS.has(base)) return true;
	const sub = (subTypes || []).join(" ").toUpperCase();
	if (sub.includes("LEVERAGE") || sub.includes("INVERSE")) return true;
	return /(?:2X|3X|BULL|BEAR|SHORT|INV)$/.test(base);
}
function score(row: Row, profile: Recommendation["profile"]) {
	const vol = Math.min(
		45,
		Math.log10(Math.max(1, row.quoteVolume24h! / 1e6)) * 16,
	);
	const spread = Math.max(0, 25 - row.spreadBps! * 1.4);
	const depthBonus =
		row.depthUsdt !== null && row.depthUsdt > 0
			? Math.min(8, Math.log10(Math.max(1, row.depthUsdt / 10_000)) * 4)
			: 0;
	const listedDays = row.listedDays ?? null;
	const maturityBonus =
		listedDays !== null && listedDays >= 90 ? 3 : listedDays !== null && listedDays >= 30 ? 1 : 0;
	const move = Math.abs(row.changePercent24h ?? 0);
	const core = BLUE_CHIP_AND_ETF_BASES.has(row.baseSymbol);
	if (profile === "high_liquidity")
		return vol * 1.5 + spread * 1.2 + depthBonus + (core ? 6 : 0);
	if (profile === "momentum")
		return vol * 0.9 + spread * 0.8 + depthBonus + Math.min(35, move * 4.5) + (core ? 4 : 0);
	if (profile === "low_vol_etf")
		return (
			vol +
			spread * 1.3 +
			depthBonus * 0.5 +
			(move <= 3.5 ? 24 : Math.max(0, 20 - move * 2)) +
			(row.sectorId === "broad_etf" ? 12 : 6)
		);
	return (
		vol +
		spread +
		depthBonus +
		maturityBonus +
		(move >= 0.8 && move <= 8 ? 18 : move > 8 ? 8 : 10) +
		(core ? 12 : 0)
	);
}

async function compute(
	p: Policy,
	config: EquityPreferences,
	injected?: Partial<IExchangeClient>,
) {
	const executionMode = p.scope
		.split(":")
		.at(-1) as TokenizedStockContractExecutionMode;
	const source =
		executionMode === "dry_run" ? quantEnvironment().network : executionMode;
	const client = injected ?? createExchangeClientForExecutionMode(source);
	const catalog = await getBinanceUsEquityCatalog({
		client,
		executionMode,
		exchange: "binance",
		forceRefresh: true,
	});
	const selected = new Set([...p.allowedSymbols, ...p.observedSymbols]);
	const r = config.recommendation;
	const rows: Row[] = catalog.items
		.filter(
			(i) =>
				config.equityObserveScope === "catalog" || selected.has(i.baseSymbol),
		)
		.map((item) => {
			const base = item.baseSymbol;
			const sector = US_EQUITY_SECTOR_MAP[base];
			const leveraged = isLeveragedOrInverseName(base, item.underlyingSubType);
			const access = policyBlock(p, base) ?? "listed";
			const isReviewed = REVIEWED_STANDARD.has(base);
			const hasVerifiedOnboard =
				item.listedDays !== null &&
				item.listedDays !== undefined &&
				String(item.contractType || "").toUpperCase() === "TRADIFI_PERPETUAL" &&
				String(item.underlyingType || "").toUpperCase() === "EQUITY";
			const isDynamicMature = hasVerifiedOnboard && item.listedDays! >= MIN_DYNAMIC_LISTED_DAYS;
			const isNewlyListedCooling = hasVerifiedOnboard && item.listedDays! < MIN_DYNAMIC_LISTED_DAYS;
			const discoveryTier: Row["discoveryTier"] = isReviewed
				? "reviewed"
				: isDynamicMature
					? "dynamic_verified"
					: isNewlyListedCooling
						? "cooling"
						: "unclassified";
			const excluded =
				access === "explicit_deny"
					? "explicit_deny"
					: leveraged && r.excludeLeveragedInverse
						? "leveraged_inverse"
						: !leveraged && isNewlyListedCooling && !isReviewed
							? "newly_listed_cooling"
							: !leveraged && !isReviewed && !isDynamicMature
								? "unclassified"
								: r.profile === "low_vol_etf" &&
										!BLUE_CHIP_AND_ETF_BASES.has(base)
									? "outside_profile"
									: !(item.lastPrice! > 0)
										? "missing_price"
										: item.quoteVolume24h === null || item.quoteVolume24h < 0
											? "missing_turnover"
											: item.quoteVolume24h < r.minVolume24hUsdt
												? "insufficient_turnover"
												: null;
			return {
				...item,
				access,
				sector: sector?.label ?? (item.underlyingSubType?.[0] || "未知行业"),
				sectorId: sector?.id ?? `dynamic_${base.toLowerCase()}`,
				discoveryTier,
				excluded,
				spreadBps: null,
				depthUsdt: null,
				quoteTime: null,
				score: 0,
				reason: "",
			};
		});
	const pool = rows
		.filter((i) => !i.excluded)
		.sort((a, b) => (b.quoteVolume24h ?? -1) - (a.quoteVolume24h ?? -1));
	for (const item of pool.slice(PROBE_LIMIT)) item.excluded = "probe_limit";
	const probes = pool.slice(0, PROBE_LIMIT);
	let probed = 0;
	for (let n = 0; n < probes.length; n += 6) {
		await Promise.all(
			probes.slice(n, n + 6).map(async (row) => {
				row.excluded = "missing_quote";
				if (!client.getOrderBook) return;
				try {
					probed++;
					const book = await client.getOrderBook(row.contract, 5);
					const bid = Number(book?.bids?.[0]?.p ?? book?.bids?.[0]?.[0]);
					const ask = Number(book?.asks?.[0]?.p ?? book?.asks?.[0]?.[0]);
					if (!Number.isFinite(bid) || !Number.isFinite(ask)) return;
					if (bid <= 0 || ask < bid) {
						row.excluded = "invalid_quote";
						return;
					}
					row.quoteTime = Number(book.exchangeTimestamp) || null;
					row.spreadBps = (20000 * (ask - bid)) / (ask + bid);
					const sumSide = (levels: any[] | undefined) => {
						if (!Array.isArray(levels)) return 0;
						let total = 0;
						for (const lv of levels.slice(0, 5)) {
							const p = Number(lv?.p ?? lv?.[0]);
							const s = Number(lv?.s ?? lv?.[1]);
							if (Number.isFinite(p) && p > 0 && Number.isFinite(s) && s > 0) total += p * s;
						}
						return total;
					};
					const topDepth = sumSide(book?.bids) + sumSide(book?.asks);
					row.depthUsdt = topDepth > 0 ? Number(topDepth.toFixed(2)) : null;
					row.excluded = null;
				} catch {
					/* Missing books remain excluded. */
				}
			}),
		);
	}
	const latest = await readPolicy(asset);
	if (
		!supported() ||
		latest.scope !== p.scope ||
		JSON.stringify(latest) !== JSON.stringify(p)
	)
		throw Error("policy_changed");
	const now = Date.now();
	let verified = 0;
	for (const item of probes) {
		if (item.excluded) continue;
		if (
			!item.quoteTime ||
			item.quoteTime > now + MAX_EXCHANGE_CLOCK_SKEW_MS ||
			now - item.quoteTime >= QUOTE_TTL
		) {
			item.excluded = "stale_quote";
			continue;
		}
		verified++;
		if (item.spreadBps! > r.maxSpreadBps) {
			item.excluded = "spread_exceeded";
			continue;
		}
		item.score = Number(score(item, r.profile).toFixed(2));
		item.reason =
			"24h " +
			item.quoteVolume24h +
			" USDT · " +
			item.spreadBps!.toFixed(2) +
			" bps";
	}
	const items: Row[] = [];
	const counts = new Map<string, number>();
	for (const row of probes
		.filter((i) => !i.excluded)
		.sort((a, b) => b.score - a.score)) {
		const count = counts.get(row.sectorId) ?? 0;
		if (items.length >= r.limit) row.excluded = "limit";
		else if (count >= r.maxPerSector) row.excluded = "sector_limit";
		else {
			counts.set(row.sectorId, count + 1);
			items.push(row);
		}
	}
	const excluded: Record<string, number> = {};
	for (const row of rows)
		if (row.excluded)
			excluded[row.excluded] = (excluded[row.excluded] ?? 0) + 1;
	const symbols = items.map((i) => i.symbol);
	const coverage = {
		catalog: catalog.items.length,
		observed: rows.length,
		probed,
		verified,
		probeLimit: PROBE_LIMIT,
	};
	return {
		profile: r.profile,
		watchlist: symbols.join(","),
		symbols,
		items,
		rows,
		excluded,
		coverage,
		criteriaSummary:
			"24h ≥ " + r.minVolume24hUsdt + " USDT · ≤ " + r.maxSpreadBps + " bps",
		directoryStatus: catalog.directoryStatus,
		scope: p.scope,
		revision: p.revision,
		source,
		executionMode,
		config,
		generatedAt: new Date(now).toISOString(),
		expiresAt: Math.min(
			now + QUOTE_TTL,
			...items.map((i) => i.quoteTime! + QUOTE_TTL),
		),
	};
}

type Result = Awaited<ReturnType<typeof compute>>;
let last: Result | undefined;
let lastPolicy: string | undefined;
let history:Result[]=[];
export function equityHistory(policy:Parameters<typeof preferences>[0]){
 if(!supported()||lastPolicy!==JSON.stringify(policy))return [];
 return history;
}
let running:
	| { key: string; client?: Partial<IExchangeClient>; task: Promise<Result> }
	| undefined;
export async function equitySummary() {
	const p = await readPolicy(asset);
	const active = supported();
	const result =
		active &&
		lastPolicy === JSON.stringify(p) &&
		last?.scope === p.scope &&
		last.revision === p.revision &&
		last.expiresAt > Date.now()
			? last
			: null;
	return {
		active,
		strategy: supplyStatus(p.scope,p.revision), limits:limits(await getTokenizedStockContractSettings()),
		assetClass: asset,
		scope: p.scope,
		revision: p.revision,
		...preferences(p),
		result,
	};
}

export async function observeEquities(options: Options = {}) {
	if (!supported()) throw Error("equity_observation_unavailable");
	const p = await readPolicy(asset);
	const {
		client,
		equityObserveScope = p.equityObserveScope,
		scope = p.scope,
		revision = p.revision,
		...overrides
	} = options;
	if (scope !== p.scope || revision !== p.revision)
		throw Error("policy_changed");
	const recommendation = { ...p.recommendation!, ...overrides };
	if (
		overrides.profile !== undefined &&
		overrides.profile !== p.recommendation?.profile &&
		overrides.minVolume24hUsdt === undefined
	)
		recommendation.minVolume24hUsdt =
			overrides.profile === "high_liquidity" ? 30000000 : 10000000;
	const config = preferences({
		...p,
		equityObserveScope:
			equityObserveScope as EquityPreferences["equityObserveScope"],
		recommendation,
	});
	const key = JSON.stringify([p, config]);
	if (running) {
		if (running.key === key && running.client === client) return running.task;
		throw Error("observation_busy");
	}
	const task = withConsumer("equity",()=>compute(p, config, client));
	running = { key, client, task };
	try {
		const result = await task;
		if (JSON.stringify(config) === JSON.stringify(preferences(p))) {
			last = structuredClone(result);
			if(lastPolicy!==JSON.stringify(p))history=[];
            lastPolicy = JSON.stringify(p);
            history=[last,...history.filter(item=>item.generatedAt!==last!.generatedAt)].slice(0,12);
		}
		return result;
	} finally {
		running = undefined;
	}
}
export async function observeAfterCycle() {
	if (!supported() || running) return;
	const p = await readPolicy(asset);
	if (
		(p.equityDiscoveryMode === "observe" || p.equityDiscoveryMode==="authorized") &&
		p.recommendation?.refresh === "cycle"
	)
		await observeEquities({ scope: p.scope, revision: p.revision });
}
