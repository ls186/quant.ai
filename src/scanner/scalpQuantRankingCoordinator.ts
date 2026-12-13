import { createLogger } from "../utils/loggerUtils";

const logger = createLogger({
	name: "scalp-quant-ranking-coordinator",
	level: "info",
});

export interface ScalpQuantRankingItem<T> {
	id: string;
	symbol: string;
	direction: "long" | "short";
	score: number;
	grade: "S" | "A" | "B" | "C";
	edgeBps?: number;
	spreadBps?: number;
	queuedAt: number;
	payload: T;
}

export interface ScalpQuantRankingFlushResult<T> {
	selected: ScalpQuantRankingItem<T>[];
	rejected: ScalpQuantRankingItem<T>[];
	flushedAt: number;
}

export interface ScalpQuantRankingEnqueueOptions<T> {
	windowMs: number;
	topN: number;
	onFlush: (result: ScalpQuantRankingFlushResult<T>) => void | Promise<void>;
}

function rank<T>(
	a: ScalpQuantRankingItem<T>,
	b: ScalpQuantRankingItem<T>,
): number {
	return (
		b.score - a.score ||
		Number(b.edgeBps || 0) - Number(a.edgeBps || 0) ||
		Number(a.spreadBps ?? Number.POSITIVE_INFINITY) -
			Number(b.spreadBps ?? Number.POSITIVE_INFINITY) ||
		a.queuedAt - b.queuedAt
	);
}

export class ScalpQuantRankingCoordinator<T> {
	private pending: ScalpQuantRankingItem<T>[] = [];
	private timer: ReturnType<typeof setTimeout> | null = null;
	private options: ScalpQuantRankingEnqueueOptions<T> | null = null;

	enqueue(
		items: ScalpQuantRankingItem<T>[],
		options: ScalpQuantRankingEnqueueOptions<T>,
	): void {
		this.options = options;
		this.pending.push(...items);
		if (!this.timer) {
			this.timer = setTimeout(
				() => void this.flushNow(),
				Math.max(2_000, Math.min(10_000, options.windowMs)),
			);
		}
	}

	flushNow(): void {
		if (this.timer) clearTimeout(this.timer);
		this.timer = null;
		const options = this.options;
		this.options = null;
		const ranked = [...this.pending].sort(rank);
		this.pending.length = 0;
		if (!options || ranked.length === 0) return;
		const topN = Math.max(1, Math.floor(options.topN));
		const unique: ScalpQuantRankingItem<T>[] = [];
		const sameKeyRejected: ScalpQuantRankingItem<T>[] = [];
		const seenKeys = new Set<string>();
		for (const entry of ranked) {
			const key = `${entry.symbol}|${entry.direction}`;
			if (seenKeys.has(key)) sameKeyRejected.push(entry);
			else {
				seenKeys.add(key);
				unique.push(entry);
			}
		}
		const result = {
			selected: unique.slice(0, topN),
			rejected: [...sameKeyRejected, ...unique.slice(topN)],
			flushedAt: Date.now(),
		};
		try {
			const flushResult = options.onFlush(result);
			if (flushResult) {
				void flushResult.catch((error) => {
					logger.error("Scalp 排序回调异步执行失败:", error);
				});
			}
		} catch (error) {
			logger.error("Scalp 排序回调同步执行失败:", error);
		}
	}

	reset(): void {
		if (this.timer) clearTimeout(this.timer);
		this.timer = null;
		this.options = null;
		this.pending.length = 0;
	}

	getPendingCount(): number {
		return this.pending.length;
	}
}
