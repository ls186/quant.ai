function completeResponse(q: { status: number; ms?: number; bytes?: number }) {
	return q.status >= 200 && q.status < 300 && q.bytes !== 0;
}
function durationMs(q: { status: number; ms?: number; bytes?: number }) {
	return q.status && q.bytes !== 0 ? q.ms : null;
}
// Index by scheduled slot. A missing or duplicate record cannot advance the audit clock.
const week = 7 * 86400000;
type Plan = { from: number; until: number; periodMs?: number };
export function auditWindow(
	plan: Plan,
	venue: string,
	input: any[],
	now = Date.now(),
	routes?: any,
) {
	const period = plan.periodMs ?? 300000;
	if (
		![plan.from, plan.until, period, now].every(Number.isSafeInteger) ||
		plan.from <= 0 ||
		plan.until <= plan.from ||
		period < 60000 ||
		period > 3600000 ||
		plan.until - plan.from > 10080 * period
	)
		throw Error("invalid_window");
	const total = Math.ceil((plan.until - plan.from) / period);
	const closed = Math.max(
		0,
		Math.min(total, Math.floor((now - plan.from) / period)),
	);
	const byIndex = new Map<number, any[]>();
	const issues: any[] = [];
	const counts: Record<string, number> = Object.create(null);
	let compared = 0,
		diffs = 0,
		limited = 0,
		accessDenied = 0,
		requests = 0,
		invalid = 0,
		duplicate = 0,
		failedRequests = 0;
	const validIds = new Set<string>(),
		seen = new Set<string>();
	for (const r of input) {
		if (r.started !== plan.from) continue;
		if (
			r.venue !== venue ||
			!Number.isSafeInteger(r.index) ||
			r.index < 0 ||
			r.index >= total ||
			r.due !== plan.from + r.index * period ||
			!Number.isSafeInteger(r.at) ||
			r.at < r.due ||
			r.at > now ||
			r.due > now
		) {
			invalid++;
			issues.push({ index: r.index, reason: "invalid_scope_or_time" });
			continue;
		}
		const rows = byIndex.get(r.index) ?? [];
		rows.push(r);
		byIndex.set(r.index, rows);
		if (Array.isArray(r.diff) && r.diff.length) {
			diffs++;
			issues.push({ index: r.index, diff: r.diff });
		}
		if (Array.isArray(r.requests))
			for (const q of r.requests) {
				requests++;
				counts[q.path] = (counts[q.path] ?? 0) + 1;
				if ([418, 429].includes(q.status)) limited++;
				if ([403, 451].includes(q.status)) accessDenied++;
				if (!completeResponse(q)) failedRequests++;
			}
		if (r.error === "Error: okx_50011") limited++;
	}
	const due = closed + Number(closed < total && byIndex.has(closed));
	let firstValid = -1,
		lastValid = -1;
	for (let i = 0; i < due; i++) {
		const rows = byIndex.get(i) ?? [];
		const r = rows[0];
		if (rows.length !== 1) {
			if (rows.length) duplicate++;
			issues.push({ index: i, reason: rows.length ? "duplicate" : "missing" });
			continue;
		}
		if (
			r.error ||
			r.at - r.due >= period ||
			r.shadowReady !== true ||
			!Array.isArray(r.diff) ||
			!Number.isSafeInteger(r.observed) ||
			r.observed < 1 ||
			!Array.isArray(r.selected) ||
			!r.selected.length ||
			new Set(r.selected).size !== r.selected.length ||
			!Array.isArray(r.requests) ||
			!r.requests.some(
				(q: any) =>
					q.status === 200 &&
					completeResponse(q) &&
					/tickers?$|ticker\/24hr$/.test(q.path),
			)
		) {
			issues.push({ index: i, reason: r.error || "incomplete" });
			continue;
		}
		if (!r.snapshotId || seen.has(r.snapshotId)) {
			if (r.snapshotId) duplicate++;
			issues.push({ index: i, reason: "missing_or_reused_snapshot" });
			continue;
		}
		seen.add(r.snapshotId);
		validIds.add(r.snapshotId);
		compared++;
		if (firstValid < 0) firstValid = i;
		lastValid = i;
	}
	const elapsed = lastValid < 0 ? 0 : (lastValid - firstValid) * period;
	const coverage = due ? compared / due : 0;
	const poolWindowPass =
		!accessDenied &&
		elapsed >= week &&
		coverage >= 0.99 &&
		!diffs &&
		!duplicate &&
		!invalid;
	const verified = new Set<string>();
	let routeFailures = 0,
		faultChecks = 0;
	if (routes) {
		if (
			routes.venue !== venue ||
			routes.from !== plan.from ||
			!Number.isSafeInteger(routes.failures) ||
			routes.failures < 0 ||
			!Number.isSafeInteger(routes.gaps) ||
			routes.gaps < 0 ||
			!Array.isArray(routes.results)
		)
			routeFailures++;
		else {
			routeFailures += routes.failures + routes.gaps;
			for (const row of routes.results) {
				if (!validIds.has(row.id)) continue;
				const calls = row.calls;
				if (
					!Array.isArray(row.deny) ||
					!Number.isSafeInteger(row.pool) ||
					row.pool < 1 ||
					!row.digest ||
					row.fine !== Math.min(12, row.pool) ||
					calls?.length !== 2 ||
					calls[0]?.[0] !== "scanner" ||
					calls[0]?.[1] !== 12000 ||
					calls[0]?.[2] !== row.fine ||
					calls[1]?.[0] !== "standalone" ||
					calls[1]?.[1] !== 25000
				) {
					routeFailures++;
					continue;
				}
				if (row.deny.length) {
					faultChecks++;
					continue;
				}
				if (verified.has(row.id)) routeFailures++;
				verified.add(row.id);
			}
		}
	}
	return {
		from: plan.from,
		elapsed,
		total,
		due,
		compared,
		coverage,
		diffs,
		issues,
		requests,
		counts,
		runtime: summarize(
			input.filter(
				(r) => r.started === plan.from && r.venue === venue && r.at <= now,
			),
		),
		limited,
		accessDenied,
		failedRequests,
		duplicate,
		invalid,
		poolWindowPass,
		routeReplay: {
			verified: verified.size,
			faultChecks,
			routeFailures,
			missing: compared - verified.size,
		},
		replayWindowPass:
			poolWindowPass &&
			!routeFailures &&
			verified.size === compared &&
			faultChecks > 0,
	};
}

