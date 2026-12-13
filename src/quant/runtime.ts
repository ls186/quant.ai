import { readBeforeScanDeadline } from "../scanner/utils/readDeadline";
import {captureNewsShadowEvidence, recordRuntimeNewsShadowAssessment} from "../services/newsInsightService";
import { captureQuantShadowControl, assertQuantShadowControl, type QuantShadowControl } from "./shadowControl";
import { sendNotification } from '../services/notificationService';
import { quantTimeframeMs } from "./timeframe";
import { hasRecentQuantOpen, validationConfig, validationDue, validationSignal } from "./testnetCadence";
import { minuteScalpCostProfile, MINUTE_SCALP, assertMinuteScalpTiming, assertMinuteScalpBook, waitMinuteScalpData } from "./minuteScalp";
import { resolveMinuteScalpUniverse, type MinuteScalpUniverseDeps, type MinuteScalpUniverseState } from "./minuteScalpUniverse";
import { capturePaperFundingCoverage, assertPaperFundingCoverage } from "./paperFundingGuard";
import { assertExpectedQuantConfigRevision, assertQuantConfigPrecondition, type QuantConfigPrecondition } from './configRevision';
import { probeExecutionQuote } from '../services/executionQuoteProbe';
import { captureQuantEntryCompatibility } from "./entryAdmission";
import { assertRuntimeConfigSnapshot } from "../utils/runtimeConfig";
import { selectCompatibleLeverage, type LeverageSelectionEvidence } from "./leverageSelection";
import { validationLeverageForStop } from "./exitPolicy";
import { getEffectiveProtectionParams } from "../services/riskConfigService";
import { getRiskResolutionEvidence } from "./riskObservation";
import { riskConfigRevision } from "./riskConfigRevision";
import {captureQuantSignalConfig,assertQuantSignalConfig,assertQuantSignalConfigRevision,type QuantSignalConfig} from './signalConfig';
import {QuantEntryBlockedError} from './entryGuard';
import {assessCandidateExecution,assessCandidateQuantity,canTryNextValidationCandidate,rankExecutableCandidates,type CandidateExecutionAssessment} from './candidateExecution';
import {buildOpenOrderExecutionParams} from '../services/openOrderExecution';
import {claimRankedCandidate} from './candidateClaim';
import {setImmediate as yieldToEventLoop} from 'node:timers/promises';
import { liquidityMessage, quantEntryDeviationLimits, quantInstrumentBlock, quantSignalTimingBlock } from "./entryGuard";
import { aiMarketSnapshot, buildQuantSelectionContext } from "./aiMarketContext";
import { captureAiMarketObservation, observeAiMarketChange } from './aiMarketChange';
import { observeTrendSlope } from './trendSlopeObservation';
import {alignShadowRisk,type PrimaryRiskReceipt} from './shadowRiskAlignment';
import { selectWithAi, inspectAiSelection, nextAiAttemptAt, aiStateApplies } from "./aiSelector";
import { providerRetryAt } from "./aiProviderCooldown";
import { loadRuntimeLlmConfig } from "../agents/llmConfig";
import { createHash } from "node:crypto";
import {
	initQuantStorage,
	quantDb as db,
	loadQuantConfig,
	writeQuantConfigWithRevision,
} from "./storage";
import {
	evaluateStrategies,
	quantExecutionHistoryBars,
	setQuantRegimeOverrides,
	setQuantStrategyTuningOverrides,
	type QuantConfig,
	type QuantSignal,
} from "./strategies";
import { quantExecutionContext, quantMarginBudgetAllows, quantUnrealizedLoss } from "./executionContext";
import { assertQuantEnvironment, bindQuantEnvironment, quantEnvironment } from "./environment";
import { assertQuantLeverage, quantLeverageLimit } from "./leverage";
import { scannerMarketDataCache } from "../services/scannerMarketDataCache";
import { createExchangeClient, getExchangeType } from "../services/exchangeClient";
import { readEntryLiquidity } from "../services/scannerExecutionGuard";
import { getAccountHalt } from "../services/accountSafety";
import { getRuntimeNumber, getRuntimeString } from "../utils/runtimeConfig";
import { createLogger } from "../utils/loggerUtils";
import {runtimeMonitoring, runtimeMonitoringWriterStats} from '../services/runtimeMonitoring';
import { quantEntryPlan } from "./entryPlan";
import { refreshQuantPaperPositions } from "./paperLifecycle";
import { pendingQuantOrders } from "./orderJournal";
import { pendingPositionCycleOrders } from "../scanner/utils/pendingPositionCycleOrders";
import { pendingPositionExits } from "./exitRequests";
import {pendingPositionReductions} from './reductionRequests';
import { pendingNativeProtections } from "../services/nativeProtectionJournal";
import { createQuantExitPolicy } from "./exitPolicy";
import { quantFundingStatus, syncQuantFunding } from "./fundingLedger";
import { readPaperAccountHalt } from "./paperAccountStore";
import { capturePaperAccountAdmission,assertPaperAccountAdmission,assertPaperAccountCommitClock } from "./paperAccountAdmission";
import { loadQuantStrategyHealth, quantStrategyHealthRiskScale } from "./strategyHealth";
import { allocateQuantRisk, allocateQuantLiveRisk, loadQuantPaperExposure, quantPaperDailyLoss, rankQuantCandidates, resolveQuantDirectionConflict, DIRECTION_CONFLICT_DOMINANCE } from "./portfolio";
import { loadEntrySizingConfig, updateEntrySizing, sizingFillRisk, writeEntrySizingAudit } from "../services/entryRiskSizing";
import { refreshPaperAccount } from "./paperAccountMonitor";
import { quantCorrelation } from "./correlation";
import { quantAiFeedback } from "./aiFeedback";
import { scheduleAiForecasts, aiForecastWorkStats } from "./aiForecastScheduler";
import { ruleExecutionGeneration } from "./ruleExecutionState";
import { ruleExecutionSlot,evaluateRuleExecution } from "./ruleExecution";
import { createScannerMarketClient } from "../services/scannerMarketClient";
import { quantSimulationSource, sizeQuantSimulation } from "./simulationExecution";
import { closedRegimeCandles, ClosedRegimeCoverageError } from "../utils/closedRegimeCandles";
import { exchangeDecimal } from "../utils/exchangeDecimal";
import { readQuantClosedCandleWindow } from "./closedCandleWindow";
import { applyQuantRegimeGuards, readQuantRegimeGuardConfig, summarizeBtcLeader } from "./regimeQuality";
const logger = createLogger({ name: "multi-quant", level: "info" });
let infeasibleConfigKey = "";
let lastRoutinePruneAt = 0;
const ROUTINE_PRUNE_INTERVAL_MS = 6 * 3600_000;
const ROUTINE_RETENTION_DAYS = 7;

async function pruneRoutineQuantEventsIfDue(): Promise<void> {
	const now = Date.now();
	if (now - lastRoutinePruneAt < ROUTINE_PRUNE_INTERVAL_MS) return;
	lastRoutinePruneAt = now;
	try {
		const cutoffIso = new Date(now - ROUTINE_RETENTION_DAYS * 86_400_000).toISOString();
		await db.execute({
			sql: "DELETE FROM quant_events WHERE status IN ('evaluated','risk_config_observed') AND created_at < ?",
			args: [cutoffIso],
		});
	} catch (error) {
		logger.warn({ error: String(error) }, "定期清理过期常规量化评估事件失败（不影响交易）");
	}
}

async function checkPostLossReentryCooldown(symbol: string, side: "long" | "short"): Promise<string | null> {
	const cooldownMinutes = Math.max(0, Math.min(240, await getRuntimeNumber("QUANT_POST_SL_COOLDOWN_MINUTES", 60)));
	if (cooldownMinutes <= 0) return null;
	try {
		const row = (
			await db.execute({
				sql: `SELECT pnl, timestamp FROM trades
				      WHERE UPPER(symbol)=UPPER(?) AND LOWER(side)=LOWER(?) AND type='close'
				      ORDER BY id DESC LIMIT 1`,
				args: [symbol, side],
			})
		).rows[0] as { pnl?: unknown; timestamp?: unknown } | undefined;
		if (!row) return null;
		const pnl = Number(row.pnl);
		if (!Number.isFinite(pnl) || pnl >= 0) return null;
		const closedAt = Date.parse(String(row.timestamp || ""));
		if (!Number.isFinite(closedAt)) return null;
		const elapsedMin = (Date.now() - closedAt) / 60_000;
		if (elapsedMin >= 0 && elapsedMin < cooldownMinutes) {
			return `同币同向止损冷却中：${symbol} ${side === "long" ? "做多" : "做空"} 最近亏损平仓(${pnl.toFixed(2)}U)距今 ${elapsedMin.toFixed(0)}m < ${cooldownMinutes}m，禁止连续接飞刀`;
		}
	} catch {
		// Fail-open on isolated test DB without trades table
	}
	return null;
}
let tail: Promise<unknown> = Promise.resolve();
function serial<T>(fn: () => Promise<T>): Promise<T> {
	const task = tail.then(fn, fn);
	tail = task.catch(() => {});
	return task;
}
export async function saveQuantConfig(value: unknown, precondition?: QuantConfigPrecondition | string) {
  return (await saveQuantConfigWithRevision(value, precondition)).config;
}
export function saveQuantConfigWithRevision(value: unknown, precondition?: QuantConfigPrecondition | string) {
	return serial(async () => {
		const { validateQuantConfig } = await import("./strategies");
		const c = validateQuantConfig(value);
		assertQuantLeverage(c.leverage);
		if (typeof precondition === 'string') await assertExpectedQuantConfigRevision(db, precondition);
		else if (precondition) await assertQuantConfigPrecondition(db,c,precondition);
		if (c.mode === "multi") {
			await initQuantStorage();
			await bindQuantEnvironment(db, c.execution);
		}
		return writeQuantConfigWithRevision(c, precondition);
	});
}
const health = { lastScanAt: 0, lastError: "", markets: 0,
  minuteScalp: { scans: 0, lastQueueMs: 0, lastScanMs: 0, scanBudgetMs: MINUTE_SCALP.scanBudgetMs,
    signalAgeMs: MINUTE_SCALP.signalAgeMs, quoteAgeMs: MINUTE_SCALP.quoteAgeMs, symbols: [] as string[], budgetExceeded: 0,
    universe: undefined as MinuteScalpUniverseState | undefined } };
