import { readExitContractPositions } from "../services/reductionPositions";
import { verifyFilledCompatibility } from "./entryCompatibility";
import {assertPoolExitCheckpoint} from "./poolExitCheckpoint";
import {validateMultiTargetExit,settleMultiTargetPoolExit} from "./multiTargetPoolExit";
import { queryWithSubmissionReceipt } from './submissionReceipt';
import { inspectExternalPoolClose } from "./externalCloseObservation";
import type { Client } from "@libsql/client";
import type { IExchangeClient } from "../services/exchangeClient";
import { ensureNativeProtection } from "../services/nativeProtection";
import { NativeProtectionError } from "../services/nativeProtectionFailure";
import { ExchangeReadUnavailableError } from "../services/exchangeReadFailure";

function isTransientProtectionReadError(error: unknown): boolean {
  return error instanceof ExchangeReadUnavailableError ||
    (error instanceof NativeProtectionError && error.kind === "exchange_read_unavailable");
}
import { latchAccountHalt } from "../services/accountSafety";
import { tryAcquireTradeExecution } from "../utils/tradeExecutionLock";
import { quantPositionSnapshot, restoreQuantPositionSnapshot } from "./positionSnapshot";
import { validateExchangePositions } from "../utils/positionStateUtils";
import { assertQuantEnvironment, bindRuntimeOwner, quantEnvironment } from "./environment";
import { pendingQuantOrders, updateQuantOrder, type QuantOrderIntent, type QuantOrderContext } from "./orderJournal";
import { quantEntryPlan, quantFilledStopRisk } from "./entryPlan";
import { assertValidationStopLeverage } from "./exitPolicy";
import { sizingFillRisk, recoverEntrySizingAudit } from "../services/entryRiskSizing";
import { initQuantStorage } from "./storage";
import { settleOwnedPositionChange } from "./fillReconciliation";
import { inspectRecoveryOrder, recordQuantOrderObservation } from "./orderObservation";
import { findPositionCycleOwner } from "../scanner/utils/positionCycleOwnership";
import { proveOpeningFills } from "./openFillProof";
import { validatePositionPoolPlan } from "./positionPoolProof";
import { settlePositionPoolClose } from "./positionPoolSettlement";
import { assertLegacyCloseEnvironment, settleLegacyClose, validateLegacyClose } from "./legacyCloseSettlement";
import { parseFilledOrder as parseLegacyCloseFill } from "../utils/orderUtils";
import { recoverEmergencyPoolBatch } from './emergencyPoolBatch';
import { recoverNativeCloseRace } from './nativeCloseRaceRecovery';
import { settlePositionAddition, validatePositionAddition, finalizePositionAddition, verifyAdditionProtection } from "./positionAddition";

const near = (a: number, b: number) => Number.isFinite(a) && Number.isFinite(b) && Math.abs(a-b) <= Math.max(1e-10, Math.abs(b)*1e-8);
const MARKET_REDUCTION_RECOVERY_GRACE_MS = 90_000;

async function finishActionIntent(db: Client, context: QuantOrderContext, status: "committed" | "failed", orderId?: string) {
  if (!context.actionIntentId) return;
  // beginPositionActionIntent is persisted before the quant journal; never delete an unknown intent by TTL.
  await db.execute({ sql: "UPDATE position_action_intents SET status=?,order_id=COALESCE(?,order_id),updated_at=? WHERE intent_id=?",
    args: [status, orderId || null, new Date().toISOString(), context.actionIntentId] });
}

async function auditRecoveredOpen(db: Client, intent: QuantOrderIntent, context: QuantOrderContext, status: "opened" | "blocked", result: Record<string, unknown>) {
  if (context.keltner) {
    const {writeKeltnerOutcome}=await import("../services/midTermTrendEngine");
    await writeKeltnerOutcome(db,intent,result.orderId?"blocked:ioc_unfilled":"blocked:not_submitted",result.orderId as string|undefined);
    return;
  }
  if (!context.signal || !context.config) return;
  let note: any; try { note = JSON.parse(context.intentNote || "{}").multiQuant; } catch {}
  const signal = context.signal;
  await db.execute({ sql: "INSERT INTO quant_events(id,symbol,strategy,bar_close,execution,status,reason,payload,created_at) VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET status=excluded.status,reason=excluded.reason,payload=excluded.payload",
    args: [note?.signalId || `signal:recovered:${intent.client_order_id}`, signal.symbol, signal.strategy, signal.barClose, intent.execution, status,
      status === "opened" ? "已通过交易所订单与成交恢复记账" : "已核验未成交或提交前已终止",
      JSON.stringify({ signal, config: context.config, result: { ...result, recovered: true, quantOrderIntentId: intent.client_order_id } }), intent.created_at] });
}

