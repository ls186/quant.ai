import { closedMinuteMetrics } from "../../scanner/utils/closedCandleMetrics";
import { bindIndicatorSource } from "../../scanner/utils/indicatorComparison";
import { computeIndicatorSnapshot } from "../../scanner/utils/indicatorContract";
import { binancePrivateRestBaseUrl } from "../../services/binanceEndpointConfig";
const minute = 60000;
export type Bar = { t: number; o: number; h: number; l: number; c: number; v: number; q: number };
export type History = Record<string, Bar[]>;
export type Funding = Record<string, { at: number; rate: number; mark: number }[]>;
export async function fetchHistory(symbols: string[], start: number, end: number) {
	const history: History = {};
	const warm: History = {};
	const funding: Funding = {};
	const deadline = AbortSignal.timeout(65000);
	const fapiBase = binancePrivateRestBaseUrl(process.env.BINANCE_USE_TESTNET === "true");
	const concurrency = 3;
	let nextIdx = 0;

	const fetchOneSymbol = async (symbol: string) => {
		const rows: Bar[] = [];
		// One completed day for trailing volume, plus indicator warm-up. Public USD-M only.
		let cursor = start - 1440 * minute;
		while (cursor < end) {
			const query = new URLSearchParams({
				symbol: symbol + "USDT",
				interval: "1m",
				startTime: String(cursor),
				endTime: String(end - 1),
				limit: "1500",
			});
			const response = await fetch(`${fapiBase}/fapi/v1/klines?` + query, {
				signal: deadline,
				redirect: "error",
			});
			if (!response.ok) throw Error("market_unavailable");
			const data = (await response.json()) as number[][];
			if (!Array.isArray(data) || !data.length) throw Error("history_gap");
			for (const k of data) {
				const b = { t: +k[0], o: +k[1], h: +k[2], l: +k[3], c: +k[4], v: +k[5], q: +k[7] };
				if (
					b.t !== cursor ||
					!Object.values(b).every(Number.isFinite) ||
					b.l <= 0 ||
					b.l > Math.min(b.c, b.o) ||
					b.h < Math.max(b.o, b.c) ||
					b.v < 0 ||
					b.q < 0 ||
					b.t >= end
				)
					throw Error("history_gap");
				rows.push(b);
				cursor += minute;
			}
		}
		history[symbol] = rows;

		// Parallelize funding label fetch & higher-timeframe closed warm-up bars for this symbol
		const fundingTask = (async () => {
			// Labels only. Funding observations are never sent to either replay worker.
			try {
				const params = new URLSearchParams({
					symbol: symbol + "USDT",
					startTime: String(start),
					endTime: String(end - 1),
					limit: "200",
				});
				const r = await fetch(`${fapiBase}/fapi/v1/fundingRate?` + params, {
					signal: AbortSignal.timeout(5000),
					redirect: "error",
				});
				if (r.ok) {
					const payments = (await r.json()) as {
						symbol: string;
						fundingTime: number;
						fundingRate: string;
						markPrice: string;
					}[];
					if (
						payments.length < 200 &&
						payments.every(
							(p) =>
								p.symbol === symbol + "USDT" &&
								Number.isFinite(+p.fundingTime) &&
								Number.isFinite(+p.fundingRate) &&
								+p.markPrice > 0,
						)
					)
						funding[symbol] = payments.map((p) => ({
							at: +p.fundingTime,
							rate: +p.fundingRate,
							mark: +p.markPrice,
						}));
				}
			} catch {
				/* A missing source must remain visible in the report. */
			}
		})();

		// Long windows are fetched as already closed higher-timeframe bars, never as future minute bars.
		const warmTasks = Object.entries({ "5m": 5, "15m": 15, "1h": 60, "4h": 240 }).map(
			async ([tf, minutes]) => {
				const step = minutes * minute,
					boundary = Math.ceil(rows[0].t / step) * step;
				const params = new URLSearchParams({
					symbol: symbol + "USDT",
					interval: tf,
					endTime: String(boundary - 1),
					limit: "300",
				});
				const r = await fetch(`${fapiBase}/fapi/v1/klines?` + params, {
					signal: deadline,
					redirect: "error",
				});
				if (!r.ok) throw Error("market_unavailable");
				const raw = (await r.json()) as number[][];
				warm[symbol + ":" + tf] = raw.map((k, j) => {
					const bar = { t: +k[0], o: +k[1], h: +k[2], l: +k[3], c: +k[4], v: +k[5], q: +k[7] };
					if (
						bar.t !== boundary - (raw.length - j) * step ||
						!Object.values(bar).every(Number.isFinite) ||
						bar.l <= 0
					)
						throw Error("history_gap");
					return bar;
				});
			},
		);
		await Promise.all([fundingTask, ...warmTasks]);
	};

	await Promise.all(
		Array.from({ length: Math.min(concurrency, symbols.length) }, async () => {
			while (nextIdx < symbols.length) {
				await fetchOneSymbol(symbols[nextIdx++]);
			}
		}),
	);
	return { history, warm, funding };
}

