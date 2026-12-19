/**
 * Gate.io 测试网 WebSocket 冒烟测试（公共行情 futures.tickers + 私有流认证订阅）
 * 不会下单。
 */
import assert from "node:assert/strict";

async function main() {
  process.setMaxListeners(50);
  if (process.env.EXCHANGE !== "gate" || process.env.GATE_USE_TESTNET !== "true") {
    throw new Error("Gate WebSocket 冒烟测试要求 EXCHANGE=gate 且 GATE_USE_TESTNET=true");
  }
  process.env.GATE_USE_WEBSOCKET = "true";
  const symbol = process.env.GATE_SMOKE_SYMBOL || "ETH";
  const contract = `${symbol}_USDT`;

  // 1. 公共 WS：futures.tickers
  const { getGateWebSocketClient, closeGateWebSocketClient } = await import("../../src/services/gateWebSocket");
  const ws = getGateWebSocketClient();
  let gotTicker: any = null;
  await ws.subscribeTicker(contract, (item) => {
    gotTicker = item;
  });
  const deadline = Date.now() + 12_000;
  while (Date.now() < deadline && !gotTicker) {
    gotTicker = ws.getCachedTicker(contract);
    if (!gotTicker) await new Promise((r) => setTimeout(r, 250));
  }
  console.log(`Gate 公共 WS ticker 收到: ${contract} last=${gotTicker?.last} mark=${gotTicker?.mark_price}`);
  assert(gotTicker && Number(gotTicker.last) > 0, "Gate 公共 WS ticker 必须在 12s 内收到");
  closeGateWebSocketClient();

  // 2. 私有 WS：gateUserDataStream 连接与鉴权订阅
  const { startGateUserDataStream, stopGateUserDataStream, getGateUserDataStreamStatus } = await import("../../src/services/gateUserDataStream");
  startGateUserDataStream();
  const privDeadline = Date.now() + 10_000;
  let status = getGateUserDataStreamStatus();
  while (Date.now() < privDeadline) {
    status = getGateUserDataStreamStatus();
    if (status.connected) break;
    await new Promise((r) => setTimeout(r, 300));
  }
  // 再等待 1.5s 观察鉴权订阅是否有 error 返回
  await new Promise((r) => setTimeout(r, 1500));
  status = getGateUserDataStreamStatus();
  console.log("Gate 私有 WS 状态:", JSON.stringify({
    connected: status.connected,
    testnet: status.testnet,
    lastError: status.lastError,
  }));
  stopGateUserDataStream();
  assert.equal(status.connected, true, `Gate 私有 WS 未连接: ${status.lastError || ""}`);
  assert.equal(status.lastError, null, `Gate 私有 WS 鉴权订阅报错: ${status.lastError}`);

  console.log("PASS gateWebSocketSmoke.test.ts: Gate.io 公共 WS + 私有 WS 冒烟全部通过！");
}

main().then(() => process.exit(0)).catch((err) => {
  console.error("Gate WebSocket 冒烟失败:", err);
  process.exit(1);
});
