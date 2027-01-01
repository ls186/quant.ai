type PhaseTimes = Record<string, number>;
type TaskOverrun = {
	finishedAt: string;
	durationMs: number;
	intervalMs: number;
	phaseMs?: PhaseTimes;
};

export type SerialTaskSchedulerStatus = {
	name: string;
	intervalMs: number;
	running: boolean;
	stopped: boolean;
	runCount: number;
	skippedRuns: number;
	overrunCount: number;
	scheduleDelayP95Ms: number | null;
	scheduleSamples: number;
	lastPhaseMs?: PhaseTimes;
	lastOverrun?: TaskOverrun;
	errorCount: number;
	lastStartedAt: string | null;
	lastFinishedAt: string | null;
	lastDurationMs: number | null;
	lastError: string | null;
	nextRunAt: string | null;
};

type SerialTaskSchedulerOptions = {
	name: string;
	intervalMs: number;
	/** Align recurring ticks to wall-clock boundaries plus this offset. Missed ticks are skipped. */
	alignOffsetMs?: number;
	task: () => Promise<void> | void;
	onError?: (error: unknown) => void;
};

const registry = new Map<string, SerialTaskScheduler>();

function formatError(error: unknown): string {
	if (error instanceof Error) return error.message;
	return String(error);
}

export class SerialTaskScheduler {
	private readonly name: string;
	private intervalMs: number;
	private readonly alignOffsetMs?: number;
	private readonly task: () => Promise<void> | void;
	private readonly onError?: (error: unknown) => void;
	private timer: ReturnType<typeof setTimeout> | null = null;
	private stopped = true;
	private running = false;
	private runCount = 0;
	private skippedRuns = 0;
	private overrunCount = 0;
	private delays: number[] = [];
	private phase: { name: string; startedAt: number; elapsed: PhaseTimes } | undefined;
	private lastPhaseMs: PhaseTimes | undefined;
	private lastOverrun: TaskOverrun | undefined;
	private errorCount = 0;
	private lastStartedAt: string | null = null;
	private lastFinishedAt: string | null = null;
	private lastDurationMs: number | null = null;
	private lastError: string | null = null;
	private nextRunAt: string | null = null;

	constructor(options: SerialTaskSchedulerOptions) {
		this.name = options.name;
		this.intervalMs = Math.max(1, Math.floor(options.intervalMs));
		if (options.alignOffsetMs !== undefined && !Number.isSafeInteger(options.alignOffsetMs))
			throw new Error("Invalid scheduler offset");
		this.alignOffsetMs = options.alignOffsetMs;
		this.task = options.task;
		this.onError = options.onError;
		registry.set(this.name, this);
	}

	start(options: { runImmediately?: boolean; initialDelayMs?: number } = {}): void {
		this.stopTimer();
		this.stopped = false;
		const delay = options.runImmediately
			? Math.max(0, Math.floor(options.initialDelayMs ?? 0))
			: this.nextDelay();
		this.schedule(delay);
	}

	stop(): void {
		this.stopped = true;
		this.stopTimer();
		this.nextRunAt = null;
	}

	/** Preserve running work and stopped state; never creates a second task instance. */
	updateInterval(intervalMs: number): void {
		if (!Number.isFinite(intervalMs) || intervalMs < 1) throw new Error("Invalid task interval");
		this.intervalMs = Math.floor(intervalMs);
		this.stopTimer();
		this.nextRunAt = null;
		if (!this.stopped && !this.running) this.schedule(this.nextDelay());
	}

	async trigger(): Promise<boolean> {
		if (this.stopped) return false;
		if (this.running) {
			this.skippedRuns++;
			return false;
		}
		this.stopTimer();
		return this.runOnce(true);
	}

	/** Fixed stage names only. No extra work or timers for tasks without stages. */
	markPhase(name: string): void {
		if (!this.running) return;
		const now = Date.now();
		const elapsed = this.finishPhase(now) ?? {};
		this.phase = { name, startedAt: now, elapsed };
	}