function minuteScalpUniverseDeps(c: QuantConfig): MinuteScalpUniverseDeps {
  return {
    candles: symbol => scannerMarketDataCache.getCandles(`${symbol}_USDT`, "1m", 80),
    health: symbol => loadQuantStrategyHealth(db, "minute_scalp", symbol),
    book: async symbol => {
      const client = createScannerMarketClient(), contract = `${symbol}_USDT`;
      const instrument = await client.getContractInfo(contract);
      const reads = new Map<number, ReturnType<typeof client.getOrderBook>>();
      const read = (depth: number) => { if (!reads.has(depth)) reads.set(depth, client.getOrderBook(contract, depth)); return reads.get(depth)!; };
      const top = await read(20), mid = (Number(top.bids?.[0]?.p) + Number(top.asks?.[0]?.p)) / 2;
      const limits = { maxDeviationBps: 20, maxSpreadBps: c.maxSpreadBps, minDepthUsdt: c.minDepthUsdt };
      const multiplier = Number(instrument.quantoMultiplier ?? instrument.quanto_multiplier);
      const sides = await Promise.all((["long", "short"] as const).map(side => readEntryLiquidity(read, mid, side, limits, multiplier)));
      const spreadBps = Number(sides[0].spreadBps), depthUsdt = Math.min(...sides.map(s => Number(s.depthUsdt)));
      if (!Number.isFinite(spreadBps) || !Number.isFinite(depthUsdt)) throw new Error("盘口数据无效");
      return { spreadBps, depthUsdt };
    },
  };
}
export async function quantStatus(options: {
  includeFeedback?: boolean;
  includeRecent?: boolean;
  readFeedback?: () => ReturnType<typeof quantAiFeedback>;
} = {}) {
	await initQuantStorage();
  const environment=quantEnvironment();
 const config = await loadQuantConfig();
 const aiProvider = await loadRuntimeLlmConfig();
 const aiProviderRetryAt = await providerRetryAt(aiProvider);
	const summary = await db.execute(
		"SELECT strategy,execution,status,COUNT(*) AS count FROM quant_events GROUP BY strategy,execution,status",
	);
	const recent = options.includeRecent === false ? {rows:[]} : await db.execute(
		"SELECT * FROM quant_events ORDER BY created_at DESC LIMIT 30",
	);
	const paper = await db.execute(
		"SELECT strategy,status,COUNT(*) AS count,COALESCE(SUM(pnl),0) AS pnl FROM quant_paper_positions GROUP BY strategy,status",
	);
	const table = await db.execute(
		"SELECT name FROM sqlite_master WHERE type='table' AND name='trades'",
	);
	const live = table.rows.length
		? await db.execute(
				"SELECT e.strategy,e.execution,COUNT(t.id) AS fills,COALESCE(SUM(CASE WHEN t.type='close' THEN t.pnl ELSE 0 END),0) AS realizedPnl FROM quant_events e JOIN trades t ON t.position_uid=json_extract(e.payload,'$.result.positionUid') WHERE e.execution IN ('testnet','live') AND e.id LIKE 'signal:%' AND e.status IN ('opened','rolled_back') AND t.status='filled' GROUP BY e.strategy,e.execution",
			)
		: { rows: [] };
	const ai = await db.execute(
		"SELECT key,value FROM system_config WHERE key LIKE 'quant:ai:%'",
	);
	return {
		forecastWork: aiForecastWorkStats(),
		aiFeedback: options.includeFeedback === false ? undefined : await (options.readFeedback?.() ?? quantAiFeedback(db)),
		aiProviderRetryAt,
		environment,
		funding: await quantFundingStatus(db),
		pendingOrders: [...(await pendingQuantOrders(db)).map(order => ({ clientOrderId: order.client_order_id, orderId: order.order_id,
			symbol: order.symbol, action: order.action, status: order.status, createdAt: order.created_at, lastError: order.last_error })), ...await pendingNativeProtections(db),
          ...await pendingPositionCycleOrders(db),
          ...(await pendingPositionExits(db)).map(request=>({positionUid:request.position_uid,symbol:request.symbol,action:"exit",
            status:request.environment===environment.id?"exiting":"exit_blocked",createdAt:request.created_at,
            lastError:request.environment===environment.id?`全平目标已保留，剩余 ${request.remaining} 张。每笔确认后继续；待核对订单恢复前不会再次下单。`:
              `全平请求属于其他账户或环境，已禁止下单。保留剩余 ${request.remaining} 张及原始请求供核对。`})),
          ...(await pendingPositionReductions(db)).map(request=>({positionUid:request.position_uid,symbol:request.symbol,action:'reduce',
            status:request.environment===environment.id?'reducing':'reduction_blocked',createdAt:request.created_at,
            lastError:request.environment===environment.id?`减仓目标剩余 ${request.target_remaining} 张；已确认成交后继续，重复触发不追加减仓。`:'减仓授权属于其他账户或环境，禁止下单。'}))],
		limits: { maxLeverage: quantLeverageLimit() },
		ai: ai.rows.map((row) => {
			const state=JSON.parse(String(row.value)),applicable=aiStateApplies(state,config,aiProvider);
			return {
			symbol: String(row.key).slice(9),
			...state,
 applicable,selectionEnabled:config.mode==='multi'&&config.selection==='ai',
 nextAttemptAt: Math.max(aiProviderRetryAt,nextAiAttemptAt(applicable?state:undefined,config)),
 fallback:config.aiFallback, minConfidence:config.aiMinConfidence,
		};}),
		health,
    strategyPause: config.mode === "multi" && config.strategies.includes("minute_scalp") && !minuteScalpCostProfile(config).feasible ? {strategy:"minute_scalp",status:"config_infeasible",reason:minuteScalpCostProfile(config).reason} : null,
		monitoring: {...runtimeMonitoring.snapshot({environment:environment.id,execution:config.execution}), writer:runtimeMonitoringWriterStats()},
		summary: summary.rows,
		recent: recent.rows,
		paper: paper.rows,
		live: live.rows,
	};
}
function eventStatement(
	id: string,
	symbol: string,
	strategy: string,
	bar: number,
	execution: string,
	status: string,
	reason: string,
	payload: unknown,
) {
	return {
		sql: "INSERT INTO quant_events(id,symbol,strategy,bar_close,execution,status,reason,payload,created_at) VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET status=excluded.status,reason=excluded.reason,payload=excluded.payload WHERE NOT (COALESCE(json_extract(quant_events.payload,'$.result.recovered'),0)=1 AND excluded.status IN ('pending','error','blocked'))",
		args: [
			id,
			symbol,
			strategy,
			bar,
			execution,
			status,
			reason,
			JSON.stringify(payload),
			new Date().toISOString(),
		],
	};
}
async function event(...args: Parameters<typeof eventStatement>) {
  await db.execute(eventStatement(...args));
  try {
    const [id,symbol,strategy,bar,execution,status,reason,payload] = args;
    runtimeMonitoring.recordAll({id,symbol,strategy,bar,execution,status,reason,payload,environment:quantEnvironment().id});
  } catch { /* Diagnostics cannot change the persisted decision. */ }
}
async function budget(
	c: QuantConfig,
	s: QuantSignal,
): Promise<string | undefined> {
	if (c.execution === "paper") {
		if(await readPaperAccountHalt(db,quantSimulationSource()))return "paper_account_halted: 纸面账户已熔断，禁止新仓";
		const marked = await refreshQuantPaperPositions();
		if (marked.errors.length) return "影子仓退出或估值不可用，暂停新开仓";
    try {await capturePaperFundingCoverage(db,quantSimulationSource());} catch(error){return String(error);}
		const r = await db.execute(
			"SELECT symbol,margin FROM quant_paper_positions WHERE status='open'",
		);
		if (r.rows.some((p) => p.symbol === s.symbol)) return "同币已有纸面持仓";
		if (
			r.rows.length >= c.maxPositions ||
			r.rows.reduce((n, p) => n + Number(p.margin), 0) + c.marginUsdt >
				c.maxTotalMarginUsdt
		)
			return "纸面持仓或保证金预算上限";
		if (await quantPaperDailyLoss(db) + marked.unrealizedLoss >= c.maxDailyLossUsdt)
			return "纸面当日亏损上限";
	} else {
		assertQuantEnvironment(c.execution);
		if (await getAccountHalt(db)) return "账户已熔断";
		await syncQuantFunding(db, createExchangeClient());
		const mode = await getRuntimeString(
			"OPERATION_SAFETY_MODE",
			process.env.OPERATION_SAFETY_MODE || "normal",
		);
		if (mode !== "normal") return `运行模式限制：${mode}`;
		const r = await db.execute(
			"SELECT symbol,quantity,entry_price,leverage,unrealized_pnl FROM positions WHERE ABS(CAST(quantity AS REAL))>0",
		);
		if (r.rows.some((p) => String(p.symbol).replace(/_USDT$/, "") === s.symbol))
			return "同币已有实际持仓，禁止策略叠加";
		// Conservative margin: exchange account margin also includes orders and other strategies.
		const account = await createExchangeClient().getFuturesAccount();
		if (
			r.rows.length >= c.maxPositions ||
			!quantMarginBudgetAllows(account, c.marginUsdt, c.maxTotalMarginUsdt)
		)
			return "账户持仓或总保证金预算上限";
		const { loadScalpLiveDailyLossBreakdown } = await import(
			"../scanner/scalpQuantLiveRisk"
		);
		const dailyLoss = await loadScalpLiveDailyLossBreakdown();
		if (dailyLoss.total + quantUnrealizedLoss(r.rows) >= c.maxDailyLossUsdt)
			return Number.isFinite(dailyLoss.total)
				? `实际超短线当日亏损上限（共用预算：多策略 ${dailyLoss.multiQuant.toFixed(2)} / 旧短线通道 ${dailyLoss.lane.toFixed(2)} USDT）`
				: "实际超短线当日亏损上限（亏损统计不可读，按已达上限处理）";
	}
}
async function portfolioAllocation(s: QuantSignal, c: QuantConfig, entry=s.entry) {
  if(c.execution!=="paper"){
    const client=createExchangeClient();await syncQuantFunding(db,client);
    return allocateQuantLiveRisk(db,client,s,c,entry);
  }
  const exposures=await loadQuantPaperExposure(db,c,symbol=>scannerMarketDataCache.getTicker(`${symbol}_USDT`,undefined,{maxAgeMs:5000}));
  const correlation=await quantCorrelation(s,exposures,symbol=>scannerMarketDataCache.getCandles(`${symbol}_USDT`,"1h",80));
  const sizingConfig=await loadEntrySizingConfig(db);
  const account=sizingConfig.enabled?await refreshPaperAccount(db):undefined;
  return allocateQuantRisk(s,c,exposures,entry,c.leverage,await quantPaperDailyLoss(db),correlation,
    account?{equity:account.valuation.currentEquity,config:sizingConfig}:undefined,
    quantStrategyHealthRiskScale(await loadQuantStrategyHealth(db,s.strategy),c.execution));
}
async function execute(s: QuantSignal, c: QuantConfig, id: string, entryAllowed: () => boolean, ranking: unknown, signalConfig:QuantSignalConfig, shadow?: QuantShadowContext, shadowRiskAlignment?:ReturnType<typeof alignShadowRisk>['evidence'],
  newsContext?: {time: Date; evidence: ReturnType<ReturnType<typeof captureNewsShadowEvidence>>}) {
	if (shadow) {
    if (c.execution !== "paper") throw new Error("伴随影子验证只允许模拟执行");
    await assertQuantShadowControl(db, shadow.control);
  }
	let leverageSelectionRevision: string | undefined;
  const reportNewsFill = (paperSource?: string) => {
    if (!shadow && newsContext) void recordRuntimeNewsShadowAssessment({
      origin: "quant", paperSource, reference: id, ...newsContext, candidates: [{symbol: s.symbol, baselineAction: "open", phase: "execution"}],
    });
  };
  const assertEntry = () => { if (!entryAllowed()) throw new Error("量化扫描已停止或重启，本批次禁止继续开仓");
    assertMinuteScalpTiming(s);
    assertQuantSignalConfigRevision(signalConfig);
    if(leverageSelectionRevision && leverageSelectionRevision!==riskConfigRevision())throw new Error("降杠杆后配置已变化，禁止继续开仓"); };
	assertEntry();
	await assertQuantSignalConfig(signalConfig,db);
	const environment = await bindQuantEnvironment(db, c.execution);
	if (c.execution !== "paper" && !shadow) {
		const cooldownBlock = await checkPostLossReentryCooldown(s.symbol, s.side);
		if (cooldownBlock) {
			await event(id, s.symbol, s.strategy, s.barClose, c.execution, "blocked", cooldownBlock, {
				signal: s,
				stage: "post_sl_cooldown",
			});
			return;
		}
	}
  const deviationLimits = quantEntryDeviationLimits(s,c.execution,environment.id);
  if (s.validation && !validationConfig(c, environment.exchange, environment.network))
    throw new Error("当前交易环境未启用小仓验证单");
  const entrySizingSettings=await loadEntrySizingConfig(db);
  if(c.execution==="paper" && entrySizingSettings.enabled) {
    const readiness=await budget({...c,marginUsdt:0},s);
    if(readiness){await event(id,s.symbol,s.strategy,s.barClose,c.execution,"blocked",readiness,{signal:s,config:c});return;}
  }
  let leverageSelection: LeverageSelectionEvidence | undefined;
  const lowering = process.env.QUANT_AUTO_LOWER_LEVERAGE || "false";
  if(!["true","false"].includes(lowering))throw new Error("QUANT_AUTO_LOWER_LEVERAGE 必须为 true 或 false");
  if(lowering === "true") {
    if(process.env.QUANT_ENTRY_COMPATIBILITY_MODE !== "reject")throw new Error("自动降杠杆仅可与拒绝模式同时启用");
    const revision=riskConfigRevision(), startedAt=Date.now(), source=quantSimulationSource();
    const assertSelection=()=>{assertEntry();if(revision!==riskConfigRevision()||source!==quantSimulationSource()||Date.now()-startedAt>15000||Date.now()>=s.expiresAt)throw new Error("降杠杆候选检查期间配置、行情来源或时效变化");};
    const client=c.execution==="paper"?createScannerMarketClient():createExchangeClient();
    const contract=`${s.symbol}_USDT`, instrument=await client.getContractInfo(contract);
    const quote=await readEntryLiquidity(depth=>client.getOrderBook(contract,depth),s.entry,s.side,{...deviationLimits,maxSpreadBps:c.maxSpreadBps,minDepthUsdt:c.minDepthUsdt},Number(instrument.quantoMultiplier??instrument.quanto_multiplier));
    if(!quote.allowed)throw new Error("自动降杠杆不能绕过盘口门槛");
    const {getStrategyParams,getTradingStrategy}=await import("../agents/tradingAgent");
    const {applyPositionProfileToParams}=await import("../utils/positionProfiles");
    const {freezeQuantExitRisk}=await import("./exitPolicy");
    const base=getStrategyParams(getTradingStrategy());
    const resolution=getRiskResolutionEvidence(await getEffectiveProtectionParams(applyPositionProfileToParams(base,"scalp"),s.symbol));
    const selected=await selectCompatibleLeverage({signal:s,config:c,entry:quote.executable!,leverage:c.leverage,risk:freezeQuantExitRisk(s),softEnabled:base.enableCodeLevelProtection,resolution},
      instrument,candidate=>portfolioAllocation(s,candidate,quote.executable!),assertSelection);
    assertSelection();leverageSelection=selected.evidence;leverageSelectionRevision=revision;
    if(!selected.config){await event(id,s.symbol,s.strategy,s.barClose,c.execution,"blocked","没有同时满足兼容、数量与风险预算的杠杆候选",{signal:s,config:c,leverageSelection});return;}
    c=selected.config;
  }
	const allocation=await portfolioAllocation(s,c);
	const marginBudget = allocation.margin;
	if(marginBudget<=1e-8){await event(id,s.symbol,s.strategy,s.barClose,c.execution,"blocked",allocation.reason,{signal:s,config:c,portfolio:{ranking,allocation}});return;}
	const blocked = await budget({ ...c, marginUsdt: marginBudget }, s);
	assertEntry();
	if (blocked) {
		await event(
			id,
			s.symbol,
			s.strategy,
			s.barClose,
			c.execution,
			"blocked",
			blocked,
			{signal:s,config:c,portfolio:{ranking,allocation}},
		);
		return;
	}
	const marketSource = quantSimulationSource(), quoteStartedAt = Date.now();
  const quoteMaxAgeMs = s.strategy === "minute_scalp" ? MINUTE_SCALP.quoteAgeMs : 15000;
	const marketClient = createScannerMarketClient(), contract = `${s.symbol}_USDT`;
	const instrument = await marketClient.getContractInfo(contract);
	const book = await readEntryLiquidity(depth=>marketClient.getOrderBook(contract,depth),s.entry,s.side,{
		...deviationLimits,maxSpreadBps:c.maxSpreadBps,minDepthUsdt:c.minDepthUsdt,
	},Number(instrument.quantoMultiplier ?? instrument.quanto_multiplier));
	assertEntry();
	const bid = Number(book.bid),
		ask = Number(book.ask);
	const spread = ((ask - bid) / ((bid + ask) / 2)) * 10000;
	const executionDepth = Number(book.depthUsdt);
	const bookEvidence = {source:marketSource,bid,ask,spreadBps:spread,executionDepthUsdt:executionDepth,
    sampling:book.sampling,quoteTiming:book.quoteTiming};
	if (
		![bid, ask, spread, executionDepth].every(Number.isFinite) ||
		bid <= 0 ||
		ask <= bid
	)
		throw new Error("量化盘口数据不可核验");
	if (spread > c.maxSpreadBps || executionDepth < c.minDepthUsdt) {
        await event(id,s.symbol,s.strategy,s.barClose,c.execution,"blocked",
          `盘口门槛未通过：${liquidityMessage(book, s.side, c)}`,
          {signal:s,config:c,book:bookEvidence,portfolio:{ranking,allocation}});
        return;
    }
	const timingBlock = quantSignalTimingBlock(s, {bid,ask}, Date.now(), deviationLimits);
	if (timingBlock) {
		await event(id,s.symbol,s.strategy,s.barClose,c.execution,"blocked",timingBlock.message,
			{signal:s,config:c,book:bookEvidence,result:{success:false,...timingBlock},portfolio:{ranking,allocation}});
		return;
	}
	if (c.execution === "paper") {
		const entry =
				(s.side === "long" ? ask : bid) *
				(1 + ((s.side === "long" ? 1 : -1) * c.slippageBpsPerSide) / 10000),
			fundingCoverage=await capturePaperFundingCoverage(db,marketSource),
      finalAllocation=await portfolioAllocation(s,{...c,marginUsdt:marginBudget},entry);
		if(finalAllocation.margin<=1e-8)throw new Error(finalAllocation.reason);
		const info = instrument;
		assertQuantLeverage(c.leverage, info);
		const sizing = sizeQuantSimulation(info, entry, finalAllocation.margin, c.leverage);
		const { margin, quantity } = sizing;
		const observedAt = Date.now();
		assertEntry();
		if (marketSource !== quantSimulationSource() || observedAt - quoteStartedAt >= quoteMaxAgeMs || observedAt >= s.expiresAt)
			throw new Error("影子盘口或合约元数据已过期，或行情来源发生变化");
    const entryCompatibility = await captureQuantEntryCompatibility(s,c,entry);
    if(entryCompatibility.mode === "reject" && !entryCompatibility.result.compatible) {
      await event(id,s.symbol,s.strategy,s.barClose,c.execution,"blocked","quant_entry_incompatible",
        {signal:s,config:c,entryCompatibility,leverageSelection,book:bookEvidence,portfolio:{ranking,allocation:finalAllocation}});
      return;
    }
    if(entryCompatibility.mode === "reject")
      await assertRuntimeConfigSnapshot(entryCompatibility.runtimeConfigDigest || "",db);
    assertEntry();
    if((entryCompatibility.mode === "reject" || process.env.QUANT_ENTRY_COMPATIBILITY_MODE === "reject") && entryCompatibility.revision !== riskConfigRevision())
      throw new Error("quant_entry_config_changed: 模拟成交前配置变化");
    if(marketSource !== quantSimulationSource() || Date.now()-quoteStartedAt>=quoteMaxAgeMs || Date.now()>=s.expiresAt)
      throw new Error("影子盘口或合约元数据已过期，或行情来源发生变化");
		const plan = quantEntryPlan(s, c, entry);
		const exitPolicy = createQuantExitPolicy(s, c, entry);
		const accountAdmission=await capturePaperAccountAdmission(db,marketSource,{symbol:s.symbol,side:s.side,entry,quantity,margin,feeBps:c.feeBpsPerSide});
		const paperTx=await db.transaction("write");
    try {
      await assertQuantSignalConfig(signalConfig,paperTx);
      if (shadow) await assertQuantShadowControl(paperTx, shadow.control);
      if(await readPaperAccountHalt(paperTx,marketSource))throw new Error("paper_account_halted: 纸面账户已熔断，禁止新仓");
      const finalFunding=await assertPaperFundingCoverage(paperTx,marketSource);
      if(finalFunding.digest!==fundingCoverage.digest)throw new Error("paper_funding_changed: 纸面持仓或资金费在分配后变化");
      const accountEvidence=await assertPaperAccountAdmission(paperTx,accountAdmission);
      if(JSON.stringify(await loadEntrySizingConfig(paperTx))!==JSON.stringify(entrySizingSettings))
        throw new Error("risk_sizing_config_changed: 纸面成交前风险定仓配置已变化");
      if(finalAllocation.sizing) {
        const equity=accountEvidence.equityAfter+accountEvidence.openingFee-accountEvidence.newUnrealized;
        const report=finalAllocation.sizing;
        const blocked=sizingFillRisk({...report,approvedRiskUsdt:Math.min(report.approvedRiskUsdt,equity*entrySizingSettings.riskPercent/100)},quantity,entry);
        if(blocked)throw new Error(blocked);
        updateEntrySizing(report,margin,c.leverage,"合约数量向下取整",entry);
      }
      if(entryCompatibility.mode==="reject")await assertRuntimeConfigSnapshot(entryCompatibility.runtimeConfigDigest||"",paperTx);
      assertEntry();
      if(entryCompatibility.mode==="reject"&&entryCompatibility.revision!==riskConfigRevision())throw new Error("quant_entry_config_changed: 模拟成交前配置变化");
      if(marketSource!==quantSimulationSource()||Date.now()-quoteStartedAt>=quoteMaxAgeMs||Date.now()>=s.expiresAt)throw new Error("影子盘口或合约元数据已过期，或行情来源发生变化");
      assertPaperAccountCommitClock(accountEvidence);
      const filledAt=Date.now();
      await paperTx.batch([{
			sql: "INSERT INTO quant_paper_positions(id,symbol,strategy,side,entry,stop,target,quantity,margin,opened_at,expires_at,fee_bps,slippage_bps,status) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,'open')",
			args: [
				id,
				s.symbol,
				s.strategy,
				s.side,
				entry,
				exitPolicy.stopPrice,
				plan.targetPrice,
				quantity,
				margin,
				filledAt,
				filledAt + exitPolicy.maxHoldingHours * 3600000,
				c.feeBpsPerSide,
				c.slippageBpsPerSide,
			],
		}, eventStatement(
			id,
			s.symbol,
			s.strategy,
			s.barClose,
			c.execution,
			"opened",
			"纸面成交（按合约数量约束，含配置手续费与滑点）",
			{ signal: s, config: c, shadowRiskAlignment, entryCompatibility, fundingCoverage:finalFunding, accountEvidence, leverageSelection, book:bookEvidence, entry, quantity, ...plan, stopPrice: exitPolicy.stopPrice, exitPolicy,
				simulation: { ...sizing, source: marketSource, contract: `${s.symbol}_USDT`, observedAt:filledAt,
					limitations: ["最低名义金额按模拟成交价校验，实际市价仍须按交易所参考价复核", "尚未模拟真实撮合、部分成交或账户杠杆档位"] },
				portfolio:{ranking,allocation:finalAllocation} },
		)]);
      if(finalAllocation.sizing) {
        await writeEntrySizingAudit(paperTx,{id,symbol:s.symbol,route:"quant",execution:"paper",status:"filled",sizing:finalAllocation.sizing});
      }
      await paperTx.commit();
      reportNewsFill(marketSource);
    }catch(error){await paperTx.rollback();throw error;}finally{paperTx.close();}
	} else {
		const { openPositionTool } = await import(
			"../tools/trading/tradeExecution"
		);
		const context:NonNullable<ReturnType<typeof quantExecutionContext.getStore>>={signal:s,leverageSelection,signalConfig,allocationConfig:c,
			config:{...c,marginUsdt:marginBudget,maxTradeLossUsdt:Math.min(c.maxTradeLossUsdt,allocation.riskBudget)},entryAllowed,environmentId:environment.id,portfolio:{ranking,allocation}};
		const result: any = await quantExecutionContext.run(
			context,
			() =>
				openPositionTool.execute!({
					symbol: s.symbol,
					side: s.side,
					leverage: c.leverage,
					amountUsdt: marginBudget,
					signalTriggerPrice: s.entry,
					source: "scanner",
					riskProfile: "scalp",
					timeHorizon: "scalp",
					intentNote: JSON.stringify({
							multiQuant: {
							execution: c.execution,
							environment,
							signalId: id,
							strategy: s.strategy,
							version: s.version,
							maxHoldingHours: s.maxHoldingHours,
							barClose: s.barClose,
							ruleProfile: s.ruleProfile,
							validation: s.validation,
						},
					}),
				}),
		);
		await event(
			id,
			s.symbol,
			s.strategy,
			s.barClose,
			c.execution,
			result?.success ? "opened" : result?.reasonCode === "open_execution_uncertain" || result?.reasonCode === "post_fill_slippage_rollback_failed" ? "pending"
				: result?.reasonCode === "post_fill_slippage_rollback" ? "rolled_back" : result?.error ? "error" : "blocked",
			result?.message || "未返回执行结果",
			{ signal: s, config: c, book:bookEvidence, result,portfolio:context.portfolio,
        entryTiming:context.entryTiming, executionReturnedAt:Date.now() },
		);
		if (result?.success) reportNewsFill();
		return result;
	}
}
export function runMultiQuant(markets: { symbol: string }[], options: { isCurrent?: () => boolean; marketReadBudgetMs?: number } = {}) {
  const queuedAt = Date.now();
	const generation=ruleExecutionGeneration();
	const entryAllowed = ()=>generation===ruleExecutionGeneration()&&(options.isCurrent?.()??true);
	return serial(async () => {
		if (!entryAllowed()) return true;
		await initQuantStorage();
		void pruneRoutineQuantEventsIfDue();
		const {config:c,evidence:signalConfig} = await captureQuantSignalConfig(db);
		if (c.mode !== "multi") return false;
    let shadow: QuantShadowContext | undefined;
    if (c.execution !== "paper") {
      try {
        const control = await captureQuantShadowControl(db);
        if (control.enabled) shadow = {control,originExecution:c.execution};
      } catch (error) {
        logger.warn({error:String(error)}, "影子账户开关读取失败，本批不执行伴随验证");
        await recordShadowScan({at:Date.now(),source:quantSimulationSource(),config:c,error:String(error)});
      }
    }
		if (c.execution === "paper" || shadow) {
			await refreshQuantPaperPositions();
		}
		const minuteScalp = c.strategies.includes("minute_scalp");
    const cost = minuteScalp ? minuteScalpCostProfile(c) : undefined;
    if (cost && !cost.feasible) {
      health.lastError = `${cost.reason}；分钟剥头皮已暂停新入场，请修改费用配置或暂停该策略`;
      const key=createHash('sha256').update(JSON.stringify(c)).digest('hex');
      if(infeasibleConfigKey!==key) {
        await event(`config_infeasible:${key}`, '*', 'minute_scalp', 0, c.execution, 'config_infeasible', health.lastError, {config:c,cost});
        infeasibleConfigKey=key;
        void sendNotification({type:'quant.config_infeasible',level:'error',title:'分钟剥头皮配置不可行',message:health.lastError,dedupKey:key}).catch(error=>logger.warn(String(error)));
      }
      return true;
    }
    infeasibleConfigKey='';
    setQuantRegimeOverrides({
      mode: await getRuntimeString('QUANT_REGIME_MODE', process.env.QUANT_REGIME_MODE || 'shadow'),
      separationAtr: await getRuntimeNumber('QUANT_RANGE_SEPARATION_ATR', Number(process.env.QUANT_RANGE_SEPARATION_ATR) || 0.5),
    });
    const rangeMakerFlag =
      (await getRuntimeString('QUANT_RANGE_MAKER_ENTRY_ENABLED', process.env.QUANT_RANGE_MAKER_ENTRY_ENABLED || 'false'))
        .trim()
        .toLowerCase() === 'true';
    const rangeMakerEntryEnabled = rangeMakerFlag && getExchangeType() === 'binance' && c.execution !== 'paper';
    setQuantStrategyTuningOverrides({
      pullbackVolumeMode: (await getRuntimeString('QUANT_PULLBACK_VOLUME_MODE', process.env.QUANT_PULLBACK_VOLUME_MODE || 'min')) as any,
      pullbackMaxVolumeRatio: await getRuntimeNumber('QUANT_PULLBACK_MAX_VOLUME_RATIO', Number(process.env.QUANT_PULLBACK_MAX_VOLUME_RATIO) || 0.9),
      rangeReversionMode: (await getRuntimeString('QUANT_RANGE_REVERSION_MODE', process.env.QUANT_RANGE_REVERSION_MODE || 'legacy')) as any,
      rangeRsiOversold: await getRuntimeNumber('QUANT_RANGE_RSI_OVERSOLD', Number(process.env.QUANT_RANGE_RSI_OVERSOLD) || 26),
      rangeRsi7Oversold: await getRuntimeNumber(
        'QUANT_RANGE_RSI7_OVERSOLD',
        Number.isFinite(Number(process.env.QUANT_RANGE_RSI7_OVERSOLD))
          ? Number(process.env.QUANT_RANGE_RSI7_OVERSOLD)
          : 14,
      ),
      rangeStopCapPct: await getRuntimeNumber('QUANT_RANGE_STOP_CAP_PCT', Number(process.env.QUANT_RANGE_STOP_CAP_PCT) || 1.5),
      rangeTargetAtr: await getRuntimeNumber('QUANT_RANGE_TARGET_ATR', Number(process.env.QUANT_RANGE_TARGET_ATR) || 2.6),
      rangeMaxAdx: await getRuntimeNumber('QUANT_RANGE_MAX_ADX', Number(process.env.QUANT_RANGE_MAX_ADX) || 22),
      rangeMin2hReturnPct: await getRuntimeNumber(
        'QUANT_RANGE_MIN_2H_RETURN_PCT',
        Number.isFinite(Number(process.env.QUANT_RANGE_MIN_2H_RETURN_PCT))
          ? Number(process.env.QUANT_RANGE_MIN_2H_RETURN_PCT)
          : 1.5,
      ),
      rangeMakerEntryEnabled,
    });
		if (minuteScalp) {
			const universe = resolveMinuteScalpUniverse(markets, c, minuteScalpUniverseDeps(c));
			markets = universe.symbols.map(symbol => ({symbol}));
			health.minuteScalp.universe = universe.state;
			health.minuteScalp.lastQueueMs = Date.now() - queuedAt;
			health.minuteScalp.symbols = markets.map(m => m.symbol);
			health.minuteScalp.scans++;
		}
		assertQuantLeverage(c.leverage);
		const environment = await bindQuantEnvironment(db, c.execution);
		health.lastScanAt = Date.now();
		health.markets = markets.length;
		health.lastError = "";
		const batchNow=Date.now(),candidates:QuantSignal[]=[],visited=new Set<string>();
		const marketDeadline = options.marketReadBudgetMs ? AbortSignal.timeout(options.marketReadBudgetMs) : undefined;
    const cadence = validationConfig(c, environment.exchange, environment.network);
    const validationCandidates: QuantSignal[] = [];
    const collectValidation = cadence && await validationDue(db, environment.id, batchNow, cadence.testnetCadenceMinutes);
		// Bound read-only prefetch by the cache's existing concurrency/deduplication. No all-market 1m polling.
		const minuteData = minuteScalp ? new Map(markets.map(({symbol}) => [symbol,
			scannerMarketDataCache.getCandles(`${symbol}_USDT`, "1m", 80).then(rows => ({rows}), error => ({error}))])) : undefined;
		let globalHourly: Promise<ReturnType<typeof aiMarketSnapshot> | undefined> | undefined;
		const forecastSource=quantSimulationSource();
		const configRevision=createHash("sha256").update(JSON.stringify([c,forecastSource,quantEnvironment().id,...(rangeMakerEntryEnabled?["maker_entry"]:[])])).digest("hex").slice(0,16);
		const withPolicy=(id:string,selector:Awaited<ReturnType<typeof selectWithAi>>) => {
			const policy=JSON.stringify([selector.source,[...selector.strategies].sort(),selector.direction,selector.ruleProfile]);
			return `${id}:policy:${createHash("sha256").update(policy).digest("hex").slice(0,16)}`;
		};
    const timingProbe = c.execution === 'testnet' && (c.timeframe === '5m' || c.timeframe === '15m') && !minuteScalp &&
      process.env.QUANT_TESTNET_ENTRY_TIMING === 'true';
    const candleSourceCurrent = () => entryAllowed() &&
      environment.id === quantEnvironment().id && forecastSource === quantSimulationSource();
    const readBinanceClosedHistory = (contract: string, timeframe: QuantConfig["timeframe"] | "1h",
      duration: number, limit: number, minimum: number, now: number, deadline?: AbortSignal) =>
      readQuantClosedCandleWindow({
        duration, now, minimum, deadline, entryAllowed: candleSourceCurrent,
        cachedRolling: () => scannerMarketDataCache.getCachedCandles(contract, timeframe, limit),
        hourlyReuse: timeframe === "1h" ? {
          scope: JSON.stringify([environment.id, forecastSource, contract, limit]),
          expectedRows: limit - 1,
        } : undefined,
        readBounded: closedThrough => scannerMarketDataCache.getCandlesThrough(contract, timeframe, limit - 1, closedThrough),
        readRolling: () => scannerMarketDataCache.getCandles(contract, timeframe, limit),
      });
    const loadCandles = async (symbol: string, timeframe: QuantConfig["timeframe"] | "1h", limit: number, minimum: number, readAhead: boolean) => {
      const contract = `${symbol}_USDT`;
      const readRolling = () => scannerMarketDataCache.getCandles(contract, timeframe, limit);
      if (environment.exchange !== "binance" || minuteScalp) return readBeforeScanDeadline(marketDeadline, readRolling);
      const duration = timeframe === "1h" ? 3600000 : quantTimeframeMs(timeframe);
      const requestedAt = Date.now();
      try {
        const { rows, source } = await readBinanceClosedHistory(contract, timeframe, duration,
          limit, minimum, batchNow, marketDeadline);
        logger.info({ event: "quant_closed_candle_window_read", symbol, timeframe, source, readAhead,
          elapsedMs: Math.max(0, Date.now() - requestedAt), closedThrough: Math.floor(batchNow / duration) * duration }, "量化收盘 K 线窗口读取完成");
        return rows;
      } catch (error) {
        if (!(error instanceof ClosedRegimeCoverageError)) throw error;
        throw new QuantEntryBlockedError("quant_closed_candle_window_unavailable", error.message,
          { symbol, timeframe, closedCandles: error.closedCandles, minimumCandles: minimum,
            latestOpen: error.latestOpen, expectedOpen: error.expectedOpen });
      }
    };
    const loadHistory = (symbol: string, readAhead = false) => Promise.all([
      loadCandles(symbol, c.timeframe, quantExecutionHistoryBars(c.timeframe) + 1, quantExecutionHistoryBars(c.timeframe), readAhead),
      loadCandles(symbol, "1h", 80, 50, readAhead),
    ]);
    const bar = Math.floor(batchNow / quantTimeframeMs(c.timeframe)) * quantTimeframeMs(c.timeframe);
    const evaluationIdentity = (symbol: string, ruleSlot: Awaited<ReturnType<typeof ruleExecutionSlot>>) => {
      const id = `evaluation:${symbol}:${bar}:${c.timeframe}:${c.execution}:${c.selection}:${c.strategies.join(",")}:config:${configRevision}`;
      return ruleSlot ? `${id}:trial:${ruleSlot.id}:${ruleSlot.revision}` : id;
    };
    const readMarketAdmission = async (symbol: string, ruleSlot: Awaited<ReturnType<typeof ruleExecutionSlot>>, evaluationId: string) => {
      const inspection = !ruleSlot && c.selection === "ai" ? await inspectAiSelection(symbol, c) : undefined;
      const seen = !inspection?.refreshDue ? await db.execute({
        sql: "SELECT id FROM quant_events WHERE id=? AND status<>'pending'",
        args: [inspection ? withPolicy(evaluationId, inspection.selection) : evaluationId],
      }) : undefined;
      const evaluatedBar = Boolean(seen?.rows.length);
      const skipped = evaluatedBar && (!collectValidation || Boolean(ruleSlot));
      const instrumentBlock = c.execution === "paper" || skipped || ruleSlot?.status === "stopped" || !entryAllowed()
        ? undefined : await readBeforeScanDeadline(marketDeadline,
          () => quantInstrumentBlock(createExchangeClient(), `${symbol}_USDT`, c.execution, configRevision));
      return { inspection, evaluatedBar, skipped, instrumentBlock };
    };
    const prefetchHistory = timingProbe || (environment.exchange === "binance" && c.execution === "live" &&
      (c.timeframe === "5m" || c.timeframe === "15m") && !minuteScalp);
    const lookaheadCurrent = () => entryAllowed() && !marketDeadline?.aborted &&
      environment.id === quantEnvironment().id && forecastSource === quantSimulationSource();
    const prepareNextHistory = async (symbol: string) => {
      if (!lookaheadCurrent()) return;
      const ruleSlot = await ruleExecutionSlot(symbol, c);
      if (!lookaheadCurrent()) return;
      const evaluationId = evaluationIdentity(symbol, ruleSlot);
      const admission = await readMarketAdmission(symbol, ruleSlot, evaluationId);
      if (!lookaheadCurrent()) return;
      const read = admission.skipped || admission.instrumentBlock || ruleSlot?.status === "stopped"
        ? undefined : loadHistory(symbol, true);
      void read?.catch(() => undefined);
      return { ruleSlot, admission, evaluationId, read };
    };
    const PREFETCH_LOOKAHEAD = 5;
    const pendingEvaluations: Parameters<typeof eventStatement>[] = [];
    const featuresBySymbol = new Map<string, Record<string, number>>();
    let btcHourlyRaw: any[] | undefined;
    const prefetchedHistory = new Map<string, ReturnType<typeof prepareNextHistory>>();
    const schedulePrefetchWindow = (fromIndex: number) => {
      if (!prefetchHistory) return;
      for (let offset = 1; offset <= PREFETCH_LOOKAHEAD && fromIndex + offset < markets.length; offset++) {
        const nextSym = markets[fromIndex + offset]?.symbol.replace(/_USDT$/i, "");
        if (!nextSym || visited.has(nextSym) || prefetchedHistory.has(nextSym)) continue;
        const p = readBeforeScanDeadline(marketDeadline, () => prepareNextHistory(nextSym))
          .catch(() => undefined);
        prefetchedHistory.set(nextSym, p);
      }
    };
    schedulePrefetchWindow(-1);
    let observedCandidates = 0;
		for (const [marketIndex, market] of markets.entries()) {
      // Local LibSQL promises may settle synchronously; give protection timers a turn between symbols.
      await yieldToEventLoop();
			if (!entryAllowed() || marketDeadline?.aborted) break;
			if (minuteScalp && (Date.now() < batchNow || Date.now() - batchNow >= MINUTE_SCALP.scanBudgetMs)) {
				health.minuteScalp.budgetExceeded++;
				break;
			}
			const symbol = market.symbol.replace(/_USDT$/i, "");
			if(visited.has(symbol))continue;
			visited.add(symbol);
      const prefetchedPromise = prefetchedHistory.get(symbol);
      if (prefetchedPromise) prefetchedHistory.delete(symbol);
      schedulePrefetchWindow(marketIndex);
      const prepared = prefetchedPromise ? await prefetchedPromise : undefined;
      if (!entryAllowed() || marketDeadline?.aborted) break;
      const ruleSlot = prepared ? prepared.ruleSlot : await ruleExecutionSlot(symbol, c);
      let evaluationId = prepared?.evaluationId ?? evaluationIdentity(symbol, ruleSlot);
			try {
			if (!minuteScalp && c.selection === "ai") scheduleAiForecasts(symbol, forecastSource, async observedAt => {
        const contract = `${symbol}_USDT`;
        if (environment.exchange !== "binance") return scannerMarketDataCache.getCandles(contract, "1h", 80);
        const closedThrough = Math.floor(observedAt / 3600000) * 3600000;
        // Settlement must not reuse the trading window captured immediately at the hourly boundary.
        return createScannerMarketClient().getFuturesCandles(contract, "1h", 79, 1, { endTime: closedThrough - 1 });
      }, candleSourceCurrent, environment.exchange === "binance" ? async closeAt => {
        const rows = await createScannerMarketClient().getFuturesCandles(`${symbol}_USDT`, "1m", 1, 1, { endTime: closeAt - 1 });
        const [minute] = closedRegimeCandles(rows, 60_000, closeAt, 1);
        return exchangeDecimal(minute.c, "预测末分钟收盘价");
      } : undefined);
      const { inspection, evaluatedBar, skipped, instrumentBlock } = prepared?.admission ??
        await readMarketAdmission(symbol, ruleSlot, evaluationId);
      if (skipped) continue;
				if(ruleSlot?.status==="stopped"){
					await event(evaluationId,symbol,"all",bar,c.execution,"blocked","版本已暂停新开仓；显式回退后才恢复标准规则",{trialId:ruleSlot.id,config:c,stage:'rule_paused'});continue;
				}
			const eligibilityId = `${evaluationId}:instrument`;
			// Audit deduplication below must not turn a transient lookup failure into a bar-long exclusion.
			if (!entryAllowed()) break;
			if (instrumentBlock) {
				const exclusionId = instrumentBlock.retryAt ? `instrument:${symbol}:${configRevision}:${instrumentBlock.retryAt}` : eligibilityId;
				if (!(await db.execute({sql:"SELECT id FROM quant_events WHERE id=?",args:[exclusionId]})).rows.length)
					await event(exclusionId,symbol,"all",bar,c.execution,"blocked",instrumentBlock.message,{...instrumentBlock,config:c,stage:"instrument_eligibility"});
				continue;
			}
				const prefetched = minuteData ? await readBeforeScanDeadline(marketDeadline, () => waitMinuteScalpData(minuteData.get(symbol)!, batchNow)) : undefined;
				if (prefetched && "error" in prefetched) throw prefetched.error;
        const marketHistory: ReturnType<typeof loadHistory> = prefetched && "rows" in prefetched
          ? Promise.resolve([prefetched.rows, []]) : prepared?.read ?? loadHistory(symbol);
        const [raw, hourly] = await marketHistory;
        if (symbol === "BTC" && Array.isArray(hourly) && hourly.length >= 50) btcHourlyRaw = hourly;
				if (!entryAllowed()) break;
				if (minuteScalp && Date.now() - batchNow >= MINUTE_SCALP.scanBudgetMs) {
					throw new QuantEntryBlockedError("quant_minute_scalp_scan_slow", "分钟行情扫描超过 15 秒预算", {elapsedMs: Date.now() - batchNow});
				}
				if(forecastSource!==quantSimulationSource()) throw new Error("扫描行情来源已变化，等待下一批数据");
				let evaluation = ruleSlot?await evaluateRuleExecution(ruleSlot,c,raw,hourly,batchNow):evaluateStrategies(
					symbol,
					raw,
					hourly,
					c,
					batchNow,
				);
        const collectValidationCandidate = (config: QuantConfig, strategies?: QuantConfig["strategies"],
          direction?: QuantConfig["direction"]) => {
          const sample = validationSignal(config, symbol, bar, evaluation.regime, evaluation.features, strategies, direction);
          if (sample) validationCandidates.push(sample);
          else if (config.execution === "testnet" && evaluation.regime === "range")
            logger.info({ event:"validation_range_candidate_skipped", symbol, barClose:bar }, "震荡验证候选未通过入场条件");
        };
        if (evaluatedBar && cadence) {
          const selection = inspection?.selection;
          if (selection) evaluation = evaluateStrategies(symbol, raw, hourly, c, batchNow, selection.ruleProfile);
          if (!evaluation.signals.length) collectValidationCandidate(cadence, selection?.strategies, selection?.direction);
          continue;
        }
				if(inspection?.refreshDue&&!globalHourly)globalHourly=readBeforeScanDeadline(marketDeadline, () => scannerMarketDataCache.getCandles("BTC_USDT","1h",80))
					.then(rows=>aiMarketSnapshot(rows,3600000,batchNow)).catch(()=>undefined);
				const btcContext=globalHourly?await globalHourly:undefined;
				marketDeadline?.throwIfAborted();
				if (!entryAllowed()) break;
				if(forecastSource!==quantSimulationSource()) throw new Error("扫描行情来源已变化，等待下一批数据");
				// Market-change evidence is recorded below; selection keeps the existing timer and cooldown gates.
				const selector =
					!ruleSlot&&c.selection === "ai"
						? await selectWithAi(symbol, c, () => buildQuantSelectionContext(symbol, forecastSource, raw, hourly, c, evaluation, batchNow, btcContext), batchNow)
						: undefined;
                if(forecastSource!==quantSimulationSource()) throw new Error("AI 选择读取期间扫描行情来源已变化，等待下一批数据");
                if (selector) {
                    // Let background selection recover within a bar, while signal IDs still prevent duplicate orders.
                    evaluationId = withPolicy(evaluationId,selector);
                    const evaluated = await db.execute({sql:"SELECT id FROM quant_events WHERE id=? AND status<>'pending'",args:[evaluationId]});
                    if (evaluated.rows.length) continue;
					if(forecastSource!==quantSimulationSource()) throw new Error("评估去重期间扫描行情来源已变化，等待下一批数据");
					evaluation = evaluateStrategies(symbol, raw, hourly, c, batchNow, selector.ruleProfile);
                }
				const ruleSignals = evaluation.signals.length;
				const ruleReason = evaluation.reason;
				for(const signal of evaluation.signals) signal.auditLink={protocol:1,evaluationId,
					candidateId:`signal:${signal.symbol}:${signal.strategy}:${signal.barClose}:${c.execution}`,
					environment:quantEnvironment().id,aiDecisionId:selector?.decisionId};
				const candidateEvidence=evaluation.signals.map(signal=>({link:signal.auditLink,strategy:signal.strategy,side:signal.side,
					selected:!selector||(selector.strategies.includes(signal.strategy)&&(selector.direction==='both'||selector.direction===signal.side))}));
				if (selector)
					evaluation.signals = evaluation.signals.filter(
						(s) =>
							selector.strategies.includes(s.strategy) &&
							(selector.direction === "both" || selector.direction === s.side),
					);
				for(const signal of evaluation.signals)signal.selection=selector
					? {source:selector.source,decisionId:selector.decisionId,confidence:selector.confidence,model:selector.model,protocol:selector.protocol}
					: {source:c.selection};

                const selectionEvaluation = {
                        candidateEvidence,
						regime: evaluation.regime,
						strategyDiagnostics: evaluation.diagnostics,
						costDiagnostics: evaluation.costDiagnostics,
						costEvidence: evaluation.costEvidence,
            calibration:evaluation.calibration,
						features: evaluation.features,
						trendSlopeObservation: observeTrendSlope(evaluation,selector),
						ruleSignals,
						ruleReason,
						signals: evaluation.signals.length,
						selector,
						selectionEnvironment: quantEnvironment().id,
                        selectionMarketSource: forecastSource,
						...(inspection ? { aiMarketChange: {
							...observeAiMarketChange(inspection.marketObservation,captureAiMarketObservation({symbol,source:forecastSource,
								timeframe:c.timeframe,observedAt:batchNow,regime:evaluation.regime,features:evaluation.features})),
							refreshDueAtInspection:inspection.refreshDue,nextAttemptAtInspection:inspection.nextAttemptAt,
						} } : {}),
						config: c,
                        signalConfig,
					};

				// Conflicting strategies never open opposing positions; a side survives only if it clearly dominates.
				const conflict = resolveQuantDirectionConflict(evaluation.signals, c);
				if (conflict.conflict && !conflict.resolved) {
					await event(
						evaluationId,
						symbol,
						"all",
						bar,
						c.execution,
						"blocked",
						"策略方向冲突",
                        {...selectionEvaluation, stage:"direction_conflict", conflictingSignals:evaluation.signals, bestRewardRisk:conflict.best},
					);
					continue;
				}
				const evaluationReason = conflict.conflict
					? `策略方向冲突：${conflict.kept[0].side === "long" ? "做多" : "做空"}方向盈亏比显著更优（≥${DIRECTION_CONFLICT_DOMINANCE} 倍），仅保留该方向`
					: !ruleSignals ? ruleReason : selector && !evaluation.signals.length
						? `规则产生 ${ruleSignals} 个信号，策略/方向筛选后为 0：${selector.reason}` : evaluation.reason;
				const result = conflict.conflict
					? {...selectionEvaluation, stage:"direction_conflict_resolved", droppedSignals:conflict.dropped, bestRewardRisk:conflict.best}
					: evaluation.signals.length > 0
						? selectionEvaluation
						: {
							regime: evaluation.regime,
							signals: 0,
							ruleSignals,
							ruleReason,
							features: {
								atrPct: evaluation.features?.atrPct,
								hourlyAdx14: evaluation.features?.hourlyAdx14,
								rsi14: evaluation.features?.rsi14,
							},
							...(selector ? { selector: { source: selector.source, reason: selector.reason } } : {}),
						};
				const evaluationEvent: Parameters<typeof eventStatement> =
					[evaluationId, symbol, "all", bar, c.execution, "evaluated", evaluationReason, result];
				if (marketDeadline && conflict.kept.length) {
					await event(evaluationId, symbol, "all", bar, c.execution, "pending", "等待本批候选完成盘口评估", result);
					pendingEvaluations.push(evaluationEvent);
				} else {
					await event(...evaluationEvent);
				}
				featuresBySymbol.set(symbol, evaluation.features);
				candidates.push(...conflict.kept);
        if (timingProbe) for (const signal of conflict.kept) {
          if (observedCandidates >= 2) break;
          observedCandidates++;
          const candidateReadyAt = Date.now();
          void probeExecutionQuote({exchange: environment.exchange, testnet: true}, `${signal.symbol}_USDT`, true)
            .catch(() => null).then(quote => logger.info({event: 'quant_early_entry_quote',
              link: signal.auditLink, barClose: signal.barClose, candidateReadyAt, quote}, '量化候选形成时的盘口观测'));
        }
        if (cadence && collectValidation && !ruleSlot && ruleSignals === 0) {
          collectValidationCandidate(cadence, selector?.strategies, selector?.direction);
        }
			} catch (e) {
				if (marketDeadline?.aborted) break;
				if (minuteScalp) try {
					runtimeMonitoring.recordAll({id:`${evaluationId}:input_failure`,symbol,strategy:'all',bar,
						execution:c.execution,environment:quantEnvironment().id,
						status:e instanceof QuantEntryBlockedError?'blocked':'error',reason:e instanceof QuantEntryBlockedError?e.message:'行情读取或评估失败，详见应用日志',
						payload:{config:c,stage:'evaluation_input',reasonCode:e instanceof QuantEntryBlockedError?e.reasonCode:null}});
				} catch { /* Observation must not alter retryability or the original failure. */ }
				if (minuteScalp && e instanceof QuantEntryBlockedError && e.reasonCode === "quant_minute_scalp_scan_slow") health.minuteScalp.budgetExceeded++;
				health.lastError = String(e);
				logger.warn(
					{ symbol, error: String(e), ...(e instanceof QuantEntryBlockedError ? { reasonCode: e.reasonCode, evidence: e.evidence } : {}) },
					"多策略数据或评估失败",
				); /* Missing data remains retryable; never mark the bar evaluated. */
				if (minuteScalp && e instanceof QuantEntryBlockedError && e.reasonCode === "quant_minute_scalp_scan_slow") break;
			}
		}

    if (marketDeadline?.aborted) {
      health.lastError = "量化行情读取达到截止时间，本批候选暂停入场";
      logger.warn({ event: "quant_market_read_deadline", stage: "history", assessedSymbols: visited.size, markets: markets.length,
        pendingEvaluations: pendingEvaluations.length }, health.lastError);
      return true;
    }
    const evaluationError = health.lastError;
    let admittedCandidates = candidates;
    if (candidates.length > 0 && !minuteScalp) {
      const guardCfg = readQuantRegimeGuardConfig();
      if (guardCfg.adxGateMode !== "off" || guardCfg.btcLeaderMode !== "off" || guardCfg.htfExtremeMode !== "off") {
        if (!btcHourlyRaw && guardCfg.btcLeaderMode !== "off" && candidates.some(s => s.symbol.replace(/_USDT$/i, "").toUpperCase() !== "BTC")) {
          try {
            btcHourlyRaw = await readBeforeScanDeadline(marketDeadline, () => loadCandles("BTC", "1h", 80, 50, false));
          } catch {
            btcHourlyRaw = undefined;
          }
        }
        const btcLeader = btcHourlyRaw ? summarizeBtcLeader(btcHourlyRaw, batchNow) : undefined;
        admittedCandidates = [];
        for (const signal of candidates) {
          const symKey = signal.symbol.replace(/_USDT$/i, "").toUpperCase();
          const symFeatures = featuresBySymbol.get(symKey) ?? featuresBySymbol.get(signal.symbol) ?? {};
          const guard = applyQuantRegimeGuards(signal, symFeatures, btcLeader, guardCfg);
          signal.regimeGuards = guard.evidence;
          if (!guard.allowed) {
            const candidateId = signal.auditLink?.candidateId ?? `signal:${signal.symbol}:${signal.strategy}:${signal.barClose}:${c.execution}`;
            await event(candidateId, signal.symbol, signal.strategy, signal.barClose, c.execution, "blocked",
              guard.blockedReason || "量化 Regime/龙头守卫拦截",
              { signal, config: c, regimeGuards: guard.evidence, reasonCode: guard.blockedCode || "quant_regime_guard_blocked" });
            continue;
          }
          if (guard.adjustedRiskScale < (signal.riskScale ?? 1)) {
            const prevReasons = signal.riskScaleReason ? [signal.riskScaleReason] : ((signal.riskScale ?? 1) < 1 ? ["高波动"] : []);
            signal.riskScale = guard.adjustedRiskScale;
            signal.riskScaleReason = [...prevReasons, ...guard.appliedScaleReasons].join("/");
          }
          admittedCandidates.push(signal);
        }
      }
    }
    const primaryFills=new Map<string,PrimaryRiskReceipt>();
    try {
      const assessed = await executeQuantCandidates(admittedCandidates,c,batchNow,forecastSource,entryAllowed,signalConfig,undefined,primaryFills,false,marketDeadline);
      if (assessed && entryAllowed()) for (const evaluationEvent of pendingEvaluations) await event(...evaluationEvent);
      if (cadence && collectValidation && entryAllowed() && environment.id === quantEnvironment().id &&
          forecastSource === quantSimulationSource() && await validationDue(db, environment.id, Date.now(), cadence.testnetCadenceMinutes)) {
        await executeQuantCandidates(validationCandidates,cadence,batchNow,forecastSource,entryAllowed,signalConfig,
          undefined,undefined,true,marketDeadline);
      }
      if (cadence && entryAllowed() && environment.id === quantEnvironment().id &&
          !await hasRecentQuantOpen(db, environment.id, Date.now() - cadence.testnetCadenceMinutes * 60_000)) {
        const slot = Math.floor(batchNow / (5 * 60_000)) * (5 * 60_000);
        await event(`testnet-cadence:${environment.id}:${slot}`, "ALL", "all", slot, c.execution, "blocked",
          `过去 ${cadence.testnetCadenceMinutes} 分钟无量化开仓成交`, {validation:"testnet_cadence", windowMinutes:cadence.testnetCadenceMinutes, regularCandidates:candidates.length,
            validationCandidates:validationCandidates.length, validationEligible:!!collectValidation});
      }
    } finally {
      // Keep primary execution first. A failed/blocked real entry never substitutes for paper risk checks.
      if (shadow && entryAllowed() && !marketDeadline?.aborted) {
        try {
          await executeQuantCandidates(admittedCandidates,{...c,execution:"paper"},batchNow,forecastSource,entryAllowed,signalConfig,{...shadow,primaryFills},undefined,false,marketDeadline);
          await recordShadowScan({at:Date.now(),source:forecastSource,config:c,candidates:candidates.length,error:evaluationError || null});
        } catch (error) {
          logger.warn({error:String(error)}, "多策略伴随影子验证未完成");
          await recordShadowScan({at:Date.now(),source:forecastSource,config:c,candidates:candidates.length,error:String(error)});
        }
      }
    }
		if (c.execution === "paper" && entryAllowed()) await recordShadowScan({at:Date.now(),source:forecastSource,config:c,candidates:candidates.length,error:health.lastError || null});
		if (minuteScalp) health.minuteScalp.lastScanMs = Date.now() - batchNow;
		return true;
	});
}

