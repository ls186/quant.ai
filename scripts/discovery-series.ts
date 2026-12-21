// One prospective read per closed 15-minute strategy bar. Children cannot send orders.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import {
	readFileSync,
	writeFileSync,
	readdirSync,
	existsSync,
	mkdirSync,
	statSync,
	statfsSync,
} from "node:fs";
import { createHash } from "node:crypto";
const root = resolve("reports/public-observation/gate");
const read = (p: string) => JSON.parse(readFileSync(p, "utf8"));
const base = read(
	join(
		root,
		readdirSync(root)
			.filter((s) => /^plan-\d+\.json$/.test(s))
			.sort()
			.at(-1)!,
	),
);
const run = promisify(execFile);
const id = Date.now();
const period = base.periodMs ?? 300000;
const first = base.from + Math.ceil((id + 30000 - base.from) / period) * period;
const every = 900000;
const slots = Number(process.argv[2] ?? 1);
if (
	period !== 300000 ||
	first >= base.until ||
	!Number.isSafeInteger(slots) ||
	slots < 1 ||
	slots > 672
)
	throw Error("invalid series");
const dir = join(root, "series-" + id);
for (const folder of readdirSync(root).filter((s) => /^series-\d+$/.test(s))) {
	const path = join(root, folder);
	if (
		!existsSync(join(path, "protocol.json")) ||
		existsSync(join(path, "end.json"))
	)
		continue;
	const previous = read(join(path, "protocol.json"));
	try {
		process.kill(previous.pid, 0);
	} catch (e) {
		if ((e as NodeJS.ErrnoException).code === "ESRCH") continue;
		throw e;
	}
	throw Error("series_in_progress");
}
mkdirSync(dir);
const stop = () =>
	existsSync(join(root, "STOP")) || existsSync(join(root, "STOP_FORWARD"));
const digest = () =>
	createHash("sha256")
		.update(
			[
				"scripts/discovery-forward.ts",
				"scripts/discovery-compare.ts",
				"src/quant/strategies.ts",
				"src/quant/rules.ts",
				"src/backtesting/scannerLab/discoveryCompare.ts",
				"src/marketDiscovery/profiles.ts",
				"src/marketDiscovery/archive.ts",
				"src/marketDiscovery/quality.ts",
				"src/scanner/dataAcquisition/discoveryRanking.ts",
			]
				.map((s) => readFileSync(s, "utf8"))
				.join("\n"),
		)
		.digest("hex");
const dates = Array.from({ length: slots }, (_, i) => first + i * every).filter(
	(ts) => ts < base.until,
);
const save = (key: string, data: unknown) =>
	writeFileSync(join(dir, key + ".json"), JSON.stringify(data, null, 2));
const protocol = {
	id,
	pid: process.pid,
	base,
	dates,
	hash: digest(),
	version: "forward-gate-1",
	every,
	requestCap: 48,
	bytesCap: 512 * 1024 * 1024,
};
save("protocol", protocol);
const outcomes: any[] = [];
let bytes = 0;
let reason = "finished";
console.log(dir);
for (const slot of dates) {
	while (!stop() && Date.now() < slot - 20000)
		await sleep(Math.min(5000, slot - 20000 - Date.now()));
	if (stop()) {
		reason = "stopped";
		break;
	}
	if (digest() !== protocol.hash) {
		reason = "version_changed";
		break;
	}
	const disk = statfsSync(dir);
	if (bytes >= protocol.bytesCap || disk.bavail * disk.bsize < 1024 ** 3) {
		reason = "disk_budget";
		break;
	}
	const path = join(dir, String(slot));
	let error = "";
	try {
		if (Date.now() > slot) throw Error("missed_slot");
		await run(
			process.execPath,
			[
				"--import",
				"tsx",
				"scripts/discovery-forward.ts",
				"slot",
				String(slot),
				String(id),
				String(base.from),
			],
			{ timeout: 330000, windowsHide: true },
		);
	} catch (e) {
		error = existsSync(join(path, "failure.json"))
			? read(join(path, "failure.json")).error
			: (e as Error).message.slice(0, 120);
	}
	const requests = existsSync(join(path, "requests.json"))
		? read(join(path, "requests.json"))
		: [];
	if (existsSync(path))
		for (const f of readdirSync(path)) bytes += statSync(join(path, f)).size;
	const denied = requests.some((r: any) => r.status === 451);
	const limited = requests.some((r: any) => [418, 429, 403].includes(r.status));
	const result = existsSync(join(path, "result.json"))
		? read(join(path, "result.json"))
		: null;
	outcomes.push({
		slot,
		requests: requests.length,
		limited,
		error,
		id: result?.samples[0]?.id,
		account: result?.account,
	});
	save("status", { outcomes, bytes });
	console.log(JSON.stringify(outcomes.at(-1)));
	if (denied) {
		reason = "access_denied";
		break;
	}
	if (limited) {
		reason = "exchange_limit";
		break;
	}
	if (
		error &&
		outcomes.length >= 3 &&
		outcomes.slice(-3).every((r) => r.error)
	) {
		reason = "repeated_gap";
		break;
	}
}
save("end", { at: Date.now(), reason, completed: outcomes.length });
