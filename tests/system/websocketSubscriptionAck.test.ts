import "./helpers/offlineTrading.mjs";
import "./helpers/websocketClock";
import { EventEmitter } from "node:events";
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import { BinanceWebSocketClient, type BinanceWebSocketOptions } from "../../src/services/binanceWebSocket";
import { OkxWebSocketClient, type OkxWebSocketOptions } from "../../src/services/okxWebSocket";
import { GateWebSocketClient, type GateWebSocketOptions } from "../../src/services/gateWebSocket";

async function advanceTimers(t: TestContext, ms: number, step = 20) {
  await setImmediate();
  for (let elapsed = 0; elapsed < ms; elapsed += step) {
    const delta = Math.min(step, ms - elapsed);
    t.mock.timers.tick(delta);
    await setImmediate();
  }
}

function createBinanceHarness(t: TestContext, options: BinanceWebSocketOptions = {}) {
  t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: 100_000 });
  const client = new BinanceWebSocketClient({
    ackTimeoutMs: 2000,
    ackRetryBaseMs: 1000,
    ackRetryMaxMs: 4000,
    minFrameIntervalMs: 300,
    coalesceWindowMs: 40,
    ...options,
  });
  const state = client as any;
  const frames: Array<{ id: number; method: string; params: string[]; time: number; socketIndex: number }> = [];
  const sockets: Array<EventEmitter & { readyState: number; close: () => void; ping: () => void; send: (raw: string) => void }> = [];

  state.createSocket = () => {
    const socketIndex = sockets.length;
    const socket = Object.assign(new EventEmitter(), {
      readyState: 1,
      close() {
        this.readyState = 3;
      },
      terminate() {
        this.readyState = 3;
      },
      ping() {},
      send(raw: string) {
        const frame = JSON.parse(raw);
        frames.push({ ...frame, time: Date.now(), socketIndex });
      },
    });
    sockets.push(socket);
    return socket;
  };

  t.after(() => client.disconnect());

  async function openConnection() {
    const p = client.connect();
    const socket = sockets[sockets.length - 1];
    socket.emit("open");
    await p;
    return socket;
  }

  return {
    client,
    state,
    frames,
    sockets,
    openConnection,
    advance: (ms: number, step = 20) => advanceTimers(t, ms, step),
  };
}

function createOkxHarness(t: TestContext, options: OkxWebSocketOptions = {}) {
  t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: 100_000 });
  const client = new OkxWebSocketClient({
    ackTimeoutMs: 2000,
    ackRetryBaseMs: 1000,
    ackRetryMaxMs: 4000,
    minFrameIntervalMs: 300,
    ...options,
  });
  const state = client as any;
  const frames: Array<{ id: string; op: string; args: Array<{ channel: string; instId?: string }>; time: number; socketIndex: number }> = [];
  const sockets: Array<EventEmitter & { readyState: number; close: () => void; terminate: () => void; send: (raw: string) => void }> = [];

  state.createSocket = () => {
    const socketIndex = sockets.length;
    const socket = Object.assign(new EventEmitter(), {
      readyState: 1,
      close() {
        this.readyState = 3;
      },
      terminate() {
        this.readyState = 3;
      },
      send(raw: string) {
        if (raw === "ping") return;
        const frame = JSON.parse(raw);
        frames.push({ ...frame, time: Date.now(), socketIndex });
      },
    });
    sockets.push(socket);
    return socket;
  };

  t.after(() => client.disconnect());

  async function openConnection() {
    const p = client.connect();
    const socket = sockets[sockets.length - 1];
    socket.emit("open");
    await p;
    return socket;
  }

  return {
    client,
    state,
    frames,
    sockets,
    openConnection,
    advance: (ms: number, step = 20) => advanceTimers(t, ms, step),
  };
}

function createGateHarness(t: TestContext, options: GateWebSocketOptions = {}) {
  t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: 100_000 });
  const client = new GateWebSocketClient(true, {
    ackTimeoutMs: 2000,
    ackRetryBaseMs: 1000,
    ackRetryMaxMs: 4000,
    minFrameIntervalMs: 300,
    ...options,
  });
  const state = client as any;
  const frames: Array<{ id: number; event: string; channel: string; payload: string[]; time: number; socketIndex: number }> = [];
  const sockets: Array<EventEmitter & { readyState: number; close: () => void; terminate: () => void; send: (raw: string) => void }> = [];

  state.createSocket = () => {
    const socketIndex = sockets.length;
    const socket = Object.assign(new EventEmitter(), {
      readyState: 1,
      close() {
        this.readyState = 3;
      },
      terminate() {
        this.readyState = 3;
      },
      send(raw: string) {
        const frame = JSON.parse(raw);
        if (frame.channel === "futures.ping") return;
        frames.push({ ...frame, time: Date.now(), socketIndex });
      },
    });
    sockets.push(socket);
    return socket;
  };

  t.after(() => client.disconnect());

  async function openConnection() {
    const p = client.connect();
    const socket = sockets[sockets.length - 1];
    socket.emit("open");
    await p;
    return socket;
  }

  return {
    client,
    state,
    frames,
    sockets,
    openConnection,
    advance: (ms: number, step = 20) => advanceTimers(t, ms, step),
  };
}

// ======================= BINANCE TESTS =======================

test("Binance: send does not mark active; error receipt stays inactive and retries with bounded backoff", async (t) => {
  const { client, frames, openConnection, advance } = createBinanceHarness(t);
  const socket = await openConnection();

  await client.subscribeBatch([{ channel: "ticker", symbol: "BTCUSDT", callback: () => {} }]);
  assert.equal(frames.length, 1);
  assert.deepEqual(client.getSubscriptionState().desired, ["btcusdt@ticker"]);
  assert.deepEqual(client.getSubscriptionState().active, [], "Must NOT be active before ack");
  assert.equal(client.getSubscriptionState().inFlight.length, 1);

  // Reject with { id, error: { code, msg } }
  socket.emit("message", JSON.stringify({ id: frames[0].id, error: { code: -1021, msg: "Invalid request" } }));
  assert.deepEqual(client.getSubscriptionState().active, [], "Must NOT be active after error receipt");
  assert.equal(client.getSubscriptionState().inFlight.length, 0);
  assert.equal(client.getSubscriptionState().retrying.length, 1);

  // Before 1000ms backoff elapses, no retry frame should be sent
  await advance(900);
  assert.equal(frames.length, 1);

  // At 1000ms backoff, retry SUBSCRIBE is sent
  await advance(120);
  assert.equal(frames.length, 2);
  assert.equal(frames[1].method, "SUBSCRIBE");
  assert.deepEqual(frames[1].params, ["btcusdt@ticker"]);

  // Reject again using alternate Binance error payload { id, code, msg } -> backoff doubles to 2000ms
  socket.emit("message", JSON.stringify({ id: frames[1].id, code: 2, msg: "Invalid request" }));
  assert.deepEqual(client.getSubscriptionState().active, []);
  await advance(1900);
  assert.equal(frames.length, 2);
  await advance(120);
  assert.equal(frames.length, 3);

  // Confirm third attempt -> promotes to active and clears retry state
  socket.emit("message", JSON.stringify({ result: null, id: frames[2].id }));
  assert.deepEqual(client.getSubscriptionState().active, ["btcusdt@ticker"]);
  assert.equal(client.getSubscriptionState().inFlight.length, 0);
  assert.equal(client.getSubscriptionState().retrying.length, 0);
});

test("Binance: ack timeout clears in-flight, does not mark active, ignores late ack, and retries with bounded backoff cap", async (t) => {
  const { client, frames, openConnection, advance } = createBinanceHarness(t, {
    ackTimeoutMs: 1500,
    ackRetryBaseMs: 1000,
    ackRetryMaxMs: 4000,
  });
  const socket = await openConnection();

  await client.subscribeBatch([{ channel: "ticker", symbol: "ETHUSDT", callback: () => {} }]);
  assert.equal(frames.length, 1);
  const firstId = frames[0].id;

  // Let first request time out at 1500ms
  await advance(1520);
  assert.deepEqual(client.getSubscriptionState().active, []);
  assert.equal(client.getSubscriptionState().inFlight.length, 0);

  // Late ack for timed-out id must be ignored idempotently
  socket.emit("message", JSON.stringify({ result: null, id: firstId }));
  assert.deepEqual(client.getSubscriptionState().active, []);

  // Verify bounded exponential backoff: 1000 -> 2000 -> 4000 -> 4000 (capped)
  const observedRetryGaps: number[] = [];
  const expectedDelays = [1000, 2000, 4000, 4000];
  for (const expected of expectedDelays) {
    const prevCount = frames.length;
    const failureTs = Date.now();
    await advance(expected - 60);
    assert.equal(frames.length, prevCount, `Should not retry before ${expected}ms`);
    await advance(100);
    assert.equal(frames.length, prevCount + 1, `Should retry at ${expected}ms`);
    observedRetryGaps.push(frames[frames.length - 1].time - failureTs);
    // Reject immediately to test next backoff tier
    socket.emit("message", JSON.stringify({ id: frames[frames.length - 1].id, error: { code: -1, msg: "busy" } }));
  }

  for (let i = 0; i < expectedDelays.length; i++) {
    assert(
      observedRetryGaps[i] >= expectedDelays[i] - 40 && observedRetryGaps[i] <= expectedDelays[i] + 100,
      `Expected backoff ~${expectedDelays[i]}ms, got ${observedRetryGaps[i]}ms (${JSON.stringify(observedRetryGaps)})`,
    );
  }
});

