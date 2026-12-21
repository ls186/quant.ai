import type { Client } from "@libsql/client";
import type { IExchangeClient } from "../services/exchangeClient";
import { closedRegimeCandles } from "../utils/closedRegimeCandles";
import { getRuntimeString } from "../utils/runtimeConfig";
import { quantEnvironment } from "../quant/environment";
import { universe } from "./universeService";

export const barMs = 14400000;
export type TrendSample = {
	symbol: string;
	score: number;
	persistence: number;
	liquidity: number;
	breakout: number;
	receivedAt: number;
};
export async function trendMode() {
	const value = await getRuntimeString("MIDTERM_4H_POOL_MODE", "inherit");
	if (value === "auto" || value === "fixed") return value;
	// A pre-existing fixed list or enabled engine is never silently expanded.
	const custom = await getRuntimeString("MIDTERM_4H_TREND_SYMBOLS", "");
	const enabled = await getRuntimeString(
		"MIDTERM_4H_TREND_ENGINE_ENABLED",
		"false",
	);
	return custom || enabled === "true" ? "fixed" : "auto";
}
export function scoreTrend(
	symbol: string,
	raw: unknown[],
	now: number,
): TrendSample {
	const candles = closedRegimeCandles(raw, barMs, now, 201).slice(-201);
	const closes = candles.map((r) => Number(r.c));
	const last = closes.at(-1)!;
	let travel = 0,
		aligned = 0,
		volume = 0;
	const move = last - closes.at(-21)!;
	for (let i = 181; i <= 200; i++) {
		const step = closes[i] - closes[i - 1];
		travel += Math.abs(step);
		if (step * move > 0) aligned++;
		const quoteVolume = Number(candles[i].sum);
		volume += quoteVolume > 0 ? quoteVolume : Number(candles[i].v) * closes[i];
	}
	const efficiency = travel ? Math.abs(move) / travel : 0;
	const persistence = aligned / 20;
	const liquidity = Math.min(1, Math.log10(1 + volume / 20) / 10);
	const amplitude = travel / (20 * last);
	const volatility = Math.min(
		1,
		amplitude / 0.01,
		0.05 / Math.max(0.00001, amplitude),
	);
	const breakout =
		Math.abs(last / closes.at(-4)! - 1) / Math.max(0.0001, amplitude);
	if (
		![volatility, liquidity, efficiency, breakout].every(Number.isFinite) ||
		volume <= 0 ||
		travel <= 0
	)
		throw Error("invalid_trend_history");
	return {
		symbol,
		persistence,
		liquidity,
		breakout,
		receivedAt: now,
		score:
			0.35 * persistence +
			0.25 * efficiency +
			0.2 * liquidity +
			0.2 * volatility,
	};
}
export function selectTrend(
	samples: TrendSample[],
	cutoff: number,
	prior: readonly string[] = [],
	limit = 15,
) {
	const valid = samples.filter(
		(r) =>
			r.symbol !== "BTC" &&
			r.receivedAt <= cutoff &&
			r.receivedAt >= cutoff - barMs &&
			[r.score, r.liquidity, r.breakout].every(Number.isFinite),
	);
	const picks = new Map<string, string>();
	function take(
		metric: keyof Pick<TrendSample, "score" | "breakout" | "liquidity">,
		count: number,
		retained = false,
	) {
		for (const r of [...valid].sort(
			(a, b) => b[metric] - a[metric] || a.symbol.localeCompare(b.symbol),
		)) {
			if (picks.size >= limit || count <= 0) break;
			if (picks.has(r.symbol) || (retained && !prior.includes(r.symbol)))
				continue;
			picks.set(r.symbol, retained ? "retained" : metric);
			count--;
		}
	}
	take("score", 6);
	take("breakout", 4);
	take("liquidity", 3);
	take("score", 2, true);
	take("score", limit);
	return Array.from(picks, ([symbol, reason]) => ({ symbol, reason }));
}

