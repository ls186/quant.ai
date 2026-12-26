import "./helpers/offlineTrading.mjs";
import "./helpers/verifiedBinance";
import { createClient, type InStatement, type InArgs } from "@libsql/client";
import assert from "node:assert/strict";
import { CREATE_TABLES_SQL } from "../../src/database/schema";
import { quantDb as db, initQuantStorage } from "../../src/quant/storage";
import { mockNativeStops } from "./helpers/protectiveStops";
import { prepareQuantOrder, submitQuantOrder, updateQuantOrder } from "../../src/quant/orderJournal";
import { assertCryptoCrossEngineRiskBudget, ensureCryptoNativeProtectionOrEmergencyClose } from "../../src/services/cryptoOrderGateway";
import { riskNumber } from "../../src/services/cryptoRiskReads";
import { UnavailableMarginError, ExchangeReadUnavailableError, PositionSnapshotInvalidatedError } from "../../src/services/exchangeReadFailure";
import { reconcileLocalPositionsWithExchange } from "../../src/utils/tradeReconciliation";
import { getAccountHalt, assertAccountRiskIncreaseAllowed } from "../../src/services/accountSafety";
import { executeMidTerm4hKeltnerEntry } from "../../src/services/midTermTrendEngine";
import { initRestingLimitOrdersStorage, placeLlmRestingLimitOrder } from "../../src/services/restingLimitOrderService";
import { executeCryptoPositionAdd } from "../../src/services/manualPositionOpsService";
import { BinanceClient } from "../../src/services/binanceClient";
import { openPositionTool } from "../../src/tools/trading/tradeExecution";

