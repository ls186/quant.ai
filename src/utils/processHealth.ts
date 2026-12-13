import { monitorEventLoopDelay } from "node:perf_hooks";

const histogram = monitorEventLoopDelay({ resolution: 20 });
histogram.enable();

function nsToMs(value: number): number {
	if (!Number.isFinite(value)) return 0;
	return Math.round((value / 1_000_000) * 100) / 100;
}

export function getProcessHealthSnapshot() {
	const memory = process.memoryUsage();
	return {
		uptimeSeconds: Math.round(process.uptime()),
		memory: {
			rssMb: Math.round((memory.rss / 1024 / 1024) * 100) / 100,
			heapUsedMb: Math.round((memory.heapUsed / 1024 / 1024) * 100) / 100,
			heapTotalMb: Math.round((memory.heapTotal / 1024 / 1024) * 100) / 100,
			externalMb: Math.round((memory.external / 1024 / 1024) * 100) / 100,
		},
		eventLoopDelay: {
			meanMs: nsToMs(histogram.mean),
			maxMs: nsToMs(histogram.max),
			p50Ms: nsToMs(histogram.percentile(50)),
			p95Ms: nsToMs(histogram.percentile(95)),
			p99Ms: nsToMs(histogram.percentile(99)),
		},
	};
}

