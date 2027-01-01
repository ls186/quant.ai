import assert from "node:assert/strict";
import { test } from "node:test";
import { hostMetrics, parseDiskStats, ResourceMonitor, resourceConfig } from "../../src/services/resourceMonitor";

const config = resourceConfig({});
const step = config.intervalMs;
const healthy = {
	diskUsedPct: 40, diskFreeGB: 5, availableMiB: 2048, swapIn: 55, swapOut: 100,
	rssMB: 400, heapUsedMiB: 130, externalMiB: 10, loopP99Ms: 21, loopMaxMs: 30,
};
function fixture() {
	const events: string[] = [];
	let backlog: number | null = 0;
	const monitor = new ResourceMonitor(config, {
		windows: () => ({ seriesPoints: 543, seriesKeys: 2, hl20Keys: 0 }), cleanupBacklog: () => ({ updatedAt: at, failed: false, backlogRows: backlog, eligibleRows: backlog }),
	});
	let at = 0;
	const sample = (reading: Parameters<ResourceMonitor["record"]>[0] = healthy, gap = step) => {
		at += gap;
		monitor.record(reading, at, async event => {
			events.push([event.data?.key, event.data?.severity, event.level].join("/"));
			return { attempted: 1, delivered: 1, skipped: false, failed: 0 };
		});
	};
	return { events, monitor, sample, setBacklog: (n: number | null) => { backlog = n; } };
}

test("Linux counters and reserved blocks, missing sources remain unknown", () => {
	const disk = { blocks: 110, bsize: 1e8, bfree: 25, bavail: 15 };
	assert.deepEqual(hostMetrics(disk, "MemAvailable:  786432 kB\n", "pswpin 0\npswpout 12\n"),
		{ diskUsedPct: 85, diskFreeGB: 1.5, availableMiB: 768, swapIn: 0, swapOut: 12 });
	assert.deepEqual(hostMetrics(null, "MemFree: 123 kB", "pswpin -1"),
		{ diskUsedPct: null, diskFreeGB: null, availableMiB: null, swapIn: null, swapOut: null });
});

test("Linux disk times use completed whole-device deltas, not partitions or stale totals", async () => {
	const { sample, monitor, events } = fixture();
	const reading = (n: number) => ({ ...healthy, diskIo: parseDiskStats([
		`252 0 vda ${n} 0 0 ${3*n} ${n} 0 0 ${6*n} 0 0 0`,
		`252 1 vda1 ${n} 0 0 ${3*n} ${n} 0 0 ${6*n} 0 0 0`,
		`259 0 nvme0n1 ${2*n} 0 0 ${12*n} 5 0 0 3 0 0 0`,
		`259 1 nvme0n1p1 ${n} 0 0 ${n} 0 0 0 0 0 0 0`,
	].join("\n")) });
	sample(reading(10));
	assert.equal(monitor.snapshot().latest?.diskReadAwaitMs, null);
	sample(reading(15));
	const current = monitor.snapshot().latest!;
	assert.deepEqual([current.diskReads, current.diskWrites, current.diskReadAwaitMs, current.diskWriteAwaitMs], [15, 5, 5, 6]);
	assert(!("diskIo" in current));
	sample(reading(15));
	assert.equal(monitor.snapshot().latest?.diskWriteAwaitMs, null);
	sample(reading(1));
	assert.equal(monitor.snapshot().latest?.diskReads, null);
	sample(reading(4), 2 * step);
	assert.equal(monitor.snapshot().latest?.diskReadAwaitMs, null);
	sample({ ...healthy, diskIo: parseDiskStats("252 0 vda malformed") });
	assert.equal(monitor.snapshot().latest?.diskReadAwaitMs, null);
	sample(healthy);
	assert.equal(monitor.snapshot().latest?.diskWrites, null);
	await Promise.resolve();
	assert.deepEqual(events, []);
});

