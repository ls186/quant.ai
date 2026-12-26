import { readAccountHistoryStats } from "../database/accountHistorySeed";
import type { Client } from "@libsql/client";
import type { IExchangeClient } from "./exchangeClient";
import { ACCOUNT_HALT_KEY, checkAccountSafety, getAccountHalt, type AccountHalt } from "./accountSafety";
import { NATIVE_PROTECTION_FAILURE_KEY, NativeProtectionError, recordNativeProtectionFailure } from "./nativeProtectionFailure";
import { getRequiredNativeStopPrice } from "./nativeProtection";
import { nativeProtectionPrefix, pendingNativeProtections } from "./nativeProtectionJournal";
import { nativeTakeProfitPrefix } from "./nativeTakeProfit";
import { protectiveStopMatches, type ProtectiveStopDetails } from "./protectiveStopDetails";
import { pendingQuantOrders } from "../quant/orderJournal";
import { pendingPositionCycleOrders } from "../scanner/utils/pendingPositionCycleOrders";
import { quantEnvironment } from "../quant/environment";
import { captureTradeExecutionState } from "../utils/tradeExecutionLock";
import { validateExchangePositions } from "../utils/positionStateUtils";
import { assertRecoveryBinding, canRecoverOperationalHalt, isReconciledHaltRecoveryEnabled, operationalRecoveryProof } from "./operationalHaltPolicy";
import { readTokenizedStockExecutionOwnership } from "./tokenizedStockOrderOwnership";
import { reconciliationRead } from "./exchangeReadFailure";

type Reader = Pick<Client, "execute">;
type RequiredStop = { contract: string; side: "long" | "short"; price: number; id: string };
export type ProtectedRecoveryClient = Pick<IExchangeClient, "getPositions" | "getFuturesAccount"> &
  Partial<Pick<IExchangeClient, "getPendingOrderRisk" | "getProtectiveStop" | "getContractInfo" | "amendProtectiveStop" | "getExecutionFills">>;

export const PROTECTED_HALT_RECOVERY_PHRASE = "保留已保护持仓解除熔断";

export interface ProtectedHaltRecoveryPreviewPosition {
  symbol: string;
  contract: string;
  side: "long" | "short";
  quantity: number;
  entryPrice: number;
  leverage: number;
  stopLoss: number | null;
  nativeStop: { id: string; price: number | null } | null;
}

export interface ProtectedHaltRecoveryPreview {
  environmentId: string;
  logicalPositions: number;
  positions: ProtectedHaltRecoveryPreviewPosition[];
  allLocallyProtected: boolean;
}

export interface ProtectedManualRecoveryResult {
  positions: number;
  logicalPositions: number;
  conditionalOrders: number;
  protection: RequiredStop[];
}