Object.assign(process.env, {
  EXCHANGE: "binance", BINANCE_USE_TESTNET: "true", TRADING_SYMBOLS: "BTC,ETH,SOL", SYMBOL_BLACKLIST: "",
});
await db.executeMultiple(CREATE_TABLES_SQL);
await initQuantStorage(db);
const account = { total: 1000, available: 900, unrealisedPnl: 0 };
// A clean first admission may establish ownership. A later read cannot restore it.
await assert.rejects(assertAccountRiskIncreaseAllowed(db, async () => {
  const removed = await db.execute("DELETE FROM system_config WHERE key='safety:execution_environment'");
  assert.equal(removed.rowsAffected, 1);
  return account;
}), /绑定丢失/);
assert.equal((await db.execute("SELECT 1 FROM system_config WHERE key='safety:execution_environment'")).rows.length, 0);
await (await import("../../src/quant/environment")).bindRuntimeOwner(db);
let fault = "";
let sends = 0;
let hits = 0;
const fail = () => { hits++; throw Error("offline read failure"); };
const client: any = {
  getOpenConditionalOrders: async () => [],
  getFuturesAccount: async () => {
    if (fault === "account") return fail();
    if (fault === "hex") { hits++; return { ...account, total: "0x3e8" }; }
    return fault === "equity" ? { ...account, total: 0 } : account;
  },
  getPositions: async () => fault === "positions" ? fail() : [],
  getFuturesTicker: async () => ({ last: 100, markPrice: 100 }),
  getContractInfo: async () => ({ quantoMultiplier: 1, lotSize: 0.01, orderSizeMin: 0.01,
    orderSizeMax: 1000, marketOrderSizeMax: 1000, priceTick: 0.01, minNotional: 5 }),
  getOrderBook: async () => ({ bids: [{ p: 99.99, s: 10000 }], asks: [{ p: 100, s: 10000 }] }),
  setLeverage: async () => {},
  placeOrder: async (req: any) => {
    await req.beforeSend?.();
    sends++;
    return { ...req, id: String(sends), status: "open", filled: 0, left: req.size };
  },
};
const budget = (overrides = {}) => assertCryptoCrossEngineRiskBudget({
  db, client, symbol: "BTC", side: "long", channel: "multi_quant", requiredMarginUsdt: 10, notionalUsdt: 20, ...overrides,
});
const execute = db.execute.bind(db);
db.execute = (async (statement: InStatement, args?: InArgs) => {
  const sql = typeof statement === "string" ? statement : statement.sql;
  if (fault === "limit" && JSON.stringify(statement).includes("runtime:ACCOUNT_GLOBAL_MAX_COMBINED_MARGIN_PCT")) fail();
  if (fault === "metadata" && sql.includes("sqlite_master") && sql.includes("llm_resting_orders")) fail();
  if (fault === "resting" && sql.includes("SELECT margin_usdt, leverage, side")) fail();
  return typeof statement === "string" ? execute(statement, args) : execute(statement);
}) as typeof db.execute;
assert.equal((await budget()).allowed, true, "empty positions and no resting table");
await initRestingLimitOrdersStorage(db);
assert.equal((await budget()).allowed, true, "empty resting table");
// Synthetic Binance V2 position. No initial margin field, valuation must use verified leverage.
const bnb = Object.create(BinanceClient.prototype);
bnb.readPositionRisk = async () => [{
  symbol: "BNBUSDT", positionSide: "LONG", positionAmt: "0.060", leverage: "2",
  markPrice: "462.56498485", notional: "27.75389909",
}];
const [held] = await bnb.getPositions(2, { forceRefresh: true });
const portfolio = (p: any) => budget({ channel: "portfolio", symbol: "ETH", positionsSnapshot: [p] });
const valued = await portfolio(held);
assert.equal(valued.allowed, true, JSON.stringify(valued));
assert.equal(valued.metrics.sameSideNotional, 0.06 * 462.56498485);
assert.equal(valued.metrics.existingCryptoMargin, valued.metrics.sameSideNotional / 2);
for (const p of [{ ...held, exposure: undefined }, { ...held, markPrice: "465" },
  { ...held, exposure: { ...held.exposure, leverage: null } }]) {
  const rejected = await portfolio(p);
  assert.equal(rejected.allowed, false);
  assert.equal(rejected.reasonCode, "cross_engine_positions_read_failed");
  assert.doesNotMatch(JSON.stringify(rejected), /BNB_USDT|462\.56498485/);
}
for (const positionsSnapshot of [null, Array(1)]) {
  const rejected = await budget({ positionsSnapshot });
  assert.equal(rejected.allowed, false);
  assert.equal(rejected.reasonCode, "cross_engine_positions_read_failed");
}
for (const invalid of [
  "0x3e8", "0b101", "0o700", "1_000", "10 USD", "1,000", "1e", ".", " ", "NaN", "Infinity",
  NaN, Infinity, -Infinity, "1e309", "1e-400", "-1e-400", true, null, [1000], {},
]) {
  assert.ok(Number.isNaN(riskNumber(invalid)), String(invalid));
  for (const field of ["total", "unrealisedPnl", "available"]) {
    const denied = await budget({ accountSnapshot: { ...account, [field]: invalid } });
    assert.equal(denied.allowed, false, field + String(invalid));
    assert.equal(denied.reasonCode, field === "available" ? "cross_engine_account_read_failed" : "cross_engine_invalid_equity");
  }
  const badSize = await budget({ positionsSnapshot: [{ size: invalid, margin: 1 }] });
  assert.equal(badSize.reasonCode, "cross_engine_positions_read_failed");
}
for (const field of ["leverage", "margin", "notional", "markPrice"]) {
  const denied = await budget({ positionsSnapshot: [{ contract: "BTC_USDT", size: "1", markPrice: "100", [field]: "0x10" }] });
  assert.equal(denied.reasonCode, "cross_engine_positions_read_failed", field);
}
for (const [value, expected] of [["  +1.0e3 ", 1000], ["-.25", -0.25], ["0.0e-400", 0], [5e-324, Number.MIN_VALUE]] as const)
  assert.equal(riskNumber(value), expected);