test("Binance: out-of-order and duplicate receipts are matched strictly by id and handled idempotently", async (t) => {
  const { client, frames, openConnection, advance } = createBinanceHarness(t);
  const socket = await openConnection();

  const p1 = client.subscribeBatch([{ channel: "ticker", symbol: "BTCUSDT", callback: () => {} }]);
  const p2 = client.subscribeBatch([{ channel: "ticker", symbol: "ETHUSDT", callback: () => {} }]);
  await advance(400);
  await Promise.all([p1, p2]);
  assert.equal(frames.length, 2);
  const [req1, req2] = frames;

  // Out-of-order: req2 acks before req1
  socket.emit("message", JSON.stringify({ result: null, id: req2.id }));
  assert.deepEqual(client.getSubscriptionState().active, ["ethusdt@ticker"]);
  assert.equal(client.getSubscriptionState().inFlight.length, 1);

  // Duplicate ack and duplicate error for already-confirmed req2 must be idempotent no-ops
  socket.emit("message", JSON.stringify({ result: null, id: req2.id }));
  socket.emit("message", JSON.stringify({ id: req2.id, error: { code: -1, msg: "duplicate error" } }));
  assert.deepEqual(client.getSubscriptionState().active, ["ethusdt@ticker"]);
  assert.equal(client.getSubscriptionState().retrying.length, 0);

  // Now req1 fails with error
  socket.emit("message", JSON.stringify({ id: req1.id, error: { code: -2, msg: "rejected" } }));
  assert.deepEqual(client.getSubscriptionState().active, ["ethusdt@ticker"]);
  assert.equal(client.getSubscriptionState().retrying.length, 1);
  assert.equal(client.getSubscriptionState().retrying[0].attempts, 1);

  // Duplicate error and late success for req1 must NOT double-increment backoff or mark active
  socket.emit("message", JSON.stringify({ id: req1.id, error: { code: -2, msg: "rejected again" } }));
  socket.emit("message", JSON.stringify({ result: null, id: req1.id }));
  assert.deepEqual(client.getSubscriptionState().active, ["ethusdt@ticker"]);
  assert.equal(client.getSubscriptionState().retrying[0].attempts, 1);
});

test("Binance: stale connection late ack/error/timeout after reconnect cannot pollute new generation", async (t) => {
  const { client, state, frames, openConnection, advance } = createBinanceHarness(t, { ackTimeoutMs: 1000 });
  const sock1 = await openConnection();
  const gen1 = client.getSubscriptionState().generation;

  await client.subscribeBatch([{ channel: "ticker", symbol: "SOLUSDT", callback: () => {} }]);
  assert.equal(frames.length, 1);
  const gen1ReqId = frames[0].id;

  // Close old socket and reconnect on a new generation
  sock1.emit("close", 1006, Buffer.from("network reset"));
  const sock2 = await openConnection();
  await advance(400);
  const gen2 = client.getSubscriptionState().generation;
  assert.notEqual(gen2, gen1);
  assert.equal(frames.length, 2);
  assert.equal(frames[1].socketIndex, 1);
  const gen2ReqId = frames[1].id;

  // Late ack/error on old socket (even with new id!) and stale generation handleMessage must be ignored
  sock1.emit("message", JSON.stringify({ result: null, id: gen1ReqId }));
  sock1.emit("message", JSON.stringify({ id: gen2ReqId, error: { code: -9, msg: "stale error" } }));
  state.handleMessage(JSON.stringify({ result: null, id: gen2ReqId }), gen1);
  assert.deepEqual(client.getSubscriptionState().active, []);
  assert.equal(client.getSubscriptionState().inFlight.length, 1);
  assert.equal(client.getSubscriptionState().inFlight[0].id, gen2ReqId);

  // Advance partway so gen1's original timeout window passes, then confirm gen2 on sock2
  sock2.emit("message", JSON.stringify({ result: null, id: gen2ReqId }));
  assert.deepEqual(client.getSubscriptionState().active, ["solusdt@ticker"]);
  await advance(1500);
  assert.deepEqual(client.getSubscriptionState().active, ["solusdt@ticker"]);
  assert.equal(frames.length, 2, "Stale generation must not schedule retries on new connection");
});

test("Binance: rapid subscribe->unsubscribe and unsubscribe->resubscribe converge strictly to latest desired state", async (t) => {
  const { client, frames, openConnection, advance } = createBinanceHarness(t);
  const socket = await openConnection();

  // Part A: subscribe(A) in-flight -> immediate unsubscribe(A) -> out-of-order late SUBSCRIBE ack must NOT mark active
  await client.subscribeBatch([{ channel: "ticker", symbol: "AAAUSDT", callback: () => {} }]);
  assert.equal(frames.length, 1);
  const sub1Id = frames[0].id;

  const unsub1 = client.unsubscribe("ticker", "AAAUSDT");
  await advance(350);
  await unsub1;
  assert.equal(frames.length, 2);
  assert.equal(frames[1].method, "UNSUBSCRIBE");
  const unsub1Id = frames[1].id;

  // UNSUBSCRIBE acks first, then stale SUBSCRIBE ack arrives late
  socket.emit("message", JSON.stringify({ result: null, id: unsub1Id }));
  socket.emit("message", JSON.stringify({ result: null, id: sub1Id }));
  assert.deepEqual(client.getSubscriptionState().desired, []);
  assert.deepEqual(client.getSubscriptionState().active, [], "Stale SUBSCRIBE ack must not resurrect unsubscribed stream");

  // Part B: B is active -> rapid unsubscribe(B) in-flight -> immediate resubscribe(B) -> late UNSUBSCRIBE ack/error must NOT clear B
  await advance(350);
  await client.subscribeBatch([{ channel: "ticker", symbol: "BBBUSDT", callback: () => {} }]);
  const subB1 = frames[frames.length - 1];
  socket.emit("message", JSON.stringify({ result: null, id: subB1.id }));
  assert.deepEqual(client.getSubscriptionState().active, ["bbbusdt@ticker"]);

  await advance(350);
  await client.unsubscribe("ticker", "BBBUSDT");
  const unsubB = frames[frames.length - 1];
  assert.equal(unsubB.method, "UNSUBSCRIBE");
  assert.deepEqual(client.getSubscriptionState().active, []);

  // Immediately resubscribe while UNSUBSCRIBE is still in-flight
  const resubP = client.subscribeBatch([{ channel: "ticker", symbol: "BBBUSDT", callback: () => {} }]);
  await advance(350);
  await resubP;
  const subB2 = frames[frames.length - 1];
  assert.equal(subB2.method, "SUBSCRIBE");

  // New SUBSCRIBE acks first, then old UNSUBSCRIBE ack arrives late
  socket.emit("message", JSON.stringify({ result: null, id: subB2.id }));
  assert.deepEqual(client.getSubscriptionState().active, ["bbbusdt@ticker"]);
  socket.emit("message", JSON.stringify({ result: null, id: unsubB.id }));
  assert.deepEqual(client.getSubscriptionState().active, ["bbbusdt@ticker"], "Stale UNSUBSCRIBE ack must not clear resubscribed stream");
});

