import { getMarketScanner } from "../scanner/marketScanner";
import { installScannerSignalBridge, uninstallScannerSignalBridge } from "../scanner/signalBridge";
import { getTradingLoopRuntimeStatus, startSignalMonitor, startTradingLoop, stopTradingLoop } from "../scheduler/tradingLoop";
import { startNewsInsightScheduler, stopNewsInsightScheduler } from "../scheduler/newsInsightScheduler";
import { startScalpQuantOptimizationScheduler, stopScalpQuantOptimizationScheduler } from "../scheduler/scalpQuantOptimizationScheduler";
import { startScannerLlmReviewScheduler, stopScannerLlmReviewScheduler } from "../scheduler/scannerLlmReviewScheduler";
import { startQuantResearchPipelineScheduler, stopQuantResearchPipelineScheduler } from "../scheduler/quantResearchPipelineScheduler";
import { startTokenizedStockContextScheduler, stopTokenizedStockContextScheduler } from "../scheduler/tokenizedStockContextScheduler";
import { startTokenizedStockContractLoop, stopTokenizedStockContractLoop } from "../scheduler/tokenizedStockContractLoop";
import { startUnifiedDecisionScheduler, stopUnifiedDecisionScheduler } from "../scheduler/unifiedDecisionScheduler";
import { createLogger } from "../utils/loggerUtils";
import { createAutomatedRuntimeTransition } from "./automatedRuntimeTransition";
import { getOperationMode } from "./operationMode";
import { isTradingLoopsEnabled } from "./tradingLoopsSwitch";

const logger = createLogger({ name: "automated-runtime", level: "info" });
let optionalGeneration = 0;
let suspended = false;

function stopCoreRuntime() {
  stopTradingLoop();
  getMarketScanner().stop();
  uninstallScannerSignalBridge();
}

export async function startAutomatedOptionalRuntime() {
  const requestedGeneration = optionalGeneration;
  const services = [
    { name: "新闻洞察", start: startNewsInsightScheduler },
    { name: "美股背景分析", start: startTokenizedStockContextScheduler },
    { name: "短线量化优化", start: startScalpQuantOptimizationScheduler },
    { name: "扫描器复盘", start: startScannerLlmReviewScheduler },
    { name: "量化规则自动研究流水线", start: startQuantResearchPipelineScheduler },
    { name: "美股合约决策", start: () => startTokenizedStockContractLoop({ runImmediately: true }) },
  ];
  for (const service of services) {
    if (!(await isTradingLoopsEnabled()) || suspended || requestedGeneration !== optionalGeneration) return;
    try {
      await service.start();
    } catch (error) {
      logger.warn({ error, service: service.name }, "自动交易辅助服务启动失败");
    }
  }
}

const transition = createAutomatedRuntimeTransition<{ firstDecisionDelayMs?: number; includeOptional?: boolean }>(
  async (options, isCurrent) => {
    const enabled = await isTradingLoopsEnabled();
    if (!isCurrent()) return;
    if (!enabled) {
      stopCoreRuntime();
      return;
    }
    const mode = await getOperationMode();
    if (!isCurrent()) return;

    if (mode === "market_scanner") {
      stopTradingLoop();
      await getMarketScanner().start();
      if (!isCurrent()) return;
      try {
        await startSignalMonitor({ consumeTasksOnly: true, isCurrent });
      } catch (error) {
        logger.warn({ error }, "扫描模式的提醒任务监控启动失败");
      }
      if (!isCurrent()) return;
      await installScannerSignalBridge(isCurrent);
    } else {
      if (!getMarketScanner().getStats().portfolioSource) {
        getMarketScanner().stop();
        uninstallScannerSignalBridge();
      }
      await startTradingLoop({
        runImmediately: options.firstDecisionDelayMs !== undefined,
        initialDelayMs: options.firstDecisionDelayMs,
        isCurrent,
      });
    }
    if (!isCurrent()) return;
    startUnifiedDecisionScheduler();
    if (options.includeOptional) await startAutomatedOptionalRuntime();
  },
  error => logger.error({ error }, "自动交易体系后台启动失败"),
);

export function scheduleAutomatedRuntime(
  delayMs: number, options: { firstDecisionDelayMs?: number; includeOptional?: boolean } = {},
) {
  const includeOptional = options.includeOptional || suspended;
  suspended = false;
  transition.schedule({ ...options, includeOptional }, delayMs);
}

export function startAutomatedRuntime(options: { firstDecisionDelayMs?: number; includeOptional?: boolean } = {}) {
  const includeOptional = options.includeOptional || suspended;
  suspended = false;
  return transition.run({ ...options, includeOptional });
}

export function stopAutomatedRuntime() {
  suspended = true;
  optionalGeneration++;
  transition.cancel();
  stopCoreRuntime();
  stopNewsInsightScheduler();
  stopScalpQuantOptimizationScheduler();
  stopScannerLlmReviewScheduler();
  stopQuantResearchPipelineScheduler();
  stopTokenizedStockContractLoop();
  stopTokenizedStockContextScheduler();
  stopUnifiedDecisionScheduler();
}

export function getActiveOperationMode(): "market_scanner" | "trading_loop" | "idle" | "conflict" {
  const scannerRunning = getMarketScanner().ownsQuantScan();
  const periodicDecisionScheduled = getTradingLoopRuntimeStatus().tradingLoopScheduled;
  if (scannerRunning && periodicDecisionScheduled) return "conflict";
  if (scannerRunning) return "market_scanner";
  if (periodicDecisionScheduled) return "trading_loop";
  return "idle";
}
