import "./helpers/offlineTrading.mjs";
import "./helpers/websocketClock";
import { EventEmitter } from "node:events";
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import { BinanceWebSocketClient } from "../../src/services/binanceWebSocket";

function fixture(t: TestContext) {
  t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: 10000 });
  const client = new BinanceWebSocketClient();
  const state = client as any;
  const frames: { time: number; method: string; params: string[]; generation: number }[] = [];
  let generation = 0;
  function open() {
    const id = ++generation;
    Object.assign(client, { isConnected: true, ws: {
      readyState: 1, close() {},
      send(raw: string) {
        const frame = JSON.parse(raw);
        frames.push({ ...frame, time: Date.now(), generation: id });
        queueMicrotask(() => state.handleMessage(JSON.stringify({ result: null, id: frame.id })));
      },
    } });
  }
  open();
  t.after(() => client.disconnect());
  async function advance(ms = 5000) {
    await setImmediate();
    for (let elapsed = 0; elapsed < ms; elapsed += 10) {
      t.mock.timers.tick(10);
      await setImmediate();
    }
  }
  function group(count: number, prefix = "A") {
    const callbacks = new Map(Array.from({ length: count }, (_, i) => [prefix + i, () => {}] as const));
    const items = [...callbacks].flatMap(([symbol, callback]) => [
      { channel: "ticker", symbol, callback }, { channel: "markPrice", symbol },
    ]);
    return { callbacks, items };
  }
  function paced() {
    const times = frames.map(f => f.time);
    frames.forEach((f, i) => {
      assert(f.params.length > 0 && f.params.length <= 20);
      assert(!i || f.time - times[i - 1] >= 300, JSON.stringify(times));
    });
  }
  return { client, state, frames, open, advance, group, paced };
}

for (const count of [7, 40]) {
  test(count === 7 ? "seven individual releases" : "rotate forty pairs", async t => {
    const { client, frames, advance, group, paced, state } = fixture(t);
    const old = group(count);
    const initial = client.subscribeBatch(old.items);
    await advance();
    await initial;
    if (count === 7) {
      for (const entry of old.callbacks) client.releaseTickerCallbacks(new Map([entry]));
    } else {
      client.releaseTickerCallbacks(old.callbacks);
    }
    const incoming = count === 40 ? client.subscribeBatch(group(count, "B").items) : undefined;
    await advance();
    await incoming;
    t.diagnostic(JSON.stringify(frames.map(f => [f.time, f.method, f.params.length])));
    paced();
    assert.equal(frames.filter(f => f.method === "UNSUBSCRIBE").flatMap(f => f.params).length, count * 2);
    assert.equal(state.activeStreams.size, incoming ? 80 : 0);
  });
}

test("resubscribe during paced unsubscribe", async t => {
  const { client, frames, advance, state } = fixture(t);
  await client.subscribeBatch([{ channel: "ticker", symbol: "A" }]);
  const remove = client.unsubscribe("ticker", "A");
  await advance(10);
  const add = client.subscribe("ticker", "A", () => {});
  await advance();
  await Promise.all([remove, add]);
  assert.equal(state.subscriptions.get("ticker:A").size, 1);
  assert(state.activeStreams.has("a@ticker"), JSON.stringify(frames));
  assert.equal(frames.length, 1);
});

test("reconnect restores callback-free mark price", async t => {
  const { client, state, group, open, advance } = fixture(t);
  await client.subscribeBatch(group(1).items);
  state.resetOutboundState("lost");
  open();
  const restore = state.resubscribeAll();
  await advance();
  await restore;
  assert.deepEqual([...state.activeStreams].sort(), ["a0@markPrice@1s", "a0@ticker"]);
});