test("Binance: callback-free markPrice follows full three-state ack, reject backoff retry, and unsubscribe convergence", async (t) => {
  const { client, frames, openConnection, advance } = createBinanceHarness(t);
  const socket = await openConnection();

  // Standalone callback-free markPrice subscribe
  const subMark = client.subscribe("markPrice", "BTCUSDT");
  await advance(60);
  await subMark;
  assert.equal(frames.length, 1);
  assert.deepEqual(frames[0].params, ["btcusdt@markPrice@1s"]);
  assert.deepEqual(client.getSubscriptionState().desired, ["btcusdt@markPrice@1s"]);
  assert.deepEqual(client.getSubscriptionState().active, []);

  // Reject -> must remain inactive and retry after backoff
  socket.emit("message", JSON.stringify({ id: frames[0].id, error: { code: -100, msg: "markPrice rejected" } }));
  assert.deepEqual(client.getSubscriptionState().active, []);
  await advance(1050);
  assert.equal(frames.length, 2);
  assert.deepEqual(frames[1].params, ["btcusdt@markPrice@1s"]);

  // Ack retry -> becomes active
  socket.emit("message", JSON.stringify({ result: null, id: frames[1].id }));
  assert.deepEqual(client.getSubscriptionState().active, ["btcusdt@markPrice@1s"]);

  // Paired callback-free markPrice inside subscribeBatch also awaits ack
  await advance(350);
  await client.subscribeBatch([
    { channel: "ticker", symbol: "ETHUSDT", callback: () => {} },
    { channel: "markPrice", symbol: "ETHUSDT" },
  ]);
  const pairedFrame = frames[frames.length - 1];
  assert.deepEqual(pairedFrame.params.sort(), ["ethusdt@markPrice@1s", "ethusdt@ticker"]);
  assert.deepEqual(client.getSubscriptionState().active, ["btcusdt@markPrice@1s"]);
  socket.emit("message", JSON.stringify({ result: null, id: pairedFrame.id }));
  assert.deepEqual(client.getSubscriptionState().active, ["btcusdt@markPrice@1s", "ethusdt@markPrice@1s", "ethusdt@ticker"]);

  // Unsubscribe standalone markPrice converges cleanly
  await advance(350);
  await client.unsubscribe("markPrice", "BTCUSDT");
  const unsubFrame = frames[frames.length - 1];
  assert.equal(unsubFrame.method, "UNSUBSCRIBE");
  assert.deepEqual(unsubFrame.params, ["btcusdt@markPrice@1s"]);
  socket.emit("message", JSON.stringify({ result: null, id: unsubFrame.id }));
  assert.deepEqual(client.getSubscriptionState().active, ["ethusdt@markPrice@1s", "ethusdt@ticker"]);
});

test("Binance: backoff retries share the global outbound rate limiter with normal subscriptions", async (t) => {
  const { client, frames, openConnection, advance } = createBinanceHarness(t, {
    ackRetryBaseMs: 500,
    minFrameIntervalMs: 300,
  });
  const socket = await openConnection();

  await client.subscribeBatch([{ channel: "ticker", symbol: "BTCUSDT", callback: () => {} }]);
  socket.emit("message", JSON.stringify({ id: frames[0].id, error: { code: -1, msg: "fail" } }));

  // Advance to right before retry fires and issue concurrent new subscriptions
  await advance(480);
  const concurrent = client.subscribeBatch([
    { channel: "ticker", symbol: "ETHUSDT", callback: () => {} },
    { channel: "ticker", symbol: "SOLUSDT", callback: () => {} },
  ]);
  await advance(800);
  await concurrent;

  assert(frames.length >= 3, `Expected initial + concurrent + retry frames, got ${frames.length}`);
  for (let i = 1; i < frames.length; i++) {
    const gap = frames[i].time - frames[i - 1].time;
    assert(gap >= 300, `Shared rate limiter violated between frame ${i - 1} and ${i}: gap=${gap}ms`);
  }
});

// ======================= OKX TESTS =======================

test("OKX: three-state ack, error reject + bounded backoff, partial batch ack, timeout, reconnect isolation, rapid toggle", async (t) => {
  const { client, frames, openConnection, advance } = createOkxHarness(t);
  const sock1 = await openConnection();

  // 1. Batch subscribe 2 channels: neither active before ack
  await client.subscribeBatch([
    { channel: "tickers", instId: "BTC-USDT-SWAP" },
    { channel: "mark-price", instId: "BTC-USDT-SWAP" },
  ]);
  assert.equal(frames.length, 1);
  assert.deepEqual(client.getSubscriptionState().active, []);

  // Partial ack: tickers succeeds, mark-price errors -> only tickers active, mark-price enters backoff retry
  sock1.emit("message", JSON.stringify({
    id: frames[0].id,
    event: "subscribe",
    arg: { channel: "tickers", instId: "BTC-USDT-SWAP" },
  }));
  sock1.emit("message", JSON.stringify({
    id: frames[0].id,
    event: "error",
    code: "60012",
    msg: "temporary error",
    arg: { channel: "mark-price", instId: "BTC-USDT-SWAP" },
  }));
  assert.deepEqual(client.getSubscriptionState().active, ["tickers:BTC-USDT-SWAP"]);

  // Duplicate error must be idempotent
  sock1.emit("message", JSON.stringify({
    id: frames[0].id,
    event: "error",
    code: "60012",
    msg: "duplicate",
    arg: { channel: "mark-price", instId: "BTC-USDT-SWAP" },
  }));
  assert.equal(client.getSubscriptionState().retrying[0].attempts, 1);

  // Backoff retry at 1000ms for mark-price only
  await advance(1050);
  assert.equal(frames.length, 2);
  assert.deepEqual(frames[1].args, [{ channel: "mark-price", instId: "BTC-USDT-SWAP" }]);
  sock1.emit("message", JSON.stringify({
    id: frames[1].id,
    event: "subscribe",
    arg: { channel: "mark-price", instId: "BTC-USDT-SWAP" },
  }));
  assert.deepEqual(client.getSubscriptionState().active, ["mark-price:BTC-USDT-SWAP", "tickers:BTC-USDT-SWAP"]);

  // 2. Rapid unsubscribe -> resubscribe while unsubscribe is in-flight
  await advance(350);
  await client.unsubscribe("tickers", "BTC-USDT-SWAP");
  const unsubFrame = frames[frames.length - 1];
  assert.equal(unsubFrame.op, "unsubscribe");
  assert.deepEqual(client.getSubscriptionState().active, ["mark-price:BTC-USDT-SWAP"]);

  const resubP = client.subscribe("tickers", "BTC-USDT-SWAP");
  await advance(350);
  await resubP;
  const resubFrame = frames[frames.length - 1];
  assert.equal(resubFrame.op, "subscribe");

  // Resubscribe acks first, then stale unsubscribe ack arrives late -> must stay active
  sock1.emit("message", JSON.stringify({ id: resubFrame.id, event: "subscribe", arg: { channel: "tickers", instId: "BTC-USDT-SWAP" } }));
  sock1.emit("message", JSON.stringify({ id: unsubFrame.id, event: "unsubscribe", arg: { channel: "tickers", instId: "BTC-USDT-SWAP" } }));
  assert.deepEqual(client.getSubscriptionState().active, ["mark-price:BTC-USDT-SWAP", "tickers:BTC-USDT-SWAP"]);

  // 3. Reconnect generation isolation + timeout retry on new connection
  sock1.emit("close");
  const sock2 = await openConnection();
  await advance(400);
  const reconnectFrame = frames[frames.length - 1];
  assert.equal(reconnectFrame.socketIndex, 1);
  assert.deepEqual(client.getSubscriptionState().active, []);

  // Old socket late ack/error must be ignored
  sock1.emit("message", JSON.stringify({ id: reconnectFrame.id, event: "subscribe", arg: { channel: "tickers", instId: "BTC-USDT-SWAP" } }));
  sock1.emit("message", JSON.stringify({ id: reconnectFrame.id, event: "error", code: "60012", msg: "stale" }));
  assert.deepEqual(client.getSubscriptionState().active, []);

  // Let reconnect request time out (2000ms) -> retries after 1000ms backoff
  const beforeTimeout = frames.length;
  await advance(2050);
  assert.equal(frames.length, beforeTimeout);
  await advance(1050);
  assert.equal(frames.length, beforeTimeout + 1);
  const retryFrame = frames[frames.length - 1];
  for (const arg of retryFrame.args) {
    sock2.emit("message", JSON.stringify({ id: retryFrame.id, event: "subscribe", arg }));
  }
  assert.deepEqual(client.getSubscriptionState().active, ["mark-price:BTC-USDT-SWAP", "tickers:BTC-USDT-SWAP"]);

  // Shared pacing check across all frames
  for (let i = 1; i < frames.length; i++) {
    if (frames[i].socketIndex !== frames[i - 1].socketIndex) continue;
    assert(frames[i].time - frames[i - 1].time >= 300, `OKX pacing violated at frame ${i}`);
  }
});

// ======================= GATE TESTS =======================

