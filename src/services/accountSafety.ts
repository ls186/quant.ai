import { exchangeDecimal } from "../utils/exchangeDecimal";
import type { Client } from "@libsql/client";
import { duplicateOpenOrder } from "./fillOwnership";
import { CryptoRiskReadError, readCryptoRiskAccount, type CryptoRiskAccount } from "./cryptoRiskReads";
import { readCombinedMarginLimit, getRuntimeStringUncached } from "../utils/runtimeConfig";
import { OrderNotSubmittedError } from "./orderSubmissionError";
import { readAccountHistoryStats } from "../database/accountHistorySeed";
import { bindExecutionOwner, checkExecutionOwner, executionIdentity, quantEnvironment } from "../quant/environment";
import { readTokenizedStockExecutionOwnership } from "./tokenizedStockOrderOwnership";
import { evaluateAccountSafetySnapshot } from "../quant/accountSafetyMath";
import { pendingQuantOrders } from "../quant/orderJournal";
import { pendingNativeProtections } from "./nativeProtectionJournal";
import { validateExchangePositions } from "../utils/positionStateUtils";
import { UnavailableMarginError, reconciliationRead } from "./exchangeReadFailure";
import { pendingPositionCycleOrders } from "../scanner/utils/pendingPositionCycleOrders";
import { operationalHaltTarget } from "./operationalHaltPolicy";
import { BINANCE_USDT_RISK_PRINCIPAL, binanceUsdtRiskEnabled, readBinanceUsdtRisk, type BinanceUsdtRiskAccount } from "./binanceUsdtRisk";

export const ACCOUNT_HALT_KEY = "safety:account_halt";
export { ensureAccountHistoryEnvironmentColumn } from "../database/accountHistorySeed";
export interface AccountHalt {
  environment?: string;
  ownershipUnverified?: boolean;
  closeScope?: "account" | "leg";
  previousHalt?: AccountHalt;
  reason: string;
  closeRequired: boolean;
  triggeredAt: string;
  /** First pause in this uninterrupted halt; escalation still gets its own triggeredAt. */
  initialTriggeredAt?: string;
  recoveryVersion?: 1;
  autoRecoveryBlocked?: boolean;
  recoveryReasons?: string[];
}

export function isAccountRiskReason(reason:string) {
  return ["account_equity_floor_reached","account_max_loss_reached",
    "account_take_profit_reached","account_drawdown_force_close"].includes(reason);
}

export function isNativeLegHalt(halt:AccountHalt) {
  if (halt.closeScope) return halt.closeScope === "leg";
  return halt.reason === "native_stop_coverage_lost" ||
    halt.reason.startsWith("resting_fill_protection_failed:") ||
    halt.reason.startsWith("native_stop_failed:") ||
    halt.reason.startsWith("keltner_protection:");
}

export function effectiveAccountSafetyMode(configured: string, halt: AccountHalt | null): string {
 if (!halt) return configured;
 return halt.closeRequired || configured === "close_only" ? "close_only" : "pause_new_positions";
}

async function assertNoPendingPortfolioOrResting(db: Pick<Client, "execute">, includeOpenResting: boolean): Promise<void> {
  const env = quantEnvironment().id;
  const tables = new Set((await db.execute("SELECT name FROM sqlite_master WHERE type='table'")).rows.map(row => String(row.name)));
  if (tables.has("account_risk_reservations") &&
      (await db.execute({ sql: "SELECT 1 FROM account_risk_reservations WHERE environment=? AND status NOT IN ('released','settled') LIMIT 1", args: [env] })).rows.length) {
    throw new Error("组合风险预留仍待恢复核对，不能解除账户熔断");
  }
  if (tables.has("ai_portfolio_actions") &&
      (await db.execute("SELECT 1 FROM ai_portfolio_actions WHERE status IN ('submitting','check_required') LIMIT 1")).rows.length) {
    throw new Error("组合执行动作仍待核对，不能解除账户熔断");
  }
  if (tables.has("llm_resting_orders") &&
      (await db.execute({
        sql: includeOpenResting
          ? "SELECT 1 FROM llm_resting_orders WHERE environment=? AND status IN ('preparing','uncertain','open') LIMIT 1"
          : "SELECT 1 FROM llm_resting_orders WHERE environment=? AND status IN ('preparing','uncertain') LIMIT 1",
        args: [env],
      })).rows.length) {
    throw new Error("被动限价挂单仍待恢复核对，不能解除账户熔断");
  }
  if (tables.has("tokenized_stock_resting_orders") &&
      (await db.execute({
        sql: includeOpenResting
          ? "SELECT 1 FROM tokenized_stock_resting_orders WHERE environment=? AND status IN ('preparing','uncertain','open') LIMIT 1"
          : "SELECT 1 FROM tokenized_stock_resting_orders WHERE environment=? AND status IN ('preparing','uncertain') LIMIT 1",
        args: [env],
      })).rows.length) {
    throw new Error("美股被动限价挂单仍待恢复核对，不能解除账户熔断");
  }
  if (tables.has("position_action_intents") &&
      (await db.execute("SELECT 1 FROM position_action_intents WHERE status NOT IN ('committed','failed') LIMIT 1")).rows.length) {
    throw new Error("持仓执行意图仍待核对，不能解除账户熔断");
  }
}

