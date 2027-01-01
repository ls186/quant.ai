import "./helpers/offlineTrading.mjs";
import "./helpers/verifiedBinance";
import assert from "node:assert/strict";
import { createClient } from "@libsql/client";

Object.assign(process.env, {
  EXCHANGE: "binance", BINANCE_USE_TESTNET: "true", BINANCE_USE_WEBSOCKET: "false",
  TOKENIZED_STOCK_MODULE_ENABLED: "true", TOKENIZED_STOCK_CONTRACT_ENABLED: "true",
  TOKENIZED_STOCK_CONTRACT_WATCHLIST: "SPAXUSDT,NVDXUSDT",
  TOKENIZED_STOCK_CONTRACT_EXECUTION_MODE: "testnet", TOKENIZED_STOCK_CONTRACT_BUDGET_USDT: "1000",
  TOKENIZED_STOCK_CONTRACT_MAX_LEVERAGE: "2", TOKENIZED_STOCK_CONTRACT_MAX_SYMBOL_MARGIN_PCT: "0.20",
  TOKENIZED_STOCK_CONTRACT_MAX_TOTAL_MARGIN_PCT: "0.40",
});
const actualNow = Date.now;
const now = Date.parse("2026-12-04T15:00:00Z");
Date.now = () => now;
const db = createClient({ url: process.env.DATABASE_URL! });
const { CREATE_TABLES_SQL } = await import("../../src/database/schema");
await db.executeMultiple(CREATE_TABLES_SQL);
const service = await import("../../src/services/tokenizedStockContractTradingService");
const { latchAccountHalt } = await import("../../src/services/accountSafety");
const { classifyTokenizedStockSession } = await import("../../src/services/tokenizedStockContractSession");
const input = {
  symbol: "SPAXUSDT", side: "long" as const, leverage: 2, marginUsdt: 50, confidence: 0.99,
  market: { price: 100 }, session: classifyTokenizedStockSession(new Date(now)),
};
const open = (key: string) => service.executeTokenizedStockContractOpen({ ...input, idempotencyKey: key }, { client });
const close = (positionId: string, key: string) =>
  service.executeTokenizedStockContractClose({ positionId, idempotencyKey: key }, { client });

type Request = { contract: string; size: number; reduceOnly?: boolean; clientOrderId?: string; beforeSend?: () => Promise<void> };
const orders = new Map<string, { id: string; request: Request }>();
let submissions = 0, exchangeQuantity = 0, failResponse = false, hideOrder = false, haltBeforeSend = false, wrongClientOrderId = false;
const detail = (order: {id: string; request: Request}) => ({
  id: order.id, clientOrderId: wrongClientOrderId ? "wrong-client-order" : order.request.clientOrderId, contract: order.request.contract, size: order.request.size, left: 0, status: "finished", fill_price: 0,
});
const client = {
  getFuturesAccount: async () => ({ total: "1000", unrealisedPnl: "0", available: "1000" }),
  getOpenConditionalOrders: async () => [],
  getPendingOrderRisk: async () => [],
  getPositions: async () => exchangeQuantity ? [{ contract: "SPAX_USDT", size: exchangeQuantity, positionSide: "LONG", leverage: 2 }] : [],
  getContractInfo: async () => ({ quantoMultiplier: 1, lotSize: 0.001, orderSizeMin: 0.001, orderSizeMax: 100, marketOrderSizeMax: 100 }),
  getFuturesTicker: async () => ({ last: 100, indexPrice: 100 }),
  getOrderBook: async () => ({ bids: [[99.99, 1000]], asks: [[100.01, 1000]] }),
  setLeverage: async () => ({ leverage: 2 }),
  getOrder: async (id: string) => detail(orders.get(id)!),
  getOrderByClientId: async (id: string) => {
    if (hideOrder) throw new Error("fixture: lookup unavailable");
    const order = [...orders.values()].find(row => row.request.clientOrderId === id);
    if (!order) throw new Error("fixture: missing order");
    return detail(order);
  },
  getExecutionFills: async (contract: string, range: { expectedOrder?: { id: string } }) => {
    const order = orders.get(range.expectedOrder!.id)!;
    return [{ id: order.id + "-fill", orderId: order.id, contract, positionSide: "long" as const,
      side: order.request.size > 0 ? "buy" as const : "sell" as const, quantity: Math.abs(order.request.size),
      price: 99, fee: 0.03, feeCurrency: "USDT", timestamp: now }];
  },
  placeOrder: async (request: Request) => {
    if (haltBeforeSend) await latchAccountHalt(db, "fixture_queued_account_halt", true);
    await request.beforeSend?.();
    if (submissions === 2) assert.equal(request.reduceOnly, true);
    const id = String(++submissions);
    exchangeQuantity += request.size;
    orders.set(id, { id, request });
    if (failResponse) throw new Error("fixture: transport lost response after exchange accepted");
    return { id };
  },
};