async function restoreOpen(db: Client, client: IExchangeClient, intent: QuantOrderIntent, context: QuantOrderContext, orderId: string, filledSize: number) {
  const { signal, config } = context;
  if (!signal || !config || !Number.isFinite(context.leverage) || context.leverage! < 1 || signal.symbol !== intent.symbol) throw new Error("开仓恢复缺少冻结的策略上下文");
  const environment = assertQuantEnvironment(intent.execution, intent.environment);
  const request = JSON.parse(intent.request_json);
  const startTime = Date.parse(intent.created_at) - 60000, endTime = Date.now();
  const { fills, quantity: qty, price, fee, openedAt } = proveOpeningFills(await client.getExecutionFills(request.contract, {
    startTime, endTime, ...(environment.exchange === "binance" ? { expectedOrder: { id: orderId, quantity: filledSize } } : {}),
  }),
    { orderId, contract: request.contract, side: signal.side, startTime, endTime, filledSize });
  const info = await client.getContractInfo(request.contract), multiplier = Number(info.quantoMultiplier ?? info.quanto_multiplier);
  const priceTick = Number(info.priceTick ?? info.tickSize ?? info.price_tick ?? 0);
  const nearPrice = (a: number, b: number) => Number.isFinite(a) && Number.isFinite(b) &&
    Math.abs(a - b) <= Math.max(1e-10, Math.abs(b) * 1e-8, Number.isFinite(priceTick) && priceTick > 0 ? priceTick * 0.51 : 0);
  if (!(multiplier > 0) || !Number.isFinite(multiplier)) throw new Error("开仓恢复缺少合约乘数");
  let forceClose = "";
  try {
    quantEntryPlan(signal, config, price);
    if (context.validationStopLeverageVersion === 1) {
      if (!context.exitRisk) throw new Error("验证单开仓恢复缺少冻结的止损杠杆凭据");
      assertValidationStopLeverage(signal, config, price, context.leverage!, context.exitRisk);
    }
    if(context.riskSizing) {
      const risk=sizingFillRisk(context.riskSizing,qty*multiplier,price);
      if(risk) throw new Error(risk);
    }
    verifyFilledCompatibility(context.entryCompatibility, signal, config, price, context.leverage!);
    if (quantFilledStopRisk(signal, config, price, qty * multiplier) > config.maxTradeLossUsdt + 1e-8) throw new Error("恢复成交超过单笔止损预算");
    if (!(Number.isFinite(context.leverage)&&context.leverage!>=1&&Number.isFinite(config.marginUsdt)&&config.marginUsdt>0)) throw new Error("恢复成交保证金预算或杠杆无效");
    if (qty * multiplier * price / context.leverage! > config.marginUsdt + 1e-8) throw new Error("恢复成交超过批准保证金预算");
  } catch (error) {
    forceClose = error instanceof Error ? error.message : String(error);
  }
  const fresh = await client.getPositions(2, { forceRefresh: true }); validateExchangePositions(fresh);
  const matching = fresh.filter(p => p.contract === request.contract && Number(p.size) !== 0 &&
    (String(p.positionSide || p.posSide || "").toLowerCase() === "short" || Number(p.size) < 0 ? "short" : "long") === signal.side);
  if (matching.length > 1 || matching.some(p => !near(Number(p.leverage), context.leverage!))) throw new Error("恢复开仓的交易所杠杆或方向归属不一致");
  if (matching.some(p => !nearPrice(Number(p.entryPrice ?? p.entry_price), price))) throw new Error("恢复开仓的交易所成本与成交不一致");
  const exchangeSize = matching.reduce((sum, p) => sum + Math.abs(Number(p.size)), 0);
  if (exchangeSize > qty && !near(exchangeSize, qty)) throw new Error("恢复开仓包含未知交易所增量");
  // A crash after publishing an over-budget fill must not lose the required account exit.
  if (exchangeSize > 0 && forceClose) await latchAccountHalt(db, `quant_recovered_risk:${intent.symbol}:${forceClose}`, true);
  const snapshot = quantPositionSnapshot(intent, context, orderId, qty, price, openedAt);
  const positionUid = snapshot.position_uid;
  let closedReplay = false;
  const tx = await db.transaction("write");
  try {
    const existing = await tx.execute({ sql: "SELECT * FROM trades WHERE symbol=? AND order_id=? AND type='open'", args: [intent.symbol, orderId] });
    if (existing.rows.length > 1 || existing.rows.some(t => t.position_uid !== positionUid || t.side !== signal.side ||
        t.risk_profile !== "scalp" || t.time_horizon !== "scalp" || t.status !== "filled" || !near(Number(t.quantity), qty) ||
        !nearPrice(Number(t.price), price) || !near(Number(t.leverage), context.leverage!))) throw new Error("开仓交易已归属其他仓位或与实际成交冲突");
    const positions = await tx.execute({ sql: "SELECT * FROM positions WHERE position_uid=? OR (symbol=? AND side=? AND ABS(CAST(quantity AS REAL))>0)", args: [positionUid, intent.symbol, signal.side] });
    const identity = ["position_uid", "exchange", "exchange_position_key", "symbol", "side", "entry_order_id", "risk_profile", "time_horizon", "opened_strategy"] as const;
    if (positions.rows.length > 1 || positions.rows.some(p => identity.some(key => p[key] !== snapshot[key]) ||
        !nearPrice(Number(p.entry_price), price) || !near(Number(p.leverage), context.leverage!) || !Number.isFinite(Number(p.quantity)) || Number(p.quantity) <= 0 || Number(p.quantity) > qty + 1e-10))
      throw new Error("恢复开仓与已有逻辑仓位身份、成本或数量冲突");
    for (const position of positions.rows) {
      const note = JSON.parse(String(position.intent_note)).multiQuant, expected = JSON.parse(snapshot.intent_note).multiQuant;
      if (!note || note.environment?.id !== environment.id || note.execution !== intent.execution || note.strategy !== signal.strategy ||
          note.version !== signal.version || note.signalId !== expected.signalId)
        throw new Error("恢复开仓与已有策略或账户凭据冲突");
    }
    const closes = (await tx.execute({ sql: "SELECT * FROM trades WHERE position_uid=? AND type='close' AND status='filled'", args: [positionUid] })).rows;
    const closed = closes.reduce((sum, trade) => sum + Number(trade.quantity), 0);
    if (!Number.isFinite(closed) || closed < 0 || closed > qty + 1e-10) throw new Error("恢复开仓的已有平仓数量无效");
    closedReplay = !positions.rows.length && closes.length > 0 && near(closed, qty);
    if (closedReplay && (!existing.rows.length || exchangeSize !== 0)) throw new Error("已关闭仓位与原始开仓凭据或交易所状态冲突");
    if (!positions.rows.length && !closedReplay) {
      const restored = { ...snapshot, quantity: qty - closed };
      const columns = Object.keys(restored);
      await tx.execute({ sql: `INSERT INTO positions(${columns.join(",")}) VALUES(${columns.map(()=>"?").join(",")})`, args: Object.values(restored) });
    }
    if (existing.rows.length && !closedReplay) await tx.execute({ sql: "UPDATE trades SET fee=?,timestamp=? WHERE id=?", args: [fee,openedAt,existing.rows[0].id] });
    else if (closedReplay && !near(Number(existing.rows[0].fee), fee)) throw new Error("已关闭仓位的入场费用凭据冲突");
    else if (!existing.rows.length) await tx.execute({ sql: "INSERT INTO trades(order_id,symbol,position_uid,time_horizon,risk_profile,side,type,price,quantity,leverage,fee,timestamp,status) VALUES(?,?,?,'scalp','scalp',?,'open',?,?,?,?,?,'filled')",
      args: [orderId,intent.symbol,positionUid,signal.side,price,qty,context.leverage!,fee,openedAt] });
    for (const fill of fills) {
      const old = await tx.execute({ sql: "SELECT * FROM quant_exchange_fills WHERE environment=? AND contract=? AND fill_id=?", args: [environment.id,request.contract,fill.id] });
      if (old.rows.length && (old.rows[0].position_uid !== positionUid || old.rows[0].payload !== JSON.stringify(fill))) throw new Error("开仓成交已有冲突归属");
      const prior=old.rows[0];
      if (closedReplay && !prior) throw new Error("已关闭仓位缺少原始开仓逐笔归属");
      if(prior&&(prior.order_id!==orderId||prior.timestamp!==fill.timestamp||prior.risk_profile!=="scalp"||prior.type!=="open"||prior.pnl!==null))
        throw new Error("开仓成交字段与原始凭据不一致");
      if(!prior)await tx.execute({ sql: "INSERT INTO quant_exchange_fills(environment,contract,fill_id,position_uid,order_id,payload,timestamp,risk_profile,type,pnl) VALUES(?,?,?,?,?,?,?,'scalp','open',NULL)",
        args: [environment.id,request.contract,fill.id,positionUid,orderId,JSON.stringify(fill),fill.timestamp] });
    }
    await recoverEntrySizingAudit(tx,context.sizingAuditId,context.riskSizing,{quantity:qty*multiplier,price,leverage:context.leverage!,orderId,positionUid,
      message:forceClose?`成交已确认，风险超限触发保护：${forceClose}`:undefined});
    await tx.commit();
  } finally { tx.close(); }
  return { position: closedReplay ? snapshot : (await db.execute({ sql: "SELECT * FROM positions WHERE position_uid=?", args: [positionUid] })).rows[0], forceClose, closedReplay };
}