export async function readProtectedHaltRecoveryPreview(db: Reader): Promise<ProtectedHaltRecoveryPreview> {
  const environment = quantEnvironment();
  const posRows = (await db.execute(
    `SELECT exchange, symbol, side, quantity, entry_price, leverage, stop_loss
     FROM positions WHERE ABS(CAST(quantity AS REAL)) > 0 ORDER BY symbol, side, position_uid`,
  )).rows;
  const stopRows = (await db.execute(
    "SELECT key, value FROM system_config WHERE key LIKE 'safety:native_stop:%'",
  )).rows;
  const stopMap = new Map<string, any>();
  for (const row of stopRows) {
    try {
      stopMap.set(String(row.key), JSON.parse(String(row.value)));
    } catch {
      stopMap.set(String(row.key), null);
    }
  }
  const grouped = new Map<string, {
    symbol: string;
    contract: string;
    side: "long" | "short";
    quantity: number;
    notional: number;
    leverage: number;
    stopLoss: number | null;
    valid: boolean;
  }>();
  for (const row of posRows) {
    const symbol = String(row.symbol || "").trim().toUpperCase();
    const side = row.side === "long" || row.side === "short" ? row.side : null;
    const quantity = Number(row.quantity);
    const entryPrice = Number(row.entry_price);
    const leverage = Number(row.leverage);
    const stopLoss = Number(row.stop_loss);
    if (!symbol || !side || !Number.isFinite(quantity) || quantity <= 0) continue;
    const contract = `${symbol}_USDT`;
    const key = `${contract}:${side}`;
    const existing = grouped.get(key);
    const rowValid = row.exchange === environment.exchange &&
      Number.isFinite(entryPrice) && entryPrice > 0 &&
      Number.isFinite(leverage) && leverage > 0;
    if (!existing) {
      grouped.set(key, {
        symbol,
        contract,
        side,
        quantity,
        notional: rowValid ? quantity * entryPrice : 0,
        leverage: rowValid ? leverage : 0,
        stopLoss: Number.isFinite(stopLoss) && stopLoss > 0 ? stopLoss : null,
        valid: rowValid,
      });
    } else {
      existing.quantity += quantity;
      if (rowValid) existing.notional += quantity * entryPrice;
      if (!rowValid || !closeEnough(existing.leverage, leverage)) existing.valid = false;
      if (Number.isFinite(stopLoss) && stopLoss > 0) {
        if (existing.stopLoss === null) existing.stopLoss = stopLoss;
        else existing.stopLoss = side === "long" ? Math.max(existing.stopLoss, stopLoss) : Math.min(existing.stopLoss, stopLoss);
      }
    }
  }
  const positions: ProtectedHaltRecoveryPreviewPosition[] = [];
  for (const [key, item] of grouped.entries()) {
    const state = stopMap.get(`${nativeProtectionPrefix}${key}`);
    const hasConfirmedStop = item.valid &&
      state &&
      state.environment === environment.id &&
      state.contract === item.contract &&
      state.side === item.side &&
      typeof state.id === "string" &&
      Boolean(state.id) &&
      !state.pending &&
      !state.cleanupPending &&
      !(Array.isArray(state.retiredIds) && state.retiredIds.length > 0);
    const stopPrice = hasConfirmedStop && Number.isFinite(Number(state.price)) && Number(state.price) > 0
      ? Number(state.price)
      : null;
    positions.push({
      symbol: item.symbol,
      contract: item.contract,
      side: item.side,
      quantity: item.quantity,
      entryPrice: item.quantity > 0 && item.notional > 0 ? item.notional / item.quantity : 0,
      leverage: item.leverage,
      stopLoss: item.stopLoss,
      nativeStop: hasConfirmedStop ? { id: state.id, price: stopPrice } : null,
    });
  }
  const tokenized = await readTokenizedStockExecutionOwnership(db, environment.id);
  const equityGroups = new Map<string, typeof tokenized.positions>();
  for (const pos of tokenized.positions) {
    const key = `${pos.contract}:${pos.side}`;
    equityGroups.set(key, [...(equityGroups.get(key) || []), pos]);
  }
  for (const group of equityGroups.values()) {
    const first = group[0];
    const quantity = group.reduce((sum, p) => sum + p.quantity, 0);
    const valid = group.every((p) => typeof p.entryPrice === "number" && p.entryPrice > 0 && typeof p.leverage === "number" && p.leverage > 0 && closeEnough(p.leverage, first.leverage!));
    const entryPrice = valid && quantity > 0 ? group.reduce((sum, p) => sum + p.quantity * p.entryPrice!, 0) / quantity : 0;
    const stopIds = [...new Set(group.map((p) => p.nativeStopOrderId).filter((id): id is string => Boolean(id)))];
    const stopPrices = group.map((p) => p.stopLoss).filter((v): v is number => typeof v === "number" && Number.isFinite(v) && v > 0);
    const requiredStopPrice = stopPrices.length === group.length
      ? (first.side === "long" ? Math.max(...stopPrices) : Math.min(...stopPrices))
      : null;
    const hasConfirmedStop = valid && stopIds.length === 1 && requiredStopPrice !== null;
    positions.push({
      symbol: first.symbol,
      contract: first.contract,
      side: first.side,
      quantity,
      entryPrice,
      leverage: valid ? first.leverage! : 0,
      stopLoss: requiredStopPrice,
      nativeStop: hasConfirmedStop ? { id: stopIds[0], price: requiredStopPrice } : null,
    });
  }
  return {
    environmentId: environment.id,
    logicalPositions: posRows.length + tokenized.positions.length,
    positions,
    allLocallyProtected:
      positions.length > 0 &&
      !tokenized.legacyUnattributed &&
      tokenized.pending.length === 0 &&
      positions.every(item => item.nativeStop !== null),
  };
}

export function isTransientReadHalt(halt: AccountHalt, failure: any): boolean {
  return halt.reason === "native_stop_verification_failed" && !halt.closeRequired &&
    failure?.haltTriggeredAt === (halt.initialTriggeredAt ?? halt.triggeredAt) &&
    failure.kind === "exchange_read_unavailable" && ["get_positions", "sync_position", "cleanup_stop"].includes(failure.stage) && !failure.autoRecoveryBlocked;
}

