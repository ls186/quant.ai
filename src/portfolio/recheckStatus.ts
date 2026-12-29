import type { Client } from "@libsql/client";

function parse(value: unknown) {
	if (typeof value !== "string") return null;
	try { return JSON.parse(value); } catch { return null; }
}

// Read both the originating wait and its recheck through the same durable
// claim. A legacy symbol list proves neither enqueue nor completion.
export async function withRecheckStatus<T extends {id: unknown}>(
	db: Pick<Client, "execute">, cycles: T[], now = Date.now(),
) {
	if (!cycles.length) return cycles;
	const {rows} = await db.execute({
		sql: `WITH parents AS (
			SELECT id,environment,epoch,cycle,
				CASE WHEN cycle LIKE 'recheck-%' THEN substr(cycle,9) ELSE id END parent,
				EXISTS (SELECT 1 FROM json_each(proposal,'$.choices')
					WHERE json_extract(value,'$.action')='wait' AND json_extract(value,'$.ruleId')=json_extract(proposal,'$.nextReviewRuleId')
					AND json_extract(proposal,'$.nextReviewRuleId')<>'periodic') waiting
			FROM ai_portfolio_cycles WHERE id IN (SELECT value FROM json_each(?))
		)
		SELECT p.*, claim.value claim, job.value job FROM parents p
		LEFT JOIN system_config claim ON claim.key='portfolio-recheck:'||p.parent
		LEFT JOIN system_config job ON job.key='audit:decision-dispatch:'||
			json_extract(CASE WHEN json_valid(claim.value) THEN claim.value END,'$.jobId')
		WHERE p.waiting OR p.cycle LIKE 'recheck-%' OR claim.key IS NOT NULL`,
		args:[JSON.stringify(cycles.map(c => c.id))],
	});
	const statuses = new Map<unknown, string>();
	for (const row of rows) {
		const jobId = parse(row.claim)?.jobId;
		const job = parse(row.job);
		const opts = job?.options;
		statuses.set(row.id, "unknown");
		if (typeof jobId !== "string" || !jobId || job?.id !== jobId || job.environment !== row.environment ||
			opts?.dispatchKind !== "portfolio" || opts.epoch !== row.epoch || opts.recheckOf !== row.parent ||
			opts.cycle !== "recheck-"+row.parent || job.symbol !== "ALL" ||
			!Array.isArray(job.sources) || job.sources.length !== 1 || job.sources[0] !== "periodic") continue;
		switch (job.status) {
			case "pending":
				if (Number.isSafeInteger(job.expiresAt))
					statuses.set(row.id, job.expiresAt > now ? "pending" : "expired");
				break;
			case "completed":
				if (job.result?.completed === true && job.result?.started === true) statuses.set(row.id, "completed");
				break;
			case "failed": {
				// started means dispatcher callback entry. Only these exact
				// persisted outcomes prove the pre-model wait checks failed.
				const result = job.result;
				if (result?.completed !== false || !result.reasonCode) break;
				if (result.reasonCode === "wait_invalidated" ||
					(result.reasonCode === "dispatch_failed" &&
						["Error: stale_wait","stale_wait"].includes(result.message))) {
					statuses.set(row.id, "wait_invalidated");
				} else if (result.reasonCode === "portfolio_quote") {
					statuses.set(row.id, "quote_blocked");
				} else {
					statuses.set(row.id, "failed");
				}
				break;
			}
			case "running": case "expired": case "interrupted": case "skipped":
				statuses.set(row.id, job.status);
		}
	}
	return cycles.map(c => statuses.has(c.id) ? {...c, recheckStatus:statuses.get(c.id)} : c);
}
