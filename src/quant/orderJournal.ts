import { assertDispatchOpen } from "../services/dispatchSafety";
import { assertConditionalRiskClear, type ConditionalReader } from "../services/conditionalRisk";
import {linkManualReceipt} from "../api/manualReceipts";
import { retiredQuantPeriod, retiredQuantReason } from "./strategies";
import {discoveryLink,trackOrder} from "../marketDiscovery/journal";
import { assertEntryAuthorized, assertLocalEntryPolicy } from "../services/instrumentEntryGuard";
import {withExecutionCostContext, executionCostEmergency} from '../services/executionCostEvidence';
import { saveSubmissionReceipt } from './submissionReceipt';
import {makePoolExitCheckpoint,assertPoolExitCheckpoint,type PoolExitCheckpoint} from "./poolExitCheckpoint";
import {validateMultiTargetExit,assertMultiTargetDispatch,type MultiTargetExit} from "./multiTargetPoolExit";
import { assertRuntimeConfigSnapshot,RuntimeConfigChangedError } from "../utils/runtimeConfig";
import type { EntrySizing } from "../services/entryRiskSizing";
import {QuantEntryBlockedError} from './entryGuard';
import type { LeverageSelectionEvidence } from "./leverageSelection";
import type { EntryCompatibilityEvidence } from "./entryCompatibility";
import type { GateCloseAllReceipt } from "./externalCloseObservation";
import type { EmergencyPoolCapture } from './emergencyPool';
import { randomBytes } from "node:crypto";
import type { Client } from "@libsql/client";
import type { IExchangeClient } from "../services/exchangeClient";
import type { QuantConfig, QuantSignal } from "./strategies";
import type { QuantAllocation } from "./portfolio";
import { assertQuantEnvironment, checkExecutionOwner } from "./environment";
import { initQuantStorage } from "./storage";
import { exchangeIdentifier } from "../utils/exchangeIdentifier";
import { OrderNotSubmittedError } from "../services/orderSubmissionError";
import { currentReductionSql, nativeReductionDispatch, pendingLegCloseSql, versionArgs,
  ReductionClockRejection, settleClockRejection } from "../services/nativeReductionDispatch";
import { duplicateOpenOrder } from "../services/fillOwnership";
import {ConfirmedOrderRejectedError,saveConfirmedOrderRejection} from '../services/confirmedOrderRejection';
import type { QuantExitRisk } from "./exitPolicy";
import { matchesExitQuantity, VALIDATION_PROFIT_EXIT_REASON, type TradeExitContext } from "./exitContext";
import type { RiskResolutionEvidence } from "./riskObservation";
import type { CloseSizePlan } from "../utils/closeSizePlan";
import { validatePositionPoolPlan, type PositionPoolClosePlan } from "./positionPoolProof";
import { validatePositionAddition, type PositionAdditionPlan } from "./positionAddition";
import {recordStructureReviewSettlement} from './structureReviewSettlement';
import type {QuantEntryEstimate} from './entryEstimate';
import type {EntryTimingSnapshot} from './entryTiming';
import {assertQuantQuoteFresh} from './entryEstimate';
import {assertFrozenRangeMaker} from './rangeMakerGuard';
import {assertQuantSignalConfigRevision,type QuantSignalConfig} from './signalConfig';
import type {QuantOrderBudget} from './orderBudget';
import { assertLegacyCloseEnvironment, validateLegacyClose, type LegacyClosePlan } from './legacyCloseSettlement';
import { validateManualOpenSnapshot, type ManualOpenOrderSnapshot } from '../services/cryptoOrderGateway';