test("Gate: three-state ack, error reject + bounded backoff, timeout, duplicate/out-of-order, reconnect isolation, rapid toggle", async (t) => {
  const { client, frames, openConnection, advance } = createGateHarness(t);
  const sock1 = await openConnection();

  // 1. Subscribe does not mark active before ack
  await client.subscribeTicker("BTC_USDT");
  assert.equal(frames.length, 1);
  assert.deepEqual(client.getSubscriptionState().active, []);

  // Error receipt stays inactive and schedules bounded backoff retry
  sock1.emit("message", JSON.stringify({
    id: frames[0].id,
    channel: "futures.tickers",
    event: "subscribe",
    error: { code: 2, message: "invalid request" },
    result: null,
  }));
  assert.deepEqual(client.getSubscriptionState().active, []);
  await advance(900);
  assert.equal(frames.length, 1);
  await advance(150);
  assert.equal(frames.length, 2);

  // Confirm retry + duplicate ack/error idempotency
  sock1.emit("message", JSON.stringify({
    id: frames[1].id,
    channel: "futures.tickers",
    event: "subscribe",
    error: null,
    result: { status: "success" },
  }));
  sock1.emit("message", JSON.stringify({
    id: frames[1].id,
    channel: "futures.tickers",
    event: "subscribe",
    error: { code: 2, message: "dup error" },
    result: null,
  }));
  assert.deepEqual(client.getSubscriptionState().active, ["futures.tickers:BTC_USDT"]);

  // 2. Rapid unsubscribe -> resubscribe convergence with out-of-order acks
  await advance(350);
  client.unsubscribeTicker("BTC_USDT");
  await advance(40);
  const unsubFrame = frames[frames.length - 1];
  assert.equal(unsubFrame.event, "unsubscribe");
  assert.deepEqual(client.getSubscriptionState().active, []);

  const resubP = client.subscribeTicker("BTC_USDT");
  await advance(350);
  await resubP;
  const resubFrame = frames[frames.length - 1];
  assert.equal(resubFrame.event, "subscribe");

  sock1.emit("message", JSON.stringify({
    id: resubFrame.id,
    channel: "futures.tickers",
    event: "subscribe",
    error: null,
    result: { status: "success" },
  }));
  sock1.emit("message", JSON.stringify({
    id: unsubFrame.id,
    channel: "futures.tickers",
    event: "unsubscribe",
    error: null,
    result: { status: "success" },
  }));
  assert.deepEqual(client.getSubscriptionState().active, ["futures.tickers:BTC_USDT"]);

  // 3. Reconnect generation isolation + timeout retry
  sock1.emit("close");
  const sock2 = await openConnection();
  await advance(400);
  const reconnectFrame = frames[frames.length - 1];
  assert.equal(reconnectFrame.socketIndex, 1);
  assert.deepEqual(client.getSubscriptionState().active, []);

  // Old socket late ack/error ignored
  sock1.emit("message", JSON.stringify({
    id: reconnectFrame.id,
    channel: "futures.tickers",
    event: "subscribe",
    error: null,
    result: { status: "success" },
  }));
  assert.deepEqual(client.getSubscriptionState().active, []);

  // Timeout at 2000ms -> retries at +1000ms
  const beforeTimeout = frames.length;
  await advance(2050);
  assert.equal(frames.length, beforeTimeout);
  await advance(1050);
  assert.equal(frames.length, beforeTimeout + 1);
  const retryFrame = frames[frames.length - 1];
  sock2.emit("message", JSON.stringify({
    id: retryFrame.id,
    channel: "futures.tickers",
    event: "subscribe",
    error: null,
    result: { status: "success" },
  }));
  assert.deepEqual(client.getSubscriptionState().active, ["futures.tickers:BTC_USDT"]);

  // Shared pacing check across all frames
  for (let i = 1; i < frames.length; i++) {
    if (frames[i].socketIndex !== frames[i - 1].socketIndex) continue;
    assert(frames[i].time - frames[i - 1].time >= 300, `Gate pacing violated at frame ${i}`);
  }
});

// ======================= R1 HARDENING REGRESSIONS =======================

test("Binance: 5s timeout -> +100ms cancel -> +400ms late ack (and no-late-ack) cleans up via paced UNSUBSCRIBE", async (t) => {
  const { client, frames, openConnection, advance } = createBinanceHarness(t, {
    ackTimeoutMs: 5000,
    ackRetryBaseMs: 1000,
    ackRetryMaxMs: 30_000,
    minFrameIntervalMs: 300,
  });
  const sock = await openConnection();

  // Case 1: t=0 subscribe -> t=5000 timeout -> t=5100 cancel -> t=5500 late ack -> observe to t=8000
  await client.subscribeBatch([{ channel: "ticker", symbol: "BTCUSDT", callback: () => {} }]);
  const req1Id = frames[0].id;
  await advance(5000);
  assert.deepEqual(client.getSubscriptionState().active, []);
  assert.deepEqual(client.getSubscriptionState().uncertain, ["btcusdt@ticker"], "Timeout must retain uncertain state");

  await advance(100);
  await client.unsubscribe("ticker", "BTCUSDT");
  const unsub1 = frames.find(f => f.method === "UNSUBSCRIBE" && f.params.includes("btcusdt@ticker"));
  assert.ok(unsub1, "Cancelling after timeout must emit paced UNSUBSCRIBE");
  assert.deepEqual(client.getSubscriptionState().uncertain, []);

  // t=5500 late success for timed-out id=1 while UNSUBSCRIBE id=2 is in-flight must NOT resurrect active or duplicate UNSUBSCRIBE
  await advance(400);
  sock.emit("message", JSON.stringify({ id: req1Id, result: null }));
  assert.deepEqual(client.getSubscriptionState().active, []);
  assert.equal(frames.filter(f => f.method === "UNSUBSCRIBE").length, 1);

  // Confirm UNSUBSCRIBE -> clean idle state through t=8000
  sock.emit("message", JSON.stringify({ id: unsub1.id, result: null }));
  await advance(2500);
  assert.deepEqual(client.getSubscriptionState().desired, []);
  assert.deepEqual(client.getSubscriptionState().active, []);
  assert.deepEqual(client.getSubscriptionState().uncertain, []);
  assert.equal(client.getSubscriptionState().inFlight.length, 0);

  // Case 2: timeout -> cancel WITHOUT any late ack still emits paced UNSUBSCRIBE (respecting 300ms limiter)
  await advance(350);
  await client.subscribeBatch([{ channel: "ticker", symbol: "ETHUSDT", callback: () => {} }]);
  await advance(5000);
  assert.deepEqual(client.getSubscriptionState().uncertain, ["ethusdt@ticker"]);
  // Send another unrelated subscribe right before cancel to verify UNSUBSCRIBE obeys shared rate limiter
  const otherSub = client.subscribeBatch([{ channel: "ticker", symbol: "SOLUSDT", callback: () => {} }]);
  await advance(100);
  const cancelEth = client.unsubscribe("ticker", "ETHUSDT");
  await advance(400);
  await Promise.all([otherSub, cancelEth]);
  const ethUnsubs = frames.filter(f => f.method === "UNSUBSCRIBE" && f.params.includes("ethusdt@ticker"));
  assert.equal(ethUnsubs.length, 1, "Timeout + cancel without late ack must still emit UNSUBSCRIBE");
  for (let i = 1; i < frames.length; i++) {
    assert(frames[i].time - frames[i - 1].time >= 300, `Shared pacing violated at frame ${i}`);
  }
});

test("Binance: timeout retry convergence when peer already applied first subscribe + generation reset clears uncertain", async (t) => {
  const { client, frames, openConnection, advance } = createBinanceHarness(t, {
    ackTimeoutMs: 5000,
    ackRetryBaseMs: 1000,
    ackRetryMaxMs: 30_000,
    minFrameIntervalMs: 300,
  });
  const sock1 = await openConnection();

  // Peer applied req1 silently; ack arrives late at t=5400 while stream is still desired -> retry at t=6000 converges to active
  await client.subscribeBatch([{ channel: "ticker", symbol: "BTCUSDT", callback: () => {} }]);
  const req1Id = frames[0].id;
  await advance(5000);
  assert.deepEqual(client.getSubscriptionState().uncertain, ["btcusdt@ticker"]);
  await advance(400);
  sock1.emit("message", JSON.stringify({ id: req1Id, result: null }));
  assert.equal(frames.filter(f => f.method === "UNSUBSCRIBE").length, 0, "Still-desired stream must not be unsubscribed");
  await advance(700); // t=6100 backoff retry fires
  const retryFrame = frames[frames.length - 1];
  assert.equal(retryFrame.method, "SUBSCRIBE");
  sock1.emit("message", JSON.stringify({ id: retryFrame.id, result: null }));
  assert.deepEqual(client.getSubscriptionState().active, ["btcusdt@ticker"]);
  assert.deepEqual(client.getSubscriptionState().uncertain, []);
  assert.deepEqual(client.getSubscriptionState().retrying, []);

  // Reconnect clears old generation's uncertain state and drops stale late acks without spurious UNSUBSCRIBE on new connection
  await advance(350);
  await client.subscribeBatch([{ channel: "ticker", symbol: "ETHUSDT", callback: () => {} }]);
  const oldEthReqId = frames[frames.length - 1].id;
  await advance(5000);
  assert.deepEqual(client.getSubscriptionState().uncertain, ["ethusdt@ticker"]);

  sock1.emit("close", 1006, Buffer.from("drop"));
  assert.deepEqual(client.getSubscriptionState().uncertain, [], "Disconnect must clear old-generation uncertain state");
  await client.unsubscribe("ticker", "ETHUSDT");
  const sock2 = await openConnection();
  await advance(500);
  // Stale late ack on old socket must be dropped and must NOT emit UNSUBSCRIBE on gen2
  sock1.emit("message", JSON.stringify({ id: oldEthReqId, result: null }));
  await advance(400);
  const gen2Unsubs = frames.filter(f => f.socketIndex === 1 && f.method === "UNSUBSCRIBE");
  assert.equal(gen2Unsubs.length, 0, "New generation must not emit spurious UNSUBSCRIBE for old-gen uncertain stream");
  assert.ok(sock2);
});

