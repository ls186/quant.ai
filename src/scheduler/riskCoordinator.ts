import { readReductionPositions } from "../services/reductionPositions";
import { retryInvalidatedPositionRead } from "../services/exchangeReadFailure";
import { quantScans } from "./quantScanCoordinator";
import { sharedDiscovery } from "../marketDiscovery/compatibility";
import { beginDiscovery } from "../marketDiscovery/metrics";
import { observedFundingRate } from "../services/fundingRateHistory";
import { registerAdvancedReload } from "../utils/advancedSettingsRuntime";
import { PROTECTION_CHECK_INTERVAL_MS } from "../quant/protectionEvidence";
import { runStructureExitObservations } from "../services/structureExitObserver";
import { sharedMarketDataCache } from "../services/SharedMarketDataCache";
import { continuePositionExits } from "../quant/exitRequests";
import {continuePositionReductions} from '../quant/reductionRequests';
import {readContractQuantityRules} from '../utils/orderUtils';
import { quantDb } from "../quant/storage";
import { startQuantFundingMonitor, stopQuantFundingMonitor } from "../quant/fundingMonitor";
import { runNativeProtectionCheck } from "../services/nativeProtection";
import { startExchangeUserDataStream, stopExchangeUserDataStream, getExchangeUserDataStreamStatus as getUnifiedExchangeUserDataStreamStatus } from "../services/exchangeUserDataStream";
import { readAccountHistoryStats } from "../database/accountHistorySeed";
import {checkExecutionOwner, quantEnvironment} from "../quant/environment";
import {markUnavailable,temporaryRestrictions} from "../system/instrumentAvailability";
import { syncLlmRestingOrders } from "../services/restingLimitOrderService";
import { MIDTERM_4H_SCHEDULE, runMidTerm4hTrendScan } from "../services/midTermTrendEngine";
import { runMultiQuant } from "../quant/runtime";
import { isTradingLoopsEnabled } from "../system/tradingLoopsSwitch";
import { auditDemoExecution, haltTiming } from "../services/demoExecutionAudit";
import { recoverTransientReadHalt } from "../services/automaticHaltRecovery";
import { getAccountHalt, readEntryEvidence, inspectAndApplyAccountSafety, isNativeLegHalt, type LiveAccountRisk } from "../services/accountSafety";
import { createLogger } from "../utils/loggerUtils";
import { globalBusySymbols } from "../utils/monitoring";
import { exchangeDecimal } from "../utils/exchangeDecimal";
import { createExchangeClient } from "../services/exchangeClient";
import { runStopLossCheck, startStopLossMonitor, stopStopLossMonitor } from "./stopLossMonitor";
import { runTrailingStopCheck, startTrailingStopMonitor, stopTrailingStopMonitor } from "./trailingStopMonitor";
import { runPartialProfitCheck, startPartialProfitMonitor, stopPartialProfitMonitor } from "./partialProfitMonitor";
import { runPositionAdjustCheck, startPositionAdjustMonitor, stopPositionAdjustMonitor } from "./positionAdjustMonitor";
import { runFundingRateCheck, getFundingMonitorSummary } from "./fundingRateMonitor";
import { recordAccountAssets } from "./accountRecorder";
import { getTradingStrategy, getStrategyParams } from "../agents/tradingAgent";
import { RISK_PARAMS } from "../config/riskParams";
import { getFundingRateFromCache, setFundingRateCache, CACHE_TTLS } from "../services/cacheTools";
import { createClient } from "../database/runtimeClient";
import { deferTradeReconciliationRepair, getInconsistentTradeReconciliations, reconcileLocalPositionsWithExchange, repairTradeReconciliationMismatch } from "../utils/tradeReconciliation";
import { discoveryReader } from "../marketDiscovery/compatibility";
import { createSerialTaskScheduler, type SerialTaskScheduler } from "../utils/serialScheduler";
import { recordTradeActionArbitrationCycle, type TradeActionIntent } from "../utils/tradeActionArbiter";
import { evaluateAccountLossGuard, type AccountLossGuardResult } from "./accountLossGuard";

const logger = createLogger({ name: "risk-coordinator", level: "info" });

let scheduler: SerialTaskScheduler | null = null;
let accountSafetyScheduler: SerialTaskScheduler | null = null;
let nativeProtectionScheduler: SerialTaskScheduler | null = null;
let positionExitScheduler: SerialTaskScheduler | null = null;
let executionAuditScheduler: SerialTaskScheduler | null = null;
let orderRecoveryScheduler: SerialTaskScheduler | null = null;
let structureObservationScheduler: SerialTaskScheduler | null = null;
let restingLimitScheduler: SerialTaskScheduler | null = null;
let midTermTrendScheduler: SerialTaskScheduler | null = null;
let multiQuantStandaloneScheduler: SerialTaskScheduler | null = null;
let structureObservationStop: AbortController | null = null;
let running = false;
let accountPeakBalance: number = 0;
let accountCheckCount: number = 0;
let latestPositions: any[] = [];
let latestAccount: ({ totalBalance: number; availableBalance: number; unrealisedPnl: number | null; uplMissing: boolean; returnPercent: number; timestamp: string; dashboardBalance?: { walletBalanceUsdt: number | null; equityCurrency: "USD" | "USDT" | null } } & AccountLossGuardResult) | null = null;
let latestAccountEnvironment: string | undefined;
let latestRiskEnvironment: string | undefined;
let latestLiveAccountRisk: LiveAccountRisk | null = null;

