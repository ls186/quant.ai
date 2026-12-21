import { pathToFileURL } from "node:url";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
	compareDiscovery,
	type Experiment,
	type Execution,
} from "../src/backtesting/scannerLab/discoveryCompare";
type Plan = Experiment & {
	environment: string;
	source: string;
	revision: string;
	from: number;
	until: number;
};
type Evidence = Execution & {
	at: number;
	environment: string;
	source: string;
	revision: string;
};
const base = (s: string) => s.toUpperCase().replace(/[-_]?USDT$/, "");

export async function report(
	dir: string,
	plan?: Plan,
	evidence: Record<string, Evidence> = {},
	liveCapture?: (samples: Parameters<typeof compareDiscovery>[0]) => void,
) {
	if (!existsSync(dir))
		return {
			decision: "research_only",
			frames: 0,
			gaps: 0,
			samples: [],
			account: null,
			delta: null,
			reason: "no_archive_samples",
		};
	const { readDiscoveryArchive, replayDiscovery } = await import(
		"../src/marketDiscovery/archive"
	);
	const { issue } = await import("../src/marketDiscovery/quality");
	const { frames, gaps } = await readDiscoveryArchive(
		dir,
		Date.now(),
		!!liveCapture,
	);
	const empty = {
		decision: "research_only",
		frames: frames.length,
		gaps,
		samples: [],
		account: null,
		delta: null,
	};
	if (!frames.length) return { ...empty, reason: "no_archive_samples" };
	if (
		!plan ||
		!plan.source ||
		!plan.environment ||
		!plan.revision ||
		!Number.isSafeInteger(plan.from) ||
		!Number.isSafeInteger(plan.until) ||
		plan.from >= plan.until
	)
		return {
			...empty,
			reason: "specify_frozen_experiment",
			scopes: [
				...new Set(
					frames.map((f) =>
						JSON.stringify([
							f.directory.identity,
							f.source,
							f.revision,
							f.profile,
							f.input.mode,
						]),
					),
				),
			],
		};
	const eligible = frames.filter(
		(f) =>
			f.source === plan.source &&
			f.directory.identity === plan.environment &&
			f.revision === plan.revision &&
			f.profile === "quality-v1" &&
			f.input.mode === "blacklist" &&
			f.publishedAt >= plan.from &&
			f.publishedAt < plan.until,
	);
	const rejected: string[] = [];
	const batches = eligible.flatMap((f) => {
		const replay = replayDiscovery(f);
		const { directory, input, publishedAt: at, snapshotId: id } = f;
		if (
			!replay.matches ||
			!directory.verifiedAt ||
			directory.verifiedAt > at ||
			directory.status !== "available" ||
			!f.complete.visibility
		) {
			rejected.push(id);
			return [];
		}
		const allowed = new Set(input.allowed),
			listed = new Set(directory.symbols),
			listing = new Map(input.listing);
		const checked = new Map(input.rows.map((r) => [r.snapshot.symbol, r]));
		let incomplete = !replay.comparable;
		const rows = f.raw.flatMap((raw) => {
			const symbol = base(raw.symbol);
			if (!allowed.has(symbol) || !listed.has(symbol)) return [];
			const item = checked.get(raw.symbol),
				r = item?.snapshot ?? raw;
			const problem = issue(r, at);
			const estimated = r.quoteVolume24hSource?.includes("estimate");
			if (problem || estimated || !item || !r.receivedAt) incomplete = true;
			return [
				{
					symbol,
					volume: r.quoteVolume24h!,
					change: r.priceChange24h!,
					bid: r.bid,
					ask: r.ask,
					timestamp: r.timestamp,
					receivedAt: r.receivedAt!,
					quoteAt: r.quoteAt,
					quoteReceivedAt: r.quoteReceivedAt,
					listedAt: listing.get(symbol),
					eligible:
						!!item &&
						!problem &&
						!estimated &&
						(!f.excluded[raw.symbol] || f.excluded[raw.symbol] === "ranking"),
				},
			];
		});
		const cfg = input.config,
			x = evidence[id];
		const execution =
			x &&
			x.at === at &&
			x.environment === plan.environment &&
			x.revision === plan.revision &&
			x.source === plan.source
				? x
				: undefined;
		return [
			{
				id,
				at,
				execution,
				rows,
				incomplete,
				previous: input.previous.map((p) => base(p.symbol)),
				ranking: {
					volumeTopN: cfg.discoveryVolumeTopN,
					gainersTopN: cfg.discoveryGainersTopN,
					losersTopN: cfg.discoveryLosersTopN,
					newTopN: cfg.discoveryNewTopN,
					newDays: cfg.discoveryNewDays,
				},
			},
		];
	});
	if (gaps || rejected.length) for (const b of batches) b.incomplete = true;
	liveCapture?.(batches);
	return {
		...compareDiscovery(batches, plan),
		frames: frames.length,
		gaps,
		rejected,
		outside: frames.length - eligible.length,
	};
}
if (
	process.argv[1] &&
	import.meta.url === pathToFileURL(process.argv[1]).href
) {
	const [
		dir = join(".voltagent", "scanner-lab", "discovery"),
		configFile,
		evidenceFile,
	] = process.argv.slice(2);
	const json = (file: string) => JSON.parse(readFileSync(file, "utf8"));
	console.log(
		JSON.stringify(
			await report(
				dir,
				configFile ? json(configFile) : undefined,
				evidenceFile ? json(evidenceFile) : {},
			),
			null,
			2,
		),
	);
}
