import {
	observerRequestAllowed,
	primaryOkxTickers,
} from "./discovery-observer-guard";
// Local observation process only. Public market GETs, no server startup, account or order APIs.
import {
	readFileSync,
	mkdirSync,
	existsSync,
	appendFileSync,
	writeFileSync,
} from "node:fs";
import { resolve } from "node:path";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { setTimeout as wait } from "node:timers/promises";
const venues = {
	binance: [
		"https://fapi.binance.com/fapi/v1/exchangeInfo",
		"https://fapi.binance.com/fapi/v1/ticker/24hr",
		"https://fapi.binance.com/fapi/v1/ticker/bookTicker",
	],
	okx: [
		"https://www.okx.com/api/v5/public/instruments?instType=SWAP",
		primaryOkxTickers,
	],
	gate: [
		"https://api.gateio.ws/api/v4/futures/usdt/contracts",
		"https://api.gateio.ws/api/v4/futures/usdt/tickers",
	],
};
const venue = process.argv[2] as keyof typeof venues;
const count = Number(process.argv[3] ?? 1),
	period = Number(process.argv[4] ?? 300);
if (
	!Object.hasOwn(venues, venue) ||
	!Number.isSafeInteger(count) ||
	count < 1 ||
	count > 10080 ||
	!Number.isSafeInteger(period) ||
	period < 60 ||
	period > 3600
)
	throw Error("venue count intervalSeconds");
const root = resolve(
	"reports",
	process.argv[5] === "pilot" ? "public-pilot" : "public-observation",
	venue,
);
mkdirSync(root, { recursive: true });
const stopPath = resolve("reports", "public-observation", venue, "STOP");
if (existsSync(stopPath)) throw Error("observer_stopped");
process.chdir(root);
if (existsSync(".env")) throw Error("unexpected local config");
for (const k of Object.keys(process.env))
	if (
		!/^(PATH|TEMP|TMP|HOME|USERPROFILE|SYSTEMROOT|WINDIR|LOCALAPPDATA|COMSPEC)$/i.test(
			k,
		)
	)
		delete process.env[k];
Object.assign(process.env, {
	EXCHANGE: venue,
	TRADING_ACCOUNT_ID: "public-observation",
	DATABASE_URL: "file:./observer.db",
	TRADING_LOOPS_ENABLED: "false",
	MARKET_GATE_PROFILE_MODE: "off",
	SYMBOL_FILTER_MODE: "blacklist",
	SYMBOL_BLACKLIST: "",
	TRADING_SYMBOLS: "BTC,ETH,SOL",
	SCANNER_SIGNAL_PIPELINE_ENABLED: "false",
	OKX_DNS_FALLBACK_ENABLED: "false",
	MARKET_DISCOVERY_ARCHIVE_MB: "256",
	OKX_API_PASSPHRASE: "public-only",
	[venue.toUpperCase() + "_API_KEY"]: "public-only",
	[venue.toUpperCase() + "_API_SECRET"]: "public-only",
});
const [catalog, , book] = venues[venue];
const native = globalThis.fetch;
let cooldown = 0,
	requests: {
		path: string;
		status: number;
		ms: number;
		bytes: number;
		weight: string | null;
	}[] = [];
