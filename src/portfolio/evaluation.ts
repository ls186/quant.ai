import { z } from "zod";
import { adjudicate, baseline } from "./planner";
import { digest } from "./policy";
import type { PortfolioSnapshot } from "./snapshot";

const day = 86400000,
	n = z.number().nonnegative(),
	price = z.number().positive(),
	count = n.int(),
	id = z.string().min(1);
const registration = z.strictObject({
	registeredAt: count,
	initial: price,
	firstDay: count,
	days: price.int(),
	calibration: price.int(),
	embargo: count,
	holdout: price.int(),
	block: price.int(),
	maxDrawdown: n,
	maxTailLoss: n,
	maxLatency: n,
	maxBlocked: count,
	costBasis: id,
	primary: z.enum(["A-B", "B-C", "C-D", "D-E", "E-F"]),
	external: z.boolean(),
	gtx: z.boolean(),
});
const fill = z.strictObject({
	id,
	uid: id,
	symbol: id,
	side: z.enum(["long", "short"]),
	action: z.enum(["open", "reduce", "close", "stop"]),
	quantity: price,
	price,
	fee: n,
	multiplier: price,
	stop: price,
	at: count,
	order: id.optional(),
});
const pending = z.strictObject({
	id,
	symbol: id,
	remaining: price,
	expires: count,
});
const trace = z.strictObject({
	snapshot: z
		.custom<PortfolioSnapshot>((v) => !!v && typeof v === "object")
		.optional(),
	plan: z.unknown().optional(),
	observedAt: count,
	decidedAt: count,
	model: id,
	modelCost: n.nullable(),
	dataCost: n.nullable(),
	tokens: count,
	externalAsOf: count.optional(),
	fills: z.array(fill),
	funding: z.number(),
	orders: z.array(pending),
	cancelled: z.array(id),
	blocked: count,
	unprotectedMs: n,
	faults: count,
});
const frame = z.strictObject({
	at: count,
	end: count,
	regime: z.enum(["trend", "range", "volatile"]),
	marks: z.record(id, price),
	traces: z.record(id, trace),
});
export const study = z.strictObject({
	registration,
	frames: z.array(frame).min(1),
});
type Frame = z.infer<typeof frame>;
const quantile = (a: number[], p: number) =>
	a.length
		? [...a].sort((x, y) => x - y)[Math.max(0, Math.ceil(p * a.length) - 1)]
		: null;
