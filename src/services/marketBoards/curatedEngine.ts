import {
	MAX_FUNDING_AGE_MS,
	MAX_LEG_SKEW_MS,
	MAX_QUOTE_AGE_MS,
	recent,
} from "./publicFeeds";
import type {
	BoardCategory,
	CrossBoardCategory,
	CrossExchangeArbRow,
	CrossScenarioAccountingInput,
	CrossScenarioAccountingResult,
	CuratedAlternateDirection,
	CuratedMeta,
	CuratedQualityTier,
	DiscreteFundingEvent,
	MarketBoardRow,
} from "./types";

export const CURATED_RULE_VERSION = "curated-v2.1a-2";
const DEFAULT_FEE_BPS_PER_LEG = 3; // 4 legs = 12 bps total when using orderbook bid/ask directly
const DEFAULT_REF_NOTIONAL_USDT = 1000;
const NEXT_WINDOW_HOURS = 8;

// 10^12 fixed-point decimal scale parsed from normalized decimal strings (no `value * scale` float drift).
// Preserves full precision for micro-cap meme prices (e.g. 0.0000004), funding rates (0.0000125),
// and large unit quantities (e.g. 1e9+ contracts) without IEEE-754 overflow.
const DEC_DIGITS = 12;
const DECIMAL_SCALE = 10n ** BigInt(DEC_DIGITS);

function parseDecimalToScaled(value: number): bigint {
	if (!Number.isFinite(value) || value === 0) return 0n;
	const negative = value < 0;
	const abs = Math.abs(value);
	// Convert finite JS number into exact decimal representation (handles scientific notation like 4e-7 or 1e+12)
	const str = abs.toExponential(15);
	const [mantissa, expStr] = str.split("e");
	const exp = Number.parseInt(expStr, 10);
	const [intPart, fracPart = ""] = mantissa.split(".");
	const digits = intPart + fracPart;
	const shift = exp - fracPart.length + DEC_DIGITS;

	let result: bigint;
	if (shift >= 0) {
		result = BigInt(digits) * (10n ** BigInt(shift));
	} else {
		const cut = -shift;
		if (cut > digits.length) {
			result = 0n;
		} else {
			const head = digits.slice(0, digits.length - cut) || "0";
			const nextDigit = Number(digits[digits.length - cut] || "0");
			result = BigInt(head) + (nextDigit >= 5 ? 1n : 0n);
		}
	}
	return negative ? -result : result;
}

function divRoundHalfAway(num: bigint, den: bigint): bigint {
	if (den === 0n) return 0n;
	const negative = (num < 0n) !== (den < 0n);
	const absNum = num < 0n ? -num : num;
	const absDen = den < 0n ? -den : den;
	const q = absNum / absDen;
	const r = absNum % absDen;
	const rounded = r * 2n >= absDen ? q + 1n : q;
	return negative ? -rounded : rounded;
}

function mulScaled(a: bigint, b: bigint): bigint {
	return divRoundHalfAway(a * b, DECIMAL_SCALE);
}

function fromScaled(scaled: bigint, digits = 4): number {
	const factor = 10n ** BigInt(digits);
	const rounded = divRoundHalfAway(scaled * factor, DECIMAL_SCALE);
	return Number(rounded) / (10 ** digits);
}

function roundDecimal(value: number, digits = 4): number {
	if (!Number.isFinite(value)) return 0;
	const factor = 10 ** digits;
	return Math.round((value + Number.EPSILON) * factor) / factor;
}

/**
 * Exact discrete cross-venue scenario accounting (v2 Section 4.2).
 *
 * - Entry/exit prices MUST already be orderbook ask/bid or VWAP; NEVER double-counts spread.
 * - Funding events are accumulated strictly for `entryTimeMs < settlementTimeMs <= exitTimeMs`.
 *   Future settlements occurring after `exitTimeMs` are excluded and counted separately.
 * - Long direction sign is +1 (`-1 * notional * rate`), short direction sign is -1 (`+1 * notional * rate`).
 * - Break-even evaluates realized scenario `pricePnl` + cumulative discrete funding against fees/slippage
 *   (NEVER counting unrealized entry spread as full income when legs do not fully converge!).
 */