let lastRecordedAt: number = 0;
let lastReconciliationCheckAt: number = 0;
let lastAlertedReconciliationId: number = 0;
const recordIntervalMs = () => Math.max(1, Number.parseInt(process.env.ACCOUNT_RECORD_INTERVAL_MINUTES || "10")) * 60 * 1000;
const reconciliationCheckIntervalMs = () => Math.max(30, Number.parseInt(process.env.TRADE_RECONCILIATION_CHECK_SECONDS || "60")) * 1000;
// 资金费率缓存统一由 cacheTools 维护（TTL见 CACHE_TTLS）

function normalizeBaseSymbol(input: unknown): string {
  return String(input || "").toUpperCase().replace(/[-_]?USDT$/i, "").trim();
}

function extractPositionSymbol(position: unknown): string {
  const rawPosition = position as { contract?: unknown; symbol?: unknown };
  return normalizeBaseSymbol(rawPosition.contract || rawPosition.symbol || "");
}

async function runWithConcurrency<T>(items: T[], concurrency: number, worker: (item: T) => Promise<void>): Promise<void> {
  const limit = Math.max(1, concurrency);
  let index = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (index < items.length) {
      const current = items[index++];
      await worker(current);
    }
  });
  await Promise.all(runners);
}

export async function buildFundingPrefetchSymbols(positions: unknown[]): Promise<string[]> {
  const { getCoreSymbols } = await import("../system/symbolRegistry");
  const active = positions.map(extractPositionSymbol).filter(Boolean);
  const whitelist = await getCoreSymbols().catch(() => RISK_PARAMS.TRADING_SYMBOLS);
  const candidateSymbols = (discoveryReader.read("funding")?.symbols || [])
    .map((symbol) => normalizeBaseSymbol(symbol))
    .filter(Boolean);
  const limit = Math.max(1, Number.parseInt(process.env.RISK_FUNDING_SYMBOL_LIMIT || "40") || 40);
  // Always retain the funding check for positions already held.
  const unavailable = new Set(temporaryRestrictions().map(row => row.symbol));
  const additional = [...candidateSymbols, ...whitelist].filter(s => !unavailable.has(s));
  return Array.from(new Set([...active, ...additional])).slice(0, limit);
}

const POSITION_MUTATING_ACTION_KINDS = new Set<TradeActionIntent["actionKind"]>([
  "force_close",
  "close",
  "partial_close",
  "reduce",
  "add",
  "open",
]);

function hasPositionMutatingIntent(intents: TradeActionIntent[]): boolean {
  return intents.some((intent) => POSITION_MUTATING_ACTION_KINDS.has(intent.actionKind));
}

let coordinatorActive = false;

export function isRiskCoordinatorRunning(): boolean {
  return coordinatorActive;
}

function startMonitorStateMachinesForCoordinator() {
  coordinatorActive = true;
  const previousMode = process.env.RISK_COORDINATOR_MODE;
  process.env.RISK_COORDINATOR_MODE = "true";
  try {
    startTrailingStopMonitor();
    startStopLossMonitor();
    startPartialProfitMonitor();
    startPositionAdjustMonitor();
  } finally {
    if (previousMode === undefined) {
      delete process.env.RISK_COORDINATOR_MODE;
    } else {
      process.env.RISK_COORDINATOR_MODE = previousMode;
    }
  }
}

