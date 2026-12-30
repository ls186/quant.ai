import type { IExchangeClient } from "../services/exchangeClient";
import {
	classifyTokenizedStockSession,
	getUsEquityEasternDayKey,
} from "../services/tokenizedStockContractSession";
import {
	normalizeEquityCandles,
	type NormalizedEquityCandle as Bar,
} from "../services/usEquityQuantEngine";
import type { RthDailyBar } from "../services/usEquityThreeEngines";
import type { TokenizedStockContractSettings as Settings } from "../services/tokenizedStockContractConfig";
import { withConsumer } from "./cost";

// NYSE regular sessions, https://www.nyse.com/trade/hours-calendars
const holidays = new Set(
	"2026-01-01 2026-01-19 2026-02-16 2026-04-03 2026-05-25 2026-06-19 2026-07-03 2026-09-07 2026-11-26 2026-12-25 2027-01-01 2027-01-18 2027-02-15 2027-03-26 2027-05-31 2027-06-18 2027-07-05 2027-09-06 2027-11-25 2027-12-24 2028-01-17 2028-02-21 2028-04-14 2028-05-29 2028-06-19 2028-07-04 2028-09-04 2028-11-23 2028-12-25".split(
		" ",
	),
);
const early = new Set(
	"2026-11-27 2026-12-24 2027-11-26 2028-07-03 2028-11-24".split(" "),
);
export function regularClose(day: string) {
	if (!/^202[678]-/.test(day)) return null;
	const weekday = new Date(day + "T12:00:00Z").getUTCDay();
	if (!weekday || weekday === 6 || holidays.has(day)) return 0;
	return early.has(day) ? 780 : 960;
}
export function tradingWindow(now: number) {
	const date = new Date(now),
		day = getUsEquityEasternDayKey(date),
		minutes = classifyTokenizedStockSession(date).minutesOfDay;
	const close = regularClose(day);
	return {
		day,
		close,
		closing: !!close && minutes >= close - 45 && minutes < close,
		blocked: !close || (close === 780 && minutes >= close),
	};
}
/** Leave one minute for local GTX cancellation before the regular close.
 * Bind existing orders to their creation day even after a restart. */