export function computeCrossLegScenarioAccounting(
	input: CrossScenarioAccountingInput,
): CrossScenarioAccountingResult {
	const qL = Math.max(0, Number(input.longQty) || 0);
	const qS = Math.max(0, Number(input.shortQty ?? input.longQty) || 0);
	const longEntry = Number(input.longEntryPrice);
	const shortEntry = Number(input.shortEntryPrice);
	const longExit = Number(input.longExitPrice);
	const shortExit = Number(input.shortExitPrice);
	const feeBps = Math.max(0, Number(input.feeBpsPerLeg) || 0);

	const midSum = shortEntry + longEntry;
	const entrySpreadBps = midSum > 0 && Number.isFinite(midSum)
		? roundDecimal(((shortEntry - longEntry) * 20_000) / midSum, 2)
		: 0;

	const qLScaled = parseDecimalToScaled(qL);
	const qSScaled = parseDecimalToScaled(qS);
	const lEntryS = parseDecimalToScaled(longEntry);
	const sEntryS = parseDecimalToScaled(shortEntry);
	const lExitS = parseDecimalToScaled(longExit);
	const sExitS = parseDecimalToScaled(shortExit);

	const longPnlS = mulScaled(qLScaled, lExitS - lEntryS);
	const shortPnlS = mulScaled(qSScaled, sEntryS - sExitS);
	const pricePnlS = longPnlS + shortPnlS;

	// 4-leg gross notional for fee calculation: long entry + short entry + long exit + short exit
	const grossFourLegNotionalS =
		mulScaled(qLScaled, lEntryS) +
		mulScaled(qSScaled, sEntryS) +
		mulScaled(qLScaled, lExitS) +
		mulScaled(qSScaled, sExitS);

	// fee = -grossFourLegNotional * (feeBps / 10_000)
	const feeScaled = -divRoundHalfAway(grossFourLegNotionalS * parseDecimalToScaled(feeBps), 10_000n * DECIMAL_SCALE);
	const extraSlippageS = -parseDecimalToScaled(Math.max(0, Number(input.extraSlippageUsdt) || 0));

	// Sort funding events chronologically and include strictly (entryTimeMs, exitTimeMs]
	const sortedEvents = [...(input.fundingEvents || [])].sort(
		(a, b) => a.settlementTimeMs - b.settlementTimeMs,
	);
	let fundingTotalS = 0n;
	let includedFundingEvents = 0;
	let excludedFutureFundingEvents = 0;
	let runningFundingS = 0n;
	let maxAdvanceS = 0n;

	// Break-even requires scenario pricePnl + cumulative funding >= total fees + slippage
	// (NEVER assuming entry spread is realized when legs only partially converge!)
	const costToRecoverS = -feeScaled - extraSlippageS - pricePnlS;
	let discreteBreakEvenEventIndex: number | null = costToRecoverS <= 0n ? 0 : null;
	let revertedNegativeAfterBreakEven = false;

	for (const ev of sortedEvents) {
		if (!Number.isFinite(ev.settlementTimeMs) || !Number.isFinite(ev.notionalUsdt) || !Number.isFinite(ev.rate)) {
			continue;
		}
		if (ev.settlementTimeMs <= input.entryTimeMs) continue;
		if (ev.settlementTimeMs > input.exitTimeMs) {
			excludedFutureFundingEvents++;
			continue;
		}
		includedFundingEvents++;
		// Signed cashflow = -dirSign * notional * rate (long=+1 pays positive rate, short=-1 receives positive rate)
		const dirSign = ev.leg === "long" ? 1n : -1n;
		const cfS = -(dirSign * mulScaled(parseDecimalToScaled(ev.notionalUsdt), parseDecimalToScaled(ev.rate)));
		fundingTotalS += cfS;
		runningFundingS += cfS;
		if (runningFundingS < maxAdvanceS) maxAdvanceS = runningFundingS;
		if (discreteBreakEvenEventIndex === null && runningFundingS >= costToRecoverS) {
			discreteBreakEvenEventIndex = includedFundingEvents;
		} else if (discreteBreakEvenEventIndex !== null && runningFundingS < costToRecoverS) {
			revertedNegativeAfterBreakEven = true;
		}
	}

	const netPnlS = pricePnlS + fundingTotalS + feeScaled + extraSlippageS;
	const singleLegRefNotional = (qL * longEntry + qS * shortEntry) / 2;
	const dualLegNotional = qL * longEntry + qS * shortEntry;
	const netUsdt = fromScaled(netPnlS, 4);

	const netReturnOnSingleLegNotionalBps = singleLegRefNotional > 0
		? roundDecimal((netUsdt / singleLegRefNotional) * 10_000, 2)
		: null;
	const netReturnOnDualLegNotionalBps = dualLegNotional > 0
		? roundDecimal((netUsdt / dualLegNotional) * 10_000, 2)
		: null;

	// If net result ended negative despite temporary coverage, do not claim break-even without flagging reversion
	let breakEvenLabel: string;
	if (netPnlS < 0n) {
		discreteBreakEvenEventIndex = null;
		breakEvenLabel = "期内未覆盖 / 证据不足";
	} else if (discreteBreakEvenEventIndex === 0) {
		breakEvenLabel = revertedNegativeAfterBreakEven ? "入场与价差曾覆盖（后续费率转负）" : "情景价差已覆盖假设手续费";
	} else if (discreteBreakEvenEventIndex !== null) {
		breakEvenLabel = revertedNegativeAfterBreakEven
			? `第 ${discreteBreakEvenEventIndex} 次已知结算覆盖（后续曾回撤）`
			: `第 ${discreteBreakEvenEventIndex} 次已知结算覆盖`;
	} else {
		breakEvenLabel = "期内未覆盖 / 证据不足";
	}

	return {
		entrySpreadBps,
		pricePnlUsdt: fromScaled(pricePnlS, 4),
		totalFeeUsdt: fromScaled(feeScaled, 4),
		fundingCashflowUsdt: fromScaled(fundingTotalS, 4),
		includedFundingEvents,
		excludedFutureFundingEvents,
		maxCumulativeAdvanceUsdt: fromScaled(-maxAdvanceS, 4),
		netPnlUsdt: netUsdt,
		netReturnOnSingleLegNotionalBps,
		netReturnOnDualLegNotionalBps,
		discreteBreakEvenEventIndex,
		breakEvenLabel,
	};
}

