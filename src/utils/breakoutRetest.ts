export interface EntryWindowBar {
	high: number;
	low: number;
	close: number;
	volume: number;
}

/** The retest and confirmation bars cannot define the level they are testing. */
export function evaluateBreakoutRetest(bars: EntryWindowBar[], breakTolerance: number, retestTolerance: number) {
	const rejected = { long: false, short: false };
	if (bars.length < 22 || ![breakTolerance, retestTolerance].every(n => Number.isFinite(n) && n >= 0 && n < 1) ||
		bars.some(b => ![b.high, b.low, b.close, b.volume].every(Number.isFinite) || b.low <= 0 ||
			b.high < b.low || b.close < b.low || b.close > b.high || b.volume < 0)) return rejected;
	const reference = bars.slice(-22, -2);
	const high = Math.max(...reference.map(b => b.high)), low = Math.min(...reference.map(b => b.low));
	const retest = bars[bars.length - 2], confirmation = bars[bars.length - 1];
	const averageVolume = bars.reduce((sum, b) => sum + b.volume, 0) / bars.length;
	if (averageVolume <= 0 || confirmation.volume < averageVolume * 1.02) return rejected;
	const closeTolerance = Math.min(0.0015, retestTolerance);
	return {
		long: confirmation.close >= high * (1 + breakTolerance) &&
			Math.abs(retest.low - high) / high <= retestTolerance &&
			retest.close >= high * (1 - closeTolerance),
		short: confirmation.close <= low * (1 - breakTolerance) &&
			Math.abs(retest.high - low) / low <= retestTolerance &&
			retest.close <= low * (1 + closeTolerance),
	};
}
