import {
	readPolicy,
	policyBlock,
	type PolicyAsset,
} from "../system/instrumentPolicy";
import {
	policySymbol,
	temporaryRestrictions,
} from "../system/instrumentAvailability";
import { cachedDirectory } from "../system/tradableUniverse";
import { quantEnvironment } from "../quant/environment";
import { scannerMarketSource } from "../services/scannerMarketSource";
import { discoveryContext } from "./metrics";
import { readBatches, batchRows } from "./journal";
import { discoveryCosts } from "./cost";
import type { Route } from "./contracts";
import { equitySummary, equityHistory } from "./equityAdapter";
import { profile, spreadBps } from "./quality";
import { currentWatch } from "./watch";
export class QueryError extends Error {}
type Query = Record<string, string | undefined>;
const routes: Route[] = ["pool", "scanner", "standalone", "portfolio"];
function number(value: string | undefined, fallback: number, max: number) {
	if (value === undefined) return fallback;
	if (!/^\d+$/.test(value) || Number(value) > max)
		throw new QueryError("invalid_page");
	return Number(value);
}
export async function queryDiscovery(q: Query, explain = false) {
	const asset = q.assetClass ?? "crypto_perp";
	if (asset !== "crypto_perp" && asset !== "tokenized_equity_derivative")
		throw new QueryError("asset_mismatch");
	const crypto = asset === "crypto_perp",
		route = q.consumer ?? (crypto ? "pool" : "equity");
	const symbol = policySymbol(q.instrumentId ?? q.symbol ?? "");
	if (
		(explain || q.instrumentId || q.symbol) &&
		!/^[A-Z0-9]{1,40}$/.test(symbol)
	)
		throw new QueryError("invalid_symbol");
	const action = q.action ?? "open";
	if (!["open", "add", "observe", "manage"].includes(action))
		throw new QueryError("invalid_action");
	if (crypto ? ![...routes, "watch"].includes(route) : route !== "equity")
		throw new QueryError("invalid_consumer");
	const page = number(q.offset, 0, 100000),
		limit = number(q.limit, 25, 100);
	if (!limit) throw new QueryError("invalid_limit");
	const env = quantEnvironment().id;
	const p = await readPolicy(asset as PolicyAsset);
	const suspended = new Set(temporaryRestrictions().map((x) => x.symbol));
	const info = {
		assetClass: asset,
		consumer: route,
		scope: p.scope,
		revision: p.revision,
		source: scannerMarketSource(),
		action,
		offset: page,
		limit,
	};
	const ctx = crypto ? await discoveryContext() : null;
	const equities = crypto ? undefined : await equitySummary();
	const observations = crypto ? [] : equityHistory(p);
	const result = q.batchId
		? observations.find(
				(item) => String(Date.parse(item.generatedAt)) === q.batchId,
			)
		: observations[0];
	const live = equities?.result;
	const directory = cachedDirectory(),
		catalog = new Set(directory.symbols);
	const catalogState = crypto
		? directory.status
		: (live?.directoryStatus ?? "unavailable");
	const access = (s: string) => {
		if (action === "manage") return "management_independent";
		if (action === "observe") return "read_only";
		const why = policyBlock(p, s);
		if (why) return why;
		if (catalogState !== "available")
			return catalogState === "empty" ? "catalog_empty" : "catalog_unavailable";
		if (crypto ? !catalog.has(s) : !live?.rows.some((r) => r.baseSymbol === s))
			return "instrument_unverified";
		return crypto && suspended.has(s)
			? "temporarily_unavailable"
			: "policy_eligible";
	};
	const scoped = ctx?.scope ?? "";
	const history = readBatches(route as Route, scoped);
	const b = q.batchId ? history.find((h) => h.uid === q.batchId) : history[0];
	const batches = !crypto
		? observations.map((item) => ({
				id: String(Date.parse(item.generatedAt)),
				at: Date.parse(item.generatedAt),
				count: item.symbols.length,
			}))
		: history.map((h) => ({ id: h.uid, at: h.at, count: h.order.length }));
	let at: number | undefined,
		id: string | undefined,
		total = 0;
	type Row = {
		symbol: string;
		reason: string;
		rank?: number;
		price?: number | null;
		ageMs?: number | null;
		spreadBps?: number | null;
		volume?: number | null;
		events?: { strategy: string }[];
		orders?: string[];
	};
	let rows: Row[] = [];
	if (!crypto) {
		at = result ? Date.parse(result.generatedAt) : undefined;
		id = at ? String(at) : undefined;
		rows = (result?.rows ?? []).map((r) => ({
			symbol: r.baseSymbol,
			reason:
				r.excluded ??
				(result!.symbols.includes(r.symbol) ? "recommended" : "ranking"),
			price: r.lastPrice,
			volume: r.quoteVolume24h,
			spreadBps: r.spreadBps,
			ageMs: r.quoteTime ? Date.now() - r.quoteTime : null,
			rank: result!.symbols.indexOf(r.symbol) + 1 || undefined,
		}));
		rows.sort((a, b) => (a.rank ?? Infinity) - (b.rank ?? Infinity));
	} else if (route === "watch") {
		const w = currentWatch(p);
		at = w?.at;
		id = w?.snapshotId;
		rows = p.observedSymbols.map((symbol) => {
			const r = w?.rows.get(symbol);
			const ageMs = r?.timestamp ? Date.now() - r.timestamp : null;
			const quoteTime = r?.quoteAt ?? r?.timestamp;
			const spread =
				quoteTime &&
				quoteTime <= Date.now() &&
				Date.now() - quoteTime < 30000 &&
				(r?.quoteReceivedAt ?? 0) <= Date.now()
					? spreadBps(r?.bid, r?.ask)
					: null;
			return {
				symbol,
				reason:
					ageMs === null
						? "not_observed"
						: ageMs >= 90000
							? "stale_price"
							: spread === null
								? "missing_quote"
								: "observed",
				ageMs,
				price: r?.price,
				volume: r?.quoteVolume24h,
				spreadBps: spread,
			};
		});
	} else if (b) {
		at = b.at;
		id = b.uid;
		rows = batchRows(b, symbol ? [symbol] : undefined);
	}
	if (q.batchId && q.batchId !== id) throw new QueryError("batch_expired");
	if (symbol) rows = rows.filter((r) => r.symbol === symbol);
	if (symbol && !rows.length) rows.push({ symbol, reason: "not_observed" });
	if (q.strategy)
		rows = rows
			.map((r) => ({
				...r,
				events: r.events?.filter((e) => e.strategy === q.strategy),
			}))
			.filter((r) => r.events?.length);
	total = rows.length;
	rows = rows.slice(page, page + limit);
	if (b && b.orders.size) {
		const ids = [...b.orders]
			.filter(([, s]) => rows.some((r) => r.symbol === s))
			.map(([id]) => id);
		if (ids.length) {
			const { quantDb } = await import("../quant/storage");
			const orders = await quantDb.execute({
				sql:
					"SELECT symbol,status FROM quant_order_intents WHERE environment=? AND client_order_id IN (" +
					ids.map(() => "?").join(",") +
					")",
				args: [env, ...ids],
			});
			for (const row of rows)
				row.orders = orders.rows
					.filter((o) => policySymbol(String(o.symbol)) === row.symbol)
					.map((o) => String(o.status));
		}
	}
	if (
		quantEnvironment().id !== env ||
		JSON.stringify(await readPolicy(asset)) !== JSON.stringify(p)
	)
		throw new QueryError("policy_changed");
	return {
		...info,
		at,
		id,
		batches,
		catalogState,
		total,
		profile: crypto ? profile() : result?.profile,
		source: crypto ? info.source : result?.source,
		coverage: crypto
			? {
					directory: catalog.size,
					observed: b?.observations.size,
					selected: b?.order.length,
					completed: b?.stage.evaluated.length,
				}
			: result?.coverage,
		equitySupply: equities?.strategy,
		batchCosts: b ? Object.fromEntries(b.costs) : undefined,
		costs: q.costs === "1" ? discoveryCosts() : undefined,
		rows: rows.map((r) => ({ ...r, access: access(r.symbol) })),
	};
}