/**
 * Build discrete known next-window funding events strictly within `(now, now + windowHours]`.
 * Supports 1h / 4h / 8h funding schedules up to full window without arbitrary 4-event truncation.
 */
function buildKnownNextWindowEvents(
	long: MarketBoardRow,
	short: MarketBoardRow,
	now: number,
	windowHours = NEXT_WINDOW_HOURS,
	refNotionalUsdt = DEFAULT_REF_NOTIONAL_USDT,
): { events: DiscreteFundingEvent[]; unknownClock: boolean } {
	const exitMs = now + windowHours * 3_600_000;
	const events: DiscreteFundingEvent[] = [];
	let unknownClock = false;

	for (const [leg, row] of [["long", long], ["short", short]] as const) {
		if (row.fundingRate === null || !Number.isFinite(row.fundingRate)) {
			unknownClock = true;
			continue;
		}
		if (row.nextFundingTimeMs === null || !Number.isFinite(row.nextFundingTimeMs) || row.nextFundingTimeMs <= now) {
			unknownClock = true;
			continue;
		}
		const intervalHours = Math.max(1, Number(row.fundingIntervalHours) || 8);
		const intervalMs = intervalHours * 3_600_000;
		const maxSteps = Math.ceil(windowHours / intervalHours) + 1;
		let t = row.nextFundingTimeMs;
		let count = 0;
		while (t <= exitMs && count < maxSteps) {
			events.push({
				leg,
				settlementTimeMs: t,
				notionalUsdt: refNotionalUsdt,
				rate: row.fundingRate,
			});
			t += intervalMs;
			count++;
		}
	}
	return { events, unknownClock };
}

/**
 * Evaluate transparent curated quality & multi-scenario accounting for one directed cross pair.
 * Strictly separates HARD disqualification gates from SOFT liquidity gates.
 */
