import { createLogger } from "../utils/loggerUtils";
import type { Client } from "@libsql/client";
import type { IExchangeClient } from "../services/exchangeClient";
import { confirmTerminalOrder, parseFilledOrder } from "../utils/orderUtils";
import { assertQuantEnvironment } from "./environment";
import { assertLegacyCloseEnvironment } from "./legacyCloseSettlement";
import { updateQuantOrder, type QuantOrderIntent, type QuantOrderRequest } from "./orderJournal";
import { inspectRecoveryOrder, recordQuantOrderObservation } from "./orderObservation";
import { queryWithSubmissionReceipt } from './submissionReceipt';

const logger = createLogger({name:"quant-order-confirmation",level:"info"});

/** Caller owns the symbol lock. Normal confirmation and restart recovery share durable fill evidence. */
export async function confirmQuantOrder(
  db: Client,
  client: Pick<IExchangeClient, "getOrder"> & Partial<Pick<IExchangeClient, "cancelOrder">>,
  intentId: string,
  fallbackPrice = 0,
  options?: { waitTtlMs?: number; pollIntervalMs?: number; maxAttempts?: number; retryDelayMs?: number },
) {
  const intent = (await db.execute({ sql: "SELECT * FROM quant_order_intents WHERE client_order_id=?", args: [intentId] })).rows[0] as unknown as QuantOrderIntent;
  if (!intent?.order_id || !["acknowledged", "uncertain", "accounting"].includes(intent.status))
    throw new Error("量化订单缺少可确认的持久委托");
  const request = JSON.parse(intent.request_json) as QuantOrderRequest;
  const readObservedOrder = async (orderId: string, contract?: string) => {
    const assertEnvironment = JSON.parse(intent.context_json).legacyClose ? assertLegacyCloseEnvironment : assertQuantEnvironment;
    assertEnvironment(intent.execution, intent.environment);
    const order = await queryWithSubmissionReceipt(db, intent, () => client.getOrder(orderId, contract));
    const observation = inspectRecoveryOrder(order, request, intent.order_id);
    await recordQuantOrderObservation(db, intent, observation);
    return order;
  };
  try {
    const waitTtlMs = options?.waitTtlMs ?? 0;
    if (request.tif?.toLowerCase() === "gtx" && Number.isFinite(waitTtlMs) && waitTtlMs > 0) {
      const pollMs = Math.max(20, Math.min(10_000, Math.floor(options?.pollIntervalMs ?? 3000)));
      const deadline = Date.now() + waitTtlMs;
      while (true) {
        try {
          const parsed = parseFilledOrder(await readObservedOrder(intent.order_id, request.contract), fallbackPrice);
          if (parsed.isTerminal) return parsed;
        } catch (pollErr) {
          if (Date.now() >= deadline) throw pollErr;
        }
        const remaining = deadline - Date.now();
        if (remaining <= 0) break;
        await new Promise(resolve => setTimeout(resolve, Math.min(pollMs, remaining)));
      }
      const started = Date.now();
      let cancelAck = false;
      if (client.cancelOrder) {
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
      let reads = 0;
      const evidence = () => ({contract:request.contract, orderId:intent.order_id, cancelAck, reads, durationMs:Date.now()-started});
      try {
        const result = await confirmTerminalOrder(
          { getOrder: async (id,contract) => { reads++; return readObservedOrder(id,contract); } },
          intent.order_id,
          request.contract,
          fallbackPrice,
          { maxAttempts: 8, retryDelayMs: pollMs >= 250 ? 500 : 20 },
        );
        logger.info({...evidence(),status:result.status,filled:result.filledSize},"GTX 到期委托终态已确认");
        return result;
      } catch (error) {
        logger.warn(evidence(),"GTX 到期委托终态仍待核验");
        throw error;
      }
    }
    const terminalOptions =
      options?.maxAttempts !== undefined || options?.retryDelayMs !== undefined
        ? { maxAttempts: options.maxAttempts, retryDelayMs: options.retryDelayMs }
        : undefined;
    return await confirmTerminalOrder(
      { getOrder: readObservedOrder },
      intent.order_id,
      request.contract,
      fallbackPrice,
      terminalOptions,
    );
  } catch (error) {
    await updateQuantOrder(db, intentId, "uncertain", intent.order_id, error instanceof Error ? error.message : String(error));
    throw error;
  }
}