globalThis.fetch = async (input, options) => {
	const url = String(input);
	if (
		!observerRequestAllowed(
			venue,
			venues[venue],
			url,
			options?.method ?? "GET",
			requests,
			Date.now() < cooldown,
		)
	)
		throw Error("observer_request_denied");
	const t = Date.now();
	const attempt = {
		host: new URL(url).host,
		primaryTicker: url === primaryOkxTickers,
		transportFailure: false,
		path: new URL(url).pathname,
		status: 0,
		ms: 0,
		bytes: 0,
		weight: null as string | null,
	};
	requests.push(attempt);
	const r = await native(url, {
		method: "GET",
		redirect: "error",
		signal: options?.signal
			? AbortSignal.any([options.signal, AbortSignal.timeout(12000)])
			: AbortSignal.timeout(12000),
	}).catch((e: unknown) => {
		attempt.ms = Date.now() - t;
		const code = (e as { cause?: { code?: string } })?.cause?.code;
		attempt.transportFailure =
			code === "ECONNRESET" ||
			code === "ETIMEDOUT" ||
			code === "UND_ERR_CONNECT_TIMEOUT";
		throw e;
	});
	Object.assign(attempt, {
		status: r.status,
		weight: r.headers.get("x-mbx-used-weight-1m"),
	});
	if (r.status === 451) {
		attempt.ms = Date.now() - t;
		mkdirSync(resolve(stopPath, ".."), { recursive: true });
		writeFileSync(
			stopPath,
			JSON.stringify({
				reason: "public_http_451",
				at: Date.now(),
				path: attempt.path,
			}),
			{ flag: "wx" },
		);
		await r.body?.cancel().catch(() => {});
		throw Error("public_http_451");
	}
	if ([418, 429, 403].includes(r.status)) {
		const retry = r.headers.get("retry-after");
		cooldown = Math.max(
			Date.now() + (r.status === 429 ? 60000 : 3600000),
			retry && /^\d+$/.test(retry)
				? Date.now() + Number(retry) * 1000
				: Date.parse(retry || "") || 0,
		);
	}
	let data: ArrayBuffer;
	try {
		data = await r.arrayBuffer();
		attempt.bytes = data.byteLength;
	} finally {
		attempt.ms = Date.now() - t;
	}
	if (!r.ok) throw Error("public_http_" + r.status);
	const response = new Response(data, {
		headers: { "content-type": "application/json" },
	});
	if (venue === "okx" && (await response.clone().json()).code === "50011") {
		cooldown = Date.now() + 60000;
		throw Error("okx_50011");
	}
	return response;
};
const { createClient } = await import("../src/database/runtimeClient");
const db = createClient({ url: process.env.DATABASE_URL! });
await db.execute(
	"CREATE TABLE IF NOT EXISTS system_config(key TEXT PRIMARY KEY,value TEXT,updated_at TEXT)",
);
const { BinanceClient } = await import("../src/services/binanceClient");
const { OkxClient } = await import("../src/services/okxClient");
const { GateClient } = await import("../src/services/gateClient");
const { BinanceRestPoller } = await import(
	"../src/scanner/dataAcquisition/binanceRestPoller"
);
const { OkxRestPoller } = await import(
	"../src/scanner/dataAcquisition/okxRestPoller"
);
const { GateRestPoller } = await import(
	"../src/scanner/dataAcquisition/gateRestPoller"
);
const client =
	venue === "binance"
		? BinanceClient
		: venue === "okx"
			? OkxClient
			: GateClient;
client.prototype.getAllContracts = async () => {
	const raw = await (await fetch(catalog)).json();
	if (venue === "binance")
		return raw.symbols
			.filter((x: any) => x.symbol.endsWith("USDT"))
			.map((x: any) => ({
				...x,
				name: x.symbol.slice(0, -4) + "_USDT",
				listedAt: x.onboardDate,
			}));
	if (venue === "okx")
		return raw.data
			.filter((x: any) => x.instId.endsWith("-USDT-SWAP") && x.state === "live")
			.map((x: any) => ({
				...x,
				name: x.instId.replace("-USDT-SWAP", "_USDT"),
				status: x.state,
				listedAt: Number(x.listTime),
			}));
	return raw.filter((x: any) => !x.in_delisting && x.name.endsWith("_USDT"));
};
const poller =
	venue === "binance"
		? new BinanceRestPoller()
		: venue === "okx"
			? new OkxRestPoller()
			: new GateRestPoller();
const { getTradableBaseSymbols } = await import(
	"../src/system/tradableUniverse"
);
const { CandidatePoolManager } = await import(
	"../src/scanner/dataAcquisition/candidatePoolManager"
);
const { discoveryArchive } = await import("../src/marketDiscovery/archive");
const { discoveryStatus } = await import("../src/marketDiscovery/metrics");
const { setRuntimeConfigOverrides } = await import(
	"../src/utils/runtimeConfig"
);

const mgr = new CandidatePoolManager(),
	quality = new CandidatePoolManager();
const loop = monitorEventLoopDelay({ resolution: 10 });
loop.enable();
const resume = process.argv[5] === "resume";
const previous = resume
	? JSON.parse(
			readFileSync("observations.jsonl", "utf8").trim().split("\n").at(-1)!,
		)
	: null;
const started = resume ? previous.started : Date.now();
let first = 0;
if (resume) {
	if (
		!Number.isSafeInteger(started) ||
		!Number.isSafeInteger(previous.pid) ||
		previous.pid <= 0 ||
		previous.venue !== venue ||
		!Number.isSafeInteger(previous.index) ||
		previous.index < 0
	)
		throw Error("invalid_resume");
	try {
		process.kill(previous.pid, 0);
		throw Error("observer_already_running");
	} catch (e) {
		if ((e as NodeJS.ErrnoException).code !== "ESRCH") throw e;
	}
	first = previous.index + 1;
	cooldown = previous.cooldown ?? 0;
	if (
		first >= count ||
		previous.due !== started + previous.index * period * 1000
	)
		throw Error("invalid_interval");
}