export function evaluateCuratedCrossCandidate(
	pair: CrossExchangeArbRow,
	long: MarketBoardRow,
	short: MarketBoardRow,
	board: CrossBoardCategory,
	now: number,
): CuratedMeta {
	const hardFailures: string[] = [];
	const softFailures: string[] = [];

	const quoteAgeMs = Math.max(
		0,
		now - Math.min(long.observedAt, short.observedAt, long.bookAt ?? long.observedAt, short.bookAt ?? short.observedAt),
	);
	const legSkewMs = Math.abs(long.observedAt - short.observedAt);
	const hasValidBook =
		long.bid !== null && long.ask !== null && short.bid !== null && short.ask !== null &&
		long.bid > 0 && long.ask >= long.bid && short.bid > 0 && short.ask >= short.bid;

	if (!hasValidBook) hardFailures.push("盘口报价缺失或交叉");
	if (quoteAgeMs > MAX_QUOTE_AGE_MS) hardFailures.push("报价已超过研究时效上限");
	if (legSkewMs > MAX_LEG_SKEW_MS) hardFailures.push("双腿行情时间偏斜超限");
	if (Math.max(long.price, short.price) > 2 * Math.min(long.price, short.price)) {
		hardFailures.push("双腿价格量级疑似不同（排除未归一合约）");
	}

	const longFundingFresh = long.fundingRate !== null && recent(long.fundingAt ?? long.observedAt, MAX_FUNDING_AGE_MS, now);
	const shortFundingFresh = short.fundingRate !== null && recent(short.fundingAt ?? short.observedAt, MAX_FUNDING_AGE_MS, now);
	const fundingAgeMs = long.fundingAt != null && short.fundingAt != null
		? Math.max(0, now - Math.min(long.fundingAt, short.fundingAt))
		: null;

	const { events, unknownClock } = buildKnownNextWindowEvents(long, short, now, NEXT_WINDOW_HOURS, DEFAULT_REF_NOTIONAL_USDT);

	if (board === "cross_arb") {
		if (!longFundingFresh || !shortFundingFresh) {
			hardFailures.push("资金费率缺失或已过期");
		}
		if (unknownClock) {
			hardFailures.push("至少一腿下次资金费结算时点未知");
		}
		if (pair.dailyFundingSpreadPct === null || pair.dailyFundingSpreadPct <= 0) {
			hardFailures.push("当前方向费率差非正");
		}
	}
	if (board === "cross_spread" && (pair.entryPriceSpreadBps === null || pair.entryPriceSpreadBps <= 0)) {
		hardFailures.push("盘口可入场价差非正");
	}

	const minVol = pair.minLegVolume24h;
	const maxSpread = Math.max(long.spreadBps ?? 999, short.spreadBps ?? 999);
	if (minVol < 5_000_000) softFailures.push("最弱腿 24H 成交额低于 $5M");
	if (maxSpread > 15) softFailures.push("最差腿点差超过 15 bps");

	const gateFailures = [...hardFailures, ...softFailures];

	// Any HARD failure forces `excluded`. Only clean candidates with strong liquidity earn `review_ready`.
	const tier: CuratedQualityTier = hardFailures.length > 0
		? "excluded"
		: softFailures.length === 0 && minVol >= 15_000_000 && maxSpread <= 8
			? "review_ready"
			: softFailures.length <= 1
				? "screened_only"
				: "excluded";

	const refMid = (long.price + short.price) / 2;
	const qty = refMid > 0 ? DEFAULT_REF_NOTIONAL_USDT / refMid : 0;

	let nextWindowFundingBps: number | null = null;
	let nextWindowConvergenceNetBps: number | null = null;
	let nextWindowFlatNetBps: number | null = null;
	let nextWindowWidenNetBps: number | null = null;
	let maxAdvanceFundingBps: number | null = null;
	let breakEvenStatus = "期内未覆盖 / 证据不足";

	if (hasValidBook && qty > 0) {
		const exitTimeMs = now + NEXT_WINDOW_HOURS * 3_600_000;
		const longHalfSpread = Math.max(0, (long.ask! - long.bid!) / 2);
		const shortHalfSpread = Math.max(0, (short.ask! - short.bid!) / 2);
		// If either leg has unknown funding clock, NEVER fabricate partial one-leg funding cashflow!
		const scenarioEvents = unknownClock ? [] : events;

		const conv = computeCrossLegScenarioAccounting({
			longEntryPrice: long.ask!,
			shortEntryPrice: short.bid!,
			longExitPrice: Math.max(1e-12, refMid - longHalfSpread),
			shortExitPrice: refMid + shortHalfSpread,
			longQty: qty,
			feeBpsPerLeg: DEFAULT_FEE_BPS_PER_LEG,
			entryTimeMs: now,
			exitTimeMs,
			fundingEvents: scenarioEvents,
		});
		const flat = computeCrossLegScenarioAccounting({
			longEntryPrice: long.ask!,
			shortEntryPrice: short.bid!,
			longExitPrice: long.bid!,
			shortExitPrice: short.ask!,
			longQty: qty,
			feeBpsPerLeg: DEFAULT_FEE_BPS_PER_LEG,
			entryTimeMs: now,
			exitTimeMs,
			fundingEvents: scenarioEvents,
		});
		const widenDelta = refMid * 0.0005;
		const widen = computeCrossLegScenarioAccounting({
			longEntryPrice: long.ask!,
			shortEntryPrice: short.bid!,
			longExitPrice: Math.max(1e-12, long.bid! - widenDelta),
			shortExitPrice: short.ask! + widenDelta,
			longQty: qty,
			feeBpsPerLeg: DEFAULT_FEE_BPS_PER_LEG,
			entryTimeMs: now,
			exitTimeMs,
			fundingEvents: scenarioEvents,
		});

		nextWindowFundingBps = unknownClock
			? null
			: roundDecimal((conv.fundingCashflowUsdt / DEFAULT_REF_NOTIONAL_USDT) * 10_000, 2);
		nextWindowConvergenceNetBps = conv.netReturnOnSingleLegNotionalBps;
		nextWindowFlatNetBps = flat.netReturnOnSingleLegNotionalBps;
		nextWindowWidenNetBps = widen.netReturnOnSingleLegNotionalBps;
		maxAdvanceFundingBps = unknownClock
			? null
			: roundDecimal((conv.maxCumulativeAdvanceUsdt / DEFAULT_REF_NOTIONAL_USDT) * 10_000, 2);
		breakEvenStatus = unknownClock ? "下次结算时点未知 / 证据不足" : conv.breakEvenLabel;
	}

	// Build at most 3 concise ranking drivers + 1 primary uncertainty
	const topDrivers: string[] = [];
	if (board === "cross_arb") {
		if (nextWindowFundingBps !== null) {
			topDrivers.push(`未来 ${NEXT_WINDOW_HOURS}H 已知结算净费率 ${nextWindowFundingBps >= 0 ? "+" : ""}${nextWindowFundingBps} bps`);
		}
		if (pair.dailyFundingSpreadPct !== null) {
			topDrivers.push(`归一化日化费率差 ${pair.dailyFundingSpreadPct >= 0 ? "+" : ""}${pair.dailyFundingSpreadPct.toFixed(3)}%`);
		}
		if (pair.entryPriceSpreadBps !== null) {
			topDrivers.push(`盘口入场价差 ${pair.entryPriceSpreadBps >= 0 ? "+" : ""}${pair.entryPriceSpreadBps} bps`);
		}
	} else {
		if (pair.entryPriceSpreadBps !== null) {
			topDrivers.push(`盘口入场价差 ${pair.entryPriceSpreadBps >= 0 ? "+" : ""}${pair.entryPriceSpreadBps} bps`);
		}
		if (nextWindowConvergenceNetBps !== null) {
			topDrivers.push(`收敛情景净结果 ${nextWindowConvergenceNetBps >= 0 ? "+" : ""}${nextWindowConvergenceNetBps} bps（含 4 笔费）`);
		}
		topDrivers.push(`最弱腿 24H 成交额 $${(minVol / 1e6).toFixed(1)}M · 点差 ${maxSpread.toFixed(1)} bps`);
	}

	let primaryUncertainty = "当前仅为盘口初筛，未验证目标金额下的逐档深度可成交性";
	if (gateFailures.length > 0) {
		primaryUncertainty = gateFailures[0];
	} else if (unknownClock && board === "cross_arb") {
		primaryUncertainty = "至少一腿下次资金费结算时点未知，无法确认期间现金流";
	} else if (pair.settlementMismatch) {
		primaryUncertainty = `两所结算周期错配（${pair.longIntervalHours}h / ${pair.shortIntervalHours}h），存在单边先付垫资与费率反转风险`;
	} else if (nextWindowFlatNetBps !== null && nextWindowFlatNetBps < 0) {
		primaryUncertainty = `若双腿价差未收敛即平仓，净结果预计 ${nextWindowFlatNetBps} bps`;
	}

	return {
		ruleVersion: CURATED_RULE_VERSION,
		tier,
		depthStage: hasValidBook ? "orderbook_screen_only" : "insufficient_quote",
		gateFailures,
		topDrivers: topDrivers.slice(0, 3),
		primaryUncertainty,
		quoteAgeMs,
		fundingAgeMs,
		nextWindowFundingBps,
		nextWindowConvergenceNetBps,
		nextWindowFlatNetBps,
		nextWindowWidenNetBps,
		maxAdvanceFundingBps,
		breakEvenStatus,
	};
}

