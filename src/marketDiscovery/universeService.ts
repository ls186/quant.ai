import type { MarketSnapshot } from "../scanner/types";
import { quantEnvironment } from "../quant/environment";
import type { QuantConfig } from "../quant/strategies";
import {
	policyBlock,
	policySymbol,
	readPolicy,
} from "../system/instrumentPolicy";
import { allowedByPolicy } from "../system/symbolRegistry";
import { fresh, spreadBps, qualityEnabled, issue } from "./quality";
import { acquisitionScope } from "./compatibility";
import { riskConfigRevision } from "../quant/riskConfigRevision";
import { createHash } from "node:crypto";

type Lane =
	| "range_reversion"
	| "trend_pullback"
	| "volatility_breakout"
	| "liquidity";
type Consumer = "15m" | "ai" | "4h";
type Ranked = {
	symbol: string;
	reason: Lane | "specified";
	score: number;
	change: number;
	volume: number;
};
export type Pool = {
	consumer: Consumer;
	scope: string;
	policyRevision: number;
	generatedAt: number;
	expiresAt: number;
	snapshotId: string;
	selectionVersion: string;
	fixed: boolean;
	eligible: number;
	examined: number;
	members: Ranked[];
	excluded: Record<string, number>;
	symbols: string[];
};
const views = new Map<string, Pool>();
const version = "v31.1";
const hash = (value: unknown) =>
	createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 24);

export function rankMarket(
	rows: readonly MarketSnapshot[],
	allowed: ReadonlySet<string>,
	lanes: readonly Lane[],
	limit: number,
	now: number,
	minVolume: number,
	maxSpread: number,
	strict = false,
) {
	const excluded: Record<string, number> = {};
	const skip = (why: string) => {
		excluded[why] = (excluded[why] || 0) + 1;
	};
	const seen = new Set<string>();
	const valid = [];
	for (const row of rows) {
		const symbol = policySymbol(row.symbol);
		if (!allowed.has(symbol) || seen.has(symbol)) {
			skip("outside_scope");
			continue;
		}
		const volume = row.quoteVolume24h;
		const spread = spreadBps(row.bid, row.ask);
		const problem = strict ? issue(row, now) : null;
		if (problem) {
			skip(problem);
			continue;
		}
		if (
			!fresh(row.timestamp, now) ||
			!fresh(row.quoteVolume24hAt, now) ||
			!Number.isFinite(row.price) ||
			row.price <= 0 ||
			!Number.isFinite(row.priceChange24h) ||
			!Number.isFinite(volume) ||
			!(volume! > 0)
		) {
			skip("invalid_market");
			continue;
		}
		if (volume! < minVolume) {
			skip("turnover");
			continue;
		}
		if (spread === null || spread > maxSpread * 10000) {
			skip("spread");
			continue;
		}
		seen.add(symbol);
		const change = Math.abs(row.priceChange24h);
		const amplitude =
			row.high24h >= row.low24h && row.low24h > 0
				? ((row.high24h - row.low24h) / row.price) * 100
				: 0;
		const liquidity = Math.log10(1 + volume!) / (1 + spread / 20);
		const scores: Record<Lane, number> = {
			liquidity,
			range_reversion:
				(liquidity * Math.min(1, amplitude / 3)) /
				(1 + change / Math.max(1, amplitude)),
			trend_pullback: liquidity * Math.min(1, change / 4),
			volatility_breakout: liquidity * Math.min(1, amplitude / 6),
		};
		valid.push({ symbol, change, volume: volume!, scores });
	}
	const ranked = valid
		.sort(
			(a, b) =>
				b.scores.liquidity - a.scores.liquidity ||
				a.symbol.localeCompare(b.symbol),
		)
		.slice(0, 80);
	const queues = [...new Set<Lane>([...lanes, "liquidity"])].map((reason) => ({
		reason,
		rows: [...ranked].sort(
			(a, b) =>
				b.scores[reason] - a.scores[reason] || a.symbol.localeCompare(b.symbol),
		),
	}));
	const members: Ranked[] = [];
	const taken = new Set<string>();
	for (let i = 0; i < ranked.length && members.length < limit; i++) {
		for (const q of queues) {
			while (q.rows.length && taken.has(q.rows[0].symbol)) q.rows.shift();
			const next = q.rows.shift();
			if (!next || members.length >= limit) break;
			taken.add(next.symbol);
			members.push({
				symbol: next.symbol,
				reason: q.reason,
				score: next.scores[q.reason],
				volume: next.volume,
				change: next.change,
			});
		}
	}
	excluded.capacity = valid.length - members.length;
	return { members, excluded, examined: ranked.length };
}

