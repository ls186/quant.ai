import { createHash } from "node:crypto";
import { verifyRaw, partialLookup } from "./discovery-raw";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { compareDiscovery } from "../src/backtesting/scannerLab/discoveryCompare";
import { isDeepStrictEqual } from "node:util";
import { pathToFileURL } from "node:url";
const json = (dir: string, key: string) =>
	JSON.parse(readFileSync(join(dir, key + ".json"), "utf8"));
export const digest = () =>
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
export function seriesReport(dir: string, now = Date.now()) {
	const p = json(dir, "protocol");
	const status = existsSync(join(dir, "status.json"))
		? json(dir, "status")
		: { outcomes: [] };
	const end = existsSync(join(dir, "end.json")) ? json(dir, "end") : null;
	const gaps: { slot: number; reason: string }[] = [];
	const inputs: Parameters<typeof compareDiscovery>[0] = [];
	let requests = 0,
		verifiedSymbols = 0,
		signals = 0;
	if (
		p.hash !== digest() ||
		p.requestCap !== 48 ||
		!Number.isSafeInteger(p.id) ||
		p.version !== "forward-gate-1" ||
		p.every !== 900000 ||
		!p.dates.length ||
		p.dates.some(
			(t: number, i: number) =>
				!Number.isSafeInteger(t) ||
				t !== p.dates[0] + i * p.every ||
				t <= p.id ||
				t >= p.base.until,
		)
	)
		throw Error("invalid_protocol");
	if (
		end &&
		(!Number.isSafeInteger(end.at) ||
			end.at < p.id ||
			!Number.isSafeInteger(end.completed) ||
			end.completed < 0 ||
			end.completed > p.dates.length ||
			end.completed !== status.outcomes.length)
	)
		throw Error("invalid_end");
	const cutoff = end ? Math.min(now, end.at) : now;
	if (
		status.outcomes.some(
			(o: any) => !p.dates.includes(o.slot) || o.slot > cutoff,
		)
	)
		throw Error("unknown_or_future_outcome");
	const config = { ...p.base, version: p.version };
	for (const slot of p.dates) {
		const outcomes = status.outcomes.filter((r: any) => r.slot === slot);
		if (slot > cutoff || (!outcomes.length && !end && now < slot + 330000))
			continue;
		const row = outcomes[0];
		requests += row?.requests ?? 0;
		if (
			outcomes.length !== 1 ||
			row.error ||
			row.limited ||
			!row.id ||
			row.requests > p.requestCap
		) {
			gaps.push({ slot, reason: row?.error || "missing_or_duplicate" });
			continue;
		}
		try {
			const path = join(dir, String(slot));
			const input = JSON.parse(
				gunzipSync(readFileSync(join(path, "input.json.gz")), {
					maxOutputLength: 8 * 1024 * 1024,
				}).toString(),
			);
			const x = input.execution;
			const window = json(path, "window");
			const calls = json(path, "requests");
			if (
				calls.length !== row.requests ||
				calls.some(
					(q: any, i: number) =>
						q.at < slot ||
						q.at > slot + 240000 ||
						(i && q.at - calls[i - 1].at < 995) ||
						[403, 418, 429, 451].includes(q.status),
				)
			)
				throw Error("request_mismatch");
			if (
				input.id !== row.id ||
				input.at < slot ||
				input.at >= slot + 90000 ||
				x.at !== input.at ||
				x.from !== slot ||
				x.until !== input.at + 1 ||
				x.exitMs !== 60000 ||
				!isDeepStrictEqual(x, json(path, "evidence")[input.id]) ||
				!isDeepStrictEqual(x.rules, window.rules) ||
				!isDeepStrictEqual(x.config, window.config)
			)
				throw Error("frame_mismatch");
			for (const [k, v] of Object.entries(config))
				if (
					k !== "from" &&
					k !== "until" &&
					(!isDeepStrictEqual(x[k], v) || !isDeepStrictEqual(window[k], v))
				)
					throw Error("protocol_mismatch");
			const single = compareDiscovery([input], config);
			if (!single.account || !isDeepStrictEqual(single.account, row.account))
				throw Error("replay_mismatch");
			const verified = verifyRaw(path, input, config, calls);
			verifiedSymbols += verified.symbols;
			signals += verified.signals;
			inputs.push(input);
		} catch (e) {
			gaps.push({ slot, reason: String(e).slice(0, 100) });
		}
	}
	const excludedSignals = [];
	for (const { slot } of gaps) {
		const path = join(dir, String(slot));
		if (!existsSync(join(path, "requests.json"))) continue;
		try {
			const diagnostic = partialLookup(path, slot, config.slots);
			if (diagnostic) excludedSignals.push(diagnostic);
		} catch {
			/* Missing raw data cannot qualify as a verified signal. */
		}
	}
	const n = inputs.length + gaps.length;
	const result = compareDiscovery(inputs, config);
	return {
		decision: "research_only",
		scheduled: p.dates.length,
		pending: end ? 0 : p.dates.length - n,
		cancelled: end ? p.dates.length - n : 0,
		checked: n,
		valid: inputs.length,
		coverage: n ? inputs.length / n : null,
		gaps,
		requests,
		verifiedSymbols,
		signals,
		excludedSignals,
		end,
		complete:
			n === p.dates.length &&
			!gaps.length &&
			end?.reason === "finished" &&
			end.completed === n,
		validOnly: {
			summary: result.summary,
			account: result.account,
			delta: result.delta,
			displaced: result.displaced,
		},
	};
}
if (
	process.argv[1] &&
	import.meta.url === pathToFileURL(process.argv[1]).href
) {
	const dir = process.argv[2];
	if (!dir) throw Error("expected series directory");
	const result = seriesReport(dir);
	writeFileSync(join(dir, "audit.json"), JSON.stringify(result, null, 2));
	console.log(JSON.stringify(result));
}