test("Binance: protocol receipt validation rejects non-null result, missing result, and malformed payloads", async (t) => {
  const { client, frames, openConnection, advance } = createBinanceHarness(t, {
    ackTimeoutMs: 5000,
    ackRetryBaseMs: 500,
  });
  const sock = await openConnection();

  for (const badPayload of [
    (id: number) => ({ id }),
    (id: number) => ({ id, result: {} }),
    (id: number) => ({ id, result: [] }),
    (id: number) => ({ id, result: "ok" }),
    (id: number) => ({ id, result: null, msg: "error-hint" }),
  ]) {
    await advance(600);
    await client.subscribeBatch([{ channel: "ticker", symbol: "BTCUSDT", callback: () => {} }]);
    const req = frames[frames.length - 1];
    sock.emit("message", JSON.stringify(badPayload(req.id)));
    assert.deepEqual(client.getSubscriptionState().active, [], `Malformed payload must not confirm: ${JSON.stringify(badPayload(req.id))}`);
    await client.unsubscribe("ticker", "BTCUSDT");
    await advance(400);
  }

  // Legitimate { id, result: null } confirms cleanly
  await advance(600);
  await client.subscribeBatch([{ channel: "ticker", symbol: "BTCUSDT", callback: () => {} }]);
  const validReq = frames[frames.length - 1];
  sock.emit("message", JSON.stringify({ id: validReq.id, result: null }));
  assert.deepEqual(client.getSubscriptionState().active, ["btcusdt@ticker"]);
});

test("OKX: 5s timeout -> +100ms cancel -> +400ms late ack (and no-late-ack), retry convergence, generation reset", async (t) => {
  const { client, frames, openConnection, advance } = createOkxHarness(t, {
    ackTimeoutMs: 5000,
    ackRetryBaseMs: 1000,
    ackRetryMaxMs: 30_000,
    minFrameIntervalMs: 300,
  });
  const sock1 = await openConnection();

  // Case 1: t=0 subscribe -> t=5000 timeout -> t=5100 cancel -> t=5500 late ack -> t=8000
  await client.subscribe("tickers", "BTC-USDT-SWAP");
  const req1Id = frames[0].id;
  await advance(5000);
  assert.deepEqual(client.getSubscriptionState().uncertain, ["tickers:BTC-USDT-SWAP"]);

  await advance(100);
  await client.unsubscribe("tickers", "BTC-USDT-SWAP");
  const unsub1 = frames.find(f => f.op === "unsubscribe");
  assert.ok(unsub1, "OKX cancel after timeout must emit paced unsubscribe");

  await advance(400);
  sock1.emit("message", JSON.stringify({ id: req1Id, event: "subscribe", arg: { channel: "tickers", instId: "BTC-USDT-SWAP" } }));
  assert.deepEqual(client.getSubscriptionState().active, []);
  sock1.emit("message", JSON.stringify({ id: unsub1.id, event: "unsubscribe", arg: { channel: "tickers", instId: "BTC-USDT-SWAP" } }));
  await advance(2500);
  assert.deepEqual(client.getSubscriptionState().active, []);
  assert.deepEqual(client.getSubscriptionState().uncertain, []);

  // Case 2: timeout while still desired -> peer applied first subscribe -> retry converges to active
  await advance(350);
  await client.subscribe("tickers", "ETH-USDT-SWAP");
  const ethReq1 = frames[frames.length - 1].id;
  await advance(5000);
  await advance(400);
  sock1.emit("message", JSON.stringify({ id: ethReq1, event: "subscribe", arg: { channel: "tickers", instId: "ETH-USDT-SWAP" } }));
  await advance(700);
  const ethRetry = frames[frames.length - 1];
  assert.equal(ethRetry.op, "subscribe");
  sock1.emit("message", JSON.stringify({ id: ethRetry.id, event: "subscribe", arg: { channel: "tickers", instId: "ETH-USDT-SWAP" } }));
  assert.deepEqual(client.getSubscriptionState().active, ["tickers:ETH-USDT-SWAP"]);
  assert.deepEqual(client.getSubscriptionState().uncertain, []);

  // Case 3: disconnect resets uncertain & drops stale late acks without spurious unsubscribe on gen2
  await advance(350);
  await client.subscribe("tickers", "SOL-USDT-SWAP");
  const solReq1 = frames[frames.length - 1].id;
  await advance(5000);
  assert.deepEqual(client.getSubscriptionState().uncertain, ["tickers:SOL-USDT-SWAP"]);

  sock1.emit("close");
  assert.deepEqual(client.getSubscriptionState().uncertain, []);
  await client.unsubscribe("tickers", "SOL-USDT-SWAP");
  await openConnection();
  await advance(500);
  sock1.emit("message", JSON.stringify({ id: solReq1, event: "subscribe", arg: { channel: "tickers", instId: "SOL-USDT-SWAP" } }));
  await advance(400);
  assert.equal(frames.filter(f => f.socketIndex === 1 && f.op === "unsubscribe").length, 0);
});

test("OKX: protocol validation rejects reverse op, missing arg on multi-target, and mismatched arg; accepts valid v5 per-arg acks", async (t) => {
  const { client, frames, openConnection, advance } = createOkxHarness(t, {
    ackTimeoutMs: 5000,
    minFrameIntervalMs: 300,
  });
  const sock = await openConnection();

  // 1. Reverse op: unsubscribe event answering subscribe request must be rejected and NOT consume in-flight
  await client.subscribe("tickers", "BTC-USDT-SWAP");
  const btcSubId = frames[0].id;
  sock.emit("message", JSON.stringify({ id: btcSubId, event: "unsubscribe", arg: { channel: "tickers", instId: "BTC-USDT-SWAP" } }));
  assert.deepEqual(client.getSubscriptionState().active, [], "Reverse unsubscribe event must not confirm subscribe");
  assert.equal(client.getSubscriptionState().inFlight.length, 1, "Invalid reverse event must not consume in-flight request");

  // Valid subscribe ack still confirms BTC cleanly
  sock.emit("message", JSON.stringify({ id: btcSubId, event: "subscribe", arg: { channel: "tickers", instId: "BTC-USDT-SWAP" } }));
  assert.deepEqual(client.getSubscriptionState().active, ["tickers:BTC-USDT-SWAP"]);

  // Reverse op the other direction: subscribe event answering unsubscribe request must be rejected
  await advance(350);
  await client.unsubscribe("tickers", "BTC-USDT-SWAP");
  const btcUnsubId = frames[frames.length - 1].id;
  sock.emit("message", JSON.stringify({ id: btcUnsubId, event: "subscribe", arg: { channel: "tickers", instId: "BTC-USDT-SWAP" } }));
  assert.equal(client.getSubscriptionState().inFlight.length, 1, "Reverse subscribe event must not confirm unsubscribe");
  sock.emit("message", JSON.stringify({ id: btcUnsubId, event: "unsubscribe", arg: { channel: "tickers", instId: "BTC-USDT-SWAP" } }));
  assert.equal(client.getSubscriptionState().inFlight.length, 0);

  // 2. Multi-target subscribe: missing arg, empty arg, or wrong arg must NOT confirm any target
  await advance(350);
  await client.subscribeBatch([
    { channel: "tickers", instId: "ETH-USDT-SWAP" },
    { channel: "tickers", instId: "SOL-USDT-SWAP" },
  ]);
  const multiId = frames[frames.length - 1].id;
  sock.emit("message", JSON.stringify({ id: multiId, event: "subscribe" }));
  sock.emit("message", JSON.stringify({ id: multiId, event: "subscribe", arg: {} }));
  sock.emit("message", JSON.stringify({ id: multiId, event: "subscribe", arg: { channel: "tickers", instId: "DOGE-USDT-SWAP" } }));
  assert.deepEqual(client.getSubscriptionState().active, [], "Missing/wrong arg must never confirm multi-target OKX request");
  assert.equal(client.getSubscriptionState().inFlight.length, 1);

  // Valid per-arg OKX v5 acks confirm targets individually
  sock.emit("message", JSON.stringify({ id: multiId, event: "subscribe", arg: { channel: "tickers", instId: "ETH-USDT-SWAP" } }));
  assert.deepEqual(client.getSubscriptionState().active, ["tickers:ETH-USDT-SWAP"]);
  sock.emit("message", JSON.stringify({ id: multiId, event: "subscribe", arg: { channel: "tickers", instId: "SOL-USDT-SWAP" } }));
  assert.deepEqual(client.getSubscriptionState().active, ["tickers:ETH-USDT-SWAP", "tickers:SOL-USDT-SWAP"]);
  assert.equal(client.getSubscriptionState().inFlight.length, 0);
});