async function init(db: Client) {
	await db.execute(
		"CREATE TABLE IF NOT EXISTS trend_universe_samples(environment TEXT,bar_close INTEGER,symbol TEXT,observed INTEGER,payload TEXT,PRIMARY KEY(environment,bar_close,symbol))",
	);
}
export async function pinnedTrend(
	db: Client,
	env: string,
	barClose: number,
): Promise<string[] | null> {
	if (
		!(
			await db.execute(
				"SELECT 1 FROM sqlite_master WHERE type='table' AND name='midterm_4h_views'",
			)
		).rows.length
	)
		return null;
	const row = (
		await db.execute({
			sql: "SELECT symbols FROM midterm_4h_views WHERE scope='configured' AND environment=? AND bar_close=? AND version='midterm_4h_dual_trend-v1'",
			args: [env, barClose],
		})
	).rows[0];
	if (!row) return null;
	try {
		const saved = JSON.parse(String(row.symbols));
		return Array.isArray(saved) && saved.every((v) => typeof v === "string")
			? saved
			: [];
	} catch {
		return [];
	}
}
export async function rankedTrend(
	db: Client,
	env: string,
	close: number,
	allowed: Set<string>,
) {
	await init(db);
	const rows = await db.execute({
		sql: "SELECT payload FROM trend_universe_samples WHERE environment=? AND bar_close=? AND observed<=?",
		args: [env, close, close],
	});
	const samples: TrendSample[] = [];
	for (const r of rows.rows) {
		try {
			const parsed = JSON.parse(String(r.payload)) as TrendSample;
			if (parsed && typeof parsed.symbol === "string" && allowed.has(parsed.symbol)) {
				samples.push(parsed);
			}
		} catch {}
	}
	return selectTrend(
		samples,
		close,
		(await pinnedTrend(db, env, close - barMs)) ?? [],
	);
}

const stageTrendFailedByWindow = new Map<string, Set<string>>();

// At most five serial history requests on each existing five-minute tick. No startup backfill.
export async function stageTrend(
	db: Client,
	client: IExchangeClient,
	env: string,
	now: number,
) {
	const target = Math.floor(now / barMs) * barMs + barMs;
	if (target - now > 40 * 60000 || Date.now() >= target) return;
	await init(db);
	const prior = (
		await db.execute({
			sql: "SELECT symbol FROM trend_universe_samples WHERE environment=? AND bar_close=?",
			args: [env, target],
		})
	).rows;
	if (prior.length >= 30) return;
	const done = new Set(prior.map((row) => String(row.symbol)));
	const windowKey = `${env}:${target}`;
	let failed = stageTrendFailedByWindow.get(windowKey);
	if (!failed) {
		failed = new Set<string>();
		stageTrendFailedByWindow.set(windowKey, failed);
		if (stageTrendFailedByWindow.size > 4) {
			const oldest = stageTrendFailedByWindow.keys().next().value;
			if (oldest) stageTrendFailedByWindow.delete(oldest);
		}
	}
	const pool = await universe("4h");
	const deadline = Math.min(target, Date.now() + 15000);
	for (const symbol of pool.symbols
		.filter((s) => s !== "BTC" && !done.has(s) && !failed.has(s))
		.slice(0, Math.min(5, 30 - done.size))) {
		if (Date.now() >= deadline || quantEnvironment().id !== env) break;
		const raw = await client
			.getFuturesCandles(symbol + "_USDT", "4h", 210)
			.catch(() => []);
		const observed = Date.now();
		if (observed >= deadline || quantEnvironment().id !== env) break;
		let sample: TrendSample;
		try {
			sample = scoreTrend(symbol, raw, observed);
		} catch {
			if (Array.isArray(raw) && raw.length > 0) failed.add(symbol);
			continue;
		}
		await db.execute({
			sql: "INSERT OR IGNORE INTO trend_universe_samples VALUES(?,?,?,?,?)",
			args: [env, target, symbol, observed, JSON.stringify(sample)],
		});
	}
	await db.execute({
		sql: "DELETE FROM trend_universe_samples WHERE environment=? AND bar_close<?",
		args: [env, now - 90 * 86400000],
	});
}
