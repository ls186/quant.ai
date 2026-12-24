import "./helpers/offlineTrading.mjs";
import assert from "node:assert/strict";
import { BinanceWebSocketClient } from "../../src/services/binanceWebSocket";

async function main() {
	const ws = new BinanceWebSocketClient();
	const sent: Array<{ ts: number; payload: { method: string; params: string[]; id: number } }> = [];
	const mockSocket = () => ({
		readyState: 1,
		send: (raw: string) => {
			const payload = JSON.parse(raw);
			sent.push({ ts: Date.now(), payload });
			// Simulate Binance control ack so activeStreams transitions cleanly in this rate-limit test.
			queueMicrotask(() => {
				(ws as any).handleMessage(JSON.stringify({ result: null, id: payload.id }));
			});
		},
		close: () => {},
	});
	Object.assign(ws, {
		isConnected: true,
		ws: mockSocket(),
	});

	// 1. Burst of 12 concurrent single-symbol subscribe() calls must coalesce into 1 SUBSCRIBE frame.
	const symbols = [
		"ACUUSDT", "BSBUSDT", "BTCUSDT", "ETHUSDT", "SOLUSDT", "XRPUSDT",
		"DOGEUSDT", "ADAUSDT", "BCHUSDT", "ZECUSDT", "HYPEUSDT", "BNBUSDT",
	];
	await Promise.all(symbols.map((sym) => ws.subscribe("ticker", sym, () => {})));
	assert.equal(sent.length, 1, `Expected 1 coalesced SUBSCRIBE frame, got ${sent.length}`);
	assert.equal(sent[0].payload.method, "SUBSCRIBE");
	assert.equal(sent[0].payload.params.length, 12);

	// 2. Duplicate subscribe() for an already active stream must not emit another frame.
	await ws.subscribe("ticker", "ACUUSDT", () => {});
	assert.equal(sent.length, 1, "Duplicate subscribe for active stream should be deduplicated");

	// 3. Concurrent subscribeBatch + subscribe across >20 new streams must pace frames >= 280ms apart.
	const batchItems = Array.from({ length: 25 }, (_, i) => ({
		channel: "ticker",
		symbol: `SYM${i}USDT`,
		callback: () => {},
	}));
	await Promise.all([
		ws.subscribeBatch(batchItems, { batchSize: 10, batchDelayMs: 300 }),
		ws.subscribe("kline_15m", "BTCUSDT", () => {}),
	]);
	assert(sent.length >= 4, `Expected >=4 frames total, got ${sent.length}`);
	for (let i = 1; i < sent.length; i++) {
		const gap = sent[i].ts - sent[i - 1].ts;
		assert(gap >= 250, `Outbound WS frames sent too fast (${gap}ms apart between frame ${i - 1} and ${i})`);
	}

	// 4. Disconnect clears activeStreams so reconnect can re-subscribe cleanly.
	ws.disconnect();
	Object.assign(ws, {
		isConnected: true,
		ws: mockSocket(),
	});
	const beforeCount = sent.length;
	await ws.subscribe("ticker", "ACUUSDT", () => {});
	assert.equal(sent.length, beforeCount + 1, "After disconnect, stream must re-subscribe cleanly");
	ws.disconnect();

	console.log("PASS Binance WebSocket subscribe coalescing & global frame pacing");
}

main().catch((err) => {
	console.error(err);
	process.exit(1);
});
