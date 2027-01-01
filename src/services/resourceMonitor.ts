import { readFile, statfs } from "node:fs/promises";
import { getProcessHealthSnapshot } from "../utils/processHealth";
import type { sendNotification } from "./notificationService";

type Count = () => number | null;
type WindowStats = { seriesPoints: number; seriesKeys: number; hl20Keys: number };
type CacheStats = { candleKeys: number; tickerKeys: number };
type Sources = {
	windows?: () => WindowStats | undefined;
	sharedCache?: () => CacheStats;
	scannerCache?: () => CacheStats;
	blockedDecisionKeys?: Count;
	cleanupBacklog?: () => {
		updatedAt: number; failed: boolean; lastFailureAt?: number | null; backlogRows: number | null; eligibleRows: number | null;
	} | null;
};

function readStats<T>(provider?: () => T) {
	try { return provider?.(); } catch { return undefined; }
}

function cacheSample(providers: Sources) {
	const windows = readStats(providers.windows);
	const shared = readStats(providers.sharedCache);
	const scanner = readStats(providers.scannerCache);
	return {
		cachePoints: count(() => windows?.seriesPoints ?? null),
		seriesKeys: count(() => windows?.seriesKeys ?? null),
		hl20Keys: count(() => windows?.hl20Keys ?? null),
		sharedCandleKeys: count(() => shared?.candleKeys ?? null),
		sharedTickerKeys: count(() => shared?.tickerKeys ?? null),
		scannerCandleKeys: count(() => scanner?.candleKeys ?? null),
		scannerTickerKeys: count(() => scanner?.tickerKeys ?? null),
		blockedDecisionKeys: count(providers.blockedDecisionKeys),
	};
}
const sources: Sources = {};

// Only read in-memory counters. Neither the sampler nor the API queries the DB.
export function registerResourceSources(providers: Sources) {
	Object.assign(sources, providers);
}

function count(provider?: Count) {
	try {
		const value = provider?.();
		return value != null && Number.isSafeInteger(value) && value >= 0 ? value : null;
	} catch {
		return null;
	}
}

type Disk = { blocks: number; bsize: number; bavail: number; bfree: number };

export function hostMetrics(disk: Disk | null, mem: string, vm: string) {
	const valid = disk && disk.blocks > 0 && disk.bsize > 0 &&
		disk.bavail >= 0 && disk.bavail <= disk.bfree && disk.bfree <= disk.blocks;
	const used = valid ? disk.blocks - disk.bfree : 0;
	const available = count(() => Number(/^MemAvailable:[ \t]+(\d+)[ \t]+kB[ \t]*$/m.exec(mem)?.[1]));
	return {
		// Like df, exclude reserved blocks from space available to the service.
		diskUsedPct: valid && used + disk.bavail > 0 ? used / (used + disk.bavail) * 100 : null,
		diskFreeGB: valid ? disk.bavail * disk.bsize / 1e9 : null,
		availableMiB: available === null ? null : available / 1024,
		swapIn: count(() => Number(/^pswpin[ \t]+(\d+)$/m.exec(vm)?.[1])),
		swapOut: count(() => Number(/^pswpout[ \t]+(\d+)$/m.exec(vm)?.[1])),
	};
}

// /proc/diskstats fields 1, 4, 5 and 8 after major, minor and device.
// Count whole disks only, never their partitions or overlaid device mappers.
export function parseDiskStats(text: string) {
	const disks = new Map<string, { reads: number; readMs: number; writes: number; writeMs: number }>();
	for (const line of text.split("\n")) {
		const fields = line.trim().split(/\s+/);
		if (fields.length < 14 || !/^(?:[hsv]d[a-z]+|xvd[a-z]+|nvme\d+n\d+|mmcblk\d+)$/.test(fields[2])) continue;
		const values = [3, 6, 7, 10].map(i => Number(fields[i]));
		if (!values.every(n => Number.isSafeInteger(n) && n >= 0)) continue;
		const [reads, readMs, writes, writeMs] = values;
		disks.set(fields.slice(0, 3).join(":"), { reads, readMs, writes, writeMs });
	}
	return disks;
}

type DiskIo = ReturnType<typeof parseDiskStats>;
function diskInterval(current?: DiskIo, previous?: DiskIo) {
	const unknown = { diskReads: null, diskWrites: null, diskReadAwaitMs: null, diskWriteAwaitMs: null };
	if (!current?.size || !previous || current.size !== previous.size) return unknown;
	let reads = 0, writes = 0, readMs = 0, writeMs = 0;
	for (const [key, now] of current) {
		const before = previous.get(key);
		if (!before || now.reads < before.reads || now.writes < before.writes ||
			now.readMs < before.readMs || now.writeMs < before.writeMs) return unknown;
		reads += now.reads - before.reads;
		writes += now.writes - before.writes;
		readMs += now.readMs - before.readMs;
		writeMs += now.writeMs - before.writeMs;
	}
	return {
		diskReads: reads, diskWrites: writes,
		diskReadAwaitMs: reads ? readMs / reads : null,
		diskWriteAwaitMs: writes ? writeMs / writes : null,
	};
}