	private finishPhase(now: number): PhaseTimes | undefined {
		if (!this.phase) return;
		const { name, startedAt, elapsed } = this.phase;
		elapsed[name] = (elapsed[name] ?? 0) + Math.max(0, now - startedAt);
		this.phase = undefined;
		return elapsed;
	}

	getStatus(): SerialTaskSchedulerStatus {
		return {
			name: this.name,
			intervalMs: this.intervalMs,
			running: this.running,
			stopped: this.stopped,
			runCount: this.runCount,
			skippedRuns: this.skippedRuns,
			overrunCount: this.overrunCount,
			scheduleSamples: this.delays.length,
			scheduleDelayP95Ms: [...this.delays].sort((a, b) => a - b)[Math.ceil(.95 * this.delays.length) - 1] ?? null,
			...(this.lastPhaseMs && { lastPhaseMs: { ...this.lastPhaseMs } }),
			...(this.lastOverrun && { lastOverrun: {
				...this.lastOverrun,
				...(this.lastOverrun.phaseMs && { phaseMs: { ...this.lastOverrun.phaseMs } }),
			} }),
			errorCount: this.errorCount,
			lastStartedAt: this.lastStartedAt,
			lastFinishedAt: this.lastFinishedAt,
			lastDurationMs: this.lastDurationMs,
			lastError: this.lastError,
			nextRunAt: this.nextRunAt,
		};
	}

	private nextDelay(): number {
		if (this.alignOffsetMs === undefined) return this.intervalMs;
		const elapsed = (Date.now() - this.alignOffsetMs) % this.intervalMs;
		return elapsed < 0 ? -elapsed : this.intervalMs - elapsed;
	}

	private schedule(delayMs: number): void {
		if (this.stopped) return;
		this.stopTimer();
		const delay = Math.max(1, Math.floor(delayMs));
		const due=Date.now()+delay;
        this.nextRunAt = new Date(due).toISOString();
		this.timer = setTimeout(() => {
			this.timer = null;
			this.delays.push(Math.max(0,Date.now()-due));
            if(this.delays.length>256)this.delays.shift();
            void this.runOnce(false);
		}, delay);
	}

	private async runOnce(manual: boolean): Promise<boolean> {
		if (this.stopped) return false;
		if (this.running) {
			this.skippedRuns++;
			if (!manual) this.schedule(this.nextDelay());
			return false;
		}

		this.running = true;
		this.runCount++;
		this.lastStartedAt = new Date().toISOString();
		this.lastError = null;
		const startedAt = Date.now();
		try {
			await this.task();
		} catch (error) {
			this.errorCount++;
			this.lastError = formatError(error);
			this.onError?.(error);
		} finally {
			const finished = Date.now();
			this.lastDurationMs = finished - startedAt;
			this.lastFinishedAt = new Date(finished).toISOString();
			this.lastPhaseMs = this.finishPhase(finished);
			if (this.lastDurationMs > this.intervalMs) {
				this.overrunCount++;
				this.lastOverrun = {
					finishedAt: this.lastFinishedAt, durationMs: this.lastDurationMs, intervalMs: this.intervalMs,
					...(this.lastPhaseMs && { phaseMs: this.lastPhaseMs }),
				};
			}
			this.running = false;
			if (!this.stopped) this.schedule(this.nextDelay());
		}
		return true;
	}

	private stopTimer(): void {
		if (this.timer) {
			clearTimeout(this.timer);
			this.timer = null;
		}
	}
}

export function createSerialTaskScheduler(options: SerialTaskSchedulerOptions): SerialTaskScheduler {
	return new SerialTaskScheduler(options);
}

export function getSerialTaskSchedulerStats(): Record<string, SerialTaskSchedulerStatus> {
	const out: Record<string, SerialTaskSchedulerStatus> = {};
	for (const [name, scheduler] of registry.entries()) {
		out[name] = scheduler.getStatus();
	}
	return out;
}