/** Resume accounting/protection only. Never resubmit the original order, and never clear an account halt. */
export async function recoverQuantOrders(db: Client, client: IExchangeClient): Promise<Array<{ id: string; status: string; reason?: string }>> {
  const pending = await pendingQuantOrders(db), results: Array<{ id: string; status: string; reason?: string }> = [];
  if (!pending.length) return results;
  await bindRuntimeOwner(db);
  await initQuantStorage(db);
  for (const captured of pending) {
    const release = tryAcquireTradeExecution(captured.symbol, false);
    if (!release) continue;
    let environmentValid = false;
    let recoveringAddition = false;
    let scopedReduction = false;
    let openingHaltReason: string | undefined;
    try {
      const intent = (await pendingQuantOrders(db, captured.symbol)).find(i => i.client_order_id === captured.client_order_id);
      if (!intent) continue;
      const context: QuantOrderContext = JSON.parse(intent.context_json), request = JSON.parse(intent.request_json);
      scopedReduction = intent.action === "close" && !!context.nativeReductionId;
      if (intent.action === "close" && context.nativeReductionId && intent.status === "prepared") {
        // Race the adapter's final claim, never roll a sent order back to unsent.
        if (intent.environment !== quantEnvironment().id) continue;
        const aborted = await db.execute({sql:`UPDATE quant_order_intents SET status='aborted',updated_at=?
          WHERE client_order_id=? AND status='prepared'`,args:[new Date().toISOString(),intent.client_order_id]});
        if (aborted.rowsAffected) results.push({id:intent.client_order_id,status:"aborted"});
        continue;
      }
      assertPoolExitCheckpoint(intent,context);
      if(context.multiTargetExit) validateMultiTargetExit(context,request,intent.environment,intent.symbol);
      if (context.legacyClose) {
        assertLegacyCloseEnvironment(intent.execution, intent.environment);
        validateLegacyClose(context, request, intent.symbol);
      } else {
        assertQuantEnvironment(intent.execution, intent.environment);
      }
      const cycleOwner = context.positionCycleCandidateId ? await (async () => {
        if ((intent.action !== "close" && !context.positionAddition) || !context.position || context.position.symbol !== intent.symbol)
          throw new Error("候选平仓日志缺少一致的仓位上下文");
        const owner = await findPositionCycleOwner(db, context.position, context.positionCycleCandidateId, true);
        if (owner?.environment.id !== intent.environment) throw new Error("候选平仓日志与原始账户归属不一致");
        return owner;
      })() : undefined;
      if (context.positionPool) {
        validatePositionPoolPlan(context.positionPool);
        if (intent.action !== "close" || context.positionPool.environment.id !== intent.environment || context.positionPool.symbol !== intent.symbol)
          throw new Error("合并仓位恢复环境与委托不一致");
      }
      if (context.positionAddition) {
        if(intent.action!=="open") throw new Error("加仓恢复动作与日志不一致");
        validatePositionAddition(context,request,intent.environment,intent.symbol);
        recoveringAddition = true;
        openingHaltReason = `unknown_add_order:${intent.symbol}:${intent.client_order_id}`;
      }
      if (context.manualOpen) {
        if (intent.action !== "open") throw new Error("手动开仓恢复动作与日志不一致");
        const { validateManualOpenSnapshot } = await import("../services/cryptoOrderGateway");
        validateManualOpenSnapshot(context, request, intent.symbol);
      }
      if (!cycleOwner && !context.positionPool && !context.emergencyPool && !context.positionAddition && !context.multiTargetExit && !context.keltner && !context.legacyClose && !context.manualOpen) {
        const binding = await db.execute("SELECT value FROM system_config WHERE key='quant:execution_environment'");
        if (JSON.parse(String(binding.rows[0]?.value)).id !== intent.environment) throw new Error("订单恢复账户与账本绑定不一致");
      }
      environmentValid = true;
      if (intent.action === "open" && (context.signal || context.keltner || context.manualOpen) && !context.positionAddition)
        openingHaltReason = `unknown_open_order:${intent.symbol}:${intent.client_order_id}`;
      const batch = await recoverEmergencyPoolBatch(db,client,intent,(tx,context,orderId)=>finishActionIntent(tx,context,'committed',orderId));
      if (batch) {
        try { await ensureNativeProtection(db,client); }
        catch(error) { await latchAccountHalt(db,`pool_recovery_protection:${intent.symbol}:${String(error)}`,true); }
        results.push(...batch.map(id=>({id,status:'completed'})));continue;
      }
      if (intent.status === "prepared") {
        await finishActionIntent(db, context, "failed");
        await auditRecoveredOpen(db, intent, context, "blocked", { success: false, reasonCode: "submission_not_started" });
        await updateQuantOrder(db, intent.client_order_id, "aborted");
        results.push({ id: intent.client_order_id, status: "aborted" }); continue;
      }
      let order;
      try { order = await queryWithSubmissionReceipt(db, intent, () => intent.order_id ? client.getOrder(intent.order_id, request.contract) : client.getOrderByClientId(intent.client_order_id, request.contract)); }
      catch (error) {
        if (!await recoverNativeCloseRace(db,client,intent,error)) throw error;
        results.push({id:intent.client_order_id,status:"unfilled",reason:"已核验原生保护单先行全平并完成记账"});continue;
      }
      const checkAdditionOwner = (receipt: {clientOrderId?: string}) => {
        if (recoveringAddition && intent.environment.startsWith("binance:") && receipt?.clientOrderId &&
            receipt.clientOrderId !== intent.client_order_id) throw new Error("加仓恢复回报客户端标识不一致");
      };
      checkAdditionOwner(order);
      let parsed;
      if (context.externalObservedOrder?.receipt) {
        if (!context.positionPool || !intent.order_id) throw new Error("外部全平订单缺少冻结归属");
        const result = inspectExternalPoolClose(order, context.positionPool, intent.order_id, Math.abs(request.size));
        if (JSON.stringify(result.receipt) !== JSON.stringify(context.externalObservedOrder.receipt) || result.request.size !== request.size)
          throw new Error("外部全平终态凭据发生变化");
        parsed = result.observed;
      } else parsed = inspectRecoveryOrder(order, request, intent.order_id);
      const orderId = parsed.id;
      await updateQuantOrder(db, intent.client_order_id, "acknowledged", orderId);
      await recordQuantOrderObservation(db, intent, parsed);
      if (context.externalObservedOrder && (!parsed.isTerminal || context.externalObservedOrder.orderId !== orderId))
        throw new Error("外部已终结订单回报发生变化，仅允许核对，禁止撤单或重发");
      if (!parsed.isTerminal) {
        const age = Date.now() - Date.parse(intent.created_at);
        if (intent.action === "close" && request.reduceOnly === true && request.price === 0 &&
            age >= 0 && age < MARKET_REDUCTION_RECOVERY_GRACE_MS) {
          results.push({ id: intent.client_order_id, status: "acknowledged" });
          continue;
        }
        await client.cancelOrder(orderId, request.contract);
        order = await client.getOrder(orderId, request.contract);
        checkAdditionOwner(order);
        parsed = inspectRecoveryOrder(order, request, orderId);
        await recordQuantOrderObservation(db, intent, parsed);
      }
      if (!parsed.isTerminal) throw new Error("订单尚未终结或数量回报不可核验");
      if (parsed.filledSize === 0) {
        // A later exchange response must not erase positive evidence already persisted before a crash.
        const evidence = await db.execute({ sql: `SELECT 1 FROM quant_exchange_fills WHERE environment=? AND contract=? AND order_id=?
          UNION ALL SELECT 1 FROM trades WHERE symbol=? AND order_id=? AND ABS(CAST(quantity AS REAL))>0 LIMIT 1`,
          args: [intent.environment, request.contract, orderId, intent.symbol, orderId] });
        if (intent.status === "accounting" || evidence.rows.length) throw new Error("零成交回报与已有成交凭据冲突，继续核对");
        await finishActionIntent(db, context, "failed", orderId);
        await auditRecoveredOpen(db, intent, context, "blocked", { success: false, orderId, reasonCode: "confirmed_unfilled" });
        await updateQuantOrder(db, intent.client_order_id, "unfilled", orderId);
        results.push({ id: intent.client_order_id, status: "unfilled" }); continue;
      }
      await updateQuantOrder(db, intent.client_order_id, "accounting", orderId);
      if (context.legacyClose) {
        const evidence = parseLegacyCloseFill(order);
        await settleLegacyClose(db, client, intent, { id: orderId, quantity: parsed.filledSize,
          price: evidence.fillPrice, status: evidence.internalStatus });
        try { await ensureNativeProtection(db, client); }
        catch (error) {
          if (!isTransientProtectionReadError(error)) {
            await latchAccountHalt(db, `legacy_close_protection:${intent.symbol}:${String(error)}`, true);
          }
        }
        results.push({ id: intent.client_order_id, status: "completed" });
        continue;
      }
      if (context.keltner) {
        const {settleKeltnerEntry}=await import("../services/midTermTrendEngine");
        await settleKeltnerEntry(db,client,intent,orderId,parsed.filledSize);
        results.push({id:intent.client_order_id,status:"completed"});continue;
      }
      if (context.manualOpen) {
        const { settleRecoveredManualOpen } = await import("../services/cryptoOrderGateway");
        await settleRecoveredManualOpen(db, client, intent, orderId, parsed.filledSize);
        await finishActionIntent(db, context, "committed", orderId);
        results.push({ id: intent.client_order_id, status: "completed" });
        continue;
      }
      if(context.multiTargetExit) {
        await settleMultiTargetPoolExit(db,client,intent,orderId,parsed.filledSize);
        try {await ensureNativeProtection(db,client);}
        catch(error) {
          if (!isTransientProtectionReadError(error)) {
            await latchAccountHalt(db,`multi_target_recovery_protection:${intent.symbol}:${String(error)}`,true);
          }
        }
        await updateQuantOrder(db,intent.client_order_id,"completed",orderId);
        results.push({id:intent.client_order_id,status:"completed"});continue;
      }
      if (context.positionAddition) {
        const result=await settlePositionAddition(db,client,intent,orderId,parsed.filledSize);
        await finalizePositionAddition(db,client,intent,result);
        results.push({id:intent.client_order_id,status:"completed"});continue;
      }
      if (context.positionPool || context.emergencyPool) {
        await settlePositionPoolClose(db, client, intent, orderId, parsed.filledSize);
        await finishActionIntent(db, context, "committed", orderId);
        try { await ensureNativeProtection(db, client); }
        catch (error) {
          if (!isTransientProtectionReadError(error)) {
            await latchAccountHalt(db, `pool_recovery_protection:${intent.symbol}:${String(error)}`, true);
          }
        }
        await updateQuantOrder(db, intent.client_order_id, "completed", orderId);
        results.push({ id: intent.client_order_id, status: "completed" }); continue;
      }
      const restored = intent.action === "open" ? await restoreOpen(db, client, intent, context, orderId, parsed.filledSize) : undefined;
      let closedQuantReplay = restored?.closedReplay === true;
      const fresh = intent.action === "close" && request.reduceOnly === true
        ? await readExitContractPositions(client, request.contract)
        : await client.getPositions(2, { forceRefresh: true });
      validateExchangePositions(fresh);
      const side = restored?.position?.side ?? context.position?.side;
      const currentSize = fresh.filter(p => p.contract === request.contract &&
        (String(p.positionSide || p.posSide || "").toLowerCase() === "short" || Number(p.size)<0 ? "short" : "long") === side)
        .reduce((n,p) => n + Math.abs(Number(p.size)),0);
      if (!cycleOwner && intent.action === "close" && context.position && currentSize === 0) {
        const current = await db.execute({ sql: "SELECT position_uid FROM positions WHERE position_uid=?", args: [String(context.position.position_uid)] });
        const proof = await db.execute({ sql: "SELECT fill_id FROM quant_exchange_fills WHERE environment=? AND contract=? AND position_uid=? AND order_id=? AND type='close' LIMIT 1",
          args: [intent.environment, request.contract, String(context.position.position_uid), orderId] });
        closedQuantReplay = !current.rows.length && proof.rows.length > 0;
      }
      // A committed candidate settlement already removed its position. Revalidate its immutable fills
      // without resurrecting that position if the process died before completing the journal.
      const position = restored?.position ?? (cycleOwner?.candidate.status === "closed_feedback" || closedQuantReplay ? context.position :
        context.position ? await restoreQuantPositionSnapshot(db, context.position) : undefined);
      if (!position) throw new Error("订单恢复缺少逻辑仓位快照");
      if (currentSize > 0 && restored?.forceClose) await latchAccountHalt(db, `quant_recovered_risk:${intent.symbol}:${restored.forceClose}`, true);
      {
        const settlement = await settleOwnedPositionChange({ dbClient: db, exchangeClient: client, locals: [position], exchangeSize: currentSize,
          expectedOrder: { id: orderId, type: intent.action, quantity: parsed.filledSize }, closedQuantReplay });
        if (!settlement.settled) throw new Error(settlement.reason);
      }
      await finishActionIntent(db, context, "committed", orderId);
      await auditRecoveredOpen(db, intent, context, "opened", { success: true, orderId, positionUid: position.position_uid, size: parsed.filledSize });
      try { await ensureNativeProtection(db, client); }
      catch (error) {
        if (!isTransientProtectionReadError(error)) {
          await latchAccountHalt(db, `quant_recovery_protection:${intent.symbol}:${String(error)}`, true);
        }
      }
      await updateQuantOrder(db, intent.client_order_id, "completed", orderId);
      results.push({ id: intent.client_order_id, status: "completed" });
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      if (captured.status === "prepared")
        await db.execute({sql:"UPDATE quant_order_intents SET last_error=? WHERE client_order_id=? AND status='prepared'",
          args:[reason,captured.client_order_id]});
      else if (scopedReduction) {
        // A concurrent POST response may have proved rejection during lookup.
        const changed=await db.execute({sql:`UPDATE quant_order_intents SET status='uncertain',last_error=?,updated_at=?
          WHERE client_order_id=? AND status NOT IN ('aborted','unfilled','completed')`,
          args:[reason,new Date().toISOString(),captured.client_order_id]});
        if (!changed.rowsAffected) continue;
      } else await updateQuantOrder(db, captured.client_order_id, "uncertain", undefined, reason);
      await latchAccountHalt(db, openingHaltReason ?? `quant_order_recovery:${captured.symbol}:${reason}`);
      // Even if order history lags, protect exchange-visible exposure using existing account hard stops.
      if (environmentValid && recoveringAddition) {
        await verifyAdditionProtection(db,client,captured);
      } else if (environmentValid) {
        try { await ensureNativeProtection(db, client); }
        catch (protectionError) {
          if (!isTransientProtectionReadError(protectionError)) {
            await latchAccountHalt(db, `quant_recovery_protection:${captured.symbol}:${String(protectionError)}`, true);
          }
        }
      }
      results.push({ id: captured.client_order_id, status: "uncertain", reason });
    } finally { release(); }
  }
  return results;
}
