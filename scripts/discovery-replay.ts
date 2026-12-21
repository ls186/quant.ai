/** Offline coarse selection audit. No scanner process, network, database or current policy. */
import {
	readDiscoveryArchive,
	replayDiscovery,
} from "../src/marketDiscovery/archive";
const [directory, cutoff] = process.argv.slice(2);
const asOf = cutoff === undefined ? Date.now() : Number(cutoff);
if (!Number.isSafeInteger(asOf) || asOf <= 0)
	throw Error("Expected an epoch millisecond cutoff");
const { frames, gaps } = await readDiscoveryArchive(directory, asOf);
const batches = frames.map((frame) => {
	const { matches, comparable, depthComparable, selected } = replayDiscovery(
		frame,
		asOf,
	);
	return {
		snapshotId: frame.snapshotId,
		source: frame.source,
		profile: frame.profile,
		environment: frame.directory.identity,
		revision: frame.revision,
		publishedAt: frame.publishedAt,
		coverage: frame.coverage,
		complete: frame.complete,
		matches,
		comparable,
		depthComparable,
		selected: selected.map((row) => row.symbol),
		excluded: frame.excluded,
	};
});
const mismatches = batches.filter((b) => !b.matches).length;
console.log(
	JSON.stringify(
		{
			asOf,
			gaps,
			mismatches,
			comparable: batches.filter((b) => b.comparable).length,
			batches,
		},
		null,
		2,
	),
);
if (gaps || mismatches) process.exitCode = 1;
