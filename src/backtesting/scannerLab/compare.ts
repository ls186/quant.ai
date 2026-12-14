import { fork } from "node:child_process";
import { resolve } from "node:path";
import type { History, Funding } from "./history";

export function evaluateArm(input: unknown): Promise<any> {
	return new Promise((done, fail) => {
		const child = fork(resolve("dist/scanner-replay.mjs"), [], {
			execArgv: ["--max-old-space-size=256"],
			env: { EXCHANGE: "binance" },
			stdio: ["ignore", "ignore", "ignore", "ipc"],
			serialization: "advanced",
		});
		const timeout = setTimeout(() => child.kill("SIGKILL"), 50000);
		let result: unknown;
		child.once("message", (message) => {
			result = message;
		});
		child.once("error", () => {
			clearTimeout(timeout);
			fail(Error("worker"));
		});
		child.once("exit", (code) => {
			clearTimeout(timeout);
			if (code !== 0 || !result) fail(Error("worker"));
			else done(result);
		});
		child.send(input as object, (err) => {
			if (err) child.kill();
		});
	});
}

export function label(history: History, row: any, minutes: number, cost: number, funding: Funding = {}) {
	const bars = history[row.symbol];
	if (!bars || !["long", "short"].includes(row.side)) return;
	// First whole minute AFTER the observation, to avoid assuming a fill at the signal price.
	const i = Math.floor((row.at - bars[0].t) / 60000) + 1;
	if (i < 0 || i + minutes > bars.length) return;
	const window = bars.slice(i, i + minutes),
		entry = window[0].o;
	const ret = (price: number) => (price / entry - 1) * 10000 * (row.side === "long" ? 1 : -1);
	const prices = window.flatMap((b) => [ret(b.h), ret(b.l)]);
	const gross = ret(window.at(-1)!.c);
	const paid = (funding[row.symbol] || [])
		.filter((p) => p.at >= window[0].t && p.at < window[0].t + minutes * 60000)
		.reduce((s, p) => s + ((p.rate * 10000 * p.mark) / entry) * (row.side === "long" ? 1 : -1), 0);
	return { gross, net: gross - cost - paid, paid, mfe: Math.max(0, ...prices), mae: Math.min(0, ...prices) };
}

export function compare(a: any, b: any, history: History, cost: number, split: number, funding: Funding = {}) {
	const { rows: before, ...baseline } = a,
		{ rows: after, ...variant } = b;
	const changes = { added: 0, lost: 0, reversed: 0, kept: 0, stage: 0 };
	const diff: any[] = [];
	if (before.length !== after.length) throw Error("alignment");
	const groups: Record<string, any[]> = {
		baseline: [],
		variant: [],
		added: [],
		lost: [],
		baseEarly: [],
		baseLate: [],
		early: [],
		late: [],
		emittedBase: [],
		emittedVariant: [],
	};
	for (let i = 0; i < before.length; i++) {
		const x = before[i],
			y = after[i];
		if (x.symbol !== y.symbol || x.at !== y.at) throw Error("alignment");
		const was = x.stage === "selected",
			is = y.stage === "selected";
		if (x.side) groups.emittedBase.push(x);
		if (y.side) groups.emittedVariant.push(y);
		if (was) {
			groups.baseline.push(x);
			if (x.at + 241 * 60000 <= split) groups.baseEarly.push(x);
			if (x.at >= split) groups.baseLate.push(x);
		}
		if (is) {
			groups.variant.push(y);
			if (y.at + 241 * 60000 <= split) groups.early.push(y);
			if (y.at >= split) groups.late.push(y);
		}
		if (is && !was) groups.added.push(y);
		if (was && !is) groups.lost.push(x);
		const kind =
			was && is
				? x.side === y.side
					? "kept"
					: "reversed"
				: is
					? "added"
					: was
						? "lost"
						: x.stage !== y.stage ||
								x.reason !== y.reason ||
								x.side !== y.side ||
								x.grade !== y.grade ||
								x.score !== y.score ||
								x.matched.join() !== y.matched.join()
							? "stage"
							: null;
		if (!kind) continue;
		changes[kind]++;
		diff.push({ kind, x, y });
	}
	const metrics = Object.fromEntries(
		Object.entries(groups).map(([key, rows]) => [
			key,
			[15, 60, 240].map((minutes) => {
				const labels = rows
					.map((row) => label(history, row, minutes, cost, funding))
					.filter((v) => v !== undefined);
				const avg = (field: "gross" | "paid" | "net" | "mfe" | "mae") =>
					labels.length ? labels.reduce((sum, v) => sum + v[field], 0) / labels.length : null;
				return {
					minutes,
					n: labels.length,
					total: rows.length,
					gross: avg("gross"),
					funding: avg("paid"),
					net: avg("net"),
					mfe: avg("mfe"),
					mae: avg("mae"),
					positive: labels.length ? labels.filter((v) => v.net > 0).length / labels.length : null,
				};
			}),
		]),
	);
	const order = ["reversed", "added", "lost", "stage", "kept"];
	diff.sort((l, r) => order.indexOf(l.kind) - order.indexOf(r.kind) || r.x.at - l.x.at);
	return { baseline, variant, changes, metrics, details: diff.slice(0, 100), total: diff.length };
}
