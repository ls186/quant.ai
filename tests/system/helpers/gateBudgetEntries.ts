import "./safetyPreload.mjs";
import assert from "node:assert/strict";
import { seedConfiguredAccountHistory } from "../../../src/database/accountHistorySeed";
import { CREATE_TABLES_SQL } from "../../../src/database/schema";
import { quantDb, initQuantStorage } from "../../../src/quant/storage";
import { createExchangeClient, resetExchangeClient } from "../../../src/services/exchangeClient";
import { GateClient } from "../../../src/services/gateClient";
import { assertCryptoCrossEngineRiskBudget } from "../../../src/services/cryptoOrderGateway";
import { executeMidTerm4hKeltnerEntry } from "../../../src/services/midTermTrendEngine";
import { executeCryptoPositionAdd } from "../../../src/services/manualPositionOpsService";
import { initRestingLimitOrdersStorage, placeLlmRestingLimitOrder } from "../../../src/services/restingLimitOrderService";
import { openPositionTool } from "../../../src/tools/trading/tradeExecution";
import { clearRuntimeConfigOverrides, setRuntimeConfigOverrides } from "../../../src/utils/runtimeConfig";
import type { Client } from "@libsql/client";

async function checkGateBudgetEntries(db: Client, expired = false) {
  const expected = expired ? "cross_engine_side_notional_cap" : "cross_engine_positions_read_failed";
  const env = { EXCHANGE: "gate", GATE_USE_TESTNET: "true", GATE_API_KEY: "offline", GATE_API_SECRET: "offline",
    TRADING_SYMBOLS: "BTC,ETH,SOL", SYMBOL_BLACKLIST: "" };
  const prior = Object.keys(env).map(key => [key, process.env[key]] as const);
  Object.assign(process.env, env);
  await seedConfiguredAccountHistory(db, 1000);
  resetExchangeClient();
  const catalog = GateClient.prototype.getAllContracts;
  GateClient.prototype.getAllContracts = async () => ["BTC", "ETH", "SOL"].map(symbol => ({
    name: symbol + "_USDT", symbol: symbol + "USDT", status: "TRADING", state: "live", quoteAsset: "USDT",
    marginAsset: "USDT", contractType: "PERPETUAL", network: "testnet",
  }));
  setRuntimeConfigOverrides({ CRYPTO_GLOBAL_MAX_NET_SIDE_NOTIONAL_MULT: "0.2", EXECUTION_MARKET_GATE_ENABLED: "false", ENABLE_REGIME_GATE: "false" });
  try {
    const client = createExchangeClient() as GateClient;
    assert.ok(client instanceof GateClient);
    let sends = 0;
    const spec = (name: string) => ({ name, quanto_multiplier: "1", order_price_round: "0.01",
      enable_decimal: true, order_size_min: "0.01", order_size_max: "10000" });
    const held = { size: "1", mode: "dual_long", entry_price: "100", mark_price: "100", leverage: "2", margin: "50", value: "100" };
    client.request = async (method, path) => {
      if (method !== "GET") { sends++; throw Error("unexpected write " + path); }
      if (path.endsWith("/accounts")) return { total: "1000", available: "900", unrealised_pnl: "0", in_dual_mode: true };
      if (path.endsWith("/price_orders")) return [];
      if (path.endsWith("/positions")) return [{ ...held, contract: "BTC_USDT" }, { ...held, contract: "SOL_USDT" }];
      if (!expired && path.endsWith("/contracts/SOL_USDT")) return { ...spec("SOL_USDT"), quantoMultiplier: "0.1" };
      if (path.includes("/contracts/")) return spec(path.split("/").at(-1)!);
      if (path.endsWith("/contracts")) return ["BTC_USDT", "ETH_USDT", "SOL_USDT"].map(spec);
      throw Error("unmocked Gate read " + path);
    };
    Object.assign(client, {
      getFuturesTicker: async () => ({ last: "100", markPrice: "100", highestBid: "99.99", lowestAsk: "100" }),
      getOrderBook: async () => ({ bids: [{ p: 99.99, s: 10000 }], asks: [{ p: 100, s: 10000 }] }),
      getFuturesCandles: async (_c: string, interval: string, limit: number) => {
        const step = interval === "1h" ? 3600 : 900;
        const end = Math.floor(Date.now() / 1000 / step) * step;
        return Array.from({ length: limit }, (_, i) => {
          const c = 100 - (limit - i - 1) * 0.02;
          return { t: end - (limit - i) * step, o: c - 0.01, h: c + 0.05, l: c - 0.05, c, v: 1000 };
        });
      },
      getExecutionFills: async () => [{ id: "gate-fill", orderId: "gate-entry", contract: "BTC_USDT", side: "buy", positionSide: "long",
        price: 100, quantity: 1, fee: 0.05, feeCurrency: "USDT", realizedPnl: 0, timestamp: Date.parse("2026-01-01T00:00:00Z") }],
    });
    if (expired) {
      const realNow = Date.now;
      try {
        Date.now = () => realNow() - 60001;
        await client.getContractInfo("SOL_USDT", true);
      } finally { Date.now = realNow; }
    } else {
      await assert.rejects(client.getContractInfo("SOL_USDT", true), /conflicting Gate/);
    }
    await db.execute(`INSERT INTO positions(position_uid,exchange,symbol,side,quantity,entry_price,current_price,liquidation_price,unrealized_pnl,leverage,entry_order_id,opened_at,risk_profile,time_horizon)
      VALUES('gate-r3-add','gate','BTC','long',1,100,100,50,0,2,'gate-entry','2026-01-01T00:00:00Z','medium_term','medium_term'),
      ('gate-r3-sol','gate','SOL','long',1,100,100,50,0,2,'gate-sol','2026-01-01T00:00:00Z','medium_term','medium_term')`);
    await db.execute(`INSERT INTO trades (order_id,symbol,position_uid,time_horizon,risk_profile,side,type,price,quantity,leverage,fee,timestamp,status)
      VALUES ('gate-entry','BTC','gate-r3-add','medium_term','medium_term','long','open',100,1,2,0.05,'2026-01-01T00:00:00Z','filled')`);
    const order = { symbol: "ETH", side: "long", amountUsdt: 40, leverage: 2, riskProfile: "medium_term", timeHorizon: "medium_term" } as const;
    const budget = await assertCryptoCrossEngineRiskBudget({ db, client, symbol: "ETH", side: "long", channel: "multi_quant",
      requiredMarginUsdt: 40, notionalUsdt: 80 });
    assert.equal(budget.allowed, false);
    assert.equal(budget.reasonCode, expected);
    if (expired) {
      assert.equal(budget.metrics.sameSideNotional, 200);
      assert.equal(budget.metrics.existingCryptoMargin, 100);
    }
    const gtx = await placeLlmRestingLimitOrder({ ...order, limitPrice: 99, stopLoss: 96, ttlMinutes: 20,
      bypassFeatureGate: true, allowExistingPositionAdd: true, intentNote: "gate-check" }, { db, client });
    const keltner = await executeMidTerm4hKeltnerEntry({ symbol: "ETH",
      setup: { side: "long", stopPct: 0.02, recommendedLeverage: 2, closePrice: 100, stopLoss: 98 } as any,
      equity: 1000, available: 900, riskPercent: 1, riskScale: 1, fundingStats: null, barClose: Date.now(), sameSideCount: 0,
    }, { db, client });
    const manual = await executeCryptoPositionAdd({ positionUid: "gate-r3-add", marginUsdt: 20, confirmHighRisk: true }, { db, client });
    const opened = await openPositionTool.execute!({ ...order, stopLoss: 95, source: "manual", intentNote: "offline" } as any, {} as any);
    for (const [entry, result] of Object.entries({ gtx, keltner, manual, opened }) as [string, any][]) {
      assert.equal(result.success, false, entry);
      if (expired && entry === "opened") {
        // The open tool wraps the side cap in its generic execution error.
        // Note: UTC 02:00-06:00 (0.7x) and weekend (0.8x) liquidity discounts reduce the manual order size,
        // so cumulative notional varies (e.g. 250.00U vs 272.00U) while always exceeding the 200.00U cap.
        assert.equal(result.reasonCode, "open_execution_error");
        const m = String(result.error || "").match(/manual_open.*long.*?(\d+\.\d{2})U.*200\.00U/);
        assert.ok(m, `Expected manual_open side cap error over 200.00U, got: ${result.error}`);
        assert.ok(Number(m[1]) > 200, `Expected cumulative notional > 200U, got: ${m[1]}`);
      } else {
        assert.equal(result.reasonCode, expected, entry + JSON.stringify(result));
      }
    }
    assert.equal(sends, 0);
  } finally {
    await db.execute("DELETE FROM trades WHERE position_uid='gate-r3-add'");
    await db.execute("DELETE FROM positions WHERE position_uid IN ('gate-r3-add','gate-r3-sol')");
    GateClient.prototype.getAllContracts = catalog;
    resetExchangeClient();
    clearRuntimeConfigOverrides(["CRYPTO_GLOBAL_MAX_NET_SIDE_NOTIONAL_MULT", "EXECUTION_MARKET_GATE_ENABLED", "ENABLE_REGIME_GATE"]);
    for (const [key, value] of prior) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
}

await quantDb.executeMultiple(CREATE_TABLES_SQL);
await initQuantStorage(quantDb);
await initRestingLimitOrdersStorage(quantDb);
await checkGateBudgetEntries(quantDb, true);
console.log("PASS Gate expired metadata preserves native exposure across five capped entries with zero sends");
await checkGateBudgetEntries(quantDb);
console.log("PASS Gate conflicting multiplier blocks all five entry paths with zero sends");
process.exit(0);