async function collect() {
	const proc = (file: string) => process.platform === "linux" ? readFile(file, "utf8").catch(() => "") : "";
	const [disk, mem, vm, io] = await Promise.all([
		statfs("/").catch(() => null), proc("/proc/meminfo"), proc("/proc/vmstat"), proc("/proc/diskstats"),
	]);
	const raw = process.memoryUsage();
	const { memory, eventLoopDelay } = getProcessHealthSnapshot(raw);
	return {
		...hostMetrics(disk, mem, vm),
		...(io && { diskIo: parseDiskStats(io) }),
		rssMB: raw.rss / 1e6,
		heapUsedMiB: memory.heapUsedMb,
		externalMiB: memory.externalMb,
		loopP99Ms: eventLoopDelay.samples ? eventLoopDelay.p99Ms : null,
		loopMaxMs: eventLoopDelay.samples ? eventLoopDelay.maxMs : null,
	};
}

type Reading = Awaited<ReturnType<typeof collect>>;
const defaults = {
	diskUsedPct: ["DISK_USED_PCT", 85, 90],
	diskFreeGB: ["DISK_FREE_GB", 2, 1],
	availableMiB: ["AVAILABLE_MIB", 768, 384],
	rssMB: ["RSS_MB", 800, 1000],
	backlogHours: ["BACKLOG_HOURS", 2, 6],
} as const;
type Metric = keyof typeof defaults;
const metrics = Object.keys(defaults) as Metric[];
type Severity = "yellow" | "red";
type Limits = Record<Metric, { yellow: number; red: number }>;

export function resourceConfig(env: Record<string, string | undefined>) {
	const thresholds = {} as Limits;
	for (const key of metrics) {
		const [suffix, yellow, red] = defaults[key];
		const y = Number(env[`RESOURCE_${suffix}_YELLOW`] ?? yellow);
		const r = Number(env[`RESOURCE_${suffix}_RED`] ?? red);
		const valid = Number.isFinite(y) && Number.isFinite(r) && y > 0 && r > 0 &&
			(red > yellow ? r > y : r < y) && (key !== "diskUsedPct" || r <= 100);
		thresholds[key] = valid ? { yellow: y, red: r } : { yellow, red };
	}
	const minutes = Number(env.RESOURCE_INTERVAL_MINUTES);
	const intervalMs = (Number.isInteger(minutes) && minutes >= 5 && minutes <= 10 ? minutes : 5) * 60_000;
	return { thresholds, intervalMs };
}

function delta(current: number | null, previous?: number | null) {
	return current != null && previous != null && current >= previous ? current - previous : null;
}

type Sample = Omit<Reading, "swapIn" | "swapOut" | "diskIo"> & ReturnType<typeof diskInterval> & ReturnType<typeof cacheSample> & {
	at: number;
	swapInPages: number | null;
	swapOutPages: number | null;
	cleanupUpdatedAt: number | null;
	cleanupCandidates: number | null;
	cleanupTruncated: boolean | null;
	cleanupBacklog: number | null;
	backlogHours: number | null;
};

const hour = 3_600_000;

export class ResourceMonitor {
	private readonly history: Sample[] = [];
	private readonly alerts: Partial<Record<Metric, Severity>> = {};
	private previous?: Reading;
	private backlogSince?: number;
	private lastCleanupAt = -1;
	private lastFailureAt = -1;