export type QuantOrderRequest = Parameters<IExchangeClient["placeOrder"]>[0];
export type QuantOrderContext = {
  legacyClose?: LegacyClosePlan;
  keltner?: import("../services/midTermTrendEngine").KeltnerSnapshot;
  manualOpen?: ManualOpenOrderSnapshot;
  entryTiming?:EntryTimingSnapshot;
  riskSizing?: EntrySizing;
  sizingAuditId?: string;
  entryEstimate?:QuantEntryEstimate;
  /** Observational submission budget; historical intents may not have this field. */
  entryBudget?:QuantOrderBudget;
  signalConfig?:QuantSignalConfig;
  portfolio?: {ranking:unknown;allocation:QuantAllocation;finalAllocation?:QuantAllocation};
  signal?: QuantSignal;
  config?: QuantConfig;
  intentNote?: string;
  actionIntentId?: string;
  leverage?: number;
  position?: Record<string, unknown>;
  emergency?: boolean;
  nativeReductionId?: string;
  emergencyPool?: EmergencyPoolCapture;
  nativeTpAtClose?: {id:string;environment:string;contract:string;side:string;updatedAt:string};
  /** Only the original, filled open may authorize its immediate reduce-only rollback. */
  parentOrderIntentId?: string;
  exitRisk?: QuantExitRisk;
  /** Enforce stop-compatible leverage on fills from orders prepared under this rule. */
  validationStopLeverageVersion?: 1;
  initialProtection?: RiskResolutionEvidence;
  entryCompatibility?: EntryCompatibilityEvidence;
  leverageSelection?: LeverageSelectionEvidence;
  exitContext?: TradeExitContext;
  closeSizePlan?: CloseSizePlan;
  fullExitPositionUid?: string;
  /** Scanner candidate closes share this journal but retain their own account attribution. */
  positionCycleCandidateId?: string;
  positionPool?: PositionPoolClosePlan;
  poolExitCheckpoint?: PoolExitCheckpoint;
  multiTargetExit?: MultiTargetExit;
  positionAddition?: PositionAdditionPlan;
  /** Imported terminal exchange order; recovery must never submit or cancel it. */
  externalObservedOrder?: { parentIntentId: string; orderId: string; receipt?: GateCloseAllReceipt };
};
export type QuantOrderStatus = "prepared" | "submitted" | "acknowledged" | "uncertain" | "accounting" | "completed" | "unfilled" | "aborted";
export interface QuantOrderIntent {
  client_order_id: string;
  environment: string;
  execution: "testnet" | "live";
  symbol: string;
  action: "open" | "close";
  order_id: string | null;
  status: QuantOrderStatus;
  request_json: string;
  context_json: string;
  created_at: string;
  updated_at: string;
  last_error: string | null;
}

export async function pendingQuantOrders(db: Pick<Client, "execute">, symbol?: string): Promise<QuantOrderIntent[]> {
  const table = await db.execute("SELECT name FROM sqlite_master WHERE type='table' AND name='quant_order_intents'");
  if (!table.rows.length) return [];
  const result = await db.execute({ sql: "SELECT * FROM quant_order_intents WHERE status NOT IN ('completed','unfilled','aborted')" +
    (symbol ? " AND symbol=?" : "") + " ORDER BY created_at", args: symbol ? [symbol] : [] });
  return result.rows as unknown as QuantOrderIntent[];
}

