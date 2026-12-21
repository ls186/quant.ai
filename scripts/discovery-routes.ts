// Offline differential replay. The execution callback only captures the inputs.
import "../tests/system/helpers/safetyPreload.mjs";
import {
	existsSync,
	renameSync,
	readFileSync,
	writeFileSync,
	readdirSync,
	copyFileSync,
	mkdtempSync,
	unlinkSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
const venue = process.argv[2];
if (!["binance", "gate", "okx"].includes(venue)) throw Error("venue");
const dir = join("reports", "public-observation", venue);
const archive = join(dir, ".voltagent", "scanner-lab", "discovery");
const temp = mkdtempSync(join(tmpdir(), "offline-route-replay-"));
const plan = JSON.parse(
	readFileSync(
		join(
			dir,
			readdirSync(dir)
				.filter((s) => /^plan-\d+\.json$/.test(s))
				.sort()
				.at(-1)!,
		),
		"utf8",
	),
);
Object.assign(process.env, {
	EXCHANGE: venue,
	TRADING_ACCOUNT_ID: "offline-routes",
	SYMBOL_FILTER_MODE: "blacklist",
	TRADING_SYMBOLS: "BTC,ETH,SOL",
	SYMBOL_BLACKLIST: "",
	MARKET_GATE_PROFILE_MODE: "off",
	MARKET_DISCOVERY_CAPTURE: "false",
	MARKET_DISCOVERY_QUALITY: "compat-v1",
	TRADING_LOOPS_ENABLED: "false",
	SCANNER_SIGNAL_PIPELINE_ENABLED: "false",
	SCANNER_PROCESS_TASK_TIMEOUT_MS: "12000",
	OKX_API_PASSPHRASE: "fixture",
	[venue.toUpperCase() + "_API_KEY"]: "fixture",
	[venue.toUpperCase() + "_API_SECRET"]: "fixture",
});
const { quantDb } = await import("../src/quant/storage");
await quantDb.execute(
	"CREATE TABLE system_config(key TEXT PRIMARY KEY,value TEXT,updated_at TEXT)",
);
const { readDiscoveryArchive } = await import("../src/marketDiscovery/archive");
type Frame = Awaited<ReturnType<typeof readDiscoveryArchive>>["frames"][number];
const client =
	venue === "binance"
		? (await import("../src/services/binanceClient")).BinanceClient
		: venue === "okx"
			? (await import("../src/services/okxClient")).OkxClient
			: (await import("../src/services/gateClient")).GateClient;
const { CandidatePoolManager } = await import(
	"../src/scanner/dataAcquisition/candidatePoolManager"
);
const { MarketScanner } = await import("../src/scanner/marketScanner");
const { sharedFeeds } = await import("../src/marketDiscovery/runtime");
const { quantScans } = await import("../src/scheduler/quantScanCoordinator");
const { runStandaloneBatch } = await import("../src/scheduler/riskCoordinator");
const { setRuntimeConfigOverrides } = await import(
	"../src/utils/runtimeConfig"
);
const { getTradableBaseSymbols } = await import(
	"../src/system/tradableUniverse"
);
const { discoveryStatus } = await import("../src/marketDiscovery/metrics");
const { setBlacklist } = await import(
	"../tests/system/helpers/legacyPolicyFixture"
);
const realNow = Date.now;
// Persist value semantics across fresh and incremental processes. V8's binary
// object representation can differ for deeply equal object graphs.
function canonical(value: unknown): unknown {
	if (value === undefined) return ["undefined"];
	if (
		typeof value === "number" &&
		(!Number.isFinite(value) || Object.is(value, -0))
	)
		return ["number", Object.is(value, -0) ? "-0" : String(value)];
	if (
		value === null ||
		typeof value === "number" ||
		typeof value === "boolean" ||
		typeof value === "string"
	)
		return value;
	if (Array.isArray(value)) return ["array", value.map(canonical)];
	assert(
		typeof value === "object" &&
			Object.getPrototypeOf(value) === Object.prototype,
		"unexpected view type",
	);
	return [
		"object",
		Object.keys(value)
			.sort()
			.map((k) => [k, canonical((value as Record<string, unknown>)[k])]),
	];
}
const hash = (x: unknown) =>
	createHash("sha256")
		.update(JSON.stringify(canonical(x)))
		.digest("hex");
const results: any[] = [];
let catalogReads = 0;
async function compare(frame: Frame, deny: string[]) {
	Date.now = () => frame.publishedAt;
	const listing = new Map(frame.input.listing);
	client.prototype.getAllContracts = async () => {
		catalogReads++;
		return frame.directory.symbols.map(
			(s) =>
				({
					name: s + "_USDT",
					instId: s + "-USDT-SWAP",
					state: "live",
					status: venue === "binance" ? "TRADING" : "live",
					contractType: "PERPETUAL",
					marginAsset: "USDT",
					quoteAsset: "USDT",
					listedAt: listing.get(s),
				}) as any,
		);
	};
	await getTradableBaseSymbols({ forceRefresh: true });
	await setBlacklist(deny);
	const before = catalogReads;
	const unavailable =
		frame.directory.status !== "available" && !frame.directory.symbols.length;
	if (unavailable)
		assert.equal(frame.selected.length, 0, "selected without directory");
	const variants: any[] = [];
	for (const mode of ["legacy", "shadow", "shared"]) {
		process.env.MARKET_DISCOVERY_MODE = mode;
		setRuntimeConfigOverrides({ MARKET_DISCOVERY_MODE: mode });
		const pool = new CandidatePoolManager({ ...frame.input.config });
		(pool as any).candidatePool = new Map(
			structuredClone(frame.input.previous).map((row) => [row.symbol, row]),
		);
		const quotes = structuredClone([...frame.raw]);
		const unmodified = structuredClone(quotes);
		const coarse = await pool.coarseScan(quotes);
		const poolSymbols = pool.getCandidateSymbols();
		if (unavailable) assert.equal(poolSymbols.length, 0);
		else assert(poolSymbols.length > 0);
		assert(
			!poolSymbols.some((s) => deny.includes(s.replace(/[-_]?USDT$/, ""))),
		);
		const scanner = Object.create(MarketScanner.prototype);
		let connected = true;
		sharedFeeds.current = () => connected;
		scanner.config = { maxScanSymbols: 12, blacklistDiscoveryOnly: true };
		scanner.candidatePoolManager = pool;
		const fine = await scanner.prepareMarketDataForScanUnsafe(quotes);
		assert.equal(fine.length, Math.min(poolSymbols.length, 12));
		if (unavailable) {
			assert.deepEqual(quotes, unmodified);
			assert.deepEqual(coarse.candidates, []);
			assert.deepEqual(fine, []);
			variants.push({ pool: [], order: [], fine: [], calls: [] });
			continue;
		}
		const calls: any[] = [];
		let owner = "scanner";
		const capture = async (
			markets: { symbol: string }[],
			opts?: { marketReadBudgetMs?: number },
		) => {
			calls.push({
				owner,
				markets: structuredClone(markets),
				budgetMs: opts?.marketReadBudgetMs,
			});
			return true;
		};
		Object.assign(quantScans, { ready: async () => true, run: capture });
		quantScans.activate("scanner");
		let processScan!: () => Promise<void>;
		Object.assign(scanner, {
			isRunning: true,
			lifecycleGeneration: 1,
			portfolioSource: false,
			nextScannerStartAt: 0,
			listen: (key: string, fn: any) => {
				if (key === "scanner:process") processScan = () => fn(quotes);
			},
		});
		scanner.setupEventListeners(capture);
		if (mode === "shared") {
			processScan = () => scanner.sharedProcess(quotes);
			connected = false;
			await processScan();
			assert.equal(Number(calls.length), 0);
			connected = true;
		}
		await processScan();
		assert.equal(Number(calls.length), 1);
		assert.deepEqual(calls[0].markets, fine);
		owner = "portfolio";
		scanner.portfolioSource = true;
		scanner.nextScannerStartAt = 0;
		await processScan();
		assert.equal(Number(calls.length), 1);
		owner = "standalone";
		quantScans.activate("standalone");
		const ticket = quantScans.capture("standalone")!;
		await runStandaloneBatch(
			mode === "shared"
				? (markets, options) =>
						quantScans.trigger(
							"standalone",
							quantScans.nextBatch(),
							ticket,
							markets,
							25000,
							options,
						)
				: capture,
			() => true,
		);
		assert.equal(Number(calls.length), 2);
		assert.equal(calls[1].budgetMs, 25000);
		assert.deepEqual(
			calls[1].markets.map((r: any) => r.symbol),
			["BTC", "ETH", "SOL"].filter((s) => !deny.includes(s)),
		);
		if (mode !== "legacy") {
			const batches = (await discoveryStatus()).batches!;
			for (const route of ["scanner", "pool", "standalone", "portfolio"]) {
				const channel = batches.find((c) => c.route === route);
				assert(channel?.latest, route);
				assert.equal(channel.errors, 0, route);
				assert.equal(channel.mismatches, 0, route);
				assert.equal(
					channel.latest.calls,
					["scanner", "standalone"].includes(route) ? 1 : 0,
					route,
				);
				if (route === "scanner" || route === "portfolio")
					assert.deepEqual(
						channel.latest.formal,
						fine.map((r: any) => r.symbol),
					);
			}
		}
		assert.deepEqual(quotes, unmodified);
		const view = { pool: coarse.candidates, order: poolSymbols, fine, calls };
		if (variants.length)
			assert.deepEqual(
				view,
				variants[0],
				mode + " differs on " + frame.snapshotId,
			);
		variants.push(view);
	}
	if (!unavailable) assert.equal(catalogReads, before);
	results.push({
		id: frame.snapshotId,
		excluded: unavailable ? "directory_unavailable" : undefined,
		at: frame.publishedAt,
		deny,
		pool: variants[0].order.length,
		fine: variants[0].fine.length,
		calls: variants[0].calls.map((x: any) => [
			x.owner,
			x.budgetMs,
			x.markets.length,
		]),
		digest: hash(variants[0]),
	});
}
let failures = 0,
	gaps = 0;
const issues: any[] = [];
const sourceHash = createHash("sha256");
for (const f of [
	process.argv[1],
	...readdirSync("src", { recursive: true, encoding: "utf8" })
		.filter((s) => s.endsWith(".ts"))
		.sort()
		.map((s) => join("src", s)),
]) {
	sourceHash.update(readFileSync(f));
}
const build = sourceHash.digest("hex");
const output = join(dir, "routes.json");
const prior = existsSync(output)
	? JSON.parse(readFileSync(output, "utf8"))
	: undefined;
const reuse =
	process.argv[3] === "incremental" &&
	prior?.build === build &&
	prior.from === plan.from &&
	prior.venue === venue &&
	!prior.failures &&
	!prior.gaps;
const segments: Record<string, string> = {};
const files = readdirSync(archive)
	.sort()
	.filter((s) => /^\d{13}-[a-f0-9-]+\.gz$/.test(s));
if (reuse) {
	for (const file of Object.keys(prior.segments)) {
		if (files.includes(file)) continue;
		segments[file] = prior.segments[file];
		results.push(...prior.results.filter((r: any) => r.file === file));
	}
}
let reusedSegments = 0;
for (const file of files) {
	const start = results.length;
	const target = join(temp, file);
	copyFileSync(join(archive, file), target);
	segments[file] = createHash("sha256")
		.update(readFileSync(target))
		.digest("hex");
	if (reuse && prior.segments[file] === segments[file]) {
		results.push(...prior.results.filter((r: any) => r.file === file));
		reusedSegments++;
		unlinkSync(target);
		continue;
	}
	const segment = await readDiscoveryArchive(temp, realNow());
	unlinkSync(target);
	gaps += segment.gaps;
	for (const frame of segment.frames) {
		if (frame.publishedAt < plan.from || frame.publishedAt >= plan.until)
			continue;
		try {
			await compare(frame, []);
			if (!results.at(-1)?.excluded && !results.some((row) => row.deny.length))
				await compare(frame, ["BTC"]);
		} catch (error) {
			failures++;
			issues.push({
				id: frame.snapshotId,
				error: String(error).slice(0, 300),
			});
			console.error(error);
		} finally {
			Date.now = realNow;
		}
	}
	for (let i = start; i < results.length; i++) results[i].file = file;
}
const summary = {
	venue,
	from: plan.from,
	at: Date.now(),
	gaps,
	failures,
	issues,
	checks: results.length,
	excluded: results.filter((r) => r.excluded).length,
	build,
	reusedSegments,
};
writeFileSync(
	output + ".tmp",
	JSON.stringify({ ...summary, segments, results }, null, 2),
);
renameSync(output + ".tmp", output);
console.log(JSON.stringify(summary));
if (failures || gaps || !results.length) process.exitCode = 1;
