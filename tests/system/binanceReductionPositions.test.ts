import "./helpers/safetyPreload.mjs";
import "./helpers/verifiedBinance";
import assert from "node:assert/strict";
import { BinanceClient } from "../../src/services/binanceClient";
import { createExchangeClient } from "../../src/services/exchangeClient";
import { PositionSnapshotInvalidatedError } from "../../src/services/exchangeReadFailure";
import { readReductionPositions, UnsupportedBinanceExposure } from "../../src/services/reductionPositions";
import { ensureNativeProtection } from "../../src/services/nativeProtection";
import { assertCryptoCrossEngineRiskBudget } from "../../src/services/cryptoOrderGateway";
import { getAccountHalt } from "../../src/services/accountSafety";
import { closePositionTool, openPositionTool } from "../../src/tools/trading/tradeExecution";
import { CREATE_TABLES_SQL } from "../../src/database/schema";
import { quantDb as db, initQuantStorage } from "../../src/quant/storage";
import { stopDetails } from "./helpers/protectiveStops";

const sol = { symbol: "SOLUSDT", positionSide: "LONG", positionAmt: "2", entryPrice: "100", markPrice: "101", leverage: "2" };
const other = { symbol: "BTCUSDC", positionSide: "LONG", positionAmt: "1", entryPrice: "60000", markPrice: "60100", leverage: "5" };
function deferred() {
  let resolve!: (rows: unknown[]) => void;
  const promise = new Promise<unknown[]>(r => { resolve = r; });
  return { promise, resolve };
}

// A and its follower must never resurrect an expired B, even if the old request itself succeeds.
const clock = Date.now;
try {
  let now = clock();
  Date.now = () => now;
  for (const timing of ["before", "after"]) {
    for (const change of ["invalidate", "rollback", "expiry", "replace", "generation", "sequence", "refresh"]) {
      const client = new BinanceClient("offline", "offline", true, false);
      const state = client as any;
      let reads = 0, refresh: Promise<any[]> | undefined;
      state.readPositionRisk = async () => ++reads === 1 ? [] : [sol];
      assert.deepEqual(await client.getPositions(), []);
      const disrupt = () => {
        switch (change) {
          case "invalidate": state.invalidatePositionsCache(); break;
          case "rollback": now--; break;
          case "expiry": now += 1500; break;
          case "replace": state.positionsCache = { ...state.positionsCache }; break;
          case "generation": state.positionsGeneration++; break;
          case "sequence": state.positionsReadSequence++; break;
          case "refresh": refresh = client.getPositions(0, { forceRefresh: true }); break;
        }
      };
      if (timing === "before") queueMicrotask(disrupt);
      const hit = client.getPositions();
      if (timing === "after") queueMicrotask(disrupt);
      await assert.rejects(hit, PositionSnapshotInvalidatedError, timing + " " + change);
      assert.equal((await (refresh ?? client.getPositions()))[0].contract, "SOL_USDT");
      assert.equal(reads, 2);
    }
  }
  {
    const client = new BinanceClient("offline", "offline", true, false);
    let reads = 0;
    (client as any).readPositionRisk = async () => ++reads === 1 ? [] : [sol];
    assert.deepEqual(await client.getPositions(), []);
    queueMicrotask(() => { now += 1499; });
    assert.deepEqual(await client.getPositions(), []);
    assert.equal(reads, 1);
    now++;
    assert.equal((await client.getPositions())[0].contract, "SOL_USDT");
    assert.equal(reads, 2);
  }
  console.log("PASS Binance hot-cache delivery before/after queued invalidation and TTL boundary");
  for (const scenario of ["fresh", "boundary", "expired", "clock-reversed", "invalidated", "pending"]) {
    const a = deferred(), c = deferred();
    const client = new BinanceClient("offline", "offline", true, false);
    let reads = 0;
    (client as any).readPositionRisk = () => [a.promise, [], c.promise][reads++];
    const first = client.getPositions(0);
    const follower = client.getPositions(0);
    assert.deepEqual(await client.getPositions(0, { forceRefresh: true }), []);
    assert.equal(reads, 2);
    now += scenario === "expired" ? 1501 : scenario === "boundary" ? 1500 : scenario === "clock-reversed" ? -1 : 1;
    if (scenario === "invalidated") (client as any).invalidatePositionsCache();
    const pending = scenario === "pending" ? client.getPositions(0, { forceRefresh: true }) : undefined;
    a.resolve([sol]);
    if (scenario === "fresh") {
      assert.deepEqual(await Promise.all([first, follower]), [[], []]);
      continue;
    }
    await Promise.all([first, follower].map(p => assert.rejects(p, PositionSnapshotInvalidatedError, scenario)));
    c.resolve([sol]);
    assert.equal((await (pending ?? client.getPositions(0)))[0].contract, "SOL_USDT");
    assert.equal(reads, 3);
  }
  // Invalidation after parsing but before delivery must also discard reduction-only evidence.
  for (const result of [[sol], [sol, other]]) {
    const client = new BinanceClient("offline", "offline", true, false);
    const pending = deferred();
    (client as any).readPositionRisk = () => pending.promise;
    const read = readReductionPositions(client);
    pending.resolve(result);
    queueMicrotask(() => (client as any).invalidatePositionsCache());
    await assert.rejects(read, PositionSnapshotInvalidatedError);
  }
} finally { Date.now = clock; }