const manualTasks = new Map<string, () => Promise<void>>();
let manualScheduling = false;
function coordinatorScheduler(options: Parameters<typeof createSerialTaskScheduler>[0]) {
  const scheduler = createSerialTaskScheduler(options);
  if (manualScheduling) {
    manualTasks.set(options.name, async () => { await options.task(); });
    scheduler.start = () => {};
    return scheduler;
  }
  return scheduler;
}
export function startRiskCoordinator() { initializeRiskCoordinator(false); }
/** Offline harness invokes the same registered tasks, without creating live timers. */
export const __riskCoordinatorReplay = {
  start() {
    if (running) throw new Error("risk_coordinator_already_running");
    initializeRiskCoordinator(true);
  },
  async cycle(tasks = ["account-safety", "order-recovery", "native-protection", "position-exit", "structure-exit-observation", "risk-coordinator"]) {
    if (!running || !manualScheduling) throw new Error("manual_coordinator_not_started");
    const completed: string[] = [];
    for (const name of tasks) {
      const task = manualTasks.get(name);
      if (!task) throw new Error(`missing_coordinator_task:${name}`);
      await task(); completed.push(name);
    }
    return completed;
  },
  stop: () => stopRiskCoordinator(),
};
function initializeRiskCoordinator(manual = false) {
  if (running) return;
  manualScheduling = manual;
  manualTasks.clear();
  running = true;
  const strategy = getTradingStrategy();
  const params = getStrategyParams(strategy);
  logger.info(`启动风控协调器（统一10秒调度窗口） - 策略: ${params.name}`);
  // 中文注释：只启动各监控器的状态机与日志，由协调器统一执行单次检查，避免重复定时调度。
  startMonitorStateMachinesForCoordinator();
  if (!manual) startQuantFundingMonitor();
  let latestSafetyAccount: { data: any; fetchedAt: number; environment: string } | null = null;
  accountSafetyScheduler = coordinatorScheduler({
    name: "account-safety", intervalMs: 5000,
    task: async () => {
      const timing = accountSafetyScheduler;
      timing?.markPhase("ownerAndHalt");
      const cli = createClient({ url: process.env.DATABASE_URL || "file:./.voltagent/trading.db" });
      try {
        const environment = quantEnvironment().id;
        await checkExecutionOwner(cli, environment);
        const storedHalt = await getAccountHalt(cli);
        let halt = storedHalt;
        if (!halt?.closeRequired || isNativeLegHalt(halt)) try {
          timing?.markPhase("accountRead");
          const accountSnapshot = await readEntryEvidence(cli, () => createExchangeClient().getFuturesAccount()).catch(error => {
            // A failed refresh invalidates the prior admission and recording evidence.
            latestSafetyAccount = null;
            latestLiveAccountRisk = null;
            latestAccount = null;
            throw error; // Scheduler reports the failure and retries next tick.
          });
          timing?.markPhase("ownerRecheck");
          await checkExecutionOwner(cli, environment);
          latestSafetyAccount = { data: accountSnapshot, fetchedAt: Date.now(), environment };
          timing?.markPhase("riskCheck");
          const checked = await inspectAndApplyAccountSafety(cli, accountSnapshot);
          latestRiskEnvironment = environment;
          latestLiveAccountRisk = checked.risk;
          halt = checked.halt;
          if (checked.risk.status === "unavailable" && checked.risk.basis === "exchange_equity") {
            latestAccount = null;
            logger.warn("账户权益或历史归属未核实，禁止增仓，暂停净值与回撤更新，下一轮重查");
          }
        } catch (error) {
          timing?.markPhase("failureCheck");
          latestSafetyAccount = null;
          latestLiveAccountRisk = null;
          latestAccount = null;
          await checkExecutionOwner(cli, environment);
          halt = await getAccountHalt(cli);
          if (!halt?.closeRequired) throw error;
          logger.warn({error}, "账户证据不可用，保留既有降险范围并在下一轮重查");
        }
        if (halt?.closeRequired) {
          timing?.markPhase("reduction");
          const { closeAllPositions } = await import("./tradingLoop");
          await closeAllPositions(halt.reason, halt);
        }
      } finally { cli.close(); }
    },
    onError: error => logger.error("独立账户风控检查失败，下一轮重试", error),
  });
  accountSafetyScheduler.start({ runImmediately: true });
  let nextHaltWarning=0;
  nativeProtectionScheduler = coordinatorScheduler({
    name: "native-protection", intervalMs: PROTECTION_CHECK_INTERVAL_MS,
    task: async () => {
      const cli = createClient({ url: process.env.DATABASE_URL || "file:./.voltagent/trading.db" });
      try {
        await runNativeProtectionCheck(cli, createExchangeClient);
        try { await recoverTransientReadHalt(cli, createExchangeClient()); }
        catch (error) { logger.warn({error}, "自动恢复核验未通过，保留熔断等待下一轮巡检"); }
      }
      finally {
        try {
          const halt=await getAccountHalt(cli);
          const timing=haltTiming(halt);
          if(!halt)nextHaltWarning=0;
          if(timing?.overdue && Date.now()>=nextHaltWarning){
            nextHaltWarning=Date.now()+300_000;
            logger.warn({reason:halt?.reason,durationMs:timing.durationMs},"账户熔断持续超时或时间无效，请核对订单和持仓保护");
          }
        } finally { cli.close(); }
      }
    },
    onError: error => logger.error(error, "原生止损维护失败"),
  });
  nativeProtectionScheduler.start({ runImmediately: true });
  if (!manual && quantEnvironment().id.startsWith("binance:testnet:")) {
    executionAuditScheduler = coordinatorScheduler({
      name: "demo-execution-audit", intervalMs: 300_000,
      task: async () => {
        const report = await auditDemoExecution(quantDb,createExchangeClient());
        if(!report)return;
        if(report.status!=="matched" || report.diskWarning) logger.warn(report,"测试网对账或磁盘容量需关注");
        else logger.info(report,"测试网交易对账完成");
      },
      onError: error => logger.error(error,"测试网交易对账异常"),
    });
    executionAuditScheduler.start({runImmediately:true});
  }
  // Order recovery must progress even when account/market snapshot collection fails.
  let lastEquityProtectionSyncMs = 0;
  orderRecoveryScheduler = coordinatorScheduler({
    name: "order-recovery", intervalMs: 10000,
    task: async () => {
      const { recoverQuantOrders } = await import("../quant/orderRecovery");
      const { isTokenizedStockModuleEnabled } = await import("../config/tokenizedStockModule");
      const { recoverTokenizedStockContractOrders, syncTokenizedStockPositionProtections } = await import("../services/tokenizedStockContractTradingService");
      const { recoverPositionCycleCandidateLinks } = await import("../scanner/utils/positionCycleRecovery");
      const client = createExchangeClient();
      const { recoverBridgeOrders } = await import("../scanner/utils/bridgeOrderRecovery");
      const recoveries = [
        ["position_cycle", () => recoverPositionCycleCandidateLinks(quantDb, undefined, client)],
        ["quant", () => recoverQuantOrders(quantDb, client)],
        ["bridge", () => recoverBridgeOrders(quantDb, client)],
        ["tokenized_stock", async () => {
          if (!isTokenizedStockModuleEnabled()) return;
          await recoverTokenizedStockContractOrders({ client });
        }],
        ["business_receipts",async()=>{const {syncBusinessReceipts}=await import("../services/receiptSync");await syncBusinessReceipts(quantDb,client);}],
        ["tokenized_stock_protection", async () => {
          if (!isTokenizedStockModuleEnabled()) return;
          const now = Date.now();
          if (now - lastEquityProtectionSyncMs < 30_000) return;
          lastEquityProtectionSyncMs = now;
          const actions = await syncTokenizedStockPositionProtections();
          if (actions.length) logger.info({ actions }, "美股永续独立仓位保护巡检执行");
        }],
      ] as const;
      for (const [source, recover] of recoveries) {
        try { await recover(); }
        catch (error) { logger.warn({ source, error }, "订单恢复批次失败，保留凭据并继续其他批次"); }
      }
    },
    onError: error => logger.warn({error}, "独立订单恢复失败，保留委托等待下一轮"),
  });
  orderRecoveryScheduler.start({ runImmediately: true });
  positionExitScheduler = coordinatorScheduler({
    name: "position-exit", intervalMs: 5000,
    task: async () => {
      for (const result of await continuePositionExits(quantDb)) {
        if (!result.success) logger.warn(`持仓全平请求等待重试 ${result.positionUid}: ${result.reason}`);
      }
      for(const result of await continuePositionReductions(quantDb)) {
        if(!result.success) logger.warn(`授权减仓等待核验 ${result.actionKey}: ${result.reason}`);
      }
    },
    onError: error => logger.error("持仓全平推进失败，保留请求等待下一轮", error),
  });
  positionExitScheduler.start({ runImmediately: true });

  // Existing execution plans must remain managed when observation or new-entry admission is disabled.
  {
    const stop = new AbortController();
    structureObservationStop = stop;
    const seconds = Number(process.env.STRUCTURE_EXIT_OBSERVATION_INTERVAL_SECONDS || 60);
    structureObservationScheduler = coordinatorScheduler({
      name: "structure-exit-observation", intervalMs: (Number.isFinite(seconds) ? Math.max(10, seconds) : 60) * 1000,
      task: async () => {
        const db = createClient({url: process.env.DATABASE_URL || "file:./.voltagent/trading.db"});
        try {
          const result = await runStructureExitObservations(db, {
            active: () => !stop.signal.aborted,
            observeEnabled: process.env.STRUCTURE_EXIT_OBSERVATION_ENABLED !== "false",
            enqueueExit: async(eventId:string)=>{
              const {enqueueStructureExit}=await import("../services/structureExitExecution");
              return enqueueStructureExit(quantDb,eventId,Date.now(),async symbol=>readContractQuantityRules(
                await createExchangeClient().getContractInfo(`${symbol.replace(/_USDT$/,"")}_USDT`),"market"));
            },
            candles: (contract, timeframe, limit) => sharedMarketDataCache.getCandles(contract, timeframe, limit, createExchangeClient()),
            ...(process.env.STRUCTURE_EXIT_OBSERVATION_REVIEW_ENABLED === "true" ? {review:async(eventId:string)=>{
              const {reviewStructureExitObservation}=await import("../services/structureExitReview");
              return reviewStructureExitObservation(db,eventId);
            }} : {}),
          });
          if (result.unavailable || result.reviewAlerts || result.errors.length || result.exitWaiting.length) logger.warn({result}, "结构退出观察或处理需要关注，现有保护继续独立运行");
        } finally {db.close();}
      },
      onError: error => logger.warn({error}, "结构退出观察失败，下一轮重试"),
    });
    structureObservationScheduler.start();
  }

  restingLimitScheduler = coordinatorScheduler({
    name: "resting-limit-orders",
    intervalMs: 5 * 1000,
    task: async () => {
      const timing = restingLimitScheduler;
      timing?.markPhase("cryptoOrders");
      await syncLlmRestingOrders({ liveAccountRisk: getLatestLiveAccountRisk() });
      timing?.markPhase("equityOrders");
      try {
        const { isTokenizedStockModuleEnabled } = await import("../config/tokenizedStockModule");
        if (isTokenizedStockModuleEnabled()) {
          const { syncTokenizedStockRestingOrders } = await import("../services/tokenizedStockContractTradingService");
          const eqRes = await syncTokenizedStockRestingOrders({ liveAccountRisk: getLatestLiveAccountRisk() });
          if (eqRes.settled > 0 || eqRes.cancelled > 0) {
            logger.info(
              `美股被动限价挂单巡检完成: checked=${eqRes.checked}, settled=${eqRes.settled}, cancelled=${eqRes.cancelled}`,
            );
          }
        }
      } catch (eqErr) {
        logger.warn(`美股被动限价挂单后台巡检失败: ${String(eqErr)}`);
      }
      timing?.markPhase("portfolioRecovery");
      const {recoverPortfolio}=await import("../portfolio/recovery");
      const {executionAvailable}=await import("../portfolio/reservation");
      if(executionAvailable()){
        const db=createClient({url:process.env.DATABASE_URL||"file:./.voltagent/trading.db"});
        try{await recoverPortfolio(db,createExchangeClient());}finally{db.close();}
      }
    },
    onError: (error) => logger.warn(`中长线被动挂单后台巡检失败: ${String(error)}`),
  });
  restingLimitScheduler.start();

  midTermTrendScheduler = coordinatorScheduler({
    name: "midterm-4h-trend",
    // Keep exit maintenance every five minutes, allowing the exchange to finalize bars.
    ...MIDTERM_4H_SCHEDULE,
    task: async () => {
      const started = Date.now();
      const loopsOn = await isTradingLoopsEnabled().catch(() => false);
      const scan = await runMidTerm4hTrendScan({ allowNewEntries: loopsOn });
      if (scan.reason === "bar_already_evaluated" && !scan.errors) return;
      const timing = {
        barClose: scan.barClose, lagMs: started - scan.barClose,
        durationMs: Date.now() - started, evaluated: scan.evaluated, errors: scan.errors,
        reason: scan.reason?.split(":")[0] ?? "completed",
      };
      if (scan.errors || (scan.skipped && scan.reason !== "disabled")) {
        logger.warn(timing, "4H 扫描跳过或存在异常");
      } else if (!scan.skipped) {
        logger.info(timing, "4H 扫描完成");
      }
    },
    onError: (error) => logger.warn(`4H中长线趋势直通引擎扫描失败: ${String(error)}`),
  });
  midTermTrendScheduler.start({ runImmediately: false });

  // 中文注释：独立 15m/多策略量化兜底调度器。
  // 当运行模式切换为 AI 交易循环（marketScanner 停机）时，仍保持多策略量化与 4H 中长线引擎 24x7 并行运行；
  // 若 marketScanner 处于运行态，则交由其现有主循环驱动，不重复执行。
  // 扫描器和独立调度均在获得执行权后读取相同的策略候选池。
  multiQuantStandaloneScheduler = coordinatorScheduler({
    name: "multi-quant-standalone",
    intervalMs: 15 * 1000,
    task: async () => {
      const timing = multiQuantStandaloneScheduler;
      timing?.markPhase("eligibility");
      const ticket=sharedDiscovery()?quantScans.capture("standalone"):undefined;
      if (!(await isTradingLoopsEnabled().catch(() => false))) return;
      const { getMarketScanner } = await import("../scanner/marketScanner");
      if(sharedDiscovery()){
        if(!ticket || getMarketScanner().isPrimaryScanner()) return;
        const batchId=quantScans.nextBatch();
        await runStandaloneBatch((markets,options)=>quantScans.trigger("standalone",batchId,ticket,
          markets,options?.marketReadBudgetMs??25000,options),()=>running && !getMarketScanner().isPrimaryScanner(), timing);
        return;
      }
      if (getMarketScanner().ownsQuantScan()) return;
      await runStandaloneBatch(runMultiQuant, () => running && !getMarketScanner().ownsQuantScan(), timing);
    },
    onError: (error) => logger.warn(`独立多策略量化扫描失败: ${String(error)}`),
  });
  multiQuantStandaloneScheduler.start({ runImmediately: false });


  // 统一调度：每10秒采集一次持仓快照并分发
  const exec = async () => {
    try {
      const fundingScope=quantEnvironment().id;
      const exchangeClient = createExchangeClient();
      // 账户净值峰值监控（统一）
      try {
        accountCheckCount++;
        const account =
          latestSafetyAccount?.environment === fundingScope && Date.now() - latestSafetyAccount.fetchedAt <= 5500
            ? latestSafetyAccount.data
            : await exchangeClient.getFuturesAccount();
        const accountTotal = exchangeDecimal(account.total, "账户余额");
        const unrealisedPnl = exchangeDecimal(account.unrealisedPnl ?? 0, "账户未实现盈亏");
        const totalBalance = accountTotal + unrealisedPnl;
        const uplMissing = account.uplMissing === true || account.unrealisedPnl == null;
        const availableBalance = exchangeDecimal(account.available, "账户可用余额");
        if (!Number.isFinite(totalBalance)) throw new Error("账户净值无效");
        let initialBalance: number | null = null;
        const historyDb = createClient({ url: process.env.DATABASE_URL || "file:./.voltagent/trading.db" });
        try {
          const stats = await readAccountHistoryStats(historyDb, quantEnvironment());
          initialBalance = stats.unresolved ? null : stats.baseline ?? totalBalance;
        } catch {
          logger.warn("账户历史不可用，暂停累计亏损估算");
        } finally { historyDb.close(); }
        const returnPercent = initialBalance && initialBalance > 0 ? ((totalBalance - initialBalance) / initialBalance) * 100 : 0;
        const lossGuard = evaluateAccountLossGuard({
          currentEquity: totalBalance,
          stopLossEquity: Number.parseFloat(process.env.ACCOUNT_STOP_LOSS_USDT || "50"),
          initialEquity: initialBalance,
          maxLossUsdt: Number.parseFloat(process.env.ACCOUNT_MAX_LOSS_USDT || "0"),
        });
        if (fundingScope !== quantEnvironment().id) throw new Error("账户快照环境已变化");
        if (latestAccountEnvironment !== fundingScope) {
          accountPeakBalance = lastRecordedAt = 0;
          latestAccountEnvironment = fundingScope;
        }
        latestAccount = {
          totalBalance,
          availableBalance,
          unrealisedPnl: uplMissing ? null : unrealisedPnl,
          uplMissing,
          returnPercent,
          timestamp: new Date().toISOString(),
          dashboardBalance: account.dashboardBalance,
          ...lossGuard,
        };
        if (accountPeakBalance === 0) {
          accountPeakBalance = totalBalance;
        }
        const newPeak = totalBalance > accountPeakBalance;
        if (newPeak) {
          const oldPeak = accountPeakBalance;
          accountPeakBalance = totalBalance;
          logger.info(`💰 账户净值创新高: ${oldPeak.toFixed(2)} USDT → ${accountPeakBalance.toFixed(2)} USDT`);
        }
        const nowTs = Date.now();
        if (newPeak || nowTs - lastRecordedAt >= recordIntervalMs()) {
          if (await recordAccountAssets(true, account)) lastRecordedAt = nowTs;
        }
      } catch (e: any) {
        latestAccount = null;
        logger.warn(`账户净值峰值监控失败: ${e.message || e}`);
      }
      // Position reconciliation remains independent of the account valuation.
      {
        const nowTs = Date.now();
        if (nowTs - lastReconciliationCheckAt >= reconciliationCheckIntervalMs()) {
          lastReconciliationCheckAt = nowTs;
          let cli: ReturnType<typeof createClient> | null = null;
          try {
            cli = createClient({ url: process.env.DATABASE_URL || "file:./.voltagent/trading.db" });
            const inconsistent = await getInconsistentTradeReconciliations(cli, {
              afterId: lastAlertedReconciliationId,
              limit: 20,
            });
            for (const item of inconsistent) {
              logger.error(
                `交易后对账不一致: id=${item.id}, order=${item.orderId}, ${item.symbol} ${item.type}/${item.side}, ` +
                `exchange=${item.exchangePositionStatus}:${item.exchangePositionSize}, ` +
                `local=${item.localPositionStatus}:${item.localPositionSize}, status=${item.internalOrderStatus}`,
              );
              lastAlertedReconciliationId = Math.max(lastAlertedReconciliationId, item.id);
            }
            const due = await getInconsistentTradeReconciliations(cli, { repairDueAt: nowTs, limit: 20 });
            for (const item of due) {
              const retryAt = nowTs + reconciliationCheckIntervalMs();
              await deferTradeReconciliationRepair(cli, item.id, retryAt);
              try {
                const repair = await repairTradeReconciliationMismatch({
                  dbClient: cli,
                  exchangeClient,
                  reconciliation: { ...item, details: { ...item.details, nextRepairAt: retryAt } },
                });
                if (repair.repaired) {
                  logger.warn(
                    `自动对账已按交易所修正本地持仓: id=${item.id}, ${item.symbol}, action=${repair.action}, ` +
                    `exchange=${repair.exchangePositionStatus}:${repair.exchangePositionSize}`,
                  );
                } else {
                  logger.warn(`自动对账未修正本地持仓: id=${item.id}, ${item.symbol}, reason=${repair.reason || "unknown"}`);
                }
              } catch (error) {
                logger.warn({ error, reconciliationId: item.id }, "逐笔对账等待下次重试");
              }
            }
            const fullPositionRepairs = await reconcileLocalPositionsWithExchange({
              dbClient: cli,
              exchangeClient,
              // 中文注释：开平仓动作尚未完成本地落库时跳过对应币种，避免生成重复 reconciled 仓位。
              skipSymbols: globalBusySymbols,
            });
            for (const repair of fullPositionRepairs) {
              logger.warn(
                `全量持仓对账已按交易所修正本地持仓: ${repair.symbol}, action=${repair.action}, reason=${repair.reason}, ` +
                `exchange=${repair.exchangePositionStatus}:${repair.exchangePositionSize}`,
              );
            }
          } catch (reconcileError: any) {
            logger.warn(`交易后对账巡检失败: ${reconcileError?.message || reconcileError}`);
          } finally {
            cli?.close();
          }
        }
      }
      let { positions, complete } = await retryInvalidatedPositionRead(
        () => readReductionPositions(exchangeClient, false),
        { maxAttempts: 3 },
      );
      // Never publish a partial book to consumers that may increase risk.
      if (complete) latestPositions = positions;
      const autoCloseEnabled = getStrategyParams(getTradingStrategy()).enableCodeLevelProtection === true;
      // 改为串行执行，确保优先级顺序
      const cycleId = `risk-${Date.now()}`;
      const tradeActionIntents: TradeActionIntent[] = [];
      const refreshPositionsAfterTradeActions = async (intents: TradeActionIntent[], source: string) => {
        if (!hasPositionMutatingIntent(intents)) {
          return;
        }
        ({ positions, complete } = await retryInvalidatedPositionRead(
          () => readReductionPositions(exchangeClient),
          { maxAttempts: 3 },
        ));
        if (complete) latestPositions = positions;
        logger.info(`风控动作后已刷新持仓快照: ${source}, 动作数=${intents.length}`);
      };

      let dispatchStage = "stop_loss";
      let dispatchCompleted = false;
      try {
        const stopLossIntents = await runStopLossCheck(positions, { cycleId }) || [];
        tradeActionIntents.push(...stopLossIntents);
        dispatchStage = "stop_loss_refresh";
        await refreshPositionsAfterTradeActions(stopLossIntents, "stop_loss");

        dispatchStage = "trailing_stop";
        const trailingStopIntents = await runTrailingStopCheck(autoCloseEnabled, positions, { cycleId }) || [];
        tradeActionIntents.push(...trailingStopIntents);
        dispatchStage = "trailing_stop_refresh";
        await refreshPositionsAfterTradeActions(trailingStopIntents, "trailing_stop");

        dispatchStage = "partial_profit";
        const partialProfitIntents = await runPartialProfitCheck(positions, { cycleId }) || [];
        tradeActionIntents.push(...partialProfitIntents);
        dispatchStage = "partial_profit_refresh";
        await refreshPositionsAfterTradeActions(partialProfitIntents, "partial_profit");

        if (!complete) {
          dispatchStage = "unsupported_exposure";
          return;
        }
        dispatchStage = "position_adjust";
        const positionAdjustIntents = await runPositionAdjustCheck(positions, { cycleId }) || [];
        tradeActionIntents.push(...positionAdjustIntents);
        dispatchStage = "position_adjust_refresh";
        await refreshPositionsAfterTradeActions(positionAdjustIntents, "position_adjust");
        dispatchCompleted = true;
      } finally {
        // Retain observed intents even when the post-trade refresh aborts dispatch.
        // This describes dispatch progress, not exchange execution success.
        try {
          if (tradeActionIntents.length > 0 || process.env.TRADE_ACTION_ARBITER_AUDIT_ALL === "true") {
            await recordTradeActionArbitrationCycle(tradeActionIntents.map(intent => ({
              ...intent,
              metadata: { ...intent.metadata, coordinatorDispatch: dispatchCompleted ? "complete" : "incomplete", coordinatorLastStage: dispatchStage },
            })), { cycleId, shadowOnly: true });
          }
        } catch (auditError) {
          if (dispatchCompleted) throw auditError;
          logger.warn({ error: auditError, cycleId, dispatchStage }, "中断风控周期的动作审计写入失败，保留原始调度错误");
        }
      }
      try {
        // 中文注释：运行时动态获取允许的符号列表（支持黑白名单模式）
        const symbols: string[] = await buildFundingPrefetchSymbols(positions);
        const concurrency = Math.max(1, Number.parseInt(process.env.RISK_FUNDING_FETCH_CONCURRENCY || "3") || 3);
        await runWithConcurrency(symbols, concurrency, async (sym) => {
          const cached = getFundingRateFromCache(sym);
          if (cached === null) {
            try {
              // 统一通过交易所客户端并走限流器获取资金费率，避免大币池并发打满接口。
              const fundingRate: any = await exchangeClient.getFundingRate(`${sym}_USDT`);
              const r = observedFundingRate(fundingRate?.r ?? fundingRate?.funding_rate ?? fundingRate?.rate);
              if (Number.isFinite(r)) setFundingRateCache(sym, r);
            } catch (e: any) {
              markUnavailable(fundingScope,sym,"funding",e);
              // 其他资金费率错误静默处理，避免风控循环日志过载。
            }
          }
        });
      } catch {}
      // 资金费率累计监控（在更新资金费率缓存后执行）
      await runFundingRateCheck(positions);
    } catch (err: any) {
      logger.warn(`风控协调器执行失败: ${err.message || err}`);
      if (manualScheduling) throw err;
    }
  };
  scheduler = coordinatorScheduler({
    name: "risk-coordinator",
    intervalMs: 10 * 1000,
    task: exec,
    onError: (error) => logger.warn(`风控协调器调度失败: ${String(error)}`),
  });
  scheduler.start({ runImmediately: true });
  if (!manualScheduling) {
    startExchangeUserDataStream({
      onPositionsRefreshed: (freshPositions) => {
        if (Array.isArray(freshPositions)) {
          latestPositions = freshPositions;
        }
      },
    });
  }
}

