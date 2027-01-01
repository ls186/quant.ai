import "./helpers/offlineTrading.mjs";
import assert from "node:assert/strict";
import { createSerialTaskScheduler } from "../../src/utils/serialScheduler";
import { EventLoopWindow } from "../../src/utils/processHealth";
import { DatabaseCallWindow } from "../../src/database/runtimeClient";

const realNow = Date.now;
let time = 10_000;
let run = 0;
const scheduler = createSerialTaskScheduler({
	name: "offline-timing", intervalMs: 5_000,
	task: async () => {
		run++;
		scheduler.markPhase("accountRead");
		time += run === 1 ? 4500 : 2;
		scheduler.markPhase("riskCheck");
		time += run === 1 ? 900 : 3;
		if (run === 3) throw Error("fixture");
	},
});
try {
	Date.now = () => time;
	scheduler.start();
	assert(await scheduler.trigger());
	const first = scheduler.getStatus();
	assert.equal(first.overrunCount, 1);
	assert.deepEqual(first.lastPhaseMs, { accountRead: 4500, riskCheck: 900 });
	assert.equal(first.lastOverrun?.durationMs, 5400);
	assert.equal(first.lastOverrun?.intervalMs, 5000);
	assert.equal(first.lastOverrun?.finishedAt, new Date(15_400).toISOString());
	assert(await scheduler.trigger());
	const next = scheduler.getStatus();
	assert.deepEqual(next.lastPhaseMs, { accountRead: 2, riskCheck: 3 });
	assert.deepEqual(next.lastOverrun?.phaseMs, first.lastPhaseMs);
	assert(await scheduler.trigger());
	assert.equal(scheduler.getStatus().errorCount, 1);
	assert.equal(scheduler.getStatus().overrunCount, 1);
	assert.equal(scheduler.getStatus().skippedRuns, 0);
	assert.equal(scheduler.getStatus().runCount, 3);
} finally {
	scheduler.stop();
	Date.now = realNow;
}

const loop = new EventLoopWindow(0);
for (let i = 1; i <= 12; i++) loop.tick(1000 * i, i * 1000);
loop.tick(12020);
const snapshot = loop.snapshot(12020);
assert.equal(snapshot.longGapCount, 12);
assert.equal(snapshot.recentLongGaps.length, 8);
assert.deepEqual(snapshot.recentLongGaps.at(-1), { at: new Date(12000).toISOString(), gapMs: 1000 });
snapshot.recentLongGaps.pop();
assert.equal(loop.snapshot(12020).recentLongGaps.length, 8);
// Measure only time spent inside the local driver call, not unrelated async
// work that might run while a transaction or a remote request is pending.
const database = new DatabaseCallWindow(() => time);
const pending = Promise.resolve(2);
assert.equal(database.measure("read", () => pending), pending);
time += 6000;
assert.equal(await pending, 2);
assert.equal(database.snapshot().slowCallCount, 0);
const failure = Error("private statement");
assert.throws(() => database.measure("commit", () => { time += 120; throw failure; }), error => error === failure);
assert.equal(database.snapshot().slowCallCount, 1);
assert(!JSON.stringify(database.snapshot()).includes("private"));
for (let i = 0; i < 10; i++) database.measure("read", () => { time += 105; });
assert.equal(database.snapshot().recentSlowCalls.length, 8);
assert.equal(database.snapshot().recentSlowCalls[0].durationMs, 105);
console.log("Scheduler overrun and event-loop history are bounded and survive later cycles");
