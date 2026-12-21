import {
	mkdir,
	readdir,
	stat,
	readFile,
	rename,
	writeFile,
	unlink,
} from "node:fs/promises";
import { join } from "node:path";
import { gzip, gunzip } from "node:zlib";
import { promisify } from "node:util";
import { isDeepStrictEqual } from "node:util";
import { randomUUID } from "node:crypto";
import { selectPool, type PoolInput } from "./selection";
import type { MarketSnapshot } from "../scanner/types";
import type { CandidateEntry } from "../scanner/dataAcquisition/candidatePoolManager";
import type { cachedDirectory } from "../system/tradableUniverse";
const pack = promisify(gzip),
	unpack = promisify(gunzip);
const root = join(".voltagent", "scanner-lab", "discovery");
const version = "discovery-v1";
export const captureEnabled = () =>
	process.env.MARKET_DISCOVERY_CAPTURE === "true";
export interface DiscoveryRecord {
	snapshotId: string;
	source: string;
	profile: string;
	revision: string;
	publishedAt: number;
	directory: ReturnType<typeof cachedDirectory>;
	raw: readonly MarketSnapshot[];
	input: PoolInput;
	selected: readonly CandidateEntry[];
	excluded: Record<string, string>;
}
function serialize(r: DiscoveryRecord) {
	const { listing, allowed, anchors, ...rest } = r.input;
	const evidence = r.input.rows.map((i) => i.snapshot);
	const complete = {
		directory: r.directory.status === "available",
		visibility:
			r.raw.length > 0 &&
			r.raw.every(
				(s) =>
					!!s.receivedAt &&
					!!s.timestamp &&
					s.receivedAt <= r.publishedAt &&
					s.timestamp <= r.publishedAt,
			),
		quotes:
			evidence.length > 0 &&
			evidence.every(
				(s) =>
					!!s.bid &&
					!!s.ask &&
					s.bid > 0 &&
					s.bid <= s.ask &&
					Number.isFinite(s.quoteVolume24h),
			) &&
			!Object.values(r.excluded).some((v) =>
				[
					"missing_quote",
					"invalid_quote",
					"stale_quote",
					"quote_budget",
					"missing_turnover",
					"stale_price",
					"eligibility_changed",
				].includes(v),
			),
		depth: false,
	};
	return {
		...r,
		version,
		complete,
		coverage: {
			observed: r.raw.length,
			evaluated: rest.rows.length,
			selected: r.selected.length,
		},
		input: {
			...rest,
			listing: [...listing],
			allowed: [...allowed],
			anchors: [...anchors],
		},
	};
}
type Frame = ReturnType<typeof serialize>;
export function replayDiscovery(frame: Frame, asOf = Date.now()) {
	if (
		frame?.version !== version ||
		!Array.isArray(frame.raw) ||
		!frame.input?.rows ||
		!frame.directory ||
		!frame.source ||
		!frame.revision ||
		!frame.snapshotId ||
		!Number.isFinite(frame.publishedAt) ||
		frame.publishedAt > asOf
	)
		throw Error("incomplete_discovery");
	const { listing, allowed, anchors, ...rest } = frame.input;
	const selected = selectPool({
		...rest,
		listing: new Map(listing),
		allowed: new Set(allowed),
		anchors: new Set(anchors),
	});
	const matches = isDeepStrictEqual(
		JSON.parse(JSON.stringify(selected)),
		JSON.parse(JSON.stringify(frame.selected)),
	);
	const visible = (r: MarketSnapshot) =>
		[
			r.receivedAt,
			r.timestamp,
			r.quoteReceivedAt ?? r.receivedAt,
			r.quoteAt ?? r.timestamp,
		].every((t) => !!t && t <= frame.publishedAt);
	const comparable =
		matches &&
		frame.complete?.quotes === true &&
		frame.complete.visibility &&
		frame.complete.directory &&
		!!frame.directory.verifiedAt &&
		frame.directory.verifiedAt <= frame.publishedAt &&
		frame.directory.status === "available" &&
		frame.raw.length > 0 &&
		frame.raw.every(visible) &&
		rest.rows.every(
			({ snapshot: s }) =>
				visible(s) &&
				!!s.bid &&
				!!s.ask &&
				s.bid > 0 &&
				s.bid <= s.ask &&
				Number.isFinite(s.quoteVolume24h),
		);
	return { selected, matches, comparable, depthComparable: false };
}
async function files(dir: string) {
	await mkdir(dir, { recursive: true, mode: 0o700 });
	return (await readdir(dir))
		.filter((n) => /^\d{13}-[a-f0-9-]+\.gz$/.test(n))
		.sort();
}
type Segment = { base: Frame; deltas: Partial<Frame>[]; gaps: number };
export class DiscoveryArchive {
	private segment?: Segment;
	private segmentBytes = 0;
	private file = "";
	private queue: Promise<void> = Promise.resolve();
	private missing = 0;
	private pending = 0;
	readonly stats = { written: 0, dropped: 0, bytes: 0, rotations: 0 };
	constructor(
		private dir = root,
		private bytes = 64 * 1024 * 1024,
		private interval = 12,
		private capacity = 4,
	) {}
	private gap() {
		this.missing++;
		this.stats.dropped++;
		this.segment = undefined;
		this.segmentBytes = 0;
	}
	enqueue(record: DiscoveryRecord) {
		if (this.pending >= this.capacity) {
			this.gap();
			return;
		}
		try {
			const frame = structuredClone(serialize(record));
			this.pending++;
			this.queue = this.queue
				.then(() => this.save(frame))
				.catch(() => this.gap())
				.finally(() => {
					this.pending--;
				});
		} catch {
			this.gap();
		}
	}
	flush() {
		return this.queue;
	}
	private async save(frame: Frame) {
		const names = await files(this.dir);
		const prev = this.segment;
		const rotate =
			!prev ||
			prev.base.revision !== frame.revision ||
			this.missing > 0 ||
			prev.deltas.length >= this.interval - 1 ||
			prev.base.source !== frame.source ||
			prev.base.profile !== frame.profile;
		const next: Segment = rotate
			? { base: frame, deltas: [], gaps: this.missing }
			: { ...prev, deltas: [...prev.deltas] };
		const gaps = this.missing;
		if (rotate) this.file = Date.now() + "-" + randomUUID() + ".gz";
		else {
			const delta = Object.fromEntries(
				Object.entries(frame).filter(
					([key, v]) =>
						JSON.stringify(next.base[key as keyof Frame]) !== JSON.stringify(v),
				),
			);
			next.deltas.push(delta);
		}
		const serialized = JSON.stringify(next);
		if (Buffer.byteLength(serialized) > 64 * 1024 * 1024)
			throw Error("segment_too_large");
		const data = await pack(serialized);
		if (data.length > this.bytes) throw Error("archive_full");
		const path = join(this.dir, this.file);
		try {
			await writeFile(path + ".tmp", data, { mode: 0o600 });
			await rename(path + ".tmp", path);
		} finally {
			await unlink(path + ".tmp").catch(() => {});
		}
		const prevBytes = this.segment ? this.segmentBytes : 0;
		this.segment = next;
		this.segmentBytes = data.length;
		this.missing -= gaps;
		this.stats.written++;
		this.stats.bytes = Math.max(0, this.stats.bytes - prevBytes + data.length);
		let total = data.length;
		for (const name of names.reverse()) {
			if (name === this.file) continue;
			const oldPath = join(this.dir, name);
			try {
				const size = (await stat(oldPath)).size;
				total += size;
				if (total > this.bytes) {
					await unlink(oldPath);
					this.stats.bytes = Math.max(0, this.stats.bytes - size);
					this.stats.rotations++;
				}
			} catch {}
		}
	}
}
export const discoveryArchive = new DiscoveryArchive(
	root,
	Math.min(
		1024,
		Math.max(1, Number(process.env.MARKET_DISCOVERY_ARCHIVE_MB) || 64),
	) *
		1024 *
		1024,
);
export async function readDiscoveryArchive(
	dir = root,
	asOf = Date.now(),
	latestSegmentOnly = false,
) {
	const frames: Frame[] = [];
	let gaps = 0;
	const segments = await files(dir);
	for (const file of latestSegmentOnly ? segments.slice(-1) : segments) {
		try {
			const segment: Segment = JSON.parse(
				(
					await unpack(await readFile(join(dir, file)), {
						maxOutputLength: 64 * 1024 * 1024,
					})
				).toString(),
			);
			gaps += segment.gaps || 0;
			for (const patch of [{}, ...segment.deltas]) {
				const frame = { ...segment.base, ...patch };
				if (frame.publishedAt > asOf) continue;
				replayDiscovery(frame, asOf);
				frames.push(frame);
			}
		} catch {
			gaps++;
		}
	}
	return { frames: frames.sort((a, b) => a.publishedAt - b.publishedAt), gaps };
}