	private cleanupSample(at: number, continuous: boolean) {
		const stats = readStats(this.providers.cleanupBacklog);
		const unknown = { cleanupUpdatedAt: null, cleanupCandidates: null, cleanupTruncated: null,
			cleanupBacklog: null, backlogHours: null };
		const updated = count(() => stats?.updatedAt ?? null);
		// Allow one full hourly pass plus jitter even if faster report-only passes pause. Keep the high-water mark across gaps.
		const maxAge = 90 * 60_000;
		if (!continuous) this.backlogSince = undefined;
		if (!stats || updated === null || updated > at || at - updated >= maxAge || updated < this.lastCleanupAt) {
			this.backlogSince = undefined;
			return unknown;
		}
		// A failed pass and its retry may both finish between two monitor ticks.
		const failure = count(() => stats.lastFailureAt ?? null);
		if (failure !== null && failure > this.lastFailureAt) {
			this.backlogSince = undefined;
			this.lastFailureAt = failure;
		}
		if (updated < this.lastFailureAt) return unknown;
		const previous = this.lastCleanupAt;
		this.lastCleanupAt = updated;
		const candidates = count(() => stats.backlogRows);
		if (stats.failed || candidates === null || candidates > 501) {
			this.backlogSince = undefined;
			return unknown;
		}
		const truncated = candidates === 501;
		const eligible = count(() => stats.eligibleRows);
		const last = this.history.at(-1);
		if (previous === updated && (!continuous || last?.cleanupUpdatedAt !== updated ||
			last.cleanupCandidates !== candidates || last.cleanupBacklog !== eligible)) {
			this.backlogSince = undefined;
			return unknown;
		}
		const backlog = eligible === null || eligible > candidates || (truncated && eligible === 0) ? null : eligible;
		if (!backlog || updated - previous >= maxAge) this.backlogSince = undefined;
		if (backlog) this.backlogSince ??= updated;
		return {
			cleanupUpdatedAt: updated, cleanupCandidates: candidates, cleanupTruncated: truncated,
			cleanupBacklog: backlog,
			backlogHours: backlog === null ? null : (updated - (this.backlogSince ?? updated)) / hour,
		};
	}
	private timer?: ReturnType<typeof setInterval>;
	private busy = false;

	constructor(
		private readonly config: ReturnType<typeof resourceConfig>,
		private readonly providers: Sources,
		private readonly read = collect,
	) {}

	start(notify: typeof sendNotification) {
		if (this.timer) return;
		const tick = () => {
			if (this.busy) return;
			this.busy = true;
			void this.read().then(reading => {
				if (this.timer === timer) this.record(reading, Date.now(), notify);
			}).catch(() => {
				// A failed collection is a gap, never a recovery.
				this.previous = undefined;
				this.backlogSince = undefined;
			}).finally(() => { this.busy = false; });
		};
		const timer = setInterval(tick, this.config.intervalMs);
		this.timer = timer;
		timer.unref();
		tick();
	}

	stop() {
		clearInterval(this.timer);
		this.timer = undefined;
	}

	record(reading: Reading, at: number, notify: typeof sendNotification) {
		const last = this.history.at(-1);
		const continuous = last && at > last.at && at - last.at < 2 * this.config.intervalMs;
		const previous = continuous ? this.previous : undefined;
		const { swapIn, swapOut, diskIo, ...gauges } = reading;
		const cleanup = this.cleanupSample(at, !!continuous);
		const sample: Sample = {
			...gauges, at, ...cleanup,
			...cacheSample(this.providers),
			...diskInterval(diskIo, previous?.diskIo),
			swapInPages: delta(swapIn, previous?.swapIn),
			swapOutPages: delta(swapOut, previous?.swapOut),
		};
		this.previous = reading;
		this.history.push(sample);
		if (this.history.length > 288) this.history.shift();

		for (const key of metrics) {
			const value = sample[key];
			if (value === null || !Number.isFinite(value)) continue;
			const { yellow, red } = this.config.thresholds[key];
			const reached = (limit: number) => red > yellow ? value >= limit : value <= limit;
			const next = reached(red) ? "red" : reached(yellow) ? "yellow" : undefined;
			const prior = this.alerts[key];
			if (next === prior) continue;
			// After a gap, a still-positive backlog cannot prove recovery or downgrade.
			if (key === "backlogHours" && cleanup.cleanupBacklog && prior && next !== "red") continue;
			if (next) this.alerts[key] = next;
			else delete this.alerts[key];
			const severity = next ?? "recovered";
			void Promise.resolve().then(() => notify({
				type: "system.resource",
				level: (next ?? prior) === "red" ? "error" : "warn",
				title: `资源监控 ${key} ${severity}`,
				message: `${key}=${Number(value.toFixed(3))} (${prior ?? "normal"} → ${severity}, yellow=${yellow}, red=${red})`,
				data: { key, value, severity, yellow, red, at },
			})).catch(() => {});
		}
	}

	snapshot(includeHistory = false) {
		const latest = this.history.at(-1) ?? null;
		const recent = this.history.filter(s => latest && latest.at - s.at < hour);
		const low = (key: "rssMB" | "heapUsedMiB" | "externalMiB") =>
			recent.length ? Math.min(...recent.map(s => s[key])) : null;
		return {
			...this.config, latest, alerts: { ...this.alerts },
			low1h: { rssMB: low("rssMB"), heapUsedMiB: low("heapUsedMiB"), externalMiB: low("externalMiB") },
			history: includeHistory ? this.history.slice() : undefined,
		};
	}
}

export const resourceMonitor = new ResourceMonitor(resourceConfig(process.env), sources);