export async function clearAccountHaltAfterReconciliation(db: Client, client: {
  getPositions: (retries?: number, options?: { forceRefresh?: boolean }) => Promise<any[]>;
  getOpenOrders: () => Promise<any[]>;
  getOpenConditionalOrders?: () => Promise<any[]>;
}, expectedHalt?: AccountHalt, automaticFailureValue?: string): Promise<void> {
  const originalHalt = await getAccountHalt(db);
  if (!originalHalt) {
    if (expectedHalt) throw new Error("账户熔断已变化，请刷新后重试");
    return;
  }
  if (originalHalt.reason === "legacy_halt_manual_review" && (!expectedHalt || automaticFailureValue !== undefined))
    throw new Error("旧熔断须人工确认完整版本并完成空仓复核");
  if (originalHalt.ownershipUnverified) throw new Error("熔断归属未核实，禁止解除");
  if (expectedHalt && JSON.stringify(originalHalt) !== JSON.stringify(expectedHalt)) throw new Error("账户熔断已变化，请刷新后重试");
  if ((await pendingQuantOrders(db)).length) throw new Error("量化订单仍待恢复核对，不能解除账户熔断");
  if ((await pendingPositionCycleOrders(db)).length) throw new Error("扫描器开仓候选仍待恢复核对，不能解除账户熔断");
  if ((await pendingNativeProtections(db)).length) throw new Error("原生保护单仍待恢复核对，不能解除账户熔断");
  await assertNoPendingPortfolioOrResting(db, true);
  if (!client.getOpenConditionalOrders) throw new Error("当前交易所未支持条件单核验，不能在线解除熔断");
  const tokenized = await readTokenizedStockExecutionOwnership(db, quantEnvironment().id);
  if (tokenized.pending.length || tokenized.positions.length || tokenized.legacyUnattributed)
    throw new Error("美股代币合约仍待恢复或对账，不能解除账户熔断");
  const orders = await reconciliationRead("regular_orders", () => client.getOpenOrders());
  const conditionalOrders = await reconciliationRead("conditional_orders", () => client.getOpenConditionalOrders!());
  if (!Array.isArray(orders) || !Array.isArray(conditionalOrders)) throw new Error("核验返回格式异常，不能解除熔断");
  // A conditional order may trigger while these snapshots are read.
  const positions = await reconciliationRead("positions", () => client.getPositions(2, { forceRefresh: true }));
  validateExchangePositions(positions);
  const local = await db.execute("SELECT COUNT(*) AS n FROM positions WHERE ABS(CAST(quantity AS REAL))>0");
  if (positions.some(p => !Number.isFinite(Number(p.size)) || Number(p.size) !== 0) || orders.length || conditionalOrders.length || !Number.isFinite(Number(local.rows[0]?.n)) || Number(local.rows[0]?.n)) {
    throw new Error("交易所或本地仍有持仓/挂单，不能解除熔断");
  }
  // Submissions already in flight may have reached the journal during the exchange reads.
  if ((await pendingQuantOrders(db)).length) throw new Error("量化订单仍待恢复核对，不能解除账户熔断");
  if ((await pendingPositionCycleOrders(db)).length) throw new Error("扫描器开仓候选仍待恢复核对，不能解除账户熔断");
  if ((await pendingNativeProtections(db)).length) throw new Error("原生保护单仍待恢复核对，不能解除账户熔断");
  await assertNoPendingPortfolioOrResting(db, true);
  const lastTokenized = await readTokenizedStockExecutionOwnership(db, quantEnvironment().id);
  if (lastTokenized.pending.length || lastTokenized.positions.length || lastTokenized.legacyUnattributed)
    throw new Error("美股代币合约状态在核验期间发生变化，不能解除账户熔断");
  const failureGuard = automaticFailureValue === undefined ? "" : ` AND EXISTS (SELECT 1 FROM system_config WHERE key='safety:native_protection_failure' AND value=?)
    AND NOT EXISTS (SELECT 1 FROM system_config WHERE key IN ('quant:execution_environment','safety:execution_environment')
      AND (json_extract(value,'$.id') IS NOT ? OR json_extract(value,'$.exchange') IS NOT ?
        OR json_extract(value,'$.network') IS NOT ? OR json_extract(value,'$.account') IS NOT ?))`;
  const env = quantEnvironment();
  const bindingArgs = automaticFailureValue === undefined ? [] : [env.id,env.exchange,env.network,env.account];
  const guardArgs = automaticFailureValue === undefined ? [] : [automaticFailureValue];
  if (!await checkExecutionOwner(db, originalHalt.environment)) throw new Error("执行库绑定丢失，禁止解除");
  const results = await db.batch([
    {sql: "INSERT INTO system_config(key,value,updated_at) SELECT ?,?,? WHERE EXISTS (SELECT 1 FROM system_config WHERE key=? AND value=?" + failureGuard + ") ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at", args:["safety:last_account_halt_reset",JSON.stringify({previousHalt:originalHalt,reconciledAt:new Date().toISOString(),positions:0,regularOrders:0,conditionalOrders:0,mode:automaticFailureValue === undefined ? "manual" : "automatic_transient_read"}),new Date().toISOString(),ACCOUNT_HALT_KEY,JSON.stringify(originalHalt),...guardArgs,...bindingArgs]},
    {sql:"DELETE FROM system_config WHERE key=? AND value=?" + failureGuard,args:[ACCOUNT_HALT_KEY,JSON.stringify(originalHalt),...guardArgs,...bindingArgs]}
  ], "write");
  if (results[1].rowsAffected !== 1) throw new Error("熔断状态在核验期间发生变化，未解除");
}