const valid = await budget({ accountSnapshot: { total: "1e3", unrealisedPnl: "-.25", available: "900.00" } });
assert.equal(valid.allowed, true);
assert.equal(valid.metrics.equity, 999.75);
for (const total of ["0", "-0", "-1", 0, -1]) {
  const denied = await budget({ accountSnapshot: { ...account, total } });
  assert.equal(denied.reasonCode, "cross_engine_invalid_equity");
}
for (const overrides of [
  { accountSnapshot: null }, { positionsSnapshot: null }, { positionsSnapshot: {} },
  { positionsSnapshot: [{size:"bad"}] }, { client: { getFuturesAccount: client.getFuturesAccount } },
  ...[0, -1, NaN, Infinity, "bad"].map(total => ({ accountSnapshot: { ...account, total } })),
  { accountSnapshot: { ...account, unrealisedPnl: -1000 } },
  { accountSnapshot: { ...account, total: Number.MAX_VALUE, unrealisedPnl: Number.MAX_VALUE } },
  { accountSnapshot: { ...account, unrealisedPnl: "bad" } },
  { accountSnapshot: { ...account, available: "" } },
]) assert.equal((await budget(overrides)).allowed, false, JSON.stringify(overrides));

const keltner = () => executeMidTerm4hKeltnerEntry({
  symbol: "BTC", setup: { side: "long", stopPct: 0.02, recommendedLeverage: 2, closePrice: 100, stopLoss: 98 } as any,
  equity: 1000, available: 900, riskPercent: 1, riskScale: 1, fundingStats: null, barClose: Date.now(), sameSideCount: 0,
}, { db, client });
const order = { symbol: "ETH", side: "long", amountUsdt: 40, leverage: 2, riskProfile: "medium_term", timeHorizon: "medium_term" } as const;
const resting = () => placeLlmRestingLimitOrder({
  ...order, limitPrice: 99, stopLoss: 96, ttlMinutes: 20, bypassFeatureGate: true, allowExistingPositionAdd: true, intentNote: "offline",
}, { db, client });
for (const [source, code] of Object.entries({
  hex: "cross_engine_invalid_equity", account: "cross_engine_account_read_failed", equity: "cross_engine_invalid_equity",
  positions: "cross_engine_positions_read_failed", metadata: "cross_engine_resting_orders_read_failed",
  resting: "cross_engine_resting_orders_read_failed",
})) {
  fault = source;
  for (const run of [budget, keltner, resting]) {
    hits = 0;
    const result = await run();
    assert.equal(result.reasonCode, code, run.name + JSON.stringify(result));
    assert.equal("allowed" in result ? result.allowed : result.success, false);
    if (source !== "equity") assert.ok(hits > 0);
    assert.equal(sends, 0);
    if (source === "equity" && run !== budget) {
      assert.equal((await getAccountHalt(db))?.reason, "account_equity_floor_reached");
      await db.execute("DELETE FROM system_config WHERE key='safety:account_halt'");
    }
  }
}

const binanceAccount = BinanceClient.prototype.getFuturesAccount;
Object.assign(BinanceClient.prototype, client);
fault = "hex";
hits = 0;
const hexOpen: any = await openPositionTool.execute!({ ...order, source: "manual", intentNote: "offline" } as any, {} as any);
assert.equal(hexOpen.success, false);
assert.equal(hexOpen.reasonCode, "cross_engine_invalid_equity", JSON.stringify(hexOpen));
assert.ok(hits > 0);
assert.equal(sends, 0);