function summarize(rows: any[]) {
	const sample = (values: unknown[]) => {
		const v = values
			.filter(
				(a): a is number =>
					typeof a === "number" && Number.isFinite(a) && a >= 0,
			)
			.sort((a, b) => a - b);
		return {
			n: v.length,
			p50: v[Math.ceil(v.length * 0.5) - 1] ?? null,
			p95: v[Math.ceil(v.length * 0.95) - 1] ?? null,
			max: v.at(-1) ?? null,
		};
	};
	const calls = rows.flatMap((r) =>
		Array.isArray(r.requests) ? r.requests : [],
	);
	return {
		elapsedMs: sample(rows.map((r) => r.elapsed)),
		shadowMs: sample(rows.map((r) => r.shadowMs)),
		qualityMs: sample(rows.map((r) => r.qualityMs)),
		cpuMs: sample(rows.map((r) => (r.cpu?.user + r.cpu?.system) / 1000)),
		rssMiB: sample(rows.map((r) => r.rss / 1048576)),
		eventLoopMaxMs: sample(rows.map((r) => r.eventLoopMax)),
		incompleteBodies: calls.filter(
			(q) => q.status >= 200 && q.status < 300 && q.bytes === 0,
		).length,
		httpMs: sample(calls.map((q) => durationMs(q))),
		usedWeight1m: sample(
			calls.map((q) =>
				q.weight == null || q.weight === "" ? null : Number(q.weight),
			),
		),
		byEndpoint: Object.fromEntries(
			[...new Set(calls.map((q) => q.path))].map((path) => {
				const group = calls.filter((q) => q.path === path);
				return [
					path,
					{
						httpMs: sample(group.map((q) => durationMs(q))),
						errors: group.filter((q) => !completeResponse(q)).length,
						bytes: group.reduce(
							(n, q) => n + (Number.isFinite(q.bytes) ? q.bytes : 0),
							0,
						),
					},
				];
			}),
		),
	};
}