export function stopRiskCoordinator() {
  if (!running) return;
  running = false;
  if(sharedDiscovery() && quantScans.status().owner==="standalone") quantScans.invalidate();
  manualTasks.clear();
  manualScheduling = false;
  stopExchangeUserDataStream();
  stopQuantFundingMonitor();
  if (scheduler) { scheduler.stop(); scheduler = null; }
  accountSafetyScheduler?.stop();
  accountSafetyScheduler = null;
  nativeProtectionScheduler?.stop();
  nativeProtectionScheduler = null;
  positionExitScheduler?.stop();
  positionExitScheduler = null;
  executionAuditScheduler?.stop();
  executionAuditScheduler = null;
  orderRecoveryScheduler?.stop();
  orderRecoveryScheduler = null;
  structureObservationStop?.abort();
  structureObservationStop = null;
  structureObservationScheduler?.stop();
  structureObservationScheduler = null;
  restingLimitScheduler?.stop();
  restingLimitScheduler = null;
  midTermTrendScheduler?.stop();
  midTermTrendScheduler = null;
  multiQuantStandaloneScheduler?.stop();
  multiQuantStandaloneScheduler = null;
  stopTrailingStopMonitor();
  stopStopLossMonitor();
  stopPartialProfitMonitor();
  stopPositionAdjustMonitor();
  coordinatorActive = false;
  logger.info("风控协调器已停止");
}