test("Gate: 5s timeout -> +100ms cancel -> +400ms late ack (and no-late-ack), retry convergence, generation reset", async (t) => {
  const { client, frames, openConnection, advance } = createGateHarness(t, {
    ackTimeoutMs: 5000,
    ackRetryBaseMs: 1000,
    ackRetryMaxMs: 30_000,
    minFrameIntervalMs: 300,
  });
  const sock1 = await openConnection();

  // Case 1: t=0 subscribe -> t=5000 timeout -> t=5100 cancel -> t=5500 late ack -> t=8000
  await client.subscribeTicker("BTC_USDT");
  const req1Id = frames[0].id;
  await advance(5000);
  assert.deepEqual(client.getSubscriptionState().uncertain, ["futures.tickers:BTC_USDT"]);

  await advance(100);
  client.unsubscribeTicker("BTC_USDT");
  await advance(40);
  const unsub1 = frames.find(f => f.event === "unsubscribe");
  assert.ok(unsub1, "Gate cancel after timeout must emit paced unsubscribe");

  await advance(360); // t=5500
  sock1.emit("message", JSON.stringify({
    id: req1Id,
    channel: "futures.tickers",
    event: "subscribe",
    error: null,
    result: { status: "success" },
  }));
  assert.deepEqual(client.getSubscriptionState().active, []);
  sock1.emit("message", JSON.stringify({
    id: unsub1.id,
    channel: "futures.tickers",
    event: "unsubscribe",
    error: null,
    result: { status: "success" },
  }));
  await advance(2500);
  assert.deepEqual(client.getSubscriptionState().active, []);
  assert.deepEqual(client.getSubscriptionState().uncertain, []);

  // Case 2: timeout while still desired -> peer applied first subscribe -> retry converges to active
  await advance(350);
  await client.subscribeTicker("ETH_USDT");
  const ethReq1 = frames[frames.length - 1].id;
  await advance(5000);
  await advance(400);
  sock1.emit("message", JSON.stringify({
    id: ethReq1,
    channel: "futures.tickers",
    event: "subscribe",
    error: null,
    result: { status: "success" },
  }));
  await advance(700);
  const ethRetry = frames[frames.length - 1];
  assert.equal(ethRetry.event, "subscribe");
  sock1.emit("message", JSON.stringify({
    id: ethRetry.id,
    channel: "futures.tickers",
    event: "subscribe",
    error: null,
    result: { status: "success" },
  }));
  assert.deepEqual(client.getSubscriptionState().active, ["futures.tickers:ETH_USDT"]);
  assert.deepEqual(client.getSubscriptionState().uncertain, []);

  // Case 3: disconnect clears uncertain & drops stale late acks without spurious unsubscribe on gen2
  await advance(350);
  await client.subscribeTicker("SOL_USDT");
  const solReq1 = frames[frames.length - 1].id;
  await advance(5000);
  assert.deepEqual(client.getSubscriptionState().uncertain, ["futures.tickers:SOL_USDT"]);

  sock1.emit("close");
  assert.deepEqual(client.getSubscriptionState().uncertain, []);
  client.unsubscribeTicker("SOL_USDT");
  await openConnection();
  await advance(500);
  sock1.emit("message", JSON.stringify({
    id: solReq1,
    channel: "futures.tickers",
    event: "subscribe",
    error: null,
    result: { status: "success" },
  }));
  await advance(400);
  assert.equal(frames.filter(f => f.socketIndex === 1 && f.event === "unsubscribe").length, 0);
});

test("Gate: protocol validation rejects duplicate no-id acks, empty/invalid result, wrong channel, and reverse op; accepts valid v4 ack", async (t) => {
  const { client, frames, openConnection, advance } = createGateHarness(t, {
    ackTimeoutMs: 5000,
    ackRetryBaseMs: 1000,
    minFrameIntervalMs: 300,
  });
  const sock = await openConnection();

  // 1. Same-channel BTC + ETH requests: duplicate no-id success must NOT confirm either BTC or ETH
  const pBtc = client.subscribeTicker("BTC_USDT");
  const pEth = client.subscribeTicker("ETH_USDT");
  await advance(400);
  await Promise.all([pBtc, pEth]);
  assert.equal(frames.length, 2);
  const btcId = frames[0].id;
  const ethId = frames[1].id;

  sock.emit("message", JSON.stringify({ channel: "futures.tickers", event: "subscribe", error: null, result: { status: "success" } }));
  sock.emit("message", JSON.stringify({ channel: "futures.tickers", event: "subscribe", error: null, result: { status: "success" } }));
  assert.deepEqual(client.getSubscriptionState().active, [], "No-id acks must never confirm BTC or ETH");

  // 2. Wrong channel with matching id must be rejected without consuming in-flight
  sock.emit("message", JSON.stringify({ id: btcId, channel: "futures.candlesticks", event: "subscribe", error: null, result: { status: "success" } }));
  assert.deepEqual(client.getSubscriptionState().active, [], "Wrong channel must be rejected");

  // 3. Reverse op (unsubscribe answering subscribe id) must be rejected without consuming in-flight
  sock.emit("message", JSON.stringify({ id: btcId, channel: "futures.tickers", event: "unsubscribe", error: null, result: { status: "success" } }));
  assert.deepEqual(client.getSubscriptionState().active, [], "Reverse event must be rejected");

  // Legitimate Gate v4 acks for BTC and ETH still succeed
  sock.emit("message", JSON.stringify({ id: btcId, channel: "futures.tickers", event: "subscribe", error: null, result: { status: "success" } }));
  sock.emit("message", JSON.stringify({ id: ethId, channel: "futures.tickers", event: "subscribe", error: null, result: { status: "success" } }));
  assert.deepEqual(client.getSubscriptionState().active, ["futures.tickers:BTC_USDT", "futures.tickers:ETH_USDT"]);

  // Reverse op on unsubscribe: subscribe event answering unsubscribe id must be rejected
  await advance(350);
  client.unsubscribeTicker("ETH_USDT");
  await advance(40);
  const ethUnsubId = frames[frames.length - 1].id;
  sock.emit("message", JSON.stringify({ id: ethUnsubId, channel: "futures.tickers", event: "subscribe", error: null, result: { status: "success" } }));
  assert.equal(client.getSubscriptionState().inFlight.length, 1, "Reverse subscribe event must not confirm unsubscribe");
  sock.emit("message", JSON.stringify({ id: ethUnsubId, channel: "futures.tickers", event: "unsubscribe", error: null, result: { status: "success" } }));
  assert.equal(client.getSubscriptionState().inFlight.length, 0);

  // 4. Empty/invalid results (missing result, null, {}, [], status !== "success") must all be rejected
  for (const invalidResp of [
    (id: number) => ({ id, channel: "futures.tickers", event: "subscribe", error: null }),
    (id: number) => ({ id, channel: "futures.tickers", event: "subscribe", error: null, result: null }),
    (id: number) => ({ id, channel: "futures.tickers", event: "subscribe", error: null, result: {} }),
    (id: number) => ({ id, channel: "futures.tickers", event: "subscribe", error: null, result: [] }),
    (id: number) => ({ id, channel: "futures.tickers", event: "subscribe", error: null, result: { status: "failed" } }),
  ]) {
    await advance(1200);
    await client.subscribeTicker("SOL_USDT");
    const solId = frames[frames.length - 1].id;
    sock.emit("message", JSON.stringify(invalidResp(solId)));
    assert.ok(
      !client.getSubscriptionState().active.includes("futures.tickers:SOL_USDT"),
      `Invalid result must be rejected: ${JSON.stringify(invalidResp(solId))}`,
    );
    client.unsubscribeTicker("SOL_USDT");
    await advance(400);
  }
});

// ======================= R2 RECEIPT ATTRIBUTION & ORDERED RETRY REGRESSIONS =======================