test("45 streams, duplicate requests and cancelled later slices", async t => {
  const { client, frames, advance, group, paced, state } = fixture(t);
  const items = group(45).items.filter(i => i.channel === "ticker");
  const pending = Promise.all([client.subscribeBatch(items), client.subscribeBatch(items)]);
  await advance();
  await pending;
  assert.deepEqual(frames.map(f => f.params.length), [20, 20, 5]);
  const next = group(45, "B");
  const rotate = client.subscribeBatch(next.items);
  await advance(10);
  client.releaseTickerCallbacks(next.callbacks);
  await advance();
  await rotate;
  paced();
  assert.equal(state.activeStreams.size, 45);
  assert.equal(frames.length, 5);
  assert.deepEqual(frames[4].params, frames[3].params);
});

test("cache is not demand, independent mark survives paired release", async t => {
  const { client, frames, advance, group, state } = fixture(t);
  const pair = group(2);
  await client.subscribeBatch(pair.items);
  await client.subscribe("markPrice", "A0");
  state.handleMessage(JSON.stringify({ e: "markPriceUpdate", s: "A1" }));
  client.releaseTickerCallbacks(pair.callbacks, true);
  await advance();
  assert.deepEqual([...state.activeStreams], ["a0@markPrice@1s"]);
  assert.equal(frames[1].params.length, 3);
});

test("send exception rejects callers, queue recovers and close cancels microbatch", async t => {
  const { client, frames, advance, state } = fixture(t);
  const send = state.ws.send;
  state.ws.send = () => { throw new Error("send failed"); };
  const failed = assert.rejects(client.subscribe("ticker", "A"), /send failed/);
  await advance();
  await failed;
  assert.equal(state.subscriptions.size, 0);
  state.ws.send = send;
  await client.subscribeBatch([{ channel: "ticker", symbol: "B" }]);
  const cancelled = assert.rejects(client.subscribe("ticker", "C"), /断开/);
  client.disconnect();
  await advance();
  await cancelled;
  assert.deepEqual([...state.subscriptions.keys()], ["ticker:B"]);
  assert.equal(frames.length, 1);
  assert.equal(state.activeStreams.size, 0);
});

test("socket replacement discards sleeping work and restores only live owners", async t => {
  const { client, frames, advance, group, state, paced } = fixture(t);
  client.disconnect();
  const sockets: EventEmitter[] = [];
  state.createSocket = () => {
    const generation = sockets.length + 1;
    const socket = Object.assign(new EventEmitter(), {
      readyState: 1, close() {}, ping() {},
      send(raw: string) {
        const frame = JSON.parse(raw);
        frames.push({ ...frame, time: Date.now(), generation });
        queueMicrotask(() => socket.emit("message", JSON.stringify({ result: null, id: frame.id })));
      },
    });
    sockets.push(socket);
    return socket;
  };
  const connect = client.connect();
  sockets[0].emit("open");
  await connect;
  const pair = group(2);
  await client.subscribeBatch(pair.items);
  const pending = assert.rejects(client.unsubscribe("ticker", "A0"), /断开/);
  await advance(10);
  sockets[0].emit("close", 1006);
  const reconnect = client.connect();
  sockets[1].emit("open");
  await reconnect;
  sockets[0].emit("close", 1006);
  await advance();
  await pending;
  assert.deepEqual(frames.map(f => f.generation), [1, 2]);
  assert.deepEqual(frames[1].params, ["a1@ticker", "a1@markPrice@1s"]);
  paced();
  client.disconnect();
  const opening = assert.rejects(client.connect(), /断开/);
  client.disconnect();
  await opening;
  sockets[2].emit("open");
  await advance();
  assert.equal(client.isWebSocketConnected(), false);
  assert.equal(frames.length, 2);
});

test("expired generation cannot revive cancelled streams", async t => {
  const { client, frames, advance, group, state } = fixture(t);
  let current = true;
  const request = client.subscribeBatch(group(25).items, { current: () => current });
  await advance(10);
  current = false;
  await advance();
  await request;
  assert.deepEqual(frames.map(f => f.method), ["SUBSCRIBE", "UNSUBSCRIBE"]);
  assert.equal(state.subscriptions.size, 0);
  assert.equal(state.activeStreams.size, 0);
});
