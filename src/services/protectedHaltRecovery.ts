import type { Client } from "@libsql/client";
import type { IExchangeClient } from "./exchangeClient";
import { ACCOUNT_HALT_KEY, checkAccountSafety, type AccountHalt } from "./accountSafety";
import { NATIVE_PROTECTION_FAILURE_KEY, NativeProtectionError, recordNativeProtectionFailure } from "./nativeProtectionFailure";
import { getRequiredNativeStopPrice } from "./nativeProtection";
import { nativeProtectionPrefix, pendingNativeProtections } from "./nativeProtectionJournal";
import { protectiveStopMatches, type ProtectiveStopDetails } from "./protectiveStopDetails";
import { pendingQuantOrders } from "../quant/orderJournal";
import { pendingPositionCycleOrders } from "../scanner/utils/pendingPositionCycleOrders";
import { quantEnvironment } from "../quant/environment";
import { captureTradeExecutionState } from "../utils/tradeExecutionLock";
import { validateExchangePositions } from "../utils/positionStateUtils";
import { canRecoverOperationalHalt, isReconciledHaltRecoveryEnabled, operationalRecoveryProof } from "./operationalHaltPolicy";

type Reader = Pick<Client, "execute">;
type RequiredStop = { contract: string; side: "long" | "short"; price: number; id: string };
export type ProtectedRecoveryClient = Pick<IExchangeClient, "getPositions" | "getFuturesAccount"> &
  Partial<Pick<IExchangeClient, "getPendingOrderRisk" | "getProtectiveStop" | "getContractInfo">>;

export function isTransientReadHalt(halt: AccountHalt, failure: any): boolean {
  return halt.reason === "native_stop_verification_failed" && !halt.closeRequired &&
    failure?.haltTriggeredAt === (halt.initialTriggeredAt ?? halt.triggeredAt) &&
    failure.kind === "exchange_read_unavailable" && failure.stage === "get_positions" && !failure.autoRecoveryBlocked;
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
  const table = await db.execute("SELECT name FROM sqlite_master WHERE type='table' AND name='quant_exit_requests'");
  if (table.rows.length && (await db.execute("SELECT 1 FROM quant_exit_requests e JOIN positions p ON p.position_uid=e.position_uid WHERE ABS(CAST(p.quantity AS REAL))>0 LIMIT 1")).rows.length)
    throw new Error("仍有未完成全平请求，不能带仓自动恢复");
}
async function localSnapshot(db: Reader) {
  const positions = (await db.execute(`SELECT position_uid,exchange,symbol,side,quantity,entry_order_id,entry_price,leverage,
    risk_profile,intent_note,opened_strategy,stop_loss,profit_target FROM positions WHERE ABS(CAST(quantity AS REAL))>0 ORDER BY position_uid`)).rows;
  const config = (await db.execute(`SELECT key,value FROM system_config WHERE key LIKE 'safety:native_stop:%'
    OR key IN ('account_stop_loss_usdt','account_take_profit_usdt','account_max_loss_usdt',
      'runtime:ACCOUNT_DRAWDOWN_FORCE_CLOSE_PERCENT','runtime:AUTO_RECOVER_RECONCILED_HALT','quant:execution_environment') ORDER BY key`)).rows;
  const table = await db.execute("SELECT name FROM sqlite_master WHERE type='table' AND name='position_cycle_candidates'");
  const candidates = table.rows.length ? (await db.execute(`SELECT * FROM position_cycle_candidates
    WHERE linked_position_uid IN (SELECT position_uid FROM positions WHERE ABS(CAST(quantity AS REAL))>0)
      OR (status IN ('created','promoted_to_llm') AND claim_token IS NOT NULL) ORDER BY id`)).rows : [];
  const peak = (await db.execute("SELECT MAX(CAST(total_value AS REAL)) AS peak FROM account_history")).rows;
  const baseline = (await db.execute("SELECT total_value FROM account_history WHERE CAST(total_value AS REAL)>0 ORDER BY timestamp ASC LIMIT 1")).rows;
  return { positions, config, candidates, peak, baseline };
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
  const accountingBefore = operational ? await operationalRecoveryProof(db,halt) : undefined;
  const before = await localSnapshot(db);
  const positions = remoteSnapshot(await client.getPositions(2, { forceRefresh: true }));
  if (!positions.length && !operational) throw new Error("持仓已变化，等待下一轮空仓恢复核验");
  const locals = new Map<string, Array<Record<string, any>>>();
  for (const row of before.positions) {
    if (!row.position_uid || row.exchange !== environment.exchange || !["long", "short"].includes(String(row.side)) || !/^[A-Z0-9]+$/.test(String(row.symbol)))
      throw new Error("本地持仓账户、方向或身份不完整，不能带仓自动恢复");
    positive(row.quantity); positive(row.entry_price); positive(row.leverage);
    const key = `${row.symbol}_USDT:${row.side}`;
    locals.set(key, [...(locals.get(key) || []), row]);
  }
  if (locals.size !== positions.length) throw new Error("本地与交易所持仓不一致，不能自动恢复");
  const expected = new Map<string, RequiredStop>();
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
    const price = await getRequiredNativeStopPrice(db, { getContractInfo: client.getContractInfo.bind(client) }, position, position.side, rows);
    if (expected.has(`${position.contract}:${state.id}`)) throw new Error("多个持仓方向共用了同一原生止损编号，不能自动恢复");
    expected.set(`${position.contract}:${state.id}`, { contract: position.contract, side: position.side, price, id: state.id });
  }
  const readOrders = async () => {
    const orders = await client.getPendingOrderRisk!();
    if (!Array.isArray(orders) || orders.length !== expected.size) throw new Error("存在额外挂单或缺少原生止损挂单，不能自动恢复");
    const seen = new Set<string>();
    for (const order of orders) {
      const contract = String(order?.contract || "").replace(/-USDT-SWAP$/, "_USDT").replace(/^([A-Z0-9]+)USDT$/, "$1_USDT");
      const key = `${contract}:${order?.id}`;
      if (order?.kind !== "conditional" || order.reduceOnly !== true || typeof order.id !== "string" || !expected.has(key) || seen.has(key))
        throw new Error("存在非原生保护挂单或重复挂单，不能自动恢复");
      seen.add(key);
    }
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
  if (JSON.stringify(remoteSnapshot(await client.getPositions(2, { forceRefresh: true }))) !== JSON.stringify(positions))
    throw new Error("核验期间交易所持仓发生变化，保留熔断");
  if (Date.now() - started > 60_000) throw new Error("账户熔断恢复核验超过 60 秒，保留熔断");
  const tx = await db.transaction("write");
  try {
    await assertNoPending(tx);
    if (operational && !await isReconciledHaltRecoveryEnabled(tx))
      throw new Error("技术性熔断自动恢复已关闭，保留熔断");
    if (operational && await operationalRecoveryProof(tx,halt) !== accountingBefore)
      throw new Error("恢复核验期间成交账本发生变化，保留熔断");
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
        mode: operational ? "automatic_reconciled" : "automatic_transient_read", recoveryBasis: positions.length ? "protected_positions" : "flat_account", environment: environment.id,
        positions: positions.length, logicalPositions: before.positions.length, regularOrders: 0, conditionalOrders: expected.size,
        protection: [...expected.values()] }), new Date().toISOString()] });
    await tx.commit();
  } catch (error) { await tx.rollback(); throw error; }
  finally { tx.close(); }
}