// A failed parallel quote must not return while a floor check is still in flight.
const { setRuntimeConfigOverrides, clearRuntimeConfigOverrides } = await import("../../src/utils/runtimeConfig");
const originalFloor = process.env.ACCOUNT_STOP_LOSS_USDT;
process.env.ACCOUNT_STOP_LOSS_USDT = "1001";
fault = "";
async function verifyFloor(expected: boolean) {
  const restarted = createClient({ url: process.env.DATABASE_URL! });
  const halt = await getAccountHalt(restarted);
  restarted.close();
  if (expected) {
    assert.equal(halt?.reason, "account_equity_floor_reached");
    assert.equal(halt?.closeRequired, true);
    assert.equal(halt?.closeScope, "account");
    await db.execute("DELETE FROM system_config WHERE key='safety:account_halt'");
  } else assert.equal(halt, null);
  assert.equal(sends, 0);
}
const evidence = [
  { total: 1000, available: 0, breached: true },
  { total: 1000, available: undefined, breached: true },
  { total: 1000, available: 200, breached: true },
  { total: 1002, available: 0, breached: false },
  { total: "bad", available: 0, breached: false },
  { total: 1000, available: undefined, breached: true, adapterError: true },
];
for (const sample of evidence) {
  let reads = 0;
  const read = async () => {
    reads++;
    if (sample.adapterError) throw new UnavailableMarginError("offline", 1000, 0);
    return { total: sample.total, available: sample.available, unrealisedPnl: 0 };
  };
  for (const accountFirst of [true, false]) {
    reads = 0;
    let release!: () => void;
    const first = new Promise<void>(resolve => { release = resolve; });
    const parallelClient = {
      ...client,
      getFuturesAccount: async () => {
        if (accountFirst) setImmediate(release); else await first;
        return read();
      },
      getOrderBook: async () => {
        if (accountFirst) await first; else setImmediate(release);
        throw Error("book-failed");
      },
    };
    const rejected = await placeLlmRestingLimitOrder({
      ...order, limitPrice: 99, stopLoss: 96, ttlMinutes: 20, bypassFeatureGate: true,
      allowExistingPositionAdd: true, intentNote: "offline",
    }, { db, client: parallelClient }).catch(() => ({ success: false }));
    assert.equal(rejected.success, false);
    assert.equal(reads, 1);
    await verifyFloor(sample.breached);
  }
  reads = 0;
  setRuntimeConfigOverrides({ ENTRY_RISK_SIZING: JSON.stringify({ enabled: true }) });
  Object.assign(BinanceClient.prototype, {
    getFuturesAccount: read, getFeeRates: async () => ({ taker: 0.0005 }),
    getFuturesCandles: async (_contract: string, interval: string) => {
      if (sample.adapterError) throw Error("no candles");
      const duration = interval === "15m" ? 900 : 3600;
      return Array.from({ length: 80 }, (_, j) => ({
        t: (Math.floor(Date.now() / 1000 / duration) - 80 + j) * duration,
        o: 100, h: 101, l: 99, c: 100, v: 1000,
      }));
    },
  });
  const sized: any = await openPositionTool.execute!({ ...order, source: "manual", intentNote: "offline" } as any, {} as any);
  assert.equal(sized.success, false);
  assert.equal(reads, 1, JSON.stringify(sized));
  await verifyFloor(sample.breached);
}
// An in-flight response must not be attributed to the account selected later.
const originalId = process.env.TRADING_ACCOUNT_ID;
const { inspectEntryAccount } = await import("../../src/services/accountSafety");
try {
  await assert.rejects(inspectEntryAccount(db, async () => {
    process.env.TRADING_ACCOUNT_ID = "offline-other-account";
    return account;
  }), /执行环境已变化/);
} finally {
  if (originalId === undefined) delete process.env.TRADING_ACCOUNT_ID;
  else process.env.TRADING_ACCOUNT_ID = originalId;
}
await verifyFloor(false);
clearRuntimeConfigOverrides(["ENTRY_RISK_SIZING"]);
Object.assign(BinanceClient.prototype, client);
if (originalFloor === undefined) delete process.env.ACCOUNT_STOP_LOSS_USDT;
else process.env.ACCOUNT_STOP_LOSS_USDT = originalFloor;

await db.execute(`INSERT INTO positions(position_uid,symbol,quantity,entry_price,current_price,liquidation_price,unrealized_pnl,leverage,side,
  stop_loss,entry_order_id,opened_at,time_horizon,risk_profile,source,opened_strategy,exchange)
  VALUES ('manual-test','SOL',2,95,100,0,0,2,'long',90,'1',datetime('now'),'medium_term','medium_term','manual','manual','binance')`);
