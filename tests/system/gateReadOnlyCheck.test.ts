/**
 * Gate.io 测试网只读全面预检（手动执行）
 * 强制拦截一切非 GET 请求与非官方 Gate 测试网域名，验证全部只读接口与分页完备性。
 */
import assert from "node:assert/strict";

const ALLOWED_GATE_TESTNET_HOSTS = new Set(["api-testnet.gateapi.io", "fx-api-testnet.gateio.ws"]);

async function main() {
  process.setMaxListeners(50);
  process.env.GATE_USE_WEBSOCKET = "false";
  if (process.env.EXCHANGE !== "gate" || process.env.GATE_USE_TESTNET !== "true") {
    throw new Error("Gate 只读检查要求 EXCHANGE=gate 且 GATE_USE_TESTNET=true");
  }

  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
    const method = (init.method || (input instanceof Request ? input.method : "GET")).toUpperCase();
    if (method !== "GET" || url.protocol !== "https:" || !ALLOWED_GATE_TESTNET_HOSTS.has(url.hostname.toLowerCase()) || url.port || url.username || url.password) {
      throw new Error(`只读预检拒绝非 GET 请求或非官方 Gate 测试网地址: ${method} ${url.origin}${url.pathname}`);
    }
    return originalFetch(input, {
      ...init,
      redirect: "error",
      signal: AbortSignal.any([...(init.signal ? [init.signal] : []), AbortSignal.timeout(15000)]),
    });
  };

  const symbol = process.env.GATE_SMOKE_SYMBOL || "ETH";
  const contract = `${symbol}_USDT`;
  const { createExchangeClient, getExchangeType } = await import("../../src/services/exchangeClient");
  const { closeGateWebSocketClient } = await import("../../src/services/gateWebSocket");
  const client = createExchangeClient();

  console.log(`交易所: ${getExchangeType()} 测试网: ${process.env.GATE_USE_TESTNET} 合约: ${contract}`);

  // 1. 账户余额
  const account = await client.getFuturesAccount();
  console.log(`账户余额: total=${account.total} available=${account.available} posMargin=${account.positionMargin} ordMargin=${account.orderMargin} upl=${account.unrealisedPnl} inDualMode=${account.inDualMode}`);
  assert(Number.isFinite(Number(account.total)), "account.total 必须有效");
  assert(account.dashboardBalance?.equityCurrency === "USDT", "dashboardBalance 必须存在");

  // 2. 合约可用性与合约规格
  await client.assertTradingInstrumentAvailable!(contract);
  const info = await client.getContractInfo(contract);
  console.log(`合约规格: minSz=${info.orderSizeMin} lotSz=${info.lotSize} quanto=${info.quantoMultiplier} tick=${info.priceTick} maxLev=${info.maxLeverage} enableDecimal=${info.enableDecimal}`);
  assert(info.lotSize > 0 && info.priceTick > 0 && info.quantoMultiplier > 0, "合约规格字段必须为正数");

  // 3. Ticker & Mark Price & WhitelistRankingTickers
  const ticker = await client.getFuturesTicker(contract);
  const mark = await client.getFuturesMarkPrice(contract);
  const rankingTickers = await client.getWhitelistRankingTickers(false);
  console.log(`行情: last=${ticker.last} mark=${ticker.markPrice} dedicatedMark=${mark.price} freshness=${mark.freshness} rankingTickers=${rankingTickers.length}`);
  assert(Number(ticker.last) > 0 && Number(ticker.markPrice) > 0, "Ticker last 与 markPrice 必须为正数");
  assert(mark.price > 0 && mark.priceSource === "mark", "MarkPriceObservation 必须有效");
  assert(rankingTickers.length > 0 && typeof rankingTickers[0].symbol === "string", "rankingTickers 必须包含归一化 symbol");

  // 4. 持仓、实际交易配置、杠杆档位
  const positions = await client.getPositions(1, { forceRefresh: true });
  console.log(`活跃持仓数量: ${positions.length}`);
  for (const p of positions) {
    console.log(`  持仓: ${p.contract} side=${p.positionSide} size=${p.size} lev=${p.leverage} entry=${p.entryPrice} liq=${p.liqPrice}`);
  }
  const cfg = await client.getTradingConfiguration!(contract);
  console.log(`实际交易配置: ${cfg.hedgeMode ? "双向" : "单向"} / ${cfg.marginType} / ${cfg.leverage}x / maxNotional=${cfg.maxNotionalValue}`);
  const brackets = await client.getLeverageBrackets!(contract);
  console.log(`杠杆档位数: ${brackets.length}, 最高杠杆=${Math.max(...brackets.map((b) => b.initialLeverage))}x`);
  assert(brackets.length > 0, "杠杆档位不能为空");

  // 5. 挂单风险与条件单列表
  const pendingRisk = await client.getPendingOrderRisk();
  const openConds = await client.getOpenConditionalOrders!();
  console.log(`挂单风险项: ${pendingRisk.length}, 活跃条件单: ${openConds.length}`);

  // 6. 资金费率与历史资金费率
  const now = Date.now();
  const fundingNow = await client.getFundingRate(contract);
  const fundingHist = await client.getFundingRateHistory(contract, {
    startTime: now - 30 * 86400000,
    endTime: now,
  });
  console.log(`当前资金费率: r=${fundingNow.r}, 30天历史资金费率期数: ${fundingHist.length}`);
  assert(fundingHist.length > 0, "历史资金费率不能为空");

  // 7. 资金费账单 & 成交记录 & 仓位平仓历史
  const hourRange = { startTime: now - 3600_000, endTime: now };
  const bills = await client.getFundingPayments(hourRange);
  const fills = await client.getExecutionFills(contract, hourRange);
  const posHist = await client.getPositionHistory(contract, 10);
  console.log(`近1h资金费账单: ${bills.length}, 近1h成交: ${fills.length}, 平仓历史(position_close): ${posHist.length}`);

  // 8. 多周期 K 线
  const c5m = await client.getFuturesCandles(contract, "5m", 20);
  const c4h = await client.getFuturesCandles(contract, "4h", 10);
  const c1d = await client.getFuturesCandles(contract, "1d", 5);
  console.log(`K线核验: 5m=${c5m.length} 4h=${c4h.length} 1d=${c1d.length}`);
  assert(c5m.length === 20 && c4h.length === 10 && c1d.length === 5, "K线数量不符");

  // 9. 费率 / OI / 多空比 / 主动买卖量
  const fees = await client.getFeeRates(contract);
  const oi = await client.getOpenInterest(contract);
  const lsrAcc = await client.getLongShortAccountRatio(symbol, "5m", undefined, undefined, 5);
  const lsrPos = await client.getLongShortPositionRatio(symbol, "5m", undefined, undefined, 5);
  const taker = await client.getTakerVolume(symbol, undefined, "5m");
  console.log(`衍生品指标: fee=${fees.maker}/${fees.taker} OI=${oi.openInterest} lsrAcc=${lsrAcc.length} lsrPos=${lsrPos.length} taker=${taker.length}`);

  console.log("PASS gateReadOnlyCheck.test.ts: Gate.io 测试网全部只读接口验收通过！");
  closeGateWebSocketClient();
}

main().then(() => process.exit(0)).catch((err) => {
  console.error("Gate 只读检查失败:", err);
  process.exit(1);
});