/** 持久熔断不能因反弹或进程重启自动解除。数据库不可用时调用方必须禁止增仓。 */
export async function getAccountHalt(db: Client): Promise<AccountHalt | null> {
  const result = await db.execute({ sql: "SELECT value FROM system_config WHERE key = ?", args: [ACCOUNT_HALT_KEY] });
  if (!result.rows[0]) return null;
  const halt: AccountHalt = JSON.parse(String(result.rows[0].value));
  try {
    if (halt.environment && await checkExecutionOwner(db, halt.environment)) return halt;
  } catch { /* Keep the durable stop, suppress execution on another account. */ }
  return { ...halt, ownershipUnverified: true, closeRequired: false, autoRecoveryBlocked: true };
}

export async function assertCurrentHalt(db: Client, expected: AccountHalt) {
  const current = await getAccountHalt(db);
  if (!expected.environment || !current?.closeRequired || current.environment !== expected.environment ||
      current.triggeredAt !== expected.triggeredAt || current.reason !== expected.reason ||
      current.closeScope !== expected.closeScope || executionIdentity().id !== expected.environment)
    throw new OrderNotSubmittedError("熔断或账户归属变化，禁止执行旧清仓指令");
}

export async function latchAccountHalt(
  db: Client,
  reason: string,
  closeRequired = false,
  options?: { closeScope?: "leg" | "account"; transientRead?: boolean; environment?: string },
): Promise<AccountHalt> {
  const { id: environment } = await bindExecutionOwner(db, options?.environment);
  options = { ...options, environment };
  const raw = (await db.execute({sql:"SELECT value FROM system_config WHERE key=?",args:[ACCOUNT_HALT_KEY]})).rows[0]?.value;
  const previous:AccountHalt|null = raw == null ? null : JSON.parse(String(raw));
  const accountRisk = closeRequired && isAccountRiskReason(reason);
  // An old halt is a stop, never an instruction for this account. Only a new,
  // independently established breach can escalate it, retaining the original.
  const unowned = previous && previous.environment !== environment;
  if (unowned && !accountRisk) return (await getAccountHalt(db))!;
  if (accountRisk && previous && (unowned || isNativeLegHalt(previous))) {
    // A leg pause must never mask a subsequent equity breach. Compare the
    // actual stored value so concurrent writers cannot downgrade the escalation.
    const at = new Date().toISOString();
    const upgraded:AccountHalt = {environment,reason,closeRequired:true,closeScope:"account",triggeredAt:at,
      initialTriggeredAt:previous.initialTriggeredAt ?? previous.triggeredAt,previousHalt:previous};
    const result = await db.execute({sql:"UPDATE system_config SET value=?,updated_at=? WHERE key=? AND value=?",
      args:[JSON.stringify(upgraded),at,ACCOUNT_HALT_KEY,String(raw)]});
    if (!result.rowsAffected) return latchAccountHalt(db,reason,closeRequired,options);
    return upgraded;
  }
  if (previous?.recoveryVersion === 1 && !previous.autoRecoveryBlocked && operationalHaltTarget(reason) && !closeRequired) {
    const reasons=previous.recoveryReasons || [previous.reason];
    if (!reasons.some(item=>JSON.stringify(operationalHaltTarget(item))===JSON.stringify(operationalHaltTarget(reason)))) {
      const changed=reasons.length>=16?{...previous,autoRecoveryBlocked:true}:{...previous,recoveryReasons:[...reasons,reason]};
      await db.execute({sql:"UPDATE system_config SET value=?,updated_at=? WHERE key=? AND value=?",
        args:[JSON.stringify(changed),new Date().toISOString(),ACCOUNT_HALT_KEY,JSON.stringify(previous)]});
      return latchAccountHalt(db,reason,closeRequired,options);
    }
  }
  // An unrelated fault during reconciliation must not be hidden behind the first reason.
  // Pure transient read outages (429/5xx/timeout) during recovery must not permanently brick autoRecoveryBlocked.
  if (previous?.recoveryVersion === 1 && !previous.autoRecoveryBlocked &&
      (!operationalHaltTarget(reason) || closeRequired)) {
    if (options?.transientRead && !closeRequired) {
      return previous;
    }
    await db.execute({sql:"UPDATE system_config SET value=json_set(value,'$.autoRecoveryBlocked',json('true')),updated_at=? WHERE key=? AND value=?",
      args:[new Date().toISOString(),ACCOUNT_HALT_KEY,JSON.stringify(previous)]});
    return latchAccountHalt(db,reason,closeRequired,options);
  }
  // A new non-transient reason must prevent recovery of an earlier read outage.
  if (previous?.reason === "native_stop_verification_failed" && !previous.closeRequired &&
      !closeRequired && reason !== previous.reason) {
    const changed = {...previous, reason};
    const result = await db.execute({sql:"UPDATE system_config SET value=?,updated_at=? WHERE key=? AND value=?",
      args:[JSON.stringify(changed),new Date().toISOString(),ACCOUNT_HALT_KEY,JSON.stringify(previous)]});
    if (result.rowsAffected !== 1) return latchAccountHalt(db, reason, closeRequired, options);
    return (await getAccountHalt(db))!;
  }
  if (previous && (previous.closeRequired || !closeRequired)) return previous;
  const inferredLegScope =
    options?.closeScope === "leg" ||
    reason === "native_stop_coverage_lost" ||
    reason.startsWith("resting_fill_protection_failed:") ||
    reason.startsWith("native_stop_failed:") ||
    reason.startsWith("keltner_protection:");
  const halt = { environment, reason, closeRequired, triggeredAt: new Date().toISOString(),
    ...(accountRisk ? {closeScope:"account" as const} :
      inferredLegScope ? {closeScope:"leg" as const} : {}),
    ...(!previous && !closeRequired && operationalHaltTarget(reason) ? {recoveryVersion:1 as const} : {}) };
  const written = await db.execute({
    sql: "INSERT INTO system_config (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value=json_set(excluded.value,'$.initialTriggeredAt',COALESCE(json_extract(system_config.value,'$.initialTriggeredAt'),json_extract(system_config.value,'$.triggeredAt'))), updated_at=excluded.updated_at WHERE json_extract(system_config.value,'$.environment')=json_extract(excluded.value,'$.environment') AND COALESCE(json_extract(system_config.value,'$.closeRequired'),0)=0 AND json_extract(excluded.value,'$.closeRequired')=1",
    args: [ACCOUNT_HALT_KEY, JSON.stringify(halt), halt.triggeredAt],
  });
  if (!written.rowsAffected) return latchAccountHalt(db, reason, closeRequired, options);
  return (await getAccountHalt(db)) || halt;
}

