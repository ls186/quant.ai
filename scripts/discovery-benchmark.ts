// Replay a fixed public tape under independent managers. Never open an exchange connection.
import "../tests/system/helpers/offlineTrading.mjs";
import { performance, monitorEventLoopDelay } from "node:perf_hooks";
import { setTimeout as sleep } from "node:timers/promises";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import assert from "node:assert/strict";
const venue = process.argv[2];
if (!["binance", "okx", "gate"].includes(venue)) throw Error("venue");
const dir = join("reports", "public-observation", venue);
Object.assign(process.env, {
	EXCHANGE: venue,
	TRADING_ACCOUNT_ID: "bench",
	SYMBOL_FILTER_MODE: "blacklist",
	TRADING_SYMBOLS: "BTC,ETH,SOL",
	SYMBOL_BLACKLIST: "",
	MARKET_GATE_PROFILE_MODE: "off",
	MARKET_DISCOVERY_CAPTURE: "false",
	MARKET_DISCOVERY_QUALITY: "compat-v1",
	TRADING_LOOPS_ENABLED: "false",
	OKX_API_PASSPHRASE: "fixture",
	[venue.toUpperCase() + "_API_KEY"]: "fixture",
	[venue.toUpperCase() + "_API_SECRET"]: "fixture",
});
const { quantDb } = await import("../src/quant/storage");
await quantDb.execute(
	"CREATE TABLE system_config(key TEXT PRIMARY KEY,value TEXT,updated_at TEXT)",
);
const { readDiscoveryArchive } = await import("../src/marketDiscovery/archive");
const { frames } = await readDiscoveryArchive(
	join(dir, ".voltagent", "scanner-lab", "discovery"),
);
const tape = frames.slice(0, 3);
assert(tape.length);
const { CandidatePoolManager } = await import(
	"../src/scanner/dataAcquisition/candidatePoolManager"
);
const client =
	venue === "binance"
		? (await import("../src/services/binanceClient")).BinanceClient
		: venue === "okx"
			? (await import("../src/services/okxClient")).OkxClient
			: (await import("../src/services/gateClient")).GateClient;
let calls = 0;
client.prototype.getAllContracts = async () => {
	calls++;
	return tape[0].directory.symbols.map(
		(s) =>
			({
				name: s + "_USDT",
				instId: s + "-USDT-SWAP",
				state: "live",
				status: venue === "binance" ? "TRADING" : "live",
				contractType: "PERPETUAL",
				marginAsset: "USDT",
				quoteAsset: "USDT",
			}) as any,
	);
};
const { setRuntimeConfigOverrides } = await import(
	"../src/utils/runtimeConfig"
);
const { discoveryStatus } = await import("../src/marketDiscovery/metrics");
const p95 = (values: number[]) =>
	values.sort((a, b) => a - b)[Math.ceil(values.length * 0.95) - 1];
const { createSerialTaskScheduler } = await import(
	"../src/utils/serialScheduler"
);
const runs = [];
const expected: string[] = [];
const protectedRun = process.argv[3] === "protection";
const probe = protectedRun
	? await (await import("./discovery-protection-probe")).protectionProbe()
	: undefined;
const balanced = protectedRun || process.argv[3] === "balanced";
const modes = ["legacy", "shadow", "shared"];
const orders = balanced
	? modes.flatMap((first) =>
			modes
				.filter((m) => m !== first)
				.flatMap((second) => [
					first,
					second,
					modes.find((m) => m !== first && m !== second)!,
				]),
		)
	: ["legacy", "shadow", "shared", "legacy", "shared", "shadow"];
for (const mode of orders) {
	process.env.MARKET_DISCOVERY_MODE = mode;
	setRuntimeConfigOverrides({ MARKET_DISCOVERY_MODE: mode });
	const manager = new CandidatePoolManager();
	const scan = async (i: number) => {
		const result = await manager.coarseScan([...tape[i % tape.length].raw]);
		assert(result.candidates.length);
		const ids = result.candidates.map((c) => c.symbol).join(",");
		expected[i] ??= ids;
		assert.equal(ids, expected[i], mode + " order " + i);
	};
	for (let i = 0; i < 6; i++) await scan(i);
	const delay = monitorEventLoopDelay({ resolution: 10 });
	const ticks: number[] = [],
		durations: number[] = [];
	let last = performance.now();
	const timer = setInterval(() => {
		const now = performance.now();
		ticks.push(Math.max(0, now - last - 10));
		last = now;
	}, 10);
	const checks: number[] = [];
	const scheduler = createSerialTaskScheduler({
		name: "risk-timer-probe",
		intervalMs: probe ? 250 : 10,
		task: probe
			? async () => {
					const t = performance.now();
					await probe();
					checks.push(performance.now() - t);
				}
			: () => {},
	});
	scheduler.start();
	delay.enable();
	const startUs = Number(process.hrtime.bigint() / 1000n);
	const cpu = process.cpuUsage(),
		reads = calls;
	let rss = 0,
		heap = 0;
	for (let i = 6; i < 66; i++) {
		const t = performance.now();
		await scan(i);
		durations.push(performance.now() - t);
		const m = process.memoryUsage();
		rss = Math.max(rss, m.rss);
		heap = Math.max(heap, m.heapUsed);
		await sleep(Math.max(1, 40 - (performance.now() - t)));
	}
	scheduler.stop();
	clearInterval(timer);
	delay.disable();
	const deadline = performance.now() + 5000;
	while (scheduler.getStatus().running && performance.now() < deadline)
		await sleep(1);
	const status = scheduler.getStatus();
	assert(
		!status.running && status.errorCount === 0,
		status.lastError ?? "scheduler timeout",
	);
	if (probe) assert(checks.length >= 6 && checks.length === status.runCount);
	const used = process.cpuUsage(cpu),
		d = await discoveryStatus();
	const batch = d.batches?.find((b) => b.route === "pool");
	if (mode !== "legacy")
		assert(batch?.samples && batch.mismatches === 0 && batch.errors === 0);
	runs.push({
		mode,
		startUs,
		endUs: Number(process.hrtime.bigint() / 1000n),
		scans: durations.length,
		reads: calls - reads,
		scanP95: p95(durations),
		schedulerP95: status.scheduleDelayP95Ms,
		protection: probe
			? {
					checks: checks.length,
					p95: p95(checks),
					max: Math.max(...checks),
					overruns: status.overrunCount,
					errors: status.errorCount,
					skipped: status.skippedRuns,
				}
			: undefined,
		timerP95: p95(ticks),
		loopP95: delay.percentile(95) / 1e6,
		over100ms: ticks.filter((t) => t > 100).length,
		rss,
		heap,
		cpuMs: (used.user + used.system) / 1000,
		mismatches: batch?.mismatches,
	});
}
const out = { venue, frames: tape.map((f) => f.snapshotId), runs };
writeFileSync(
	join(
		dir,
		protectedRun
			? "protection.json"
			: balanced
				? "balanced.json"
				: "benchmark.json",
	),
	JSON.stringify(out, null, 2),
);
console.log(JSON.stringify(out));