const client = createExchangeClient();
assert.ok(client instanceof BinanceClient);
await db.executeMultiple(CREATE_TABLES_SQL);
await initQuantStorage(db);
await (await import("../../src/quant/environment")).bindRuntimeOwner(db);
await db.execute("INSERT INTO positions(position_uid,exchange,opened_strategy,symbol,side,quantity,entry_price,current_price,liquidation_price,unrealized_pnl,leverage,entry_order_id,opened_at,risk_profile,time_horizon,stop_loss) VALUES('sol-live','binance','llm_resting_limit','SOL','long',2,100,101,50,2,2,'entry',datetime('now','-2 hours'),'medium_term','medium_term',95)");
let qty = 2;
let rows = () => [{ ...sol, positionAmt: String(qty) }, other];
const orders: any[] = [], stops: any[] = [];
let cancellations = 0;
Object.assign(client, {
  readPositionRisk: async () => rows(),
  getFuturesAccount: async () => ({ total: 1000, available: 900, unrealisedPnl: 0 }),
  getContractInfo: async () => ({ quantoMultiplier: 1, lotSize: 0.01, orderSizeMin: 0.01, orderSizeMax: 100, marketOrderSizeMax: 100, priceTick: 0.01 }),
  getFeeRates: async () => ({ maker: 0.0002, taker: 0.0005 }),
  getOpenOrders: async () => [],
  getOpenConditionalOrders: async () => [],
  findProtectiveStop: async () => null,
  findNativeTakeProfit: async () => null,
  getProtectiveStop: async (contract: string, id: string) => stopDetails(contract, id, "long", Number(stops[0].triggerPrice)),
  cancelProtectiveStop: async () => { cancellations++; },
  signedFetch: async (path: string, payload: any, method: string, _retries: number, beforeSend?: () => Promise<void>) => {
    assert.equal(method, "POST");
    await beforeSend?.();
    if (path === "/fapi/v1/algoOrder") {
      stops.push(payload);
      return { algoId: "501" };
    }
    assert.equal(path, "/fapi/v1/order");
    orders.push(payload);
    qty -= payload.quantity;
    return { orderId: String(600 + orders.length) };
  },
  getOrder: async (id: string) => {
    const { quantity } = orders[Number(id) - 601];
    return { id, contract: "SOL_USDT", status: "filled", size: String(-quantity), left: "0", filled: quantity, fill_price: 101 };
  },
});
const mixed = rows;
const checkEntry = async () => {
  const result = await assertCryptoCrossEngineRiskBudget({
    db, client, symbol: "SOL", side: "long", channel: "manual_add", requiredMarginUsdt: 10, notionalUsdt: 20,
  });
  assert.equal(result.reasonCode, "cross_engine_positions_read_failed");
  assert.equal(result.allowed, false);
};
await assert.rejects(client.getPositions(), (e: unknown) => e instanceof UnsupportedBinanceExposure && e.unsupportedSymbols[0] === "BTCUSDC");
await checkEntry();
const open: any = await openPositionTool.execute!({
  symbol: "SOL", side: "long", leverage: 2, amountUsdt: 20, source: "manual",
  timeHorizon: "medium_term", riskProfile: "medium_term", intentNote: "offline",
} as any, {} as any);
assert.equal(open.success, false);
assert.equal(open.reasonCode, "cross_engine_positions_read_failed", JSON.stringify(open));
assert.equal(orders.length, 0);
for (const bad of [{ ...other, leverage: "0x2" }, { ...sol, positionAmt: "-2" }, { ...sol, symbol: "solusdt" }]) {
  rows = () => [sol, other, bad];
  await assert.rejects(readReductionPositions(client), e => !(e instanceof UnsupportedBinanceExposure));
}
rows = mixed;
await ensureNativeProtection(db, client);
assert.equal(stops.length, 1);
assert.equal(stops[0].symbol, "SOLUSDT");
assert.equal(stops[0].positionSide, "LONG");
assert.equal(stops[0].side, "SELL");
assert.equal(stops[0].closePosition, "true");
assert.equal(stops[0].type, "STOP_MARKET");
assert.equal(stops[0].workingType, "MARK_PRICE");
assert.ok(Number(stops[0].triggerPrice) > 0 && Number(stops[0].triggerPrice) < Number(sol.markPrice));
assert.equal(orders.length, 0);
await checkEntry();
const partial: any = await closePositionTool.execute!({ positionUid: "sol-live", percentage: 50, force: true } as any, {} as any);
assert.ok(partial.success, JSON.stringify(partial));
assert.equal(qty, 1);
assert.equal(Number((await db.execute("SELECT quantity FROM positions WHERE position_uid='sol-live'")).rows[0].quantity), 1);
const { closeAllPositions } = await import("../../src/scheduler/tradingLoop");
// A second hedge leg is not part of the long remainder. A same-side surplus,
// a reused lifecycle, or a changed side at dispatch must never authorize it.
const { runOwnedClose, recheckOwnedClose } = await import("../../src/services/automaticCloseGuard");
const owner = { symbol:"SOL", positionUid:"sol-live", side:"long" as const };
const short = {...sol,positionSide:"SHORT",positionAmt:"-3"};
rows = () => [...mixed(),short];
assert.equal(await runOwnedClose(db,client,owner,async () => {
  await recheckOwnedClose(owner.positionUid,-1);
  await assert.rejects(recheckOwnedClose(owner.positionUid,1));
  await assert.rejects(recheckOwnedClose(owner.positionUid,-2));
  await db.execute("UPDATE positions SET entry_order_id='replacement' WHERE position_uid='sol-live'");
  await assert.rejects(recheckOwnedClose(owner.positionUid,-1));
  await db.execute("UPDATE positions SET entry_order_id='entry' WHERE position_uid='sol-live'");
  await db.execute("UPDATE positions SET opened_at='2001-01-01 00:00:00' WHERE position_uid='sol-live'");
  await assert.rejects(recheckOwnedClose(owner.positionUid,-1));
  rows = () => [{...sol,positionAmt:"2"},short,other];
  await assert.rejects(recheckOwnedClose(owner.positionUid,-1));
  return true;
}),true);
assert.equal(await runOwnedClose(db,client,owner,async () => assert.fail("mixed exposure")),undefined);
rows = () => [short,other];
assert.equal(await runOwnedClose(db,client,owner,async () => assert.fail("opposite leg")),undefined);
rows = mixed;
await db.execute("UPDATE positions SET source='exchange_manual' WHERE position_uid='sol-live'");
assert.equal(await closeAllPositions("mixed_exposure_fixture"), false);
assert.equal(orders.length,1);
await db.execute("UPDATE positions SET source='llm' WHERE position_uid='sol-live'");
assert.equal(await closeAllPositions("mixed_exposure_fixture"), false, "BTCUSDC still prevents all-flat confirmation");
assert.equal(qty, 0);
assert.deepEqual(orders.map(p => [p.symbol, p.side, p.positionSide, p.quantity]), [
  ["SOLUSDT", "SELL", "LONG", 1], ["SOLUSDT", "SELL", "LONG", 1],
]);
assert.equal((await db.execute("SELECT count(*) n FROM trades WHERE symbol='SOL' AND type='close'")).rows[0].n, 2);
assert.ok((await getAccountHalt(db))?.closeRequired);
await ensureNativeProtection(db, client);
assert.equal(stops.length, 1, "no duplicate stops after reducing and exiting");
assert.equal(cancellations, 0, "an incomplete snapshot must not retire a stop");
await checkEntry();
await assert.rejects(client.getPositions(), UnsupportedBinanceExposure);