function positive(value: unknown): number {
  if (!["number", "string"].includes(typeof value) || !String(value).trim() || !Number.isFinite(Number(value)) || Number(value) <= 0)
    throw new Error("带仓恢复的持仓数量、入场价或杠杆无效");
  return Number(value);
}
function closeEnough(a: number, b: number, tolerance = 1e-8): boolean {
  return Math.abs(a - b) <= Math.max(Math.abs(a), Math.abs(b)) * tolerance;
}
function remoteSnapshot(rows: unknown) {
  validateExchangePositions(rows);
  const seen = new Set<string>();
  return rows.filter(row => Number(row.size) !== 0).map(row => {
    const contract = String(row.contract || "");
    const sideValue = String(row.positionSide || row.posSide || "").toLowerCase();
    if (!/^[A-Z0-9]+_USDT$/.test(contract) || !["", "both", "long", "short"].includes(sideValue) || (sideValue === "long" && Number(row.size) < 0))
      throw new Error("带仓恢复的交易所合约或方向无效");
    const side = sideValue === "short" || Number(row.size) < 0 ? "short" as const : "long" as const;
    const key = `${contract}:${side}`;
    if (seen.has(key)) throw new Error("交易所同方向持仓重复，不能自动恢复");
    seen.add(key);
    return { key, contract, side, size: positive(Math.abs(Number(row.size))), entryPrice: positive(row.entryPrice), leverage: positive(row.leverage) };
  }).sort((a, b) => a.key.localeCompare(b.key));
}
async function assertNoPending(db: Reader) {
  if ((await pendingQuantOrders(db)).length || (await pendingPositionCycleOrders(db)).length || (await pendingNativeProtections(db)).length)
    throw new Error("仍有待核对委托，不能带仓自动恢复");
  const env = quantEnvironment().id;
  const tables = new Set((await db.execute("SELECT name FROM sqlite_master WHERE type='table'")).rows.map(row => String(row.name)));
  if (tables.has("quant_exit_requests") && (await db.execute("SELECT 1 FROM quant_exit_requests e JOIN positions p ON p.position_uid=e.position_uid WHERE ABS(CAST(p.quantity AS REAL))>0 LIMIT 1")).rows.length)
    throw new Error("仍有未完成全平请求，不能带仓自动恢复");
  if (tables.has("account_risk_reservations") &&
      (await db.execute({ sql: "SELECT 1 FROM account_risk_reservations WHERE environment=? AND status NOT IN ('released','settled') LIMIT 1", args: [env] })).rows.length)
    throw new Error("仍有待核对组合风险预留，不能带仓自动恢复");
  if (tables.has("ai_portfolio_actions") &&
      (await db.execute("SELECT 1 FROM ai_portfolio_actions WHERE status IN ('submitting','check_required') LIMIT 1")).rows.length)
    throw new Error("仍有待核对组合执行动作，不能带仓自动恢复");
  if (tables.has("llm_resting_orders") &&
      (await db.execute({ sql: "SELECT 1 FROM llm_resting_orders WHERE environment=? AND status IN ('preparing','uncertain') LIMIT 1", args: [env] })).rows.length)
    throw new Error("仍有待核对被动限价挂单，不能带仓自动恢复");
  if (tables.has("position_action_intents") &&
      (await db.execute("SELECT 1 FROM position_action_intents WHERE status NOT IN ('committed','failed') LIMIT 1")).rows.length)
    throw new Error("仍有未完成持仓执行意图，不能带仓自动恢复");
  if (tables.has("tokenized_stock_resting_orders") &&
      (await db.execute({ sql: "SELECT 1 FROM tokenized_stock_resting_orders WHERE environment=? AND status IN ('preparing','uncertain') LIMIT 1", args: [env] })).rows.length)
    throw new Error("仍有待核对美股限价挂单，不能带仓自动恢复");
}

type RemotePosition = ReturnType<typeof remoteSnapshot>[number];

/**
 * Strictly verify all open US equity perp positions owned by tokenized_stock_contract_positions:
 * - No pending/unattributed equity orders may exist.
 * - Every open equity position must match the live exchange position (size, entryPrice, leverage)
 *   and possess a live native stop order ID that will be verified via client.getProtectiveStop.
 * - Verified equity positions are removed from the crypto-table comparison while their native SL/TP
 *   orders are registered into expected/expectedTp for strict exchange order verification.
 */
