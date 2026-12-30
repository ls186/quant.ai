/**
 * 时间序列滑窗工具（聚合器内部使用）
 * 负责维护每个交易对的价格/24小时成交量的时间序列，并在不同窗口上计算价格变化与近似成交量
 * 中文注释：OKX WebSocket的 tick 中 volume 字段为 24h 成交量（计价币），该滚动统计不用于推算分钟成交量
 */
export interface SeriesPoint {
	ts: number; // 时间戳（毫秒）
	price: number; // 最新价格
	vol24h?: number; // 24小时成交量（计价币），可能缺失
}

const WINDOW_COVERAGE_TOLERANCE_MS = 15_000;

/**
 * 简化滑动窗口：仅保留最近 N 分钟（默认1440分钟=24小时）的点用于计算
 */
export class RollingWindowSeries {
	private points: SeriesPoint[] = [];
	private maxMinutes: number;

	get pointCount(): number {
		return this.points.length;
	}

	/**
	 * Side-effect-free immutable snapshot of recent rolling price points for read-only cold-start seeding.
	 */
	readImmutablePoints(
		maxAgeMs = 70 * 60_000,
		now = Date.now(),
	): ReadonlyArray<{ readonly ts: number; readonly price: number }> {
		const cutoff = now - Math.max(60_000, maxAgeMs);
		const copy: Array<{ readonly ts: number; readonly price: number }> = [];
		for (const pt of this.points) {
			if (pt.ts >= cutoff && pt.ts <= now + 5_000 && Number.isFinite(pt.price) && pt.price > 0) {
				copy.push(Object.freeze({ ts: pt.ts, price: pt.price }));
			}
		}
		return Object.freeze(copy);
	}

	// Keep the inclusive boundary used by push(), even after marketState expires.
	isExpired(now: number): boolean {
		const latest = this.points.at(-1);
		return !latest || now - latest.ts > this.maxMinutes * 60_000;
	}

	constructor(maxMinutes: number = 24 * 60) {
		this.maxMinutes = Math.max(5, maxMinutes);
	}

	/**
	 * 从REST快照更新（可能只提供价格与24h成交量）
	 */
	updateFromSnapshot(
		price: number,
		vol24h: number | undefined,
		ts: number,
	): void {
		this.push({ ts, price, vol24h });
	}

	/**
	 * 从WS tick更新
	 */
	updateFromTick(price: number, vol24h: number | undefined, ts: number): void {
		this.push({ ts, price, vol24h });
	}

	/**
	 * 计算窗口价格变化百分比（当前价相对窗口起点价的百分比变化）
	 * 中文注释：当窗口内数据不足时返回 undefined
	 */
	getWindowPriceChange(minutes: number): number | undefined {
		const latest = this.points.at(-1);
		const earliest = this.points[0];
		if (!latest || !earliest) return undefined;
		const startTs = latest.ts - Math.max(1, minutes) * 60_000;
		if (earliest.ts > startTs + WINDOW_COVERAGE_TOLERANCE_MS) return undefined;

		let start = earliest;
		for (const point of this.points) {
			if (Math.abs(point.ts - startTs) < Math.abs(start.ts - startTs)) {
				start = point;
			}
		}
		if (
			Math.abs(start.ts - startTs) > WINDOW_COVERAGE_TOLERANCE_MS ||
			!Number.isFinite(start.price) ||
			!Number.isFinite(latest.price) ||
			start.price <= 0
		) {
			return undefined;
		}
		return ((latest.price - start.price) / start.price) * 100;
	}

	/**
	 * 已弃用：滚动24h快照无法重建窗口成交量
	 * 中文注释：总是返回 undefined，成交量在扫描前由已收盘K线补齐
	 */
	getWindowVolume(minutes: number): number | undefined {
		return this.getCompletedMinuteVolume(minutes);
	}

	/**
	 * 计算窗口内的平均成交量（简单移动平均，按每个点的增量）
	 * 中文注释：用于 volumeAvgX 字段，作为量比分母的近似
	 */
	getWindowAvgVolume(minutes: number): number | undefined {
		return this.getHistoricalMinuteAverage(
			Math.max(2, Math.floor(minutes)),
			Math.min(2, Math.max(1, Math.floor(minutes))),
		);
	}

	/**
	 * 计算最近若干个已完成分钟桶的成交量之和。
	 */
	getCompletedMinuteVolume(minutes: number): number | undefined {
		const count = Math.max(1, Math.floor(minutes));
		const buckets = this.completedMinuteBuckets();
		if (buckets.length < count) return undefined;
		return buckets
			.slice(-count)
			.reduce((sum, bucket) => sum + bucket.volume, 0);
	}

	/**
	 * 计算最近完整分钟桶之前的历史分钟均量。
	 */
	getHistoricalMinuteAverage(
		sampleCount = 5,
		minSamples = 2,
	): number | undefined {
		const buckets = this.completedMinuteBuckets();
		const history = buckets
			.slice(0, -1)
			.slice(-Math.max(1, Math.floor(sampleCount)));
		if (history.length < Math.max(1, Math.floor(minSamples))) return undefined;
		return (
			history.reduce((sum, bucket) => sum + bucket.volume, 0) / history.length
		);
	}

	/**
	 * 最近完整分钟量相对历史完整分钟均量的倍数。
	 */
	getMinuteVolumeRatio(sampleCount = 5, minSamples = 2): number | undefined {
		const current = this.getCompletedMinuteVolume(1);
		const average = this.getHistoricalMinuteAverage(sampleCount, minSamples);
		if (current === undefined || average === undefined || average <= 0) {
			return undefined;
		}
		return current / average;
	}

	/**
	 * 推入点并清理过期数据
	 */
	private push(p: SeriesPoint): void {
		if (!Number.isFinite(p.ts) || !Number.isFinite(p.price) || p.price <= 0) {
			return;
		}
		const last = this.points.at(-1);
		if (last && p.ts < last.ts) return;
		if (last && p.ts === last.ts) {
			this.points[this.points.length - 1] = p;
		} else {
			this.points.push(p);
		}
		this.gc(p.ts);
	}

	/**
	 * 清理超出最大窗口的数据
	 */
	private gc(referenceTs: number): void {
		const minTs = referenceTs - this.maxMinutes * 60_000;
		while (this.points.length && this.points[0].ts < minTs) {
			this.points.shift();
		}
		// 限制上限，避免极端情况下列表过长
		if (this.points.length > 10_000) {
			this.points = this.points.slice(-5_000);
		}
	}

	/**
	 * 保留旧调用接口，但滚动24h数据不提供分钟桶；请使用 closedCandleMetrics。
	 */
	private completedMinuteBuckets(): Array<{
		minuteTs: number;
		volume: number;
	}> {
		// Rolling 24h totals subtract yesterday's expiring trades and cannot reconstruct
		// minute volume. Scanner volumes now come from closedCandleMetrics.
		return [];
	}
}