export type AccountSafetyInput = {
  /** Verified by the OKX adapter for the hard floor only. Never an equity estimate. */
  okxUsdtEquityUpperBound?: number;
  available?: unknown;
  total?: unknown;
  unrealisedPnl?: unknown;
  binanceUsdtRisk?: BinanceUsdtRiskAccount;
};

export async function readAccountRiskPolicy(db: Pick<Client, "execute">) {
  const configRows = await db.execute(`SELECT key,value FROM system_config WHERE key IN ('account_stop_loss_usdt',
    'account_take_profit_usdt','account_max_loss_usdt','runtime:ACCOUNT_DRAWDOWN_FORCE_CLOSE_PERCENT',
    'runtime:ACCOUNT_DRAWDOWN_WARNING_PERCENT','runtime:ACCOUNT_DRAWDOWN_NO_NEW_POSITION_PERCENT')`);
  const config = new Map(configRows.rows.map(row => [String(row.key), String(row.value)]));
  const read = (key: string, env: string, fallback: number) => {
    const value = Number(config.get(key) ?? process.env[env] ?? fallback);
    if (!Number.isFinite(value) || value < 0) throw new Error(`账户风控参数无效: ${key}`);
    return value;
  };
  const policy = { stopLossEquity:read("account_stop_loss_usdt","ACCOUNT_STOP_LOSS_USDT",50),
      maxLossUsdt:read("account_max_loss_usdt","ACCOUNT_MAX_LOSS_USDT",0),
      takeProfitEquity:read("account_take_profit_usdt","ACCOUNT_TAKE_PROFIT_USDT",10000),
      drawdownPercent:read("runtime:ACCOUNT_DRAWDOWN_FORCE_CLOSE_PERCENT","ACCOUNT_DRAWDOWN_FORCE_CLOSE_PERCENT",20) };
  const threshold = (key: string, fallback: number) => {
    const value = Number(config.get(`runtime:${key}`) ?? process.env[key] ?? fallback);
    return Number.isFinite(value) ? value : fallback;
  };
  return { policy, warningThreshold: threshold("ACCOUNT_DRAWDOWN_WARNING_PERCENT", 10),
    noNewThreshold: threshold("ACCOUNT_DRAWDOWN_NO_NEW_POSITION_PERCENT", 15) };
}

