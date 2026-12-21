import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { setTimeout as sleep } from "node:timers/promises";
import { createHash } from "node:crypto";
import { auditWindow } from "./discovery-window";
import { readFileSync, writeFileSync, readdirSync, existsSync } from "node:fs";
import { join } from "node:path";
const pair = process.argv.includes("--gate-okx");
const scope = pair ? ["gate", "okx"] : ["gate", "okx", "binance"];
const root = "reports/public-observation";
const json = (path: string) => JSON.parse(readFileSync(path, "utf8"));
const auditErrors = new Map<string, string>();
function audit() {
	const report: any = {
		checked: Date.now(),
		decision: "research_only",
		venues: {},
	};
	for (const venue of scope) {
		const dir = join(root, venue);
		const name = readdirSync(dir)
			.filter((n) => /^plan-\d+\.json$/.test(n))
			.sort()
			.at(-1);
		if (!name) throw Error("missing_plan:" + venue);
		const plan = json(join(dir, name));
		const lines = readFileSync(join(dir, "observations.jsonl"), "utf8")
			.trim()
			.split("\n")
			.filter(Boolean)
			.map((s) => JSON.parse(s))
			.filter((r) => r.started === plan.from);
		const routes = join(dir, "routes.json");
		const audit = auditWindow(
			plan,
			venue,
			lines,
			report.checked,
			existsSync(routes) ? json(routes) : undefined,
		);
		const bench = join(dir, "benchmark.json");
		const stats: any = {};
		if (existsSync(bench)) {
			const data = json(bench);
			for (const mode of ["legacy", "shadow", "shared"]) {
				const runs = (Array.isArray(data.runs) ? data.runs : []).filter((r: any) => r.mode === mode);
				if (!runs.length) continue;
				const avg = (key: string) =>
					runs.reduce((n: number, r: any) => n + r[key], 0) / runs.length;
				stats[mode] = {
					scans: runs.length * runs[0].scans,
					scanP95: avg("scanP95"),
					loopP95: avg("loopP95"),
					schedulerP95: avg("schedulerP95"),
					cpuMs: avg("cpuMs"),
					rssPeak: Math.max(...runs.map((r: any) => r.rss)),
					reads: avg("reads"),
					over100ms: avg("over100ms"),
				};
			}
		}
		const last = lines.at(-1);
		let alive = false;
		if (Number.isSafeInteger(last?.pid) && last.pid > 0) {
			try {
				process.kill(last.pid, 0);
				alive = true;
			} catch {}
		}
		report.venues[venue] = {
			...audit,
			replayWindowPass: audit.replayWindowPass && !auditErrors.has(venue),
			replayError: auditErrors.get(venue),
			stats,
			observer: {
				pid: last?.pid,
				alive,
				latest: last?.at,
				stale:
					!last || report.checked - last.at > (plan.periodMs ?? 300000) * 2,
				until: plan.until,
			},
		};
	}
	writeFileSync(
		join(root, pair ? "audit-gate-okx.json" : "audit.json"),
		JSON.stringify(report, null, 2),
	);
	for (const [venue, r] of Object.entries<any>(report.venues))
		console.log(
			venue,
			r.compared + "/" + r.due,
			"diff",
			r.diffs,
			"limited",
			r.limited,
			"requests",
			r.requests,
			"verifiedRoutes",
			r.routeReplay.verified,
			"poolWindowPass",
			r.poolWindowPass,
		);

	return report;
}
const sequence = process.argv[3] === "--gate-okx" ? undefined : process.argv[3];
if (sequence && !/^series-[0-9]+$/.test(sequence))
	throw Error("invalid_series");
const follow = process.argv[2] === "follow";
const trigger = promisify(execFile);
const fingerprint = () =>
	createHash("sha256")
		.update(readFileSync("scripts/discovery-routes.ts"))
		.digest("hex");
const original = fingerprint();
const quit = () => existsSync(join(root, "STOP_AUDIT"));
if (follow || process.argv[2] === "replay") {
	const start = audit();
	const venues = Object.keys(start.venues);
	const cutoff = Math.max(...venues.map((v) => start.venues[v].observer.until));
	const plans = venues.map((v) => start.venues[v].from);
	for (let i = 0; i < 170 && !quit(); i++) {
		if (fingerprint() !== original) throw Error("route_script_changed");
		const state = audit();
		if (venues.some((v, i) => state.venues[v].from !== plans[i]))
			throw Error("plan_changed");
		for (const v of venues) {
			if (quit()) break;
			try {
				await trigger(
					process.execPath,
					["--import", "tsx", "scripts/discovery-routes.ts", v, "incremental"],
					{ timeout: 600000, windowsHide: true, maxBuffer: 32 * 1024 * 1024 },
				);
				auditErrors.delete(v);
			} catch (error) {
				const message = String(error).slice(0, 250);
				auditErrors.set(v, message);
				console.error(
					"route_audit_failed",
					v,
					new Date().toISOString(),
					message,
				);
			}
		}
		if (sequence && !quit()) {
			const dir = join(root, "gate", sequence);
			if (json(join(dir, "protocol.json")).base.from !== state.venues.gate.from)
				throw Error("series_plan_mismatch");
			try {
				await trigger(
					process.execPath,
					["--import", "tsx", "scripts/discovery-series-report.ts", dir],
					{ timeout: 600000, windowsHide: true, maxBuffer: 32 * 1024 * 1024 },
				);
				const result = json(join(dir, "audit.json"));
				console.log(
					"forward",
					result.valid,
					result.checked,
					result.signals,
					result.cancelled,
					result.complete,
				);
			} catch (error) {
				console.error(
					"forward_audit_failed",
					new Date().toISOString(),
					String(error).slice(0, 300),
				);
				if (!follow) throw error;
			}
		}
		const current = audit();
		if (!follow && auditErrors.size) process.exitCode = 1;
		if (
			!follow ||
			current.checked >= cutoff ||
			venues.every((v) => !current.venues[v].observer.alive)
		)
			break;
		const next = Math.min(cutoff, Date.now() + 3600000);
		while (!quit() && Date.now() < next)
			await sleep(Math.min(30000, next - Date.now()));
	}
} else audit();
