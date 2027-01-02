import { universe, type Pool } from "../marketDiscovery/universeService";
import {discoveryLink,trackResult} from "../marketDiscovery/journal";
import { readBeforeScanDeadline } from "../scanner/utils/readDeadline";
import {captureNewsShadowEvidence, recordRuntimeNewsShadowAssessment} from "../services/newsInsightService";
import { captureQuantShadowControl, assertQuantShadowControl, type QuantShadowControl } from "./shadowControl";
import { sendNotification } from '../services/notificationService';
import { quantTimeframeMs } from "./timeframe";
import { hasRecentQuantOpen, validationConfig, validationDue, validationSignal } from "./testnetCadence";
import { retiredQuantPeriod, retiredQuantReason } from "./strategies";
import { assertRangeMakerSignal } from "./rangeMakerGuard";
import { capturePaperFundingCoverage, assertPaperFundingCoverage } from "./paperFundingGuard";
import { assertExpectedQuantConfigRevision, assertQuantConfigPrecondition, type QuantConfigPrecondition } from './configRevision';
import { probeExecutionQuote } from '../services/executionQuoteProbe';
import { captureQuantEntryCompatibility } from "./entryAdmission";
import { assertRuntimeConfigSnapshot } from "../utils/runtimeConfig";
import { clampQuantAllocation, selectCompatibleLeverage, type LeverageSelectionEvidence } from "./leverageSelection";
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
import { effectiveQuantMinDepthUsdt, isLiquidityRejection, liquidityMessage, quantEntryDeviationLimits, quantInstrumentBlock, quantSignalTimingBlock } from "./entryGuard";
import { observeTrendSlope } from './trendSlopeObservation';
import {alignShadowRisk,type PrimaryRiskReceipt} from './shadowRiskAlignment';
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
import { getAccountHalt, inspectEntryAccount } from "../services/accountSafety";
import { getRuntimeNumber, getRuntimeString } from "../utils/runtimeConfig";
import { createLogger } from "../utils/loggerUtils";
import {runtimeMonitoring, runtimeMonitoringWriterStats} from '../services/runtimeMonitoring';
import { quantEntryPlan, quantFilledStopRisk } from "./entryPlan";
import { refreshQuantPaperPositions } from "./paperLifecycle";
import { pendingQuantOrders } from "./orderJournal";
import { pendingPositionCycleOrders } from "../scanner/utils/pendingPositionCycleOrders";
import { pendingPositionExits } from "./exitRequests";
import {pendingPositionReductions} from './reductionRequests';
import { pendingNativeProtections } from "../services/nativeProtectionJournal";
import { createQuantExitPolicy } from "./exitPolicy";
import { quantFundingStatus, syncQuantFunding } from "./fundingLedger";
import { readPaperAccountHalt } from "./paperAccountStore";
import { capturePaperAccountAdmission,assertPaperAccountAdmission,assertPaperAccountCommitClock,PaperAccountStaleError } from "./paperAccountAdmission";
import { loadQuantStrategyHealth, quantStrategyHealthRiskScale } from "./strategyHealth";
import { allocateQuantRisk, allocateQuantLiveRisk, loadQuantPaperExposure, quantPaperDailyLoss, rankQuantCandidates, resolveQuantDirectionConflict, DIRECTION_CONFLICT_DOMINANCE } from "./portfolio";
import { loadEntrySizingConfig, updateEntrySizing, sizingFillRisk, writeEntrySizingAudit } from "../services/entryRiskSizing";
import { refreshPaperAccount } from "./paperAccountMonitor";
import { quantCorrelation } from "./correlation";
import { ruleExecutionGeneration } from "./ruleExecutionState";
import { ruleExecutionSlot,evaluateRuleExecution } from "./ruleExecution";
import { createScannerMarketClient } from "../services/scannerMarketClient";
import { quantSimulationSource, sizeQuantSimulation } from "./simulationExecution";
import { closedRegimeCandles, ClosedRegimeCoverageError } from "../utils/closedRegimeCandles";
import { exchangeDecimal } from "../utils/exchangeDecimal";
import { readQuantClosedCandleWindow } from "./closedCandleWindow";
import { applyQuantRegimeGuards, readQuantRegimeGuardConfig, summarizeBtcLeader } from "./regimeQuality";
const logger = createLogger({ name: "multi-quant", level: "info" });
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
const health = { lastScanAt: 0, lastError: "", markets: 0, symbols: [] as string[], universe: undefined as Pool | undefined };
export async function quantStatus(options: {
  includeFeedback?: boolean;
  includeRecent?: boolean;
  readFeedback?: () => Promise<unknown>;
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
	return {
		forecastWork: { pending: 0, running: false },
		aiFeedback: options.includeFeedback === false ? undefined : await options.readFeedback?.(),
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
		ai: [],
		health: config.mode==="multi" && health.universe?.scope===environment.id+":"+(config.execution==="paper"?"paper":environment.network)
			? {...health,universe:{...health.universe,scope:undefined}}
			: {...health,universe:undefined,...(health.universe?{symbols:[],markets:0,lastScanAt:0}:{})},
    strategyPause: config.mode === "multi" && retiredQuantPeriod(config) ? {status:"retired",reason:retiredQuantReason} : null,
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
    const discovery=discoveryLink(symbol);
    if(discovery&&payload&&typeof payload==="object"&&!Array.isArray(payload))payload={...payload,discovery};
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
    trackResult(symbol,{id,strategy,execution,status});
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
		const { account, halt } = await inspectEntryAccount(db, () => createExchangeClient().getFuturesAccount());
		if (halt) return "账户已熔断";
		if (
			r.rows.length >= c.maxPositions ||
			!quantMarginBudgetAllows(account, c.marginUsdt, c.maxTotalMarginUsdt)
		)
			return "账户持仓或总保证金预算上限";
		const { loadScalpLiveDailyLossBreakdown } = await import(
			"./scalpLiveRisk"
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
async function execute(s: QuantSignal, c: QuantConfig, id: string, entryAllowed: () => boolean, ranking: unknown, signalConfig:QuantSignalConfig, shadow?: QuantShadowContext, shadowAlignment?:ReturnType<typeof alignShadowRisk>,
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
    if (retiredQuantPeriod(c) || s.strategy === "minute_scalp") throw new Error(retiredQuantReason);
    assertRangeMakerSignal(s, c);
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
  // Keep unscaled base caps for subsequent portfolioAllocation calls so signal/health riskScale is applied once.
  let allocationConfig: QuantConfig = c;
  const shadowRiskAlignment = shadowAlignment?.evidence;
  const primaryMarginCap = shadowRiskAlignment?.status === "primary_risk_capped" ? shadowAlignment?.marginCap : undefined;
  let selectedMarginCap = primaryMarginCap ?? c.marginUsdt;
  let selectedRiskCap = c.maxTradeLossUsdt;
  const paperDynamicDepthFloor = c.execution === "paper" &&
    (await getRuntimeString("QUANT_PAPER_DYNAMIC_DEPTH_FLOOR", process.env.QUANT_PAPER_DYNAMIC_DEPTH_FLOOR || "false")).trim().toLowerCase() === "true";
  const effectiveMinDepthUsdt = effectiveQuantMinDepthUsdt(c, paperDynamicDepthFloor, 0);
  const lowering = process.env.QUANT_AUTO_LOWER_LEVERAGE || "false";
  if(!["true","false"].includes(lowering))throw new Error("QUANT_AUTO_LOWER_LEVERAGE 必须为 true 或 false");
  if(lowering === "true") {
    if(process.env.QUANT_ENTRY_COMPATIBILITY_MODE !== "reject")throw new Error("自动降杠杆仅可与拒绝模式同时启用");
    const revision=riskConfigRevision(), startedAt=Date.now(), source=quantSimulationSource();
    const assertSelection=()=>{assertEntry();if(revision!==riskConfigRevision()||source!==quantSimulationSource()||Date.now()-startedAt>15000||Date.now()>=s.expiresAt)throw new Error("降杠杆候选检查期间配置、行情来源或时效变化");};
    const client=c.execution==="paper"?createScannerMarketClient():createExchangeClient();
    const contract=`${s.symbol}_USDT`, instrument=await client.getContractInfo(contract);
    const quote=await readEntryLiquidity(depth=>client.getOrderBook(contract,depth),s.entry,s.side,{...deviationLimits,maxSpreadBps:c.maxSpreadBps,minDepthUsdt:effectiveMinDepthUsdt},Number(instrument.quantoMultiplier??instrument.quanto_multiplier));
    if (!quote.allowed) {
      const message = liquidityMessage(quote, s.side, { ...c, ...deviationLimits, minDepthUsdt: effectiveMinDepthUsdt });
      if (!isLiquidityRejection(quote.reasonCode))
        throw new Error(message);
      await event(id, s.symbol, s.strategy, s.barClose, c.execution, "blocked", message,
        { signal: s, config: c, reasonCode: quote.reasonCode, quote,
          limits: { ...deviationLimits, maxSpreadBps: c.maxSpreadBps, minDepthUsdt: effectiveMinDepthUsdt } });
      return;
    }
    const {getStrategyParams,getTradingStrategy}=await import("../agents/tradingAgent");
    const {applyPositionProfileToParams}=await import("../utils/positionProfiles");
    const {freezeQuantExitRisk}=await import("./exitPolicy");
    const base=getStrategyParams(getTradingStrategy());
    const resolution=getRiskResolutionEvidence(await getEffectiveProtectionParams(applyPositionProfileToParams(base,"scalp"),s.symbol));
    const selected=await selectCompatibleLeverage({signal:s,config:c,marginCap:primaryMarginCap,entry:quote.executable!,leverage:c.leverage,risk:freezeQuantExitRisk(s),softEnabled:base.enableCodeLevelProtection,resolution},
      instrument,candidate=>portfolioAllocation(s,candidate,quote.executable!),assertSelection);
    assertSelection();leverageSelection=selected.evidence;leverageSelectionRevision=revision;
    if(!selected.config || !selected.allocationConfig){await event(id,s.symbol,s.strategy,s.barClose,c.execution,"blocked","没有同时满足兼容、数量与风险预算的杠杆候选",{signal:s,config:c,leverageSelection});return;}
    c=selected.config;
    allocationConfig=selected.allocationConfig;
    selectedMarginCap=Math.min(selectedMarginCap,selected.marginCap);
    selectedRiskCap=Math.min(selectedRiskCap,selected.riskCap);
  } else if (shadowAlignment) {
    c = {...c, marginUsdt: selectedMarginCap};
  }
	const allocation=clampQuantAllocation(await portfolioAllocation(s,allocationConfig),selectedMarginCap,selectedRiskCap,c.leverage,c.execution);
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
  const quoteMaxAgeMs = 15000;
	const marketClient = createScannerMarketClient(), contract = `${s.symbol}_USDT`;
	const instrument = await marketClient.getContractInfo(contract);
	// Sample enough levels for the largest still-possible fill. A smaller final
	// allocation or lot-size rounding may legitimately need fewer of them.
	const samplingDepth = effectiveQuantMinDepthUsdt(c, paperDynamicDepthFloor, marginBudget * c.leverage);
	const book = await readEntryLiquidity(depth=>marketClient.getOrderBook(contract,depth),s.entry,s.side,{
		...deviationLimits,maxSpreadBps:c.maxSpreadBps,minDepthUsdt:samplingDepth,
	},Number(instrument.quantoMultiplier ?? instrument.quanto_multiplier));
	assertEntry();
	const bid = Number(book.bid),
		ask = Number(book.ask);
	const spread = ((ask - bid) / ((bid + ask) / 2)) * 10000;
	const executionDepth = Number(book.depthUsdt);
	const bookEvidence = {source:marketSource,bid,ask,spreadBps:spread,executionDepthUsdt:executionDepth,
    sampling:book.sampling,quoteTiming:book.quoteTiming,...(paperDynamicDepthFloor && {minDepthUsdt:effectiveMinDepthUsdt})};
	if (
		![bid, ask, spread, executionDepth].every(Number.isFinite) ||
		bid <= 0 ||
		ask <= bid
	)
		throw new Error("量化盘口数据不可核验");
	if (spread > c.maxSpreadBps || executionDepth < effectiveMinDepthUsdt) {
        await event(id,s.symbol,s.strategy,s.barClose,c.execution,"blocked",
          `盘口门槛未通过：${liquidityMessage(book, s.side, { ...c, minDepthUsdt: effectiveMinDepthUsdt })}`,
          {signal:s,config:c,book:bookEvidence,limits:{maxSpreadBps:c.maxSpreadBps,minDepthUsdt:effectiveMinDepthUsdt},portfolio:{ranking,allocation}});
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
      finalAllocation=clampQuantAllocation(await portfolioAllocation(s,allocationConfig,entry),marginBudget,allocation.riskBudget,c.leverage,c.execution);
		if(finalAllocation.margin<=1e-8)throw new Error(finalAllocation.reason);
		const info = instrument;
		assertQuantLeverage(c.leverage, info);
		const sizing = sizeQuantSimulation(info, entry, finalAllocation.margin, c.leverage, primaryMarginCap);
		const { margin, quantity } = sizing;
		if (paperDynamicDepthFloor) {
			const minDepthUsdt = effectiveQuantMinDepthUsdt(c, true, sizing.notional);
			bookEvidence.minDepthUsdt = minDepthUsdt;
			if (executionDepth < minDepthUsdt) {
				await event(id,s.symbol,s.strategy,s.barClose,c.execution,"blocked",
					`盘口门槛未通过：${liquidityMessage(book, s.side, {...c, minDepthUsdt})}`,
					{signal:s, config:c, book:bookEvidence, limits:{maxSpreadBps:c.maxSpreadBps,minDepthUsdt},
						simulation:sizing, portfolio:{ranking,allocation:finalAllocation}});
				return;
			}
		}
		const stopRisk = quantFilledStopRisk(s, c, entry, quantity);
		if (!(stopRisk <= finalAllocation.riskBudget + 1e-8)) {
			await event(id,s.symbol,s.strategy,s.barClose,c.execution,"blocked","超出单笔风险预算",
				{signal:s, config:c, book:bookEvidence, stopRisk, portfolio:{ranking,allocation:finalAllocation}});
			return;
		}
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
		const { entryBlock } = await import("../system/instrumentPolicy");
		const blocked = await entryBlock(s.symbol, "crypto_perp", "paper");
		if (blocked) {
			await event(id, s.symbol, s.strategy, s.barClose, c.execution, "blocked", blocked,
				{ signal: s, config: c, result: { success: false, reasonCode: blocked } });
			return;
		}
		accountAdmission.timing.txRequestedAt=Date.now();
		const paperTx=await db.transaction("write");
    try {
      accountAdmission.timing.txAcquiredAt=Date.now();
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
        report.approvedRiskUsdt = Math.min(report.approvedRiskUsdt, finalAllocation.riskBudget,
          equity * entrySizingSettings.riskPercent / 100);
        const blocked = sizingFillRisk(report, quantity, entry);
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
      trackResult(s.symbol,{id,strategy:s.strategy,execution:c.execution,status:"opened"});
      reportNewsFill(marketSource);
    }catch(error){await paperTx.rollback();throw error;}finally{paperTx.close();}
	} else {
		const { openPositionTool } = await import(
			"../tools/trading/tradeExecution"
		);
		const context:NonNullable<ReturnType<typeof quantExecutionContext.getStore>>={signal:s,leverageSelection,signalConfig,allocationConfig,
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
export function runMultiQuant(markets: { symbol: string }[], options: { selectUniverse?: boolean; onSelected?: (markets:{symbol:string}[], pool?:Pool)=>void; isCurrent?: () => boolean; marketReadBudgetMs?: number; onAccepted?:()=>void; onDiscovery?: (symbol:string, stage:"completed"|"deadline"|"strategy")=>void } = {}) {
	const generation=ruleExecutionGeneration();
	let validUntil = Infinity;
	const entryAllowed = ()=>Date.now()<validUntil && generation===ruleExecutionGeneration()&&(options.isCurrent?.()??true);
	return serial(async () => {
		if (!entryAllowed()) return true;
		await initQuantStorage();
		void pruneRoutineQuantEventsIfDue();
		const {config:c,evidence:signalConfig} = await captureQuantSignalConfig(db);
		if (c.mode !== "multi") return false;
		// Keep ownership so the legacy entry channel cannot take over.
		if (retiredQuantPeriod(c)) {
			health.lastError = retiredQuantReason;
			health.universe = undefined;
			health.symbols = [];
			health.markets = 0;
			return true;
		}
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
		assertQuantLeverage(c.leverage);
		const environment = await bindQuantEnvironment(db, c.execution);
		health.universe = undefined;
		const marketDeadline = options.marketReadBudgetMs ? AbortSignal.timeout(options.marketReadBudgetMs) : undefined;
		if (options.selectUniverse) {
			health.markets = 0;
			health.symbols = [];
			try {
				const pool = await universe("15m", c);
				validUntil = pool.expiresAt;
				if (!entryAllowed()) return true;
				health.universe = pool;
				markets = pool.symbols.map(symbol=>({symbol}));
				options.onSelected?.(markets,pool);
			} catch (error) {
				health.lastError = "选币数据暂不可用，暂停本轮新开仓";
				logger.warn({error:String(error)}, "quant_universe_unavailable");
				return true;
			}
		}
		health.lastScanAt = Date.now();
		health.markets = markets.length;
		health.symbols = markets.map(row=>row.symbol.replace(/_USDT$/i,""));
		if (options.onDiscovery) for (const row of markets) options.onDiscovery(row.symbol,"strategy");
		health.lastError = "";
		const batchNow=Date.now(),candidates:QuantSignal[]=[],visited=new Set<string>();

    const cadence = validationConfig(c, environment.exchange, environment.network);
    const validationCandidates: QuantSignal[] = [];
    const collectValidation = cadence && await validationDue(db, environment.id, batchNow, cadence.testnetCadenceMinutes);
		const forecastSource=quantSimulationSource();
		const configRevision=createHash("sha256").update(JSON.stringify([c,forecastSource,quantEnvironment().id,...(rangeMakerEntryEnabled?["maker_entry"]:[])])).digest("hex").slice(0,16);
    const timingProbe = c.execution === 'testnet' && c.timeframe === '15m' &&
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
      if (environment.exchange !== "binance" ) return readBeforeScanDeadline(marketDeadline, readRolling);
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
      const seen = await db.execute({
        sql: "SELECT id FROM quant_events WHERE id=? AND status<>'pending'",
        args: [evaluationId],
      });
      const evaluatedBar = Boolean(seen?.rows.length);
      const skipped = evaluatedBar && (!collectValidation || Boolean(ruleSlot));
      const instrumentBlock = c.execution === "paper" || skipped || ruleSlot?.status === "stopped" || !entryAllowed()
        ? undefined : await readBeforeScanDeadline(marketDeadline,
          () => quantInstrumentBlock(createExchangeClient(), `${symbol}_USDT`, c.execution, configRevision));
      return { evaluatedBar, skipped, instrumentBlock };
    };
    // Overlap public history reads for the unified pool. Keep evaluation and entry serial.
    const sharedLookahead = options.selectUniverse && environment.exchange !== "binance" && c.timeframe === "15m";
    const prefetchHistory = sharedLookahead || timingProbe || (environment.exchange === "binance" && c.execution !== "paper" &&
      c.timeframe === "15m");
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
    const PREFETCH_LOOKAHEAD = sharedLookahead ? 2 : 5;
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
      const { evaluatedBar, skipped, instrumentBlock } = prepared?.admission ??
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
        const marketHistory = prepared?.read ?? loadHistory(symbol);
        const [raw, hourly] = await marketHistory;
        if (symbol === "BTC" && Array.isArray(hourly) && hourly.length >= 50) btcHourlyRaw = hourly;
				if (!entryAllowed()) break;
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
          if (!evaluation.signals.length) collectValidationCandidate(cadence);
          continue;
        }
				marketDeadline?.throwIfAborted();
				if (!entryAllowed()) break;
				if(forecastSource!==quantSimulationSource()) throw new Error("扫描行情来源已变化，等待下一批数据");
				const ruleSignals = evaluation.signals.length;
				const ruleReason = evaluation.reason;
				for(const signal of evaluation.signals) signal.auditLink={protocol:1,evaluationId,
					candidateId:`signal:${signal.symbol}:${signal.strategy}:${signal.barClose}:${c.execution}`,
					environment:quantEnvironment().id};
				const candidateEvidence=evaluation.signals.map(signal=>({link:signal.auditLink,strategy:signal.strategy,side:signal.side,
					selected:true}));
				for(const signal of evaluation.signals)signal.selection={source:"rules"};

                const selectionEvaluation = {
                        candidateEvidence,
						regime: evaluation.regime,
						strategyDiagnostics: evaluation.diagnostics,
						costDiagnostics: evaluation.costDiagnostics,
						costEvidence: evaluation.costEvidence,
            calibration:evaluation.calibration,
						features: evaluation.features,
						trendSlopeObservation: observeTrendSlope(evaluation),
						ruleSignals,
						ruleReason,
						signals: evaluation.signals.length,
						selectionEnvironment: quantEnvironment().id,
                        selectionMarketSource: forecastSource,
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
					: !ruleSignals ? ruleReason : evaluation.reason;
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
						};
				const evaluationEvent: Parameters<typeof eventStatement> =
					[evaluationId, symbol, "all", bar, c.execution, "evaluated", evaluationReason, result];
				if (marketDeadline && conflict.kept.length) {
					await event(evaluationId, symbol, "all", bar, c.execution, "pending", "等待本批候选完成盘口评估", result);
					pendingEvaluations.push(evaluationEvent);
				} else {
					await event(...evaluationEvent);
					options.onDiscovery?.(symbol,"completed");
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
          collectValidationCandidate(cadence);
        }
			} catch (e) {
				if (marketDeadline?.aborted) break;
				health.lastError = String(e);
				logger.warn(
					{ symbol, error: String(e), ...(e instanceof QuantEntryBlockedError ? { reasonCode: e.reasonCode, evidence: e.evidence } : {}) },
					"多策略数据或评估失败",
				); /* Missing data remains retryable; never mark the bar evaluated. */
			}
		}

    if (marketDeadline?.aborted) {
      options.onDiscovery?.("", "deadline");
      health.lastError = "量化行情读取达到截止时间，本批候选暂停入场";
      logger.warn({ event: "quant_market_read_deadline", stage: "history", assessedSymbols: visited.size, markets: markets.length,
        pendingEvaluations: pendingEvaluations.length }, health.lastError);
      return true;
    }
    const evaluationError = health.lastError;
    let admittedCandidates = candidates;
    if (candidates.length > 0) {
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
      if (assessed && entryAllowed()) for (const evaluationEvent of pendingEvaluations) {
        await event(...evaluationEvent);
        options.onDiscovery?.(evaluationEvent[1],"completed");
      }
      if (marketDeadline?.aborted) options.onDiscovery?.("", "deadline");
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
		return true;
	});
}

type QuantShadowContext = { control: QuantShadowControl; originExecution: "testnet" | "live"; primaryFills?:Map<string,PrimaryRiskReceipt> };

/** The companion uses the same ranking, entry guards and paper ledger; it cannot submit orders. */
async function executeQuantCandidates(candidates: QuantSignal[], c: QuantConfig, batchNow: number,
  forecastSource: string, entryAllowed: () => boolean, signalConfig: QuantSignalConfig, shadow?: QuantShadowContext, primaryFills?:Map<string,PrimaryRiskReceipt>, validation = false, marketDeadline?: AbortSignal) {
  const readNewsEvidence = captureNewsShadowEvidence();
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
    const rankingPaperDynamicDepth = c.execution === "paper" &&
      (await getRuntimeString("QUANT_PAPER_DYNAMIC_DEPTH_FLOOR", process.env.QUANT_PAPER_DYNAMIC_DEPTH_FLOOR || "false")).trim().toLowerCase() === "true";
    const rankingMinDepthUsdt = effectiveQuantMinDepthUsdt(c, rankingPaperDynamicDepth, 0);
    for(const item of anchorRanked) {
      await yieldToEventLoop();
      const signal=item.signal,started=Date.now();
      const source=c.execution==='paper'?quantSimulationSource():quantEnvironment().id;
      try {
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
        const book=await readEntryLiquidity(depth=>readBeforeScanDeadline(marketDeadline, () => client.getOrderBook(contract,depth)),signal.entry,signal.side,
          {...quantEntryDeviationLimits(signal,c.execution,source),maxSpreadBps:c.maxSpreadBps,minDepthUsdt:rankingMinDepthUsdt},
          Number(info.quantoMultiplier??info.quanto_multiplier));
        const receivedAt=Date.now();
        await assertQuantSignalConfig(signalConfig,db);
        if(!entryAllowed()||source!==(c.execution==='paper'?quantSimulationSource():quantEnvironment().id))throw new Error('扫描或行情环境已变化');
        const execution=c.execution!=='paper'&&book.allowed?await readBeforeScanDeadline(marketDeadline, () => buildOpenOrderExecutionParams({contractInfo:info,
          executionReferencePrice:signal.side==='long'?Number(book.ask):Number(book.bid),side:signal.side,
          quantBook:{signal,config:c}})):undefined;
        const priceAssessment=assessCandidateExecution(signal,c,{...book,execution,bid:Number(book.bid),ask:Number(book.ask),receivedAt,requestedAt:Math.min(started,metadataReader?.requestedAt??started),source,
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
      if((candidateMode==='enforce' )&&!item.executionAssessment.allowed) {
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
        const result=await execute(s,{...candidateConfig,leverage},id,entryAllowed,ranking,signalConfig,shadow,alignment,newsContext);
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
          {signal:s,signalConfig,portfolio:{ranking},
            ...(error instanceof PaperAccountStaleError?{paperAccountStale:error.details}:{}),
            ...(blocked?{result:{success:false,reasonCode:error.reasonCode,evidence:error.evidence}}:{})});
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