try {
  for (const [key, reason] of [
    ["TOKENIZED_STOCK_CONTRACT_MAX_CONCURRENT_POSITIONS", "max_concurrent_positions"],
    ["TOKENIZED_STOCK_CONTRACT_RESTING_MAX_CONCURRENT", "max_concurrent_resting_orders"],
  ]) {
    // An active entry is discovered and the configured slot limit shrinks while
    // the adapter is waiting. The preparing row for this very request is not a second slot.
    let queued = false, sent = false;
    const blockedLimit = await service.placeTokenizedStockRestingOrder({
      ...input, limitPrice: 99.95, stopLoss: 95, source: "dashboard_manual_gtx",
    }, {
      nowMs: now,
      client: { ...client, placeOrder: async (request: Request) => {
        await request.beforeSend!();
        await db.execute(`INSERT INTO tokenized_stock_resting_orders
          (id,environment,execution_mode,symbol,contract,side,limit_price,quantity,leverage,margin_usdt,notional_usdt,stop_loss,invalidation_price,runaway_price,ttl_minutes,expires_at,source,status,created_at,updated_at)
          SELECT 'other-pending',environment,execution_mode,'NVDXUSDT','NVDX_USDT',side,limit_price,quantity,leverage,margin_usdt,notional_usdt,stop_loss,invalidation_price,runaway_price,ttl_minutes,expires_at,'dashboard_manual','uncertain',created_at,updated_at
          FROM tokenized_stock_resting_orders WHERE status='preparing'`);
        await request.beforeSend!();
        await db.execute({ sql: "INSERT INTO system_config(key,value,updated_at) VALUES(?, '1',datetime('now'))", args: ["runtime:" + key] });
        queued = true;
        await request.beforeSend!();
        sent = true;
        return {id:"should-not-send", status:"new"};
      } },
    });
    assert.equal(queued, true, blockedLimit.message);
    assert.equal(sent, false, "the queued GTX request must recheck both current limits");
    assert.equal(blockedLimit.success, false);
    assert.equal(blockedLimit.reasonCode, reason);
    assert.deepEqual((await db.execute("SELECT status FROM tokenized_stock_resting_orders ORDER BY status")).rows.map(r=>r.status), ["failed","uncertain"]);
    await db.execute({sql:"DELETE FROM system_config WHERE key=?", args:["runtime:" + key]});
    await db.execute("DELETE FROM tokenized_stock_resting_orders");
  }

  // A manual equity fill may already be on the exchange before the local
  // reconciliation loop sees it. Both entry paths must wait for reconciliation.
  let dispatched = false;
  const staleClient = {
    ...client,
    getPositions: async () => ["NVDA_USDT", "TSLA_USDT"].map(contract =>
      ({contract, size: 1, positionSide: "LONG", leverage: 2})),
    placeOrder: async (request: Request) => {
      await request.beforeSend!();
      dispatched = true;
      return {id:"unexpected", status:"new"};
    },
  };
  const untracked = await service.placeTokenizedStockRestingOrder({
    ...input, limitPrice: 99.95, stopLoss: 95, source: "dashboard_manual_gtx",
  }, { client: staleClient, nowMs: now });
  assert.equal(dispatched, false);
  assert.equal(untracked.success, false);
  assert.equal(untracked.reasonCode, "equity_position_recheck");
  const untrackedMarket = await service.executeTokenizedStockContractOpen(
    {...input, idempotencyKey:"external-market"}, {client:staleClient});
  assert.equal(untrackedMarket.success, false);
  assert.match(untrackedMarket.message, /交易所美股持仓/);
  assert.equal(dispatched, false);

  // A transport retry must re-read the live limit even inside one simulated millisecond.
  let retried = false;
  const tightened = await service.executeTokenizedStockContractOpen({ ...input, idempotencyKey: "limit-retry" }, {
    client: {
      ...client,
      getFuturesAccount: async () => ({ total: "1000", unrealisedPnl: "0", available: "170" }),
      placeOrder: async (request: Request) => {
        await request.beforeSend!();
        await db.execute("INSERT OR REPLACE INTO system_config(key,value,updated_at) VALUES('runtime:ACCOUNT_GLOBAL_MAX_COMBINED_MARGIN_PCT','0.85',datetime('now'))");
        retried = true;
        return client.placeOrder(request);
      },
    },
  });
  assert.equal(retried, true, tightened.message);
  assert.equal(tightened.success, false);
  assert.match(String(tightened.message), /88.0%.*85%/);
  assert.equal(submissions, 0);
  await db.execute("DELETE FROM system_config WHERE key='runtime:ACCOUNT_GLOBAL_MAX_COMBINED_MARGIN_PCT'");
  haltBeforeSend = true;
  assert.equal((await open("halted")).success, false, "halt committed inside the adapter must block send");
  assert.equal(submissions, 0);
  haltBeforeSend = false;
  await db.execute("DELETE FROM system_config WHERE key='safety:account_halt'");

  process.env.BINANCE_USE_TESTNET = "false";
  assert.equal((await open("wrong-network")).success, false, "mode must match the actual configured account");
  assert.equal(submissions, 0);
  process.env.BINANCE_USE_TESTNET = "true";

  failResponse = true;
  hideOrder = true;
  const [unknown, concurrentOpen] = await Promise.all([open("same-open"), open("same-open")]);
  assert.equal(concurrentOpen.success, false);
  assert.equal(unknown.success, false, "an ambiguous exchange outcome remains pending");
  assert.equal(submissions, 1);
  assert.equal((await open("same-open")).success, false);
  assert.equal(submissions, 1, "same-key retry must not resubmit");
  failResponse = false;
  hideOrder = false;
  // Load the service with no previous invocation state and recover from the same durable database.
  const restarted: typeof service = await import(new URL("../../src/services/tokenizedStockContractTradingService.ts?restart", import.meta.url).href);
  const results = await restarted.recoverTokenizedStockContractOrders({ client });
  assert.equal(results[0]?.status, "completed");
  assert.deepEqual(await restarted.recoverTokenizedStockContractOrders({ client }), []);
  const recovered = await open("same-open");
  assert.equal(recovered.success, true, recovered.message);
  assert.equal(recovered.position?.entryPrice, 99, "actual fill must determine entry price");
  assert.equal(recovered.position?.quantity, 1);
  assert.equal(submissions, 1);
  assert.ok(orders.get("1")?.request.clientOrderId);

  const positionId = recovered.position!.positionId;
  const cappedAdd = await service.executeTokenizedStockPositionAdd(
    { positionId, marginUsdt: 10, confirmHighRisk: true, idempotencyKey: "manual-add-capped" },
    { client: { ...client, getFuturesAccount: async () => ({ total: "1000", unrealisedPnl: "0", available: "100" }) } },
  );
  assert.equal(cappedAdd.success, false);
  assert.match(String(cappedAdd.message), /联合保证金占用/);
  assert.equal(submissions, 1);
  failResponse=true;
  hideOrder=true;
  const add=await service.executeTokenizedStockPositionAdd({positionId,marginUsdt:10,confirmHighRisk:true,idempotencyKey:"manual-add"},{client});
  assert.equal((add as any).state,"reconciling",add.message);
  const size=async()=>Number((await db.execute("SELECT quantity FROM tokenized_stock_contract_positions WHERE status='OPEN'")).rows[0].quantity);
  assert.equal(await size(),1);
  failResponse=false;
  hideOrder=false;
  assert.equal((await restarted.recoverTokenizedStockContractOrders({client}))[0]?.status,"completed");
  assert.equal(await size(),1.2);
  assert.deepEqual(await restarted.recoverTokenizedStockContractOrders({client}),[]);
  assert.equal(submissions,2);
  process.env.BINANCE_USE_TESTNET = "false";
  assert.equal((await close(positionId, "close-wrong-network")).success, false);
  assert.equal(submissions, 2);
  process.env.BINANCE_USE_TESTNET = "true";
  process.env.ACCOUNT_STOP_LOSS_USDT = "1001";
  client.getFuturesAccount = async () => ({ total: "1000", unrealisedPnl: "0", available: "0" });
  const haltedAdd = await service.executeTokenizedStockPositionAdd(
    { positionId, marginUsdt: 10, confirmHighRisk: true, idempotencyKey: "floor-add" }, { client });
  assert.equal(haltedAdd.success, false);
  const reader = createClient({ url: process.env.DATABASE_URL! });
  const halt = await (await import("../../src/services/accountSafety")).getAccountHalt(reader);
  reader.close();
  assert.equal(halt?.reason, "account_equity_floor_reached");
  assert.equal(halt?.closeRequired, true);
  assert.equal(halt?.closeScope, "account");
  assert.equal(submissions, 2);
  await db.execute(`CREATE TRIGGER no_close_trade BEFORE INSERT ON tokenized_stock_contract_trades WHEN NEW.type='close'
    BEGIN SELECT RAISE(ABORT,'fixture: close trade write failed'); END`);
  const [failedClose, overlappingClose] = await Promise.all([close(positionId, "first-close"), close(positionId, "other-close")]);
  assert.equal(failedClose.success, false);
  assert.equal(overlappingClose.success, false);
  const position = (await db.execute({ sql: "SELECT status,quantity FROM tokenized_stock_contract_positions WHERE position_id=?", args: [positionId] })).rows[0];
  assert.equal(position.status, "OPEN", "failed trade insert must roll back position mutation");
  assert.equal(Number(position.quantity), 1.2);
  assert.equal(submissions, 3, "only one real close reached the exchange");
  await db.execute("DROP TRIGGER no_close_trade");
  wrongClientOrderId = true;
  assert.equal((await close(positionId, "first-close")).success, false, "order identity conflict blocks settlement");
  wrongClientOrderId = false;
  const closed = await close(positionId, "first-close");
  assert.equal(closed.success, true, closed.message);
  assert.equal(closed.position?.status, "CLOSED");
  assert.equal(closed.trade?.price, 99);
  assert.equal(submissions, 3, "successful recovery must not place a fresh order");
  console.log("Tokenized contract live-order safeguards passed with a mocked exchange");
} finally {
  Date.now = actualNow;
  db.close();
}