/**
 * Enumerate ALL 6 directed combinations (long != short) per symbol BEFORE filtering/ranking,
 * evaluate curated eligibility & discrete scenario accounting for each, pick the best qualified
 * directed candidate per symbol while retaining all remaining directed pairs in `alternateDirections`,
 * and sort strictly by transparent multi-field criteria (never an uncalibrated 0-100 score).
 */
export function buildCuratedCrossCandidates(
	groupedRows: Map<string, MarketBoardRow[]>,
	board: CrossBoardCategory,
	now: number,
	evaluateDirected: (
		long: MarketBoardRow,
		short: MarketBoardRow,
		priceBoard: boolean,
		now: number,
		venues: CrossExchangeArbRow["venues"],
	) => CrossExchangeArbRow | null,
	buildVenuesMap: (rows: MarketBoardRow[]) => CrossExchangeArbRow["venues"],
	filters: {
		query?: string;
		minVolume24h?: number;
		maxSpreadBps?: number;
		onlyPositiveArb?: boolean;
		excludeStablecoins?: boolean;
		isStable: (symbol: string) => boolean;
		heldSymbols?: ReadonlySet<string>;
	},
): CrossExchangeArbRow[] {
	const priceBoard = board === "cross_spread";
	const q = filters.query?.trim().toUpperCase();
	const results: CrossExchangeArbRow[] = [];

	const tierOrder = (t: CuratedQualityTier): number =>
		t === "review_ready" ? 0 : t === "screened_only" ? 1 : 2;

	const compareDirected = (a: CrossExchangeArbRow, b: CrossExchangeArbRow): number => {
		const ta = tierOrder(a.curated?.tier ?? "excluded");
		const tb = tierOrder(b.curated?.tier ?? "excluded");
		if (ta !== tb) return ta - tb;

		if (priceBoard) {
			const ea = a.entryPriceSpreadBps ?? -Infinity;
			const eb = b.entryPriceSpreadBps ?? -Infinity;
			if (ea !== eb) return eb - ea;
			const ca = a.curated?.nextWindowConvergenceNetBps ?? -Infinity;
			const cb = b.curated?.nextWindowConvergenceNetBps ?? -Infinity;
			if (ca !== cb) return cb - ca;
		} else {
			const fa = a.curated?.nextWindowFundingBps ?? -Infinity;
			const fb = b.curated?.nextWindowFundingBps ?? -Infinity;
			if (fa !== fb) return fb - fa;
			const da = a.dailyFundingSpreadPct ?? -Infinity;
			const db = b.dailyFundingSpreadPct ?? -Infinity;
			if (da !== db) return db - da;
			const ea = a.entryPriceSpreadBps ?? -Infinity;
			const eb = b.entryPriceSpreadBps ?? -Infinity;
			if (ea !== eb) return eb - ea;
		}
		if (a.minLegVolume24h !== b.minLegVolume24h) return b.minLegVolume24h - a.minLegVolume24h;
		const ageA = a.curated?.quoteAgeMs ?? Infinity;
		const ageB = b.curated?.quoteAgeMs ?? Infinity;
		if (ageA !== ageB) return ageA - ageB;
		const keyA = `${a.symbol}:${a.longExchange}->${a.shortExchange}`;
		const keyB = `${b.symbol}:${b.longExchange}->${b.shortExchange}`;
		return keyA.localeCompare(keyB);
	};

	for (const [symbol, rows] of groupedRows.entries()) {
		if (rows.length < 2) continue;
		if (q && !symbol.includes(q)) continue;
		if (filters.excludeStablecoins !== false && filters.isStable(symbol)) continue;

		const venues = buildVenuesMap(rows);
		const directedList: CrossExchangeArbRow[] = [];

		for (let i = 0; i < rows.length; i++) {
			for (let j = 0; j < rows.length; j++) {
				if (i === j) continue;
				const long = rows[i];
				const short = rows[j];
				const evaluated = evaluateDirected(long, short, priceBoard, now, venues);
				if (!evaluated) continue;

				if (evaluated.minLegVolume24h < (filters.minVolume24h ?? 0)) continue;
				if (filters.onlyPositiveArb && (evaluated.dailyFundingSpreadPct ?? 0) <= 0) continue;
				const maxSp = filters.maxSpreadBps;
				if (
					maxSp && maxSp > 0 &&
					((evaluated.venues[long.exchange]?.spreadBps ?? Infinity) > maxSp ||
						(evaluated.venues[short.exchange]?.spreadBps ?? Infinity) > maxSp)
				) {
					continue;
				}

				const curated = evaluateCuratedCrossCandidate(evaluated, long, short, board, now);
				const tagged: CrossExchangeArbRow = {
					...evaluated,
					candidateKey: `cross:${symbol}:${long.exchange}->${short.exchange}:${board}`,
					tags: filters.heldSymbols?.has(symbol) && !evaluated.tags.includes("held")
						? [...evaluated.tags, "held"]
						: evaluated.tags,
					curated,
				};
				directedList.push(tagged);
			}
		}

		if (!directedList.length) continue;
		directedList.sort(compareDirected);

		const primary = directedList[0];
		const alternates: CuratedAlternateDirection[] = directedList.slice(1).map((alt) => ({
			candidateKey: alt.candidateKey!,
			longExchange: alt.longExchange,
			shortExchange: alt.shortExchange,
			tier: alt.curated?.tier ?? "excluded",
			entryPriceSpreadBps: alt.entryPriceSpreadBps,
			dailyFundingSpreadPct: alt.dailyFundingSpreadPct,
			annualizedSpreadPct: alt.annualizedSpreadPct,
			nextWindowFundingBps: alt.curated?.nextWindowFundingBps ?? null,
			minLegVolume24h: alt.minLegVolume24h,
			gateFailures: alt.curated?.gateFailures ?? [],
		}));

		results.push({
			...primary,
			curated: primary.curated
				? { ...primary.curated, alternateDirections: alternates }
				: undefined,
		});
	}

	results.sort(compareDirected);
	return results;
}