const sum = (rows: Bar[], key: "v" | "q") => rows.reduce((n, b) => n + b[key], 0);
export function marketAt(symbol: string, bars: Bar[], i: number, warm: Bar[] = []) {
	const last = bars[i - 1],
		price = last.c,
		day = bars.slice(i - 1440, i),
		at = last.t + minute;
	const candles = historyWindow(bars, at, "15m", 120, warm);
	const priceSource={exchange:"binance",environment:"live",market:"linear_perpetual"} as const;
  const snapshot=computeIndicatorSnapshot(candles,"15m",at,"replay:"+symbol);
  const closes = candles.map((b) => b.c),
		prior = closes.slice(-21, -1);
	return {
		symbol,
		assetClass: "crypto_perp",
		timestamp: at,
		price,
		...closedMinuteMetrics(
			day.slice(-122).map((b) => ({ ...b, sum: b.q })),
			at,
		),
		high24h: Math.max(...day.map((b) => b.h)),
		low24h: Math.min(...day.map((b) => b.l)),
		high20: Math.max(...prior),
		low20: Math.min(...prior),
		priceChange24h: (price / day[0].o - 1) * 100,
		volume24h: sum(day, "v"),
		quoteVolume24h: sum(day, "q"),
		quoteVolume24hAt: at,
		priceSource,
    ...snapshot.values,
    indicatorShadow: bindIndicatorSource({...snapshot,symbol},{symbol,price,priceSource,timestamp:at},priceSource),
	};
}

// Provide a forming candle with only the last known price. Never expose the next bar's OHLC.
export function historyWindow(bars: Bar[], at: number, tf: string, limit: number, warm: Bar[] = []) {
	const m = /^(\d+)(m|h|d)$/.exec(tf);
	if (!m) return [];
	const step = Number(m[1]) * (m[2] === "d" ? 1440 : m[2] === "h" ? 60 : 1) * minute;
	if (!step) return [];
	const bucket = Math.floor(at / step) * step;
	const result = [];
	for (let t = bucket - (limit - 1) * step; t <= bucket; t += step) {
		const index = (t - bars[0].t) / minute;
		if (index < 0) {
			const old = warm.find((b) => b.t === t);
			if (old) result.push({ ...old, t: t / 1000 });
			continue;
		}
		const part = bars.slice(index, index + Math.min(step, at - t) / minute);
		if (!part.length) {
			const price = bars[index - 1]?.c;
			if (price) result.push({ t: t / 1000, o: price, h: price, l: price, c: price, v: 0 });
		} else
			result.push({
				t: t / 1000,
				o: part[0].o,
				c: part.at(-1)!.c,
				h: Math.max(...part.map((x) => x.h)),
				l: Math.min(...part.map((x) => x.l)),
				v: sum(part, "v"),
			});
	}
	return result;
}