/** All live account gates consume this decision, with the hard floor evaluated before any ledger request. */
export async function inspectAndApplyAccountSafety(db: Client, account: AccountSafetyInput) {
  const env = executionIdentity();
  await checkExecutionOwner(db, env.id);
  const latchRisk = (reason: string) => latchAccountHalt(db, reason, true, { environment: env.id });
  const okx = env.exchange === "okx";
  if (okx && (account.total == null || (typeof account.total === "string" && !account.total.trim()))) {
    const { policy } = await readAccountRiskPolicy(db);
    const bound = account.okxUsdtEquityUpperBound;
    // Partial positive-equity snapshots only. Real zero/negative equity has its own verified total.
    const crossed = account.total === undefined && account.available === undefined && typeof bound === "number" &&
      Number.isFinite(bound) && bound > 0 && bound <= policy.stopLossEquity;
    const halt = crossed ? await latchRisk("account_equity_floor_reached") : await getAccountHalt(db);
    return { halt, risk: {
      basis: "exchange_equity" as const, status: "unavailable" as const, observedAt: new Date().toISOString(),
      liquidationEquity: null, currentEquity: null, baselineEquity: null, peakEquity: null,
      cumulativeLoss: null, remainingLossCapacity: null, drawdownPercent: null,
      warn: true, blockNew: true, noNewThreshold: null,
      stopLossEquity: policy.stopLossEquity, maxLossUsdt: policy.maxLossUsdt,
    } };
  }
  const equity = exchangeDecimal(account.total, "账户余额") + exchangeDecimal(account.unrealisedPnl, "未实现盈亏");
  if (!Number.isFinite(equity)) throw new Error("账户权益无效，禁止增加风险");
  const { policy, warningThreshold, noNewThreshold } = await readAccountRiskPolicy(db);
  const basis = binanceUsdtRiskEnabled() ? "native_usdt" as const : "exchange_equity" as const;
  const observedAt = new Date().toISOString();
  const unavailable = { basis, status:"unavailable" as const, observedAt, liquidationEquity:equity,
    currentEquity:null, baselineEquity:BINANCE_USDT_RISK_PRINCIPAL, peakEquity:null, cumulativeLoss:null,
    remainingLossCapacity:null, drawdownPercent:null, warn:false, blockNew:true, noNewThreshold:null,
    stopLossEquity:policy.stopLossEquity, maxLossUsdt:policy.maxLossUsdt };
  let native: Awaited<ReturnType<typeof readBinanceUsdtRisk>> | undefined;
  if (equity <= policy.stopLossEquity) {
    const halt = await latchRisk("account_equity_floor_reached");
    return { halt, risk: basis === "native_usdt" ? unavailable : { ...unavailable, baselineEquity: null, warn: true } };
  }
  if (basis === "native_usdt") {
    try {
      native = await readBinanceUsdtRisk(db, account.binanceUsdtRisk);
    } catch {
      const halt = policy.takeProfitEquity > 0 && equity >= policy.takeProfitEquity
        ? await latchRisk("account_take_profit_reached") : await getAccountHalt(db);
      return { risk:unavailable, halt };
    }
  }

  const currentEquity = native?.equity ?? equity;
  let baseline = native?.baseline ?? equity;
  let peak = native?.peak ?? equity;
  let unresolved = false;
  if (!native) {
    const history = await readAccountHistoryStats(db, env).catch(() => ({
      unresolved: true, baseline: null, peak: null,
    }));
    await checkExecutionOwner(db, env.id);
    baseline = history.baseline ?? equity;
    peak = Math.max(equity, history.peak ?? equity);
    unresolved = history.unresolved;
  }
  const decision=evaluateAccountSafetySnapshot({protocol:1,currentEquity,initialEquity:baseline,peakEquity:peak,
    liquidationEquity:equity,policy});
  const halt = decision.selected ? await latchRisk(decision.selected) : await getAccountHalt(db);
  // Independent floors and verified tagged breaches still apply during reconciliation.
  if (unresolved) return { halt, risk: { ...unavailable, baselineEquity: null, warn: true, historyUnresolved: true as const } };
  return { halt,risk:{ basis,status:"verified" as const,observedAt,liquidationEquity:equity,currentEquity,
    baselineEquity:baseline,peakEquity:decision.peakEquity,cumulativeLoss:decision.guard.cumulativeLoss,
    remainingLossCapacity:decision.guard.remainingLossCapacity,drawdownPercent:decision.drawdownPercent,
    warn:decision.drawdownPercent >= warningThreshold,
    blockNew:decision.drawdownPercent >= noNewThreshold,noNewThreshold,
    stopLossEquity:policy.stopLossEquity,maxLossUsdt:policy.maxLossUsdt } };
}

