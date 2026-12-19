/**
 * 统一技术指标与交易基础计算库（单一真源）
 * 收敛全仓库重复/口径分裂的 EMA / Wilder RSI / ATR / MACD / PnL% / Symbol 归一化实现。
 */

export interface OhlcLike {
	h: number;
	l: number;
	c: number;
}

/**
 * 统一将合约/交易对字符串归一化为基础币种代码（如 BTC_USDT / BTCUSDT / BTC-USDT-SWAP -> BTC）。
 */
export function normalizeBaseSymbol(raw: string): string {
	return String(raw || "")
		.trim()
		.toUpperCase()
		.replace(/[-_]?SWAP$/i, "")
		.replace(/[-_]?PERP$/i, "")
		.replace(/[_/-]?USDT$/i, "")
		.replace(/[^A-Z0-9]/g, "");
}

/**
 * 计算持仓杠杆后收益率 (%)。
 */
export function calculatePnlPercent(
	entryPrice: number,
	currentPrice: number,
	side: string,
	leverage: number,
): number {
	if (!Number.isFinite(entryPrice) || entryPrice <= 0 || !Number.isFinite(currentPrice) || !Number.isFinite(leverage)) return 0;
	const dir = String(side).trim().toLowerCase() === "long" ? 1 : -1;
	const pnl = ((currentPrice - entryPrice) / entryPrice) * 100 * dir * leverage;
	return Number.isFinite(pnl) ? pnl : 0;
}

/**
 * O(N) 指数移动平均序列（前 period 根使用 SMA 种子初始化）。
 */
export function computeEmaSeries(values: readonly number[], period: number): Array<number | null> {
	const out: Array<number | null> = new Array(values.length).fill(null);
	if (period < 1 || values.length < period) return out;
	let sum = 0;
	for (let i = 0; i < period; i++) sum += values[i];
	let ema = sum / period;
	out[period - 1] = Number.isFinite(ema) ? ema : null;
	const k = 2 / (period + 1);
	for (let i = period; i < values.length; i++) {
		ema = values[i] * k + ema * (1 - k);
		out[i] = Number.isFinite(ema) ? ema : null;
	}
	return out;
}

/**
 * O(N) 最新 EMA 值；样本不足 period 时返回 null。
 */
export function computeEmaLatest(values: readonly number[], period: number): number | null {
	if (period < 1 || values.length < period) return null;
	let sum = 0;
	for (let i = 0; i < period; i++) sum += values[i];
	let ema = sum / period;
	const k = 2 / (period + 1);
	for (let i = period; i < values.length; i++) {
		ema = values[i] * k + ema * (1 - k);
	}
	return Number.isFinite(ema) ? ema : null;
}

/**
 * 标准 Wilder 平滑 RSI 序列（O(N)）。
 */
export function computeWilderRsiSeries(closes: readonly number[], period: number): Array<number | null> {
	const out: Array<number | null> = new Array(closes.length).fill(null);
	if (period < 1 || closes.length <= period) return out;
	let avgGain = 0;
	let avgLoss = 0;
	for (let i = 1; i <= period; i++) {
		const diff = closes[i] - closes[i - 1];
		if (diff > 0) avgGain += diff;
		else avgLoss += -diff;
	}
	avgGain /= period;
	avgLoss /= period;
	const firstRsi = avgLoss === 0 ? (avgGain > 0 ? 100 : 50) : 100 - 100 / (1 + avgGain / avgLoss);
	out[period] = Number.isFinite(firstRsi) ? firstRsi : null;
	for (let i = period + 1; i < closes.length; i++) {
		const diff = closes[i] - closes[i - 1];
		const g = diff > 0 ? diff : 0;
		const l = diff < 0 ? -diff : 0;
		avgGain = (avgGain * (period - 1) + g) / period;
		avgLoss = (avgLoss * (period - 1) + l) / period;
		const nextRsi = avgLoss === 0 ? (avgGain > 0 ? 100 : 50) : 100 - 100 / (1 + avgGain / avgLoss);
		out[i] = Number.isFinite(nextRsi) ? nextRsi : null;
	}
	return out;
}

/**
 * 标准 Wilder 平滑 RSI 最新值。
 */
export function computeWilderRsiLatest(closes: readonly number[], period = 14): number | null {
	const series = computeWilderRsiSeries(closes, period);
	return series.length > 0 ? series[series.length - 1] : null;
}

/**
 * 标准 Wilder 平滑 ATR 最新值。
 */
export function computeWilderAtr(bars: readonly OhlcLike[], period = 14): number | null {
	if (period < 1 || bars.length < period + 1) return null;
	const trs: number[] = [bars[0].h - bars[0].l];
	for (let i = 1; i < bars.length; i++) {
		const pc = bars[i - 1].c;
		trs.push(Math.max(bars[i].h - bars[i].l, Math.abs(bars[i].h - pc), Math.abs(bars[i].l - pc)));
	}
	let sum = 0;
	for (let i = 1; i <= period; i++) sum += trs[i];
	let atr = sum / period;
	for (let i = period + 1; i < trs.length; i++) {
		atr = (atr * (period - 1) + trs[i]) / period;
	}
	return Number.isFinite(atr) && atr > 0 ? atr : null;
}

/**
 * 简单移动平均 ATR（基于最近 period 根 True Range）。
 */
export function computeSimpleAtr(
	highs: readonly number[],
	lows: readonly number[],
	closes: readonly number[],
	period = 14,
): number {
	const len = Math.min(highs.length, lows.length, closes.length);
	if (period < 1 || len < period + 1) return 0;
	let sum = 0;
	const start = len - period;
	for (let i = start; i < len; i++) {
		const pc = closes[i - 1];
		sum += Math.max(highs[i] - lows[i], Math.abs(highs[i] - pc), Math.abs(lows[i] - pc));
	}
	const atr = sum / period;
	return Number.isFinite(atr) ? atr : 0;
}

/**
 * O(N) MACD 最新值（DIF = EMA(fast) - EMA(slow)）。
 */
export function computeMacdLatest(closes: readonly number[], fast = 12, slow = 26): number {
	if (closes.length < slow) return 0;
	const emaFast = computeEmaLatest(closes, fast);
	const emaSlow = computeEmaLatest(closes, slow);
	if (emaFast === null || emaSlow === null) return 0;
	const macd = emaFast - emaSlow;
	return Number.isFinite(macd) ? macd : 0;
}
