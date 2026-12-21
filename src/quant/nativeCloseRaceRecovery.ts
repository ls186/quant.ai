import { validateMultiTargetExit } from "./multiTargetPoolExit";
import { MAX_EXCHANGE_CLOCK_SKEW_MS } from "../marketDiscovery/quality";
import { getChinaTimeISO } from "../utils/timeUtils";
import type { Client } from "@libsql/client";
import type { IExchangeClient } from "../services/exchangeClient";
import { OrderLookupNotFoundError } from "../services/orderLookupNotFound";
import { initNativeProtectionJournal } from "../services/nativeProtectionJournal";
import { getAccountHalt } from "../services/accountSafety";
import { proveNativeExit } from "./nativeExitEvidence";
import { assertQuantEnvironment } from "./environment";
import { pendingQuantOrders, type QuantOrderIntent, type QuantOrderContext } from "./orderJournal";
import { settleFullPoolExternalClose } from "./fullPoolExternalClose";
import type { ExecutionFill } from "../services/executionFills";
import { provePositionFillLedger } from "./positionFillLedger";
import { settleOwnedPositionChange } from "./fillReconciliation";

const near = (a: number, b: number) =>
  Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) <= Math.max(1e-10, Math.abs(b) * 1e-9);

/** Narrow recovery for a native full exit that preceded an unidentified market close.
 * Requires a complete lifetime fill ledger and two explicit missing-order reads.
 * Never labels absence as a rejected submission, transfers the native order to the
 * missing intent, submits/cancels an order, or clears the account halt.
 * Caller owns the shared symbol lock. Settlement is idempotent after a crash.
 */