async function publicBatch() {
	switch (quantEnvironment().exchange) {
		case "gate":
			return new (
				await import("../scanner/dataAcquisition/gateRestPoller")
			).GateRestPoller().sharedBatch();
		case "okx":
			return new (
				await import("../scanner/dataAcquisition/okxRestPoller")
			).OkxRestPoller().sharedBatch();
		case "binance":
			return new (
				await import("../scanner/dataAcquisition/binanceRestPoller")
			).BinanceRestPoller().sharedBatch();
	}
}

export async function universe(
	consumer: Consumer,
	config?: Pick<QuantConfig, "execution" | "strategies">,
): Promise<Pool> {
	const paper = config?.execution === "paper";
	const source = acquisitionScope(),
		revision = riskConfigRevision();
	const policy = await readPolicy("crypto_perp", paper ? "paper" : undefined);
	const allowed = await allowedByPolicy(policy);
	const lanes: Lane[] = config
		? config.strategies.filter(
				(s): s is Exclude<typeof s, "minute_scalp"> => s !== "minute_scalp",
			)
		: consumer === "4h"
			? ["trend_pullback", "volatility_breakout"]
			: ["trend_pullback", "range_reversion", "volatility_breakout"];
	const key = hash([consumer, source, policy, allowed, lanes, revision]);
	const prior = views.get(key);
	const now = Date.now();
	if (prior && prior.generatedAt <= now && prior.expiresAt > now)
		return structuredClone(prior);
	const cap = consumer === "4h" ? 30 : consumer === "ai" ? 20 : 30;
	let members: Ranked[] = [];
	let excluded: Record<string, number> = {};
	let examined = 0,
		at = now;
	// Preserve an explicitly scoped small list even if market-wide ranking is down.
	if (policy.rangeMode === "whitelist" && allowed.length <= cap) {
		members = allowed.map((symbol) => ({
			symbol,
			reason: "specified",
			volume: 0,
			score: 0,
			change: 0,
		}));
		examined = allowed.length;
	} else if (allowed.length) {
		const [batch, settings] = await Promise.all([
			publicBatch(),
			import("../scanner/config").then((m) => m.loadScannerConfig()),
		]);
		at = batch.at;
		({ members, excluded, examined } = rankMarket(
			batch.rows,
			new Set(allowed),
			lanes,
			cap,
			Date.now(),
			settings.tieredMinVolume,
			settings.tieredMaxSpreadPct,
			qualityEnabled(),
		));
	}
	if (
		source !== acquisitionScope() ||
		revision !== riskConfigRevision() ||
		JSON.stringify(policy) !==
			JSON.stringify(
				await readPolicy("crypto_perp", paper ? "paper" : undefined),
			)
	)
		throw Error("universe_changed");
	const generatedAt = Date.now();
	const view: Pool = {
		consumer,
		scope: policy.scope,
		policyRevision: policy.revision,
		generatedAt,
		expiresAt:
			members.length && consumer === "15m"
				? (Math.floor(generatedAt / 900000) + 1) * 900000
				: Math.min(at + 90000, generatedAt + (members.length ? 60000 : 15000)),
		selectionVersion: version,
		snapshotId: hash([key, at, members, version]),
		fixed: policy.rangeMode === "whitelist",
		eligible: allowed.length,
		examined,
		members,
		excluded,
		symbols: members.map((m) => m.symbol),
	};
	if (view.expiresAt <= generatedAt) throw Error("universe_expired");
	if (views.size >= 24) views.delete(views.keys().next().value!);
	const { quantDb } = await import("../quant/storage");
	await (await import("./universeRepository")).archiveUniverse(quantDb, view);
	views.set(key, view);
	return structuredClone(view);
}

// Equity observations never become permissions. Preserve the complete authorized
// cross-section for strategies whose rank is invalid on a truncated universe.
export function equityUniverse<
	T extends { baseSymbol: string; symbol: string },
>(
	policy: Awaited<ReturnType<typeof readPolicy>> | null,
	contracts: readonly T[],
	verify: (item: T) => boolean,
) {
	const excluded: { symbol: string; reason: string }[] = [];
	const expected =
		policy?.assetClass === "tokenized_equity_derivative"
			? policy.allowedSymbols
					.filter((base) => !policyBlock(policy, base))
					.map((base) => base + "USDT")
			: [];
	const entries = contracts.filter((item) => {
		const reason =
			policy?.assetClass !== "tokenized_equity_derivative"
				? "policy_unavailable"
				: policyBlock(policy, item.baseSymbol) ||
					(!expected.includes(item.symbol) || !verify(item)
						? "instrument_unverified"
						: null);
		if (reason) excluded.push({ symbol: item.symbol, reason });
		return !reason;
	});
	return { entries, expected, excluded };
}