export type LiveAccountRisk = Awaited<ReturnType<typeof inspectAndApplyAccountSafety>>["risk"];

/** Only verified drawdown breaches should cancel already-admitted resting orders as drawdown blocks. */
export function isVerifiedAccountDrawdownBlocked(
  risk: LiveAccountRisk | null | undefined,
): boolean {
  return risk?.status === "verified" && risk.blockNew === true;
}

export function isFreshVerifiedLiveAccountRisk(
  risk: LiveAccountRisk | null | undefined,
  nowMs: number,
  maxAgeMs = 15_000,
): risk is Extract<LiveAccountRisk, { status: "verified" }> {
  if (!risk || risk.status !== "verified") return false;
  const observedAtMs = Date.parse(risk.observedAt);
  if (!Number.isFinite(observedAtMs)) return false;
  const ageMs = nowMs - observedAtMs;
  return ageMs >= -5_000 && ageMs <= maxAgeMs;
}

// Exchange available already reflects frozen order margin. Keep local crypto
// reservations in their own budget so an acknowledged order isn't charged twice.
export async function combinedMarginRejection(equity: number, available: number, margin: number, db?: Pick<Client, "execute">) {
  if (![equity, available, margin].every(Number.isFinite) || equity <= 0 || margin <= 0 || available < margin)
    return "账户可用保证金不足或不可核验";
  let cap: number;
  try { cap = await readCombinedMarginLimit(db); }
  catch { return "全账户联合保证金上限不可核验，禁止新增敞口"; }
  const projected = (Math.max(0, equity - available) + margin) / equity;
  if (projected > cap + 1e-9)
    return `全账户跨资产联合保证金占用将达 ${(projected * 100).toFixed(1)}%，超过上限 ${(cap * 100).toFixed(0)}%，禁止继续新增敞口`;
}

