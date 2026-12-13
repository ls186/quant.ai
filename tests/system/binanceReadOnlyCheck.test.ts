/**
 * Binance 测试网只读检查（手动执行）
 * 中文注释：只读取账户、行情、持仓，不会下单。
 */
async function main() {
  process.setMaxListeners(50);
  process.env.BINANCE_USE_WEBSOCKET = "false";
  if (process.env.EXCHANGE !== "binance" || process.env.BINANCE_USE_TESTNET !== "true") {
    throw new Error("只读检查要求 EXCHANGE=binance 且 BINANCE_USE_TESTNET=true");
  }
  // Enforce read-only transport even if a client method regresses or starts performing setup writes.
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
    const method = (init.method || (input instanceof Request ? input.method : "GET")).toUpperCase();
    if (method !== "GET" || url.protocol !== "https:" || !["testnet.binancefuture.com","demo-fapi.binance.com"].includes(url.hostname) || url.port || url.username || url.password)
      throw new Error("只读预检拒绝非 GET 请求或非 Binance 测试网地址");
    return originalFetch(input, { ...init, redirect:"error", signal:AbortSignal.any([...(init.signal ? [init.signal] : []),AbortSignal.timeout(15000)]) });
  };
  const symbol = process.env.BINANCE_SMOKE_SYMBOL || "BTC";
  const { createExchangeClient, getExchangeType } = await import("../../src/services/exchangeClient");
  const { closeBinanceWebSocketClient } = await import("../../src/services/binanceWebSocket");
  const client = createExchangeClient();
  console.log(`交易所: ${getExchangeType()} 测试网: ${process.env.BINANCE_USE_TESTNET}`);
  const account = await client.getFuturesAccount();
  console.log(`账户可用余额: ${account.available} USDT，总余额: ${account.total} USDT`);
  const ticker = await client.getFuturesTicker(`${symbol}_USDT`);
  console.log(`${symbol}_USDT 当前价: ${ticker.last || ticker.markPrice}`);
  const positions = await client.getPositions();
  const active = positions.filter((p: any) => Math.abs(Number.parseFloat(String(p.size || "0"))) > 0);
  console.log(`活跃持仓数量: ${active.length}`);
  for (const p of active) {
    console.log(`持仓: ${p.contract} size=${p.size} entry=${p.entryPrice} mark=${p.markPrice}`);
  }
  if (!client.getLeverageBrackets) throw new Error("缺少只读杠杆档位查询");
  const brackets = await client.getLeverageBrackets(`${symbol}_USDT`);
  if (!client.getTradingConfiguration) throw new Error("缺少只读合约交易配置查询");
  const settings = await client.getTradingConfiguration(`${symbol}_USDT`);
  console.log(`实际合约配置: ${settings.hedgeMode ? "双向" : "单向"}持仓 / ${settings.marginType} / ${settings.leverage}x / 名义金额上限 ${settings.maxNotionalValue}`);
  const { quantLeverageLimit } = await import("../../src/quant/leverage");
  const accountLimit = quantLeverageLimit(), contractLimit = Math.max(...brackets.map(b => b.initialLeverage));
  console.log(`配置杠杆上限: ${accountLimit}x，交易所返回合约最高档位: ${contractLimit}x`);
  for (const leverage of [10,20]) console.log(`${leverage}x 档位预检: ${leverage<=Math.min(accountLimit,contractLimit)?"可进入名义金额/实际设置核验":"超过配置或合约上限"}`);
  const orders = await client.getPendingOrderRisk();
  console.log(`普通单及条件单数量: ${orders.length}`);
  const range = {startTime:Date.now()-3600000,endTime:Date.now()};
  const bills = await client.getFundingPayments(range);
  const fills = await client.getExecutionFills(`${symbol}_USDT`,range);
  console.log(`最近一小时资金费账单: ${bills.length}，${symbol} 成交记录: ${fills.length}`);
  console.log("只读预检完成；未设置杠杆、提交/撤销订单或验证实际成交。档位允许不等于已通过开平仓验收。");
  closeBinanceWebSocketClient();
}

main().catch((error) => {
  console.error("Binance 只读检查失败:", error);
  process.exit(1);
});