/**
 * Evaluate transparent curated quality & drivers for single-venue rows (v2 Section 4.2).
 */
export function evaluateCuratedSingleRow(
	row: MarketBoardRow,
	board: BoardCategory,
	now: number,
): CuratedMeta {
	const hardFailures: string[] = [];
	const softFailures: string[] = [];
	const quoteAgeMs = Math.max(0, now - Math.min(row.observedAt, row.bookAt ?? row.observedAt));
	const hasValidBook =
		row.bid !== null && row.ask !== null && row.bid > 0 && row.ask >= row.bid && row.spreadBps !== null;

	if (!hasValidBook) hardFailures.push("买卖盘口缺失或异常");
	if (quoteAgeMs > MAX_QUOTE_AGE_MS) hardFailures.push("报价已超过研究时效上限");
	if ((board === "funding_abs" || board === "funding_low" || board === "funding_high") && row.fundingRate === null) {
		hardFailures.push("资金费率缺失");
	}
	if (board === "momentum_5m" && row.priceChange5m === null) {
		hardFailures.push("5 分钟连续窗口尚未积累完整");
	}
	if (row.quoteVolume24h < 5_000_000 && row.assetClass === "crypto_perp") {
		softFailures.push("24H 成交额低于 $5M");
	}
	if (row.spreadBps !== null && row.spreadBps > 15) {
		softFailures.push("盘口点差超过 15 bps");
	}

	const gateFailures = [...hardFailures, ...softFailures];

	const tier: CuratedQualityTier = hardFailures.length > 0
		? "excluded"
		: softFailures.length === 0 && (row.quoteVolume24h >= 15_000_000 || row.assetClass === "us_equity") && (row.spreadBps ?? 99) <= 8
			? "review_ready"
			: softFailures.length <= 1
				? "screened_only"
				: "excluded";

	const topDrivers: string[] = [];
	const volNormMove = row.amplitude24hPct && row.amplitude24hPct > 0
		? roundDecimal(Math.abs(row.priceChange24h) / row.amplitude24hPct, 2)
		: null;

	if (board === "momentum_5m" && row.priceChange5m !== null) {
		topDrivers.push(`5M 异动 ${row.priceChange5m >= 0 ? "+" : ""}${row.priceChange5m.toFixed(2)}%`);
	} else if (board === "funding_abs" || board === "funding_low" || board === "funding_high") {
		if (row.fundingAnnualizedPct !== null) {
			topDrivers.push(`年化资金费率 ${row.fundingAnnualizedPct >= 0 ? "+" : ""}${row.fundingAnnualizedPct.toFixed(1)}%`);
		}
	} else {
		topDrivers.push(`24H 涨跌 ${row.priceChange24h >= 0 ? "+" : ""}${row.priceChange24h.toFixed(2)}%${volNormMove !== null ? `（占日振幅 ${Math.round(volNormMove * 100)}%）` : ""}`);
	}
	topDrivers.push(`24H 成交额 $${(row.quoteVolume24h / 1e6).toFixed(1)}M`);
	if (row.spreadBps !== null) topDrivers.push(`买一卖一点差 ${row.spreadBps.toFixed(1)} bps`);

	let primaryUncertainty = "单所榜单未包含深层订单簿验证，下单前须核对滑点与方向";
	if (gateFailures.length > 0) {
		primaryUncertainty = gateFailures[0];
	} else if (row.quoteVolumeIsEstimate) {
		primaryUncertainty = "该交易所 24H 成交额为合约乘数估算值";
	} else if (row.fundingRate !== null && Math.abs(row.fundingRate) >= 0.0005) {
		primaryUncertainty = "当前资金费率处于高位，需防拥挤踩踏或费率反转";
	}

	return {
		ruleVersion: CURATED_RULE_VERSION,
		tier,
		depthStage: hasValidBook ? "orderbook_screen_only" : "insufficient_quote",
		gateFailures,
		topDrivers: topDrivers.slice(0, 3),
		primaryUncertainty,
		quoteAgeMs,
		fundingAgeMs: row.fundingAt != null ? Math.max(0, now - row.fundingAt) : null,
	};
}