const sum = (a: number[]) => a.reduce((x, y) => x + y, 0);
function interval(values: number[], block: number, days: number[]) {
	if (values.length < Math.max(2 * block, 10)) return null;
	const starts = days
		.map((_, i) => i)
		.filter((i) => days[i + block - 1] === days[i] + block - 1);
	if (!starts.length) return null;
	let seed = 18781;
	const means = Array.from({ length: 2000 }, () => {
		let total = 0;
		for (let i = 0; i < values.length; ) {
			seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
			const start = starts[Math.floor((seed / 4294967296) * starts.length)];
			for (let j = 0; j < block && i < values.length; j++, i++)
				total += values[start + j];
		}
		return total / values.length;
	});
	return [quantile(means, 0.025)!, quantile(means, 0.975)!];
}
function ledger(name: string, initial: number, frames: Frame[]) {
	const positions = new Map<string, z.infer<typeof fill>>(),
		fills = new Set<string>();
	let orders: z.infer<typeof pending>[] = [],
		cash = initial,
		previous = initial,
		peak = initial,
		drawdown = 0,
		fees = 0,
		funding = 0,
		turnover = 0,
		modelCost = 0,
		dataCost = 0,
		known = true,
		tokens = 0,
		blocked = 0,
		unprotectedMs = 0,
		faults = 0,
		risk = 0,
		gross = 0,
		candidates = 0,
		waits = 0,
		converted = 0;
	let waiting = new Set<string>();
	const daily = new Map<number, number>(),
		latencies: number[] = [];
	let policyHash = "",
		model = "";
	for (const f of frames) {
		const t = f.traces[name];
		if (
			!t ||
			t.observedAt !== f.at ||
			t.decidedAt < f.at ||
			t.decidedAt >= f.end
		)
			throw Error("missing_or_late_trace:" + name);
		if (model && model !== t.model) throw Error("model_changed");
		model = t.model;
		if (
			name === "F"
				? t.externalAsOf === undefined || t.externalAsOf > f.at
				: t.externalAsOf !== undefined
		)
			throw Error("external_visibility");
		const s = t.snapshot;
		let verdict;
		if (!name.startsWith("A")) {
			if (
				!s ||
				s.asOf !== f.at ||
				s.orders.length ||
				t.orders.length ||
				t.cancelled.length
			)
				throw Error("invalid_snapshot");
			if (policyHash && policyHash !== s.policyHash)
				throw Error("policy_changed");
			policyHash = s.policyHash;
			if (
				s.holdings.length !== positions.size ||
				s.holdings.some((p) => {
					const prev = positions.get(p.uid);
					return (
						!prev ||
						prev.symbol !== p.symbol ||
						prev.side !== p.side ||
						Math.abs(prev.quantity - p.quantity) > 1e-8 ||
						prev.stop !== p.stop ||
						prev.price !== p.entry
					);
				}) ||
				Math.abs(s.account.wallet - cash) > 1e-6
			)
				throw Error("shadow_reset:" + name);
			verdict = adjudicate(s, name === "B" ? baseline(s) : t.plan, t.decidedAt);
			if (name === "B" && (t.modelCost !== 0 || t.tokens))
				throw Error("baseline_model");
			if (
				(name === "C" &&
					verdict.plan.stance !== "normal" &&
					!(s.blocks.length && verdict.plan.stance === "pause")) ||
				(["C", "D"].includes(name) && verdict.exits.length)
			)
				throw Error("ablation_mismatch");
			candidates += s.candidates.length;
		}
		const live = new Map(orders.map((o) => [o.id, o]));
		const cancelled = new Set(t.cancelled);
		let opened = 0;
		const reduced = new Map<string, number>();
		let last = f.at;
		for (const x of t.fills) {
			if (
				fills.has(x.id) ||
				x.at < last ||
				x.at >= f.end ||
				(!x.order && x.action !== "stop" && x.at < t.decidedAt)
			)
				throw Error("invalid_fill");
			last = x.at;
			fills.add(x.id);
			const sign = x.side === "long" ? 1 : -1;
			if (x.order) {
				const o = live.get(x.order);
				if (
					!o ||
					o.symbol !== x.symbol ||
					o.expires <= x.at ||
					o.remaining < x.quantity
				)
					throw Error("pending_fill");
				o.remaining -= x.quantity;
			}
			const value = x.quantity * x.multiplier * x.price;
			turnover += value;
			fees += x.fee;
			cash -= x.fee;
			const p = positions.get(x.uid);
			if (x.action === "open") {
				if ((x.price - x.stop) * sign <= 0) throw Error("stop_direction");
				if (verdict) {
					const e = verdict.entry;
					opened += x.quantity;
					if (
						!e ||
						opened > e.sizing.quantity + 1e-9 ||
						x.symbol !== e.candidate.quote.symbol ||
						x.side !== e.candidate.quote.side ||
						x.stop !== e.candidate.quote.stop ||
						x.multiplier !== e.candidate.quote.multiplier ||
						(x.price - e.candidate.quote.entry) * sign > 1e-9
					)
						throw Error("unapproved_fill");
				}
				if (
					p &&
					(p.symbol !== x.symbol ||
						p.side !== x.side ||
						p.multiplier !== x.multiplier ||
						p.stop !== x.stop)
				)
					throw Error("uid_changed");
				positions.set(
					x.uid,
					p
						? {
								...p,
								quantity: p.quantity + x.quantity,
								price:
									(p.quantity * p.price + x.quantity * x.price) /
									(p.quantity + x.quantity),
							}
						: { ...x },
				);
				if (waiting.delete(x.symbol)) converted++;
			} else {
				if (
					!p ||
					p.symbol !== x.symbol ||
					p.side !== x.side ||
					p.multiplier !== x.multiplier ||
					p.quantity < x.quantity - 1e-9
				)
					throw Error("orphan_exit");
				if (verdict && x.action !== "stop") {
					const exit = verdict.exits.find((e) => e.uid === x.uid);
					const used = (reduced.get(x.uid) ?? 0) + x.quantity;
					if (
						!exit ||
						used >
							(s!.holdings.find((h) => h.uid === x.uid)!.quantity *
								exit.percentage) /
								100 +
								1e-9
					)
						throw Error("unapproved_exit");
					reduced.set(x.uid, used);
				}
				cash += sign * (x.price - p.price) * x.quantity * x.multiplier;
				p.quantity -= x.quantity;
				if (p.quantity < 1e-9) positions.delete(x.uid);
			}
		}
		for (const o of live.values())
			if (
				o.remaining > 1e-9 &&
				o.expires > f.end &&
				!cancelled.has(o.id) &&
				!t.orders.some((x) => digest(x) === digest(o))
			)
				throw Error("pending_reset");
		orders = structuredClone(t.orders);
		if (
			orders.some((o) => o.expires <= f.end) ||
			new Set(orders.map((o) => o.id)).size !== orders.length
		)
			throw Error("pending_invalid");
		waiting = new Set(
			verdict?.waits.map(
				(w) => s!.candidates.find((c) => c.id === w.candidateId)!.quote.symbol,
			) ?? [],
		);
		waits += waiting.size;
		cash += t.funding;
		funding += t.funding;
		let equity = cash;
		for (const p of positions.values()) {
			const mark = f.marks[p.symbol];
			if (!Number.isFinite(mark)) throw Error("missing_mark");
			const units = p.quantity * p.multiplier;
			const distance = (mark - p.stop) * (p.side === "long" ? 1 : -1);
			if (distance <= 0) throw Error("missed_stop");
			equity += units * (mark - p.price) * (p.side === "long" ? 1 : -1);
			risk += units * distance;
			gross += units * mark;
		}
		if (t.modelCost === null || t.dataCost === null) known = false;
		modelCost += t.modelCost ?? 0;
		dataCost += t.dataCost ?? 0;
		tokens += t.tokens;
		equity -= modelCost + dataCost;
		peak = Math.max(peak, equity);
		drawdown = Math.max(drawdown, peak - equity);
		const date = Math.floor(f.at / day);
		daily.set(date, (daily.get(date) ?? 0) + equity - previous);
		previous = equity;
		latencies.push(t.decidedAt - t.observedAt);
		blocked += t.blocked;
		unprotectedMs += t.unprotectedMs;
		faults += t.faults;
	}
	const pnl = previous - initial;
	return {
		daily,
		summary: {
			name,
			model,
			policyHash,
			net: known ? pnl : null,
			breakEvenAdditionalCost: pnl,
			fees,
			funding,
			modelCost: known ? modelCost : null,
			dataCost: known ? dataCost : null,
			tokens,
			turnover,
			drawdown: known ? drawdown : null,
			tail: known ? quantile([...daily.values()], 0.05) : null,
			latency95: quantile(latencies, 0.95)!,
			blocked,
			unprotectedMs,
			faults,
			averageRisk: risk / frames.length,
			averageGross: gross / frames.length,
			perCandidate: known && candidates ? pnl / candidates : null,
			waitConversion: waits ? converted / waits : null,
			openPositions: positions.size,
			pending: orders.length,
		},
	};
}

