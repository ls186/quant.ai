import "./helpers/offlineTrading.mjs";
import "./helpers/verifiedBinance";
import { bindRuntimeOwner } from "../../src/quant/environment";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createClient } from "@libsql/client";

process.env.TRADING_ACCOUNT_ID = "offline-cryptoOrderGatewayAndEntryChannels";
Object.assign(process.env, {
  EXCHANGE: "binance",
  BINANCE_USE_TESTNET: "true",
  BINANCE_USE_WEBSOCKET: "false",
  TOKENIZED_STOCK_MODULE_ENABLED: "true",
  TOKENIZED_STOCK_CONTRACT_ENABLED: "true",
  TOKENIZED_STOCK_CONTRACT_EXECUTION_MODE: "dry_run",
  TOKENIZED_STOCK_CONTRACT_WATCHLIST: "NVDAUSDT,TSLAUSDT,SPYUSDT,QQQUSDT",
  TOKENIZED_STOCK_CONTRACT_BUDGET_USDT: "500",
  TOKENIZED_STOCK_CONTRACT_MAX_LEVERAGE: "2",
  TOKENIZED_STOCK_CONTRACT_MAX_SYMBOL_MARGIN_PCT: "0.40",
  TOKENIZED_STOCK_CONTRACT_MAX_TOTAL_MARGIN_PCT: "0.80",
});

const actualNow = Date.now;
const fixedNow = Date.parse("2026-12-04T15:00:00Z"); // Friday 10:00 ET (regular session)
Date.now = () => fixedNow;

const db = createClient({ url: process.env.DATABASE_URL! });
const { CREATE_TABLES_SQL } = await import("../../src/database/schema");
await db.executeMultiple(CREATE_TABLES_SQL);
await bindRuntimeOwner(db);

const { quantEnvironment } = await import("../../src/quant/environment");
const { initQuantStorage } = await import("../../src/quant/storage");
await initQuantStorage(db);

const {
  assertCryptoCrossEngineRiskBudget,
  ensureCryptoNativeProtectionOrEmergencyClose,
} = await import("../../src/services/cryptoOrderGateway");
const { prepareQuantOrder, pendingQuantOrders } = await import("../../src/quant/orderJournal");
const { recoverQuantOrders } = await import("../../src/quant/orderRecovery");
const { getAccountHalt } = await import("../../src/services/accountSafety");
const { isPositionAutoManagePaused } = await import("../../src/quant/executionContext");
const {
  executeTokenizedStockManualOpen,
  syncTokenizedStockRestingOrders,
  getTokenizedStockContractState,
  isTokenizedStockAutoManagePaused,
} = await import("../../src/services/tokenizedStockContractTradingService");
const { openTokenizedStockContractTool } = await import("../../src/tools/trading/tokenizedStockContract");
const { getTokenizedStockContractAgentToolNames } = await import("../../src/agents/tokenizedStockContractAgent");
const { positionExposure } = await import("../../src/services/positionExposure");
function baseExposure(symbol: string, size: number, markPrice: number, leverage: number) {
  return positionExposure("binance", size, { symbol: symbol + "USDT", markPrice, leverage, positionInitialMargin: Math.abs(size) * markPrice / leverage });
}
const { setRuntimeConfigOverrides, clearRuntimeConfigOverrides } = await import("../../src/utils/runtimeConfig");

