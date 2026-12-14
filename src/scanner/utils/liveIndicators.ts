/**
 * 计算RSI（Wilder版本近似）
 */
export function computeRSISeries(closes: number[], period: number = 14): number[] {
	if (!closes || closes.length < period + 1) return Array(closes.length).fill(50);
	const out: number[] = Array(closes.length).fill(50);
	let gains = 0,
		losses = 0;
	for (let i = 1; i <= period; i++) {
		const ch = closes[i] - closes[i - 1];
		if (ch > 0) gains += ch;
		else losses -= ch;
	}
	out[period] = 100 - 100 / (1 + gains / Math.max(losses, 1e-9));
	for (let i = period + 1; i < closes.length; i++) {
		const ch = closes[i] - closes[i - 1];
		gains = (gains * (period - 1) + Math.max(ch, 0)) / period;
		losses = (losses * (period - 1) + Math.max(-ch, 0)) / period;
		out[i] = 100 - 100 / (1 + gains / Math.max(losses, 1e-9));
	}
	for (let i = 0; i < closes.length; i++) if (!Number.isFinite(out[i])) out[i] = 50;
	return out;
}

/**
 * 计算MACD（返回 DIF=EMA12-EMA26 的最后值）
 */
export function computeMACDLast(closes: number[]): number {
	if (!closes || closes.length < 26) return 0;
	let e12 = closes[0],
		e26 = closes[0];
	const k12 = 2 / (12 + 1),
		k26 = 2 / (26 + 1);
	for (let i = 1; i < closes.length; i++) {
		e12 = closes[i] * k12 + e12 * (1 - k12);
		e26 = closes[i] * k26 + e26 * (1 - k26);
	}
	return e12 - e26;
}