async function reconcileProtectedEquityPositions(
  db: Reader,
  environmentId: string,
  allRemote: RemotePosition[],
  expected: Map<string, RequiredStop>,
  expectedTp: Set<string>,
  suffix: string,
) {
  const tokenized = await readTokenizedStockExecutionOwnership(db, environmentId);
  if (tokenized.pending.length || tokenized.legacyUnattributed) {
    throw new Error(`美股代币合约仍有待核对委托或未归属仓位，${suffix}`);
  }
  if (!tokenized.positions.length) {
    return { tokenized, cryptoRemote: allRemote, equityCount: 0 };
  }
  const remoteByKey = new Map(allRemote.map((p) => [p.key, p]));
  const equityGroups = new Map<string, typeof tokenized.positions>();
  for (const pos of tokenized.positions) {
    const key = `${pos.contract}:${pos.side}`;
    equityGroups.set(key, [...(equityGroups.get(key) || []), pos]);
  }
  const matchedEquityKeys = new Set<string>();
  for (const [key, group] of equityGroups.entries()) {
    const remotePos = remoteByKey.get(key);
    if (!remotePos) {
      throw new Error(`美股代币合约本地与交易所持仓不一致 (${key})，${suffix}`);
    }
    const quantity = group.reduce((sum, p) => sum + p.quantity, 0);
    if (group.some((p) => !p.entryPrice || !p.leverage)) {
      throw new Error(`美股代币合约持仓入场价或杠杆无效 (${key})，${suffix}`);
    }
    const entryPrice = group.reduce((sum, p) => sum + p.quantity * p.entryPrice!, 0) / quantity;
    if (
      !closeEnough(quantity, remotePos.size) ||
      !closeEnough(entryPrice, remotePos.entryPrice, 1e-6) ||
      group.some((p) => !closeEnough(p.leverage!, remotePos.leverage))
    ) {
      throw new Error(`美股代币合约持仓数量、入场价或杠杆与交易所不一致 (${key})，${suffix}`);
    }
    const stopIds = [...new Set(group.map((p) => p.nativeStopOrderId).filter((id): id is string => Boolean(id)))];
    const stopPrices = group.map((p) => p.stopLoss).filter((v): v is number => typeof v === "number" && Number.isFinite(v) && v > 0);
    if (stopIds.length !== 1 || stopPrices.length !== group.length) {
      throw new Error(`美股代币合约持仓缺少已确认的原生止损保护 (${key})，${suffix}`);
    }
    const requiredStopPrice = remotePos.side === "long" ? Math.max(...stopPrices) : Math.min(...stopPrices);
    const stopKey = `${remotePos.contract}:${stopIds[0]}`;
    if (expected.has(stopKey)) {
      throw new Error(`多个持仓共用了同一原生止损编号 (${stopKey})，${suffix}`);
    }
    expected.set(stopKey, {
      contract: remotePos.contract,
      side: remotePos.side,
      price: requiredStopPrice,
      id: stopIds[0],
    });
    for (const p of group) {
      if (p.nativeTpOrderId) {
        expectedTp.add(`${remotePos.contract}:${p.nativeTpOrderId}`);
      }
    }
    matchedEquityKeys.add(key);
  }
  const cryptoRemote = allRemote.filter((p) => !matchedEquityKeys.has(p.key));
  return { tokenized, cryptoRemote, equityCount: matchedEquityKeys.size };
}
async function localSnapshot(db: Reader) {
  const positions = (await db.execute(`SELECT position_uid,exchange,symbol,side,quantity,entry_order_id,entry_price,leverage,
    risk_profile,intent_note,opened_strategy,stop_loss,profit_target FROM positions WHERE ABS(CAST(quantity AS REAL))>0 ORDER BY position_uid`)).rows;
  const rawConfig = (await db.execute(`SELECT key,value FROM system_config WHERE key LIKE 'safety:native_stop:%'
    OR key LIKE 'safety:native_tp:%'
    OR key IN ('account_stop_loss_usdt','account_take_profit_usdt','account_max_loss_usdt',
      'runtime:ACCOUNT_DRAWDOWN_FORCE_CLOSE_PERCENT','runtime:AUTO_RECOVER_RECONCILED_HALT','quant:execution_environment') ORDER BY key`)).rows;
  const config = rawConfig.map((row) => {
    const key = String(row.key || "");
    if (!key.startsWith(nativeTakeProfitPrefix)) return row;
    try {
      const parsed = JSON.parse(String(row.value || "{}"));
      if (parsed && typeof parsed === "object") {
        const { updatedAt: _ignore, ...semantic } = parsed as Record<string, unknown>;
        return { key, value: JSON.stringify(semantic) };
      }
    } catch {}
    return row;
  });
  const table = await db.execute("SELECT name FROM sqlite_master WHERE type='table' AND name='position_cycle_candidates'");
  const candidates = table.rows.length ? (await db.execute(`SELECT * FROM position_cycle_candidates
    WHERE linked_position_uid IN (SELECT position_uid FROM positions WHERE ABS(CAST(quantity AS REAL))>0)
      OR (status IN ('created','promoted_to_llm') AND claim_token IS NOT NULL) ORDER BY id`)).rows : [];
  const history = await readAccountHistoryStats(db, quantEnvironment());
  return { positions, config, candidates, history };
}
function environmentSnapshot() {
  return JSON.stringify([quantEnvironment(), ...["EXTREME_STOP_LOSS_PERCENT", "ACCOUNT_STOP_LOSS_USDT", "ACCOUNT_MAX_LOSS_USDT",
    "ACCOUNT_TAKE_PROFIT_USDT", "ACCOUNT_DRAWDOWN_FORCE_CLOSE_PERCENT", "AUTO_RECOVER_TRANSIENT_READ_HALT", "AUTO_RECOVER_RECONCILED_HALT"].map(key => process.env[key])]);
}