// A newly observed exchange leg is not owned by the old halt, even if it
// reuses the same contract. Keep explicit operator close coverage separately.
qty = 2;
for (let attempt=0; attempt<2; attempt++) {
  assert.equal(await closeAllPositions("mixed_exposure_fixture"), false);
  assert.equal(qty, 2);
  assert.equal(orders.length, 2);
}
const review = (await db.execute("SELECT value FROM system_config WHERE key GLOB 'safety:last_unassigned_close:*'")).rows;
assert.equal(review.length,1);
assert.deepEqual(JSON.parse(String(review[0].value)).unassigned,[{contract:"SOL_USDT",side:"long",size:2}]);
process.env.CLOSE_POSITION_PASSWORD="offline-close-fixture";
const {createApiRoutes}=await import("../../src/api/routes");
const app=createApiRoutes();
const headers:Record<string,string>={"Content-Type":"application/json"};
const request=()=>app.request("/api/close-position",{method:"POST",headers,
  body:JSON.stringify({symbol:"SOL",side:"long",percentage:100})});
assert.equal((await request()).status,403);
assert.equal(qty,2);
assert.equal(orders.length,2);
const login=await app.request("/api/login",{method:"POST",headers,body:JSON.stringify({password:process.env.CLOSE_POSITION_PASSWORD})});
assert.equal(login.status,200);
headers.Authorization="Bearer "+String((await login.json() as any).token);
const explicit=await request();
assert.equal(explicit.status,200,await explicit.text());
assert.equal(qty, 0);
assert.equal(orders.length, 3);
assert.deepEqual([orders[2].symbol, orders[2].side, orders[2].positionSide, orders[2].quantity], ["SOLUSDT", "SELL", "LONG", 2]);
assert.equal((await db.execute("SELECT status FROM quant_order_intents WHERE order_id='603'")).rows[0].status, "completed");
assert.equal(await closeAllPositions("mixed_exposure_fixture"), false);
assert.equal(orders.length, 3, "no duplicate exit while BTCUSDC remains");
db.close();
console.log("PASS Binance mixed exposure, verified reductions, emergency exit and ordinary-read freshness");