// Rejection of an unusable trading balance must still preserve verified floor evidence.
export async function readEntryEvidence<T>(db: Client, read: () => Promise<T>): Promise<T> {
  const expected = executionIdentity().id;
  try {
    const value = await read();
    if (executionIdentity().id !== expected) throw new OrderNotSubmittedError("账户读取期间执行环境已变化");
    return value;
  }
  catch (error) {
    if ((error instanceof CryptoRiskReadError || error instanceof UnavailableMarginError) && error.evidence && await checkExecutionOwner(db, expected))
      await inspectAndApplyAccountSafety(db, error.evidence);
    throw error;
  }
}

/** Finish the account check even when another parallel read fails first. */
export async function withEntryAccount<A, R>(account: Promise<A>, otherReads: () => Promise<R>): Promise<[A, R]> {
  try { return await Promise.all([account, otherReads()]); }
  catch (error) {
    await account;
    throw error;
  }
}

/** Check the actual snapshot before sizing, including paths that never reach submission. */
export async function inspectEntryAccount<T extends CryptoRiskAccount>(db: Client, read: () => Promise<T>) {
  const snapshot = await readEntryEvidence(db, () => readCryptoRiskAccount(read));
  const safety = await inspectAndApplyAccountSafety(db, snapshot.account);
  return { ...snapshot, ...safety };
}

/** Read current account evidence at the adapter's risk-increasing send boundary. */
export async function assertAccountRiskIncreaseAllowed<T extends AccountSafetyInput>(db: Client, readAccount: () => Promise<T>, margin?: number): Promise<T> {
  const expected = executionIdentity().id;
  const requireOwner = async () => {
    if (!await checkExecutionOwner(db, expected)) throw new OrderNotSubmittedError("执行库绑定丢失，禁止增加风险");
  };
  const assertAdmissionOpen = async () => {
    const mode = await getRuntimeStringUncached("OPERATION_SAFETY_MODE", process.env.OPERATION_SAFETY_MODE || "normal", db);
    if (mode !== "normal") throw new OrderNotSubmittedError("当前账户模式不允许增加风险");
    const conflict = await duplicateOpenOrder(db);
    if (conflict) throw new OrderNotSubmittedError(`${conflict} 开仓成交重复，暂停新增风险，等待对账`);
    const halt = await getAccountHalt(db);
    if (halt) throw new OrderNotSubmittedError(`账户已熔断: ${halt.reason}`);
  };
  // Only initial admission may bind an empty database. Never rebind after I/O.
  await bindExecutionOwner(db, expected);
  await assertAdmissionOpen();
  const snapshot = await readEntryEvidence(db, readAccount);
  await requireOwner();
  const { risk, halt } = await inspectAndApplyAccountSafety(db, snapshot);
  if (halt) throw new OrderNotSubmittedError(`账户已熔断: ${halt.reason}`);
  if ("historyUnresolved" in risk) throw new OrderNotSubmittedError("请核对账户历史所属交易所、网络和账户，禁止增加风险");
  if (risk.blockNew) throw new OrderNotSubmittedError(risk.status === "unavailable"
    ? "提交前账户风控证据不可用，禁止增加风险"
    : "提交前账户回撤超过准入阈值，禁止增加风险");
  if (margin !== undefined) {
    let available: number;
    try { available = exchangeDecimal(snapshot.available, "可用保证金"); }
    catch { throw new OrderNotSubmittedError("账户可用保证金不足或不可核验"); }
    const rejection = await combinedMarginRejection(risk.liquidationEquity ?? NaN, available, margin, db);
    if (rejection) throw new OrderNotSubmittedError(rejection);
  }
  await assertAdmissionOpen();
  await requireOwner();
  return snapshot;
}

export async function checkAccountSafety(db: Client, account: AccountSafetyInput): Promise<AccountHalt | null> {
  const { risk,halt } = await inspectAndApplyAccountSafety(db,account);
  // Recovery compares the returned halt with its original value. Unknown equity cannot certify a pause as safe to clear.
  if (!halt?.closeRequired && "historyUnresolved" in risk) throw new Error("请核对账户历史所属交易所、网络和账户，禁止增加风险");
  if (!halt?.closeRequired && risk.status === "unavailable") throw new Error("USDT 风控证据未通过核验，禁止增加风险");
  return halt;
}
