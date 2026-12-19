/**
 * quant.ai - 信号去重器
 * 避免短时间内对同一交易对重复发送信号
 */
import { createLogger } from "../../utils/loggerUtils";
import { Signal } from "../types";

const logger = createLogger({ name: "signal-deduplicator", level: "info" });

/**
 * 信号去重器配置
 */
export interface SignalDeduplicatorConfig {
	cooldownMs: number; // 冷却时间（毫秒）
	cleanupInterval: number; // 清理间隔（毫秒）
	minScoreDelta: number; // 在冷却期内允许再次触发所需的最小正向评分改善
	gradeUpgradeBypass: boolean; // 等级提升是否可绕过冷却
	fingerprintByFilters: boolean; // 过滤器组合变化是否可绕过冷却
	cooldownByGrade?: Partial<Record<Signal["grade"], number>>; // 按等级自定义冷却时间（如：S/A更长）
}

export const SCANNER_GRADE_COOLDOWN_MS = Object.freeze({ S: 1_800_000, A: 1_200_000 });

export function scannerSignalCooldownMs(grade: Signal["grade"], config: Pick<SignalDeduplicatorConfig, "cooldownMs" | "cooldownByGrade">): number {
	const override = config.cooldownByGrade?.[grade];
	return typeof override === "number" && Number.isFinite(override) && override >= 0 ? override : config.cooldownMs;
}

export function canBypassScannerSignalCooldown(
	current: Pick<Signal, "score" | "grade" | "filters">,
	previous: Pick<Signal, "score" | "grade" | "filters">,
	policy: Pick<SignalDeduplicatorConfig, "minScoreDelta" | "gradeUpgradeBypass" | "fingerprintByFilters">,
): boolean {
	const rank = { S: 4, A: 3, B: 2, C: 1 };
	return (policy.gradeUpgradeBypass && rank[current.grade] > rank[previous.grade])
		|| (policy.minScoreDelta > 0 && current.score - previous.score >= policy.minScoreDelta)
		|| (policy.fingerprintByFilters && !arraysEqual(current.filters, previous.filters));
}

/**
 * 信号去重器
 */
export class SignalDeduplicator {
	private config: SignalDeduplicatorConfig;
	private recentSignals: Map<
		string,
		{
			ts: number;
			score: number;
			grade: Signal["grade"];
			filters: string[];
			price?: number;
		}
	> = new Map(); // symbol -> last signal info
	private cleanupTimer?: NodeJS.Timeout;

	constructor(config?: Partial<SignalDeduplicatorConfig>) {
		this.config = {
			cooldownMs: 900000, // 默认15分钟冷却
			cleanupInterval: 60000, // 每分钟清理一次
			minScoreDelta: 20, // 与 scanner/config、systemDefaultParams、advancedSettings 保持一致默认 20 分
			gradeUpgradeBypass: false, // 默认不允许等级提升绕过冷却，避免同币短时连续出现
			fingerprintByFilters: false, // 默认过滤器组合变化不绕过冷却，降低重复率
			cooldownByGrade: SCANNER_GRADE_COOLDOWN_MS,
			...config,
		};

		logger.info("Signal Deduplicator 初始化", this.config);

		// 启动定期清理
		this.startCleanup();
	}

	/**
	 * 检查是否应该发送信号
	 * @param signal 信号
	 * @returns 是否可以发送
	 */
	shouldEmit(signal: Signal): boolean {
		const last = this.recentSignals.get(signal.symbol);
		const now = Date.now();
		// 中文注释：计算当前信号适用的冷却时间（优先使用分级冷却）
		const cooldown = scannerSignalCooldownMs(signal.grade, this.config);

		// 首次发送
		if (!last) {
			this.recentSignals.set(signal.symbol, {
				ts: now,
				score: signal.score,
				grade: signal.grade,
				filters: signal.filters,
				price: signal.marketData?.price,
			});
			return true;
		}

		const elapsed = now - last.ts;

		// 冷却到期直接允许
		if (elapsed >= cooldown) {
			this.recentSignals.set(signal.symbol, {
				ts: now,
				score: signal.score,
				grade: signal.grade,
				filters: signal.filters,
				price: signal.marketData?.price,
			});
			return true;
		}

		// 冷却期内的放行条件
		const scoreDelta = signal.score - last.score;
		if (canBypassScannerSignalCooldown(signal, last, this.config)) {
			this.recentSignals.set(signal.symbol, {
				ts: now,
				score: signal.score,
				grade: signal.grade,
				filters: signal.filters,
				price: signal.marketData?.price,
			});
			return true;
		}

		// 仍在冷却期且未满足放行条件
		logger.debug(
			`信号被过滤: ${signal.symbol} (冷却中, 剩余 ${Math.ceil((this.config.cooldownMs - elapsed) / 1000)}s, 等级: ${last.grade}->${signal.grade}, 评分Δ=${scoreDelta.toFixed(1)})`,
		);
		return false;
	}

	/**
	 * 批量检查
	 * @param signals 信号数组
	 * @returns 可以发送的信号数组
	 */
	filterSignals(signals: Signal[]): Signal[] {
		return signals.filter((signal) => this.shouldEmit(signal));
	}

	/**
	 * 启动定期清理
	 */
	private startCleanup(): void {
		if (this.cleanupTimer) return;
		this.cleanupTimer = setInterval(() => {
			this.cleanup();
		}, this.config.cleanupInterval);
	}

	/**
	 * 恢复定期清理任务。
	 * 中文注释：Scanner stop/start 后需要重新启动去重状态清理，避免长期运行积压记录。
	 */
	start(): void {
		this.startCleanup();
	}

	/**
	 * 停止清理
	 */
	stop(): void {
		if (this.cleanupTimer) {
			clearInterval(this.cleanupTimer);
			this.cleanupTimer = undefined;
		}
	}

	/**
	 * 清理过期记录
	 */
	cleanup(): void {
		const now = Date.now();
		let cleanedCount = 0;

		for (const [symbol, info] of this.recentSignals.entries()) {
			if (now - info.ts > this.config.cooldownMs * 2) {
				this.recentSignals.delete(symbol);
				cleanedCount++;
			}
		}

		if (cleanedCount > 0) {
			logger.debug(`清理了 ${cleanedCount} 个过期信号记录`);
		}
	}

	/**
	 * 手动重置某个交易对的冷却
	 * @param symbol 交易对
	 */
	reset(symbol: string): void {
		this.recentSignals.delete(symbol);
		logger.info(`重置冷却: ${symbol}`);
	}

	/**
	 * 清空所有记录
	 */
	clear(): void {
		this.recentSignals.clear();
		logger.info("已清空所有信号记录");
	}

	/**
	 * 获取统计信息
	 */
	getStats() {
		return {
			trackedSymbols: this.recentSignals.size,
			cleanupRunning: Boolean(this.cleanupTimer),
			config: this.config,
		};
	}

	/**
	 * 更新配置
	 */
	updateConfig(newConfig: Partial<SignalDeduplicatorConfig>): void {
		Object.assign(this.config, newConfig);
		logger.info("配置已更新", this.config);
	}
}

function arraysEqual(a: string[] = [], b: string[] = []): boolean {
	if (a.length !== b.length) return false;
	for (let i = 0; i < a.length; i++) {
		if (a[i] !== b[i]) return false;
	}
	return true;
}
