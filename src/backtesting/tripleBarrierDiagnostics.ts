/**
 * Objective Triple-Barrier + MFE/MAE trade diagnostics.
 *
 * Evaluates every filled trade in normalized initial-risk units (R) across
 * its full post-entry horizon without mutating execution rules:
 * - `tbLabel`: first barrier touched (`tp` | `sl` | `time`), conservative SL-first on same bar.
 * - `mfeR` / `maeR` / `mfeBar`: maximum favorable/adverse excursion and timing.
 * - `holdToTimeR`: passive R if held untouched to the time barrier.
 * - `exitEfficiency`: realizedR / mfeR for trades reaching meaningful favorable excursion.
 */

export interface TripleBarrierCandle {
	high: number;
	low: number;
	close: number;
}

export interface TripleBarrierInput {
	direction: "long" | "short";
	entryPrice: number;
	stopPrice: number;
	tpPrice: number;
	futureCandles: ReadonlyArray<TripleBarrierCandle>;
	/** Actual realized margin return (%) if available, used to compute realizedR and exitEfficiency. */
	realizedMarginReturnPct?: number;
	/** Position leverage corresponding to realizedMarginReturnPct (default 1). */
	leverage?: number;
}

export interface TripleBarrierSample {
	tbLabel: "tp" | "sl" | "time";
	tbBar: number;
	mfeR: number;
	maeR: number;
	mfeBar: number;
	holdToTimeR: number;
	realizedR: number | null;
	exitEfficiency: number | null;
}

export interface TripleBarrierSummary {
	count: number;
	tpRate: number;
	slRate: number;
	timeRate: number;
	avgMfeR: number;
	avgMaeR: number;
	avgMfeBar: number;
	avgHoldToTimeR: number;
	avgRealizedR: number | null;
	avgExitEfficiency: number | null;
	/** Trades that reached >= 1.0R MFE yet realized < 0.5 * MFE (early exit / tight breakeven stop-out signal). */
	prematureExitCount: number;
	prematureExitRate: number;
}

function round(value: number, digits = 4): number {
	return Number(value.toFixed(digits));
}

export function computeTripleBarrierSample(
	input: TripleBarrierInput,
): TripleBarrierSample | null {
	const { direction, entryPrice, stopPrice, tpPrice, futureCandles } = input;
	if (
		![entryPrice, stopPrice, tpPrice].every(
			(v) => Number.isFinite(v) && v > 0,
		) ||
		!Array.isArray(futureCandles) ||
		futureCandles.length === 0
	) {
		return null;
	}

	const isLong = direction === "long";
	const risk = Math.abs(entryPrice - stopPrice);
	if (!(risk > 0)) return null;
	if (
		isLong
			? !(stopPrice < entryPrice && tpPrice > entryPrice)
			: !(stopPrice > entryPrice && tpPrice < entryPrice)
	) {
		return null;
	}

	const rOf = (px: number) =>
		isLong ? (px - entryPrice) / risk : (entryPrice - px) / risk;

	let mfeR = 0;
	let maeR = 0;
	let mfeBar = 0;
	let tbLabel: "tp" | "sl" | "time" = "time";
	let tbBar = futureCandles.length;

	for (let i = 0; i < futureCandles.length; i++) {
		const bar = futureCandles[i];
		if (![bar.high, bar.low, bar.close].every(Number.isFinite)) continue;
		const barIndex = i + 1;
		const favR = isLong ? rOf(bar.high) : rOf(bar.low);
		const advR = isLong ? rOf(bar.low) : rOf(bar.high);
		if (favR > mfeR) {
			mfeR = favR;
			mfeBar = barIndex;
		}
		if (advR < maeR) {
			maeR = advR;
		}
		if (tbLabel === "time") {
			const hitTp = isLong ? bar.high >= tpPrice : bar.low <= tpPrice;
			const hitSl = isLong ? bar.low <= stopPrice : bar.high >= stopPrice;
			if (hitTp && hitSl) {
				// Conservative same-bar tie-breaker: stop-loss first.
				tbLabel = "sl";
				tbBar = barIndex;
			} else if (hitSl) {
				tbLabel = "sl";
				tbBar = barIndex;
			} else if (hitTp) {
				tbLabel = "tp";
				tbBar = barIndex;
			}
		}
	}

	const lastClose = futureCandles[futureCandles.length - 1].close;
	const holdToTimeR = Number.isFinite(lastClose) ? rOf(lastClose) : 0;

	let realizedR: number | null = null;
	let exitEfficiency: number | null = null;
	const leverage = input.leverage ?? 1;
	if (
		input.realizedMarginReturnPct !== undefined &&
		Number.isFinite(input.realizedMarginReturnPct) &&
		Number.isFinite(leverage) &&
		leverage > 0
	) {
		const riskMarginPct = (risk / entryPrice) * 100 * leverage;
		if (riskMarginPct > 0) {
			realizedR = round(input.realizedMarginReturnPct / riskMarginPct);
			if (mfeR >= 0.25) {
				exitEfficiency = round(realizedR / mfeR);
			}
		}
	}

	return {
		tbLabel,
		tbBar,
		mfeR: round(mfeR),
		maeR: round(maeR),
		mfeBar,
		holdToTimeR: round(holdToTimeR),
		realizedR,
		exitEfficiency,
	};
}

export function summarizeTripleBarrier(
	samples: ReadonlyArray<TripleBarrierSample | null | undefined>,
): TripleBarrierSummary | undefined {
	const valid = samples.filter((s): s is TripleBarrierSample => Boolean(s));
	const count = valid.length;
	if (count === 0) return undefined;

	let tpCount = 0;
	let slCount = 0;
	let timeCount = 0;
	let sumMfeR = 0;
	let sumMaeR = 0;
	let sumMfeBar = 0;
	let sumHoldToTimeR = 0;
	let realizedSum = 0;
	let realizedCount = 0;
	let effSum = 0;
	let effCount = 0;
	let highMfeCount = 0;
	let prematureExitCount = 0;

	for (const s of valid) {
		if (s.tbLabel === "tp") tpCount++;
		else if (s.tbLabel === "sl") slCount++;
		else timeCount++;
		sumMfeR += s.mfeR;
		sumMaeR += s.maeR;
		sumMfeBar += s.mfeBar;
		sumHoldToTimeR += s.holdToTimeR;
		if (s.realizedR !== null) {
			realizedSum += s.realizedR;
			realizedCount++;
			if (s.mfeR >= 0.5 && s.exitEfficiency !== null) {
				effSum += s.exitEfficiency;
				effCount++;
			}
			if (s.mfeR >= 1.0) {
				highMfeCount++;
				if (s.realizedR < 0.5 * s.mfeR) {
					prematureExitCount++;
				}
			}
		}
	}

	return {
		count,
		tpRate: round(tpCount / count),
		slRate: round(slCount / count),
		timeRate: round(timeCount / count),
		avgMfeR: round(sumMfeR / count),
		avgMaeR: round(sumMaeR / count),
		avgMfeBar: round(sumMfeBar / count, 2),
		avgHoldToTimeR: round(sumHoldToTimeR / count),
		avgRealizedR: realizedCount > 0 ? round(realizedSum / realizedCount) : null,
		avgExitEfficiency: effCount > 0 ? round(effSum / effCount) : null,
		prematureExitCount,
		prematureExitRate:
			highMfeCount > 0 ? round(prematureExitCount / highMfeCount) : 0,
	};
}
