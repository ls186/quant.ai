import { resolve } from "node:path";
import { Worker } from "node:worker_threads";
import type { Client, InArgs, InStatement, ResultSet } from "@libsql/client";
import { getPrimaryDatabaseUrl, getTradingMemoryDatabaseUrl, resolveFileDatabasePath } from "../../database/fileDatabase";

export type BoardStorage = Pick<Client, "execute" | "close">;

interface PendingStatement {
	stmt: Exclude<InStatement, string>;
	resolve: (result: ResultSet) => void;
	reject: (error: Error) => void;
}

const unavailable = () => new Error("榜单独立存储暂不可用");
const MAX_STATEMENTS = 128;
const MAX_WRITE_BATCH = 16;
const MANIFEST_WRITE = /^(?:INSERT INTO|DELETE FROM) board_research_manifests\b/;

// Keep synchronous native SQLite work out of trading callbacks. One worker per
// workspace, created lazily, with no trading credentials and no main-DB fallback.
export function createBoardStorage(directory = resolve(process.cwd(), "data")): BoardStorage {
	let worker: Worker | undefined;
	let dispatched = 0;
	let timer: ReturnType<typeof setTimeout> | undefined;
	const queue: PendingStatement[] = [];

	function stop(target: Worker) {
		if (worker !== target) return;
		worker = undefined;
		clearTimeout(timer);
		for (const job of queue.splice(0)) job.reject(unavailable());
		void target.terminate().catch(() => {});
	}

	function dispatch(target: Worker) {
		if (worker !== target) return;
		// Only coalesce already-queued identical manifest statements. Never wait
		// for a batch to fill or move a write past an intervening read.
		const head = queue[0].stmt;
		const batch = [head];
		if (MANIFEST_WRITE.test(head.sql)) {
			while (batch.length < MAX_WRITE_BATCH && queue[batch.length]?.stmt.sql === head.sql) {
				batch.push(queue[batch.length].stmt);
			}
		}
		dispatched = batch.length;
		target.ref();
		timer = setTimeout(() => stop(target), 10_000);
		try { target.postMessage(batch); } catch { stop(target); }
	}

	function start() {
		const protectedFiles = [getPrimaryDatabaseUrl(), getTradingMemoryDatabaseUrl()]
			.map(resolveFileDatabasePath).filter(Boolean);
		const target = new Worker(new URL("./board-storage.cjs", import.meta.url), {
			workerData: { directory, protectedFiles }, env: {}, execArgv: [],
			resourceLimits: { maxOldGenerationSizeMb: 64, maxYoungGenerationSizeMb: 16 },
		});
		target.on("message", (results: Array<ResultSet | null>) => {
			if (worker !== target) return;
			clearTimeout(timer);
			if (!Array.isArray(results) || results.length !== dispatched || !dispatched) return stop(target);
			dispatched = 0;
			for (const result of results) {
				const job = queue.shift();
				if (!job) return stop(target);
				if (!result) {
					job.reject(unavailable());
					continue;
				}
				// Structured clones retain named columns but discard the row accessors.
				for (const row of result.rows) {
					Object.defineProperty(row, "length", { value: result.columns.length });
					result.columns.forEach((k, i) => Object.defineProperty(row, i, { value: row[k] }));
				}
				Object.defineProperty(result, "toJSON", {
					value: () => ({ ...result, lastInsertRowid: result.lastInsertRowid?.toString() }),
				});
				job.resolve(result);
			}
			if (queue.length) setImmediate(() => dispatch(target));
			else target.unref();
		});
		target.once("error", () => stop(target));
		target.once("exit", () => stop(target));
		return target;
	}

	return {
		async execute(stmt: InStatement, args?: InArgs) {
			if (queue.length >= MAX_STATEMENTS) throw unavailable();
			worker ??= start();
			const target = worker;
			return new Promise<ResultSet>((resolve, reject) => {
				queue.push({ stmt: typeof stmt === "string" ? { sql: stmt, args } : stmt, resolve, reject });
				if (queue.length === 1) dispatch(target);
			});
		},
		close() {
			if (!worker) return;
			if (queue.length) return stop(worker);
			const target = worker;
			worker = undefined;
			target.postMessage(null);
		},
	};
}
