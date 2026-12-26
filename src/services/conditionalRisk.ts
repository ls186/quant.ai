import { readUnlessTerminal, terminalKeys } from "./nativeStopTerminal";
import { boundedPendingRead } from "./pendingOrderRisk";
import { currentRevision, snapshotStopRevisions, terminalKey } from "./nativeStopRevision";
import type { Client } from "@libsql/client";
import { quantEnvironment } from "../quant/environment";
import { exchangeIdentifier } from "../utils/exchangeIdentifier";
import { validateExchangePositions } from "../utils/positionStateUtils";
import { nativeProtectionView } from "./nativeProtectionView";
import { OrderNotSubmittedError } from "./orderSubmissionError";
import { binanceProtectiveStop, gateProtectiveStop, okxProtectiveStop, protectiveStopMatches } from "./protectiveStopDetails";
import { readTokenizedStockExecutionOwnership } from "./tokenizedStockOrderOwnership";

export interface ConditionalReader {
  getOpenConditionalOrders?: () => Promise<unknown>;
  getPositions?: (retries?: number, options?: { forceRefresh?: boolean }) => Promise<unknown>;
}

type Reason = "conditional_orders_unsupported" | "conditional_orders_unknown" |
  "conditional_orders_invalid" | "conditional_without_position" | "conditional_ownership_unverified";

export class ConditionalRiskError extends OrderNotSubmittedError {
  constructor(readonly reasonCode: Reason) { super(reasonCode); }
}

type Pointer = { contract: string; side: string; id: string; price: number; tp: boolean };

async function activePointers(db: Client, environment: string) {
  const config = await db.execute("SELECT key,value FROM system_config WHERE key GLOB 'safety:native_stop:*' OR key GLOB 'safety:native_tp:*'");
  const pointers: Pointer[] = [];
  for (const row of config.rows) {
    const key = String(row.key);
    const view = nativeProtectionView(key, row.value, environment);
    if (view && !JSON.parse(String(row.value)).pending)
      pointers.push({ ...view, tp: key.startsWith("safety:native_tp:") });
  }
  for (const p of (await readTokenizedStockExecutionOwnership(db, environment)).positions) {
    if (p.externalObserveOnly) continue;
    const { contract, side } = p;
    if (p.nativeStopOrderId && p.stopLoss)
      pointers.push({ contract, side, id: p.nativeStopOrderId, price: p.stopLoss, tp: false });
    if (p.nativeTpOrderId && p.takeProfit)
      pointers.push({ contract, side, id: p.nativeTpOrderId, price: p.takeProfit, tp: true });
  }
  return pointers;
}

// Parse the actual open list, never infer ownership from a reduce-only flag.
function matches(venue: string, raw: any, p: Pointer, size: number) {
  const { contract, id, side, price, tp } = p;
  const stop = venue === "binance" ? binanceProtectiveStop(raw, contract, id)
    : venue === "gate" ? gateProtectiveStop(raw, contract, id)
    : venue === "okx" ? okxProtectiveStop([raw], contract, id) : null;
  if (!stop?.active || stop.side !== side) return false;
  if (!tp) return protectiveStopMatches(stop, p) && stop.triggerPrice === price;
  if (venue === "okx") return raw.ordType === "trigger" && raw.state === "live" &&
    (raw.reduceOnly === true || raw.reduceOnly === "true") && raw.triggerPxType === "mark" &&
    Number(raw.orderPx) === -1 && Number(raw.triggerPx) === price && Number(raw.sz) === size;
  if (!stop.markPrice || !stop.closeAll || !stop.reduceOnly || stop.triggerPrice !== price) return false;
  return venue === "binance" ? stop.takeProfitMarket === true :
    raw.status === "open" && Number(raw.trigger.rule) === (side === "long" ? 1 : 2) &&
    Number(raw.trigger.strategy_type ?? raw.trigger.strategyType) === 0 &&
    Number(raw.initial.price) === 0 && raw.initial.tif === "ioc";
}

