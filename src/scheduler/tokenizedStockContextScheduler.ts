import { isTokenizedStockModuleEnabled } from "../config/tokenizedStockModule";
import { getTokenizedStockContractSettings } from "../services/tokenizedStockContractConfig";
import {
	type TokenizedStockContextRunResult,
	getTokenizedStockContextConfig,
	getTokenizedStockContextStatus,
	runTokenizedStockContextScan,
} from "../services/tokenizedStockContextService";
import { isTradingLoopsEnabled } from "../system/tradingLoopsSwitch";
import { createLogger } from "../utils/loggerUtils";

const logger = createLogger({
	name: "tokenized-stock-context-scheduler",
	level: "info",
});

let timer: NodeJS.Timeout | null = null;
let running = false;
let generation = 0;

async function shouldRunStartupScan(intervalMinutes: number): Promise<boolean> {
	const status = await getTokenizedStockContextStatus();
	const latest = Object.values(status.latestBySymbol || {})
		.map((item) => Date.parse(item.completedAt || ""))
		.filter(Number.isFinite)
		.sort((a, b) => b - a)[0];
	if (!latest) return true;
	return Date.now() - latest >= Math.max(5, intervalMinutes) * 60_000;
}

async function runOnce(
	reason: string,
): Promise<TokenizedStockContextRunResult> {
    const currentGeneration = generation;
	if (running) {
		return { id: "", status: "skipped", message: "美股标的上下文扫描正在运行" };
	}
	if (!(await isTradingLoopsEnabled())) {
		return { id: "", status: "skipped", message: "自动交易循环总开关已关闭" };
	}
	const config = await getTokenizedStockContextConfig();
	if (!config.enabled || !(await getTokenizedStockContractSettings()).enabled) {
        stopTokenizedStockContextScheduler();
		return { id: "", status: "skipped", message: "美股标的上下文已关闭" };
	}
	if (currentGeneration !== generation || running) return {id: "", status: "skipped", message: "调度状态已变化"};
	running = true;
	try {
		const result = await runTokenizedStockContextScan({ config });
		logger.info(`美股标的上下文扫描完成: ${reason} ${result.status}`);
		return result;
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		logger.warn(`美股标的上下文扫描异常: ${message}`);
		return { id: "", status: "failed", error: message };
	} finally {
		running = false;
	}
}

export async function startTokenizedStockContextScheduler(): Promise<void> {
    stopTokenizedStockContextScheduler();
    if (!isTokenizedStockModuleEnabled()) return;
    const currentGeneration = generation;
	try {
		if (!(await isTradingLoopsEnabled())) return;
		const config = await getTokenizedStockContextConfig();
		if (!config.enabled || !(await getTokenizedStockContractSettings()).enabled || currentGeneration !== generation) return;
		const intervalMs = Math.max(5, config.intervalMinutes) * 60_000;
		const runStartup = await shouldRunStartupScan(config.intervalMinutes);
        if (currentGeneration !== generation) return;
		if (runStartup) {
			void runOnce("startup").catch(error => logger.warn({error}, "美股背景分析启动失败"));
		}
		timer = setInterval(() => {
			void runOnce("scheduled").catch(error => logger.warn({error}, "美股背景分析调度失败"));
		}, intervalMs);
		logger.info(
			`美股标的上下文调度器已启动，间隔 ${config.intervalMinutes} 分钟`,
		);
	} catch (error) {
        if (currentGeneration === generation) stopTokenizedStockContextScheduler();
        throw error;
    }
}

export function stopTokenizedStockContextScheduler(): void {
    generation++;
	if (timer) {
		clearInterval(timer);
		timer = null;
	}
}

export async function restartTokenizedStockContextScheduler(): Promise<void> {
	stopTokenizedStockContextScheduler();
	await startTokenizedStockContextScheduler();
}

export async function runTokenizedStockContextNow(): Promise<TokenizedStockContextRunResult> {
	return runOnce("manual");
}

export function getTokenizedStockContextSchedulerStatus(): {
	scheduled: boolean;
	running: boolean;
} {
	return { scheduled: Boolean(timer), running };
}
