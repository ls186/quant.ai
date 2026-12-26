import "./helpers/offlineTrading.mjs";
import { bindRuntimeOwner } from "../../src/quant/environment";
import assert from "node:assert/strict";

process.env.TRADING_ACCOUNT_ID = "offline-exchangePositionSnapshotValidation";
Object.assign(process.env, { EXCHANGE: "binance", BINANCE_USE_TESTNET: "true" });
import { CREATE_TABLES_SQL } from "../../src/database/schema";
import { GateClient } from "../../src/services/gateClient";
import { BinanceClient } from "../../src/services/binanceClient";
import { OkxClient } from "../../src/services/okxClient";
import { assertAccountRiskIncreaseAllowed, checkAccountSafety } from "../../src/services/accountSafety";
import { assertCryptoCrossEngineRiskBudget } from "../../src/services/cryptoOrderGateway";
import { executeMidTerm4hKeltnerEntry } from "../../src/services/midTermTrendEngine";
import { executeCryptoPositionAdd } from "../../src/services/manualPositionOpsService";
import { initRestingLimitOrdersStorage, placeLlmRestingLimitOrder } from "../../src/services/restingLimitOrderService";
import { seedConfiguredAccountHistory } from "../../src/database/accountHistorySeed";
import { recordAccountAssets } from "../../src/scheduler/accountRecorder";
import { openPositionTool } from "../../src/tools/trading/tradeExecution";
import { quantDb, initQuantStorage } from "../../src/quant/storage";
import {
  AccountReconciliationReadError,
  ExchangeReadUnavailableError,
  PositionSnapshotInvalidatedError,
} from "../../src/services/exchangeReadFailure";
import { NativeProtectionError } from "../../src/services/nativeProtectionFailure";

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function assertBatchRejectedAsUntrustedSnapshot(
  label: string,
  fn: () => Promise<unknown>,
  expectedPattern?: RegExp,
): Promise<void> {
  let caught: unknown;
  try {
    await fn();
  } catch (error) {
    caught = error;
  }
  assert(caught instanceof Error, `${label}: expected rejection Error, got ${String(caught)}`);
  assert(
    !(caught instanceof ExchangeReadUnavailableError),
    `${label}: corrupt snapshot must not be classified as retryable ExchangeReadUnavailableError`,
  );
  if (expectedPattern) {
    assert.match(caught.message, expectedPattern, `${label}: unexpected error message: ${caught.message}`);
  }
  const protectionErr = new NativeProtectionError("get_positions", undefined, caught);
  assert.equal(
    protectionErr.kind,
    "protection_verification_failed",
    `${label}: corrupt snapshot must block auto-recovery as protection_verification_failed`,
  );
  const reconcileErr = new AccountReconciliationReadError("positions", caught);
  assert.equal(
    reconcileErr.retryable,
    false,
    `${label}: corrupt snapshot must surface as non-retryable reconciliation failure`,
  );
}

function makeGateWithRows(rowsProvider: () => unknown, useStubApi = false): GateClient {
  const gate = new GateClient("offline-key", "offline-secret", true);
  if (useStubApi) {
    gate.futuresApi.listPositions = async () => ({ body: rowsProvider() });
  } else {
    (gate as any).request = async (_method: string, path: string) => {
      if (path === "/futures/usdt/positions") return rowsProvider();
      return [];
    };
  }
  return gate;
}

function makeBinanceWithRows(rowsProvider: () => unknown): BinanceClient {
  const binance = new BinanceClient("offline-key", "offline-secret", true, false);
  (binance as any).readPositionRisk = async () => rowsProvider();
  return binance;
}

function makeOkxWithRows(rowsProvider: () => unknown): OkxClient {
  const okx = new OkxClient("offline-key", "offline-secret", "offline-pass", true, false);
  (okx as any).request = async (_method: string, endpoint: string) => {
    if (endpoint === "/api/v5/account/positions") return rowsProvider();
    return [];
  };
  return okx;
}