export async function recoverNativeCloseRace(
  db: Client,
  client: IExchangeClient,
  intent: QuantOrderIntent,
  error: unknown,
): Promise<boolean> {
  if (
    !(error instanceof OrderLookupNotFoundError) ||
    !["okx", "binance", "gate"].includes(error.exchange) ||
    error.clientOrderId !== intent.client_order_id ||
    intent.action !== "close" ||
    intent.order_id ||
    !["submitted", "uncertain"].includes(intent.status)
  )
    return false;
  const environment = assertQuantEnvironment(intent.execution, intent.environment);
  if (environment.exchange !== error.exchange) return false;
  const context: QuantOrderContext = JSON.parse(intent.context_json),
    request = JSON.parse(intent.request_json);
  const position = context.position,
    contract = `${intent.symbol}_USDT`;
  const legacy =
    !!context.legacyClose &&
    !String(position?.opened_strategy).startsWith("multi_quant:") &&
    !context.multiTargetExit &&
    context.legacyClose.side === position?.side &&
    near(context.legacyClose.quantity, Number(position?.quantity)) &&
    near(context.legacyClose.entryPrice, Number(position?.entry_price));
  const multi = context.multiTargetExit && validateMultiTargetExit(context, request, intent.environment, intent.symbol);
  const plan = context.positionPool ?? (multi && { ...multi.pool, targetPositionUid: multi.targets[0].positionUid });
  const pool = plan ?? context.emergencyPool;
  if (
    !position ||
    context.positionAddition ||
    ((pool || context.positionCycleCandidateId) && legacy) ||
    (pool && environment.exchange === "gate") ||
    context.externalObservedOrder ||
    (!legacy &&
      !pool &&
      !context.positionCycleCandidateId &&
      !String(position.opened_strategy).startsWith("multi_quant:")) ||
    request.contract !== contract ||
    error.contract !== contract ||
    request.reduceOnly !== true ||
    (request.price !== undefined && request.price !== 0) ||
    !Number.isFinite(request.size) ||
    request.size === 0 ||
    position.symbol !== intent.symbol ||
    position.exchange !== environment.exchange ||
    !["long", "short"].includes(String(position.side)) ||
    Math.sign(request.size) !== (position.side === "short" ? 1 : -1) ||
    !(Number(position.quantity) > 0) ||
    Math.abs(request.size) > (multi?.pool.exchangeQuantity ?? Number(position.quantity)) ||
    (request.clientOrderId && request.clientOrderId !== intent.client_order_id)
  )
    return false;
  const createdAt = Date.parse(intent.created_at),
    startedAt = Date.now();
  if (!Number.isSafeInteger(createdAt) || startedAt - createdAt < 120000) return false;
  const halt = await getAccountHalt(db);
  if (!halt) throw new Error("原生全平竞态恢复要求账户保持熔断");
  // Binance may trigger after the local intent is written but before the exchange rejects the close.

  const emergency = context.emergency === true && halt.closeRequired && Date.parse(halt.triggeredAt) <= createdAt;
  const incidentAt = emergency ? createdAt : Date.parse(halt.triggeredAt);
  const fillBoundary = emergency ? createdAt + 60000 : incidentAt + MAX_EXCHANGE_CLOCK_SKEW_MS;
  if (
    !emergency &&
    (halt.reason !== `unknown_close_order:${intent.symbol}:${intent.client_order_id}` ||
      !Number.isSafeInteger(incidentAt) ||
      incidentAt < createdAt)
  )
    return false;
  const pending = await pendingQuantOrders(db, intent.symbol);
  if (pending.length !== 1 || pending[0].client_order_id !== intent.client_order_id)
    throw new Error("原生全平竞态仍有其他待核对委托");
  const observations = await db.execute({
    sql: "SELECT 1 FROM quant_order_observations WHERE client_order_id=? LIMIT 1",
    args: [intent.client_order_id],
  });
  if (observations.rows.length) throw new Error("未知平仓已有订单回报凭据，不能按原生全平竞态恢复");
  const verify = async (closeId: string, closed: { fills: ExecutionFill[]; quantity: number; timestamp: string }) => {
    if (closed.fills.some((f) => f.timestamp > fillBoundary)) throw Error("原生成交晚于竞态边界");
    const { nativeClientId, algoId, takeProfit, stop } = await proveNativeExit(
      client,
      environment.exchange,
      contract,
      String(position.side),
      intent.client_order_id,
      closeId,
      closed,
      async (order) => {
        const okx = environment.exchange === "okx";
        if (okx && !order.algoId) throw Error("OKX 实际成交缺少策略委托编号");
        const firstFill = Math.min(...closed.fills.map((f) => f.timestamp));
        await initNativeProtectionJournal(db);
        const { rows } = await db.execute({
          sql: `SELECT order_id,client_id,status FROM native_protection_intents
            WHERE environment=? AND contract=? AND side=? AND created_at<=? AND ${okx ? "order_id" : "client_id"}=?`,
          args: [environment.id, contract, String(position.side), firstFill, okx ? order.algoId : order.clientOrderId],
        });
        if (rows.length) {
          if (rows.length !== 1 || !rows[0].order_id || !["verified", "closed"].includes(String(rows[0].status)))
            throw Error("缺少唯一同账户原生保护凭据");
          return { algoId: String(rows[0].order_id), parentClientId: String(rows[0].client_id), takeProfit: false };
        }
        const row = (
          await db.execute({
            sql: "SELECT value FROM system_config WHERE key=?",
            args: [`safety:native_tp:${contract}:${position.side}`],
          })
        ).rows[0];
        const tp = context.nativeTpAtClose ?? JSON.parse(String(row?.value ?? "null"));
        if (
          tp?.environment !== environment.id ||
          tp.contract !== contract ||
          tp.side !== position.side ||
          typeof tp.id !== "string" ||
          !tp.id ||
          !(Date.parse(tp.updatedAt) <= firstFill) ||
          (okx && order.algoId !== tp.id)
        )
          throw Error("缺少同账户原生退出凭据");
        return { algoId: tp.id, takeProfit: true };
      },
    );
    assertQuantEnvironment(intent.execution, intent.environment);
    const source = takeProfit ? "native_take_profit" : "native_stop";
    const proof = {
      protocol: 1,
      nativeSource: source,
      side: position.side,
      pool: !!pool,
      protection: stop,
      kind: `${environment.exchange}_native_close_race`,
      clientOrderId: intent.client_order_id,
      environment: intent.environment,
      haltTriggeredAt: halt.triggeredAt,
      positionUid: position.position_uid,
      nativeOrderId: closeId,
      nativeAlgoId: algoId,
      nativeClientOrderId: nativeClientId,
      quantity: closed.quantity,
      fillIds: closed.fills.map((f) => f.id),
      closedAt: closed.timestamp,
      intentCreatedAt: intent.created_at,
      checkedAt: new Date().toISOString(),
      originalLastError: intent.last_error,
      missingLookups: 2,
      openOrders: 0,
      conditionalOrders: 0,
      exchangePositionSize: 0,
    };
    const finalize = async (tx: Pick<Client, "execute">) => {
      assertQuantEnvironment(intent.execution, intent.environment);
      const activeHalt = JSON.parse(
        String(
          (await tx.execute("SELECT value FROM system_config WHERE key='safety:account_halt'")).rows[0]?.value ??
            "null",
        ),
      );
      if (
        activeHalt?.triggeredAt !== halt.triggeredAt ||
        activeHalt.reason !== halt.reason ||
        (await pendingQuantOrders(tx, intent.symbol)).length !== 1 ||
        (
          await tx.execute({
            sql: "SELECT 1 FROM quant_order_observations WHERE client_order_id=?",
            args: [intent.client_order_id],
          })
        ).rows.length ||
        (
          await tx.execute({
            sql: "SELECT 1 FROM quant_order_intents WHERE environment=? AND symbol=? AND order_id=? AND json_extract(context_json,'$.externalObservedOrder') IS NULL",
            args: [environment.id, intent.symbol, closeId],
          })
        ).rows.length
      )
        throw Error("原生订单已有其他归属或核验期间新增委托");
      const current = (
        await tx.execute({
          sql: "SELECT * FROM quant_order_intents WHERE client_order_id=?",
          args: [intent.client_order_id],
        })
      ).rows[0];
      if (
        !current ||
        current.created_at !== intent.created_at ||
        current.action !== "close" ||
        current.symbol !== intent.symbol ||
        current.execution !== intent.execution ||
        current.order_id ||
        current.environment !== intent.environment ||
        current.request_json !== intent.request_json ||
        current.context_json !== intent.context_json ||
        current.status !== intent.status
      )
        throw new Error("原生全平竞态核对期间委托记录发生变化");
      const stored = (
        await tx.execute({
          sql: "SELECT payload FROM quant_exchange_fills WHERE environment=? AND contract=? AND order_id=? AND type='close'",
          args: [environment.id, contract, closeId],
        })
      ).rows;
      const trades = (
        await tx.execute({
          sql: "SELECT position_uid,quantity,side FROM trades WHERE symbol=? AND order_id=? AND type='close' AND status='filled'",
          args: [intent.symbol, closeId],
        })
      ).rows;
      if (
        !trades.some((t) => t.position_uid === position.position_uid) ||
        trades.some((t) => t.side !== position.side || !(Number(t.quantity) > 0)) ||
        !near(
          trades.reduce((sum, t) => sum + Number(t.quantity), 0),
          closed.quantity,
        ) ||
        stored.length !== closed.fills.length ||
        closed.fills.some((f) => !stored.some((row) => row.payload === JSON.stringify(f)))
      )
        throw Error("核验期间原生成交发生变化");
      await tx.execute({
        sql: "UPDATE trades SET order_source=? WHERE symbol=? AND order_id=? AND type='close'",
        args: [source, intent.symbol, closeId],
      });
      await tx.execute({
        sql: "INSERT INTO quant_events(id,symbol,strategy,bar_close,execution,status,reason,payload,created_at) VALUES(?,?,?,?,?,?,?,?,?)",
        args: [
          `recovery:native-close:${intent.client_order_id}`,
          intent.symbol,
          String(position.opened_strategy),
          createdAt,
          intent.execution,
          "reconciled",
          "原生保护已先行全平，完整成交与空仓挂单核对后关闭未成交的普通平仓追踪；不认定原始请求被拒",
          JSON.stringify(proof),
          proof.checkedAt,
        ],
      });
      if (context.actionIntentId)
        await tx.execute({
          sql: "UPDATE position_action_intents SET status='failed',updated_at=? WHERE intent_id=?",
          args: [proof.checkedAt, context.actionIntentId],
        });
      await tx.execute({
        sql: "UPDATE quant_order_intents SET status='unfilled',last_error=NULL,updated_at=? WHERE client_order_id=?",
        args: [proof.checkedAt, intent.client_order_id],
      });
    };
    return { finalize, source };
  };
  const locals = (
    await db.execute({
      sql: "SELECT * FROM positions WHERE symbol=? AND ABS(CAST(quantity AS REAL))>0",
      args: [intent.symbol],
    })
  ).rows;
  if (pool) {
    const members =
      plan?.members ??
      context.emergencyPool!.rows.map((r) => ({
        positionUid: r.position_uid,
        entryOrderId: r.entry_order_id,
        quantity: Number(r.quantity),
      }));
    if (
      pool.environment.id !== environment.id ||
      pool.targetPositionUid !== position.position_uid ||
      members.length !== locals.length ||
      !locals.some(
        (r) =>
          r.position_uid === position.position_uid &&
          r.entry_order_id === position.entry_order_id &&
          near(Number(r.quantity), Number(position.quantity)),
      ) ||
      locals.some(
        (r) =>
          r.side !== position.side ||
          !members.some(
            (m) =>
              m.positionUid === r.position_uid &&
              m.entryOrderId === r.entry_order_id &&
              near(m.quantity, Number(r.quantity)),
          ),
      )
    )
      throw Error("共享仓快照与当前归属不一致");
    await settleFullPoolExternalClose(db, client, locals, undefined, {
      missingId: intent.client_order_id,
      verify: async (plan, exits) => {
        const ids = new Set(exits.map((f) => f.orderId));
        if (ids.size !== 1 || plan.environment.id !== environment.id) throw Error("共享仓原生成交归属不唯一");
        return verify(exits[0].orderId, {
          fills: exits,
          quantity: plan.exchangeQuantity,
          timestamp: new Date(Math.max(...exits.map((f) => f.timestamp))).toISOString(),
        });
      },
    });
    return true;
  }
  if (
    locals.length > 1 ||
    locals.some(
      (p) =>
        p.position_uid !== position.position_uid ||
        p.side !== position.side ||
        p.exchange !== environment.exchange ||
        p.opened_strategy !== position.opened_strategy ||
        p.risk_profile !== position.risk_profile ||
        p.entry_order_id !== position.entry_order_id ||
        !near(Number(p.quantity), Number(position.quantity)),
    )
  )
    throw new Error("原生全平竞态仓位归属或数量不唯一");
  const opens = (
    await db.execute({
      sql: "SELECT * FROM trades WHERE position_uid=? AND type='open' AND status='filled'",
      args: [String(position.position_uid)],
    })
  ).rows;
  if (!opens.some((r) => r.order_id === position.entry_order_id)) throw new Error("原生全平竞态缺少原始开仓");
  const startTime = Date.parse(String(position.opened_at)) - 60000,
    endTime = Date.now();
  const fills = await client.getExecutionFills(contract, { startTime, endTime });
  if (!Array.isArray(fills)) throw new Error("原生全平成交查询格式无效");
  const entry = fills.filter((f) => f.orderId === position.entry_order_id);
  if (!entry.length) throw new Error("原生全平竞态缺少开仓成交");
  const firstEntry = Math.min(...entry.map((f) => f.timestamp));
  if (fills.some((f) => !Number.isSafeInteger(f.timestamp))) throw Error("原生成交时间无效");
  const lifetime = fills.filter((f) => f.timestamp >= firstEntry);
  if (lifetime.some((f) => f.positionSide !== position.side)) throw new Error("原生全平竞态含其他方向或不明归属成交");
  const info = await client.getContractInfo(contract);
  const ledger = provePositionFillLedger({
    fills: lifetime,
    contract,
    side: position.side as "long" | "short",
    entryOrderId: String(position.entry_order_id),
    openings: opens.map((r) => ({ orderId: String(r.order_id), quantity: Number(r.quantity) })),
    startTime,
    endTime,
    multiplier: Number(info.quantoMultiplier ?? info.quanto_multiplier),
  });
  if (ledger.quantity !== 0 || !ledger.closeOrders.size) throw new Error("原生全平竞态缺少唯一完整全平成交");

  const [closeId, closed] = [...ledger.closeOrders].at(-1)!;
  if (
    legacy &&
    (!locals.length ||
      !near(ledger.entryPrice, Number(position.entry_price)) ||
      !near(Number(context.legacyClose!.multiplier), Number(info.quantoMultiplier ?? info.quanto_multiplier)))
  )
    throw Error("原生退出仓位成本或乘数不一致");
  if (!near(closed.quantity, Number(position.quantity)) || closed.fills.some((f) => f.timestamp > fillBoundary))
    throw new Error("原生全平成交时间不符合本次平仓竞态");
  const booked = (
    await db.execute({
      sql: "SELECT * FROM trades WHERE position_uid=? AND status='filled' ORDER BY id",
      args: [String(position.position_uid)],
    })
  ).rows;
  const prior = [...ledger.closeOrders].slice(0, -1);
  const firstClose = Math.min(...closed.fills.map((f) => f.timestamp));
  if (
    booked.length !== opens.length + prior.length ||
    new Set(booked.map((r) => r.order_id)).size !== booked.length ||
    booked.some((r) => {
      const group =
        r.type === "open"
          ? ledger.entries.get(String(r.order_id))
          : r.type === "close"
            ? ledger.closeOrders.get(String(r.order_id))
            : undefined;
      return (
        !group ||
        r.symbol !== intent.symbol ||
        r.side !== position.side ||
        !near(Number(r.quantity), group.quantity) ||
        !near(Number(r.price), group.price) ||
        group.fills.some((f) => f.timestamp >= firstClose)
      );
    })
  )
    throw Error("原生全平前的历史成交不唯一或与账本不符");
  const finish = await verify(closeId, closed);
  if (!legacy) {
    const result = await settleOwnedPositionChange({
      dbClient: db,
      exchangeClient: client,
      locals: [position],
      exchangeSize: 0,
      expectedOrder: { id: closeId, type: "close", quantity: closed.quantity },
      closedQuantReplay: locals.length === 0,
      nativeRace: { candidateId: context.positionCycleCandidateId, source: finish.source, finish: finish.finalize },
    });
    if (!result.settled) throw Error(result.reason);
    return true;
  }
  const tx = await db.transaction("write");
  try {
    const uid = String(position.position_uid);
    const snapshot = (
      await tx.execute({
        sql: "SELECT * FROM trades WHERE position_uid=? AND status='filled' ORDER BY id",
        args: [uid],
      })
    ).rows;
    if (
      JSON.stringify(snapshot) !== JSON.stringify(booked) ||
      (await tx.execute({ sql: "SELECT 1 FROM trades WHERE symbol=? AND order_id=?", args: [intent.symbol, closeId] }))
        .rows.length
    )
      throw Error("核验期间成交账本已变化");
    const deleted = await tx.execute({
      sql: `DELETE FROM positions WHERE position_uid=? AND symbol=? AND side=? AND quantity=? AND entry_order_id=?
        AND entry_price=? AND (SELECT COUNT(*) FROM positions WHERE symbol=? AND quantity<>0)=1`,
      args: [
        uid,
        intent.symbol,
        String(position.side),
        closed.quantity,
        String(position.entry_order_id),
        Number(position.entry_price),
        intent.symbol,
      ],
    });
    if (deleted.rowsAffected !== 1) throw Error("原生退出入账前持仓已变化");
    for (const f of closed.fills) {
      await tx.execute({
        sql: "INSERT INTO quant_exchange_fills(environment,contract,fill_id,position_uid,order_id,payload,timestamp,risk_profile,type,pnl) VALUES(?,?,?,?,?,?,?,?,'close',?)",
        args: [
          environment.id,
          contract,
          f.id,
          uid,
          closeId,
          JSON.stringify(f),
          f.timestamp,
          String(position.risk_profile),
          ledger.accounted.get(f.id)!.pnl,
        ],
      });
    }
    await tx.execute({
      sql: `INSERT INTO trades(order_id,symbol,position_uid,time_horizon,risk_profile,side,type,price,quantity,leverage,pnl,fee,timestamp,status,order_source,opened_strategy)
        VALUES(?,?,?,?,?,?,'close',?,?,?,?,?,?,'filled',?,?)`,
      args: [
        closeId,
        intent.symbol,
        uid,
        String(position.time_horizon),
        String(position.risk_profile),
        String(position.side),
        closed.price,
        closed.quantity,
        Number(position.leverage),
        closed.pnl,
        closed.fee,
        getChinaTimeISO(closed.timestamp),
        finish.source,
        String(position.opened_strategy),
      ],
    });
    await finish.finalize(tx);
    await tx.commit();
  } catch (err) {
    await tx.rollback().catch(() => {});
    throw err;
  } finally {
    tx.close();
  }
  return true;
}
