/**
 * OKX 模拟盘只读全面预检（手动执行）
 * 强制拦截一切非 GET 请求与非官方 OKX 域名，验证全部只读接口与分页完备性。
 */
import assert from "node:assert/strict";

const ALLOWED_OKX_HOSTS = new Set(["www.okx.com", "okx.com", "aws.okx.com", "my.okx.com", "app.okx.com"]);

async function main() {
  process.setMaxListeners(50);
  process.env.OKX_USE_WEBSOCKET = "false";
  if (process.env.EXCHANGE !== "okx" || process.env.OKX_USE_TESTNET !== "true") {
    throw new Error("OKX 只读检查要求 EXCHANGE=okx 且 OKX_USE_TESTNET=true");
  }

  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
    const method = (init.method || (input instanceof Request ? input.method : "GET")).toUpperCase();
    if (method !== "GET" || url.protocol !== "https:" || !ALLOWED_OKX_HOSTS.has(url.hostname.toLowerCase()) || url.port || url.username || url.password) {
      throw new Error(`只读预检拒绝非 GET 请求或非官方 OKX 地址: ${method} ${url.origin}${url.pathname}`);
    }
    return originalFetch(input, {
      ...init,
      redirect: "error",
      signal: AbortSignal.any([...(init.signal ? [init.signal] : []), AbortSignal.timeout(15000)]),
    });
  };

  const symbol = process.env.OKX_SMOKE_SYMBOL || "XRP";
  const contract = `${symbol}_USDT`;
  const { createExchangeClient, getExchangeType } = await import("../../src/services/exchangeClient");
  const { closeOkxWebSocketClient } = await import("../../src/services/okxWebSocket");
  const client = createExchangeClient();

  console.log(`交易所: ${getExchangeType()} 测试网: ${process.env.OKX_USE_TESTNET} 合约: ${contract}`);

  // 1. 账户余额
  const account = await client.getFuturesAccount();
  console.log(`账户余额: total=${account.total} available=${account.available} posMargin=${account.positionMargin} ordMargin=${account.orderMargin} upl=${account.unrealisedPnl}`);
  assert(Number.isFinite(Number(account.total)), "account.total 必须有效");
  assert(account.dashboardBalance?.equityCurrency === "USDT", "dashboardBalance 必须存在");

  // 2. 合约可用性与合约规格
  await client.assertTradingInstrumentAvailable!(contract);
  const info = await client.getContractInfo(contract);
  console.log(`合约规格: minSz=${info.orderSizeMin} lotSz=${info.lotSize} ctVal=${info.quantoMultiplier} tickSz=${info.priceTick} maxLev=${info.maxLeverage}`);
  assert(info.lotSize > 0 && info.priceTick > 0 && info.quantoMultiplier > 0, "合约规格字段必须为正数");

  // 3. Ticker & Mark Price 新鲜度
  const ticker = await client.getFuturesTicker(contract);
  const mark = await client.getFuturesMarkPrice(contract);
  console.log(`行情: last=${ticker.last} tickerMark=${ticker.markPrice} dedicatedMark=${mark.price} freshness=${mark.freshness}`);
  assert(Number(ticker.last) > 0 && Number(ticker.markPrice) > 0, "Ticker last 与 markPrice 必须为正数");
  assert(mark.price > 0 && mark.priceSource === "mark", "MarkPriceObservation 必须有效");

  // 4. 持仓、实际交易配置、杠杆档位
  const positions = await client.getPositions(1, { forceRefresh: true });
  console.log(`活跃 USDT-SWAP 持仓数量: ${positions.length}`);
  const cfg = await client.getTradingConfiguration!(contract);
  console.log(`实际交易配置: ${cfg.hedgeMode ? "双向" : "单向"} / ${cfg.marginType} / ${cfg.leverage}x / maxNotional=${cfg.maxNotionalValue}`);
  const brackets = await client.getLeverageBrackets!(contract);
  console.log(`杠杆档位数: ${brackets.length}, 最高杠杆=${Math.max(...brackets.map((b) => b.initialLeverage))}x`);
  assert(brackets.length > 0, "杠杆档位不能为空");

  // 5. 挂单风险与条件单列表
  const pendingRisk = await client.getPendingOrderRisk();
  const openConds = await client.getOpenConditionalOrders!();
  console.log(`挂单风险项: ${pendingRisk.length}, 活跃条件单: ${openConds.length}`);

  // 6. 资金费率历史（测试跨 100 期二分分页无截断）
  const now = Date.now();
  const fundingHist = await client.getFundingRateHistory(contract, {
    startTime: now - 45 * 86400000,
    endTime: now,
  });
  console.log(`45天历史资金费率期数: ${fundingHist.length} (验证 >100 期跨页无截断)`);
  assert(fundingHist.length > 100, `期望 45 天历史资金费率 > 100 期，实际 ${fundingHist.length}`);

  // 7. 资金费账单 & 成交记录 & 仓位账单
  const hourRange = { startTime: now - 3600_000, endTime: now };
  const bills = await client.getFundingPayments(hourRange);
  const fills = await client.getExecutionFills(contract, hourRange);
  const statements = await client.getPositionStatements!(contract, { startTime: now - 7 * 86400000, endTime: now });
  console.log(`近1h资金费账单: ${bills.length}, 近1h成交: ${fills.length}, 近7天仓位账单: ${statements.length}`);

  // 8. 多周期 K 线（验证 2h/4h/1d 及历史分页）
  const c5m = await client.getFuturesCandles(contract, "5m", 20);
  const c2h = await client.getFuturesCandles(contract, "2h", 10);
  const cHist = await client.getFuturesCandles(contract, "1h", 150, 1, { startTime: now - 160 * 3600_000, endTime: now });
  console.log(`K线核验: 5m=${c5m.length} 2h=${c2h.length} 1h历史=${cHist.length}`);
  assert(c5m.length === 20 && c2h.length === 10 && cHist.length >= 120, "K线周期与历史分页数量不足");

  // 9. OI / 费率 / Rubik 多空比 & Taker Volume
  const oi = await client.getOpenInterest(contract);
  const fees = await client.getFeeRates(contract);
  const lsrAcc = await client.getLongShortAccountRatio(symbol, "5m", undefined, undefined, 5);
  const lsrPos = await client.getLongShortPositionRatio(symbol, "5m", undefined, undefined, 5);
  const taker = await client.getTakerVolume(symbol, "CONTRACTS", "5m");
  console.log(`衍生品指标: OI=${oi.openInterest} fee=${fees.maker}/${fees.taker} lsrAcc=${lsrAcc.length}(last=${lsrAcc.at(-1)?.ratio ?? "n/a"}) lsrPos=${lsrPos.length} taker=${taker.length}`);
  assert(oi.openInterest > 0, "OI 必须大于 0");
  assert(lsrAcc.length > 0 && lsrAcc.at(-1).ratio > 0, "Rubik 账户多空比必须解析出正值");

  console.log("PASS okxReadOnlyCheck.test.ts: OKX 模拟盘全部只读接口验收通过！");
  closeOkxWebSocketClient();
}

main().then(() => process.exit(0)).catch((err) => {
  console.error("OKX 只读检查失败:", err);
  process.exit(1);
});