/** Only verified native protection orders may remain. No exchange writes, no invented reconciliation. */
export async function recoverProtectedReadHalt(db: Client, client: ProtectedRecoveryClient,
  halt: AccountHalt, failureValue: string | undefined, now = Date.now(), operational = false): Promise<void> {
  const eligible = operational ? canRecoverOperationalHalt(halt) && await isReconciledHaltRecoveryEnabled(db)
    : isTransientReadHalt(halt, failureValue === undefined ? null : JSON.parse(failureValue)) && process.env.AUTO_RECOVER_TRANSIENT_READ_HALT !== "false";
  if (!eligible || !Number.isFinite(Date.parse(halt.triggeredAt)) || now - Date.parse(halt.triggeredAt) < 60_000)
    throw new Error("当前熔断不满足带仓自动恢复条件");
  if (!client.getPendingOrderRisk || !client.getProtectiveStop || !client.getContractInfo)
    throw new Error("交易所缺少完整挂单或止损核验能力，不能带仓自动恢复");
  const started = Date.now(), environment = quantEnvironment(), environmentBefore = environmentSnapshot();
  const execution = captureTradeExecutionState();
  if (execution.busySymbols.size) throw new Error("交易执行中，等待下一轮自动恢复核验");
  await assertNoPending(db);
  if (!operational) await assertRecoveryBinding(db);
  const accountingBefore = operational ? await operationalRecoveryProof(db,halt,client) : undefined;
  const before = await localSnapshot(db);
  const allRemotePositions = remoteSnapshot(await client.getPositions(2, { forceRefresh: true }));
  if (!allRemotePositions.length && !operational) throw new Error("持仓已变化，等待下一轮空仓恢复核验");
  const expected = new Map<string, RequiredStop>();
  const expectedTp = new Set<string>();
  const { tokenized: tokenizedBefore, cryptoRemote: positions, equityCount } = await reconcileProtectedEquityPositions(
    db,
    environment.id,
    allRemotePositions,
    expected,
    expectedTp,
    "不能自动恢复",
  );
  const locals = new Map<string, Array<Record<string, any>>>();
  for (const row of before.positions) {
    if (!row.position_uid || row.exchange !== environment.exchange || !["long", "short"].includes(String(row.side)) || !/^[A-Z0-9]+$/.test(String(row.symbol)))
      throw new Error("本地持仓账户、方向或身份不完整，不能带仓自动恢复");
    positive(row.quantity); positive(row.entry_price); positive(row.leverage);
    const key = `${row.symbol}_USDT:${row.side}`;
    locals.set(key, [...(locals.get(key) || []), row]);
  }
  if (locals.size !== positions.length) throw new Error("本地与交易所持仓不一致，不能自动恢复");
  for (const position of positions) {
    const rows = locals.get(position.key);
    if (!rows?.length) throw new Error("交易所存在未入账持仓，不能自动恢复");
    const quantity = rows.reduce((sum, row) => sum + Number(row.quantity), 0);
    const entryPrice = rows.reduce((sum, row) => sum + Number(row.quantity) * Number(row.entry_price), 0) / quantity;
    if (!closeEnough(quantity, position.size) || !closeEnough(entryPrice, position.entryPrice, 1e-6) || rows.some(row => !closeEnough(Number(row.leverage), position.leverage)))
      throw new Error("本地与交易所持仓数量、入场价或杠杆不一致，不能自动恢复");
    const raw = before.config.find(row => row.key === `${nativeProtectionPrefix}${position.key}`)?.value;
    const state = raw ? JSON.parse(String(raw)) : null;
    if (!state || state.environment !== environment.id || state.contract !== position.contract || state.side !== position.side ||
        typeof state.id !== "string" || !state.id || state.pending || state.cleanupPending || state.retiredIds?.length)
      throw new Error("持仓缺少已确认的原生保护归属，不能自动恢复");
    const price = await getRequiredNativeStopPrice(
      db,
      {
        getContractInfo: client.getContractInfo.bind(client),
        ...(client.amendProtectiveStop ? { amendProtectiveStop: client.amendProtectiveStop.bind(client) } : {}),
      },
      position,
      position.side,
      rows,
      { hasExistingTrackedStop: typeof client.amendProtectiveStop !== "function" },
    );
    if (expected.has(`${position.contract}:${state.id}`)) throw new Error("多个持仓方向共用了同一原生止损编号，不能自动恢复");
    expected.set(`${position.contract}:${state.id}`, { contract: position.contract, side: position.side, price, id: state.id });
    const rawTp = before.config.find(row => row.key === `${nativeTakeProfitPrefix}${position.key}`)?.value;
    if (rawTp) {
      try {
        const tpState = JSON.parse(String(rawTp));
        if (tpState && tpState.environment === environment.id && tpState.contract === position.contract && tpState.side === position.side &&
            typeof tpState.id === "string" && tpState.id) {
          expectedTp.add(`${position.contract}:${tpState.id}`);
        }
      } catch {}
    }
  }
  const readOrders = async () => {
    const orders = await client.getPendingOrderRisk!();
    if (!Array.isArray(orders) || orders.length < expected.size || orders.length > expected.size + expectedTp.size) {
      throw new Error("存在额外挂单或缺少原生止损挂单，不能自动恢复");
    }
    const seen = new Set<string>();
    const seenStops = new Set<string>();
    for (const order of orders) {
      const contract = String(order?.contract || "").replace(/-USDT-SWAP$/, "_USDT").replace(/^([A-Z0-9]+)USDT$/, "$1_USDT");
      const key = `${contract}:${order?.id}`;
      const isExpectedStop = expected.has(key);
      const isExpectedTp = expectedTp.has(key);
      const validKind = isExpectedStop
        ? order?.kind === "conditional"
        : isExpectedTp
          ? order?.kind === "conditional" || order?.kind === "trigger"
          : false;
      if (!validKind || order.reduceOnly !== true || typeof order.id !== "string" || seen.has(key))
        throw new Error("存在非原生保护挂单或重复挂单，不能自动恢复");
      seen.add(key);
      if (isExpectedStop) seenStops.add(key);
    }
    if (seenStops.size !== expected.size) throw new Error("存在额外挂单或缺少原生止损挂单，不能自动恢复");
  };
  await readOrders();
  const verified: Array<{ stop: ProtectiveStopDetails; expected: RequiredStop }> = [];
  for (const requirement of expected.values()) {
    try {
      const stop = await client.getProtectiveStop(requirement.contract, requirement.id);
      if (stop?.id !== requirement.id || !protectiveStopMatches(stop, requirement)) throw new Error("原生止损覆盖核验失败，不能带仓自动恢复");
      verified.push({ stop: stop!, expected: requirement });
    } catch (error) {
      await recordNativeProtectionFailure(db, new NativeProtectionError("recovery_protection", requirement.contract, error));
      throw error;
    }
  }
  await readOrders();
  if (JSON.stringify(await checkAccountSafety(db, await client.getFuturesAccount())) !== JSON.stringify(halt))
    throw new Error("账户风险已变化，保留熔断");
  if (JSON.stringify(remoteSnapshot(await client.getPositions(2, { forceRefresh: true }))) !== JSON.stringify(allRemotePositions))
    throw new Error("核验期间交易所持仓发生变化，保留熔断");
  if (Date.now() - started > 60_000) throw new Error("账户熔断恢复核验超过 60 秒，保留熔断");
  const tx = await db.transaction("write");
  try {
    await assertNoPending(tx);
    if (!operational) await assertRecoveryBinding(tx);
    if (operational && !await isReconciledHaltRecoveryEnabled(tx))
      throw new Error("技术性熔断自动恢复已关闭，保留熔断");
    if (operational && await operationalRecoveryProof(tx,halt) !== accountingBefore)
      throw new Error("恢复核验期间成交账本发生变化，保留熔断");
    if (JSON.stringify(await readTokenizedStockExecutionOwnership(tx, environment.id)) !== JSON.stringify(tokenizedBefore))
      throw new Error("核验期间美股代币合约状态发生变化，保留熔断");
    if (JSON.stringify(await localSnapshot(tx)) !== JSON.stringify(before) || environmentSnapshot() !== environmentBefore ||
        captureTradeExecutionState().revision !== execution.revision ||
        verified.some(item => !protectiveStopMatches(item.stop, item.expected)))
      throw new Error("核验期间本地持仓、保护配置或执行状态发生变化，保留熔断");
    if (Date.now() - started > 60_000) throw new Error("账户熔断恢复核验超过 60 秒，保留熔断");
    const failureGuard = failureValue === undefined ? "NOT EXISTS(SELECT 1 FROM system_config WHERE key=?)"
      : "EXISTS(SELECT 1 FROM system_config WHERE key=? AND value=?)";
    const result = await tx.execute({ sql: `DELETE FROM system_config WHERE key=? AND value=? AND ${failureGuard}`,
      args: [ACCOUNT_HALT_KEY, JSON.stringify(halt), NATIVE_PROTECTION_FAILURE_KEY, ...(failureValue===undefined?[]:[failureValue])] });
    if (result.rowsAffected !== 1) throw new Error("核验期间熔断或故障版本发生变化，未解除");
    await tx.execute({ sql: "INSERT INTO system_config(key,value,updated_at) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at",
      args: ["safety:last_account_halt_reset", JSON.stringify({ previousHalt: halt, reconciledAt: new Date().toISOString(),
        mode: operational ? "automatic_reconciled" : "automatic_transient_read", recoveryBasis: allRemotePositions.length ? "protected_positions" : "flat_account", environment: environment.id,
        positions: allRemotePositions.length, logicalPositions: before.positions.length + equityCount, regularOrders: 0, conditionalOrders: expected.size,
        protection: [...expected.values()] }), new Date().toISOString()] });
    await tx.commit();
  } catch (error) { await tx.rollback(); throw error; }
  finally { tx.close(); }
}

