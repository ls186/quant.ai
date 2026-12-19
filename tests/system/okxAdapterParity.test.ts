import assert from "node:assert/strict";
import { OkxClient } from "../../src/services/okxClient";
import { OrderNotSubmittedError } from "../../src/services/orderSubmissionError";
import { parseOkxUserDataPayload } from "../../src/services/okxUserDataStream";
import { getOkxPrivateRestBaseUrl } from "../../src/services/okxEndpointConfig";
import { loadSettledFundingRates } from "../../src/services/fundingRateHistory";
import { okxFundingPayments } from "../../src/services/fundingPayments";
import { okxExecutionFills } from "../../src/services/executionFills";

async function main() {
  const okx = new OkxClient("k", "s", "p", true, false);
  assert.equal(okx.capabilities.exchange, "okx");
  assert.equal(okx.capabilities.supportsPostOnly, true);
  assert.equal(okx.capabilities.supportsNativeTakeProfit, true);
  assert.equal(okx.capabilities.supportsUserDataStream, true);

  // 1. Endpoint whitelist security
  assert.equal(getOkxPrivateRestBaseUrl({}), "https://www.okx.com");
  assert.equal(getOkxPrivateRestBaseUrl({ OKX_BASE_URL: "https://aws.okx.com" }), "https://aws.okx.com");
  assert.throws(() => getOkxPrivateRestBaseUrl({ OKX_BASE_URL: "https://evil.example.com" }), /Untrusted/);
  assert.throws(() => getOkxPrivateRestBaseUrl({ OKX_BASE_URL: "http://www.okx.com" }), /Unsafe/);

  // 2. Funding rate history cap=100 triggers binary pagination without silent truncation
  const now = Date.now();
  const baseTs = Math.floor((now - 50 * 86400000) / 28800000) * 28800000;
  const allPoints = Array.from({ length: 130 }, (_, idx) => ({
    instId: "BTC-USDT-SWAP",
    fundingTime: String(baseTs + idx * 28800000),
    realizedRate: "0.0001",
  }));
  let fundingCalls = 0;
  const settled = await loadSettledFundingRates(
    "okx",
    "BTC-USDT-SWAP",
    { startTime: baseTs, endTime: baseTs + 129 * 28800000 },
    async (params) => {
      fundingCalls++;
      assert.equal(Number(params.limit) <= 100, true, `OKX funding limit must be <= 100, got ${params.limit}`);
      const after = Number(params.after);
      const before = Number(params.before);
      return allPoints
        .filter((p) => Number(p.fundingTime) < after && Number(p.fundingTime) > before)
        .reverse()
        .slice(0, Number(params.limit));
    },
  );
  assert.equal(settled.length, 130, "OKX funding rate history must fetch all 130 points via binary pagination");
  assert(fundingCalls >= 3, "Must paginate when >100 points exist");

  // 3. okxFundingPayments ignores non-USDT-SWAP rows gracefully
  const fp = await okxFundingPayments(
    { startTime: now - 86400000, endTime: now },
    async (params) => {
      assert.equal(params.ccy, "USDT");
      return [
        { billId: "1", instId: "BTC-USD-SWAP", instType: "SWAP", type: "8", subType: "173", pnl: "-0.001", ccy: "BTC", ts: String(now - 3600000) },
        { billId: "2", instId: "ETH-USDT-SWAP", instType: "SWAP", type: "8", subType: "174", pnl: "1.25", ccy: "USDT", ts: String(now - 1800000) },
      ];
    },
  );
  assert.equal(fp.length, 1);
  assert.equal(fp[0].contract, "ETH_USDT");
  assert.equal(fp[0].amount, 1.25);

  // 4. okxExecutionFills expectedOrder targeted backfill
  let fillQueryCount = 0;
  const fills = await okxExecutionFills(
    "ETH_USDT",
    "ETH-USDT-SWAP",
    { startTime: now - 3600000, endTime: now, expectedOrder: { id: "ord99", quantity: 5 } },
    async (params) => {
      fillQueryCount++;
      if (!params.ordId) return [];
      assert.equal(params.ordId, "ord99");
      return [
        {
          billId: "b99",
          ordId: "ord99",
          instId: "ETH-USDT-SWAP",
          posSide: "long",
          side: "buy",
          fillSz: "5",
          fillPx: "2000",
          fee: "-0.5",
          feeCcy: "USDT",
          fillPnl: "0",
          fillTime: String(now - 10000),
          execType: "M",
        },
      ];
    },
  );
  assert.equal(fillQueryCount, 2);
  assert.equal(fills.length, 1);
  assert.equal(fills[0].quantity, 5);

  // 5. Mocked OkxClient core behaviors: GTX -> post_only, expectedLeverage, setLeverage strictness, native TP & SL isolation
  let capturedOrderBody: any = null;
  let currentLever = "10";
  let currentPosMode = "long_short_mode";
  (okx as any).request = async (method: string, endpoint: string, params?: any, body?: any) => {
    if (endpoint === "/api/v5/account/instruments") return [{ instId: "ETH-USDT-SWAP", state: "live" }];
    if (endpoint === "/api/v5/public/instruments") {
      return [{ instId: "ETH-USDT-SWAP", state: "live", ctType: "linear", ctValCcy: "ETH", settleCcy: "USDT", lever: "50", minSz: "1", lotSz: "1", maxLmtSz: "10000", maxMktSz: "1000", ctVal: "0.1", tickSz: "0.01" }];
    }
    if (endpoint === "/api/v5/account/config") return [{ posMode: currentPosMode }];
    if (endpoint === "/api/v5/account/leverage-info") return [{ instId: "ETH-USDT-SWAP", mgnMode: "cross", lever: currentLever }];
    if (endpoint === "/api/v5/public/position-tiers") return [{ maxLever: "50", minSz: "0", maxSz: "5000" }];
    if (endpoint === "/api/v5/public/mark-price") return [{ instId: "ETH-USDT-SWAP", markPx: "2000", ts: String(Date.now()) }];
    if (endpoint === "/api/v5/account/set-leverage") {
      if (body?.lever === "99") throw new Error("leverage tier exceeded");
      currentLever = String(body?.lever);
      return [{ instId: "ETH-USDT-SWAP", lever: currentLever, mgnMode: "cross", sCode: "0" }];
    }
    if (endpoint === "/api/v5/trade/order" && method === "POST") {
      capturedOrderBody = body;
      return [{ ordId: "okxOrd1", sCode: "0", sMsg: "" }];
    }
    if (endpoint === "/api/v5/account/positions") {
      return [
        { instId: "BTC-USD-SWAP", pos: "5", posSide: "long", lever: "10", avgPx: "50000", markPx: "50000", upl: "0", notionalUsd: "500" },
        { instId: "ETH-USDT-SWAP", pos: "3", posSide: "short", lever: "10", avgPx: "2000", markPx: "1990", upl: "3", imr: "60", notionalUsd: "600" },
        { instId: "ETH-USDT-SWAP", pos: "2", posSide: "long", lever: "10", avgPx: "2000", markPx: "2010", upl: "2", imr: "40", notionalUsd: "400" },
      ];
    }
    if (endpoint === "/api/v5/account/balance") {
      return [{
        details: [
          { ccy: "BTC", upl: "0.5", eq: "1" },
          { ccy: "USDT", cashBal: "1000", eq: "1010", upl: "10", availBal: "900", frozenBal: "100", imr: "70", ordFrozen: "30" },
        ],
      }];
    }
    if (endpoint === "/api/v5/trade/orders-algo-pending") {
      if (params?.ordType === "trigger") {
        return [
          { algoId: "tp1", algoClOrdId: "tpETH0001", instId: "ETH-USDT-SWAP", posSide: "long", side: "sell", reduceOnly: "true", triggerPx: "2200", triggerPxType: "mark", orderPx: "-1", ordType: "trigger", state: "live" },
        ];
      }
      return [
        { algoId: "sl1", instId: "ETH-USDT-SWAP", posSide: "long", side: "sell", closeFraction: "1", slTriggerPx: "1900", slTriggerPxType: "mark", slOrdPx: "-1", ordType: "conditional", state: "live" },
        { algoId: "tpLegacy", instId: "ETH-USDT-SWAP", posSide: "long", side: "sell", closeFraction: "1", tpTriggerPx: "2200", tpTriggerPxType: "mark", tpOrdPx: "-1", ordType: "conditional", state: "live" },
      ];
    }
    if (endpoint === "/api/v5/trade/order-algo" && method === "GET") {
      if (params?.algoId === "sl1") {
        return [{ algoId: "sl1", instId: "ETH-USDT-SWAP", posSide: "long", side: "sell", closeFraction: "1", slTriggerPx: "1900", slTriggerPxType: "mark", slOrdPx: "-1", ordType: "conditional", state: "live" }];
      }
      if (params?.algoClOrdId === "pMissing") return [];
    }
    if (endpoint === "/api/v5/trade/orders-algo-history") {
      if (params?.state === "effective") {
        return [{ algoId: "slHist1", algoClOrdId: "pMissing", instId: "ETH-USDT-SWAP", posSide: "long", side: "sell", closeFraction: "1", slTriggerPx: "1900", slTriggerPxType: "mark", slOrdPx: "-1", ordType: "conditional", state: "effective", ordIdList: ["mkt1"], actualSz: "2", triggerTime: String(Date.now() - 1000) }];
      }
      return [];
    }
    if (endpoint === "/api/v5/trade/order-algo" && method === "POST") {
      return [{ algoId: "tpNew1", sCode: "0" }];
    }
    if (endpoint === "/api/v5/public/open-interest") {
      return [{ instId: "ETH-USDT-SWAP", oi: "1000", oiCcy: "100", ts: String(Date.now()) }];
    }
    if (endpoint === "/api/v5/rubik/stat/contracts/long-short-account-ratio") {
      return [[String(Date.now() - 60000), "1.5"]];
    }
    return [];
  };

  // 5a. GTX -> post_only & expectedLeverage check
  await okx.placeOrder({ contract: "ETH_USDT", size: 2, price: 1995.12, tif: "gtx", expectedLeverage: 10, clientOrderId: "q1234567890abcdef12345678" });
  assert.equal(capturedOrderBody.ordType, "post_only", "OKX must map tif=gtx to ordType=post_only");
  assert.equal(capturedOrderBody.px, "1995.12");

  // Invalid clOrdId with underscore must throw OrderNotSubmittedError
  await assert.rejects(
    () => okx.placeOrder({ contract: "ETH_USDT", size: 2, price: 1995, tif: "gtx", clientOrderId: "bad_id_underscore" }),
    (err: any) => err instanceof OrderNotSubmittedError,
  );

  // Mismatched expectedLeverage must throw OrderNotSubmittedError
  await assert.rejects(
    () => okx.placeOrder({ contract: "ETH_USDT", size: 2, price: 1995, tif: "gtx", expectedLeverage: 5 }),
    (err: any) => err instanceof OrderNotSubmittedError,
  );

  // 5b. setLeverage must throw on failure (never silently return null) and verify on success
  await assert.rejects(() => okx.setLeverage("ETH_USDT", 99), /leverage tier exceeded/);
  const levRes = await okx.setLeverage("ETH_USDT", 5);
  assert.equal(levRes.leverage, "5");

  // 5c. withOrderPreparation
  const prepRes = await okx.withOrderPreparation(
    { contract: "ETH_USDT", size: 2, price: 1995, tif: "gtx", expectedLeverage: 5 },
    () => okx.placeOrder({ contract: "ETH_USDT", size: 2, price: 1995, tif: "gtx", expectedLeverage: 5 }),
  );
  assert.equal(prepRes.id, "okxOrd1");

  // 5d. getPositions filters out BTC-USD-SWAP and normalizes short size + imr
  const positions = await okx.getPositions(1, { forceRefresh: true });
  assert.equal(positions.length, 2);
  const shortPos = positions.find((p: any) => p.positionSide === "short");
  assert.equal(shortPos.contract, "ETH_USDT");
  assert.equal(shortPos.size, "-3");
  assert.equal(shortPos.margin, "60");

  // 5e. getFuturesAccount isolates USDT upl & non-overlapping positionMargin
  const account = await okx.getFuturesAccount();
  assert.equal(account.unrealisedPnl, "10");
  assert.equal(account.positionMargin, "70");
  assert.equal(account.orderMargin, "30");
  assert.equal(account.dashboardBalance.walletBalanceUsdt, 1000);

  // 5f. findProtectiveStop ignores co-existing TP order; findNativeTakeProfit finds TP order; clientId history fallback works
  const sl = await okx.findProtectiveStop("ETH_USDT", "long");
  assert.equal(sl?.id, "sl1");
  const tp = await okx.findNativeTakeProfit("ETH_USDT", "long");
  assert.equal(tp?.id, "tp1");
  assert.equal(tp?.triggerPrice, 2200);
  const placedTpId = await okx.placeNativeTakeProfit("ETH_USDT", "long", 2250, "tpETH1234567890");
  assert.equal(placedTpId, "tpNew1");
  const histSl = await okx.getProtectiveStopByClientId("ETH_USDT", "pMissing");
  assert.equal(histSl?.id, "slHist1");
  assert.equal(histSl?.active, false);
  assert.equal(histSl?.execution?.orderId, "mkt1");

  // 5g. Open Interest uses oiCcy & Rubik 2D array parsing works
  const oi = await okx.getOpenInterest("ETH_USDT");
  assert.equal(oi.openInterest, 100);
  const rubik = await okx.getLongShortAccountRatio("ETH", "5m");
  assert.equal(rubik.length, 1);
  assert.equal(rubik[0].ratio, 1.5);
  assert(Math.abs(rubik[0].longRatio - 0.6) < 1e-9);

  // 6. OKX private user stream parser
  const posSig = parseOkxUserDataPayload({ arg: { channel: "positions" }, data: [{ instId: "ETH-USDT-SWAP" }, { instId: "BTC-USD-SWAP" }] });
  assert.equal(posSig.relevant, true);
  assert.deepEqual(posSig.symbols, ["ETHUSDT"]);
  const algoSig = parseOkxUserDataPayload({ arg: { channel: "orders-algo" }, data: [{ instId: "BTC-USDT-SWAP", state: "effective" }] });
  assert.equal(algoSig.relevant, true);
  assert.equal(algoSig.reason, "ALGO:effective");

  console.log("PASS okxAdapterParity.test.ts: all OKX P0/P1 parity invariants verified");
}

main().then(() => process.exit(0)).catch((err) => {
  console.error(err);
  process.exit(1);
});