test("inclusive levels, duplicate suppression, missing sample, downgrade and recovery", async () => {
	const { events, sample, monitor } = fixture();
	const yellow = { ...healthy, diskUsedPct: 85, diskFreeGB: 2, availableMiB: 768, rssMB: 800 };
	const red = { ...healthy, diskUsedPct: 90, diskFreeGB: 1, availableMiB: 384, rssMB: 1000 };
	sample(yellow);
	sample(yellow);
	sample(red);
	sample({ ...red, diskUsedPct: null, diskFreeGB: null, availableMiB: null });
	assert.equal(monitor.snapshot().alerts.availableMiB, "red");
	sample(red);
	sample(yellow);
	sample();
	sample();
	await Promise.resolve();
	assert.deepEqual(events, ["yellow/warn", "red/error", "yellow/warn", "recovered/warn"]
		.flatMap(state => ["diskUsedPct", "diskFreeGB", "availableMiB", "rssMB"].map(key => key + "/" + state)));
	assert.deepEqual(monitor.snapshot().alerts, {});
});

test("backlog requires consecutive observations, gaps do not clear incidents", async () => {
	const { sample, monitor, setBacklog, events } = fixture();
	setBacklog(2);
	for (let i = 0; i < 24; i++) sample();
	sample(healthy, step * 2);
	for (let i = 0; i < 23; i++) sample();
	assert.deepEqual(monitor.snapshot().alerts, {});
	sample();
	assert.equal(monitor.snapshot().alerts.backlogHours, "yellow");
	for (let i = 0; i < 48; i++) sample();
	assert.equal(monitor.snapshot().latest?.backlogHours, 6);
	setBacklog(null);
	sample();
	assert.equal(monitor.snapshot().latest?.backlogHours, null);
	setBacklog(1);
	sample();
	assert.equal(monitor.snapshot().alerts.backlogHours, "red");
	setBacklog(0);
	sample();
	await Promise.resolve();
	assert.deepEqual(events, ["backlogHours/yellow/warn", "backlogHours/red/error", "backlogHours/recovered/error"]);
});

test("only distinct fresh passes advance incidents and only a fresh confirmed zero recovers", async () => {
	let stats = { updatedAt: 0, failed: false, backlogRows: 501, eligibleRows: 1 as number | null };
	const events: string[] = [];
	const monitor = new ResourceMonitor(config, { cleanupBacklog: () => stats });
	let at = 0;
	function tick() {
		monitor.record(healthy, at, async event => {
			events.push(String(event.data?.severity));
			throw Error("delivery offline");
		});
		at += step;
		return monitor.snapshot().latest!;
	}
	for (let i = 0; i <= 72; i++) assert.equal(tick().backlogHours, i < 18 ? 0 : null);
	assert.deepEqual(monitor.snapshot().alerts, {});
	for (let i = 0; i <= 72; i++) {
		if (i % 12 === 0) stats.updatedAt = at;
		assert.equal(tick().backlogHours, Math.floor(i / 12));
	}
	assert.equal(monitor.snapshot().alerts.backlogHours, "red");
	stats = { ...stats, updatedAt: at, eligibleRows: null };
	assert.equal(tick().cleanupTruncated, true);
	stats = { ...stats, eligibleRows: 0, updatedAt: at };
	assert.equal(tick().cleanupBacklog, null);
	stats = { ...stats, backlogRows: 2, updatedAt: at, failed: true };
	assert.equal(tick().cleanupBacklog, null);
	stats = { ...stats, updatedAt: at - 2 * step, failed: false };
	assert.equal(tick().cleanupBacklog, null);
	stats.updatedAt = at + step;
	assert.equal(tick().cleanupBacklog, null);
	assert.equal(monitor.snapshot().alerts.backlogHours, "red");
	stats.updatedAt = at;
	assert.equal(tick().cleanupBacklog, 0);
	await new Promise(resolve => setImmediate(resolve));
	assert.deepEqual(events, ["yellow", "red", "recovered"]);
});

