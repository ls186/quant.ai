import { gzipSync } from "node:zlib";
// Prospective, isolated Gate experiment. No account, order, model or exchange SDK.
import { join, resolve } from "node:path";
import {
	existsSync,
	readFileSync,
	writeFileSync,
	readdirSync,
	mkdirSync,
} from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { report } from "./discovery-compare";
const root = resolve("reports/public-observation/gate");
const base = JSON.parse(
	readFileSync(
		join(
			root,
			readdirSync(root)
				.filter((s) => /^plan-\d+\.json$/.test(s))
				.sort()
				.at(-1)!,
		),
		"utf8",
	),
);
const series = process.argv[2] === "slot";
const slot = series ? Number(process.argv[3]) : 0;
const seriesId = series ? Number(process.argv[4]) : 0;
if (
	series &&
	(!Number.isSafeInteger(slot) ||
		!Number.isSafeInteger(seriesId) ||
		slot < Date.now() - 5000 ||
		slot > Date.now() + 90000 ||
		slot >= base.until ||
		Number(process.argv[5]) !== base.from)
)
	throw Error("invalid_slot");
const dir = series
	? join(root, "series-" + seriesId, String(slot))
	: join(root, "forward-" + Date.now());
mkdirSync(dir);
process.chdir(dir);
for (const k of Object.keys(process.env))
	if (
		!/^(PATH|TEMP|TMP|HOME|USERPROFILE|SYSTEMROOT|WINDIR|LOCALAPPDATA|COMSPEC)$/i.test(
			k,
		)
	)
		delete process.env[k];
process.env.DATABASE_URL = "file:./research.db";
process.env.TRADING_LOOPS_ENABLED = "false";
const native = globalThis.fetch;
globalThis.fetch = async () => {
	throw Error("external_io_disabled");
};
const { evaluateResearchStrategies, DEFAULT_QUANT_CONFIG } = await import(
	"../src/quant/strategies"
);
const { QUANT_RULE_PROFILES } = await import("../src/quant/rules");
const plan = {
	...base,
	from: series ? slot : Date.now(),
	until: series ? slot + 90000 : Date.now() + 630000,
	version: "forward-gate-1",
	exitMs: 60000,
	config: {
		...DEFAULT_QUANT_CONFIG,
		mode: "multi" as const,
		maxPositions: base.slots,
	},
	rules: QUANT_RULE_PROFILES.standard,
};
const save = (file: string, obj: unknown) =>
	writeFileSync(file + ".json", JSON.stringify(obj, null, 2));
save("plan", plan);
const archive = join(root, ".voltagent/scanner-lab/discovery");
const requests: any[] = [];
let last = 0;
const stop = () =>
	existsSync(join(root, "STOP")) || existsSync(join(root, "STOP_FORWARD"));