export async function prepareQuantOrder(db: Client, input: {
  execution: "testnet" | "live"; environmentId?: string; symbol: string; action: "open" | "close";
  request: QuantOrderRequest; context: QuantOrderContext;
}): Promise<string> {
  const env = input.context.legacyClose ? assertLegacyCloseEnvironment(input.execution, input.environmentId)
    : assertQuantEnvironment(input.execution, input.environmentId);
  if (!input.symbol || input.request.contract !== `${input.symbol}_USDT` || !Number.isFinite(input.request.size) || input.request.size === 0 ||
      (input.action === "close") !== (input.request.reduceOnly === true)) throw new Error("量化订单请求与动作不一致");
  if (input.context.keltner) {
    const k=input.context.keltner;
    if (input.action!=="open" || input.context.positionAddition || input.context.signal || input.context.legacyClose ||
        input.request.tif!=="ioc" || !["long","short"].includes(k.setup.side || "") ||
        Math.sign(input.request.size)!==(k.setup.side==="long"?1:-1) || !(Number(input.request.price)>0) ||
        ![k.leverage,k.stopDist,k.multiplier,k.barClose,k.expiresAt].every(v=>Number.isFinite(v)&&v>0))
      throw new Error("4H IOC 委托参数无效");
  } else if (input.context.positionAddition) {
    if(input.action!=="open") throw new Error("加仓日志动作必须为开仓");
    validatePositionAddition(input.context,input.request,env.id,input.symbol);
  } else if (input.context.manualOpen) {
    if (input.action !== "open" || input.context.signal || input.context.legacyClose)
      throw new Error("手动开仓日志动作与上下文冲突");
    validateManualOpenSnapshot(input.context, input.request, input.symbol);
  } else if (input.action === "open" && (!input.context.signal || !input.context.config || !input.context.intentNote)) throw new Error("量化开仓缺少恢复上下文");
  if (input.context.legacyClose) {
    if (input.action !== "close" || input.context.positionPool || input.context.emergencyPool || input.context.positionCycleCandidateId)
      throw new Error("旧路径减仓上下文与订单归属矛盾");
    validateLegacyClose(input.context, input.request, input.symbol);
  } else if (input.action === "close" && !input.context.position?.position_uid) {
    throw new Error("量化平仓缺少仓位快照");
  }
  const exit = input.context.exitContext;
  if (exit?.metadata?.stage==="midterm_4h_tp1_2r" && exit.metadata.breakevenStopPrice!=null &&
      (input.action!=="close" || !exit.positionBasis || exit.positionBasis.positionUid!==input.context.position?.position_uid ||
       exit.positionBasis.side!==input.context.position?.side || !(Number(exit.metadata.breakevenStopPrice)>0) ||
       !Number.isFinite(exit.metadata.breakevenStopPrice) || !Number.isFinite(exit.metadata.totalClosedPercent)))
    throw new OrderNotSubmittedError("4H TP1 缺少可核验的保本计划");
  if (input.action === "close" && exit?.reason === VALIDATION_PROFIT_EXIT_REASON) {
    if (!(Number.isFinite(exit.validationLimitPrice) && exit.validationLimitPrice! > 0) ||
        input.request.price !== exit.validationLimitPrice || input.request.tif !== "fok")
      throw new OrderNotSubmittedError("验证单净利退出必须使用保利限价全成全撤");
    const position = input.context.position!;
    if (!["short", "long"].includes(String(position.side)) ||
        Math.sign(input.request.size) !== (position.side === "long" ? -1 : 1) ||
        !matchesExitQuantity(Math.abs(input.request.size), Number(position.quantity)) || input.context.fullExitPositionUid)
      throw new OrderNotSubmittedError("验证单净利退出只授权当前全量仓位的即时委托");
  }
  if(input.context.multiTargetExit) {
    if(input.action!=="close") throw new Error("multi_target_close_only");
    validateMultiTargetExit(input.context,input.request,env.id,input.symbol);
  }
  if (input.context.positionPool) {
    const plan = input.context.positionPool;
    validatePositionPoolPlan(plan);
    const target = plan.members.find(member => member.positionUid === plan.targetPositionUid)!;
    if (input.action !== "close" || plan.environment.id !== env.id || plan.symbol !== input.symbol ||
        input.context.position?.position_uid !== plan.targetPositionUid || input.context.position?.side !== plan.side ||
        Math.sign(input.request.size) !== (plan.side === "long" ? -1 : 1) || Math.abs(input.request.size) > target.quantity+1e-10)
      throw new Error("合并仓位平仓请求与冻结范围不一致");
  }
  await initQuantStorage(db);
  if (input.action !== "close" && await duplicateOpenOrder(db))
    throw new OrderNotSubmittedError("开仓成交重复，暂停新增风险，等待对账");
  const pending = await pendingQuantOrders(db, input.action === "close" ? input.symbol : undefined);
  if (pending.length) {
    const halt = await db.execute("SELECT value FROM system_config WHERE key='safety:account_halt'");
    const active = halt.rows[0] && JSON.parse(String(halt.rows[0].value));
    const hardClose = active?.environment === env.id && active.closeRequired === true;
    if (input.action==='close' && input.context.emergency && pending.some(order=>order.action==='close' && order.environment===env.id &&
        JSON.parse(order.context_json).position?.position_uid===input.context.position?.position_uid))
      throw new OrderNotSubmittedError('该逻辑仓已有待核对减仓，禁止重复应急委托；其他成员仍可降险');
    const parent = pending.length === 1 ? pending[0] : undefined;
    const rollback = input.action === "close" && parent?.client_order_id === input.context.parentOrderIntentId &&
      parent?.action === "open" && parent.status === "accounting" && parent.environment === env.id &&
      parent.order_id === input.context.position?.entry_order_id &&
      Math.sign(input.request.size) === -Math.sign(JSON.parse(parent.request_json).size) &&
      Math.abs(input.request.size) <= Number(input.context.position?.quantity);
    if (!rollback && !(input.action === "close" && input.context.emergency && hardClose)) throw new Error("存在待核对量化订单，禁止再次委托");
  }
  // 25 alphanumeric characters fit Binance, OKX and Gate's t- suffix limit; never reused.
  const id = `q${randomBytes(12).toString("hex")}`, now = new Date().toISOString();
  const requestJson=JSON.stringify({...input.request,clientOrderId:id});
  const context={...input.context,...(input.action==="open"?{discovery:discoveryLink(input.symbol)}:{})};
  // The live TP cache may be cleared as soon as the child executes.
  delete context.nativeTpAtClose;
  if(input.action==="close" && context.position?.side){
    const contract=input.request.contract,side=String(context.position.side);
    const row=(await db.execute({sql:"SELECT value FROM system_config WHERE key=?",args:[`safety:native_tp:${contract}:${side}`]})).rows[0];
    if(row){
      try{
        const tp=JSON.parse(String(row.value));
        if(tp?.environment===env.id && tp.contract===contract && tp.side===side && typeof tp.id==="string" && tp.id && Date.parse(tp.updatedAt)<=Date.now())
          context.nativeTpAtClose={id:tp.id,environment:env.id,contract,side,updatedAt:tp.updatedAt};
      }catch{ /* Invalid TP cache cannot authorize recovery or block risk reduction. */ }
    }
  }
  if(context.poolExitCheckpoint) throw new Error("pool_exit_checkpoint_must_be_created_before_submission");
  if(context.positionPool||context.multiTargetExit) context.poolExitCheckpoint=makePoolExitCheckpoint({
    client_order_id:id,environment:env.id,execution:input.execution,symbol:input.symbol,action:input.action,request_json:requestJson,
  },context);
  const manualKey = context.positionAddition?.manualRequestKey;
  const uid = input.action === "close" && context.position?.position_uid;
  const dispatch = input.action === "close" ? nativeReductionDispatch.getStore() : undefined;
  if (dispatch && (dispatch.environment !== env.id || dispatch.positionUid !== uid))
    throw new OrderNotSubmittedError("单腿降险账户或仓位不一致");
  if (dispatch) context.nativeReductionId = dispatch.version.id;
  else delete context.nativeReductionId;
  // The read above is diagnostic only. SQLite serializes the predicate and
  // INSERT together, including contenders from other scheduler processes.
  const guard = manualKey ? `WHERE NOT EXISTS (SELECT 1 FROM quant_order_intents WHERE environment=? AND action='open'
      AND json_extract(context_json,'$.positionAddition.manualRequestKey')=?)` :
    uid ? `WHERE NOT ${pendingLegCloseSql()}${dispatch ? " AND "+currentReductionSql : ""}` : "";
  const inserted = await db.execute({ sql: `INSERT INTO quant_order_intents(client_order_id,environment,execution,symbol,action,status,request_json,context_json,created_at,updated_at)
    SELECT ?,?,?,?,?,'prepared',?,?,?,? ${guard}`,
    args: [id, env.id, input.execution, input.symbol, input.action, requestJson, JSON.stringify(context), now, now,
      ...(manualKey?[env.id,manualKey]:uid?[env.id,String(uid)]:[]),...(dispatch?versionArgs(dispatch.version):[])] });
  if (inserted.rowsAffected!==1) throw new OrderNotSubmittedError(manualKey ? "加仓请求已受理，请核对原订单" : "降险目标已变化或该逻辑仓已有待核对减仓");
  if(input.action==="open")trackOrder(input.symbol,id);
  return id;
}