for (const [source, code] of Object.entries({
  hex: "cross_engine_invalid_equity", positions: "cross_engine_positions_read_failed", equity: "cross_engine_invalid_equity", account: "cross_engine_account_read_failed",
})) {
  fault = source;
  hits = 0;
  const manual = await executeCryptoPositionAdd({ positionUid: "manual-test", marginUsdt: 20, confirmHighRisk: true }, { db, client });
  assert.equal(manual.success, false);
  assert.match(manual.message!, new RegExp(code));
  if (source !== "equity") assert.equal(hits, 1);
  else {
    assert.equal((await getAccountHalt(db))?.reason, "account_equity_floor_reached");
    await db.execute("DELETE FROM system_config WHERE key='safety:account_halt'");
  }
  assert.equal(sends, 0);
}

// A failed balance read must not disable the independent stop and reduce-only paths.
const stops = mockNativeStops();
const protection = await ensureCryptoNativeProtectionOrEmergencyClose({
  db, symbol: "SOL", side: "long", positionUid: "manual-test", quantity: 2,
  haltReason: "offline", allowEmergencyClose: false,
  client: { ...client, ...stops, getPositions: async () => [
    { contract: "SOL_USDT", size: 2, positionSide: "LONG", entryPrice: 95, markPrice: 100, leverage: 2 },
  ] },
});
assert.equal(protection.protected, true, JSON.stringify(protection));
assert.equal(await stops.isProtectiveStopOpen("SOL_USDT", "native-stop"), true);
const close = await prepareQuantOrder(db, {
  execution: "testnet", symbol: "SOL", action: "close", request: { contract: "SOL_USDT", size: -1, reduceOnly: true },
  context: { position: { position_uid: "manual-test" } },
});
let reductions = 0;
await submitQuantOrder(db, { ...client, placeOrder: async (req: any) => {
  await req.beforeSend();
  assert.equal(req.reduceOnly, true);
  reductions++;
  return { id: "reduce" };
} }, close);
assert.equal(reductions, 1);
await updateQuantOrder(db, close, "unfilled", "reduce");
assert.equal(hits, 1, "no additional balance read for risk reduction");
fault = "positions";
hits = 0;
const opened: any = await openPositionTool.execute!({ ...order, source: "manual", intentNote: "offline" } as any, {} as any);
assert.equal(opened.success, false);
assert.equal(opened.reasonCode, "cross_engine_positions_read_failed");
assert.match(opened.message, /cross_engine_positions_read_failed/, JSON.stringify(opened));
assert.ok(hits > 0);
assert.equal(sends, 0);
// Re-use the same admission callback on transport retries, without advancing the clock.
const key = "ACCOUNT_GLOBAL_MAX_COMBINED_MARGIN_PCT";
const saveLimit = (value: string) => db.execute({
  sql: "INSERT OR REPLACE INTO system_config(key,value,updated_at) VALUES(?,?,datetime('now'))",
  args: ["runtime:" + key, value],
});
const retry = () => assertAccountRiskIncreaseAllowed(db, async () => ({ ...account, available: 180 }), 60);
fault = "";
await saveLimit("0.90");
await retry();
await saveLimit("0.85");
await assert.rejects(retry, /88.0%.*85%/);
setRuntimeConfigOverrides({ [key]: "0.90" });
await retry();
clearRuntimeConfigOverrides([key]);
await assert.rejects(retry, /85%/);
for (const invalid of ["90", "0", "1.01", "85%", "", "bad"]) {
  await saveLimit(invalid);
  await assert.rejects(retry, /不可核验/);
}
await db.execute({ sql: "DELETE FROM system_config WHERE key=?", args: ["runtime:" + key] });
fault = "limit";
await assert.rejects(retry, /不可核验/);
assert.equal((await budget()).allowed, false);
assert.equal(await getAccountHalt(db), null);
// Lose the balance only after the GTX intent has been recorded.
fault = "";
let reads = 0;
const readBalance = client.getFuturesAccount;
client.getFuturesAccount = async () => ++reads === 2 ? fail() : account;
const late = await resting();
assert.equal(late.reasonCode, "cross_engine_account_read_failed", JSON.stringify(late));
assert.equal(sends, 0);
assert.equal((await db.execute("SELECT status FROM llm_resting_orders")).rows[0].status, "failed");
client.getFuturesAccount = readBalance;
const originalPositions = client.getPositions;
client.getPositions = async () => [held];
const normal = await resting();
client.getPositions = originalPositions;
assert.equal(normal.success, true, JSON.stringify(normal));
assert.equal(sends, 1);
await db.execute("UPDATE llm_resting_orders SET margin_usdt='0x10' WHERE status='open'");
assert.equal((await budget()).reasonCode, "cross_engine_resting_orders_read_failed");
await db.execute("UPDATE llm_resting_orders SET margin_usdt=40, leverage='0x2' WHERE status='open'");
assert.equal((await budget()).reasonCode, "cross_engine_resting_orders_read_failed");
assert.equal(sends, 1);