async function get(
	path: "contracts" | "candlesticks" | "order_book",
	params: Record<string, string> = {},
) {
	for (let n = 0; ; n++) {
		try {
			return await fetchOnce(path, params);
		} catch (error) {
			const lastRequest = requests.at(-1);
			if (
				n >= 2 ||
				stop() ||
				lastRequest?.status !== 0 ||
				!(error instanceof TypeError || error instanceof DOMException)
			)
				throw error;
			await sleep(1500 * (n + 1));
		}
	}
}
async function fetchOnce(
	path: "contracts" | "candlesticks" | "order_book",
	params: Record<string, string> = {},
) {
	await sleep(Math.max(0, last + 1000 - Date.now()));
	if (stop()) throw Error("stopped");
	if (requests.length >= 48 || (series && Date.now() > slot + 240000))
		throw Error("request_budget");
	last = Date.now();
	const url =
		"https://api.gateio.ws/api/v4/futures/usdt/" +
		path +
		(Object.keys(params).length ? "?" + new URLSearchParams(params) : "");
	const row = { path, params, at: last, status: 0, ms: 0 };
	requests.push(row);
	try {
		const response = await native(url, {
			headers: { "X-Gate-Size-Decimal": "1" },
			signal: AbortSignal.timeout(path === "contracts" ? 45000 : 15000),
			redirect: "error",
		});
		row.status = response.status;
		if (!response.ok) throw Error("http_" + row.status);
		const data = await response.json();
		if (series)
			writeFileSync(
				"raw-" + requests.length + ".json.gz",
				gzipSync(JSON.stringify(data)),
			);
		else save("raw-" + requests.length, data);
		return data;
	} finally {
		row.ms = Date.now() - last;
		save("requests", requests);
	}
}
const entries: any[] = [];
const reads: Record<string, any> = {};
async function book(contract: string) {
	const depth = await get("order_book", { contract, limit: "5" });
	for (const side of ["bids", "asks"])
		depth[side] = depth[side].filter((level: any) => Number(level.s) > 0);
	const age = Date.now() - Number(depth.current) * 1000;
	if (!Number.isFinite(age) || age > 30000 || age < -1000)
		throw Error("stale_depth");
	const bid = Number(depth.bids[0]?.p),
		ask = Number(depth.asks[0]?.p);
	if (
		!(
			ask >= bid &&
			bid > 0 &&
			Number(depth.asks[0]?.s) > 0 &&
			Number(depth.bids[0]?.s) > 0
		)
	)
		throw Error("no_depth");
	return { bid, ask, mid: (bid + ask) / 2, depth, at: Date.now() };
}
async function run() {
	let contracts: any[] | undefined;
	let sample;
	while (!stop() && Date.now() < plan.until) {
		const lastCycle = JSON.parse(
			readFileSync(join(root, "observations.jsonl"), "utf8")
				.trim()
				.split("\n")
				.at(-1)!,
		);
		if (lastCycle.at < plan.from || lastCycle.error) {
			await sleep(2500);
			continue;
		}
		if (
			series &&
			(lastCycle.started !== base.from ||
				lastCycle.due !== slot ||
				lastCycle.cooldown > Date.now())
		)
			throw Error("observer_not_ready");
		const result = await report(
			archive,
			plan,
			{},
			series ? () => {} : undefined,
		);
		if (result.samples.length) {
			sample = result.samples[0] as any;
			break;
		}
		await sleep(3000);
	}
	if (
		!sample ||
		sample.coverage !== 1 ||
		sample.missing.includes("market") ||
		Date.now() - sample.at > 15000
	)
		throw Error("no_fresh_complete_frame");
	plan.until = sample.at + 1;
	save("window", plan);
	save("sample", sample);

	const names = new Set<string>([...sample.A, ...sample.B, ...sample.C]);
	const needs = (name: string) =>
		["A", "B", "C"].some((key) => {
			let elapsed = 0;
			for (const symbol of sample[key]) {
				if (symbol === name) return elapsed <= plan.budgetMs;
				if (reads[symbol]) elapsed += reads[symbol].ms;
			}
			return false;
		});
	for (const name of names) {
		if (!needs(name)) continue;
		if (!/^[A-Z0-9]{1,40}$/.test(name)) throw Error("invalid_symbol");
		const contract = name + "_USDT";
		const t = Date.now();
		const candles = await get("candlesticks", {
			contract,
			interval: "15m",
			limit: "120",
		});
		const trend = await get("candlesticks", {
			contract,
			interval: "1h",
			limit: "60",
		});
		const { signals } = evaluateResearchStrategies(
			name,
			candles,
			trend,
			plan.config,
			sample.at,
			plan.rules,
		);
		const quote = await book(contract);
		const signal = signals.sort((a, b) => b.edgeBps - a.edgeBps)[0];
		const read = (reads[name] = {
			ms: Date.now() - t,
			depth: true,
			signal: null,
		});
		if (signal) {
			contracts ??= (await get("contracts")) as any[];
			const instrument = contracts.find((c: any) => c.name === contract);
			const level =
				signal.side === "long" ? quote.depth.asks[0] : quote.depth.bids[0];
			const unit = Number(instrument?.quanto_multiplier) * Number(level?.p);
			const size = Math.min(Math.floor(plan.notional / unit), Number(level?.s));
			if (!(unit > 0 && Number.isFinite(size))) throw Error("invalid_size");
			entries.push({
				contract,
				quote,
				signal,
				read,
				fill:
					size >= Number(instrument?.order_size_min)
						? (size * unit) / plan.notional
						: 0,
			});
		}
		save("reads", reads);
	}
	for (const { contract, quote, signal, read, fill } of entries) {
		const due = quote.at + plan.exitMs;
		await sleep(Math.max(0, due - Date.now()));
		const exit = await book(contract);
		if (exit.at - due > 15000 || quote.at > signal.expiresAt)
			throw Error("late_quote");
		read.signal = {
			priority: signal.edgeBps,
			fill,
			exitAt: exit.at,
			grossBps:
				(exit.mid / quote.mid - 1) * 10000 * (signal.side === "long" ? 1 : -1),
		};
	}
	const evidence = {
		[sample.id]: {
			...plan,
			at: sample.at,
			reserved: 0,
			otherNet: 0,
			overhead: { A: 0, B: 0, C: 0 },
			reads,
		},
	};
	save("evidence", evidence);
	const result = await report(
		archive,
		plan,
		evidence,
		series
			? (batches) => {
					if (batches.length !== 1 || batches[0].id !== sample.id)
						throw Error("frame_mismatch");
					writeFileSync("input.json.gz", gzipSync(JSON.stringify(batches[0])));
				}
			: undefined,
	);
	if (!result.account) throw Error("incomplete_execution");
	save("result", result);
	console.log(
		JSON.stringify({
			dir,
			requests: requests.length,
			signals: entries.length,
			summary: result.summary,
			account: result.account,
		}),
	);
}
await run().catch((error) => {
	save("failure", { error: String(error) });
	console.error(error);
	process.exitCode = 1;
});
