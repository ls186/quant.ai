import { performance } from "node:perf_hooks";

const sampleMs = 20;
const windowMs = 60_000;
const round = (ms: number) => Math.round(ms * 100) / 100;

// Measure timer intervals (including the 20 ms baseline, like monitorEventLoopDelay).
// Expire by monotonic time, independently of wall-clock changes and API poll frequency.
export class EventLoopWindow {
	private readonly times = new Float64Array(4096);
	private readonly gaps = new Float64Array(this.times.length);
	private next = 0;
	private count = 0;
	private peak = 0;
	private peakAt: string | null = null;
	private longGapCount = 0;
	private readonly recentLongGaps: { at: string; gapMs: number }[] = [];

	constructor(private previous: number) {}

	tick(now: number, wallTime = Date.now()) {
		const gap = now - this.previous;
		this.previous = now;
		this.times[this.next] = now;
		this.gaps[this.next] = gap;
		this.next = (this.next + 1) % this.times.length;
		this.count = Math.min(this.count + 1, this.times.length);
		if (gap >= 1000) {
			this.longGapCount++;
			this.recentLongGaps.push({ at: new Date(wallTime).toISOString(), gapMs: round(gap) });
			if (this.recentLongGaps.length > 8) this.recentLongGaps.shift();
		}
		if (gap > this.peak) {
			this.peak = gap;
			this.peakAt = new Date(wallTime).toISOString();
		}
	}

	snapshot(now: number) {
		const values: number[] = [];
		for (let i = 1; i <= this.count; i++) {
			const j = (this.next + this.times.length - i) % this.times.length;
			if (now - this.times[j] >= windowMs) break;
			values.push(this.gaps[j]);
		}
		// A request can resume before the first delayed timer callback.
		const pending = now - this.previous;
		if (pending >= sampleMs) values.push(pending);
		values.sort((a, b) => a - b);
		const pct = (p: number) => round(values[Math.ceil(values.length * p) - 1] ?? 0);
		return {
			windowSeconds: windowMs / 1000,
			samples: values.length,
			meanMs: round(values.reduce((sum, x) => sum + x, 0) / (values.length || 1)),
			maxMs: pct(1), p50Ms: pct(.5), p95Ms: pct(.95), p99Ms: pct(.99),
			lifetimeMaxMs: round(this.peak), lifetimePeakAt: this.peakAt,
			longGapCount: this.longGapCount,
			recentLongGaps: this.recentLongGaps.map(item => ({ ...item })),
		};
	}
}

const loop = new EventLoopWindow(performance.now());
setInterval(() => loop.tick(performance.now()), sampleMs).unref();

export function getProcessHealthSnapshot(memory = process.memoryUsage()) {
	return {
		uptimeSeconds: Math.round(process.uptime()),
		memory: {
			rssMb: Math.round((memory.rss / 1024 / 1024) * 100) / 100,
			heapUsedMb: Math.round((memory.heapUsed / 1024 / 1024) * 100) / 100,
			heapTotalMb: Math.round((memory.heapTotal / 1024 / 1024) * 100) / 100,
			externalMb: Math.round((memory.external / 1024 / 1024) * 100) / 100,
		},
		eventLoopDelay: loop.snapshot(performance.now()),
	};
}