test("OKX: same-generation sub->unsub->ack->resub rejects replayed no-id & invalid-id receipts so error 60012 retries cleanly", async (t) => {
  const { client, frames, openConnection, advance } = createOkxHarness(t, {
    ackTimeoutMs: 5000,
    ackRetryBaseMs: 1000,
    ackRetryMaxMs: 4000,
    minFrameIntervalMs: 300,
  });
  const sock = await openConnection();

  // 1. Subscribe A (id="1") -> confirmed
  await client.subscribe("tickers", "BTC-USDT-SWAP");
  const sub1Id = frames[0].id;
  sock.emit("message", JSON.stringify({ id: sub1Id, event: "subscribe", arg: { channel: "tickers", instId: "BTC-USDT-SWAP" } }));
  assert.deepEqual(client.getSubscriptionState().active, ["tickers:BTC-USDT-SWAP"]);

  // 2. Unsubscribe A (id="2") -> confirmed
  await advance(350);
  await client.unsubscribe("tickers", "BTC-USDT-SWAP");
  const unsubId = frames[1].id;
  sock.emit("message", JSON.stringify({ id: unsubId, event: "unsubscribe", arg: { channel: "tickers", instId: "BTC-USDT-SWAP" } }));
  assert.deepEqual(client.getSubscriptionState().active, []);

  // 3. Resubscribe A (id="3") -> in-flight
  await advance(350);
  await client.subscribe("tickers", "BTC-USDT-SWAP");
  const resubId = frames[2].id;
  assert.equal(client.getSubscriptionState().inFlight.length, 1);

  // Replay ambiguous no-id and malformed/invalid-id subscribe success receipts (must never downgrade or consume id="3")
  for (const invalidReceipt of [
    { event: "subscribe", arg: { channel: "tickers", instId: "BTC-USDT-SWAP" } },
    { id: null, event: "subscribe", arg: { channel: "tickers", instId: "BTC-USDT-SWAP" } },
    { id: "", event: "subscribe", arg: { channel: "tickers", instId: "BTC-USDT-SWAP" } },
    { id: "   ", event: "subscribe", arg: { channel: "tickers", instId: "BTC-USDT-SWAP" } },
    { id: ` ${resubId} `, event: "subscribe", arg: { channel: "tickers", instId: "BTC-USDT-SWAP" } },
    { id: Number(resubId), event: "subscribe", arg: { channel: "tickers", instId: "BTC-USDT-SWAP" } },
    { id: {}, event: "subscribe", arg: { channel: "tickers", instId: "BTC-USDT-SWAP" } },
    { id: [resubId], event: "subscribe", arg: { channel: "tickers", instId: "BTC-USDT-SWAP" } },
    { id: sub1Id, event: "subscribe", arg: { channel: "tickers", instId: "BTC-USDT-SWAP" } },
    { id: "999", event: "subscribe", arg: { channel: "tickers", instId: "BTC-USDT-SWAP" } },
  ]) {
    sock.emit("message", JSON.stringify(invalidReceipt));
    assert.deepEqual(client.getSubscriptionState().active, [], `Invalid OKX receipt must not confirm: ${JSON.stringify(invalidReceipt)}`);
    assert.equal(client.getSubscriptionState().inFlight.length, 1, `Invalid OKX receipt must not consume in-flight id=${resubId}`);
  }

  // Real error 60012 for id="3" must match, clear in-flight, and schedule bounded backoff retry
  sock.emit("message", JSON.stringify({ id: resubId, event: "error", code: "60012", msg: "Invalid request" }));
  assert.deepEqual(client.getSubscriptionState().active, []);
  assert.equal(client.getSubscriptionState().inFlight.length, 0);
  assert.equal(client.getSubscriptionState().retrying.length, 1);

  // Retry fires after 1000ms backoff and confirms with valid v5 ack
  await advance(1050);
  assert.equal(frames.length, 4);
  const retryId = frames[3].id;
  sock.emit("message", JSON.stringify({ id: retryId, event: "subscribe", arg: { channel: "tickers", instId: "BTC-USDT-SWAP" } }));
  assert.deepEqual(client.getSubscriptionState().active, ["tickers:BTC-USDT-SWAP"]);
  assert.equal(client.getSubscriptionState().retrying.length, 0);
});

test("Gate: strict unique target-set & type validation rejects duplicate batch items, wrong/non-array payloads, and malformed types", async (t) => {
  const { client, frames, openConnection, advance } = createGateHarness(t, {
    ackTimeoutMs: 5000,
    minFrameIntervalMs: 300,
  });
  const sock = await openConnection();

  // 1. Batch [BTC_USDT, ETH_USDT]: reject duplicates, missing items, extras, non-array & invalid element types
  await client.subscribeTickersBatch(["BTC_USDT", "ETH_USDT"]);
  const batchId = frames[0].id;
  for (const badBatchMsg of [
    { id: batchId, channel: "futures.tickers", event: "subscribe", error: null, result: { status: "success" }, payload: ["BTC_USDT", "BTC_USDT"] },
    { id: batchId, channel: "futures.tickers", event: "subscribe", error: null, result: { status: "success" }, payload: ["BTC_USDT", "ETH_USDT", "BTC_USDT"] },
    { id: batchId, channel: "futures.tickers", event: "subscribe", error: null, result: { status: "success" }, payload: ["BTC_USDT"] },
    { id: batchId, channel: "futures.tickers", event: "subscribe", error: null, result: { status: "success" }, payload: [] },
    { id: batchId, channel: "futures.tickers", event: "subscribe", error: null, result: { status: "success" }, payload: ["BTC_USDT", "ETH_USDT", "SOL_USDT"] },
    { id: batchId, channel: "futures.tickers", event: "subscribe", error: null, result: { status: "success" }, payload: "BTC_USDT" },
    { id: batchId, channel: "futures.tickers", event: "subscribe", error: null, result: { status: "success" }, payload: null },
    { id: batchId, channel: "futures.tickers", event: "subscribe", error: null, result: { status: "success" }, payload: 123 },
    { id: batchId, channel: "futures.tickers", event: "subscribe", error: null, result: { status: "success" }, payload: true },
    { id: batchId, channel: "futures.tickers", event: "subscribe", error: null, result: { status: "success" }, payload: { contract: "BTC_USDT" } },
    { id: batchId, channel: "futures.tickers", event: "subscribe", error: null, result: { status: "success" }, payload: [123, "ETH_USDT"] },
    { id: batchId, channel: "futures.tickers", event: "subscribe", error: null, result: { status: "success" }, payload: ["", "ETH_USDT"] },
    { id: String(batchId), channel: "futures.tickers", event: "subscribe", error: null, result: { status: "success" } },
    { id: batchId + 0.5, channel: "futures.tickers", event: "subscribe", error: null, result: { status: "success" } },
    { id: batchId, channel: null, event: "subscribe", error: null, result: { status: "success" } },
    { id: batchId, channel: "futures.tickers", event: 123, error: null, result: { status: "success" } },
  ]) {
    sock.emit("message", JSON.stringify(badBatchMsg));
    assert.deepEqual(client.getSubscriptionState().active, [], `Malformed Gate batch receipt must be rejected: ${JSON.stringify(badBatchMsg)}`);
    assert.equal(client.getSubscriptionState().inFlight.length, 1, "Malformed Gate batch receipt must not consume in-flight request");
  }

  // Valid matching unique payload array confirms both targets
  sock.emit("message", JSON.stringify({
    id: batchId, channel: "futures.tickers", event: "subscribe", error: null,
    result: { status: "success" }, payload: ["ETH_USDT", "BTC_USDT"],
  }));
  assert.deepEqual(client.getSubscriptionState().active, ["futures.tickers:BTC_USDT", "futures.tickers:ETH_USDT"]);

  // 2. Single target [SOL_USDT]: reject single string, wrong string, wrong array; accept standard payload-less v4 ack
  await advance(350);
  await client.subscribeTicker("SOL_USDT");
  const solId = frames[1].id;
  for (const badSinglePayload of ["SOL_USDT", "ETH_USDT", ["ETH_USDT"], ["SOL_USDT", "SOL_USDT"], null]) {
    sock.emit("message", JSON.stringify({
      id: solId, channel: "futures.tickers", event: "subscribe", error: null,
      result: { status: "success" }, payload: badSinglePayload,
    }));
    assert.ok(!client.getSubscriptionState().active.includes("futures.tickers:SOL_USDT"), `Bad single payload must be rejected: ${JSON.stringify(badSinglePayload)}`);
    assert.equal(client.getSubscriptionState().inFlight.length, 1);
  }
  sock.emit("message", JSON.stringify({
    id: solId, channel: "futures.tickers", event: "subscribe", error: null, result: { status: "success" },
  }));
  assert.deepEqual(client.getSubscriptionState().active, ["futures.tickers:BTC_USDT", "futures.tickers:ETH_USDT", "futures.tickers:SOL_USDT"]);
});