// Transient read-only PositionSnapshotInvalidatedError ("read_superseded", e.g. concurrent
// forceRefresh from risk-coordinator or native-protection across Binance/OKX/Gate) must retry
// and recover cleanly, while write/stale invalidation, persistent invalidation, or other read
// errors must still fail closed.
await db.execute("DELETE FROM llm_resting_orders");
{
  let posAttempts = 0;
  const racingClient = {
    ...client,
    getPositions: async () => {
      posAttempts++;
      if (posAttempts <= 2) {
        throw new PositionSnapshotInvalidatedError(
          "Binance 并发持仓查询已被取代或过期，需重新核验持仓",
          "read_superseded",
        );
      }
      return [];
    },
  };
  const recovered = await budget({ client: racingClient });
  assert.equal(recovered.allowed, true, JSON.stringify(recovered));
  assert.equal(posAttempts, 3, "transient read_superseded PositionSnapshotInvalidatedError must retry up to 3 attempts");
}
{
  let posAttempts = 0;
  const writeInvalidatedClient = {
    ...client,
    getPositions: async () => {
      posAttempts++;
      throw new PositionSnapshotInvalidatedError(
        "Binance 持仓查询期间发生下单，旧快照已失效，需重新核验持仓",
        "write_or_stale",
      );
    },
  };
  const denied = await budget({ client: writeInvalidatedClient });
  assert.equal(denied.allowed, false);
  assert.equal(denied.reasonCode, "cross_engine_positions_read_failed");
  assert.equal(posAttempts, 1, "write_or_stale PositionSnapshotInvalidatedError must fail closed immediately on entry admission");
}
{
  let posAttempts = 0;
  const alwaysInvalidatedClient = {
    ...client,
    getPositions: async () => {
      posAttempts++;
      throw new PositionSnapshotInvalidatedError(
        "OKX 持仓旧读期间已失效或更新快照未就绪/已过期，旧快照已作废，需重新核验持仓",
        "read_superseded",
      );
    },
  };
  const denied = await budget({ client: alwaysInvalidatedClient });
  assert.equal(denied.allowed, false);
  assert.equal(denied.reasonCode, "cross_engine_positions_read_failed");
  assert.equal(posAttempts, 3, "persistent read_superseded PositionSnapshotInvalidatedError must stop after 3 attempts and fail closed");
}
{
  let posAttempts = 0;
  const unavailableClient = {
    ...client,
    getPositions: async () => {
      posAttempts++;
      throw new ExchangeReadUnavailableError("upstream 503");
    },
  };
  const denied = await budget({ client: unavailableClient });
  assert.equal(denied.allowed, false);
  assert.equal(denied.reasonCode, "cross_engine_positions_read_failed");
  assert.equal(posAttempts, 1, "non-invalidation ExchangeReadUnavailableError must not be retried by snapshot-race guard");
}
{
  await db.execute("DELETE FROM positions");
  let recAttempts = 0;
  const reconcileClient = {
    ...client,
    getPositions: async () => {
      recAttempts++;
      if (recAttempts === 1) throw new PositionSnapshotInvalidatedError("Gate 持仓快照在返回前已失效或过期，需重新核验持仓");
      return [];
    },
  };
  const repairs = await reconcileLocalPositionsWithExchange({ dbClient: db, exchangeClient: reconcileClient });
  assert.equal(recAttempts, 2, "reconcileLocalPositionsWithExchange must retry transient PositionSnapshotInvalidatedError");
  assert.equal(repairs.length, 0);
}

