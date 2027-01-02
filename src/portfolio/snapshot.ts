import type { GateDiagnostics, GateObservation } from "./gateStudy";
import { closedRegimeCandles } from "../utils/closedRegimeCandles";
import { candleOpenTimeMs } from "../utils/candleTiming";
import { signalLifetime, type SignalBatch, type BridgeEvidence } from "../scanner/portfolioSignals";
import { alignOrderPrice } from "../utils/orderUtils";
import { quantCorrelation } from "../quant/correlation";
import { getSymbolTier } from "../scanner/utils/symbolTier";
import { computeTradeflowFeatures } from "../quant/tradeflowFeatures";
import { computeDynamicVolumeProfile } from "../quant/volumeProfile";
import type { OptionsMacroContext } from "../services/optionsMacroService";
import {
	DEFAULT_ADAPTATION_KNOBS,
	sanitizeKnobs,
	type AdaptationKnobs,
} from "./adaptation";
import {
	type Account,
	type Exposure,
	type HigherTimeframeExhaustion,
	type HoldingAddOption,
	type Policy,
	type Side,
	PORTFOLIO_EXCLUDED_INDEX_SYMBOLS,
	PORTFOLIO_HTF_CAUTION_SCORE_MULT,
	allocate,
	allocateAddition,
	classifyHtfExhaustion,
	digest,
	portfolioPolicy,
	summarize,
} from "./policy";

import { initialRiskDistance } from "./autonomy";
export type StopTightenTier = "breakeven" | "lock_0_5r" | "lock_1r" | "structure";
export type StopTightenTarget = {
	tier: StopTightenTier;
	price: number;
};
export type HoldingFundingCost = {
	/** 当前单期不利资金费率（正数=当前持仓方向支付，负数=收取），小数制如 0.002 表示 0.2% */
	adverseCurrentRate: number | null;
	/** 持仓期间累计估算资金费率支出（%，正数=净支出，负数=净收入） */
	accumulatedPercent: number;
	/** 持仓期间累计结算次数 */
	settlementCount: number;
	/** 已持续持仓小时数 */
	holdingHours: number;
	/** 费率风险等级 */
	level: "normal" | "warning" | "critical";
};

export type HoldingMomentumDecay = {
	stage: "fading" | "stalled";
	heldHours: number;
	unrealizedR: number;
	adverse4h: boolean;
};

export type HoldingProfitControls = {
	unrealizedR: number;
	heldHours?: number;
	canProfitReduce: boolean;
	canProfitClose: boolean;
	canFundingClose?: boolean;
	canDecayReduce?: boolean;
	canDecayClose?: boolean;
	momentumDecay?: HoldingMomentumDecay;
	stopTargets: StopTightenTarget[];
	addOption?: HoldingAddOption;
};

export type Holding = Exposure & {
	uid: string;
	fingerprint: string;
	quantity: number;
	entry: number;
	mark: number;
	stop: number | null;
	takeProfit?: number | null;
	leverage?: number;
	addCount?: number;
	protected: boolean;
	externalObserveOnly?: boolean;
	canExit: boolean;
	profile: string;
	openedAtMs?: number | null;
	lastReduceAtMs?: number | null;
	lastAddAtMs?: number | null;
	lastStopTightenAtMs?: number | null;
	fundingCost?: HoldingFundingCost;
	thesis?: { id: string; invalidAt: number; expires: number; reason: string };
};
export type Reservation = Exposure & {
	limit?: number;
	stop?: number;
	expires?: number;
	id: string;
	remaining: number;
	status: string;
};
export type Market = {
	symbol: string;
	hourly: unknown[];
	observedAt: number;
	bid: number;
	ask: number;
	buyCapacity: number;
	sellCapacity: number;
	tick: number;
	step: number;
	min: number;
	max: number;
	multiplier: number;
	minNotional: number;
	funding: number | null;
	openInterest: number | null;
};
export type SnapshotInput = {
	makerEnabled?: boolean;
	signalBatch?: SignalBatch;
	reviewSignals?: BridgeEvidence[];
	recheck?: import("./review").WaitWindow;
	extraSeries?: Map<string, unknown[]>;
	environment: string;
	epoch: string;
	cycle: string;
	asOf: number;
	policy: Policy;
	account: Account;
	allowed: string[];
	holdings: Holding[];
	orders: Reservation[];
	markets: Market[];
	blocks: string[];
	events: string[];
	exitPermission?: { strategy: string; allowed: boolean };
	optionsMacro?: OptionsMacroContext | null;
	adaptation?: { version: number; knobs: AdaptationKnobs };
};
const hour = 3600000;
const fourHours = 4 * hour;
const HTF_MIN_HOURLY_BARS = 120;
const HTF_MAX_HOURLY_BARS = 240;
/** 单期不利资金费率 >= 0.15% (15 bps) 硬拦截开仓，避免刚建仓即被高额费率抽血 */
const PORTFOLIO_EXTREME_ADVERSE_FUNDING_RATE = 0.0015;
/** 单期不利资金费率 >= 0.05% (5 bps) 施加评分折扣并向模型显式提示费率拖累 */
const PORTFOLIO_WARN_ADVERSE_FUNDING_RATE = 0.0005;
const PORTFOLIO_WARN_FUNDING_SCORE_MULT = 0.85;
export const portfolioQuoteMaxAgeMs = 30000;