test("Three venues: late timed-out subscribe ack after confirmed unsubscribe does not emit duplicate UNSUBSCRIBE, while un-unsubscribed late ack cleans up once", async (t) => {
  await t.test("Binance", async (st) => {
    const { client, frames, openConnection, advance } = createBinanceHarness(st, { ackTimeoutMs: 5000, minFrameIntervalMs: 300 });
    const sock = await openConnection();

    await client.subscribeBatch([{ channel: "ticker", symbol: "BTCUSDT", callback: () => {} }]);
    const sub1Id = frames[0].id;
    await advance(5000);
    await advance(100);
    await client.unsubscribe("ticker", "BTCUSDT");
    const unsubId = frames[1].id;
    await advance(100);
    sock.emit("message", JSON.stringify({ id: unsubId, result: null }));
    await advance(300);
    // Late timed-out SUBSCRIBE ack arrives twice AFTER confirmed UNSUBSCRIBE -> must NOT emit duplicate UNSUBSCRIBE
    sock.emit("message", JSON.stringify({ id: sub1Id, result: null }));
    sock.emit("message", JSON.stringify({ id: sub1Id, result: null }));
    await advance(500);
    assert.equal(frames.filter(f => f.method === "UNSUBSCRIBE").length, 1, "Binance must not resend UNSUBSCRIBE after confirmed unsubscribe");

    // Un-unsubscribed case (current() flips false without sending UNSUBSCRIBE): late ack triggers exactly 1 paced cleanup
    await advance(350);
    let live = true;
    await client.subscribeBatch([{ channel: "ticker", symbol: "ETHUSDT", callback: () => {} }], { current: () => live });
    const ethSubId = frames[frames.length - 1].id;
    await advance(5000);
    live = false;
    await advance(100);
    assert.equal(frames.filter(f => f.method === "UNSUBSCRIBE" && f.params.includes("ethusdt@ticker")).length, 0);
    sock.emit("message", JSON.stringify({ id: ethSubId, result: null }));
    sock.emit("message", JSON.stringify({ id: ethSubId, result: null }));
    await advance(400);
    assert.equal(frames.filter(f => f.method === "UNSUBSCRIBE" && f.params.includes("ethusdt@ticker")).length, 1, "Un-unsubscribed late ack must emit exactly 1 cleanup UNSUBSCRIBE");
  });

  await t.test("OKX", async (st) => {
    const { client, frames, openConnection, advance } = createOkxHarness(st, { ackTimeoutMs: 5000, minFrameIntervalMs: 300 });
    const sock = await openConnection();

    await client.subscribe("tickers", "BTC-USDT-SWAP");
    const sub1Id = frames[0].id;
    await advance(5000);
    await advance(100);
    await client.unsubscribe("tickers", "BTC-USDT-SWAP");
    const unsubId = frames[1].id;
    await advance(100);
    sock.emit("message", JSON.stringify({ id: unsubId, event: "unsubscribe", arg: { channel: "tickers", instId: "BTC-USDT-SWAP" } }));
    await advance(300);
    sock.emit("message", JSON.stringify({ id: sub1Id, event: "subscribe", arg: { channel: "tickers", instId: "BTC-USDT-SWAP" } }));
    sock.emit("message", JSON.stringify({ id: sub1Id, event: "subscribe", arg: { channel: "tickers", instId: "BTC-USDT-SWAP" } }));
    await advance(500);
    assert.equal(frames.filter(f => f.op === "unsubscribe").length, 1, "OKX must not resend unsubscribe after confirmed unsubscribe");
  });

  await t.test("Gate", async (st) => {
    const { client, frames, openConnection, advance } = createGateHarness(st, { ackTimeoutMs: 5000, minFrameIntervalMs: 300 });
    const sock = await openConnection();

    await client.subscribeTicker("BTC_USDT");
    const sub1Id = frames[0].id;
    await advance(5000);
    await advance(100);
    client.unsubscribeTicker("BTC_USDT");
    await advance(40);
    const unsubId = frames[1].id;
    await advance(60);
    sock.emit("message", JSON.stringify({ id: unsubId, channel: "futures.tickers", event: "unsubscribe", error: null, result: { status: "success" } }));
    await advance(300);
    sock.emit("message", JSON.stringify({ id: sub1Id, channel: "futures.tickers", event: "subscribe", error: null, result: { status: "success" } }));
    sock.emit("message", JSON.stringify({ id: sub1Id, channel: "futures.tickers", event: "subscribe", error: null, result: { status: "success" } }));
    await advance(500);
    assert.equal(frames.filter(f => f.event === "unsubscribe").length, 1, "Gate must not resend unsubscribe after confirmed unsubscribe");
  });
});

test("Three venues: ordered retries execute deterministically through shared rate limiter and never revive cancelled demand", async (t) => {
  await t.test("Binance", async (st) => {
    const { client, frames, openConnection, advance } = createBinanceHarness(st, {
      ackTimeoutMs: 5000,
      ackRetryBaseMs: 1000,
      ackRetryMaxMs: 4000,
      minFrameIntervalMs: 300,
    });
    const sock = await openConnection();

    await client.subscribeBatch([{ channel: "ticker", symbol: "BTCUSDT", callback: () => {} }]);
    sock.emit("message", JSON.stringify({ id: frames[0].id, error: { code: -1, msg: "fail btc" } }));

    await advance(400);
    await client.subscribeBatch([{ channel: "ticker", symbol: "ETHUSDT", callback: () => {} }]);
    sock.emit("message", JSON.stringify({ id: frames[1].id, error: { code: -1, msg: "fail eth" } }));

    await advance(350);
    await client.subscribeBatch([{ channel: "ticker", symbol: "SOLUSDT", callback: () => {} }]);
    sock.emit("message", JSON.stringify({ id: frames[2].id, error: { code: -1, msg: "fail sol" } }));
    await client.unsubscribe("ticker", "SOLUSDT");

    await advance(1500);
    const retries = frames.slice(3).filter(f => f.method === "SUBSCRIBE");
    assert.deepEqual(retries.map(f => f.params), [["btcusdt@ticker"], ["ethusdt@ticker"]], "Binance retries must run in due order and omit cancelled SOL");
    for (let i = 1; i < frames.length; i++) {
      assert(frames[i].time - frames[i - 1].time >= 300, `Binance pacing violated between frame ${i - 1} and ${i}`);
    }
  });

  await t.test("OKX", async (st) => {
    const { client, frames, openConnection, advance } = createOkxHarness(st, {
      ackTimeoutMs: 5000,
      ackRetryBaseMs: 1000,
      ackRetryMaxMs: 4000,
      minFrameIntervalMs: 300,
    });
    const sock = await openConnection();

    await client.subscribe("tickers", "BTC-USDT-SWAP");
    sock.emit("message", JSON.stringify({ id: frames[0].id, event: "error", code: "60012", msg: "fail btc" }));

    await advance(400);
    await client.subscribe("tickers", "ETH-USDT-SWAP");
    sock.emit("message", JSON.stringify({ id: frames[1].id, event: "error", code: "60012", msg: "fail eth" }));

    await advance(350);
    await client.subscribe("tickers", "SOL-USDT-SWAP");
    sock.emit("message", JSON.stringify({ id: frames[2].id, event: "error", code: "60012", msg: "fail sol" }));
    await client.unsubscribe("tickers", "SOL-USDT-SWAP");

    await advance(1500);
    const retries = frames.slice(3).filter(f => f.op === "subscribe");
    assert.deepEqual(
      retries.map(f => f.args.map(a => a.instId)),
      [["BTC-USDT-SWAP"], ["ETH-USDT-SWAP"]],
      "OKX retries must run in due order and omit cancelled SOL",
    );
    for (let i = 1; i < frames.length; i++) {
      assert(frames[i].time - frames[i - 1].time >= 300, `OKX pacing violated between frame ${i - 1} and ${i}`);
    }
  });

  await t.test("Gate", async (st) => {
    const { client, frames, openConnection, advance } = createGateHarness(st, {
      ackTimeoutMs: 5000,
      ackRetryBaseMs: 1000,
      ackRetryMaxMs: 4000,
      minFrameIntervalMs: 300,
    });
    const sock = await openConnection();

    await client.subscribeTicker("BTC_USDT");
    sock.emit("message", JSON.stringify({ id: frames[0].id, channel: "futures.tickers", event: "subscribe", error: { code: 2, message: "fail btc" }, result: null }));

    await advance(400);
    await client.subscribeTicker("ETH_USDT");
    sock.emit("message", JSON.stringify({ id: frames[1].id, channel: "futures.tickers", event: "subscribe", error: { code: 2, message: "fail eth" }, result: null }));

    await advance(350);
    await client.subscribeTicker("SOL_USDT");
    sock.emit("message", JSON.stringify({ id: frames[2].id, channel: "futures.tickers", event: "subscribe", error: { code: 2, message: "fail sol" }, result: null }));
    client.unsubscribeTicker("SOL_USDT");

    await advance(1500);
    const retries = frames.slice(3).filter(f => f.event === "subscribe");
    assert.deepEqual(retries.map(f => f.payload), [["BTC_USDT"], ["ETH_USDT"]], "Gate retries must run in due order and omit cancelled SOL");
    for (let i = 1; i < frames.length; i++) {
      assert(frames[i].time - frames[i - 1].time >= 300, `Gate pacing violated between frame ${i - 1} and ${i}`);
    }
  });
});