/**
 * Transparent multi-field ranking for curated single-venue boards.
 */
export function sortCuratedSingleRows(
	rows: MarketBoardRow[],
	board: BoardCategory,
): MarketBoardRow[] {
	const tierOrder = (t?: CuratedQualityTier): number =>
		t === "review_ready" ? 0 : t === "screened_only" ? 1 : 2;
	const primaryMetric = (r: MarketBoardRow): number => {
		switch (board) {
			case "gainers":
				return r.priceChange24h;
			case "losers":
				return -r.priceChange24h;
			case "funding_low":
				return -(r.fundingAnnualizedPct ?? 0);
			case "funding_high":
				return r.fundingAnnualizedPct ?? -Infinity;
			case "funding_abs":
				return Math.abs(r.fundingAnnualizedPct ?? 0);
			case "momentum_5m":
				return Math.abs(r.priceChange5m ?? 0);
			case "volatility":
				return r.amplitude24hPct ?? 0;
			case "spread":
				return -(r.spreadBps ?? Infinity);
			case "oi":
				return r.openInterestUsd ?? 0;
			case "new_listing":
				return -(r.listedDays ?? Infinity);
			default:
				return r.quoteVolume24h;
		}
	};
	return [...rows].sort((a, b) => {
		const ta = tierOrder(a.curated?.tier);
		const tb = tierOrder(b.curated?.tier);
		if (ta !== tb) return ta - tb;
		const ma = primaryMetric(a);
		const mb = primaryMetric(b);
		if (ma !== mb) return mb - ma;
		if (a.quoteVolume24h !== b.quoteVolume24h) return b.quoteVolume24h - a.quoteVolume24h;
		const ageA = a.curated?.quoteAgeMs ?? Infinity;
		const ageB = b.curated?.quoteAgeMs ?? Infinity;
		if (ageA !== ageB) return ageA - ageB;
		return (a.candidateKey || a.symbol).localeCompare(b.candidateKey || b.symbol);
	});
}