/**
 * Aggregate closed 1H candles (120..240 bars = 5..10 days) into UTC-aligned 4H candles
 * to derive Wilder RSI14 and multi-day range percentile without extra exchange requests.
 */
export function computeHigherTimeframeExhaustion(
	closedHourly: any[],
): HigherTimeframeExhaustion | undefined {
	if (!Array.isArray(closedHourly) || closedHourly.length < HTF_MIN_HOURLY_BARS) {
		return undefined;
	}
	const windowBars = closedHourly.slice(-HTF_MAX_HOURLY_BARS);
	const buckets = new Map<number, { count: number; close: number }>();
	let lowWindow = Infinity;
	let highWindow = -Infinity;
	for (const bar of windowBars) {
		const openMs = candleOpenTimeMs(bar);
		const lo = Number(bar.l);
		const hi = Number(bar.h);
		const cl = Number(bar.c);
		if (
			openMs === undefined ||
			!Number.isFinite(lo) ||
			!Number.isFinite(hi) ||
			!Number.isFinite(cl) ||
			cl <= 0
		) {
			return undefined;
		}
		if (lo < lowWindow) lowWindow = lo;
		if (hi > highWindow) highWindow = hi;
		const bucket = Math.floor(openMs / fourHours);
		const prev = buckets.get(bucket);
		buckets.set(bucket, { count: (prev?.count ?? 0) + 1, close: cl });
	}
	const ordered = [...buckets.entries()].sort((a, b) => a[0] - b[0]);
	if (ordered.length > 0 && ordered[0][1].count < 4) {
		ordered.shift();
	}
	const closes = ordered.map(([, b]) => b.close);
	if (closes.length < 20) return undefined;
	const period = 14;
	let avgGain = 0;
	let avgLoss = 0;
	for (let i = 1; i <= period; i++) {
		const diff = closes[i] - closes[i - 1];
		if (diff > 0) avgGain += diff;
		else avgLoss -= diff;
	}
	avgGain /= period;
	avgLoss /= period;
	for (let i = period + 1; i < closes.length; i++) {
		const diff = closes[i] - closes[i - 1];
		avgGain = (avgGain * (period - 1) + (diff > 0 ? diff : 0)) / period;
		avgLoss = (avgLoss * (period - 1) + (diff < 0 ? -diff : 0)) / period;
	}
	const rsi4h =
		avgLoss === 0
			? 100
			: Number((100 - 100 / (1 + avgGain / avgLoss)).toFixed(1));
	const last = Number(windowBars[windowBars.length - 1].c);
	const rangePos10d =
		highWindow > lowWindow
			? Number(
					Math.max(
						0,
						Math.min(1, (last - lowWindow) / (highWindow - lowWindow)),
					).toFixed(4),
				)
			: 0.5;
	return { rsi4h, rangePos10d, windowHours: windowBars.length };
}