type QuantShadowContext = { control: QuantShadowControl; originExecution: "testnet" | "live"; primaryFills?:Map<string,PrimaryRiskReceipt> };

/** The companion uses the same ranking, entry guards and paper ledger; it cannot submit orders. */
async function executeQuantCandidates(candidates: QuantSignal[], c: QuantConfig, batchNow: number,
  forecastSource: string, entryAllowed: () => boolean, signalConfig: QuantSignalConfig, shadow?: QuantShadowContext, primaryFills?:Map<string,PrimaryRiskReceipt>, validation = false, marketDeadline?: AbortSignal) {
  const readNewsEvidence = captureNewsShadowEvidence();
  const minuteScalp = c.strategies.includes("minute_scalp");
  if (shadow) {
    if (c.execution !== "paper") throw new Error("伴随影子验证只允许模拟执行");
    await assertQuantShadowControl(db, shadow.control);
  }
		const anchorRanked=rankQuantCandidates(candidates,c),best=new Set<string>();
    const candidateMode=validation ? "enforce" : process.env.QUANT_CANDIDATE_EXECUTION_MODE||'observe';
    if(!['observe','enforce'].includes(candidateMode))throw new Error('QUANT_CANDIDATE_EXECUTION_MODE must be observe or enforce');
    if(candidateMode==='enforce'&&c.execution==='live'&&!(validation&&c.liveCadenceEnabled))throw new Error('普通候选可执行性排序尚未通过主网验收，enforce 仅允许 paper/testnet');
    const assessments:CandidateExecutionAssessment[]=[];
    let metadataReader:{source:string;requestedAt:number;read:(contract:string)=>unknown}|undefined;
    for(const item of anchorRanked) {
      await yieldToEventLoop();
      const signal=item.signal,started=Date.now();
      const source=c.execution==='paper'?quantSimulationSource():quantEnvironment().id;
      try {
        assertMinuteScalpTiming(signal);
        if(!entryAllowed())throw new Error('扫描已取消');
        await assertQuantSignalConfig(signalConfig,db);
        const client=c.execution==='paper'?createScannerMarketClient():createExchangeClient();
        const contract=`${signal.symbol}_USDT`;
        let info:any;
        if('getContractInfoReader' in client) {
          if(!metadataReader||metadataReader.source!==source||Date.now()-metadataReader.requestedAt>=15000) {
            const requestedAt=Date.now();
            metadataReader={source,requestedAt,read:await readBeforeScanDeadline(marketDeadline, () => client.getContractInfoReader())};
          }
          info=metadataReader.read(contract);
        }else info=await readBeforeScanDeadline(marketDeadline, () => client.getContractInfo(contract));
        const quoteRequestedAt=Date.now();
        const book=await readEntryLiquidity(depth=>readBeforeScanDeadline(marketDeadline, () => client.getOrderBook(contract,depth)),signal.entry,signal.side,
          {...quantEntryDeviationLimits(signal,c.execution,source),maxSpreadBps:c.maxSpreadBps,minDepthUsdt:c.minDepthUsdt},
          Number(info.quantoMultiplier??info.quanto_multiplier));
        const receivedAt=Date.now();
        assertMinuteScalpTiming(signal, receivedAt, quoteRequestedAt);
        assertMinuteScalpBook(signal, book.imbalance);
        await assertQuantSignalConfig(signalConfig,db);
        if(!entryAllowed()||source!==(c.execution==='paper'?quantSimulationSource():quantEnvironment().id))throw new Error('扫描或行情环境已变化');
        const execution=c.execution!=='paper'&&book.allowed?await readBeforeScanDeadline(marketDeadline, () => buildOpenOrderExecutionParams({contractInfo:info,
          executionReferencePrice:signal.side==='long'?Number(book.ask):Number(book.bid),side:signal.side,
          quantBook:{signal,config:c}})):undefined;
        const priceAssessment=assessCandidateExecution(signal,c,{...book,execution,bid:Number(book.bid),ask:Number(book.ask),receivedAt,requestedAt:minuteScalp?quoteRequestedAt:Math.min(started,metadataReader?.requestedAt??started),source,
          allowed:book.allowed,reasonCode:book.reasonCode});
        assessments.push(assessCandidateQuantity(signal,c,priceAssessment,info,execution?.executionType==='protected_ioc'||execution?.executionType==='passive_maker'?'limit':'market'));
      } catch(error) {
        if (marketDeadline?.aborted) break;
        assessments.push({version:1,checkedAt:Date.now(),quote:{bid:0,ask:0,receivedAt:started,source,allowed:false,reasonCode:'quant_candidate_data_unavailable'},
          signalEntry:signal.entry,allowed:false,reasonCode:error instanceof QuantEntryBlockedError?error.reasonCode:'quant_candidate_data_unavailable',
          evidence:error instanceof QuantEntryBlockedError?error.evidence:{error:String(error)}});
      }
    }
    if (marketDeadline?.aborted && anchorRanked.length) {
      health.lastError = "量化盘口读取达到截止时间，本批候选暂停入场";
      logger.warn({ event: "quant_market_read_deadline", stage: "execution_assessment", assessedCandidates: assessments.length, candidates: candidates.length }, health.lastError);
      return false;
    }
    // Early quotes can age while later symbols are read. Recheck before sorting the complete batch.
    const suggested=rankExecutableCandidates(anchorRanked,assessments.map((assessment,index)=>assessment.allowed?
      {...assessment,...assessCandidateExecution(anchorRanked[index].signal,c,assessment.quote)}:assessment));
    const ranked=candidateMode==='enforce'?suggested:[...suggested].sort((a,b)=>a.originalRank-b.originalRank);
		const batchId=`portfolio:${createHash("sha256").update(JSON.stringify([batchNow,c,ranked.map(r=>r.signal)])).digest("hex")}`;
		if(ranked.length)await event(batchId,"ALL","all",batchNow,c.execution,entryAllowed()?"evaluated":"blocked",
			entryAllowed()?"跨币候选排名与当前报价可执行性对照":"扫描已取消，本批候选不执行",{config:c,signalConfig,candidateMode,ranking:ranked.map((r,i)=>({rank:i+1,originalRank:r.originalRank,suggestedRank:suggested.indexOf(r)+1,executionAssessment:r.executionAssessment,symbol:r.signal.symbol,strategy:r.signal.strategy,side:r.signal.side,rewardRisk:r.rewardRisk,edgeBps:r.signal.edgeBps}))});
		for(const [index,item] of ranked.entries()){
      await yieldToEventLoop();
			if(!entryAllowed())break;
			const s=item.signal,id=`signal:${s.symbol}:${s.strategy}:${s.barClose}:${c.execution}${validation ? ":validation" : ""}`;
			const lower=best.has(s.symbol);
      if(candidateMode==='observe'||item.executionAssessment.allowed)best.add(s.symbol);
			const ranking={batchId,rank:index+1,originalRank:item.originalRank,candidateMode,executionAssessment:item.executionAssessment,candidates:ranked.length,rewardRisk:item.rewardRisk,edgeBps:s.edgeBps,...(shadow ? {shadow:{originExecution:shadow.originExecution}} : {})};
			const claim=await claimRankedCandidate(db,{id,signal:s,execution:c.execution,ranking});
			if(!claim.claimed)continue;
      if(forecastSource!==quantSimulationSource()) {
        await event(id,s.symbol,s.strategy,s.barClose,c.execution,'blocked','扫描行情来源已变化，等待下一批数据',{signal:s,portfolio:{ranking}});
        continue;
      }
      if((candidateMode==='enforce'||minuteScalp)&&!item.executionAssessment.allowed) {
        await event(id,s.symbol,s.strategy,s.barClose,c.execution,'blocked',item.executionAssessment.reasonCode,
          {signal:s,signalConfig,portfolio:{ranking},result:{success:false,reasonCode:item.executionAssessment.reasonCode,evidence:item.executionAssessment}});
        continue;
      }
			if(lower||claim.reservedBy){await event(id,s.symbol,s.strategy,s.barClose,c.execution,"blocked","同币同周期已有候选执行名额",{signal:s,portfolio:{ranking},reservedBy:claim.reservedBy});continue;}
			try{
        const primaryId=`signal:${s.symbol}:${s.strategy}:${s.barClose}:${shadow?.originExecution}`;
        const environment=quantEnvironment().id;
        const alignment=shadow?alignShadowRisk(s,c,shadow.primaryFills?.get(primaryId),environment):undefined;
        const candidateConfig=alignment?.config??c;
        const leverage=validation&&item.executionAssessment.allowed
          ? validationLeverageForStop(s,candidateConfig,item.executionAssessment.entry) : candidateConfig.leverage;
        const newsContext = {time: new Date(), evidence: await readNewsEvidence.wait(300)};
        const result=await execute(s,{...candidateConfig,leverage},id,entryAllowed,ranking,signalConfig,shadow,alignment?.evidence,newsContext);
        if (!shadow) {
          void recordRuntimeNewsShadowAssessment({
            origin: "quant", paperSource: c.execution === "paper" ? forecastSource : undefined,
            reference: id, ...newsContext,
            candidates: [{symbol: s.symbol, baselineAction: "open"}],
          });
        }
        if (validation && result && (item.executionAssessment.quote.execution?.executionType !== 'protected_ioc' ||
            !item.executionAssessment.quote.source.startsWith('binance:') || !canTryNextValidationCandidate(result))) break;
        if(!shadow&&c.execution!=='paper'&&result?.success&&environment===quantEnvironment().id)
          primaryFills?.set(id,{signal:s,environment,result});
      }
			catch(error){const cancelled=!entryAllowed(),blocked=error instanceof QuantEntryBlockedError;
        await event(id,s.symbol,s.strategy,s.barClose,c.execution,cancelled||blocked?"blocked":"error",String(error),
          {signal:s,signalConfig,portfolio:{ranking},...(blocked?{result:{success:false,reasonCode:error.reasonCode,evidence:error.evidence}}:{})});
        if(!shadow&&!cancelled&&!blocked)health.lastError=String(error);
        if (validation && !blocked) break;
      }
		}
    return true;
}

async function recordShadowScan(snapshot: Record<string, unknown>) {
  try {
    await db.execute({sql:"INSERT INTO system_config(key,value,updated_at) VALUES('quant:shadow_scan',?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at",
      args:[JSON.stringify(snapshot),new Date().toISOString()]});
  } catch (error) { logger.warn({error:String(error)}, "影子验证状态保存失败"); }
}
