// Verify a copied evidence bundle. Do not read or modify the running observers.
import "../tests/system/helpers/safetyPreload.mjs";
import { execFileSync } from "node:child_process";
import {
	cpSync,
	copyFileSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { resolve, join } from "node:path";
import { tmpdir } from "node:os";
import assert from "node:assert/strict";
import { auditWindow } from "./discovery-window";
import { gunzipSync } from "node:zlib";
import { report as replayMarket } from "./discovery-compare";
import { seriesReport } from "./discovery-series-report";
const root = resolve(process.argv[2] ?? "reports/discovery-evidence");
const read = (file: string) => JSON.parse(readFileSync(file, "utf8"));
const summary = read(join(root, "audit.json"));
const temp = mkdtempSync(join(tmpdir(), "discovery-bundle-"));
const verified: any = { checked: summary.checked, venues: {} };
try {
	cpSync("src", join(temp, "src"), {
		recursive: true,
		filter: (p) => !p.includes(".env"),
	});
	const scope = process.argv.includes("--gate-okx")
		? ["gate", "okx"]
		: ["gate", "okx", "binance"];
	assert.deepEqual(Object.keys(summary.venues).sort(), [...scope].sort());
	for (const venue of scope) {
		const origin = join(root, venue);
		const path = join(temp, "reports", "public-observation", venue);
		const archive = join(path, ".voltagent", "scanner-lab", "discovery");
		mkdirSync(archive, { recursive: true });
		const expected = summary.venues[venue];
		const planName = "plan-" + expected.from + ".json";
		const plan = read(join(origin, planName));
		copyFileSync(join(origin, planName), join(path, planName));
		const rows = readFileSync(join(origin, "observations.jsonl"), "utf8")
			.trim()
			.split("\n")
			.map((x) => JSON.parse(x))
			.filter((r) => r.started === plan.from && r.at <= summary.checked);
		const stored = read(join(origin, "routes.json"));
		const files = Object.keys(stored.segments).sort();
		for (const file of files) {
			assert(/^\d{13}-[a-f0-9-]+\.gz$/.test(file));
			copyFileSync(join(origin, file), join(archive, file));
		}
		const replay = (incremental: boolean) => {
			execFileSync(
				process.execPath,
				[
					"--import",
					import.meta.resolve("tsx"),
					resolve("scripts/discovery-routes.ts"),
					venue,
					...(incremental ? ["incremental"] : []),
				],
				{
					cwd: temp,
					windowsHide: true,
					stdio: ["ignore", "ignore", "pipe"],
					timeout: 600000,
				},
			);
			return read(join(path, "routes.json"));
		};
		const full = replay(false);
		assert.deepEqual(full.segments, stored.segments);
		assert.equal(full.build, stored.build);
		assert.deepEqual(full.results, stored.results);
		const checked = auditWindow(plan, venue, rows, summary.checked, full);
		for (const key of [
			"compared",
			"due",
			"diffs",
			"requests",
			"limited",
			"accessDenied",
			"failedRequests",
			"poolWindowPass",
			"replayWindowPass",
			"routeReplay",
			"coverage",
			"issues",
		] as const)
			assert.deepEqual(checked[key], expected[key]);
		assert.equal(checked.routeReplay.missing, 0);
		assert.equal(checked.routeReplay.routeFailures, 0);
		const expired = full.results[0].file;
		assert(files.includes(expired));
		rmSync(join(archive, expired));
		const rotated = replay(true);
		assert.deepEqual(rotated.results, full.results);
		assert.deepEqual(rotated.segments, full.segments);
		assert.equal(rotated.reusedSegments, files.length - 1);
		const invalidated = { ...rotated, build: "different" };
		writeFileSync(join(path, "routes.json"), JSON.stringify(invalidated));
		const changed = replay(true);
		assert.equal(changed.reusedSegments, 0);
		for (const row of changed.results.filter((r: any) => !r.deny.length)) {
			assert.deepEqual(
				row,
				full.results.find((r: any) => r.id === row.id && !r.deny.length),
			);
		}
		assert(!changed.results.some((r: any) => r.file === expired));
		const missing = auditWindow(plan, venue, rows, summary.checked, changed)
			.routeReplay.missing;
		assert(missing > 0);
		verified.venues[venue] = {
			replayed: checked.routeReplay.verified,
			rotated: expired,
			missingAfterVersionChange: missing,
		};
	}
	for (const name of readdirSync(root).filter((f) => /^series-\d+$/.test(f))) {
		const dir = join(root, name);
		const report = seriesReport(dir, summary.checked);
		assert.deepEqual(report, read(join(dir, "audit.json")));
		const market = join(temp, "market");
		mkdirSync(market, { recursive: true });
		const origin = join(root, "gate");
		const stored = read(join(origin, "routes.json"));
		const protocol = read(join(dir, "protocol.json"));
		const gatePlan = read(
			join(origin, "plan-" + summary.venues.gate.from + ".json"),
		);
		assert.deepEqual(protocol.base, gatePlan);
		const evidence = read(join(dir, "status.json"));
		let verifiedInputs = 0;
		for (const row of evidence.outcomes) {
			if (report.gaps.some((g) => g.slot === row.slot)) continue;
			const segment = stored.results.find(
				(r: any) => r.id === row.id && !r.deny.length,
			)?.file;
			assert(
				segment &&
					Object.hasOwn(stored.segments, segment) &&
					/^\d{13}-[a-f0-9-]+\.gz$/.test(segment),
			);
			const file = join(market, segment);
			copyFileSync(join(origin, segment), file);
			const folder = join(dir, String(row.slot));
			const captured = JSON.parse(
				gunzipSync(readFileSync(join(folder, "input.json.gz")), {
					maxOutputLength: 8 * 1024 * 1024,
				}).toString(),
			);
			const plan = read(join(folder, "window.json"));
			const result = await replayMarket(
				market,
				plan,
				read(join(folder, "evidence.json")),
				(batches) => {
					assert.deepEqual(JSON.parse(JSON.stringify(batches)), [captured]);
				},
			);
			assert.deepEqual(result.account, row.account);
			rmSync(file);
			verifiedInputs++;
		}
		assert.equal(verifiedInputs, report.valid);
		verified[name] = {
			verifiedInputs,
			valid: report.valid,
			checked: report.checked,
			verifiedSymbols: report.verifiedSymbols,
		};
	}
	console.log(JSON.stringify(verified, null, 2));
} finally {
	rmSync(temp, { recursive: true, force: true });
}