export function closingOrderDeadline(strategy: string | null | undefined, created: number) {
	if (strategy !== "xsec_momentum" && strategy !== "ibs_rsi2_daily") return Infinity;
	if (!Number.isFinite(created)) return 0;
	const window = tradingWindow(created);
	if (!window.close || !window.closing || window.blocked) return 0;
	const minute = classifyTokenizedStockSession(new Date(created)).minutesOfDay;
	return created - created % 60000 + (window.close - minute - 1) * 60000;
}
const H = 3600000;
export function closedBars(raw: any[], step: number, cutoff: number) {
	const seen = new Map<number, Bar>();
	for (const bar of normalizeEquityCandles(
		raw.filter(
			(r) => r && ![false, 0, "0"].includes(r.confirm) && r.x !== false,
		),
	)) {
		if (bar.t % step !== 0 || bar.t + step > cutoff) continue;
		if (seen.has(bar.t)) return [];
		seen.set(bar.t, bar);
	}
	return [...seen.values()];
}
export function alignedProxy(a: Bar[], b: Bar[], now: number) {
	const end = Math.floor(now / H) * H;
	return [a, b].every(
		(rows) =>
			rows.length >= 169 &&
			rows.slice(-169).every((r, i) => r.t === end - (169 - i) * H),
	);
}
export function completeDaily(rows: Bar[], now: number) {
	const grouped = new Map<string, Bar[]>();
	for (const r of rows) {
		const date = new Date(r.t),
			day = getUsEquityEasternDayKey(date);
		const m = classifyTokenizedStockSession(date).minutesOfDay;
		if (
			r.t % (H / 2) ||
			r.t + H / 2 > now ||
			m < 570 ||
			m >= (regularClose(day) ?? 0)
		)
			continue;
		const g = grouped.get(day) ?? [];
		g.push(r);
		grouped.set(day, g);
	}
	const result: RthDailyBar[] = [];
	let cursor = Date.parse(
		getUsEquityEasternDayKey(new Date(now)) + "T12:00:00Z",
	);
	for (let n = 0; n < 45; n++, cursor -= 86400000) {
		const day = new Date(cursor).toISOString().slice(0, 10),
			close = regularClose(day);
		if (close === null) break;
		if (
			!close ||
			(!n && classifyTokenizedStockSession(new Date(now)).minutesOfDay < close)
		)
			continue;
		const g = grouped.get(day);
		if (
			!g ||
			g.length !== (close - 570) / 30 ||
			g.some((r, i) => r.t !== g[0].t + (i * H) / 2)
		)
			break;
		result.unshift({
			dayKey: day,
			open: g[0].o,
			high: Math.max(...g.map((r) => r.h)),
			low: Math.min(...g.map((r) => r.l)),
			close: g.at(-1)!.c,
			volume: g.reduce((v, r) => v + r.v, 0),
			lastTs: g.at(-1)!.t,
			barsCount: g.length,
		});
	}
	return result;
}
export function fullSample(
	expected: string[],
	daily: Record<string, RthDailyBar[]>,
	evaluated: string[],
) {
	const days = daily[expected[0]]?.slice(-22).map((r) => r.dayKey);
	return (
		!!days &&
		days.length === 22 &&
		expected.length === evaluated.length &&
		new Set(evaluated).size === expected.length &&
		expected.every(
			(s) =>
				evaluated.includes(s) &&
				daily[s]?.length >= 22 &&
				daily[s].slice(-22).every((r, i) => r.dayKey === days[i]),
		)
	);
}
export function limits(
	s: Pick<
		Settings,
		"maxConcurrentPositions" | "maxSectorPositions" | "enabledStrategies"
	>,
) {
	return {
		concurrent: s.maxConcurrentPositions,
		sector: s.maxSectorPositions,
		xsecConcurrent: Math.max(6, s.maxConcurrentPositions),
		xsecEnabled: s.enabledStrategies.includes("xsec_momentum"),
		proxyEnabled: s.enabledStrategies.includes("crypto_proxy_zscore"),
	};
}
// A reader lives for one cycle and one client. It has no order or account methods.
export function createEquitySupply(
	client: IExchangeClient,
	now: number,
	entries: string[],
	long: boolean,
	deriveHourly = false,
) {
	const memo = new Map<string, Promise<Bar[]>>();
	const tickers = new Map<
		string,
		ReturnType<IExchangeClient["getFuturesTicker"]>
	>();
	const stats = { candleReads: 0, tickerReads: 0, reused: 0 };
	async function halves(contract: string) {
		const end = Math.floor(now / (H / 2)) * (H / 2);
		const [old, recent] = await Promise.all([
			bars(contract, "30m", 960, "equityStrategy", end - 960 * (H / 2)),
			bars(contract, "30m", 960),
		]);
		return [...old, ...recent];
	}
	function bars(
		contract: string,
		tf: string,
		limit: number,
		consumer = "equityStrategy",
		end = now,
	): Promise<Bar[]> {
		const step = tf === "1h" ? H : tf === "30m" ? H / 2 : H / 4;
		const cutoff = Math.floor(end / step) * step;
		const size =
			tf === "1h" && entries.includes(contract)
				? Math.max(limit, long ? 650 : 180)
				: limit;
		const key = [contract, tf, cutoff, size].join("|");
		let pending = memo.get(key);
		if (!pending) {
			const direct = () => {
				stats.candleReads++;
				return withConsumer(consumer, async () =>
					closedBars(
						await client.getFuturesCandles(contract, tf, size, 2, {
							endTime: cutoff - 1,
						}),
						step,
						cutoff,
					),
				);
			};
			if (deriveHourly && tf === "1h" && entries.includes(contract)) {
				pending = halves(contract).then((rows) => {
					const hourly: Bar[] = [];
					for (let i = 0; i + 1 < rows.length; i++) {
						const a = rows[i],
							b = rows[i + 1];
						if (a.t % H || b.t !== a.t + H / 2 || a.t + H > cutoff) continue;
						hourly.push({
							t: a.t,
							o: a.o,
							c: b.c,
							h: Math.max(a.h, b.h),
							l: Math.min(a.l, b.l),
							v: a.v + b.v,
						});
					}
					return hourly.length >= size && hourly.at(-1)?.t === cutoff - H
						? hourly.slice(-size)
						: direct();
				}, direct);
			} else pending = direct();
			memo.set(key, pending);
		} else stats.reused++;
		return pending.then((rows) => rows.slice(-limit));
	}
	return {
		stats,
		bars,
		ticker(contract: string) {
			let pending = tickers.get(contract);
			if (!pending) {
				stats.tickerReads++;
				pending = withConsumer("equityStrategy", () =>
					client.getFuturesTicker(contract),
				);
				tickers.set(contract, pending);
			} else stats.reused++;
			return pending;
		},
		async daily(contract: string) {
			return completeDaily(await halves(contract), now);
		},
	};
}
export interface SupplyReport {
	rebalanceExits: string[];
	pausedRebalanceIds: string[];
	scope: string;
	revision: number;
	at: number;
	mode: string;
	directory: string;
	eligible: string[];
	evaluated: string[];
	missing: string[];
	xsec: string;
	window: ReturnType<typeof tradingWindow>;
	proxy: string;
	reads?: ReturnType<typeof createEquitySupply>["stats"];
}
let last: SupplyReport | undefined;
export function publishSupply(report: SupplyReport) {
	if (!last || report.at >= last.at || last.scope !== report.scope)
		last = structuredClone(report);
}
export function supplyStatus(scope: string, revision: number) {
	return last?.scope === scope && last.revision === revision
		? structuredClone(last)
		: null;
}