test("a failure between ticks interrupts a positive run once, without clearing the incident", async () => {
	const stats = { updatedAt: 0, failed: false, lastFailureAt: null as number | null, backlogRows: 3, eligibleRows: 2 };
	const monitor = new ResourceMonitor(config, { cleanupBacklog: () => stats });
	const events: string[] = [];
	function tick(i: number) {
		stats.updatedAt = i * step;
		monitor.record(healthy, stats.updatedAt, async event => {
			events.push(String(event.data?.severity));
			throw Error("offline");
		});
		return monitor.snapshot().latest!;
	}
	for (let i = 0; i <= 72; i++) tick(i);
	assert.equal(monitor.snapshot().alerts.backlogHours, "red");
	stats.lastFailureAt = 72 * step + 1;
	assert.equal(tick(73).backlogHours, 0);
	assert.equal(tick(74).backlogHours, step / 3_600_000);
	assert.equal(monitor.snapshot().alerts.backlogHours, "red");
	stats.eligibleRows = 0;
	assert.equal(tick(75).backlogHours, 0);
	await new Promise(resolve => setImmediate(resolve));
	assert.deepEqual(events, ["yellow", "red", "recovered"]);
});

test("bounded trend, rolling lows, swap reset and missing baseline", () => {
	const { sample, monitor } = fixture();
	sample({ ...healthy, rssMB: 100, heapUsedMiB: 1, externalMiB: 0 });
	assert.equal(monitor.snapshot().latest?.swapInPages, null);
	sample({ ...healthy, swapIn: 70, swapOut: 10 });
	assert.equal(monitor.snapshot().latest?.swapInPages, 15);
	assert.equal(monitor.snapshot().latest?.swapOutPages, null);
	assert.equal(monitor.snapshot().low1h.rssMB, 100);
	sample({ ...healthy, swapIn: null });
	sample();
	assert.equal(monitor.snapshot().latest?.swapInPages, null);
	for (let i = 0; i < 9; i++) sample();
	assert.deepEqual(monitor.snapshot().low1h, { rssMB: 400, heapUsedMiB: 130, externalMiB: 10 });
	for (let i = 0; i < 288; i++) sample();
	assert.equal(monitor.snapshot().history, undefined);
	const history = monitor.snapshot(true).history!;
	assert.equal(history.length, 288);
	assert.equal(history[0].at, step * 14);
	assert.equal(history.at(-1)?.cachePoints, 543);
});

test("safe configuration, failing adapter and rejected notification", async () => {
	assert.deepEqual(resourceConfig({ RESOURCE_INTERVAL_MINUTES: "4", RESOURCE_AVAILABLE_MIB_RED: "900",
		RESOURCE_RSS_MB_RED: "NaN" }), config);
	const custom = resourceConfig({ RESOURCE_INTERVAL_MINUTES: "10", RESOURCE_RSS_MB_YELLOW: "400" });
	assert.equal(custom.intervalMs, 600000);
	const monitor = new ResourceMonitor(custom, { windows: () => { throw Error(); }, cleanupBacklog: () => null });
	monitor.record(healthy, 0, async () => { throw Error(); });
	await new Promise(resolve => setImmediate(resolve));
	assert.equal(monitor.snapshot().latest?.cachePoints, null);
	assert.equal(monitor.snapshot().latest?.cleanupBacklog, null);
	assert.equal(monitor.snapshot().alerts.rssMB, "yellow");
});

test("singleton timer per instance, no late samples after stop", async () => {
	let reads = 0;
	const monitor = new ResourceMonitor(config, {}, async () => { reads++; return healthy; });
	const notify = async () => { throw Error(); };
	monitor.start(notify);
	monitor.start(notify);
	monitor.stop();
	await new Promise(resolve => setImmediate(resolve));
	assert.equal(reads, 1);
	assert.equal(monitor.snapshot().latest, null);
	monitor.start(notify);
	await new Promise(resolve => setImmediate(resolve));
	monitor.stop();
	assert.equal(monitor.snapshot().latest?.rssMB, 400);
});
