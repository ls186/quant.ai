import {
	type Arm,
	type Batch,
	arms,
	byArm,
	profiles,
} from "../../marketDiscovery/profiles";
type Signal = {
	priority: number;
	exitAt: number;
	fill: number;
	grossBps: number;
};
export type Execution = {
	version: string;
	reserved: number;
	otherNet: number;
	overhead: Record<Arm, number>;
	reads: Record<string, { ms: number; depth: boolean; signal: Signal | null }>;
};
export type Experiment = {
	fixed: string[];
	limit: number;
	version: string;
	budgetMs: number;
	feeBps: number;
	slippageBps: number;
	slots: number;
	notional: number;
	blockMs: number;
};
type Input = Batch & { execution?: Execution; incomplete?: boolean };
class Ledger {
	net = 0;
	peak = 0;
	drawdown = 0;
	cost = 0;
	blocked = 0;
	fills = 0;
	partial = 0;
	unfilled = 0;
	open = new Map<string, Signal>();
	blocks = new Map<number, number>();
	constructor(private config: Experiment) {}
	book(at: number, value: number) {
		this.net += value;
		this.peak = Math.max(this.net, this.peak);
		this.drawdown = Math.max(this.drawdown, this.peak - this.net);
		const block = Math.floor(at / this.config.blockMs);
		this.blocks.set(block, (this.blocks.get(block) ?? 0) + value);
	}
	settle(at: number) {
		for (const [symbol, s] of [...this.open].sort(
			(a, b) => a[1].exitAt - b[1].exitAt,
		)) {
			if (s.exitAt > at) break;
			const unit = (this.config.notional * s.fill) / 10000;
			const bps = 2 * (this.config.feeBps + this.config.slippageBps);
			this.cost += unit * bps;
			this.book(s.exitAt, unit * (s.grossBps - bps));
			this.open.delete(symbol);
		}
	}
	result() {
		const { net, drawdown, cost, blocked, fills, partial, unfilled } = this;
		return { net, drawdown, cost, blocked, fills, partial, unfilled };
	}
}
// Paired non-overlapping UTC blocks. Descriptive normal approximation only.
function difference(a: Ledger, b: Ledger) {
	const blocks = [...new Set([...a.blocks.keys(), ...b.blocks.keys()])];
	const n = blocks.length,
		net = a.net - b.net,
		mean = net / n;
	const ss = blocks.reduce(
		(sum, k) =>
			sum + ((a.blocks.get(k) ?? 0) - (b.blocks.get(k) ?? 0) - mean) ** 2,
		0,
	);
	const radius = 1.96 * Math.sqrt(ss / (n * (n - 1)));
	return {
		net,
		cost: a.cost - b.cost,
		drawdown: a.drawdown - b.drawdown,
		blocks: n,
		meanBlock95: n >= 30 ? [mean - radius, mean + radius] : null,
	};
}
export function compareDiscovery(batches: Input[], c: Experiment) {
	if (
		!c.version ||
		!Array.isArray(c.fixed) ||
		![c.limit, c.slots, c.blockMs].every(
			(n) => Number.isSafeInteger(n) && n > 0,
		) ||
		![c.budgetMs, c.notional].every((n) => Number.isFinite(n) && n > 0) ||
		![c.feeBps, c.slippageBps].every((n) => Number.isFinite(n) && n >= 0)
	)
		throw Error("invalid experiment");
	const ids = new Set<string>();
	const books = byArm(() => new Ledger(c));
	let valid = batches.length > 0;
	const samples = batches.map((b, i) => {
		if (
			!b.id ||
			ids.has(b.id) ||
			!Number.isSafeInteger(b.at) ||
			b.at <= 0 ||
			(i && b.at <= batches[i - 1].at)
		)
			throw Error("duplicate or unordered batch");
		ids.add(b.id);
		const p = profiles(b, c),
			e = b.execution;
		const budget = byArm<string[] | null>(() => null);
		const missing = new Set<string>();
		if (
			!e ||
			e.version !== c.version ||
			!Number.isInteger(e.reserved) ||
			e.reserved < 0 ||
			!Number.isFinite(e.otherNet) ||
			arms.some((k) => !Number.isFinite(e.overhead?.[k]) || e.overhead[k] < 0)
		)
			missing.add("execution");
		else
			for (const k of arms) {
				const book = books[k];
				book.settle(b.at);
				book.cost += e.overhead[k];
				book.book(b.at, e.otherNet - e.overhead[k]);
				const signals: { symbol: string; s: Signal }[] = [];
				let ms = 0;
				budget[k] = [];
				for (const [index, symbol] of p[k].entries()) {
					const r = e.reads?.[symbol];
					if (!r || !Number.isFinite(r.ms) || r.ms < 0) {
						missing.add(symbol);
						budget[k] = null;
						break;
					}
					ms += r.ms;
					if (ms > c.budgetMs) {
						budget[k] = p[k].slice(index);
						break;
					}
					const s = r.signal;
					if (
						r.depth !== true ||
						(s !== null &&
							(!s ||
								!Number.isFinite(s.priority) ||
								!Number.isFinite(s.grossBps) ||
								!Number.isSafeInteger(s.exitAt) ||
								s.exitAt <= b.at ||
								!Number.isFinite(s.fill) ||
								s.fill < 0 ||
								s.fill > 1))
					) {
						missing.add(symbol);
						continue;
					}
					if (s) signals.push({ symbol, s });
				}
				for (const { symbol, s } of signals.sort(
					(a, b) =>
						b.s.priority - a.s.priority || a.symbol.localeCompare(b.symbol),
				)) {
					if (book.open.has(symbol) || book.open.size + e.reserved >= c.slots) {
						book.blocked++;
						continue;
					}
					if (!s.fill) {
						book.unfilled++;
						continue;
					}
					book.fills++;
					if (s.fill < 1) book.partial++;
					book.open.set(symbol, s);
				}
			}
		if (b.incomplete || p.coverage !== 1 || !p.eligible) missing.add("market");
		if (missing.size) valid = false;
		return { id: b.id, at: b.at, ...p, budget, missing: [...missing] };
	});
	for (const k of arms) books[k].settle(Infinity);
	const summary = byArm((k: Arm) => ({
		selected: samples.reduce((n, s) => n + s[k].length, 0),
		exclusive: samples.reduce((n, s) => n + s.only[k].length, 0),
		unfinished:
			samples.length && samples.every((s) => s.budget[k])
				? samples.reduce((n, s) => n + s.budget[k]!.length, 0)
				: null,
	}));
	return {
		decision: "research_only",
		config: c,
		samples,
		summary,
		common: samples.reduce((n, s) => n + s.common.length, 0),
		displaced: Object.fromEntries(
			Object.keys(samples[0]?.displaced ?? {}).map((k) => [
				k,
				samples.reduce(
					(n, s) => n + s.displaced[k as keyof typeof s.displaced].length,
					0,
				),
			]),
		),
		account: valid ? byArm((k) => books[k].result()) : null,
		delta: valid
			? {
					BvsA: difference(books.B, books.A),
					CvsA: difference(books.C, books.A),
					CvsB: difference(books.C, books.B),
				}
			: null,
	};
}