export function getRiskCoordinatorRuntimeStatus() {
  return scheduler?.getStatus() || null;
}

export function getLatestAccountSnapshot() {
  return latestAccountEnvironment === quantEnvironment().id ? latestAccount : null;
}

export function getLatestLiveAccountRisk() {
  return latestRiskEnvironment === quantEnvironment().id ? latestLiveAccountRisk : null;
}

export function getLatestPositionsSnapshot() {
  return latestPositions;
}

export function getLatestFundingRate(symbol: string): number | null {
  return getFundingRateFromCache(symbol);
}

/**
 * 获取资金费率监控状态（供 API 和仪表盘使用）
 */
export function getFundingRateMonitorStatus() {
  return getFundingMonitorSummary();
}

export function getExchangeUserDataStreamStatus() {
  return getUnifiedExchangeUserDataStreamStatus();
}

registerAdvancedReload("risk-observation-interval", updates => () => {
  if (updates.STRUCTURE_EXIT_OBSERVATION_INTERVAL_SECONDS !== undefined) {
    structureObservationScheduler?.updateInterval(Math.max(10, Number(updates.STRUCTURE_EXIT_OBSERVATION_INTERVAL_SECONDS)) * 1000);
  }
});


/** The scheduler retains the loop and ownership checks. No default execution callback. */
export async function runStandaloneBatch(
  invoke: typeof runMultiQuant,
  isCurrent: () => boolean,
  timing?: Pick<SerialTaskScheduler, "markPhase"> | null,
) {
  timing?.markPhase("discoverySetup");
  const trace = await beginDiscovery("standalone", 25_000);
  timing?.markPhase("universeSelection");
  const dispatch=()=>invoke([], {
    selectUniverse:true,
    onSelected:(markets,pool)=>{
      timing?.markPhase("strategyScan");
      trace?.compare(markets,()=>pool?.members.map(({symbol})=>({symbol})) ?? [], {}, markets, pool?.snapshotId);
      trace?.dispatch("standalone",25_000,markets);
    },
    onDiscovery:trace?.evaluation,
    isCurrent,
    marketReadBudgetMs:25_000,
  });
  await (trace?trace.run(dispatch):dispatch()).catch(error=>{ trace?.failed(); throw error; });
}
