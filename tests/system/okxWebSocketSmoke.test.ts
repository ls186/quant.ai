/**
 * OKX 模拟盘 WebSocket 冒烟测试（公共行情 tickers + mark-price，以及私有流 private + business 认证）
 * 不会下单。
 */
import assert from "node:assert/strict";

async function main() {
  process.setMaxListeners(50);
  if (process.env.EXCHANGE !== "okx" || process.env.OKX_USE_TESTNET !== "true") {
    throw new Error("OKX WebSocket 冒烟测试要求 EXCHANGE=okx 且 OKX_USE_TESTNET=true");
  }
  process.env.OKX_USE_WEBSOCKET = "true";
  const symbol = process.env.OKX_SMOKE_SYMBOL || "XRP";
  const instId = `${symbol}-USDT-SWAP`;

  // 1. 公共 WS：tickers + mark-price
  const { getOkxWebSocketClient, closeOkxWebSocketClient } = await import("../../src/services/okxWebSocket");
  const ws = getOkxWebSocketClient();
  const ticker = await ws.waitForTicker(instId, 12000);
  console.log(`公共 WS ticker 收到: ${instId} last=${ticker.last}`);
  assert(Number(ticker.last) > 0, "公共 WS ticker last 必须有效");

  await ws.subscribe("mark-price", instId);
  let markPx: string | null = null;
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const cached = ws.getCachedMarkPrice(instId);
    if (cached && Number(cached.markPx) > 0) {
      markPx = cached.markPx;
      break;
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  console.log(`公共 WS mark-price 收到: ${instId} markPx=${markPx}`);
  assert(markPx && Number(markPx) > 0, "公共 WS mark-price 必须在 10s 内收到");
  closeOkxWebSocketClient();

  // 2. 私有 WS：private (account/positions/orders) + business (orders-algo) 登录鉴权
  const { startOkxUserDataStream, stopOkxUserDataStream, getOkxUserDataStreamStatus } = await import("../../src/services/okxUserDataStream");
  startOkxUserDataStream();
  const privDeadline = Date.now() + 12_000;
  let status = getOkxUserDataStreamStatus();
  while (Date.now() < privDeadline) {
    status = getOkxUserDataStreamStatus();
    if (status.connected && status.businessConnected) break;
    await new Promise((r) => setTimeout(r, 300));
  }
  console.log("OKX 私有 WS 状态:", JSON.stringify({
    connected: status.connected,
    businessConnected: status.businessConnected,
    testnet: status.testnet,
    lastError: status.lastError,
  }));
  stopOkxUserDataStream();
  assert.equal(status.connected, true, `OKX private WS 未在 12s 内完成鉴权: ${status.lastError || ""}`);
  assert.equal(status.businessConnected, true, `OKX business WS 未在 12s 内完成鉴权: ${status.lastError || ""}`);

  console.log("PASS okxWebSocketSmoke.test.ts: OKX 公共 WS + 双路私有 WS 冒烟全部通过！");
}

main().then(() => process.exit(0)).catch((err) => {
  console.error("OKX WebSocket 冒烟失败:", err);
  process.exit(1);
});