export function evaluateStudy(raw: unknown) {
	const { registration: r, frames } = study.parse(raw);
	const start = r.firstDay * day;
	if (
		r.registeredAt >= start ||
		frames[0].at !== start ||
		frames.at(-1)!.end !== start + r.days * day ||
		(r.primary === "E-F" && !r.external)
	)
		throw Error("registration_mismatch");
	const names = [
		...(r.gtx ? ["A_queue", "A_touch"] : ["A"]),
		"B",
		"C",
		"D",
		"E",
		...(r.external ? ["F"] : []),
	];
	const regimes = new Map<number, string>();
	for (const [i, f] of frames.entries()) {
		if (
			f.end <= f.at ||
			(i > 0 && frames[i - 1].end !== f.at) ||
			Math.floor(f.at / day) !== Math.floor((f.end - 1) / day)
		)
			throw Error("incomplete_day");
		if (names.some((k) => !f.traces[k])) throw Error("missing_lane");
		const evidence = names
			.filter((k) => !k.startsWith("A"))
			.map((k) => f.traces[k].snapshot);
		if (
			!evidence[0] ||
			new Set(
				evidence.map((s) =>
					digest([s?.allowed, s?.universe, s?.policyHash, s?.events]),
				),
			).size !== 1
		)
			throw Error("unpaired_evidence");
		if (!regimes.has(Math.floor(f.at / day)))
			regimes.set(Math.floor(f.at / day), f.regime);
	}
	const lanes = names.map((k) => ledger(k, r.initial, frames));
	const folds: number[][] = [];
	for (
		let i = r.calibration + r.embargo;
		i + r.holdout <= r.days;
		i += r.holdout + r.embargo
	) {
		folds.push(Array.from({ length: r.holdout }, (_, j) => r.firstDay + i + j));
	}
	const days = folds.flat();
	const pairs = lanes.slice(0, -1).map((a, i) => {
		const b =
			lanes[a.summary.name.startsWith("A") ? names.indexOf("B") : i + 1];
		const pair =
			(a.summary.name.startsWith("A") ? "A" : a.summary.name) +
			"-" +
			b.summary.name;
		const known = a.summary.net !== null && b.summary.net !== null;
		const delta = (d: number) => b.daily.get(d)! - a.daily.get(d)!;
		const diffs = days.map(delta);
		const mean = (ds: number[]) =>
			known && ds.length ? sum(ds.map(delta)) / ds.length : null;
		const ci = known ? interval(diffs, r.block, days) : null;
		const riskOk = [a, b].every(
			({ summary: x }) =>
				x.drawdown !== null &&
				x.drawdown <= r.maxDrawdown &&
				x.tail !== null &&
				-x.tail <= r.maxTailLoss &&
				x.latency95 <= r.maxLatency &&
				x.blocked <= r.maxBlocked &&
				!x.faults &&
				!x.unprotectedMs &&
				!x.pending,
		);
		const matchedGross = Math.min(
			a.summary.averageGross,
			b.summary.averageGross,
		);
		return {
			from: a.summary.name,
			to: b.summary.name,
			primary: pair === r.primary,
			days: days.length,
			mean: mean(days),
			ci,
			folds: folds.map(mean),
			matchedGrossSensitivity:
				known && matchedGross > 0 && days.length
					? sum(
							days.map(
								(d) =>
									matchedGross *
									(b.daily.get(d)! / b.summary.averageGross -
										a.daily.get(d)! / a.summary.averageGross),
							),
						) / days.length
					: null,
			byRegime: Object.fromEntries(
				["trend", "range", "volatile"].map((g) => [
					g,
					mean(days.filter((d) => regimes.get(d) === g)),
				]),
			),
			riskOk,
			eligible: !!ci && ci[0] > 0 && riskOk && folds.length >= 2,
		};
	});
	return {
		registrationHash: digest(r),
		lanes: lanes.map((x) => x.summary),
		pairs,
		decision: pairs.filter((p) => p.primary).every((p) => p.eligible)
			? "review_only"
			: "remain_shadow",
	};
}