/** Manual audited recovery that keeps verified natively-protected open positions without writing to the exchange. */
export async function clearProtectedAccountHaltAfterManualReconciliation(
  db: Client,
  client: ProtectedRecoveryClient,
  expectedHalt?: AccountHalt,
): Promise<ProtectedManualRecoveryResult> {
  const originalHalt = await getAccountHalt(db);
  if (!originalHalt) {
    if (expectedHalt) throw new Error("账户熔断已变化，请刷新后重试");
    return { positions: 0, logicalPositions: 0, conditionalOrders: 0, protection: [] };
  }
  if (originalHalt.ownershipUnverified) throw new Error("熔断归属未核实，禁止解除");
  if (expectedHalt && JSON.stringify(originalHalt) !== JSON.stringify(expectedHalt)) {
    throw new Error("账户熔断已变化，请刷新后重试");
  }
  if (originalHalt.closeRequired || originalHalt.reason === "legacy_halt_manual_review") {
    throw new Error("当前熔断要求先平仓，不支持带仓解除");
  }
  if (!client.getPendingOrderRisk || !client.getProtectiveStop || !client.getContractInfo) {
    throw new Error("交易所缺少完整挂单或止损核验能力，不能带仓解除熔断");
  }
  const started = Date.now(), environment = quantEnvironment(), environmentBefore = environmentSnapshot();
  const execution = captureTradeExecutionState();
  if (execution.busySymbols.size) throw new Error("当前有交易正在执行，请稍后重试");
  const failureRow = (await db.execute({ sql: "SELECT value FROM system_config WHERE key=?", args: [NATIVE_PROTECTION_FAILURE_KEY] })).rows[0];
  const failureValue = failureRow ? String(failureRow.value) : undefined;
  await assertNoPending(db);
  const before = await localSnapshot(db);
  const allRemotePositions = remoteSnapshot(await reconciliationRead("positions", () => client.getPositions(2, { forceRefresh: true })));
  if (!allRemotePositions.length) {
    throw new Error("当前已无交易所持仓，请取消勾选带仓选项后按常规空仓核验解除");
  }
  const expected = new Map<string, RequiredStop>();
  const expectedTp = new Set<string>();
  const { tokenized: tokenizedBefore, cryptoRemote: positions, equityCount } = await reconcileProtectedEquityPositions(
    db,
    environment.id,
    allRemotePositions,
    expected,
    expectedTp,
    "不能带仓解除熔断",
  );
  const locals = new Map<string, Array<Record<string, any>>>();
  for (const row of before.positions) {
    if (!row.position_uid || row.exchange !== environment.exchange || !["long", "short"].includes(String(row.side)) || !/^[A-Z0-9]+$/.test(String(row.symbol))) {
      throw new Error("本地持仓账户、方向或身份不完整，不能带仓解除熔断");
    }
    positive(row.quantity); positive(row.entry_price); positive(row.leverage);
    const key = `${row.symbol}_USDT:${row.side}`;
    locals.set(key, [...(locals.get(key) || []), row]);
  }
  if (locals.size !== positions.length) throw new Error("本地与交易所持仓不一致，不能带仓解除熔断");
  for (const position of positions) {
    const rows = locals.get(position.key);
    if (!rows?.length) throw new Error("交易所存在未入账持仓，不能带仓解除熔断");
    const quantity = rows.reduce((sum, row) => sum + Number(row.quantity), 0);
    const entryPrice = rows.reduce((sum, row) => sum + Number(row.quantity) * Number(row.entry_price), 0) / quantity;
    if (!closeEnough(quantity, position.size) || !closeEnough(entryPrice, position.entryPrice, 1e-6) || rows.some(row => !closeEnough(Number(row.leverage), position.leverage))) {
      throw new Error("本地与交易所持仓数量、入场价或杠杆不一致，不能带仓解除熔断");
    }
    const raw = before.config.find(row => row.key === `${nativeProtectionPrefix}${position.key}`)?.value;
    const state = raw ? JSON.parse(String(raw)) : null;
    if (!state || state.environment !== environment.id || state.contract !== position.contract || state.side !== position.side ||
        typeof state.id !== "string" || !state.id || state.pending || state.cleanupPending || state.retiredIds?.length) {
      throw new Error("持仓缺少已确认的原生保护归属，不能带仓解除熔断");
    }
    const price = await getRequiredNativeStopPrice(
      db,
      {
        getContractInfo: client.getContractInfo.bind(client),
        ...(client.amendProtectiveStop ? { amendProtectiveStop: client.amendProtectiveStop.bind(client) } : {}),
      },
      position,
      position.side,
      rows,
      { hasExistingTrackedStop: typeof client.amendProtectiveStop !== "function" },
    );
    if (expected.has(`${position.contract}:${state.id}`)) throw new Error("多个持仓方向共用了同一原生止损编号，不能带仓解除熔断");
    expected.set(`${position.contract}:${state.id}`, { contract: position.contract, side: position.side, price, id: state.id });
    const rawTp = before.config.find(row => row.key === `${nativeTakeProfitPrefix}${position.key}`)?.value;
    if (rawTp) {
      try {
        const tpState = JSON.parse(String(rawTp));
        if (tpState && tpState.environment === environment.id && tpState.contract === position.contract && tpState.side === position.side &&
            typeof tpState.id === "string" && tpState.id) {
          expectedTp.add(`${position.contract}:${tpState.id}`);
        }
      } catch {}
    }
  }
  const readOrders = async () => {
    const orders = await reconciliationRead("conditional_orders", () => client.getPendingOrderRisk!());
    if (!Array.isArray(orders) || orders.length < expected.size || orders.length > expected.size + expectedTp.size) {
      throw new Error("存在额外挂单或缺少原生止损挂单，不能带仓解除熔断");
    }
    const seen = new Set<string>();
    const seenStops = new Set<string>();
    for (const order of orders) {
      const contract = String(order?.contract || "").replace(/-USDT-SWAP$/, "_USDT").replace(/^([A-Z0-9]+)USDT$/, "$1_USDT");
      const key = `${contract}:${order?.id}`;
      const isExpectedStop = expected.has(key);
      const isExpectedTp = expectedTp.has(key);
      const validKind = isExpectedStop
        ? order?.kind === "conditional"
        : isExpectedTp
          ? order?.kind === "conditional" || order?.kind === "trigger"
          : false;
      if (!validKind || order.reduceOnly !== true || typeof order.id !== "string" || seen.has(key)) {
        throw new Error("存在非原生保护挂单或重复挂单，不能带仓解除熔断");
      }
      seen.add(key);
      if (isExpectedStop) seenStops.add(key);
    }
    if (seenStops.size !== expected.size) throw new Error("存在额外挂单或缺少原生止损挂单，不能带仓解除熔断");
  };
  await readOrders();
  const verified: Array<{ stop: ProtectiveStopDetails; expected: RequiredStop }> = [];
  for (const requirement of expected.values()) {
    const stop = await reconciliationRead("conditional_orders", () => client.getProtectiveStop!(requirement.contract, requirement.id));
    if (stop?.id !== requirement.id || !protectiveStopMatches(stop, requirement)) {
      throw new Error("原生止损覆盖核验失败，不能带仓解除熔断");
    }
    verified.push({ stop: stop!, expected: requirement });
  }
  await readOrders();
  const account = await reconciliationRead("positions", () => client.getFuturesAccount());
  if (JSON.stringify(await checkAccountSafety(db, account)) !== JSON.stringify(originalHalt)) {
    throw new Error("账户风险已变化，保留熔断");
  }
  if (JSON.stringify(remoteSnapshot(await reconciliationRead("positions", () => client.getPositions(2, { forceRefresh: true })))) !== JSON.stringify(allRemotePositions)) {
    throw new Error("核验期间交易所持仓发生变化，保留熔断");
  }
  if (Date.now() - started > 60_000) throw new Error("账户熔断恢复核验超过 60 秒，保留熔断");
  const tx = await db.transaction("write");
  try {
    await assertNoPending(tx);
    const tokenizedAfter = await readTokenizedStockExecutionOwnership(tx, environment.id);
    if (JSON.stringify(tokenizedAfter) !== JSON.stringify(tokenizedBefore)) {
      throw new Error("美股代币合约状态在核验期间发生变化，不能带仓解除账户熔断");
    }
    if (JSON.stringify(await localSnapshot(tx)) !== JSON.stringify(before) || environmentSnapshot() !== environmentBefore ||
        captureTradeExecutionState().revision !== execution.revision ||
        verified.some(item => !protectiveStopMatches(item.stop, item.expected))) {
      throw new Error("核验期间本地持仓、保护配置或执行状态发生变化，保留熔断");
    }
    if (Date.now() - started > 60_000) throw new Error("账户熔断恢复核验超过 60 秒，保留熔断");
    const failureGuard = failureValue === undefined
      ? "NOT EXISTS(SELECT 1 FROM system_config WHERE key=?)"
      : "EXISTS(SELECT 1 FROM system_config WHERE key=? AND value=?)";
    const result = await tx.execute({
      sql: `DELETE FROM system_config WHERE key=? AND value=? AND ${failureGuard}`,
      args: [ACCOUNT_HALT_KEY, JSON.stringify(originalHalt), NATIVE_PROTECTION_FAILURE_KEY, ...(failureValue === undefined ? [] : [failureValue])],
    });
    if (result.rowsAffected !== 1) throw new Error("核验期间熔断或故障版本发生变化，未解除");
    const nowIso = new Date().toISOString();
    const protection = [...expected.values()];
    await tx.execute({
      sql: "INSERT INTO system_config(key,value,updated_at) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at",
      args: [
        "safety:last_account_halt_reset",
        JSON.stringify({
          previousHalt: originalHalt,
          reconciledAt: nowIso,
          mode: "manual_protected_position_reconciled",
          recoveryBasis: "protected_positions",
          environment: environment.id,
          positions: allRemotePositions.length,
          logicalPositions: before.positions.length + equityCount,
          regularOrders: 0,
          conditionalOrders: expected.size,
          protection,
        }),
        nowIso,
      ],
    });
    await tx.commit();
    return {
      positions: allRemotePositions.length,
      logicalPositions: before.positions.length + equityCount,
      conditionalOrders: expected.size,
      protection,
    };
  } catch (error) { await tx.rollback(); throw error; }
  finally { tx.close(); }
}
