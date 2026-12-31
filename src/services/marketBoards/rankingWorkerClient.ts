import { Worker } from "node:worker_threads";
import type { CrossQuery, CrossRanking, PublicRows, RankingFrame } from "./crossRanking";
import { FormulaValidationError } from "./formulaEngine";
import { MAX_BOARD_CLIENTS } from "./selectionStore";

export class BoardBusyError extends Error {}
const busy = () => new BoardBusyError("榜单请求繁忙，请稍后重试");
type TimedRanking = CrossRanking & { evaluatedAt: number };
type Pending = {
	rows: PublicRows;
	query: CrossQuery;
	now: number;
	retried: boolean;
	timer: ReturnType<typeof setTimeout>;
	resolve: (result: TimedRanking) => void;
	reject: (err: Error) => void;
};

let sequence = 0;
let worker: Worker | undefined;
let sent: PublicRows | undefined;
let idle: ReturnType<typeof setTimeout> | undefined;
const pending = new Map<number, Pending>();

// Keep one reply in transit. Draining a backlog of large structured clones
// in one poll would starve timers even when all arithmetic runs off-thread.
function dispatch(target: Worker, now = Date.now()) {
	if (worker !== target) return;
	const next = pending.entries().next().value;
	if (!next) return;
	const [id, job] = next;
	// A queued request may predate a refresh by the preceding job.
	// Evaluate at dispatch so it cannot rebuild the expired universe.
	job.now = now;
	const { rows, query } = job;
	const changed = !sent || sent.binance !== rows.binance || sent.okx !== rows.okx || sent.gate !== rows.gate;
	try {
		target.postMessage({ id, query, now, sources: changed ? rows : undefined });
		sent = rows;
	} catch {
		retire(target);
	}
}

function retire(target: Worker) {
	if (worker !== target) return;
	worker = undefined;
	sent = undefined;
	clearTimeout(idle);
	for (const job of pending.values()) {
		clearTimeout(job.timer);
		job.reject(busy());
	}
	pending.clear();
	void target.terminate().catch(() => {});
}

function start() {
	const entry = import.meta.url.endsWith(".ts") ? "./curatedWorker.dev.mjs" : "./board-curated.cjs";
	const target = new Worker(new URL(entry, import.meta.url), {
		env: { TSX_DISABLE_CACHE: "1" }, execArgv: [],
		resourceLimits: { maxOldGenerationSizeMb: 128, maxYoungGenerationSizeMb: 24 },
	});
	// Retain only the most recent full public frame, scoped to this worker instance.
	let last: { id: number; result: CrossRanking } | undefined;
	target.on("message", ({ id, result, error, expiresAt, reuse }: RankingFrame) => {
		if (worker !== target) return;
		const job = pending.get(id);
		if (!job) return;
		// A quote may expire or funding may settle while the worker is ranking.
		// Re-evaluate the same public frame once, keeping the queue slot and original timeout.
		const receivedAt = Date.now();
		if (result && receivedAt >= expiresAt && !job.retried) {
			job.retried = true;
			return dispatch(target, receivedAt);
		}
		if (result && reuse) {
			if (!last || last.id !== reuse.id || reuse.ages.length !== last.result.ranked.length) return retire(target);
			result.alternates = last.result.alternates;
			const ranked: CrossRanking["ranked"] = [];
			for (let i = 0; i < last.result.ranked.length; i++) {
				const item = last.result.ranked[i];
				if (!item.row.curated) return retire(target);
				const [quoteAgeMs, fundingAgeMs] = reuse.ages[i];
				const curated = { ...item.row.curated, quoteAgeMs, fundingAgeMs };
				ranked.push({ ...item, row: { ...item.row, curated } });
			}
			result.ranked = ranked;
		} else if (result) {
			last = { id, result };
		}
		clearTimeout(job.timer);
		pending.delete(id);
		if (error?.code && error.message) job.reject(new FormulaValidationError(error.code, error.message));
		else if (result && Date.now() < expiresAt) job.resolve({ ...result, evaluatedAt: job.now });
		else job.reject(busy());
		if (pending.size) {
			setImmediate(() => dispatch(target));
		} else {
			target.unref();
			idle = setTimeout(() => retire(target), 60_000);
			idle.unref();
		}
	});
	target.once("error", () => retire(target));
	target.once("exit", () => retire(target));
	return target;
}

/** One bounded worker, ordered messages. Send public rows once per feed revision.
 * Never fall back to synchronous full-market computation on a trading process. */
export async function rankInWorker(rows: PublicRows, query: CrossQuery, now: number): Promise<TimedRanking> {
	if (pending.size >= MAX_BOARD_CLIENTS) throw busy();
	clearTimeout(idle);
	worker ??= start();
	const target = worker;
	target.ref();
	const id = ++sequence;
	return new Promise<TimedRanking>((resolve, reject) => {
		const timer = setTimeout(() => retire(target), 8_000);
		pending.set(id, { rows, query, now, retried: false, resolve, reject, timer });
		if (pending.size === 1) dispatch(target, now);
	});
}