export async function updateQuantOrder(db: Client, id: string, status: QuantOrderStatus, orderId?: string, error?: string) {
  const statement = { sql: "UPDATE quant_order_intents SET status=?,order_id=COALESCE(?,order_id),updated_at=?,last_error=? WHERE client_order_id=?",
    args: [status, orderId || null, new Date().toISOString(), error || null, id] };
  for (let attempt = 0; ; attempt++) {
    try {
      if(status==='completed') {
        const captured=(await db.execute({sql:'SELECT * FROM quant_order_intents WHERE client_order_id=?',args:[id]})).rows[0];
        if(captured && JSON.parse(String(captured.context_json)).exitContext?.metadata?.structureReviewId!==undefined) {
          const tx=await db.transaction('write');
          try {
            const result=await tx.execute(statement);
            if(result.rowsAffected!==1) throw new Error('量化订单日志缺失');
            const completed=(await tx.execute({sql:'SELECT * FROM quant_order_intents WHERE client_order_id=?',args:[id]})).rows[0];
            await recordStructureReviewSettlement(tx,completed as unknown as QuantOrderIntent);
            await tx.commit();
          } catch(error) {await tx.rollback();throw error;} finally {tx.close();}
          return;
        }
      }
      const result = await db.execute(statement);
      if (result.rowsAffected !== 1) throw new Error("量化订单日志缺失");
      return;
    } catch (failure) {
      // Only retry this idempotent local write. Yield so another connection can commit its transaction.
      // Never replay exchange submission, ignore disk/schema errors, or clear a persistent safety failure.
      if ((failure as {code?: string})?.code !== "SQLITE_BUSY" || attempt >= 3) throw failure;
      await new Promise(resolve => setTimeout(resolve, 100 * 2 ** attempt));
    }
  }
}

