import { createLogger } from "../utils/loggerUtils";
import type { Client } from "@libsql/client";
import type { IExchangeClient } from "../services/exchangeClient";
import { confirmTerminalOrder, parseFilledOrder } from "../utils/orderUtils";
import { assertQuantEnvironment } from "./environment";
import { assertLegacyCloseEnvironment } from "./legacyCloseSettlement";
import { updateQuantOrder, type QuantOrderContext, type QuantOrderIntent, type QuantOrderRequest } from "./orderJournal";
import { inspectRecoveryOrder, recordQuantOrderObservation } from "./orderObservation";
import { ExchangeReadUnavailableError } from "../services/exchangeReadFailure";
import { queryWithSubmissionReceipt } from './submissionReceipt';

const logger = createLogger({name:"quant-order-confirmation",level:"info"});

/** Caller owns the symbol lock. Normal confirmation and restart recovery share durable fill evidence. */
export async function confirmQuantOrder(
  db: Client,
  client: Pick<IExchangeClient, "getOrder"> & Partial<Pick<IExchangeClient, "cancelOrder" | "getOrderByClientId">>,
  intentId: string,
  fallbackPrice = 0,
  options?: { waitTtlMs?: number; pollIntervalMs?: number; maxAttempts?: number; retryDelayMs?: number },
) {
  const intent = (await db.execute({ sql: "SELECT * FROM quant_order_intents WHERE client_order_id=?", args: [intentId] })).rows[0] as unknown as QuantOrderIntent;
  if (!intent?.order_id || !["acknowledged", "uncertain", "accounting"].includes(intent.status))
    throw new Error("量化订单缺少可确认的持久委托");
  const request = JSON.parse(intent.request_json) as QuantOrderRequest;
  const startedAt = Date.now();
  let reads = 0, lookupLag = false;
  const context = JSON.parse(intent.context_json) as QuantOrderContext;
  let verifiedResting = false;
  const assertEnvironment = context.legacyClose ? assertLegacyCloseEnvironment : assertQuantEnvironment;
  const readObservedOrder = async (orderId: string, contract?: string) => {
    reads++;
    assertEnvironment(intent.execution, intent.environment);
    const order = await queryWithSubmissionReceipt(db, intent, () => client.getOrder(orderId, contract));
    // A conflicting observation revokes cancellation authority. A failed read alone does not.
    verifiedResting = false;
    if (intent.environment.startsWith("binance:") && order?.clientOrderId && order.clientOrderId !== intentId)
      throw new Error("委托回报客户端标识不一致");
    const observation = inspectRecoveryOrder(order, request, intent.order_id);
    await recordQuantOrderObservation(db, intent, observation);
    verifiedResting = !observation.isTerminal;
    return order;
  };
  // Only terminal polling may make one alternate read. Never infer a fill
  // from a missing order, and never resubmit a write on a lagging replica.
  const terminal = async (maxAttempts?: number, retryDelayMs?: number) => {
    let transientOnly = true;
    try {
      const result = await confirmTerminalOrder({getOrder: async (id, contract) => {
        try {
          const order = await readObservedOrder(id, contract);
          transientOnly = false;
          return order;
        } catch (error) {
          const lag = error instanceof ExchangeReadUnavailableError ||
            (error instanceof Error && /^Binance GET \/fapi\/v1\/order failed: 400 \(code -2013\)/.test(error.message));
          if (!lag) transientOnly = false;
          else lookupLag = true;
          throw error;
        }
      }}, intent.order_id!, request.contract, fallbackPrice, {maxAttempts,retryDelayMs});
      if (lookupLag) logger.info({intentId,reads,durationMs:Date.now()-startedAt},"委托查询短暂延迟，已核验订单终态");
      return result;
    } catch (error) {
      if (!transientOnly || !lookupLag || !client.getOrderByClientId ||
          !intent.environment.startsWith("binance:testnet:") || intent.execution !== "testnet" ||
          request.clientOrderId !== intentId) throw error;
      assertEnvironment(intent.execution,intent.environment);
      const found = await client.getOrderByClientId(intentId,request.contract);
      assertEnvironment(intent.execution,intent.environment);
      const observed = inspectRecoveryOrder(found, request, intent.order_id);
      const expectedSide = (request.size > 0) !== !!request.reduceOnly ? "long" : "short";
      if (found.clientOrderId !== intentId || (found.positionSide !== expectedSide && found.positionSide !== "net"))
        throw Error("客户端委托标识或持仓方向不一致");
      await recordQuantOrderObservation(db,intent,observed);
      if (!["finished","expired","cancelled","rejected"].includes(found.status) ||
          (found.status === "finished" && observed.filledSize !== Math.abs(observed.size)) ||
          (found.status === "rejected" && observed.filledSize !== 0) ||
          !observed.isTerminal || (observed.filledSize > 0 && !(Number.isFinite(Number(found.fill_price)) && Number(found.fill_price)>0)))
        throw Error("客户端委托回报未核验");
      logger.info({intentId,reads,durationMs:Date.now()-startedAt},"订单查询延迟，已按客户端标识交叉核验终态");
      return parseFilledOrder(found,0);
    }
  };
  try {
    const waitTtlMs = options?.waitTtlMs ?? 0;
    if (request.tif?.toLowerCase() === "gtx" && Number.isFinite(waitTtlMs) && waitTtlMs > 0) {
      const pollMs = Math.max(20, Math.min(10_000, Math.floor(options?.pollIntervalMs ?? 3000)));
      const boundedEntry = intent.action === "open" && context.config?.timeframe === "15m" &&
        context.signal?.strategy === "range_reversion" && !context.signal.validation;
      const now = Date.now();
      const preparedAt = Date.parse(intent.created_at);
      const expiry = context.signal?.expiresAt;
      // Confirmation may start well after dispatch. Never grant a new resting
      // window on delayed ACK, and never extend a signal into the next bar.
      const deadline = !boundedEntry ? now + waitTtlMs :
        Number.isFinite(preparedAt) && Number.isFinite(expiry)
          ? Math.min(now + waitTtlMs, preparedAt + waitTtlMs, expiry!) : now;
      while (true) {
        if (boundedEntry && verifiedResting && Date.now() >= deadline) break;
        try {
          const parsed = parseFilledOrder(await readObservedOrder(intent.order_id, request.contract), fallbackPrice);
          if (parsed.isTerminal) return parsed;
        } catch (pollErr) {
          const transient = pollErr instanceof ExchangeReadUnavailableError ||
            (pollErr instanceof Error && /^Binance GET \/fapi\/v1\/order failed: 400 \(code -2013\)/.test(pollErr.message));
          if (Date.now() >= deadline && !(verifiedResting && (boundedEntry || transient))) throw pollErr;
        }
        const remaining = deadline - Date.now();
        if (remaining <= 0) break;
        await new Promise(resolve => setTimeout(resolve, Math.min(pollMs, remaining)));
      }
      const started = Date.now();
      let cancelAck = false;
      if (client.cancelOrder) {
        if (boundedEntry) {
          if (!verifiedResting) throw new Error("量化挂单未核实，保留委托待核对");
          assertEnvironment(intent.execution, intent.environment);
        }
        try {
          await client.cancelOrder(intent.order_id, request.contract);
          cancelAck = true;
        } catch {
          // Benign if the order filled or expired right before cancel arrived; terminal read below proves final state.
        }
        if (pollMs >= 250) await new Promise(resolve => setTimeout(resolve, 250));
      }
      // After GTX TTL cancel, allow bounded read-after-cancel convergence (~3.5s) on testnet replicas
      // so a normal unfilled Maker cancel does not falsely latch unknown_open_order.
      reads = 0;
      const evidence = () => ({contract:request.contract, orderId:intent.order_id, cancelAck, reads, durationMs:Date.now()-started});
      try {
        const result = await terminal(8, pollMs >= 250 ? 500 : 20);
        logger.info({...evidence(),status:result.status,filled:result.filledSize},"GTX 到期委托终态已确认");
        return result;
      } catch (error) {
        logger.warn(evidence(),"GTX 到期委托终态仍待核验");
        throw error;
      }
    }
    return await terminal(options?.maxAttempts,options?.retryDelayMs);
  } catch (error) {
    logger.warn({intentId,reads,lookupLag,durationMs:Date.now()-startedAt},"委托终态仍无法核验，保留待对账状态");
    await updateQuantOrder(db, intentId, "uncertain", intent.order_id, error instanceof Error ? error.message : String(error));
    throw error;
  }
}