function metrics(m: Market, now: number) {
	if (
		!Number.isSafeInteger(m.observedAt) ||
		m.observedAt > now ||
		now - m.observedAt > portfolioQuoteMaxAgeMs
	)
		throw Error("stale_quote");
	if (
		![
			m.bid,
			m.ask,
			m.tick,
			m.step,
			m.min,
			m.max,
			m.multiplier,
			m.minNotional,
		].every((n) => Number.isFinite(n) && n > 0) ||
		m.ask < m.bid
	)
		throw Error("invalid_quote");
	const allClosed = closedRegimeCandles(m.hourly, hour, now, 73);
	const bars = allClosed.slice(-73);
	const htf = computeHigherTimeframeExhaustion(allClosed);
	const last = Number(bars[72].c);
	const change = (n: number) => last / Number(bars[72 - n].c) - 1;
	const ranges = bars
		.slice(1)
		.map(
			(b, i) =>
				Math.max(Number(b.h), Number(bars[i].c)) -
				Math.min(Number(b.l), Number(bars[i].c)),
		);
	const atr = ranges.slice(-14).reduce((s, v) => s + v, 0) / 14;
	let ema20 = Number(bars[0].c);
	const k20 = 2 / 21;
	for (let i = 1; i < bars.length; i++) {
		ema20 = Number(bars[i].c) * k20 + ema20 * (1 - k20);
	}
	const volatilityRank = ranges.filter((n) => n <= ranges[71]).length / 72;
	const spreadBps = ((m.ask - m.bid) * 20000) / (m.ask + m.bid);
	const vp = computeDynamicVolumeProfile(bars, {
		intervalSec: 3600,
		atr,
		price: last,
	});
	const flow = computeTradeflowFeatures(bars, 3600, { atr });
	const microstructure =
		vp || flow.available
			? {
					...(vp
						? {
								vp: {
									location: vp.location,
									pocMigration: vp.pocMigration,
									valueAreaShift: vp.valueAreaShift,
									event: vp.event,
									distancePocAtr: vp.distancePocAtr,
									distanceVahAtr: vp.distanceVahAtr,
									distanceValAtr: vp.distanceValAtr,
								},
							}
						: {}),
					...(flow.available
						? {
								flow: {
									divergence: flow.divergence,
									imbalance1h: flow.windows["1h"]?.imbalance ?? null,
									imbalance4h: flow.windows["4h"]?.imbalance ?? null,
									imbalance24h: flow.windows["24h"]?.imbalance ?? null,
									bullishPivotDiv: flow.pivots?.bullishDivergence ?? false,
									bearishPivotDiv: flow.pivots?.bearishDivergence ?? false,
								},
							}
						: {}),
				}
			: undefined;
	return {
		symbol: m.symbol,
		hourlyHash: digest(bars),
		closedThrough: Math.floor(now / hour) * hour,
		observedAt: m.observedAt,
		return4h: change(4),
		return24h: change(24),
		volatilityRank,
		atr,
		ema20,
		last,
		spreadBps,
		funding: m.funding,
		openInterest: m.openInterest,
		low: Math.min(...bars.slice(-6).map((b) => Number(b.l))),
		high: Math.max(...bars.slice(-6).map((b) => Number(b.h))),
		low12: Math.min(...bars.slice(-12).map((b) => Number(b.l))),
		high12: Math.max(...bars.slice(-12).map((b) => Number(b.h))),
		...(htf ? { htf } : {}),
		...(microstructure ? { microstructure } : {}),
	};
}
function freeze<T>(v: T): T {
	if (v && typeof v === "object") {
		for (const child of Object.values(v)) freeze(child);
		Object.freeze(v);
	}
	return v;
}
export async function buildPortfolioSnapshot(
	raw: SnapshotInput,
	marketGate?: (
		symbol: string,
		side: Side,
		margin: number,
		leverage: number,
		study?: GateDiagnostics,
	) => Promise<string | null>,
) {
	const {
		environment,
		epoch,
		cycle,
		asOf,
		account,
		holdings,
		orders,
		markets,
		events,
	} = structuredClone(raw);
	const policy = portfolioPolicy.parse(raw.policy);
	const knobs = raw.adaptation?.knobs
		? sanitizeKnobs(raw.adaptation.knobs)
		: DEFAULT_ADAPTATION_KNOBS;
	const adaptation = raw.adaptation
		? { version: Math.max(1, Math.floor(raw.adaptation.version || 1)), knobs }
		: undefined;
	if (!environment || !epoch || !cycle || !Number.isSafeInteger(asOf))
		throw Error("snapshot_identity");
	const blocks = new Set(raw.blocks);
	const unique = (ids: string[]) =>
		ids.every(Boolean) && new Set(ids).size === ids.length;
	if (
		!unique(holdings.map((p) => p.uid)) ||
		!unique(orders.map((o) => o.id)) ||
		!unique(markets.map((m) => m.symbol))
	)
		throw Error("duplicate_identity");
	const bySymbol = (a: { symbol: string }, b: { symbol: string }) =>
		a.symbol.localeCompare(b.symbol);
	holdings.sort((a, b) => a.uid.localeCompare(b.uid));
	orders.sort((a, b) => a.id.localeCompare(b.id));
	markets.sort(bySymbol);
	if (
		!Number.isSafeInteger(account.asOf) ||
		account.asOf > asOf ||
		asOf - account.asOf > 30000
	)
		blocks.add("stale_account");
	if (account.blocked) blocks.add("account_blocked");
	if (
		account.held !== holdings.length ||
		account.reserved !== orders.length ||
		account.aiHeld !== holdings.filter((p) => p.owner === "ai" || p.owner === "scanner").length ||
		account.aiReserved !== orders.filter((o) => o.owner === "ai").length
	)
		blocks.add("count_mismatch");
	if (holdings.some((p) => !p.externalObserveOnly && (!p.protected || !p.stop || p.owner === "unknown")))
		blocks.add("unverified_position");
	if (orders.some((o) => o.owner === "unknown" || o.status === "uncertain"))
		blocks.add("unverified_order");
	const book = [...holdings, ...orders];
	const totals = summarize(book);
	const allowed = [...new Set(raw.allowed)].sort();
	const excluded: { symbol: string; reason: string }[] = [];
	const series = new Map(markets.map((m) => [m.symbol, m.hourly]));
	for (const [symbol,bars] of raw.extraSeries ?? []) if (!series.has(symbol)) series.set(symbol,bars);
	const facts = new Map<string, ReturnType<typeof metrics>>();
	for (const m of markets) {
		try {
			facts.set(m.symbol, metrics(m, asOf));
		} catch {
			excluded.push({ symbol: m.symbol, reason: "market_unverified" });
		}
	}
	for (const symbol of allowed)
		if (!series.has(symbol))
			excluded.push({ symbol, reason: "missing_market" });
	const pool = [...facts.values()].filter((f) => allowed.includes(f.symbol));
	const coverage = pool.length / Math.max(1, allowed.length);
	const btc = facts.get("BTC"),
		eth = facts.get("ETH");
	if (!btc || !eth || coverage < 0.8) blocks.add("market_coverage");
	const breadth = pool.length
		? pool.filter((f) => f.return24h > 0).length / pool.length
		: null;
	const universe = [...facts.values()].map((f) => ({
		...f,
		relative24h: btc ? f.return24h - btc.return24h : null,
	}));
	// Keep the full universe for breadth, coverage and exposure. Only a fresh
	// bridge candidate may authorize an event entry, never an unrelated symbol.
	const signals = raw.signalBatch?.signals ?? raw.reviewSignals;
	const entries = [];
	for (const m of markets) {
		const f = facts.get(m.symbol);
		if (!f || !allowed.includes(m.symbol) || (raw.recheck && m.symbol !== raw.recheck.symbol)) continue;
		const reject = (reason: string) =>
			excluded.push({ symbol: m.symbol, reason });
		const signal = signals?.find(e => e.symbol === m.symbol);
		if (signals && !signal) continue;
		if (signal?.readOnly && policy.mode === "execute") {
			reject("signal_read_only");
			continue;
		}
		if (!signal && PORTFOLIO_EXCLUDED_INDEX_SYMBOLS.has(m.symbol.toUpperCase())) {
			reject("index_symbol");
			continue;
		}
		if (book.some((p) => p.symbol === m.symbol)) {
			reject("occupied");
			continue;
		}
		if (f.spreadBps > policy.maxSpreadBps) {
			reject("spread");
			continue;
		}
		if ((!signal && f.return4h * f.return24h <= 0) || f.atr <= 0) {
			reject("trend_conflict");
			continue;
		}
		const side: Side = signal?.side ?? (f.return24h > 0 ? "long" : "short");
		const long = side === "long";
		const entry = long ? m.ask : m.bid;
		const dirSign = long ? 1 : -1;
		const extFromEma = (f.last - f.ema20) * dirSign;
		const extAtr = extFromEma / Math.max(f.atr, 1e-9);
		const extPct = extFromEma / Math.max(f.last, 1e-9);
		// Anti-chase guard for periodic entries: block late vertical chases (>8% 24h, >antiChase4hPct 4h,
		// or >2.5x ATR AND >2.5% stretched beyond 1H EMA20) while allowing normal trend pullbacks.
		if (
			!signal &&
			(!raw.recheck || raw.recheck.kind === "entry_window") &&
			(dirSign * f.return24h > 0.08 ||
				dirSign * f.return4h > knobs.antiChase4hPct ||
				(extAtr > 2.5 && extPct > 0.025))
		) {
			reject("overextended");
			continue;
		}
		const htfTier = !signal ? classifyHtfExhaustion(side, f.htf) : "ok";
		if (htfTier === "blocked") {
			reject("htf_exhausted");
			continue;
		}
		const gtxOnly = htfTier === "caution_gtx_only";
		const w = raw.recheck;
		if (w && (side !== w.side || asOf >= w.until || !(entry >= w.low && entry <= w.high))) {
			reject("wait_scope");
			continue;
		}
		const minStopDist = Math.max(1.8 * f.atr, Math.min(3.5 * f.atr, entry * 0.015));
		const computeStopCandidate = (rawAnchor: number) => {
			const floored = long
				? Math.min(rawAnchor, entry - minStopDist)
				: Math.max(rawAnchor, entry + minStopDist);
			const aligned = alignOrderPrice(floored, m.tick, long ? "up" : "down");
			const dist = (entry - aligned) * (long ? 1 : -1);
			return { stop: aligned, distance: dist };
		};
		let chosenStop = computeStopCandidate(long ? f.low12 : f.high12);
		// Secondary 6H raised/lowered structure fallback: after a V-bottom impulse rally where low12/high12
		// is > 4.5*ATR away, allow the recent 6H consolidation base (f.low/f.high) if it forms a strictly
		// raised higher-low (long) or lower-high (short) on the trend-support side of EMA20 within [minStopDist, 4.5*ATR].
		if (chosenStop.distance > 4.5 * f.atr) {
			const hasRaisedBase = long
				? f.low > f.low12 && entry >= f.ema20
				: f.high < f.high12 && entry <= f.ema20;
			if (hasRaisedBase) {
				const secondary = computeStopCandidate(long ? f.low : f.high);
				if (secondary.distance > 0 && secondary.distance <= 4.5 * f.atr) {
					chosenStop = secondary;
				}
			}
		}
		const { stop, distance } = chosenStop;
		if (!(distance > 0 && distance <= 4.5 * f.atr)) {
			reject("structure");
			continue;
		}
		const q = {
			symbol: m.symbol,
			side,
			entry,
			stop,
			capacity: long ? m.buyCapacity : m.sellCapacity,
			step: m.step,
			min: m.min,
			max: m.max,
			multiplier: m.multiplier,
			minNotional: m.minNotional,
			spreadBps: f.spreadBps,
		};
		const correlation = await quantCorrelation(
			q,
			book,
			async (symbol) => series.get(symbol) ?? [],
			asOf,
		);
		const budget = allocate(
			policy,
			account,
			book,
			q,
			correlation.usedRisk,
			"normal",
			knobs.riskScale,
		);
		const adverseFundingRate = f.funding !== null ? dirSign * f.funding : null;
		if (
			adverseFundingRate !== null &&
			adverseFundingRate >= PORTFOLIO_EXTREME_ADVERSE_FUNDING_RATE
		) {
			reject("adverse_funding");
			continue;
		}
		const adverseFundingBps =
			adverseFundingRate !== null &&
			adverseFundingRate >= PORTFOLIO_WARN_ADVERSE_FUNDING_RATE
				? Number((adverseFundingRate * 10000).toFixed(2))
				: undefined;
		const fundingScoreMult =
			adverseFundingBps !== undefined ? PORTFOLIO_WARN_FUNDING_SCORE_MULT : 1;
		const rawAbs = dirSign * f.return24h;
		const rawRel = dirSign * (f.return24h - (btc?.return24h ?? 0));
		const atrPct = Math.max(f.atr / Math.max(f.last, 1e-9), 0.005);
		const volNormAbs = rawAbs / atrPct;
		const volNormRel = rawRel / atrPct;
		// Blend absolute volatility-normalized trend strength (65%) with BTC-relative strength (35%),
		// and use pure absolute trend strength for BTC itself so BTC and BTC-led majors are never zeroed or penalized negative.
		const trendStrength =
			m.symbol === "BTC" ? volNormAbs : 0.65 * volNormAbs + 0.35 * volNormRel;
		const extPenalty = 1 / (1 + Math.max(0, extAtr - 0.5) * 0.5);
		const htfScoreMult = gtxOnly ? PORTFOLIO_HTF_CAUTION_SCORE_MULT : 1;
		const score = signal
			? (signal.score / 100) * fundingScoreMult
			: trendStrength > 0
				? trendStrength * extPenalty * htfScoreMult * fundingScoreMult
				: trendStrength;
		const id = digest([cycle, m.symbol, side, f.hourlyHash, entry, stop]).slice(
			0,
			24,
		);
		// Allow up to 0.75% (capped at 25% of stop distance) so normal 6-16s LLM latency
		// does not falsely abort valid IOC entries on active altcoins while still preventing chase,
		// and offers a realistic pullback makerPrice (~half band) for passive GTX resting orders.
		const band = Math.min(distance * 0.25, entry * 0.0075);
		// Only offer a maker quote within the original approved price band.
		const passive = alignOrderPrice(long ? Math.min(m.bid, entry - band / 2) : Math.max(m.ask, entry + band / 2),
			m.tick, long ? "down" : "up");
		const gtx = (!w || (w.kind === "entry_window" && passive >= w.low && passive <= w.high))
			&& policy.resting && raw.makerEnabled !== false && !raw.reviewSignals && passive >= entry - band && passive <= entry + band &&
			(long ? passive < entry && passive > stop : passive > entry && passive < stop);
		if (gtxOnly && !gtx) {
			reject("htf_exhausted");
			continue;
		}
		entries.push({
			...(gtx ? { makerPrice: passive } : {}),
			...(gtxOnly ? { gtxOnly: true as const } : {}),
			...(adverseFundingBps !== undefined ? { adverseFundingBps } : {}),
			id,
			quote: q,
			...(signal ? {signalId: signal.signalId} : {}),
			score,
			range: [Math.max(entry - band, w?.low ?? 0), Math.min(entry + band, w?.high ?? Infinity)],
			profile: "medium_term" as const,
			ruleId: "wait-" + id,
			groupUsed: correlation.usedRisk,
			correlationMissing: correlation.pairs.some(p => p.directional === null),
			members: correlation.members,
			budget,
		});
	}
	entries.sort(
		(a, b) =>
			b.score - a.score ||
			a.quote.spreadBps - b.quote.spreadBps ||
			bySymbol(a.quote, b.quote),
	);
	const isMajorEntry = (c: { quote: { symbol: string } }) =>
		getSymbolTier(c.quote.symbol) === "major";
	// Check the next ranked names too, so a rejected leader cannot consume a shortlist slot.
	// Bound I/O to six per side and six concurrent reads, preserving deterministic ranking,
	// while reserving 1 slot per side for the top eligible major symbol so BTC/ETH/SOL/BNB are never crowded out.
	const gateObservations: GateObservation[] = [];
	if (marketGate && policy.mode === "execute" && !blocks.size) {
		const eligible = entries.filter((c) => c.budget.ok);
		const pool = (["long", "short"] as const).flatMap((side) => {
			const sideEligible = eligible.filter((c) => c.quote.side === side);
			const top = sideEligible.slice(0, 6);
			if (top.length === 6 && !top.some(isMajorEntry)) {
				const topMajor = sideEligible.slice(6).find((c) => isMajorEntry(c) && c.score > 0);
				if (topMajor && !top[5].signalId) top[5] = topMajor;
			}
			return top;
		});
		const reasons = new Map<string, string | null>();
		const studies = new Map<string, GateDiagnostics>();
		for (let start = 0; start < pool.length; start += 6) {
			await Promise.all(
				pool.slice(start, start + 6).map(async ({ quote, budget }) => {
					if (!budget.ok) return;
					const study: GateDiagnostics = {};
					studies.set(quote.symbol, study);
					try {
						reasons.set(
							quote.symbol,
							await marketGate(
								quote.symbol,
								quote.side,
								budget.margin,
								budget.leverage,
								study,
							),
						);
					} catch {
						reasons.set(quote.symbol, "check_failed");
					}
				}),
			);
		}
		// Rank order must be independent of the completion order of concurrent reads.
		for (const {quote, range} of entries) {
			const diagnostics = studies.get(quote.symbol);
			if (diagnostics) gateObservations.push({
				symbol:quote.symbol, side:quote.side, entry:quote.entry, range:[range[0],range[1]],
				reason:reasons.get(quote.symbol) ?? null, diagnostics,
			});
		}
		for (let i = entries.length - 1; i >= 0; --i) {
			const { quote, budget } = entries[i];
			const reason = !budget.ok
				? budget.reason === "group" && entries[i].correlationMissing ? "group_data_missing" : budget.reason
				: reasons.has(quote.symbol)
					? reasons.get(quote.symbol)
					: "shortlist";
			if (reason) {
				excluded.push({ symbol: quote.symbol, reason });
				entries.splice(i, 1);
			}
		}
	}
	const candidates: typeof entries = [];
	for (const side of ["long", "short"]) {
		const ranked = entries.filter((c) => c.quote.side === side);
		const chosen: typeof entries = [];
		for (const c of ranked) {
			if (chosen.length === 3) break;
			const corr = await quantCorrelation(
				c.quote,
				chosen.map((p) => ({ ...p.quote, notional: 0, risk: 0 })),
				async (s) => series.get(s) ?? [],
				asOf,
			);
			if (corr.members.length === 1) chosen.push(c);
		}
		for (const c of ranked) {
			if (!chosen.includes(c) && chosen.length < 3) chosen.push(c);
		}
		// Reserve 1 shortlist slot for the highest-scoring eligible major symbol if none made the top 3
		// (only replacing a non-signal 3rd slot, never relaxing any risk or budget rule).
		if (chosen.length === 3 && !chosen.some(isMajorEntry)) {
			const topMajor = ranked.find((c) => !chosen.includes(c) && isMajorEntry(c) && c.score > 0);
			if (topMajor && !chosen[2].signalId) {
				chosen[2] = topMajor;
			}
		}
		for (const c of ranked) {
			if (!chosen.includes(c)) {
				excluded.push({ symbol: c.quote.symbol, reason: "shortlist" });
			}
		}
		candidates.push(...chosen);
	}
	const marketBySymbol = new Map(markets.map((m) => [m.symbol, m]));
	const hasAiRestingOrder = orders.some(
		(o) => o.owner === "ai" && o.status === "resting",
	);
	const reviews = await Promise.all(
		holdings.map(async (p) => {
			const f = facts.get(p.symbol);
			const m = marketBySymbol.get(p.symbol);
			const sign = p.side === "long" ? 1 : -1;
			const long = p.side === "long";
			const broken =
				!!f && !!p.thesis && sign * (f.last - p.thesis.invalidAt) <= 0;
			const heldMs =
				typeof p.openedAtMs === "number" && Number.isSafeInteger(p.openedAtMs) && p.openedAtMs > 0 && p.openedAtMs <= asOf
					? asOf - p.openedAtMs
					: Number.NaN; // Missing or impossible timestamps cannot authorize time-based actions.
			const sinceLastReduceMs =
				typeof p.lastReduceAtMs === "number" && Number.isFinite(p.lastReduceAtMs)
					? Math.max(0, asOf - p.lastReduceAtMs)
					: Infinity;
			const sinceLastAddMs =
				typeof p.lastAddAtMs === "number" && Number.isFinite(p.lastAddAtMs)
					? Math.max(0, asOf - p.lastAddAtMs)
					: Infinity;
			const sinceLastStopTightenMs =
				typeof p.lastStopTightenAtMs === "number" &&
				Number.isFinite(p.lastStopTightenAtMs)
					? Math.max(0, asOf - p.lastStopTightenAtMs)
					: Infinity;
			const thesisExpired = !!p.thesis && p.thesis.expires <= asOf;
			const atrPct = f ? f.atr / Math.max(f.last, 1e-9) : 0;
			const initialRiskDist = initialRiskDistance(p);
			const unrealizedR =
				initialRiskDist > 0 ? (sign * (p.mark - p.entry)) / initialRiskDist : 0;
			const adverseCurrentRate =
				p.fundingCost?.adverseCurrentRate ??
				(f?.funding != null ? sign * f.funding : null);
			const accumulatedFundingPct = p.fundingCost?.accumulatedPercent ?? 0;
			const stillPayingFunding =
				adverseCurrentRate !== null &&
				adverseCurrentRate >= PORTFOLIO_WARN_ADVERSE_FUNDING_RATE;
			const extremeAdverseFunding =
				adverseCurrentRate !== null &&
				adverseCurrentRate >= PORTFOLIO_EXTREME_ADVERSE_FUNDING_RATE;
			// 资金费率持续失血且浮盈未达高止盈线时，开放受控减仓/平仓权限，避免被高额反向费率反复吞噬
			const fundingWeakening =
				unrealizedR < knobs.profitCloseMinR &&
				((accumulatedFundingPct >= 1.0 && (stillPayingFunding || unrealizedR <= 0.5)) ||
					(accumulatedFundingPct >= 0.6 && extremeAdverseFunding && unrealizedR <= 0.8));
			const canFundingClose =
				(accumulatedFundingPct >= 1.0 && extremeAdverseFunding && unrealizedR <= 0.5) ||
				(accumulatedFundingPct >= 2.0 && stillPayingFunding && unrealizedR <= 1.0);
			// Require a material adverse 4H move (>= max(0.5%, 0.5x 1H ATR%)) after >= 4h holding
			// (or thesis expiry / severe funding bleed), plus a 4h reduce cooldown and non-dust slice guard.
			const adverse4h = !!f && sign * f.return4h < -Math.max(0.005, 0.5 * atrPct);
			const rawWeakening =
				!!f && (thesisExpired || (heldMs >= 4 * hour && adverse4h) || fundingWeakening);
			const validSize = Number.isFinite(p.notional) && p.notional > 0;
			const reductionSizeAllowed = validSize && p.notional * 0.25 >= 6 && p.notional * 0.75 >= 10;
			const reduceEligible = sinceLastReduceMs >= 4 * hour && reductionSizeAllowed;
			const weakening = rawWeakening && reduceEligible;
			const manageable = p.owner === "ai" && p.canExit && p.protected;

			// Compute bounded-autonomy profit management & pyramiding options for manageable AI positions.
			let profitControls: HoldingProfitControls | undefined;
			if (manageable && f) {
				if (initialRiskDist > 0) {
					const canProfitReduce =
						unrealizedR >= knobs.profitReduceMinR &&
						sinceLastReduceMs >= 2 * hour && reductionSizeAllowed;
					const canProfitClose = unrealizedR >= knobs.profitCloseMinR;
					const adverseOrFlat4h = adverse4h || sign * f.return4h <= 0;
					// 持仓入场后长期未走出正向动能或持续逆向失血时，解锁受控减仓/平仓权，避免被迫连续 HOLD 坐等打满止损
					const canDecayReduce =
						reduceEligible &&
						((heldMs >= 4 * hour && unrealizedR <= -0.25 && adverseOrFlat4h) ||
							(heldMs >= 8 * hour && unrealizedR <= 0.15 && sign * f.return4h < 0));
					const canDecayClose =
						(heldMs >= 6 * hour && unrealizedR <= -0.45 && adverseOrFlat4h) ||
						(heldMs >= 12 * hour && unrealizedR <= -0.2 && adverseOrFlat4h) ||
						// Only an uneconomic slice qualifies for this fallback. Cooldown cannot authorize a full exit.
						(Number.isFinite(heldMs) && rawWeakening && validSize && !reductionSizeAllowed && unrealizedR <= -0.35);
					const momentumDecay: HoldingMomentumDecay | undefined =
						canDecayClose || canDecayReduce
							? {
									stage: canDecayClose ? "stalled" : "fading",
									heldHours: Number((heldMs / hour).toFixed(2)),
									unrealizedR: Number(unrealizedR.toFixed(3)),
									adverse4h,
								}
							: undefined;

					const stopTargets: StopTightenTarget[] = [];
					if (
						m &&
						typeof p.stop === "number" &&
						Number.isFinite(p.stop) &&
						p.stop > 0 &&
						sinceLastStopTightenMs >= 30 * 60_000
					) {
						const minImprove = Math.max(
							m.tick * 2,
							initialRiskDist * 0.2,
							p.mark * 0.0015,
						);
						const rawCandidates: Array<{ tier: StopTightenTier; raw: number; ok: boolean }> = [
							{
								tier: "breakeven",
								raw: p.entry + sign * p.entry * 0.0012,
								ok: unrealizedR >= knobs.breakevenMinR,
							},
							{
								tier: "lock_0_5r",
								raw: p.entry + sign * initialRiskDist * 0.5,
								ok: unrealizedR >= Math.max(1.2, knobs.breakevenMinR + 0.4),
							},
							{
								tier: "lock_1r",
								raw: p.entry + sign * initialRiskDist * 1.0,
								ok: unrealizedR >= knobs.profitCloseMinR,
							},
							{
								tier: "structure",
								raw: long ? f.low : f.high,
								ok: unrealizedR >= knobs.profitReduceMinR,
							},
						];
						const seenPrices = new Set<number>();
						for (const item of rawCandidates) {
							if (!item.ok || !Number.isFinite(item.raw) || !(item.raw > 0)) continue;
							const aligned = alignOrderPrice(item.raw, m.tick, long ? "down" : "up");
							const strictlyTighter = long
								? aligned > p.stop + minImprove
								: aligned < p.stop - minImprove;
							const safelyBuffered = long
								? aligned <= p.mark * 0.998
								: aligned >= p.mark * 1.002;
							if (strictlyTighter && safelyBuffered && !seenPrices.has(aligned)) {
								seenPrices.add(aligned);
								stopTargets.push({ tier: item.tier, price: aligned });
							}
						}
					}

					let addOption: HoldingAddOption | undefined;
					const addCount = Math.max(0, Math.floor(Number(p.addCount ?? 0)));
					if (
						m &&
						knobs.pyramidAddEnabled &&
						!blocks.size &&
						!hasAiRestingOrder &&
						unrealizedR >= knobs.pyramidAddMinR &&
						heldMs >= hour &&
						sinceLastAddMs >= 2 * hour &&
						addCount < 2 &&
						typeof p.leverage === "number" &&
						p.leverage > 0
					) {
						const beStopRaw = p.entry + sign * p.entry * 0.0012;
						const curStop = typeof p.stop === "number" && p.stop > 0 ? p.stop : beStopRaw;
						const bestStopRaw = long
							? Math.max(curStop, beStopRaw)
							: Math.min(curStop, beStopRaw);
						const alignedAddStop = alignOrderPrice(
							bestStopRaw,
							m.tick,
							long ? "down" : "up",
						);
						const addEntry = long ? m.ask : m.bid;
						const stopSafe = long
							? alignedAddStop <= p.mark * 0.997 && alignedAddStop < addEntry
							: alignedAddStop >= p.mark * 1.003 && alignedAddStop > addEntry;
						if (stopSafe) {
							const addQuote = {
								symbol: p.symbol,
								side: p.side,
								entry: addEntry,
								stop: alignedAddStop,
								capacity: long ? m.buyCapacity : m.sellCapacity,
								step: m.step,
								min: m.min,
								max: m.max,
								multiplier: m.multiplier,
								minNotional: m.minNotional,
								spreadBps: f.spreadBps,
							};
							const correlation = await quantCorrelation(
								addQuote,
								book,
								async (sym) => series.get(sym) ?? [],
								asOf,
							);
							const opt = allocateAddition(
								policy,
								account,
								book,
								{
									symbol: p.symbol,
									side: p.side,
									quantity: p.quantity,
									notional: p.notional,
									leverage: p.leverage,
									addCount,
								},
								addQuote,
								correlation.usedRisk,
								2,
								knobs.riskScale,
							);
							if (opt) addOption = opt;
						}
					}

					profitControls = {
						unrealizedR,
						...(Number.isFinite(heldMs)
							? { heldHours: Number((heldMs / hour).toFixed(2)) }
							: {}),
						canProfitReduce,
						canProfitClose,
						...(canFundingClose ? { canFundingClose: true } : {}),
						...(canDecayReduce ? { canDecayReduce: true } : {}),
						...(canDecayClose ? { canDecayClose: true } : {}),
						...(momentumDecay ? { momentumDecay } : {}),
						stopTargets,
						...(addOption ? { addOption } : {}),
					};
				}
			}

			return {
				...p,
				manageable,
				evidenceId: "position-" + p.uid,
				exitEvidence: broken
					? "invalidated"
					: weakening
						? "weakening"
						: f
							? "intact"
							: "unknown",
				...(profitControls ? { profitControls } : {}),
			};
		}),
	);
	const base = {
		version: 1 as const,
		...(raw.recheck ? {recheck: structuredClone(raw.recheck)} : {}),
		...(raw.reviewSignals ? {reviewSignals: structuredClone(raw.reviewSignals)} : {}),
		...(raw.signalBatch ? {signalBatch: structuredClone(raw.signalBatch)} : {}),
		exitPermission: raw.exitPermission ? { ...raw.exitPermission } : null,
		environment,
		epoch,
		cycle,
		asOf,
		expiresAt: Math.min(asOf + policy.ttlSeconds * 1000,
			raw.signalBatch ? raw.signalBatch.closedAt + signalLifetime : Infinity, raw.recheck?.until ?? Infinity),
		policy,
		policyHash: digest(policy),
		...(adaptation ? { adaptation } : {}),
		account,
		totals,
		holdings: reviews,
		orders,
		allowed,
		coverage,
		breadth,
		universe,
		candidates,
		excluded,
		events,
		...(gateObservations.length ? {gateObservations} : {}),
		...(raw.optionsMacro &&
		Number.isSafeInteger(raw.optionsMacro.observedAtMs) &&
		raw.optionsMacro.observedAtMs <= asOf &&
		asOf - raw.optionsMacro.observedAtMs <= 300_000
			? { optionsMacro: structuredClone(raw.optionsMacro) }
			: {}),
		blocks: [...blocks].sort(),
	};
	return freeze({ ...base, snapshotId: digest(base) });
}
export type PortfolioSnapshot = Awaited<
	ReturnType<typeof buildPortfolioSnapshot>
>;