/** A retry may query this intent, but must never call placeOrder again. Caller owns the symbol action lock. */
export async function submitQuantOrder(db: Client, client: Pick<IExchangeClient, "placeOrder"> & ConditionalReader, id: string,
  beforeSubmit?: () => void | Promise<void>, beforeTransport?: () => void | Promise<void>) {
  const row = (await db.execute({ sql: "SELECT * FROM quant_order_intents WHERE client_order_id=?", args: [id] })).rows[0] as unknown as QuantOrderIntent;
  if (!row || row.status !== "prepared") throw new Error("量化订单已提交或已终止，禁止重发");
  const context: QuantOrderContext = JSON.parse(row.context_json);
  const assertEnvironment = context.legacyClose ? assertLegacyCloseEnvironment : assertQuantEnvironment;
  const checkOwner = async (reader: Pick<Client, "execute"> = db) => {
    // Only a same-environment, reduce-only exit can proceed without a database
    // binding. A conflicting binding always throws, including for exits.
    const bound = await checkExecutionOwner(reader, row.environment);
    if (!bound && !(row.action === "close" && JSON.parse(row.request_json).reduceOnly === true))
      throw new OrderNotSubmittedError("执行库绑定丢失，禁止增加风险");
  };
  const checkSubmission = async () => {
    assertEnvironment(row.execution, row.environment);
    await checkOwner();
    assertPoolExitCheckpoint(row, context);
    if(context.multiTargetExit) await assertMultiTargetDispatch(db,row,context);
    await beforeSubmit?.();
    assertEnvironment(row.execution, row.environment);
    const exit = context.exitContext;
    if (row.action === "close" && exit?.reason === VALIDATION_PROFIT_EXIT_REASON &&
        !(Number.isFinite(exit.submitBefore) && Date.now() < exit.submitBefore!))
      throw new OrderNotSubmittedError("验证单净利盘口已过期，等待重新核验");
  };
  try {
    await linkManualReceipt(id);
    await checkSubmission();
    if (row.action === "open") await assertConditionalRiskClear(db, client);
  }
  catch (error) {
    // This caller has not claimed submission. Another process may have advanced
    // the intent after our read; never relabel its dispatched order as unsent.
    await db.execute({
      sql: "UPDATE quant_order_intents SET status='aborted',updated_at=?,last_error=? WHERE client_order_id=? AND status='prepared'",
      args: [new Date().toISOString(), String(error), id],
    });
    throw error;
  }
  const scoped = row.action === "close" && !!context.nativeReductionId;
  let dispatched = false;
  if (!scoped) {
    const claimed = await db.execute({ sql: "UPDATE quant_order_intents SET status='submitted',updated_at=? WHERE client_order_id=? AND status='prepared'", args: [new Date().toISOString(), id] });
    if (claimed.rowsAffected !== 1) throw new Error("量化订单提交状态已变化，禁止重发");
    try { await checkSubmission(); }
    catch (error) { await updateQuantOrder(db, id, "aborted", undefined, String(error)); throw error; }
  }
  try {
    const request: QuantOrderRequest = JSON.parse(row.request_json);
    const beforeSend = async () => {
      if (scoped) {
        const dispatch = nativeReductionDispatch.getStore();
        if (dispatched || !dispatch || dispatch.version.id !== context.nativeReductionId ||
            dispatch.environment !== row.environment || dispatch.positionUid !== context.position?.position_uid)
          throw new OrderNotSubmittedError("降险授权失效");
        await dispatch.verify(id);
      }
      await checkSubmission();
      if(row.action==='open'&&context.signalConfig) assertQuantSignalConfigRevision(context.signalConfig);
      if(row.action==='open'&&context.entryEstimate) assertQuantQuoteFresh(context.entryEstimate);
      const expiresAt=context.positionAddition?.expiresAt ?? context.keltner?.expiresAt ?? context.signal?.expiresAt ?? context.manualOpen?.expiresAt;
      if (row.action === "open" && (!Number.isFinite(expiresAt) || Date.now() >= expiresAt!))
        throw new OrderNotSubmittedError("量化信号已过期，禁止发送开仓请求");
      const verifyTerminals = row.action === "open" ? await assertConditionalRiskClear(db, client) : undefined;
      if (row.action === "open") {
        await assertDispatchOpen(db, row.environment);
        await assertEntryAuthorized(row.symbol, undefined, db);
      }
      await beforeTransport?.();
      if(row.action === "open" && (context.signalConfig || context.entryEstimate || context.entryCompatibility?.mode === "reject")) {
        const digests=new Set<string>();
        if(context.signalConfig) digests.add(context.signalConfig.runtimeConfigDigest);
        if(context.entryEstimate) digests.add(context.entryEstimate.runtimeConfigDigest||'');
        if(context.entryCompatibility?.mode==='reject') digests.add(context.entryCompatibility.runtimeConfigDigest||'');
        await Promise.all([...digests].map(digest=>assertRuntimeConfigSnapshot(digest,db))).catch(error=>{
          if(error instanceof RuntimeConfigChangedError) throw new QuantEntryBlockedError('quant_entry_plan_changed',error.message,
            {stage:'before_send',estimateHash:context.entryEstimate?.hash,expectedDigests:[...digests]});
          throw error;
        });
        await checkSubmission();
      }
      if (scoped) {
        const leg = nativeReductionDispatch.getStore()!;
        // A WAL reader may still see the old owner while the claim waits for
        // another writer. Validate under the same write lock as the claim.
        const tx = await db.transaction("write");
        try {
          await checkOwner(tx);
          const claimed = await tx.execute({sql:`UPDATE quant_order_intents SET status='submitted',updated_at=?
            WHERE client_order_id=? AND status='prepared' AND ${currentReductionSql}
            AND EXISTS (SELECT 1 FROM positions WHERE position_uid=? AND entry_order_id=? AND symbol=? AND side=? AND quantity=?)`,
            args:[new Date().toISOString(),id,...versionArgs(leg.version),leg.positionUid,leg.entryId,row.symbol,leg.side,leg.quantity]});
          if (claimed.rowsAffected !== 1) throw new OrderNotSubmittedError("降险目标已撤销或已提交");
          assertEnvironment(row.execution, row.environment);
          await tx.commit();
          dispatched = true;
        } finally { tx.close(); }
      } else if (row.action === "close") {
        await checkOwner();
        assertEnvironment(row.execution, row.environment);
      }
      if (row.action === "open") {
        if ((context.config && retiredQuantPeriod(context.config)) || context.signal?.strategy === "minute_scalp") throw new OrderNotSubmittedError(retiredQuantReason);
        await verifyTerminals?.();
        await assertLocalEntryPolicy(db, row.symbol);
        await assertDispatchOpen(db, row.environment);
        // The asynchronous admission/transport callbacks may outlive the binding.
        await checkOwner();
        assertEnvironment(row.execution, row.environment);
        if (context.signalConfig) assertQuantSignalConfigRevision(context.signalConfig);
        if (context.entryEstimate) assertQuantQuoteFresh(context.entryEstimate);
        if (context.signal && context.config && !context.positionAddition)
          assertFrozenRangeMaker(context.signal, context.config, context.entryEstimate, request);
        if (Date.now() >= expiresAt!) throw new OrderNotSubmittedError("量化信号已过期，禁止发送开仓请求");
      }
    };
    const result = await withExecutionCostContext({lifecycle: context.positionAddition ? 'add' :
      context.parentOrderIntentId ? 'rollback' : row.action, intentId: id, emergency: context.emergency === true || executionCostEmergency(),
      linkage:{candidateId:context.signal?.auditLink?.candidateId??context.positionCycleCandidateId,
        evaluationId:context.signal?.auditLink?.evaluationId,aiDecisionId:context.signal?.selection?.decisionId??context.signal?.auditLink?.aiDecisionId,
        positionUid:typeof context.position?.position_uid==='string'?context.position.position_uid:context.fullExitPositionUid,
        parentIntentId:context.parentOrderIntentId},
      guardQuote: {strategy:context.signal?.strategy ?? (typeof context.position?.strategy==='string'?context.position.strategy:undefined),referenceAt:context.entryEstimate?.reference.receivedAt,
        maxAgeMs:context.entryEstimate?.reference.maxAgeMs,estimateHash:context.entryEstimate?.hash}},
      () => client.placeOrder({...request, beforeSend}));
    if (!result?.id) throw new Error("交易所未返回订单 ID，需按客户端标识核对");
    if (result.submissionReceipt !== undefined)
      await saveSubmissionReceipt(db, {...row, order_id: exchangeIdentifier(result.id)}, result.submissionReceipt);
    await updateQuantOrder(db, id, "acknowledged", exchangeIdentifier(result.id));
    return result;
  } catch (error) {
    if (scoped && !dispatched) {
      await db.execute({sql:"UPDATE quant_order_intents SET status='aborted',updated_at=?,last_error=? WHERE client_order_id=? AND status='prepared'",
        args:[new Date().toISOString(),String(error),id]});
      throw new OrderNotSubmittedError(error);
    }
    if (scoped && dispatched && error instanceof ReductionClockRejection &&
        await settleClockRejection(db,error,id,row.environment,row.symbol,JSON.parse(row.request_json).size)) {
      // The rejection is already terminal. A failed clock read must never
      // downgrade it to an unknown POST or replay the old beforeSend.
      try { await error.synchronize(); }
      catch (cause) { throw new OrderNotSubmittedError(cause); }
      throw new OrderNotSubmittedError(error);
    }
    if(error instanceof ConfirmedOrderRejectedError) {
      await saveConfirmedOrderRejection(db,error,id,JSON.parse(row.request_json).contract);
      await updateQuantOrder(db,id,'aborted',undefined,JSON.stringify({reason:'confirmed_exchange_rejection',receipt:error.receipt}));
      throw error;
    }
    await updateQuantOrder(db, id, !dispatched && error instanceof OrderNotSubmittedError ? "aborted" : "uncertain", undefined, error instanceof Error ? error.message : String(error));
    throw error;
  }
}