try {
  const env = quantEnvironment();

  // =========================================================================
  // P0-1: US Equity manual limit order propagates pauseAutoManage to filled position
  // =========================================================================
  const eqMockClient: any = {
    getContractInfo: async () => ({
      quantoMultiplier: 1,
      lotSize: 0.01,
      orderSizeMin: 0.01,
      orderSizeMax: 1000,
      marketOrderSizeMax: 1000,
      priceTick: 0.01,
      minNotional: 5,
    }),
    getFuturesTicker: async () => ({ last: 195, markPrice: 195, indexPrice: 195 }),
    getOrderBook: async () => ({ bids: [[194.98, 500]], asks: [[195.02, 500]] }),
  };
  const manualEqLimit = await executeTokenizedStockManualOpen(
    {
      symbol: "NVDAUSDT",
      side: "long",
      leverage: 2,
      marginUsdt: 50,
      executionType: "limit",
      limitPrice: 193.0,
      stopLoss: 186.0,
      takeProfit: 208.0,
      ttlMinutes: 60,
      pauseAutoManage: true,
    },
    { client: eqMockClient },
  );
  assert.equal(manualEqLimit.success, true, `US equity manual GTX limit should succeed: ${manualEqLimit.message}`);
  assert.equal(manualEqLimit.order?.metadata?.autoManagePaused, true);
  assert.equal((manualEqLimit.order?.metadata as any)?.manualProtection?.pauseAutoManage, true);

  const fillSync = await syncTokenizedStockRestingOrders({
    client: { getFuturesTicker: async () => ({ last: 192.9, markPrice: 192.9 }) },
    nowMs: fixedNow + 10_000,
  });
  assert.equal(fillSync.settled, 1, "Manual US equity GTX limit should settle on touch");
  const eqState = await getTokenizedStockContractState();
  assert.equal(eqState.positions.length, 1);
  assert.equal(
    isTokenizedStockAutoManagePaused(eqState.positions[0]),
    true,
    "Filled US equity position from manual limit order must preserve pauseAutoManage=true",
  );

  // =========================================================================
  // P0-2: Dangling legacy openTokenizedStockContractTool is retired & removed from agent
  // =========================================================================
  const legacyRes: any = await openTokenizedStockContractTool.execute!({
    symbol: "NVDAUSDT",
    side: "long",
    leverage: 2,
    marginUsdt: 50,
    confidence: 0.9,
    price: 195,
  } as any, {} as any);
  assert.equal(legacyRes.success, false);
  assert.equal(legacyRes.reasonCode, "legacy_equity_tool_retired");
  assert.equal(
    getTokenizedStockContractAgentToolNames().includes("openTokenizedStockContract"),
    false,
    "Retired openTokenizedStockContractTool must not be bound to tokenizedStockContractAgent",
  );

  // =========================================================================
  // P1-1: Unified native protection retry + emergency flatten on persistent failure
  // =========================================================================
  // Seed a crypto position in DB so ensureNativeProtection runs against it
  await db.execute({
    sql: `INSERT INTO positions (
      position_uid, exchange, exchange_position_key, symbol, quantity, entry_price, current_price,
      liquidation_price, unrealized_pnl, leverage, side, stop_loss, entry_order_id, opened_at,
      time_horizon, risk_profile, source, opened_strategy, intent_note
    ) VALUES (?, 'binance', 'binance:BTC_USDT:long', 'BTC', 0.01, 60000, 60000, 0, 0, 2, 'long', 58500, 'ord-1', ?, 'medium_term', 'medium_term', 'manual', 'manual', 'test')`,
    args: ["pos-prot-test-1", new Date(fixedNow).toISOString()],
  });

  // Case A: transient failure on attempt 1 -> retry succeeds -> no halt, no emergency close
  let stopAttempts = 0;
  const stopsMap = new Map<string, any>();
  const transientClient: any = {
    getPositions: async () => [{ contract: "BTC_USDT", size: 0.01, positionSide: "LONG", leverage: 2, entryPrice: 60000, exposure: baseExposure("BTC", 0.01, 60000, 2), markPrice: 60000 }],
    getContractInfo: async () => ({ quantoMultiplier: 1, priceTick: 0.1, tickSize: 0.1 }),
    getOpenConditionalOrders: async () => [...stopsMap.values()],
    findProtectiveStop: async () => [...stopsMap.values()][0] ?? null,
    getProtectiveStop: async (_c: string, id: string) => stopsMap.get(id) ?? null,
    getProtectiveStopByClientId: async (_c: string, cid: string) => [...stopsMap.values()].find((s) => s.clientOrderId === cid) ?? null,
    cancelProtectiveStop: async (_c: string, id: string) => {
      stopsMap.delete(id);
    },
    placeProtectiveStop: async (contract: string, side: "long" | "short", price: number, clientOrderId: string) => {
      stopAttempts++;
      const id = `sl-${stopAttempts}`;
      stopsMap.set(id, { id, clientOrderId, contract, side, active: true, triggerPrice: price, markPrice: true, stopMarket: true, closeAll: true, reduceOnly: true, expiresAt: null });
      if (stopAttempts === 1) throw new Error("ECONNRESET: response lost after exchange accepted stop");
      return id;
    },
  };
  const protRetryOk = await ensureCryptoNativeProtectionOrEmergencyClose({
    db,
    client: transientClient,
    symbol: "BTC",
    side: "long",
    positionUid: "pos-prot-test-1",
    quantity: 0.01,
    haltReason: "test_transient_prot",
    allowEmergencyClose: true,
  });
  assert.equal(protRetryOk.protected, true, `Transient native stop failure should recover on retry: ${JSON.stringify(protRetryOk)}`);
  assert.equal(protRetryOk.retried, true);
  assert.equal(protRetryOk.emergencyClosed, false);
  assert.equal(stopAttempts, 1, "Retry must reconcile accepted stop by clientOrderId without duplicate stop placement");
  assert.equal((await getAccountHalt(db))?.closeRequired ?? false, false, "Successful retry must NOT escalate to closeRequired halt");
  await db.execute("DELETE FROM system_config WHERE key='safety:account_halt'");

  // Case B: persistent native stop failure -> latches halt, releases lock, triggers emergency close
  let lockReleasedBeforeClose = false;
  let emergencyCloseInvoked = false;
  const failingStopClient: any = {
    ...transientClient,
    getOpenOrders: async () => [],
    getOpenConditionalOrders: async () => [],
    findProtectiveStop: async () => null,
    getProtectiveStop: async () => null,
    getProtectiveStopByClientId: async () => null,
    placeProtectiveStop: async () => {
      throw new Error("exchange_rejected_stop");
    },
  };
  const protEmergency = await ensureCryptoNativeProtectionOrEmergencyClose({
    db,
    client: failingStopClient,
    symbol: "BTC",
    side: "long",
    positionUid: "pos-prot-test-1",
    quantity: 0.01,
    haltReason: "test_persistent_prot",
    allowEmergencyClose: true,
    onBeforeEmergencyClose: () => {
      lockReleasedBeforeClose = true;
    },
    emergencyCloseFn: async () => {
      assert.equal(lockReleasedBeforeClose, true, "Symbol lock must be released BEFORE emergency close runs");
      emergencyCloseInvoked = true;
      return { success: true, message: "emergency flattened" };
    },
  });
  assert.equal(protEmergency.protected, false);
  assert.equal(protEmergency.emergencyClosed, true);
  assert.equal(emergencyCloseInvoked, true);
  const haltAfterFail = await getAccountHalt(db);
  assert.equal(haltAfterFail?.closeRequired, true, "Persistent stop failure must latch closeRequired halt");
  await db.execute("DELETE FROM system_config WHERE key='safety:account_halt'");
  await db.execute("DELETE FROM positions WHERE position_uid='pos-prot-test-1'");

  // =========================================================================
  // P1-2: Manual market open durable quant_order_intents crash recovery
  // =========================================================================
  Date.now = actualNow;
  const realNow = Date.now();
  const manualIntentId = await prepareQuantOrder(db, {
    symbol: "ETH",
    action: "open",
    execution: env.network,
    environmentId: env.id,
    request: { contract: "ETH_USDT", size: 0.1, price: 0, expectedLeverage: 3 },
    context: {
      leverage: 3,
      intentNote: "手工开仓",
      manualOpen: {
        version: 1,
        symbol: "ETH",
        side: "long",
        leverage: 3,
        riskProfile: "medium_term",
        timeHorizon: "medium_term",
        requestedMargin: 100,
        maxMargin: 100,
        multiplier: 1,
        stopLoss: 2850,
        takeProfit: 3400,
        pauseAutoManage: true,
        intentNote: "手工开仓",
        expiresAt: realNow + 120_000,
      },
    },
  });
  // Simulate crash right after exchange accepted and filled order (intent status = submitted, order_id unknown locally)
  await db.execute({
    sql: "UPDATE quant_order_intents SET status='submitted' WHERE client_order_id=?",
    args: [manualIntentId],
  });
  const ethStops = new Map<string, any>();
  const recoveryClient: any = {
    getOrderByClientId: async (cid: string) => ({
      id: "eth-ord-777",
      clientOrderId: cid,
      contract: "ETH_USDT",
      size: 0.1,
      left: 0,
      status: "finished",
      fill_price: 3000,
      reduceOnly: false,
    }),
    getOrder: async () => ({
      id: "eth-ord-777",
      clientOrderId: manualIntentId,
      contract: "ETH_USDT",
      size: 0.1,
      left: 0,
      status: "finished",
      fill_price: 3000,
      reduceOnly: false,
    }),
    getExecutionFills: async () => [
      {
        id: "eth-fill-1",
        orderId: "eth-ord-777",
        contract: "ETH_USDT",
        positionSide: "long",
        side: "buy",
        quantity: 0.1,
        price: 3000,
        fee: 0.15,
        feeCurrency: "USDT",
        timestamp: realNow,
      },
    ],
    getPositions: async () => [
      { contract: "ETH_USDT", size: 0.1, positionSide: "LONG", leverage: 3, entryPrice: 3000, exposure: baseExposure("ETH", 0.1, 3005, 3), markPrice: 3005 },
    ],
    getContractInfo: async () => ({ quantoMultiplier: 1, priceTick: 0.01, tickSize: 0.01 }),
    getOpenConditionalOrders: async () => [...ethStops.values()],
    findProtectiveStop: async () => [...ethStops.values()][0] ?? null,
    getProtectiveStop: async (_c: string, id: string) => ethStops.get(id) ?? null,
    getProtectiveStopByClientId: async (_c: string, cid: string) => [...ethStops.values()].find((s) => s.clientOrderId === cid) ?? null,
    cancelProtectiveStop: async (_c: string, id: string) => {
      ethStops.delete(id);
    },
    placeProtectiveStop: async (contract: string, side: "long" | "short", price: number, clientOrderId: string) => {
      const id = "eth-sl-1";
      ethStops.set(id, { id, clientOrderId, contract, side, active: true, triggerPrice: price, markPrice: true, stopMarket: true, closeAll: true, reduceOnly: true, expiresAt: null });
      return id;
    },
  };
  const recResults = await recoverQuantOrders(db, recoveryClient);
  assert.equal(recResults.length, 1);
  assert.equal(recResults[0].status, "completed", JSON.stringify(recResults));
  assert.equal((await pendingQuantOrders(db)).length, 0, "Recovered manual open intent must be completed");

  const recoveredEthPos = (await db.execute("SELECT * FROM positions WHERE symbol='ETH'")).rows[0] as any;
  assert.ok(recoveredEthPos, "Recovered manual open must persist local position");
  assert.equal(recoveredEthPos.source, "manual");
  assert.equal(recoveredEthPos.opened_strategy, "manual");
  assert.equal(Number(recoveredEthPos.entry_price), 3000);
  assert.equal(Number(recoveredEthPos.stop_loss), 2850);
  assert.equal(Number(recoveredEthPos.profit_target), 3400);
  assert.equal(isPositionAutoManagePaused(recoveredEthPos.intent_note), true, "Recovered manual open must preserve pauseAutoManage");

  // =========================================================================
  // P2: Cross-engine global crypto risk & margin arbitration gateway
  // =========================================================================
  await db.execute(`
    CREATE TABLE IF NOT EXISTS llm_resting_orders (
      id TEXT PRIMARY KEY,
      environment TEXT NOT NULL,
      symbol TEXT NOT NULL,
      contract TEXT NOT NULL,
      side TEXT NOT NULL,
      order_id TEXT,
      limit_price REAL,
      quantity REAL,
      leverage REAL,
      margin_usdt REAL,
      stop_loss REAL,
      owner TEXT,
      status TEXT NOT NULL,
      expires_at TEXT
    )
  `);
  await db.execute({
    sql: `INSERT INTO llm_resting_orders (id, environment, symbol, contract, side, order_id, limit_price, quantity, leverage, margin_usdt, stop_loss, owner, status, expires_at)
          VALUES ('rest-sol-1', ?, 'SOL', 'SOL_USDT', 'long', 'ord-sol-1', 150, 2, 2, 150, 140, 'midterm_4h_trend', 'open', '2026-12-05T00:00:00Z')`,
    args: [env.id],
  });

  setRuntimeConfigOverrides({
    CRYPTO_GLOBAL_MAX_GROSS_MARGIN_PCT: "0.70",
    CRYPTO_GLOBAL_MAX_NET_SIDE_NOTIONAL_MULT: "2.0",
  });

  const crossClient: any = {
    getFuturesAccount: async () => ({ total: "1000", unrealisedPnl: "0", available: "500" }),
    getPositions: async () => [
      // Crypto position: margin = 400 U (notional 800 U @ 2x)
      { contract: "BTC_USDT", size: 0.01, positionSide: "LONG", leverage: 2, entryPrice: 80000, exposure: baseExposure("BTC", 0.01, 80000, 2), markPrice: 80000, margin: 400 },
      // US equity position: MUST be excluded by cross-engine crypto arbitration!
      { contract: "NVDA_USDT", size: 10, positionSide: "LONG", leverage: 2, entryPrice: 190, exposure: baseExposure("NVDA", 10, 190, 2), markPrice: 190, margin: 950 },
    ],
  };

  // Existing crypto margin = 400 (BTC) + 150 (SOL resting) = 550 U; equity = 1000 U; max 70% = 700 U.
  // Requesting 160 U -> projected 710 U > 700 U -> MUST block with cross_engine_gross_margin_cap!
  const overMargin = await assertCryptoCrossEngineRiskBudget({
    db,
    client: crossClient,
    symbol: "ETH",
    side: "short",
    requiredMarginUsdt: 160,
    notionalUsdt: 320,
    channel: "midterm_4h",
  });
  assert.equal(overMargin.allowed, false, "Cross-engine gross margin cap must block stacked crypto margin");
  assert.equal(overMargin.reasonCode, "cross_engine_gross_margin_cap");
  assert.equal(overMargin.metrics.existingCryptoMargin, 400, "US equity NVDA_USDT margin must be excluded");
  assert.equal(overMargin.metrics.pendingRestingMargin, 150);

  // Requesting 100 U on long @ 10x -> notional 1000 U; existing long notional = 800 (BTC) + 300 (SOL resting) = 1100 U;
  // projected long notional = 2100 U > 2.0 * 1000 U -> MUST block with cross_engine_side_notional_cap!
  const overSide = await assertCryptoCrossEngineRiskBudget({
    db,
    client: crossClient,
    symbol: "ETH",
    side: "long",
    requiredMarginUsdt: 100,
    notionalUsdt: 1000,
    channel: "manual_open",
  });
  assert.equal(overSide.allowed, false);
  assert.equal(overSide.reasonCode, "cross_engine_side_notional_cap");

  // Requesting 100 U on short @ 2x -> projected margin 650 <= 700, short notional 200 <= 2000 -> ALLOWED!
  const withinBudget = await assertCryptoCrossEngineRiskBudget({
    db,
    client: crossClient,
    symbol: "ETH",
    side: "short",
    requiredMarginUsdt: 100,
    notionalUsdt: 200,
    channel: "portfolio",
  });
  assert.equal(withinBudget.allowed, true, `Within-budget order should be allowed: ${withinBudget.message}`);

  // The wallet also contains NVDA and already reserves SOL. A floating loss
  // leaves 900 equity and 170 free. 730 used + 80 new is exactly 90%.
  const reverse = (margin: number) => assertCryptoCrossEngineRiskBudget({
    db, client: crossClient, symbol: "ETH", side: "short", channel: "multi_quant",
    accountSnapshot: { total: "1000", unrealisedPnl: "-100", available: "170" },
    requiredMarginUsdt: margin, notionalUsdt: 2 * margin,
  });
  assert.equal((await reverse(80)).allowed, true);
  assert.equal((await reverse(80.01)).reasonCode, "cross_engine_gross_margin_cap");
  setRuntimeConfigOverrides({ CRYPTO_GLOBAL_MAX_GROSS_MARGIN_PCT: "0.90", ACCOUNT_GLOBAL_MAX_COMBINED_MARGIN_PCT: "0.90" });
  assert.equal((await reverse(80)).allowed, true);
  assert.equal((await reverse(80.01)).reasonCode, "account_combined_margin_cap");
  setRuntimeConfigOverrides({ ACCOUNT_GLOBAL_MAX_COMBINED_MARGIN_PCT: "0.85" });
  assert.equal((await reverse(35)).allowed, true);
  assert.equal((await reverse(35.01)).reasonCode, "account_combined_margin_cap");

  // Keep each fixture's exchange singleton, database and simulated clock isolated.
  for (const fixture of ["binanceReductionPositions", "gateOkxPositionDelivery", "okxAccountProtection", "okxAccountHistory", "accountInitialization"]) {
    execFileSync(process.execPath, [
      ...process.execArgv, fileURLToPath(new URL(`./${fixture}.test.ts`, import.meta.url)),
    ], { stdio: "inherit", windowsHide: true });
  }
  console.log("PASS: cryptoOrderGatewayAndEntryChannels.test.ts");
} finally {
  clearRuntimeConfigOverrides([
    "ACCOUNT_GLOBAL_MAX_COMBINED_MARGIN_PCT",
    "CRYPTO_GLOBAL_MAX_GROSS_MARGIN_PCT",
    "CRYPTO_GLOBAL_MAX_NET_SIDE_NOTIONAL_MULT",
  ]);
  Date.now = actualNow;
  db.close();
}
