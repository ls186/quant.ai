/**
 * Binance 测试网 WebSocket 行情冒烟测试（手动执行）
 * 中文注释：只订阅一次 ticker，不会下单。
 */
async function main() {
  process.setMaxListeners(50);
  if (process.env.EXCHANGE !== "binance" || process.env.BINANCE_USE_TESTNET !== "true") {
    throw new Error("WebSocket 冒烟测试要求 EXCHANGE=binance 且 BINANCE_USE_TESTNET=true");
  }
  process.env.BINANCE_USE_WEBSOCKET = "true";
  const symbol = process.env.BINANCE_SMOKE_SYMBOL || "BTC";
  const wsSymbol = `${symbol}USDT`;
  const { getBinanceWebSocketClient, closeBinanceWebSocketClient } = await import("../../src/services/binanceWebSocket");
  const ws = getBinanceWebSocketClient();
  const ticker = await ws.waitForTicker(wsSymbol, 10000);
  console.log(`${wsSymbol} WebSocket ticker: last=${ticker.c || ticker.lastPrice || ""}`);
  closeBinanceWebSocketClient();
}

main().catch((error) => {
  console.error("Binance WebSocket 冒烟测试失败:", error);
  process.exit(1);
});