const plan = {
	environment: (await import("../src/quant/environment")).quantEnvironment().id,
	source: "execution",
	from: started,
	periodMs: period * 1000,
	until: started + period * count * 1000,
	version: "observation-v1",
	fixed: ["BTC", "ETH", "SOL", "XRP", "DOGE", "ADA"],
	limit: 6,
	budgetMs: 25000,
	feeBps: 5,
	slippageBps: 2,
	slots: 3,
	notional: 100,
	blockMs: 86400000,
};
if (resume) {
	const stored = JSON.parse(readFileSync("plan-" + started + ".json", "utf8"));
	for (const [key, value] of Object.entries(plan)) {
		if (key === "periodMs" && stored[key] === undefined) continue;
		if (JSON.stringify(stored[key]) !== JSON.stringify(value))
			throw Error("changed_plan_" + key);
	}
	if (stored.revision !== plan.environment + ":live|0")
		throw Error("changed_scope");
	appendFileSync(
		"restarts.jsonl",
		JSON.stringify({
			at: Date.now(),
			started,
			first,
			previousPid: previous.pid,
			pid: process.pid,
			cooldown,
		}) + "\n",
	);
} else
	writeFileSync(
		"plan-" + started + ".json",
		JSON.stringify(
			{ ...plan, revision: plan.environment + ":live|0" },
			null,
			2,
		),
	);
for (
	let i = first;
	i < count && !existsSync("STOP") && !existsSync(stopPath);
	i++
) {
	const due = started + i * period * 1000;
	while (due > Date.now() && !existsSync("STOP") && !existsSync(stopPath))
		await wait(Math.min(5000, due - Date.now()));
	if (existsSync("STOP") || existsSync(stopPath)) break;
	const at = Date.now(),
		cpu = process.cpuUsage();
	requests = [];
	const report: Record<string, unknown> = {
		venue,
		started,
		at,
		index: i,
		due,
		pid: process.pid,
		resumed: resume,
		requests,
	};
	try {
		if (at < cooldown || at - due >= period * 1000)
			throw Error("cooldown_or_missed");
		Object.assign(process.env, {
			MARKET_DISCOVERY_MODE: "shadow",
			MARKET_DISCOVERY_CAPTURE: "false",
			MARKET_DISCOVERY_QUALITY: "compat-v1",
		});
		setRuntimeConfigOverrides({ MARKET_DISCOVERY_MODE: "shadow" });
		const contracts = await getTradableBaseSymbols();
		if (!contracts.length) throw Error("empty_catalog");
		const rows = await (poller as any).fetchMarketSnapshots();
		if (!rows.length) throw Error("empty_ticker");
		const t = performance.now();
		const pool = await mgr.coarseScan(rows);
		const status = await discoveryStatus();
		const channel = status.batches?.find((c) => c.route === "pool");
		Object.assign(report, {
			contracts: contracts.length,
			observed: rows.length,
			selected: pool.candidates.map((r) => r.symbol),
			shadowMs: performance.now() - t,
			diff: channel?.latest?.diff,
			shadowReady: channel?.latest?.status === "ready",
		});
		if (book) {
			const quotes = new Map<string, any>(
				(await (await fetch(book)).json()).map((q: any) => [q.symbol, q]),
			);
			const received = Date.now();
			for (const r of rows) {
				const q = quotes.get(r.symbol.replace("_", ""));
				if (q?.time)
					Object.assign(r, {
						bid: Number(q.bidPrice),
						ask: Number(q.askPrice),
						quoteAt: q.time,
						quoteReceivedAt: received,
					});
			}
		}
		Object.assign(process.env, {
			MARKET_DISCOVERY_MODE: "shared",
			MARKET_DISCOVERY_CAPTURE: "true",
			MARKET_DISCOVERY_QUALITY: "quality-v1",
		});
		setRuntimeConfigOverrides({ MARKET_DISCOVERY_MODE: "shared" });
		const begin = performance.now();
		const evaluated = await quality.coarseScan(rows);
		Object.assign(report, {
			qualityMs: performance.now() - begin,
			qualitySelected: evaluated.candidates.map((r) => r.symbol),
			snapshotId: quality.fineSnapshot(
				rows.find((r: any) => r.symbol === evaluated.candidates[0]?.symbol) ??
					rows[0],
			).snapshotId,
		});
		await discoveryArchive.flush();
		report.archive = { ...discoveryArchive.stats };
	} catch (e) {
		report.error = String(e).slice(0, 180);
	}
	await wait(25);
	Object.assign(report, {
		elapsed: Date.now() - at,
		cpu: process.cpuUsage(cpu),
		rss: process.memoryUsage().rss,
		eventLoopP95: loop.percentile(95) / 1e6,
		eventLoopMax: loop.max / 1e6,
		cooldown,
	});
	loop.reset();
	appendFileSync("observations.jsonl", JSON.stringify(report) + "\n");
}
db.close();
loop.disable();