// Fence every relevant order for the whole local authorization, including a
// reservation commit. One indexed read covers all terminals and revisions.
function terminalBatch(db: Client, env: string, pointers: Pointer[],
  before: Awaited<ReturnType<typeof snapshotStopRevisions>>) {
  const items = pointers.map(p => ({
    id: p.id, keys: terminalKeys(env, p.contract, p.side, p.id),
    leg: terminalKey(env, p.contract, p.side), revision: before(p.contract),
  }));
  const keys = [...new Set(items.flatMap(item => item.keys))];
  const queryKeys = JSON.stringify([...keys, ...items.map(item => item.revision.key)]);
  const denied = () => new ConditionalRiskError("conditional_ownership_unverified");
  const protect = async (run: () => Promise<void>) => {
    if (!items.length) return run();
    const valid = await readUnlessTerminal(keys, async () => { await run(); return true; });
    if (!valid || items.some(({ leg, id, revision }) =>
      currentRevision(leg) === id || currentRevision(revision.key) !== revision.local)) throw denied();
  };
  const read = async (reader: Pick<Client, "execute">) => {
    if (!items.length) return;
    const rows = await reader.execute({
      sql: "SELECT key,value FROM system_config WHERE key IN (SELECT value FROM json_each(?))",
      args: [queryKeys],
    });
    const evidence = new Map(rows.rows.map(r => [String(r.key), String(r.value)]));
    for (const { keys, id, revision } of items) {
      if (keys.some(key => evidence.get(key) === id) ||
          (evidence.get(revision.key) ?? null) !== revision.shared) throw denied();
    }
  };
  return Object.assign(() => protect(() => read(db)), { protect, read });
}
export type TerminalBatch = ReturnType<typeof terminalBatch>;

/** Read-only, uncached. Call again inside the transport callback on every opening attempt. */
export async function assertConditionalRiskClear(db: Client, client: ConditionalReader) {
  const env = quantEnvironment();
  try {
    if (typeof client.getOpenConditionalOrders !== "function")
      throw new ConditionalRiskError("conditional_orders_unsupported");
    const before = await snapshotStopRevisions(db, env.id);
    const verified: Pointer[] = [];
    const orders = env.exchange === "okx"
      ? await boundedPendingRead(() => client.getOpenConditionalOrders!())
      : await client.getOpenConditionalOrders();
    if (!Array.isArray(orders)) throw new ConditionalRiskError("conditional_orders_invalid");
    if (orders.length) {
      const ids = new Set<string>();
      const rows = [];
      for (const raw of orders) {
        let id: string;
        try {
          const value = env.exchange === "gate" ? raw.id_string ?? raw.idString ?? raw.id : raw.algoId;
          if (typeof value !== "string" && typeof value !== "number") throw Error();
          id = exchangeIdentifier(value);
          if (!id.trim() || id.trim() !== id) throw Error();
        } catch { throw new ConditionalRiskError("conditional_orders_invalid"); }
        if (ids.has(id)) throw new ConditionalRiskError("conditional_orders_invalid");
        ids.add(id);
        rows.push({ raw, id });
      }
      const positions = await client.getPositions?.(2, { forceRefresh: true });
      validateExchangePositions(positions);
      const open = positions.filter(p => Number(p.size) !== 0);
      if (!open.length) throw new ConditionalRiskError("conditional_without_position");
      const pointers = await activePointers(db, env.id);
      for (const { raw, id } of rows) {
        const owned = pointers.filter(p => p.id === id);
        if (owned.length !== 1) throw new ConditionalRiskError("conditional_ownership_unverified");
        const p = owned[0];
        verified.push(p);
        const legs = open.filter(leg => leg.contract === p.contract &&
          (Number(leg.size) > 0 ? "long" : "short") === p.side &&
          (!leg.positionSide || ["both", "net", p.side].includes(String(leg.positionSide).toLowerCase())));
        if (legs.length !== 1) throw new ConditionalRiskError("conditional_without_position");
        if (!matches(env.exchange, raw, p, Math.abs(Number(legs[0].size))))
          throw new ConditionalRiskError("conditional_ownership_unverified");
      }
    }
    const verifyTerminals = terminalBatch(db, env.id, verified, before);
    await verifyTerminals();
    if (env.id !== quantEnvironment().id) throw new ConditionalRiskError("conditional_orders_unknown");
    return verifyTerminals;
  } catch (error) {
    if (error instanceof ConditionalRiskError) throw error;
    throw new ConditionalRiskError("conditional_orders_unknown");
  }
}