async function main() {
  let assertions = 0;
  const count = () => { assertions++; };

  // =========================================================================
  // 1. Gate: valid positions vs legitimate zero positions
  // =========================================================================
  const validGateShort = {
    contract: "ETH_USDT",
    size: "-5",
    mode: "dual_short",
    leverage: "0",
    cross_leverage_limit: "8",
    entry_price: "2100",
    mark_price: "2080",
    liq_price: "2400",
    unrealised_pnl: "1.2",
    margin: "13.1",
  };
  const validGateLong = {
    contract: "BTC_USDT",
    size: "2.5",
    mode: "dual_long",
    leverage: "0",
    cross_leverage_limit: "10",
    entry_price: "60000",
    mark_price: "60500",
    liq_price: "",
    unrealised_pnl: "12.5",
    margin: "150",
  };
  const validGateZeroRows = [
    {
      contract: "BTC_USDT",
      size: 0,
      mode: "dual_long",
      leverage: "0",
      cross_leverage_limit: "10",
      entry_price: "0",
      mark_price: "60000",
      liq_price: "0",
      unrealised_pnl: "0",
      margin: "0",
    },
    {
      contract: "ETH_USDT",
      size: "0.000",
      mode: "dual_short",
      leverage: "0",
      cross_leverage_limit: "5",
      entry_price: "0",
      mark_price: "2000",
      liq_price: "",
      unrealised_pnl: "0",
      margin: "0",
    },
    {
      contract: "SOL_USDT",
      size: "-0",
      mode: "single",
    },
  ];

  // 1a. All-zero legitimate batch returns []
  const gateZeroOnly = makeGateWithRows(() => validGateZeroRows);
  assert.deepEqual(await gateZeroOnly.getPositions(0, { forceRefresh: true }), []);
  count();

  // 1b. Mixed active + legitimate zero batch filters only zero rows and preserves active rows
  const gateMixedValid = makeGateWithRows(() => [validGateLong, ...validGateZeroRows, validGateShort]);
  const gateActive = await gateMixedValid.getPositions(0, { forceRefresh: true });
  assert.equal(gateActive.length, 2);
  assert.equal(gateActive[0].contract, "BTC_USDT");
  assert.equal(gateActive[0].size, "2.5");
  assert.equal(gateActive[0].positionSide, "LONG");
  assert.equal(gateActive[0].leverage, "10");
  assert.equal(gateActive[0].liqPrice, "0");
  assert.equal(gateActive[1].contract, "ETH_USDT");
  assert.equal(gateActive[1].size, "-5");
  assert.equal(gateActive[1].positionSide, "SHORT");
  assert.equal(gateActive[1].leverage, "8");
  count();

  // 1c. Stub listPositions path preserves valid minimal stub rows and still rejects corrupt rows
  const minimalStubRow = { contract: "BTC_USDT", size: "0.001" };
  const gateStub = makeGateWithRows(() => [minimalStubRow, { contract: "ETH_USDT", size: "0" }], true);
  const minimalRows = await gateStub.getPositions(0, { forceRefresh: true });
  assert.deepEqual(minimalRows.map(({ contract, size }) => ({ contract, size })), [minimalStubRow]);
  assert.equal(minimalRows[0].exposure.source, "unavailable");
  count();
  const gateStubCorrupt = makeGateWithRows(() => [minimalStubRow, { contract: "ETH_USDT", size: "NaN" }], true);
  await assertBatchRejectedAsUntrustedSnapshot("gate stub corrupt size", () =>
    gateStubCorrupt.getPositions(0, { forceRefresh: true }),
  );
  count();

  // =========================================================================
  // 2. Gate: corrupt batch / bad row rejection (never drop single row or treat as flat)
  // =========================================================================
  for (const [name, payload] of [
    ["null snapshot", null],
    ["object snapshot", {}],
    ["string snapshot", "[]"],
    ["number snapshot", 123],
  ] as const) {
    const gate = makeGateWithRows(() => payload);
    await assertBatchRejectedAsUntrustedSnapshot(`gate non-array (${name})`, () =>
      gate.getPositions(0, { forceRefresh: true }),
    );
    count();
  }

  const gateBadRows: Array<[string, unknown]> = [
    ["null row", null],
    ["undefined row", undefined],
    ["primitive row", "BTC_USDT"],
    ["array row", []],
    ["missing contract", { size: "1", mode: "dual_long" }],
    ["null contract", { contract: null, size: "0", mode: "dual_long" }],
    ["empty contract with zero size", { contract: "", size: "0", mode: "dual_long" }],
    ["whitespace contract", { contract: "   ", size: "1", mode: "dual_long" }],
    ["padded contract", { contract: " BTC_USDT ", size: "1", mode: "dual_long" }],
    ["lowercase contract", { contract: "btc_usdt", size: "1", mode: "dual_long" }],
    ["non-string contract", { contract: 123, size: "1", mode: "dual_long" }],
    ["contract missing underscore", { contract: "BTCUSDT", size: "1", mode: "dual_long" }],
    ["contract wrong settle quote", { contract: "BTC_USD", size: "1", mode: "dual_long" }],
    ["contract missing base", { contract: "_USDT", size: "1", mode: "dual_long" }],
    ["contract okx format", { contract: "BTC-USDT-SWAP", size: "1", mode: "dual_long" }],
    ["missing size", { contract: "BTC_USDT", mode: "dual_long" }],
    ["null size", { contract: "BTC_USDT", size: null, mode: "dual_long" }],
    ["empty size", { contract: "BTC_USDT", size: "", mode: "dual_long" }],
    ["whitespace size", { contract: "BTC_USDT", size: "   ", mode: "dual_long" }],
    ["NaN size", { contract: "BTC_USDT", size: Number.NaN, mode: "dual_long" }],
    ["string NaN size", { contract: "BTC_USDT", size: "NaN", mode: "dual_long" }],
    ["Infinity size", { contract: "BTC_USDT", size: Number.POSITIVE_INFINITY, mode: "dual_long" }],
    ["string -Infinity size", { contract: "BTC_USDT", size: "-Infinity", mode: "dual_long" }],
    ["alphabetic size", { contract: "BTC_USDT", size: "abc", mode: "dual_long" }],
    ["trailing unit size", { contract: "BTC_USDT", size: "12px", mode: "dual_long" }],
    ["hex size", { contract: "BTC_USDT", size: "0x10", mode: "dual_long" }],
    ["underflow nonzero size", { contract: "BTC_USDT", size: "1e-400", mode: "dual_long" }],
    ["boolean false size", { contract: "BTC_USDT", size: false, mode: "dual_long" }],
    ["boolean true size", { contract: "BTC_USDT", size: true, mode: "dual_long" }],
    ["array size", { contract: "BTC_USDT", size: [], mode: "dual_long" }],
    ["object size", { contract: "BTC_USDT", size: {}, mode: "dual_long" }],
    ["null mode", { contract: "BTC_USDT", size: "0", mode: null }],
    ["empty mode", { contract: "BTC_USDT", size: "0", mode: "" }],
    ["uppercase mode", { contract: "BTC_USDT", size: "1", mode: "LONG" }],
    ["unknown mode", { contract: "BTC_USDT", size: "0", mode: "hedge_unknown" }],
    ["numeric mode", { contract: "BTC_USDT", size: "1", mode: 1 }],
    ["dual_long negative size", { contract: "ETH_USDT", size: "-2", mode: "dual_long" }],
    ["dual_short positive size", { contract: "ETH_USDT", size: "2", mode: "dual_short" }],
    ["NaN leverage", { contract: "ETH_USDT", size: "0", mode: "dual_long", leverage: "NaN" }],
    ["negative leverage", { contract: "ETH_USDT", size: "1", mode: "dual_long", leverage: "-5" }],
    ["negative cross_leverage_limit", { contract: "ETH_USDT", size: "1", mode: "dual_long", leverage: "0", cross_leverage_limit: "-1" }],
    ["Infinity crossLeverageLimit", { contract: "ETH_USDT", size: "1", mode: "dual_long", crossLeverageLimit: "Infinity" }],
    ["bad entry_price on zero row", { contract: "ETH_USDT", size: "0", mode: "dual_long", entry_price: "NaN" }],
    ["bad mark_price", { contract: "ETH_USDT", size: "1", mode: "dual_long", mark_price: Number.NaN }],
    ["whitespace liq_price", { contract: "ETH_USDT", size: "1", mode: "dual_long", liq_price: "   " }],
    ["object unrealised_pnl", { contract: "ETH_USDT", size: "1", mode: "dual_long", unrealised_pnl: {} }],
    ["boolean margin", { contract: "ETH_USDT", size: "1", mode: "dual_long", margin: true }],
  ];

  for (const [name, badRow] of gateBadRows) {
    const single = makeGateWithRows(() => [badRow]);
    await assertBatchRejectedAsUntrustedSnapshot(`gate single bad row (${name})`, () =>
      single.getPositions(0, { forceRefresh: true }),
    );
    count();
    const mixed = makeGateWithRows(() => [validGateLong, validGateZeroRows[0], badRow]);
    await assertBatchRejectedAsUntrustedSnapshot(`gate mixed batch bad row (${name})`, () =>
      mixed.getPositions(0, { forceRefresh: true }),
    );
    count();
  }

  // 2b. Gate cache safety: failed corrupt refresh invalidates old cache and does not poison subsequent reads
  {
    let phase: "good" | "bad" | "recovered" = "good";
    let calls = 0;
    const gate = makeGateWithRows(() => {
      calls++;
      if (phase === "good") return [validGateLong];
      if (phase === "bad") return [validGateLong, { contract: "ETH_USDT", size: "NaN", mode: "dual_long" }];
      return [validGateShort];
    });
    const first = await gate.getPositions(0, { forceRefresh: true });
    assert.equal(first.length, 1);
    assert.equal(first[0].contract, "BTC_USDT");
    assert.equal(calls, 1);

    phase = "bad";
    await assertBatchRejectedAsUntrustedSnapshot("gate cache poison guard", () =>
      gate.getPositions(0, { forceRefresh: true }),
    );
    assert.equal(calls, 2);

    phase = "recovered";
    const third = await gate.getPositions(0);
    assert.equal(calls, 3);
    assert.equal(third.length, 1);
    assert.equal(third[0].contract, "ETH_USDT");
    count();
  }

  // =========================================================================
  // 3. Three-venue parity: Gate vs Binance vs OKX
  // =========================================================================
  const validBinanceLong = {
    symbol: "BTCUSDT",
    positionAmt: "0.25",
    positionSide: "LONG",
    leverage: "10",
    entryPrice: "60000",
    markPrice: "60200",
    liquidationPrice: "52000",
    unRealizedProfit: "50",
    positionInitialMargin: "1500",
  };
  const validBinanceZero = {
    symbol: "ETHUSDT",
    positionAmt: "0.000",
    positionSide: "SHORT",
    leverage: "5",
    entryPrice: "0",
    markPrice: "2000",
    liquidationPrice: "0",
    unRealizedProfit: "0",
    positionInitialMargin: "0",
  };
  const validBinanceNonUsdtZero = {
    symbol: "BTCUSDC",
    positionAmt: "0",
    positionSide: "LONG",
    leverage: "5",
    entryPrice: "0",
    markPrice: "60000",
  };

  const validOkxLong = {
    instId: "BTC-USDT-SWAP",
    pos: "2",
    posSide: "long",
    lever: "10",
    avgPx: "60000",
    markPx: "60200",
    liqPx: "",
    upl: "40",
    imr: "120",
    notionalUsd: "1200",
  };
  const validOkxZero = {
    instId: "ETH-USDT-SWAP",
    pos: "0",
    posSide: "short",
    lever: "5",
    avgPx: "",
    markPx: "2000",
    liqPx: "",
    upl: "0",
    imr: "",
    margin: "",
    notionalUsd: "0",
  };
  const validOkxCoinSwap = {
    instId: "BTC-USD-SWAP",
    pos: "5",
    posSide: "long",
    lever: "10",
    avgPx: "60000",
    markPx: "60000",
    upl: "0",
    notionalUsd: "500",
  };

  // 3a. Pure zero rows return [] across all three venues
  assert.deepEqual(await makeGateWithRows(() => [validGateZeroRows[0]]).getPositions(0, { forceRefresh: true }), []);
  assert.deepEqual(await makeBinanceWithRows(() => [validBinanceZero, validBinanceNonUsdtZero]).getPositions(0, { forceRefresh: true }), []);
  assert.deepEqual(await makeOkxWithRows(() => [validOkxZero, validOkxCoinSwap]).getPositions(0, { forceRefresh: true }), []);
  count();

  // 3b. Active + zero (+ valid non-USDT) returns only active USDT position across all three venues
  const [gPos, bPos, oPos] = await Promise.all([
    makeGateWithRows(() => [validGateLong, validGateZeroRows[0]]).getPositions(0, { forceRefresh: true }),
    makeBinanceWithRows(() => [validBinanceLong, validBinanceZero, validBinanceNonUsdtZero]).getPositions(0, { forceRefresh: true }),
    makeOkxWithRows(() => [validOkxLong, validOkxZero, validOkxCoinSwap]).getPositions(0, { forceRefresh: true }),
  ]);
  assert.deepEqual(
    [gPos.map((p) => p.contract), bPos.map((p) => p.contract), oPos.map((p) => p.contract)],
    [["BTC_USDT"], ["BTC_USDT"], ["BTC_USDT"]],
  );
  count();

  // 3c. Parity matrix of bad rows: every category rejects the whole batch identically across all 3 venues
  const parityBadCases: Array<{
    name: string;
    gate: unknown;
    binance: unknown;
    okx: unknown;
  }> = [
    { name: "non-array response", gate: { bad: true }, binance: { bad: true }, okx: { bad: true } },
    { name: "null row in mixed batch", gate: [validGateLong, null], binance: [validBinanceLong, null], okx: [validOkxLong, null] },
    { name: "array row in mixed batch", gate: [validGateLong, []], binance: [validBinanceLong, []], okx: [validOkxLong, []] },
    {
      name: "empty symbol/contract on zero row",
      gate: [validGateLong, { contract: "", size: "0", mode: "dual_long" }],
      binance: [validBinanceLong, { symbol: "", positionAmt: "0", positionSide: "LONG" }],
      okx: [validOkxLong, { instId: "", pos: "0", posSide: "long" }],
    },
    {
      name: "suffix-only symbol/contract",
      gate: [validGateLong, { contract: "_USDT", size: "1", mode: "dual_long" }],
      binance: [validBinanceLong, { symbol: "USDT", positionAmt: "1", positionSide: "LONG" }],
      okx: [validOkxLong, { instId: "-USDT-SWAP", pos: "1", posSide: "long" }],
    },
    {
      name: "whitespace-padded symbol/contract",
      gate: [validGateLong, { contract: " ETH_USDT ", size: "1", mode: "dual_long" }],
      binance: [validBinanceLong, { symbol: " ETHUSDT ", positionAmt: "1", positionSide: "LONG" }],
      okx: [validOkxLong, { instId: " ETH-USDT-SWAP ", pos: "1", posSide: "long" }],
    },
    {
      name: "lowercase nonzero contract/symbol",
      gate: [{ contract: "btc_usdt", size: "1", mode: "dual_long" }],
      binance: [{ symbol: "btcusdt", positionAmt: "1", positionSide: "LONG" }],
      okx: [{ instId: "btc-usdt-swap", pos: "1", posSide: "long" }],
    },
    {
      name: "missing quantity",
      gate: [validGateLong, { contract: "ETH_USDT", mode: "dual_long" }],
      binance: [validBinanceLong, { symbol: "ETHUSDT", positionSide: "LONG" }],
      okx: [validOkxLong, { instId: "ETH-USDT-SWAP", posSide: "long" }],
    },
    {
      name: "empty string quantity",
      gate: [validGateLong, { contract: "ETH_USDT", size: "", mode: "dual_long" }],
      binance: [validBinanceLong, { symbol: "ETHUSDT", positionAmt: "", positionSide: "LONG" }],
      okx: [validOkxLong, { instId: "ETH-USDT-SWAP", pos: "", posSide: "long" }],
    },
    {
      name: "NaN quantity",
      gate: [validGateLong, { contract: "ETH_USDT", size: "NaN", mode: "dual_long" }],
      binance: [validBinanceLong, { symbol: "ETHUSDT", positionAmt: "NaN", positionSide: "LONG" }],
      okx: [validOkxLong, { instId: "ETH-USDT-SWAP", pos: "NaN", posSide: "long" }],
    },
    {
      name: "Infinity quantity",
      gate: [validGateLong, { contract: "ETH_USDT", size: "Infinity", mode: "dual_long" }],
      binance: [validBinanceLong, { symbol: "ETHUSDT", positionAmt: "Infinity", positionSide: "LONG" }],
      okx: [validOkxLong, { instId: "ETH-USDT-SWAP", pos: "Infinity", posSide: "long" }],
    },
    {
      name: "hexadecimal quantity",
      gate: [validGateLong, { contract: "ETH_USDT", size: "0x10", mode: "dual_long" }],
      binance: [validBinanceLong, { symbol: "ETHUSDT", positionAmt: "0x10", positionSide: "LONG" }],
      okx: [validOkxLong, { instId: "ETH-USDT-SWAP", pos: "0x10", posSide: "long" }],
    },
    {
      name: "nonzero scientific underflow to zero",
      gate: [validGateLong, { contract: "ETH_USDT", size: "1e-400", mode: "dual_long" }],
      binance: [validBinanceLong, { symbol: "ETHUSDT", positionAmt: "1e-400", positionSide: "LONG" }],
      okx: [validOkxLong, { instId: "ETH-USDT-SWAP", pos: "1e-400", posSide: "long" }],
    },
    {
      name: "boolean quantity",
      gate: [validGateLong, { contract: "ETH_USDT", size: false, mode: "dual_long" }],
      binance: [validBinanceLong, { symbol: "ETHUSDT", positionAmt: false, positionSide: "LONG" }],
      okx: [validOkxLong, { instId: "ETH-USDT-SWAP", pos: false, posSide: "long" }],
    },
    {
      name: "invalid direction enum",
      gate: [validGateLong, { contract: "ETH_USDT", size: "1", mode: "invalid_side" }],
      binance: [validBinanceLong, { symbol: "ETHUSDT", positionAmt: "1", positionSide: "INVALID" }],
      okx: [validOkxLong, { instId: "ETH-USDT-SWAP", pos: "1", posSide: "invalid" }],
    },
    {
      name: "hedge direction and sign mismatch (long side negative)",
      gate: [validGateLong, { contract: "ETH_USDT", size: "-1", mode: "dual_long" }],
      binance: [validBinanceLong, { symbol: "ETHUSDT", positionAmt: "-1", positionSide: "LONG" }],
      okx: [validOkxLong, { instId: "ETH-USDT-SWAP", pos: "-1", posSide: "long" }],
    },
    {
      name: "hedge direction and sign mismatch (short side inverted)",
      gate: [validGateLong, { contract: "ETH_USDT", size: "1", mode: "dual_short" }],
      binance: [validBinanceLong, { symbol: "ETHUSDT", positionAmt: "1", positionSide: "SHORT" }],
      okx: [validOkxLong, { instId: "ETH-USDT-SWAP", pos: "-1", posSide: "short" }],
    },
    {
      name: "corrupt optional numeric field (NaN price)",
      gate: [validGateLong, { contract: "ETH_USDT", size: "1", mode: "dual_long", entry_price: "NaN" }],
      binance: [validBinanceLong, { symbol: "ETHUSDT", positionAmt: "1", positionSide: "LONG", entryPrice: "NaN" }],
      okx: [validOkxLong, { instId: "ETH-USDT-SWAP", pos: "1", posSide: "long", avgPx: "NaN" }],
    },
    {
      name: "negative optional leverage",
      gate: [validGateLong, { contract: "ETH_USDT", size: "1", mode: "dual_long", leverage: "-3" }],
      binance: [validBinanceLong, { symbol: "ETHUSDT", positionAmt: "1", positionSide: "LONG", leverage: "-3" }],
      okx: [validOkxLong, { instId: "ETH-USDT-SWAP", pos: "1", posSide: "long", lever: "-3" }],
    },
    {
      name: "corrupt non-USDT row still rejects whole batch",
      gate: [validGateLong, { contract: "BTC_USD", size: "1", mode: "dual_long" }],
      binance: [validBinanceLong, { symbol: "BTCUSDC", positionAmt: "NaN", positionSide: "LONG" }],
      okx: [validOkxLong, { instId: "BTC-USD-SWAP", pos: "NaN", posSide: "long" }],
    },
  ];

  for (const tc of parityBadCases) {
    await assertBatchRejectedAsUntrustedSnapshot(`gate parity (${tc.name})`, () =>
      makeGateWithRows(() => tc.gate).getPositions(0, { forceRefresh: true }),
    );
    await assertBatchRejectedAsUntrustedSnapshot(`binance parity (${tc.name})`, () =>
      makeBinanceWithRows(() => tc.binance).getPositions(0, { forceRefresh: true }),
    );
    await assertBatchRejectedAsUntrustedSnapshot(`okx parity (${tc.name})`, () =>
      makeOkxWithRows(() => tc.okx).getPositions(0, { forceRefresh: true }),
    );
    count();
  }

  // =========================================================================
  // 4. V1.1 regression: Nonzero symbol/contract strictness + Chinese symbol compat
  // =========================================================================
  // 4a. Binance nonzero lowercase `btcusdt` & nonzero non-USDT `BTCUSDC` must reject, never silently return []
  await assertBatchRejectedAsUntrustedSnapshot("binance nonzero lowercase btcusdt", () =>
    makeBinanceWithRows(() => [
      { symbol: "btcusdt", positionAmt: "1.5", positionSide: "LONG", leverage: "5", entryPrice: "60000", markPrice: "60100" },
    ]).getPositions(0, { forceRefresh: true }),
  );
  await assertBatchRejectedAsUntrustedSnapshot("binance nonzero non-USDT BTCUSDC", () =>
    makeBinanceWithRows(() => [
      { symbol: "BTCUSDC", positionAmt: "1.5", positionSide: "LONG", leverage: "5", entryPrice: "60000", markPrice: "60100" },
    ]).getPositions(0, { forceRefresh: true }),
  );
  count();

  // 4b. Binance baseline Chinese contract `币安人生USDT` must parse cleanly (active + zero)
  const binanceCnActive = await makeBinanceWithRows(() => [
    {
      symbol: "币安人生USDT",
      positionAmt: "120",
      positionSide: "LONG",
      leverage: "3",
      entryPrice: "0.15",
      markPrice: "0.16",
      liquidationPrice: "0.08",
      unRealizedProfit: "1.2",
      positionInitialMargin: "6",
    },
    {
      symbol: "币安人生USDT",
      positionAmt: "0",
      positionSide: "SHORT",
      leverage: "3",
      entryPrice: "0",
      markPrice: "0.16",
    },
  ]).getPositions(0, { forceRefresh: true });
  assert.equal(binanceCnActive.length, 1);
  assert.equal(binanceCnActive[0].contract, "币安人生_USDT");
  assert.equal(binanceCnActive[0].size, "120");
  assert.equal(binanceCnActive[0].positionSide, "LONG");
  count();

  // 4c. OKX SWAP snapshot containing nonzero `BTC-USDT` (missing -SWAP) must reject, never silently return []
  await assertBatchRejectedAsUntrustedSnapshot("okx SWAP nonzero BTC-USDT (non-SWAP)", () =>
    makeOkxWithRows(() => [
      { instId: "BTC-USDT", pos: "2", posSide: "long", lever: "5", avgPx: "60000", markPx: "60100", upl: "20" },
    ]).getPositions(0, { forceRefresh: true }),
  );
  await assertBatchRejectedAsUntrustedSnapshot("okx SWAP zero BTC-USDT (non-SWAP)", () =>
    makeOkxWithRows(() => [
      { instId: "BTC-USDT", pos: "0", posSide: "long", lever: "5" },
    ]).getPositions(0, { forceRefresh: true }),
  );
  count();

  // 4d. Gate Unicode contract compat `币安人生_USDT`
  const gateCnActive = await makeGateWithRows(() => [
    { contract: "币安人生_USDT", size: "50", mode: "dual_long", leverage: "0", cross_leverage_limit: "5", entry_price: "0.15", mark_price: "0.16" },
  ]).getPositions(0, { forceRefresh: true });
  assert.equal(gateCnActive.length, 1);
  assert.equal(gateCnActive[0].contract, "币安人生_USDT");
  assert.equal(gateCnActive[0].size, "50");
  count();

  // =========================================================================
  // 5. V1.1 regression: Strict account equity validation across OKX / Binance / Gate
  // =========================================================================
  const makeOkxAccountClient = (payload: unknown) => {
    const okx = new OkxClient("offline-key", "offline-secret", "offline-pass", true, false);
    (okx as any).request = async (_m: string, endpoint: string) =>
      endpoint === "/api/v5/account/balance" ? payload : [];
    return okx;
  };
  const makeBinanceAccountClient = (payload: unknown) => {
    const binance = new BinanceClient("offline-key", "offline-secret", true, false);
    (binance as any).signedFetch = async () => payload;
    return binance;
  };
  const makeGateAccountClient = (payload: unknown) => {
    const gate = new GateClient("offline-key", "offline-secret", true);
    (gate as any).request = async () => payload;
    return gate;
  };

  // 5a. Exact reproducer: OKX cashBal=1000, eq=0, upl=bad, availBal=900 must reject (never forge +1000 equity)
  const okxBadAccountCases: Array<[string, unknown]> = [
    [
      "reproducer cashBal=1000 eq=0 upl=bad availBal=900",
      [{ details: [{ ccy: "USDT", cashBal: "1000", eq: "0", upl: "bad", availBal: "900" }] }],
    ],
    [
      "eq=0 conflicting with cashBal=1000 upl=0",
      [{ details: [{ ccy: "USDT", cashBal: "1000", eq: "0", upl: "0", availBal: "900" }] }],
    ],
    [
      "eq=0 conflicting with cashBal=1000 upl=''",
      [{ details: [{ ccy: "USDT", cashBal: "1000", eq: "0", upl: "", availBal: "900" }] }],
    ],
    [
      "missing eq must not fallback to cashBal",
      [{ details: [{ ccy: "USDT", cashBal: "1000", upl: "0", availBal: "900" }] }],
    ],
    [
      "empty eq must not fallback to cashBal",
      [{ details: [{ ccy: "USDT", cashBal: "1000", eq: "", upl: "0", availBal: "900" }] }],
    ],
    [
      "non-numeric eq",
      [{ details: [{ ccy: "USDT", cashBal: "1000", eq: "NaN", upl: "0", availBal: "900" }] }],
    ],
    [
      "bad availBal",
      [{ details: [{ ccy: "USDT", cashBal: "1000", eq: "1000", upl: "0", availBal: "bad" }] }],
    ],
    [
      "bad totalEq",
      [{ totalEq: "bad", details: [{ ccy: "USDT", cashBal: "1000", eq: "1000", upl: "0", availBal: "900" }] }],
    ],
  ];
  for (const [label, payload] of okxBadAccountCases) {
    await assert.rejects(() => makeOkxAccountClient(payload).getFuturesAccount(), Error, `OKX account ${label}`);
    count();
  }

  // Legitimate OKX zero account & legitimate positive account still work
  const okxZeroAcc = await makeOkxAccountClient([
    { details: [{ ccy: "USDT", cashBal: "0", eq: "0", upl: "0", availBal: "0" }] },
  ]).getFuturesAccount();
  assert.equal(okxZeroAcc.total, "0");
  assert.equal(okxZeroAcc.unrealisedPnl, "0");
  const okxValidAcc = await makeOkxAccountClient([
    { totalEq: "1010", details: [{ ccy: "USDT", cashBal: "1000", eq: "1010", eqUsd: "1010", upl: "10", availBal: "900", frozenBal: "100", imr: "70", ordFrozen: "30" }] },
  ]).getFuturesAccount();
  assert.equal(okxValidAcc.total, "1000");
  assert.equal(okxValidAcc.unrealisedPnl, "10");
  assert.equal(okxValidAcc.available, "900");
  assert.equal(okxValidAcc.dashboardBalance.walletBalanceUsdt, 1000);
  count();

  // 5b. Binance & Gate bad account equity checks (no silent fallback forging positive equity)
  await assert.rejects(
    () => makeBinanceAccountClient({ totalWalletBalance: "1000", availableBalance: "900", totalUnrealizedProfit: "bad" }).getFuturesAccount(),
    Error,
  );
  await assert.rejects(
    () => makeBinanceAccountClient({ totalWalletBalance: "1000", availableBalance: "900", totalUnrealizedProfit: "0", totalMarginBalance: "0" }).getFuturesAccount(),
    Error,
  );
  await assert.rejects(() => makeBinanceAccountClient([]).getFuturesAccount(), Error);
  await assert.rejects(
    () => makeGateAccountClient({ total: "1000", available: "900", unrealised_pnl: "bad" }).getFuturesAccount(),
    Error,
  );
  await assert.rejects(
    () => makeGateAccountClient({ total: "1000", available: "900", unrealised_pnl: "0", cross_margin_balance: "0" }).getFuturesAccount(),
    Error,
  );
  await assert.rejects(() => makeGateAccountClient([]).getFuturesAccount(), Error);
  count();

  // =========================================================================
  // 6. Deterministic concurrent forceRefresh race protection (Gate / Binance / OKX)
  // =========================================================================
  async function verifyConcurrentForceRefreshRaces(
    venue: string,
    makeDeferredClient: (queue: Array<Deferred<any>>) => {
      getPositions: (retries?: number, opts?: { forceRefresh?: boolean }) => Promise<any[]>;
    },
    freshPayload: any[],
    badPayload: any[],
    expectedContract: string,
  ) {
    // Scenario A: A(forceRefresh) starts -> B(forceRefresh) starts -> B succeeds with position -> A arrives late with []
    {
      const defA = createDeferred<any>();
      const defB = createDeferred<any>();
      const client = makeDeferredClient([defA, defB]);

      const reqA = client.getPositions(0, { forceRefresh: true });
      const reqB = client.getPositions(0, { forceRefresh: true });

      defB.resolve(freshPayload);
      const resB = await reqB;
      assert.equal(resB.length, 1, `${venue} Scenario A: B should return active position`);
      assert.equal(resB[0].contract, expectedContract);

      defA.resolve([]);
      await assert.rejects(
        () => reqA,
        (err: unknown) => err instanceof PositionSnapshotInvalidatedError,
        `${venue} Scenario A: stale A returning [] must be rejected instead of exposing stale flat`,
      );

      // Cached snapshot must remain B's fresh position (no extra network call)
      const cached = await client.getPositions(0);
      assert.equal(cached.length, 1, `${venue} Scenario A: late A must not overwrite cache with []`);
      assert.equal(cached[0].contract, expectedContract);
      count();
    }

    // Scenario B: A(forceRefresh) starts -> B(forceRefresh) starts -> B fails on bad batch -> A arrives late with []
    {
      const defA = createDeferred<any>();
      const defB = createDeferred<any>();
      const defC = createDeferred<any>();
      const client = makeDeferredClient([defA, defB, defC]);

      const reqA = client.getPositions(0, { forceRefresh: true });
      const reqB = client.getPositions(0, { forceRefresh: true });

      defB.resolve(badPayload);
      await assertBatchRejectedAsUntrustedSnapshot(`${venue} Scenario B: B bad batch`, () => reqB);

      defA.resolve([]);
      await assertBatchRejectedAsUntrustedSnapshot(`${venue} Scenario B: late A after B bad batch`, () => reqA);

      // Next read must NOT hit a poisoned empty cache from A; it must issue fresh read C
      defC.resolve(freshPayload);
      const resC = await client.getPositions(0);
      assert.equal(resC.length, 1, `${venue} Scenario B: cache must stay empty after failure so C fetches fresh position`);
      assert.equal(resC[0].contract, expectedContract);
      count();
    }
  }

  await verifyConcurrentForceRefreshRaces(
    "Gate(REST)",
    (queue) => {
      let idx = 0;
      const gate = new GateClient("offline-key", "offline-secret", true);
      (gate as any).request = () => queue[idx++].promise;
      return gate;
    },
    [validGateShort],
    [{ contract: "ETH_USDT", size: "NaN", mode: "dual_short" }],
    "ETH_USDT",
  );

  await verifyConcurrentForceRefreshRaces(
    "Gate(futuresApi.listPositions)",
    (queue) => {
      let idx = 0;
      const gate = new GateClient("offline-key", "offline-secret", true);
      gate.futuresApi.listPositions = async () => ({ body: await queue[idx++].promise });
      return gate;
    },
    [validGateShort],
    [{ contract: "ETH_USDT", size: "NaN", mode: "dual_short" }],
    "ETH_USDT",
  );

  await verifyConcurrentForceRefreshRaces(
    "Binance",
    (queue) => {
      let idx = 0;
      const binance = new BinanceClient("offline-key", "offline-secret", true, false);
      (binance as any).readPositionRisk = () => queue[idx++].promise;
      return binance;
    },
    [validBinanceLong],
    [{ symbol: "btcusdt", positionAmt: "1", positionSide: "LONG" }],
    "BTC_USDT",
  );

  await verifyConcurrentForceRefreshRaces(
    "OKX",
    (queue) => {
      let idx = 0;
      const okx = new OkxClient("offline-key", "offline-secret", "offline-pass", true, false);
      (okx as any).request = () => queue[idx++].promise;
      return okx;
    },
    [validOkxLong],
    [{ instId: "BTC-USDT", pos: "1", posSide: "long" }],
    "BTC_USDT",
  );

  // Scenario C: Gate non-forceRefresh A + invalidatePositionsCache() + forceRefresh B succeeds -> late A returns B's snapshot (never stale [])
  {
    const defA = createDeferred<any>();
    const defB = createDeferred<any>();
    let idx = 0;
    const gate = new GateClient("offline-key", "offline-secret", true);
    gate.futuresApi.listPositions = async () => ({ body: await (idx++ === 0 ? defA : defB).promise });

    const reqA = gate.getPositions(0);
    (gate as any).invalidatePositionsCache();
    const reqB = gate.getPositions(0, { forceRefresh: true });
    defB.resolve([{ contract: "BTC_USDT", size: "0.001" }]);
    const resB = await reqB;
    assert.deepEqual(resB.map(({ contract, size }) => ({ contract, size })), [minimalStubRow]);

    defA.resolve([]);
    const resA = await reqA;
    assert.deepEqual(resA, resB, "Late non-forceRefresh A must not deliver stale empty []");
    assert.deepEqual(await gate.getPositions(0), resB);
    count();
  }

  // =========================================================================
  // 7. End-to-end offline order / risk-increase admission & interception checks
  // =========================================================================
  const db = quantDb;
  await db.executeMultiple(CREATE_TABLES_SQL);
  await bindRuntimeOwner(db);
  await seedConfiguredAccountHistory(db, 1000);

  const { setRuntimeConfigOverrides, clearRuntimeConfigOverrides } = await import("../../src/utils/runtimeConfig");
  setRuntimeConfigOverrides({ CRYPTO_GLOBAL_MAX_NET_SIDE_NOTIONAL_MULT: "2" });
  try {
    const okRow = { ...validOkxLong, pos: "1", markPx: "50000", notionalUsd: "500", imr: "50" };
    const account = await makeOkxAccountClient([{ totalEq: "1000", details: [
      { ccy: "USDT", eq: "1000", eqUsd: "1000", cashBal: "1000", upl: "0", availBal: "900" },
    ] }]).getFuturesAccount();
    const budgetFor = (client: any, notionalUsdt = 300, side: "long" | "short" = "long", accountSnapshot = account) =>
      assertCryptoCrossEngineRiskBudget({ db, client, accountSnapshot, symbol: "ETH", side,
        channel: "multi_quant", requiredMarginUsdt: 30, notionalUsdt });
    const btc = "BTC_USDT";
    const specGate = { name: btc, quanto_multiplier: "0.002", order_price_round: "0.1",
      order_size_min: "1", order_size_max: "10000" };
    const heldGate = { contract: btc, size: "5", mark_price: "50000", margin: "50", mode: "dual_long", leverage: "10" };
    const orderGate = { contract: btc, size: 1, price: 50000, expectedLeverage: 10, tif: "ioc" };
    function gateChain(spec: (contract: string, n: number) => unknown, positions: () => unknown[] = () => [heldGate]) {
      const client = makeGateWithRows(() => [heldGate]);
      let requests = 0;
      (client as any).request = async (_method: string, path: string) => {
        if (path.endsWith("/accounts")) return { currency: "USDT", total: "1000", available: "900", unrealised_pnl: "0", in_dual_mode: true };
        if (path.includes("/dual_comp/positions/")) return [{ contract: btc, leverage: "0", cross_leverage_limit: "10" }];
        if (path.endsWith("/positions")) return positions();
        assert.match(path, /\/contracts\//);
        return spec(path.split("/").at(-1)!, ++requests);
      };
      return { client, requests: () => requests };
    }
    const snapshotBudget = (client: GateClient, positionsSnapshot: any[], dbClient = db) =>
      assertCryptoCrossEngineRiskBudget({ db: dbClient, client, accountSnapshot: account, positionsSnapshot,
        symbol: "ETH", side: "long", channel: "multi_quant", requiredMarginUsdt: 30, notionalUsdt: 1600 });
    // A fresh native value is independent of an expired specification. A previously
    // delivered valuation must still fail as soon as its own specification expires.
    for (const mark_price of [undefined, "50000"]) {
      const native = { ...heldGate, mark_price, value: "500" };
      let row: Record<string, unknown> = native;
      const chain = gateChain(() => specGate, () => [row]);
      const { client } = chain;
      const realNow = Date.now;
      const start = realNow();
      let age = 0;
      Date.now = () => start + age;
      try {
        const checkNative = async () => {
          for (const additional of [300, 1500, 1600]) {
            const result = await budgetFor(client, additional);
            const label = JSON.stringify({ mark_price, age, additional, result });
            assert.equal(result.metrics.sameSideNotional, 500, label);
            assert.equal(result.metrics.existingCryptoMargin, 50, label);
            assert.equal(result.allowed, additional <= 1500, label);
            if (additional > 1500) assert.equal(result.reasonCode, "cross_engine_side_notional_cap", label);
          }
          count();
        };
        await checkNative();
        assert.equal(chain.requests(), 0);
        await client.getContractInfo(btc);
        age = 59999;
        await checkNative();
        const old = await client.getPositions();
        assert.equal(old[0].exposure.basePerUnit, 0.002);
        age = 60000;
        assert.equal((await snapshotBudget(client, old)).reasonCode, "cross_engine_positions_read_failed");
        const current = await client.getPositions();
        assert.equal(current[0].exposure.basePerUnit, null);
        assert.equal(current[0].exposure.source, "value");
        assert.equal((await snapshotBudget(client, current)).reasonCode, "cross_engine_side_notional_cap");
        for (age of [60000, 60001, 3600000]) await checkNative();
        assert.equal(chain.requests(), 1, "no implicit metadata calls from positions or budget");
        for (row of [
          { ...native, value: undefined },
          { ...native, value: "500junk" },
          { ...native, quanto_multiplier: "0.002", quantoMultiplier: "0.0002" },
          { ...native, mark_price: "50000", quanto_multiplier: "0.0002" },
        ]) {
          assert.equal((await budgetFor(client)).reasonCode, "cross_engine_positions_read_failed");
        }
        row = heldGate;
        assert.equal((await budgetFor(client)).reasonCode, "cross_engine_positions_read_failed");
        await client.getContractInfo(btc);
        assert.equal(chain.requests(), 2);
        assert.equal((await budgetFor(client)).metrics.sameSideNotional, 500);
        assert.equal((await budgetFor(client, 1600)).reasonCode, "cross_engine_side_notional_cap");
        count();
      } finally { Date.now = realNow; }
    }
    {
      const realNow = Date.now;
      let clock = realNow();
      Date.now = () => clock;
      try {
        const pending = createDeferred<unknown>();
        const chain = gateChain((contract, n) => n === 2 ? pending.promise : { ...specGate, name: contract },
          () => [{ ...heldGate, value: "500" }]);
        const { client } = chain;
        await client.getContractInfo(btc);
        clock += 60001;
        const nativeSnapshot = await client.getPositions();
        assert.equal((await snapshotBudget(client, nativeSnapshot)).metrics.sameSideNotional, 500);
        const refresh = client.getContractInfo(btc);
        assert.equal((await snapshotBudget(client, nativeSnapshot)).reasonCode, "cross_engine_positions_read_failed");
        await client.getContractInfo("ETH_USDT", true);
        assert.equal((await budgetFor(client)).reasonCode, "cross_engine_positions_read_failed");
        clock += 3600000;
        assert.equal((await budgetFor(client)).reasonCode, "cross_engine_positions_read_failed");
        pending.resolve({ ...specGate, name: "ETH_USDT" });
        await assert.rejects(refresh, /identity/);
        clock += 3600000;
        assert.equal((await budgetFor(client)).reasonCode, "cross_engine_positions_read_failed");
        await client.getContractInfo(btc);
        assert.equal((await budgetFor(client)).allowed, true);
        assert.equal((await snapshotBudget(client, nativeSnapshot)).reasonCode, "cross_engine_positions_read_failed");
        count();
      } finally { Date.now = realNow; }
    }
    const oldSpec = { ...specGate, quanto_multiplier: "0.0002" };
    const wrongSpec = { ...specGate, name: "ETH_USDT" };

    {
      const chain = gateChain(() => specGate);
      const cap = await chain.client.withOrderPreparation(orderGate, async () => {
        await chain.client.assertTradingInstrumentAvailable(btc);
        const spec = await chain.client.getContractInfo(btc);
        spec.quantoMultiplier = 0.0002;
        assert.equal((await chain.client.getContractInfo(btc)).quantoMultiplier, 0.002);
        return budgetFor(chain.client, 1600);
      });
      assert.equal(chain.requests(), 1, "one verified contract read per preparation");
      assert.equal(cap.metrics.sameSideNotional, 500);
      assert.equal(cap.reasonCode, "cross_engine_side_notional_cap");
      count();
    }
    for (const fields of [
      { quanto_multiplier: "0.0002", quantoMultiplier: "0.002" },
      { quantoMultiplier: "0.0002" }, { priceTick: "0.01" }, { orderSizeMin: "0.1" },
      { enableDecimal: true, enable_decimal: false }, { order_price_round: "0.1junk" },
    ]) {
      const chain = gateChain(() => ({ ...specGate, ...fields }));
      await assert.rejects(chain.client.withOrderPreparation(orderGate, async () => assert.fail("unsafe preparation")), /Gate/);
      assert.equal(chain.requests(), 1);
      assert.equal((await budgetFor(chain.client, 1600)).reasonCode, "cross_engine_positions_read_failed");
      count();
    }
    // A barrier replaces the 25 ms delay in the reproducer. Always settle the second read first.
    for (const outcome of ["old-success", "old-invalid", "old-error", "new-invalid", "new-error"]) {
      const started = createDeferred<void>();
      const first = createDeferred<unknown>();
      const chain = gateChain((_, n) => {
        if (n === 1) { started.resolve(); return first.promise; }
        if (n === 2 && outcome === "new-invalid") return wrongSpec;
        if (n === 2 && outcome === "new-error") throw new Error("new transport failure");
        return specGate;
      });
      let submits = 0;
      const old = chain.client.withOrderPreparation(orderGate, async () => { submits++; });
      await started.promise;
      const latest = chain.client.getContractInfo(btc, true);
      if (outcome.startsWith("new-")) await assert.rejects(latest);
      else assert.equal((await latest).quantoMultiplier, 0.002);
      if (outcome === "old-error") first.reject(new Error("late failure"));
      else first.resolve(outcome === "old-invalid" ? wrongSpec : oldSpec);
      await assert.rejects(old);
      assert.equal(submits, 0);
      assert.equal(chain.requests(), 2);
      const cap = await budgetFor(chain.client, 1600);
      if (outcome.startsWith("new-")) {
        assert.equal(cap.reasonCode, "cross_engine_positions_read_failed");
        assert.equal((await chain.client.getContractInfo(btc)).quantoMultiplier, 0.002);
        assert.equal(chain.requests(), 3);
      } else {
        assert.equal(cap.reasonCode, "cross_engine_side_notional_cap");
        assert.equal(cap.metrics.sameSideNotional, 500);
        assert.equal((await chain.client.getContractInfo(btc)).quantoMultiplier, 0.002);
        assert.equal(chain.requests(), 2);
      }
      count();
    }
    {
      let next = oldSpec;
      const chain = gateChain(contract => contract === btc ? next : wrongSpec);
      await chain.client.getContractInfo(btc);
      const held = await chain.client.getPositions();
      assert.equal(held[0].exposure.notional, 50);
      await chain.client.getContractInfo("ETH_USDT", true);
      assert.equal((await snapshotBudget(chain.client, held)).allowed, true, "independent contract");
      assert.equal((await snapshotBudget(chain.client, structuredClone(held))).allowed, false);
      next = specGate;
      const original = db.execute.bind(db);
      let refreshed = false;
      const interleaved = { execute: async (...args: Parameters<typeof db.execute>) => {
        if (String(args[0]).includes("llm_resting_orders") && !refreshed) {
          refreshed = true;
          await chain.client.getContractInfo(btc, true);
        }
        return original(...args);
      } } as typeof db;
      assert.equal((await snapshotBudget(chain.client, held, interleaved)).reasonCode, "cross_engine_positions_read_failed");
      assert.equal(refreshed, true);
      assert.equal((await snapshotBudget(chain.client, held)).allowed, false);
      assert.equal((await chain.client.getPositions())[0].exposure.notional, 500);
      const delivered = await chain.client.getPositions();
      next = wrongSpec;
      await assert.rejects(chain.client.getContractInfo(btc, true));
      assert.equal((await snapshotBudget(chain.client, delivered)).allowed, false);
      assert.equal((await chain.client.getPositions())[0].size, "5");
      count();
    }
    {
      const chain = gateChain(contract => contract === btc ? specGate : wrongSpec);
      let sends = 0;
      chain.client.futuresApi.createFuturesOrder = async (_settle: string, order: any) => {
        sends++;
        return { body: { ...order, id: "91", left: 0, status: "finished" } };
      };
      await chain.client.withOrderPreparation(orderGate, async () => {
        await chain.client.getContractInfo("ETH_USDT", true);
        await assert.rejects(chain.client.placeOrder({ ...orderGate, beforeSend: async () => {
          await chain.client.getContractInfo(btc, true);
        } }), /superseded/);
        await assert.rejects(chain.client.getContractInfo(btc), /superseded/);
      });
      assert.equal(sends, 0);
      const realNow = Date.now;
      try {
        Date.now = () => realNow() + 60001;
        assert.equal((await budgetFor(chain.client)).reasonCode, "cross_engine_positions_read_failed");
        assert.equal((await chain.client.getPositions())[0].size, "5");
      } finally { Date.now = realNow; }
      const reads = chain.requests();
      await chain.client.placeOrder({ contract: btc, size: -5, reduceOnly: true });
      assert.equal(chain.requests(), reads + 1);
      assert.equal(sends, 1);
      count();
    }
    {
      const first = createDeferred<unknown>();
      const chain = gateChain((contract, n) => n === 1 ? first.promise : { ...specGate, name: contract });
      const pending = chain.client.getContractInfo(btc, true);
      const independent = await chain.client.getContractInfo("ETH_USDT", true);
      assert.equal(independent.name, "ETH_USDT");
      first.resolve(specGate);
      assert.equal((await pending).quantoMultiplier, 0.002);
      const snapshot = await chain.client.getPositions();
      const now = Date.now;
      try {
        Date.now = () => now() + 1600;
        assert.equal((await snapshotBudget(chain.client, snapshot)).reasonCode, "cross_engine_positions_read_failed");
      } finally { Date.now = now; }
      const fresh = await chain.client.getPositions(0, { forceRefresh: true });
      (chain.client as any).invalidatePositionsCache();
      assert.equal((await snapshotBudget(chain.client, fresh)).reasonCode, "cross_engine_positions_read_failed");
      count();
    }
    const result = await budgetFor(makeOkxWithRows(() => [okRow]));
    assert.equal(result.allowed, true, JSON.stringify(result));
    assert.equal(result.metrics.sameSideNotional, 500);
    const ok = { ...okRow, ctVal: "0.01", ctValCcy: "BTC", lotSz: "0.1", tickSz: "0.01" };
    const gate = { ...validGateLong, size: "5", mark_price: "50000", quanto_multiplier: "0.002", value: "500", margin: "50" };
    const bin = { ...validBinanceLong, positionAmt: "0.01", markPrice: "50000", notional: "500", positionInitialMargin: "50" };
    for (const client of [
      makeOkxWithRows(() => [ok, { ...ok, posSide: "short", pos: "2", notionalUsd: "-1000", imr: "100" }]),
      makeGateWithRows(() => [gate, { ...gate, mode: "dual_short", size: "-10", value: "-1000", margin: "100" }]),
      makeBinanceWithRows(() => [bin, { ...bin, positionSide: "SHORT", positionAmt: "-0.02", notional: "-1000", positionInitialMargin: "100" }]),
    ]) {
      const rows = await client.getPositions();
      assert.equal(rows[0].exposure.quantity * rows[0].exposure.basePerUnit, 0.01);
      assert.equal(rows[1].exposure.side, "short");
      for (const side of ["long", "short"] as const) {
        const existing = side === "long" ? 500 : 1000;
        const boundary = await budgetFor(client, 2000 - existing, side);
        assert.equal(boundary.allowed, true, JSON.stringify(boundary));
        assert.equal(boundary.metrics.sameSideNotional, existing);
        assert.equal(boundary.metrics.existingCryptoMargin, 150);
        assert.equal((await budgetFor(client, 2000 - existing + 1e-7, side)).reasonCode, "cross_engine_side_notional_cap");
        count();
      }
    }
    const nonParity = await makeOkxAccountClient([{ totalEq: "980", details: [
      { ccy: "USDT", eq: "1000", eqUsd: "980", cashBal: "1000", upl: "0", availBal: "900" },
    ] }]).getFuturesAccount();
    const converted = await budgetFor(makeOkxWithRows(() => [{ ...ok, notionalUsd: "490", imr: "" }]), 300, "long", nonParity);
    assert.equal(converted.allowed, true);
    assert.equal(converted.metrics.sameSideNotional, 500);
    assert.equal(converted.metrics.existingCryptoMargin, 50);
    const instrument = {
      instId: "BTC-USDT-SWAP", instType: "SWAP", ctType: "linear", ctValCcy: "BTC", settleCcy: "USDT",
      ctVal: "0.01", lotSz: "0.1", tickSz: "0.1", minSz: "0.1", maxLmtSz: "10000", maxMktSz: "1000", lever: "50",
    };
    const markOnly = { ...okRow, notionalUsd: "" };
    function contractChain(initial: unknown, position: any = markOnly) {
      let payload = initial, requests = 0;
      const client = makeOkxWithRows(() => [position]);
      (client as any).request = async (_method: string, path: string, params: any) => {
        if (path === "/api/v5/account/positions") return [position];
        assert.equal(path, "/api/v5/public/instruments");
        assert.deepEqual(params, { instType: "SWAP", instId: instrument.instId });
        requests++;
        return payload;
      };
      return { client, requests: () => requests, change: (rows: unknown) => { payload = rows; } };
    }
    const valid = contractChain([instrument]);
    const spec = await valid.client.getContractInfo("BTC_USDT");
    assert.equal(spec.instId, instrument.instId);
    assert.equal(spec.quantoMultiplier, 0.01);
    spec.quantoMultiplier = 0.001;
    const cap = await budgetFor(valid.client, 1600);
    assert.equal(cap.metrics.sameSideNotional, 500);
    assert.equal(cap.reasonCode, "cross_engine_side_notional_cap");
    assert.equal((await valid.client.getContractInfo("BTC_USDT")).quantoMultiplier, 0.01);
    assert.equal(valid.requests(), 1);
    count();

    const dated = { ...instrument, instId: "BTC-USDT-260101", ctVal: "0.001" };
    for (const payload of [
      [dated], [{ ...instrument, instId: "BTC-USDC-SWAP", ctVal: "0.001" }],
      [], [instrument, instrument], [dated, instrument], [instrument, dated], [{}], [null],
      ...Object.entries({ instType: "FUTURES", ctValCcy: "ETH", settleCcy: "USDC", quoteCcy: "USD",
        ctType: "inverse", ctVal: "0.001junk", lotSz: "0", tickSz: "0.1junk", ctMult: 0, maxMktSz: "0.05" })
        .map(([field, value]) => [{ ...instrument, [field]: value }]),
    ]) {
      const chain = contractChain(payload);
      await assert.rejects(chain.client.getContractInfo("BTC_USDT"), /OKX/);
      const [position] = await chain.client.getPositions();
      assert.equal(position.size, "1");
      assert.equal(position.exposure.invalid, true);
      assert.equal((await budgetFor(chain.client, 1600)).reasonCode, "cross_engine_positions_read_failed");
      chain.change([instrument]);
      assert.equal((await chain.client.getContractInfo("BTC_USDT")).quantoMultiplier, 0.01);
      assert.equal(chain.requests(), 2);
      assert.equal((await chain.client.getPositions())[0].exposure.notional, 500);
      assert.equal((await budgetFor(chain.client, 1600)).reasonCode, "cross_engine_side_notional_cap");
      count();
    }
    // A late valid response must not revive a specification rejected by a newer refresh.
    const pendingSpec = createDeferred<unknown>();
    const race = contractChain(pendingSpec.promise);
    const early = race.client.getContractInfo("BTC_USDT");
    race.change([dated]);
    await assert.rejects(race.client.getContractInfo("BTC_USDT", true), /OKX/);
    pendingSpec.resolve([instrument]);
    await assert.rejects(early, /Superseded/);
    assert.equal((await budgetFor(race.client)).reasonCode, "cross_engine_positions_read_failed");
    race.change([instrument]);
    assert.equal((await race.client.getContractInfo("BTC_USDT")).quantoMultiplier, 0.01);
    assert.equal(race.requests(), 3);
    count();
    valid.change([dated]);
    await assert.rejects(valid.client.getContractInfo("BTC_USDT", true), /OKX/);
    assert.equal((await budgetFor(valid.client)).reasonCode, "cross_engine_positions_read_failed");
    valid.change([instrument]);
    assert.equal((await valid.client.getContractInfo("BTC_USDT")).quantoMultiplier, 0.01);
    assert.equal(valid.requests(), 3);
    for (const fields of [
      { pos: "1.05", lotSz: "0.01" }, { lotSz: "0.01" }, { tickSz: "0.01" },
      { tickSz: "0.1junk" }, { pos: "1.05", lotSz: "" },
    ]) {
      const chain = contractChain([instrument], { ...markOnly, ...fields });
      await chain.client.getContractInfo("BTC_USDT");
      assert.equal((await budgetFor(chain.client)).reasonCode, "cross_engine_positions_read_failed");
      count();
    }
    for (const client of [
      makeOkxWithRows(() => [{ ...okRow, markPx: undefined }]),
      makeGateWithRows(() => [{ ...gate, mark_price: undefined }]),
      makeBinanceWithRows(() => [{ ...bin, markPrice: undefined }]),
    ]) {
      const check = await budgetFor(client);
      assert.equal(check.allowed, true, JSON.stringify(check));
      assert.equal(check.metrics.sameSideNotional, 500);
      assert.equal(check.metrics.existingCryptoMargin, 50);
      assert.equal((await budgetFor(client, 1600)).reasonCode, "cross_engine_side_notional_cap");
      count();
    }
    {
      const client = makeGateWithRows(() => [gate]);
      let details = { name: "ETH_USDT", quanto_multiplier: "0.002", order_price_round: "0.1", order_size_min: "1" };
      (client as any).request = async (_method: string, path: string) => path.endsWith("/positions") ? [gate] : details;
      await assert.rejects(client.getContractInfo("BTC_USDT"), /Gate/);
      assert.equal((await budgetFor(client)).reasonCode, "cross_engine_positions_read_failed");
      details = { ...details, name: "BTC_USDT", order_price_round: "0.1junk" };
      await assert.rejects(client.getContractInfo("BTC_USDT"), /Gate/);
      details = { ...details, order_price_round: "0.1" };
      await client.getContractInfo("BTC_USDT");
      assert.equal((await budgetFor(client)).metrics.sameSideNotional, 500);
      count();
    }
    {
      const client = makeBinanceWithRows(() => [bin]);
      const { fixtureBinanceContracts } = await import("./helpers/binanceContract");
      let catalog = fixtureBinanceContracts(["BTCUSDT", "BTCUSDT"]);
      (client as any).publicFetch = async () => catalog;
      await assert.rejects(client.getContractInfo("BTC_USDT"), /Binance/);
      assert.equal((await budgetFor(client)).reasonCode, "cross_engine_positions_read_failed");
      catalog = fixtureBinanceContracts(["BTCUSDT"]);
      await client.getContractInfo("BTC_USDT");
      assert.equal((await budgetFor(client)).metrics.sameSideNotional, 500);
      count();
    }
    const cachedOkx = valid.client;
    const [cachedRow] = await cachedOkx.getPositions();
    assert.equal(cachedRow.exposure.quantityStep, 0.1);
    assert.equal(cachedRow.exposure.priceTick, 0.1);
    assert.equal((await budgetFor(cachedOkx)).metrics.sameSideNotional, 500);
    for (const changed of [{ contract: "ETH_USDT" }, { positionSide: "short" }, { margin: "1" }, { size: "2" }]) {
      const mismatch = await budgetFor({ getPositions: async () => [{ ...cachedRow, ...changed }] });
      assert.equal(mismatch.reasonCode, "cross_engine_positions_read_failed");
      count();
    }
    const unpriced = makeOkxWithRows(() => [{ ...okRow, notionalUsd: "" }]);
    const [reducible] = await unpriced.getPositions();
    assert.equal(reducible.size, "1");
    assert.equal(reducible.exposure.side, "long");
    assert.equal(reducible.exposure.source, "unavailable");
    assert.equal((await budgetFor(cachedOkx, Number.NaN)).reasonCode, "cross_engine_invalid_request");
    assert.equal((await budgetFor(makeOkxWithRows(() => [okRow]), 300, "long",
      { ...account, okxConversion: undefined })).reasonCode, "cross_engine_positions_read_failed");
    for (const client of [
      unpriced, makeOkxWithRows(() => [{ ...ok, ctVal: "0" }]),
      makeOkxWithRows(() => [{ ...ok, ctValCcy: "USD" }]),
      makeOkxWithRows(() => [{ ...ok, pos: "1.05" }]),
      makeOkxWithRows(() => [{ ...ok, notionalUsd: "501" }]),
      makeBinanceWithRows(() => [{ ...bin, notional: "-500" }]),
      makeGateWithRows(() => [{ ...gate, quanto_multiplier: "0.02" }]),
      makeGateWithRows(() => [{ ...gate, margin: "-1" }]),
      { getPositions: async () => [{ contract: "BTC_USDT", size: "1", markPrice: "50000", margin: "50" }] },
    ]) {
      assert.equal((await budgetFor(client)).reasonCode, "cross_engine_positions_read_failed");
      count();
    }
    for (const client of [
      makeOkxWithRows(() => [{ ...ok, pos: "-1", posSide: "net", notionalUsd: "" }]),
      makeGateWithRows(() => [{ ...gate, size: "-5", mode: "single", value: undefined }]),
      makeBinanceWithRows(() => [{ ...bin, positionAmt: "-0.01", positionSide: "BOTH", notional: undefined }]),
    ]) {
      const fallback = await budgetFor(client, 300, "short");
      assert.equal(fallback.allowed, true);
      assert.equal(fallback.metrics.sameSideNotional, 500);
      count();
    }
    count();
  } finally {
    clearRuntimeConfigOverrides(["CRYPTO_GLOBAL_MAX_NET_SIDE_NOTIONAL_MULT"]);
  }

    const runGuardedAddOrder = async (client: {
      getFuturesAccount: () => Promise<any>;
      getPositions: (retries?: number, opts?: { forceRefresh?: boolean }) => Promise<any[]>;
      submitOrder: () => Promise<string>;
    }) => {
      await assertAccountRiskIncreaseAllowed(db, () => client.getFuturesAccount());
      const positions = await client.getPositions(0, { forceRefresh: true });
      return { orderId: await client.submitOrder(), positions };
    };

    // 7a. OKX reproducer (cashBal=1000, eq=0, upl=bad, availBal=900) must block risk increase & order submission
    {
      let sent = 0;
      const okx = makeOkxAccountClient([
        { details: [{ ccy: "USDT", cashBal: "1000", eq: "0", upl: "bad", availBal: "900" }] },
      ]);
      await assert.rejects(() =>
        runGuardedAddOrder({
          getFuturesAccount: () => okx.getFuturesAccount(),
          getPositions: () => Promise.resolve([]),
          submitOrder: async () => { sent++; return "should-not-submit"; },
        }),
      );
      assert.equal(sent, 0, "OKX bad equity must block simulated add-order submission");
      count();
    }

    // 7b. OKX eq=0 with cashBal=1000, upl=0 must also block simulated add-order submission
    {
      let sent = 0;
      const okx = makeOkxAccountClient([
        { details: [{ ccy: "USDT", cashBal: "1000", eq: "0", upl: "0", availBal: "900" }] },
      ]);
      await assert.rejects(() =>
        runGuardedAddOrder({
          getFuturesAccount: () => okx.getFuturesAccount(),
          getPositions: () => Promise.resolve([]),
          submitOrder: async () => { sent++; return "should-not-submit"; },
        }),
      );
      assert.equal(sent, 0, "OKX eq=0 with cashBal=1000 must block simulated add-order submission");
      count();
    }

    // 7c. Binance nonzero lowercase `btcusdt` blocks order submission
    {
      let sent = 0;
      const binance = new BinanceClient("offline-key", "offline-secret", true, false);
      (binance as any).signedFetch = async () => ({
        totalWalletBalance: "1000", availableBalance: "900", totalUnrealizedProfit: "0", totalMarginBalance: "1000",
      });
      (binance as any).readPositionRisk = async () => [{ symbol: "btcusdt", positionAmt: "2", positionSide: "LONG" }];
      await assert.rejects(() =>
        runGuardedAddOrder({
          getFuturesAccount: () => binance.getFuturesAccount(),
          getPositions: (r, o) => binance.getPositions(r, o),
          submitOrder: async () => { sent++; return "should-not-submit"; },
        }),
      );
      assert.equal(sent, 0, "Binance nonzero btcusdt must block order submission");
      count();
    }

    // 7d. OKX SWAP nonzero `BTC-USDT` blocks order submission
    {
      let sent = 0;
      const okx = new OkxClient("offline-key", "offline-secret", "offline-pass", true, false);
      (okx as any).request = async (_m: string, endpoint: string) => {
        if (endpoint === "/api/v5/account/balance") {
          return [{ totalEq: "1000", details: [{ ccy: "USDT", cashBal: "1000", eq: "1000", eqUsd: "1000", upl: "0", availBal: "900" }] }];
        }
        return [{ instId: "BTC-USDT", pos: "2", posSide: "long" }];
      };
      await assert.rejects(() =>
        runGuardedAddOrder({
          getFuturesAccount: () => okx.getFuturesAccount(),
          getPositions: (r, o) => okx.getPositions(r, o),
          submitOrder: async () => { sent++; return "should-not-submit"; },
        }),
      );
      assert.equal(sent, 0, "OKX SWAP nonzero BTC-USDT must block order submission");
      count();
    }

    // 7e. Gate concurrent forceRefresh race (B fails bad batch -> late A returns []) blocks order submission
    {
      let sent = 0;
      const defA = createDeferred<any>();
      const defB = createDeferred<any>();
      const posAReadStarted = createDeferred<void>();
      let posCalls = 0;
      const gate = new GateClient("offline-key", "offline-secret", true);
      (gate as any).request = async (_m: string, path: string) => {
        if (path === "/futures/usdt/accounts") {
          return { currency: "USDT", total: "1000", available: "900", unrealised_pnl: "0", in_dual_mode: true };
        }
        const idx = posCalls++;
        if (idx === 0) posAReadStarted.resolve();
        return (idx === 0 ? defA : defB).promise;
      };
      const orderAttemptA = runGuardedAddOrder({
        getFuturesAccount: () => gate.getFuturesAccount(),
        getPositions: (r, o) => gate.getPositions(r, o),
        submitOrder: async () => { sent++; return "should-not-submit"; },
      });
      await posAReadStarted.promise;
      const refreshB = gate.getPositions(0, { forceRefresh: true });
      defB.resolve([{ contract: "ETH_USDT", size: "NaN", mode: "dual_long" }]);
      await assert.rejects(() => refreshB);
      defA.resolve([]);
      await assert.rejects(() => orderAttemptA);
      assert.equal(sent, 0, "Gate stale [] arriving after bad batch B must block order submission");
      count();
    }

    // 7f. Legitimate Binance `币安人生USDT` scenario passes account + position guards and submits simulated order
    {
      let sent = 0;
      const binance = new BinanceClient("offline-key", "offline-secret", true, false);
      (binance as any).signedFetch = async () => ({
        totalWalletBalance: "1000", availableBalance: "900", totalUnrealizedProfit: "15", totalMarginBalance: "1015",
      });
      (binance as any).readPositionRisk = async () => [
        { symbol: "币安人生USDT", positionAmt: "50", positionSide: "LONG", leverage: "3", entryPrice: "0.2", markPrice: "0.21" },
      ];
      const okRes = await runGuardedAddOrder({
        getFuturesAccount: () => binance.getFuturesAccount(),
        getPositions: (r, o) => binance.getPositions(r, o),
        submitOrder: async () => { sent++; return "sim-ord-cn-1"; },
      });
      assert.equal(sent, 1);
      assert.equal(okRes.orderId, "sim-ord-cn-1");
      assert.equal(okRes.positions.length, 1);
      assert.equal(okRes.positions[0].contract, "币安人生_USDT");
      count();
    }

    // =========================================================================
    // 8. R2 deterministic regressions: TTL expiry on normal reads, invalidation +
    //    in-flight forceRefresh guard, OKX equity parity (39.6 GTX), OKX unknown instId
    // =========================================================================
    await initQuantStorage(db);
    await initRestingLimitOrdersStorage(db);
    // The trade tool caches contract sizing across client resets. Isolate the Gate singleton.
    const { execFileSync } = await import("node:child_process");
    const { fileURLToPath } = await import("node:url");
    execFileSync(process.execPath, ["--import", new URL("./helpers/safetyPreload.mjs", import.meta.url).href,
      "--import", "tsx", fileURLToPath(new URL("./helpers/gateBudgetEntries.ts", import.meta.url))],
      { stdio: "inherit", windowsHide: true });
    count();

    // 8a. Normal read A suspended -> forceRefresh B returns [] -> >1500ms TTL passes -> A returns non-empty
    //     Neither Gate (REST & stub) nor OKX may deliver expired [] to caller A.
    async function verifyExpiredForceRefreshEmptyNotDeliveredToNormalRead(
      venue: string,
      makeDeferredClient: (queue: Array<Deferred<any>>) => {
        getPositions: (retries?: number, opts?: { forceRefresh?: boolean }) => Promise<any[]>;
      },
      nonEmptyPayload: any[],
    ) {
      const realDateNow = Date.now;
      let clockOffsetMs = 5_000;
      Date.now = () => realDateNow() + clockOffsetMs;
      try {
        const defA = createDeferred<any>();
        const defB = createDeferred<any>();
        const defC = createDeferred<any>();
        const client = makeDeferredClient([defA, defB, defC]);

        const reqA = client.getPositions(0);
        clockOffsetMs += 100;
        const reqB = client.getPositions(0, { forceRefresh: true });
        defB.resolve([]);
        assert.deepEqual(await reqB, [], `${venue} R2-TTL: B returns fresh [] at t+100`);

        // Advance clock offset beyond 1500ms TTL before A returns (live clock never freezes rate-limiter)
        clockOffsetMs += 1_600;
        defA.resolve(nonEmptyPayload);
        await assert.rejects(
          () => reqA,
          (err: unknown) => err instanceof PositionSnapshotInvalidatedError,
          `${venue} R2-TTL: expired B([]) must NOT be returned to A after >1500ms TTL`,
        );

        // Next read must fetch fresh data C rather than returning expired [] or stale A
        defC.resolve(nonEmptyPayload);
        const fresh = await client.getPositions(0);
        assert.equal(fresh.length, 1, `${venue} R2-TTL: subsequent read fetches fresh C`);
        count();
      } finally {
        Date.now = realDateNow;
      }
    }

    await verifyExpiredForceRefreshEmptyNotDeliveredToNormalRead(
      "Gate(REST)",
      (queue) => {
        let idx = 0;
        const gate = new GateClient("offline-key", "offline-secret", true);
        (gate as any).request = () => queue[idx++].promise;
        return gate;
      },
      [validGateShort],
    );
    await verifyExpiredForceRefreshEmptyNotDeliveredToNormalRead(
      "Gate(futuresApi.listPositions)",
      (queue) => {
        let idx = 0;
        const gate = new GateClient("offline-key", "offline-secret", true);
        gate.futuresApi.listPositions = async () => ({ body: await queue[idx++].promise });
        return gate;
      },
      [validGateShort],
    );
    await verifyExpiredForceRefreshEmptyNotDeliveredToNormalRead(
      "OKX",
      (queue) => {
        let idx = 0;
        const okx = new OkxClient("offline-key", "offline-secret", "offline-pass", true, false);
        (okx as any).request = () => queue[idx++].promise;
        return okx;
      },
      [validOkxLong],
    );

    // 8b. Normal read A suspended -> invalidatePositionsCache() -> new forceRefresh B in-flight (not settled)
    //     -> old A resolves with stale []. Must reject A, never write cache, and let B settle cleanly.
    async function verifyInvalidatedInFlightForceRefreshBlocksStaleNormalRead(
      venue: string,
      makeDeferredClient: (queue: Array<Deferred<any>>) => {
        getPositions: (retries?: number, opts?: { forceRefresh?: boolean }) => Promise<any[]>;
        invalidatePositionsCache: () => void;
      },
      freshPayload: any[],
      expectedContract: string,
    ) {
      const defA = createDeferred<any>();
      const defB = createDeferred<any>();
      const client = makeDeferredClient([defA, defB]);

      const reqA = client.getPositions(0);
      client.invalidatePositionsCache();
      const reqB = client.getPositions(0, { forceRefresh: true });

      // While B is still in-flight, stale A resolves with []
      defA.resolve([]);
      await assert.rejects(
        () => reqA,
        (err: unknown) => err instanceof PositionSnapshotInvalidatedError,
        `${venue} R2-InvalidatedInFlight: stale A must reject instead of returning []`,
      );

      // Now B completes with real position and populates cache
      defB.resolve(freshPayload);
      const resB = await reqB;
      assert.equal(resB.length, 1);
      assert.equal(resB[0].contract, expectedContract);
      const cached = await client.getPositions(0);
      assert.equal(cached.length, 1);
      assert.equal(cached[0].contract, expectedContract);
      count();
    }

    await verifyInvalidatedInFlightForceRefreshBlocksStaleNormalRead(
      "Gate(REST)",
      (queue) => {
        let idx = 0;
        const gate = new GateClient("offline-key", "offline-secret", true);
        (gate as any).request = () => queue[idx++].promise;
        return {
          getPositions: (r, o) => gate.getPositions(r, o),
          invalidatePositionsCache: () => (gate as any).invalidatePositionsCache(),
        };
      },
      [validGateShort],
      "ETH_USDT",
    );
    await verifyInvalidatedInFlightForceRefreshBlocksStaleNormalRead(
      "Gate(futuresApi.listPositions)",
      (queue) => {
        let idx = 0;
        const gate = new GateClient("offline-key", "offline-secret", true);
        gate.futuresApi.listPositions = async () => ({ body: await queue[idx++].promise });
        return {
          getPositions: (r, o) => gate.getPositions(r, o),
          invalidatePositionsCache: () => (gate as any).invalidatePositionsCache(),
        };
      },
      [validGateShort],
      "ETH_USDT",
    );
    await verifyInvalidatedInFlightForceRefreshBlocksStaleNormalRead(
      "OKX",
      (queue) => {
        let idx = 0;
        const okx = new OkxClient("offline-key", "offline-secret", "offline-pass", true, false);
        (okx as any).request = () => queue[idx++].promise;
        return {
          getPositions: (r, o) => okx.getPositions(r, o),
          invalidatePositionsCache: () => (okx as any).invalidatePositionsCache(),
        };
      },
      [validOkxLong],
      "BTC_USDT",
    );

    // 8c. OKX unknown product identifier `BTC-USDTX-SWAP pos=2 imr=50000` must reject whole batch,
    //     while known non-target products (`BTC-USD-SWAP`, `BTC-USDC-SWAP`) remain compatible.
    await assertBatchRejectedAsUntrustedSnapshot("okx unknown instId BTC-USDTX-SWAP pos=2 imr=50000", () =>
      makeOkxWithRows(() => [
        { instId: "BTC-USDTX-SWAP", pos: "2", posSide: "long", imr: "50000", lever: "5" },
      ]).getPositions(0, { forceRefresh: true }),
    );
    await assertBatchRejectedAsUntrustedSnapshot("gate unknown settle quote BTC_USDTX", () =>
      makeGateWithRows(() => [
        { contract: "BTC_USDTX", size: "2", mode: "dual_long" },
      ]).getPositions(0, { forceRefresh: true }),
    );
    const okxKnownNonTarget = await makeOkxWithRows(() => [
      { instId: "BTC-USD-SWAP", pos: "5", posSide: "long", lever: "10", avgPx: "60000", markPx: "60000", upl: "0", notionalUsd: "500" },
      { instId: "BTC-USDC-SWAP", pos: "1", posSide: "short", lever: "5", avgPx: "60000", markPx: "60000", upl: "0", notionalUsd: "100" },
    ]).getPositions(0, { forceRefresh: true });
    assert.deepEqual(okxKnownNonTarget, [], "Known OKX non-target SWAP quotes (USD, USDC) remain compatible");
    count();

    // 8d. OKX equity parity & unknown instId offline GTX (margin 39.6) interception via
    //     assertCryptoCrossEngineRiskBudget + placeLlmRestingLimitOrder
    const prevExchange = process.env.EXCHANGE;
    const prevOkxTestnet = process.env.OKX_USE_TESTNET;
    const prevSymbols = process.env.TRADING_SYMBOLS;
    const prevBlacklist = process.env.SYMBOL_BLACKLIST;
    const prevOkxGetAllContracts = OkxClient.prototype.getAllContracts;
    // The next isolated fixture exercises a different execution owner.
    await db.execute("DELETE FROM system_config WHERE key='safety:execution_environment'");
    Object.assign(process.env, { EXCHANGE: "okx", OKX_USE_TESTNET: "true", TRADING_SYMBOLS: "BTC,ETH,SOL", SYMBOL_BLACKLIST: "" });
    await bindRuntimeOwner(db);
    OkxClient.prototype.getAllContracts = async () =>
      ["BTC", "ETH", "SOL"].map((base) => ({
        symbol: `${base}USDT`,
        name: `${base}_USDT`,
        instId: `${base}-USDT-SWAP`,
        state: "live",
        status: "TRADING",
        quoteAsset: "USDT",
        marginAsset: "USDT",
        contractType: "PERPETUAL",
        network: "testnet",
      }));
    try {
      const makeOkxGtxClient = (accountPayload: unknown, positionsPayload: unknown) => {
        let sends = 0;
        const okx = new OkxClient("offline-key", "offline-secret", "offline-pass", true, false);
        (okx as any).request = async (_m: string, endpoint: string) => {
          if (endpoint === "/api/v5/account/balance") return accountPayload;
          if (endpoint === "/api/v5/account/positions") return positionsPayload;
          return [];
        };
        const client: any = {
          getFuturesAccount: () => okx.getFuturesAccount(),
          getPositions: (r?: number, o?: { forceRefresh?: boolean }) => okx.getPositions(r, o),
          getContractInfo: async () => ({
            quantoMultiplier: 1, lotSize: 0.01, orderSizeMin: 0.01,
            orderSizeMax: 1000, marketOrderSizeMax: 1000, priceTick: 0.01, minNotional: 5,
          }),
          getOrderBook: async () => ({ bids: [{ p: 99.99, s: 10000 }], asks: [{ p: 100, s: 10000 }] }),
          getOpenConditionalOrders: async () => [],
          setLeverage: async () => ({ leverage: "2" }),
          placeOrder: async (req: any) => {
            await req.beforeSend?.();
            sends++;
            return { ...req, id: `okx-gtx-${sends}`, status: "open", filled: 0, left: req.size };
          },
        };
        return { client, getSends: () => sends };
      };

      const runGtx396 = async (client: any) => {
        const budget = await assertCryptoCrossEngineRiskBudget({
          db, client, symbol: "ETH", side: "long", channel: "gtx_resting",
          requiredMarginUsdt: 39.6, notionalUsdt: 79.2,
        });
        const gtx = await placeLlmRestingLimitOrder({
          symbol: "ETH", side: "long", amountUsdt: 39.6, leverage: 2,
          riskProfile: "medium_term", timeHorizon: "medium_term",
          limitPrice: 99, stopLoss: 96, ttlMinutes: 20,
          bypassFeatureGate: true, allowExistingPositionAdd: true, intentNote: "offline-r2-gtx-39.6",
        }, { db, client });
        return { budget, gtx };
      };

      // Case 1: totalEq="0", details USDT eq="1000", cashBal="1000", upl="0", availBal="900"
      {
        const { client, getSends } = makeOkxGtxClient(
          [{ totalEq: "0", details: [{ ccy: "USDT", eq: "1000", cashBal: "1000", upl: "0", availBal: "900" }] }],
          [],
        );
        await assert.rejects(() => client.getFuturesAccount(), /totalEq/);
        const { budget, gtx } = await runGtx396(client);
        assert.equal(budget.allowed, false, "totalEq=0 must block 39.6 GTX cross-engine budget");
        assert.equal(gtx.success, false, "totalEq=0 must block 39.6 GTX resting order");
        assert.equal(getSends(), 0, "totalEq=0 must not submit any GTX order");
        count();
      }

      // Case 2: details USDT eq="10", cashBal="1000", upl="0", availBal="900"
      {
        const { client, getSends } = makeOkxGtxClient(
          [{ details: [{ ccy: "USDT", eq: "10", cashBal: "1000", upl: "0", availBal: "900" }] }],
          [],
        );
        await assert.rejects(() => client.getFuturesAccount(), /口径不一致/);
        const { budget, gtx } = await runGtx396(client);
        assert.equal(budget.allowed, false, "eq=10 with cashBal=1000 must block 39.6 GTX cross-engine budget");
        assert.equal(gtx.success, false, "eq=10 with cashBal=1000 must block 39.6 GTX resting order");
        assert.equal(getSends(), 0, "eq=10 with cashBal=1000 must not submit any GTX order");
        count();
      }

      // Case 3: legitimate small account eq="10", cashBal="10", upl="0", availBal="9" also blocks 39.6 GTX
      {
        const { client, getSends } = makeOkxGtxClient(
          [{ totalEq: "10", details: [{ ccy: "USDT", eq: "10", eqUsd: "10", cashBal: "10", upl: "0", availBal: "9" }] }],
          [],
        );
        const acc = await client.getFuturesAccount();
        assert.equal(acc.total, "10");
        assert.equal(acc.available, "9");
        const { budget, gtx } = await runGtx396(client);
        assert.equal(budget.allowed, false, "legitimate eq=10 must reject 39.6 GTX");
        assert.equal(gtx.success, false, "legitimate eq=10 must reject 39.6 GTX order");
        assert.equal(getSends(), 0);
        // Reset test-only halt latched by the 1000 -> 10 equity drop fixture before Case 4/5
        await db.execute("DELETE FROM system_config WHERE key='safety:account_halt'");
        count();
      }

      // Case 4: unknown instId `BTC-USDTX-SWAP pos=2 imr=50000` blocks 39.6 GTX
      {
        const { client, getSends } = makeOkxGtxClient(
          [{ totalEq: "1000", details: [{ ccy: "USDT", eq: "1000", eqUsd: "1000", cashBal: "1000", upl: "0", availBal: "900" }] }],
          [{ instId: "BTC-USDTX-SWAP", pos: "2", posSide: "long", imr: "50000", lever: "5" }],
        );
        const { budget, gtx } = await runGtx396(client);
        assert.equal(budget.allowed, false, "unknown instId BTC-USDTX-SWAP must block 39.6 GTX budget");
        assert.equal(gtx.success, false, "unknown instId BTC-USDTX-SWAP must block 39.6 GTX resting order");
        assert.equal(getSends(), 0);
        count();
      }

      // Case 5: legitimate OKX account + known non-target BTC-USD-SWAP allows 39.6 GTX
      {
        const { client, getSends } = makeOkxGtxClient(
          [{ totalEq: "1000", details: [{ ccy: "USDT", eq: "1000", eqUsd: "1000", cashBal: "1000", upl: "0", availBal: "900" }] }],
          [{ instId: "BTC-USD-SWAP", pos: "5", posSide: "long", lever: "10", avgPx: "60000", markPx: "60000", upl: "0", notionalUsd: "500" }],
        );
        const { budget, gtx } = await runGtx396(client);
        assert.equal(budget.allowed, true, `legitimate OKX account should allow 39.6 GTX: ${JSON.stringify(budget)}`);
        assert.equal(gtx.success, true, `legitimate OKX account should place 39.6 GTX: ${JSON.stringify(gtx)}`);
        assert.equal(getSends(), 1);
        await db.execute("DELETE FROM llm_resting_orders");
        count();
      }

      // =======================================================================
      // 9. R3 deterministic OKX unit-unified conservative equity cap regressions
      //    Scenario: existing occupied margin = 825, available = 175, new GTX = 39.6, cap = 90%
      // =======================================================================
      const occupiedBtcPos = [
        {
          instId: "BTC-USDT-SWAP",
          pos: "1",
          posSide: "long",
          lever: "2",
          avgPx: "1650",
          markPx: "1650",
          liqPx: "900",
          upl: "0",
          imr: "825",
          notionalUsd: "1650",
        },
      ];

      // 9a. Other-currency negative equity (3 cases): eq=eqUsd=1000, totalEq=949.99 / 950 / 950.01
      //     Conservative equity cap is 949.99 / 950 / 950.01 -> 90% cap (854.991 / 855 / 855.009) < 825 + 39.6 (864.6) -> zero sends!
      for (const totalEq of ["949.99", "950", "950.01"]) {
        const { client, getSends } = makeOkxGtxClient(
          [{ totalEq, details: [{ ccy: "USDT", eq: "1000", eqUsd: "1000", cashBal: "1000", upl: "0", availBal: "175" }] }],
          occupiedBtcPos,
        );
        const acc = await client.getFuturesAccount();
        assert.equal(acc.total, totalEq, `other-ccy negative totalEq=${totalEq} should bound total conservatively`);
        assert.equal(acc.available, "175", "real available balance stays unchanged when below conservative equity");
        assert.equal(acc.dashboardBalance.walletBalanceUsdt, 1000, "real USDT wallet balance stays unchanged");
        const { budget, gtx } = await runGtx396(client);
        assert.equal(budget.allowed, false, `totalEq=${totalEq} must reject 39.6 GTX on 90% cap`);
        assert.equal(budget.reasonCode, "cross_engine_gross_margin_cap", `totalEq=${totalEq} must hit gross margin cap`);
        assert.equal(gtx.success, false, `totalEq=${totalEq} must block GTX resting order`);
        assert.equal(getSends(), 0, `totalEq=${totalEq} must result in zero sends`);
        await db.execute("DELETE FROM llm_resting_orders");
        count();
      }

      // 9b. Pure FX control (3 cases): eq=1000, eqUsd=totalEq=949.99 / 950 / 950.01
      //     Converted totalEqInUsdt = 1000 -> 90% cap (900) >= 825 + 39.6 (864.6) -> all 3 allowed!
      for (const usdVal of ["949.99", "950", "950.01"]) {
        const { client, getSends } = makeOkxGtxClient(
          [{ totalEq: usdVal, details: [{ ccy: "USDT", eq: "1000", eqUsd: usdVal, cashBal: "1000", upl: "0", availBal: "175" }] }],
          occupiedBtcPos,
        );
        const acc = await client.getFuturesAccount();
        assert.equal(acc.total, "1000", `pure FX eqUsd=totalEq=${usdVal} converts back to 1000 USDT`);
        assert.equal(acc.available, "175");
        assert.equal(acc.dashboardBalance.walletBalanceUsdt, 1000);
        const { budget, gtx } = await runGtx396(client);
        assert.equal(budget.allowed, true, `pure FX eqUsd=totalEq=${usdVal} must pass 90% cap: ${JSON.stringify(budget)}`);
        assert.equal(gtx.success, true, `pure FX eqUsd=totalEq=${usdVal} must place 39.6 GTX: ${JSON.stringify(gtx)}`);
        assert.equal(getSends(), 1, `pure FX eqUsd=totalEq=${usdVal} must send exactly once`);
        await db.execute("DELETE FROM llm_resting_orders");
        count();
      }

      // 9c. Other-currency positive equity & uPnL preservation: totalEq > eqUsd still caps conservatively at USDT eq
      {
        const accPos = await makeOkxAccountClient([
          { totalEq: "2500", details: [{ ccy: "USDT", eq: "1000", eqUsd: "1000", cashBal: "1000", upl: "0", availBal: "175" }] },
        ]).getFuturesAccount();
        assert.equal(accPos.total, "1000", "other-ccy positive equity must not inflate USDT risk cap");
        assert.equal(accPos.available, "175");
        assert.equal(accPos.dashboardBalance.walletBalanceUsdt, 1000);

        // With positive USDT uPnL + other-ccy negative equity: real uPnL & walletBalanceUsdt preserved while total+uPnL === 950
        const accWithUpl = await makeOkxAccountClient([
          { totalEq: "950", details: [{ ccy: "USDT", eq: "1010", eqUsd: "1010", cashBal: "1000", upl: "10", availBal: "175" }] },
        ]).getFuturesAccount();
        assert.equal(accWithUpl.unrealisedPnl, "10");
        assert.equal(Number(accWithUpl.total) + Number(accWithUpl.unrealisedPnl), 950);
        assert.equal(accWithUpl.dashboardBalance.walletBalanceUsdt, 1000);
        assert.equal(accWithUpl.available, "175");
        count();
      }

      // 9d. Boundaries & failures: missing totalEq / missing eqUsd / missing eq / non-positive / availBal 1010 & 1010.01 / cashBal over eq
      for (const [label, payload, expectDirectThrow] of [
        [
          "missing totalEq",
          [{ details: [{ ccy: "USDT", eq: "1000", eqUsd: "1000", cashBal: "1000", upl: "0", availBal: "175" }] }],
          false,
        ],
        [
          "missing eqUsd",
          [{ totalEq: "1000", details: [{ ccy: "USDT", eq: "1000", cashBal: "1000", upl: "0", availBal: "175" }] }],
          false,
        ],
        [
          "missing eq",
          [{ totalEq: "1000", details: [{ ccy: "USDT", eqUsd: "1000", cashBal: "1000", upl: "0", availBal: "175" }] }],
          true,
        ],
        [
          "non-positive totalEq=-10",
          [{ totalEq: "-10", details: [{ ccy: "USDT", eq: "1000", eqUsd: "1000", cashBal: "1000", upl: "0", availBal: "175" }] }],
          true,
        ],
        [
          "non-positive eqUsd=0",
          [{ totalEq: "1000", details: [{ ccy: "USDT", eq: "1000", eqUsd: "0", cashBal: "1000", upl: "0", availBal: "175" }] }],
          true,
        ],
        [
          "non-positive eqUsd=-10",
          [{ totalEq: "1000", details: [{ ccy: "USDT", eq: "1000", eqUsd: "-10", cashBal: "1000", upl: "0", availBal: "175" }] }],
          true,
        ],
        [
          "availBal=1010 over eq=1000 (no 1% tolerance)",
          [{ totalEq: "1000", details: [{ ccy: "USDT", eq: "1000", eqUsd: "1000", cashBal: "1000", upl: "0", availBal: "1010" }] }],
          true,
        ],
        [
          "availBal=1010.01 over eq=1000",
          [{ totalEq: "1000", details: [{ ccy: "USDT", eq: "1000", eqUsd: "1000", cashBal: "1000", upl: "0", availBal: "1010.01" }] }],
          true,
        ],
        [
          "negative availBal=-1",
          [{ totalEq: "1000", details: [{ ccy: "USDT", eq: "1000", eqUsd: "1000", cashBal: "1000", upl: "0", availBal: "-1" }] }],
          true,
        ],
        [
          "cashBal=1005 over eq=1000 (no 1% tolerance)",
          [{ totalEq: "1000", details: [{ ccy: "USDT", eq: "1000", eqUsd: "1000", cashBal: "1005", upl: "0", availBal: "175" }] }],
          true,
        ],
      ] as Array<[string, unknown, boolean]>) {
        const { client, getSends } = makeOkxGtxClient(payload, []);
        if (expectDirectThrow) {
          await assert.rejects(() => client.getFuturesAccount(), Error, `R3 ${label}: getFuturesAccount should reject`);
        } else {
          const partial = await client.getFuturesAccount();
          assert.equal(partial.total, undefined, `R3 ${label}: unverified risk equity must withhold total`);
          assert.equal(partial.available, undefined, `R3 ${label}: unverified risk equity must withhold available`);
          assert.equal(partial.dashboardBalance.walletBalanceUsdt, 1000, `R3 ${label}: preserves real wallet display`);
        }
        await assert.rejects(
          () => assertAccountRiskIncreaseAllowed(db, () => client.getFuturesAccount()),
          Error,
          `R3 ${label}: assertAccountRiskIncreaseAllowed must block`,
        );
        const { budget, gtx } = await runGtx396(client);
        assert.equal(budget.allowed, false, `R3 ${label}: cross-engine budget must block`);
        assert.equal(gtx.success, false, `R3 ${label}: GTX resting order must block`);
        assert.equal(getSends(), 0, `R3 ${label}: zero sends required`);
        count();
      }

      // 9e. Legitimate zero account boundary (with or without totalEq/eqUsd) returns zero safely & blocks risk increase
      for (const payload of [
        [{ totalEq: "0", details: [{ ccy: "USDT", eq: "0", eqUsd: "0", cashBal: "0", upl: "0", availBal: "0" }] }],
        [{ details: [{ ccy: "USDT", eq: "0", cashBal: "0", upl: "0", availBal: "0" }] }],
      ]) {
        const { client, getSends } = makeOkxGtxClient(payload, []);
        const acc = await client.getFuturesAccount();
        assert.equal(acc.total, "0");
        assert.equal(acc.available, "0");
        const { budget, gtx } = await runGtx396(client);
        assert.equal(budget.allowed, false);
        assert.equal(gtx.success, false);
        assert.equal(getSends(), 0);
        await db.execute("DELETE FROM system_config WHERE key='safety:account_halt'");
        count();
      }

      // =======================================================================
      // 10. R4 regressions: okxUsdtEquityUpperBound proof/omission boundaries,
      //     5-entry refusal preservation, accountRecorder no-fake-peak, and no misuse
      // =======================================================================
      // 10a. okxUsdtEquityUpperBound emitted ONLY when strictly provable; omitted on unprovable / complete snapshots
      {
        const missTotalEqProvable = await makeOkxAccountClient([
          { details: [{ ccy: "USDT", eq: "40", eqUsd: "40", cashBal: "40", upl: "0", availBal: "40" }] },
        ]).getFuturesAccount();
        assert.equal(missTotalEqProvable.total, undefined);
        assert.equal(missTotalEqProvable.available, undefined);
        assert.equal(missTotalEqProvable.okxUsdtEquityUpperBound, 40, "missing totalEq with closed split emits upper bound");
        assert.equal(missTotalEqProvable.dashboardBalance?.walletBalanceUsdt, 40);
        assert.equal(missTotalEqProvable.dashboardBalance?.availableBalanceUsdt, 40);
        assert.equal(missTotalEqProvable.dashboardBalance?.equityCurrency, null);

        const missEqUsdProvable = await makeOkxAccountClient([
          { totalEq: "40", details: [{ ccy: "USDT", eq: "1000", cashBal: "100", upl: "900", availBal: "175" }] },
        ]).getFuturesAccount();
        assert.equal(missEqUsdProvable.total, undefined);
        assert.equal(missEqUsdProvable.available, undefined);
        assert.equal(missEqUsdProvable.okxUsdtEquityUpperBound, 1000, "missing eqUsd with closed split emits upper bound");
        assert.equal(missEqUsdProvable.dashboardBalance?.walletBalanceUsdt, 100);
        assert.equal(missEqUsdProvable.dashboardBalance?.availableBalanceUsdt, 175);

        // Unprovable upper bound cases MUST omit okxUsdtEquityUpperBound (=== undefined)
        const unprovableCases: Array<[string, unknown]> = [
          ["missing cashBal", [{ details: [{ ccy: "USDT", eq: "40", eqUsd: "40", upl: "0", availBal: "40" }] }]],
          ["missing upl", [{ details: [{ ccy: "USDT", eq: "40", eqUsd: "40", cashBal: "40", availBal: "40" }] }]],
          ["open split cashBal+upl < eq", [{ details: [{ ccy: "USDT", eq: "40", eqUsd: "40", cashBal: "10", upl: "0", availBal: "10" }] }]],
          ["positive stgyEq", [{ details: [{ ccy: "USDT", eq: "40", eqUsd: "40", cashBal: "40", upl: "0", availBal: "40", stgyEq: "20" }] }]],
          ["complete verified account omits upper bound", [{ totalEq: "600", details: [{ ccy: "USDT", eq: "1000", eqUsd: "1000", cashBal: "100", upl: "900", availBal: "175" }] }]],
          ["legitimate zero account omits upper bound", [{ totalEq: "0", details: [{ ccy: "USDT", eq: "0", eqUsd: "0", cashBal: "0", upl: "0", availBal: "0" }] }]],
        ];
        for (const [label, payload] of unprovableCases) {
          const acc = await makeOkxAccountClient(payload).getFuturesAccount();
          assert.equal(acc.okxUsdtEquityUpperBound, undefined, `R4 ${label}: must omit okxUsdtEquityUpperBound`);
          count();
        }

        // Duplicate USDT entries must throw (cannot trust single-row upper bound or balance)
        await assert.rejects(
          () => makeOkxAccountClient([
            { details: [{ ccy: "USDT", eq: "40", cashBal: "40", upl: "0" }, { ccy: "USDT", eq: "100", cashBal: "100", upl: "0" }] },
          ]).getFuturesAccount(),
          /重复 USDT/,
        );
        count();
      }

      // 10b. Missing totalEq & missing eqUsd (even with okxUsdtEquityUpperBound=1000) still block ALL 5 risk-increasing entries
      {
        const { resetExchangeClient } = await import("../../src/services/exchangeClient");
        // Isolate the budget check from unrelated market timing in this offline fixture.
        setRuntimeConfigOverrides({ EXECUTION_MARKET_GATE_ENABLED: "false", ENABLE_REGIME_GATE: "false" });
        const prevOkxReq = OkxClient.prototype.request;
        const prevOkxWs = process.env.OKX_USE_WEBSOCKET;
        process.env.OKX_USE_WEBSOCKET = "false";
        await db.execute("DELETE FROM llm_resting_orders");
        await db.execute("DELETE FROM system_config WHERE key='safety:account_halt'");
        await db.execute("DELETE FROM positions");
        await db.execute(
          "INSERT INTO positions(position_uid,exchange,symbol,side,quantity,entry_price,current_price,liquidation_price,unrealized_pnl,leverage,entry_order_id,opened_at,risk_profile,time_horizon) VALUES('okx-r4-add','okx','BTC','long',1,100,100,50,0,2,'e1','2026-01-01T00:00:00Z','medium_term','medium_term')",
        );
        try {
          await db.execute(`INSERT INTO trades (order_id,symbol,position_uid,time_horizon,risk_profile,side,type,price,quantity,leverage,fee,timestamp,status)
            VALUES ('e1','BTC','okx-r4-add','medium_term','medium_term','long','open',100,1,2,0.05,'2026-01-01T00:00:00Z','filled')`);
          const full = { totalEq: "1000", details: [{ ccy: "USDT", eq: "1000", eqUsd: "1000", cashBal: "1000", upl: "0", availBal: "900" }] };
          const low = { ccy: "USDT", eq: "10", cashBal: "10", upl: "0", availBal: "9" };
          const btc = { ccy: "BTC", eq: "1", eqUsd: "1000" };
          const debt = { ccy: "BTC", eq: "-1", eqUsd: "-1000" };
          const missingTotal = { details: [{ ...low, eqUsd: "10" }] };
          const missingUsd = { totalEq: "10", details: [low] };
          for (const [label, payload, malformed] of [
            ["unpriced contracts", [full], false],
            ["invalid precision", [full], false],
            ["missing totalEq", [{ details: full.details }], false],
            ["missing eqUsd", [{ totalEq: "1000", details: [{ ...full.details[0], eqUsd: undefined }] }], false],
            ["empty batch", [], true],
            ["missing totalEq first", [missingTotal, full], true],
            ["missing totalEq last", [full, missingTotal], true],
            ["missing eqUsd first", [missingUsd, full], true],
            ["missing eqUsd last", [full, missingUsd], true],
            ["duplicate USDT", [{ ...full, details: [...full.details, low] }], true],
            ["offsetting duplicate BTC", [{ ...full, details: [...full.details, btc, debt] }], true],
            ["reversed duplicate BTC", [{ ...full, details: [debt, ...full.details, btc] }], true],
            ["case variant BTC", [{ ...full, details: [btc, { ...debt, ccy: "btc" }, ...full.details] }], true],
            ["conflicting availability", [{ ...full, details: [{ ...full.details[0], availEq: "1001" }] }], true],
          ] as const) {
            const invalidExposure = label === "unpriced contracts" || label === "invalid precision";
            const rows = invalidExposure ? [{
              ...validOkxLong, lever: "2", pos: "1", avgPx: "100", markPx: "100", notionalUsd: "",
              ...(label === "invalid precision" ? { notionalUsd: "100", tickSz: "0.1junk" } : {}),
            }] : [];
            const { client, getSends } = makeOkxGtxClient(payload, rows);
            client.getExecutionFills = async () => [{
              id: "okx-r4-fill", orderId: "e1", contract: "BTC_USDT", side: "buy", positionSide: "long",
              price: 100, quantity: 1, fee: 0.05, feeCurrency: "USDT", realizedPnl: 0, timestamp: Date.parse("2026-01-01T00:00:00Z"),
            }];
            client.getFuturesTicker = async () => ({ last: 100, markPrice: 100 });
            if (malformed) {
              await assert.rejects(client.getFuturesAccount(), /OKX/, label);
            } else {
              const accCheck = await client.getFuturesAccount();
              if (invalidExposure) assert.equal(accCheck.total, "1000");
              else {
                assert.equal(accCheck.total, undefined);
                assert.equal(accCheck.available, undefined);
                assert.equal(accCheck.okxUsdtEquityUpperBound, 1000);
              }
            }

            // Entry 1: cross-engine budget
            const budget = await assertCryptoCrossEngineRiskBudget({
              db, client, symbol: "ETH", side: "long", channel: "multi_quant",
              requiredMarginUsdt: 39.6, notionalUsdt: 79.2,
            });
            assert.equal(budget.allowed, false, `R4 ${label}: entry 1 cross-engine budget must reject`);

            if (invalidExposure) assert.equal(budget.reasonCode, "cross_engine_positions_read_failed");
            // Entry 2: GTX resting limit order
            const gtx = await placeLlmRestingLimitOrder({
              symbol: "ETH", side: "long", amountUsdt: 39.6, leverage: 2,
              riskProfile: "medium_term", timeHorizon: "medium_term",
              limitPrice: 99, stopLoss: 96, ttlMinutes: 20,
              bypassFeatureGate: true, allowExistingPositionAdd: true, intentNote: "r4-5entry",
            }, { db, client });
            assert.equal(gtx.success, false, `R4 ${label}: entry 2 GTX resting order must reject`);

            // Entry 3: 4H mid-term Keltner entry
            const keltner = await executeMidTerm4hKeltnerEntry({
              symbol: "ETH",
              setup: { side: "long", stopPct: 0.02, recommendedLeverage: 2, closePrice: 100, stopLoss: 98 } as any,
              equity: 1000, available: 900, riskPercent: 1, riskScale: 1, fundingStats: null, barClose: Date.now(), sameSideCount: 0,
            }, { db, client });
            assert.equal(keltner.success, false, `R4 ${label}: entry 3 4H Keltner must reject`);

            // Entry 4: manual crypto position add
            const manualAdd = await executeCryptoPositionAdd({
              positionUid: "okx-r4-add",
              marginUsdt: 20, confirmHighRisk: true,
              executionType: "market",
            }, { db, client });
            assert.equal(manualAdd.success, false, `R4 ${label}: entry 4 manual position add must reject`);

            // Entry 5: openPositionTool (uses createExchangeClient singleton)
            resetExchangeClient();
            let singletonSends = 0;
            OkxClient.prototype.request = (async (_m: string, ep: string, query: any) => {
              if (ep === "/api/v5/market/candles") {
                const step = query.bar === "1H" ? 3600000 : 900000;
                const end = Math.floor(Date.now() / step) * step;
                return Array.from({ length: Number(query.limit) }, (_, i) => {
                  const c = 100 - i * 0.02;
                  return [end - (i + 1) * step, c - 0.01, c + 0.05, c - 0.05, c, 1000, 1000, 100000, "1"].map(String);
                });
              }
              if (ep === "/api/v5/trade/order" && _m === "POST") singletonSends++;
              if (ep === "/api/v5/account/balance") return payload;
              if (ep === "/api/v5/account/positions") return rows;
              if (ep === "/api/v5/market/ticker") return [{ instId: "ETH-USDT-SWAP", last: "100", bidPx: "99.99", askPx: "100.01" }];
              if (ep === "/api/v5/public/mark-price") return [{ instId: "ETH-USDT-SWAP", markPx: "100", ts: String(Date.now()) }];
              if (ep === "/api/v5/account/instruments") return [{ instId: "ETH-USDT-SWAP", state: "live" }];
              if (ep === "/api/v5/market/books") return [{ bids: [["99.99", "10000"]], asks: [["100", "10000"]] }];
              if (ep === "/api/v5/public/instruments") {
                return [{ instId: "ETH-USDT-SWAP", state: "live", ctType: "linear", ctValCcy: "ETH", settleCcy: "USDT", lever: "50", minSz: "1", lotSz: "1", maxLmtSz: "10000", maxMktSz: "1000", ctVal: "0.1", tickSz: "0.01" }];
              }
              return [];
            }) as any;
            const opened: any = await openPositionTool.execute!({
              symbol: "ETH", side: "long", amountUsdt: 40, leverage: 2, stopLoss: 95,
              riskProfile: "medium_term", timeHorizon: "medium_term", source: "manual", intentNote: "offline",
            } as any, {} as any);
            assert.equal(opened?.success, false, `R4 ${label}: entry 5 openPositionTool must reject`);
            if (invalidExposure) {
              for (const entry of [gtx, keltner, manualAdd, opened]) {
                assert.equal(entry.reasonCode, "cross_engine_positions_read_failed", JSON.stringify(entry));
                count();
              }
            }
            assert.equal(getSends() + singletonSends, 0, `R4 ${label}: zero sends across all entries`);
            count();
          }
        } finally {
          clearRuntimeConfigOverrides(["EXECUTION_MARKET_GATE_ENABLED", "ENABLE_REGIME_GATE"]);
          OkxClient.prototype.request = prevOkxReq;
          resetExchangeClient();
          if (prevOkxWs === undefined) delete process.env.OKX_USE_WEBSOCKET; else process.env.OKX_USE_WEBSOCKET = prevOkxWs;
          await db.execute("DELETE FROM trades WHERE position_uid='okx-r4-add'");
          await db.execute("DELETE FROM positions WHERE position_uid='okx-r4-add'");
        }
      }

      // 10c. accountRecorder: full 600 -> missing totalEq -> full 600 & full 600 -> missing eqUsd -> full 600
      //      (split eq=1000, cashBal=100, upl=900, other ccy -400) must NOT write 900, NOT raise peak, NOT trigger 20% drawdown!
      for (const [label, missingPayload] of [
        ["missing totalEq", { details: [{ ccy: "USDT", eq: "1000", eqUsd: "1000", cashBal: "100", upl: "900", availBal: "175" }] }],
        ["missing eqUsd", { totalEq: "600", details: [{ ccy: "USDT", eq: "1000", cashBal: "100", upl: "900", availBal: "175" }] }],
      ] as const) {
        await db.execute("DELETE FROM account_history");
        await db.execute("DELETE FROM system_config WHERE key='safety:account_halt'");
        const full600Payload = { totalEq: "600", details: [{ ccy: "USDT", eq: "1000", eqUsd: "1000", cashBal: "100", upl: "900", availBal: "175" }] };

        const snap1 = await makeOkxAccountClient([full600Payload]).getFuturesAccount();
        const rec1 = await recordAccountAssets(true, snap1, db);
        assert.equal(rec1?.totalBalance, 600, `R4 recorder ${label}: initial 600 recorded`);

        const snapMissing = await makeOkxAccountClient([missingPayload]).getFuturesAccount();
        assert.equal(snapMissing.total, undefined);
        assert.equal(snapMissing.okxUsdtEquityUpperBound, 1000);
        const recMissing = await recordAccountAssets(true, snapMissing, db);
        assert.equal(recMissing, null, `R4 recorder ${label}: unverified equity must skip recording and never consume upper bound`);

        const snap2 = await makeOkxAccountClient([full600Payload]).getFuturesAccount();
        const rec2 = await recordAccountAssets(true, snap2, db);
        assert.equal(rec2?.totalBalance, 600, `R4 recorder ${label}: recovered 600 recorded`);

        const historyRows = (await db.execute("SELECT total_value FROM account_history ORDER BY id ASC")).rows;
        assert.deepEqual(
          historyRows.map((r) => Number(r.total_value)),
          [600, 600],
          `R4 recorder ${label}: must contain only [600, 600], never forged 900 or 0`,
        );
        const peakVal = Number((await db.execute("SELECT MAX(total_value) AS p FROM account_history")).rows[0]?.p);
        assert.equal(peakVal, 600, `R4 recorder ${label}: peak equity must remain 600`);
        const haltAfterRecover = await checkAccountSafety(db, snap2);
        assert.equal(haltAfterRecover, null, `R4 recorder ${label}: recovering to 600 must NOT trigger 20% drawdown halt`);
        count();
      }
    } finally {
      OkxClient.prototype.getAllContracts = prevOkxGetAllContracts;
      if (prevExchange === undefined) delete process.env.EXCHANGE; else process.env.EXCHANGE = prevExchange;
      if (prevOkxTestnet === undefined) delete process.env.OKX_USE_TESTNET; else process.env.OKX_USE_TESTNET = prevOkxTestnet;
      if (prevSymbols === undefined) delete process.env.TRADING_SYMBOLS; else process.env.TRADING_SYMBOLS = prevSymbols;
      if (prevBlacklist === undefined) delete process.env.SYMBOL_BLACKLIST; else process.env.SYMBOL_BLACKLIST = prevBlacklist;
    }

  console.log(
    `PASS exchangePositionSnapshotValidation.test.ts: verified Gate/Binance/OKX positions, account equity, deterministic races & offline order guards (${assertions} assertion groups)`,
  );
}

main()
  .then(() => process.exit(0))
  .catch((error) => {
    console.error(error);
    process.exit(1);
  });
