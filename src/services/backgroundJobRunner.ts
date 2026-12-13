import { registerAdvancedReload } from "../utils/advancedSettingsRuntime";
type BackgroundJob = {
	id: string;
	kind: string;
	run: () => Promise<void>;
	queuedAt: number;
};

export type BackgroundJobRunnerStats = {
	mode: "in_process" | "external";
	maxConcurrency: number;
	maxQueue: number;
	running: number;
	queued: number;
	started: number;
	completed: number;
	failed: number;
	rejected: number;
	lastStartedAt: string | null;
	lastFinishedAt: string | null;
	lastError: string | null;
	runningJobs: Array<{ id: string; kind: string; startedAt: string }>;
	queuedJobs: Array<{ id: string; kind: string; queuedAt: string }>;
};

const queue: BackgroundJob[] = [];
const runningJobs = new Map<string, { kind: string; startedAt: number }>();

let started = 0;
let completed = 0;
let failed = 0;
let rejected = 0;
let draining = false;
let lastStartedAt: string | null = null;
let lastFinishedAt: string | null = null;
let lastError: string | null = null;

function getRunnerMode(): "in_process" | "external" {
	return String(process.env.BACKGROUND_JOB_RUNNER_MODE || "in_process").toLowerCase() === "external"
		? "external"
		: "in_process";
}

function getMaxConcurrency(): number {
	return Math.max(1, Math.floor(Number(process.env.BACKGROUND_JOB_MAX_CONCURRENCY || "1") || 1));
}

function getMaxQueue(): number {
	return Math.max(1, Math.floor(Number(process.env.BACKGROUND_JOB_QUEUE_MAX || "20") || 20));
}

function formatError(error: unknown): string {
	if (error instanceof Error) return error.message;
	return String(error);
}

export function canAcceptBackgroundJob(): boolean {
	if (getRunnerMode() === "external") return true;
	return queue.length < getMaxQueue();
}

export function enqueueBackgroundJob(job: Omit<BackgroundJob, "queuedAt">): { accepted: boolean; reason?: string } {
	if (getRunnerMode() === "external") {
		return { accepted: true, reason: "external_runner" };
	}
	if (!canAcceptBackgroundJob()) {
		rejected++;
		return { accepted: false, reason: "background_job_queue_full" };
	}
	queue.push({ ...job, queuedAt: Date.now() });
	void drainQueue();
	return { accepted: true };
}

async function drainQueue(): Promise<void> {
	if (draining) return;
	draining = true;
	try {
		while (queue.length > 0 && runningJobs.size < getMaxConcurrency()) {
			const job = queue.shift();
			if (!job) break;
			startJob(job);
		}
	} finally {
		draining = false;
	}
}

function startJob(job: BackgroundJob): void {
	started++;
	lastStartedAt = new Date().toISOString();
	runningJobs.set(job.id, { kind: job.kind, startedAt: Date.now() });
	void job
		.run()
		.then(() => {
			completed++;
		})
		.catch((error) => {
			failed++;
			lastError = formatError(error);
		})
		.finally(() => {
			runningJobs.delete(job.id);
			lastFinishedAt = new Date().toISOString();
			void drainQueue();
		});
}

export function getBackgroundJobRunnerStats(): BackgroundJobRunnerStats {
	return {
		mode: getRunnerMode(),
		maxConcurrency: getMaxConcurrency(),
		maxQueue: getMaxQueue(),
		running: runningJobs.size,
		queued: queue.length,
		started,
		completed,
		failed,
		rejected,
		lastStartedAt,
		lastFinishedAt,
		lastError,
		runningJobs: Array.from(runningJobs.entries()).map(([id, item]) => ({
			id,
			kind: item.kind,
			startedAt: new Date(item.startedAt).toISOString(),
		})),
		queuedJobs: queue.slice(0, 20).map((job) => ({
			id: job.id,
			kind: job.kind,
			queuedAt: new Date(job.queuedAt).toISOString(),
		})),
	};
}

export function resetBackgroundJobRunnerForTests(): void {
	queue.length = 0;
	runningJobs.clear();
	started = 0;
	completed = 0;
	failed = 0;
	rejected = 0;
	draining = false;
	lastStartedAt = null;
	lastFinishedAt = null;
	lastError = null;
}


registerAdvancedReload("background-queue", updates => () => {
  // Raising concurrency wakes existing queued jobs. Lowering it never aborts running jobs.
  if (updates.BACKGROUND_JOB_MAX_CONCURRENCY !== undefined) queueMicrotask(() => { void drainQueue(); });
});