db.close();

// Isolated execution owners. Read the durable halt through another connection.
Object.assign(process.env, { ACCOUNT_STOP_LOSS_USDT: "1001", OKX_USE_TESTNET: "true", GATE_USE_TESTNET: "true",
  TRADING_ACCOUNT_ID: "offline-entry-evidence" });
for (const exchange of ["binance", "gate", "okx"]) {
  process.env.EXCHANGE = exchange;
  const url = process.env.DATABASE_URL + "." + exchange;
  const store = createClient({ url }), reader = createClient({ url });
  await store.executeMultiple(CREATE_TABLES_SQL);
  await (await import("../../src/quant/environment")).bindRuntimeOwner(store);
  await store.execute({ sql: `INSERT INTO positions(position_uid,symbol,quantity,entry_price,current_price,liquidation_price,unrealized_pnl,leverage,side,
    stop_loss,entry_order_id,opened_at,time_horizon,risk_profile,source,opened_strategy,exchange)
    VALUES ('floor','SOL',2,95,100,0,0,2,'long',90,'1',datetime('now'),'medium_term','medium_term','manual','manual',?)`, args: [exchange] });
  for (const [total, unrealisedPnl, available, breached] of [
    ["1000", "0", "0", true], ["1100", "-100", undefined, true], ["bad", "0", "0", false],
    ["1000", undefined, "0", false], ["1002", "0", undefined, false],
  ] as const) {
    let count = 0;
    const result = await executeCryptoPositionAdd({ positionUid: "floor", marginUsdt: 20, confirmHighRisk: true }, {
      db: store, client: { ...client, getFuturesAccount: async () => { count++; return { total, unrealisedPnl, available }; } },
    });
    assert.equal(result.success, false);
    assert.equal(count, 1);
    const halt = await getAccountHalt(reader);
    if (breached) {
      assert.equal(halt?.reason, "account_equity_floor_reached", exchange);
      assert.equal(halt?.closeRequired, true);
      assert.equal(halt?.closeScope, "account");
      await store.execute("DELETE FROM system_config WHERE key='safety:account_halt'");
    } else assert.equal(halt, null);
  }
  if (exchange !== "okx") {
    const { GateClient } = await import("../../src/services/gateClient");
    const adapter = exchange === "binance" ? new BinanceClient("offline", "offline", true, false)
      : new GateClient("offline", "offline", true);
    if (adapter instanceof BinanceClient) {
      adapter.getFuturesAccount = binanceAccount;
      (adapter as any).signedFetch = async () => ({ totalWalletBalance: "1100", totalUnrealizedProfit: "-100" });
    } else {
      (adapter as any).request = async () => ({ total: "1100", unrealised_pnl: "-100" });
    }
    const result = await executeCryptoPositionAdd({ positionUid: "floor", marginUsdt: 20, confirmHighRisk: true }, {
      db: store, client: { ...client, getFuturesAccount: () => adapter.getFuturesAccount() },
    });
    assert.equal(result.success, false);
    assert.equal((await getAccountHalt(reader))?.reason, "account_equity_floor_reached");
  }
  reader.close();
  store.close();
}
console.log("PASS crypto risk read failures and empty exposure");
