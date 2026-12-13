import { randomUUID } from "node:crypto";
import type { Client } from "@libsql/client";
import { ensurePositionCycleCandidateTable } from "./positionCycleCandidateSchema";

export interface CandidateReviewOutcome {
	started: boolean;
	completed: boolean;
	reasonCode: string;
	message: string;
	iteration?: number;
	openedPosition?: boolean;
  deferredScannerAlertId?: string;
}

/** End abandoned reviews without releasing any possibly submitted order. */
export async function expirePositionCycleReviews(db: Client, now = new Date().toISOString()): Promise<number> {
	await ensurePositionCycleCandidateTable(db);
	const result = await db.execute({ sql: `UPDATE position_cycle_candidates SET status='rejected',updated_at=?,
		feedback_json=json_set(feedback_json,'$.reason','复核超时或进程中断，本次候选已结束','$.reasonCode','candidate_review_interrupted',
		'$.review.state','failed','$.review.reason','复核超时或进程中断，本次候选已结束','$.review.completedAt',?)
		WHERE status='promoted_to_llm' AND (claim_token IS NULL OR claim_token='') AND linked_position_uid IS NULL
		AND json_extract(feedback_json,'$.review.state')='running'
		AND julianday(json_extract(feedback_json,'$.review.deadlineAt'))<=julianday(?) AND julianday(expires_at)>julianday(?)`, args: [now, now, now, now] });
	return result.rowsAffected;
}

/** Review ownership is distinct from execution ownership. This function never submits or releases an order. */
export async function runPositionCycleReview(db: Client, candidate: { id: string; symbol: string; targetProfile: string },
	run: () => Promise<CandidateReviewOutcome>, timeoutMs = 600000, scannerAlertId?: string): Promise<CandidateReviewOutcome> {
	await ensurePositionCycleCandidateTable(db);
	if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new Error("候选复核期限无效");
	const id = randomUUID(), startedAt = new Date().toISOString();
	const review = { id, state: "running", startedAt, deadlineAt: new Date(Date.now()+timeoutMs).toISOString(), reason: "正在进行 AI 复核" };
	const claimed = await db.execute({ sql: `UPDATE position_cycle_candidates SET status='promoted_to_llm',
		feedback_json=json_set(feedback_json,'$.review',json(?)),updated_at=?
		WHERE id=? AND symbol=? AND target_profile=? AND status IN ('created','promoted_to_llm')
		AND (claim_token IS NULL OR claim_token='') AND linked_position_uid IS NULL
    AND ((? IS NULL AND json_extract(feedback_json,'$.review.id') IS NULL) OR
      (? IS NOT NULL AND json_extract(feedback_json,'$.review.state')='waiting_alert' AND json_extract(feedback_json,'$.review.scannerAlertId')=?))
		AND julianday(expires_at)>julianday(?)`, args: [JSON.stringify(review), startedAt, candidate.id, candidate.symbol, candidate.targetProfile,
      scannerAlertId ?? null, scannerAlertId ?? null, scannerAlertId ?? null, startedAt] });
	if (claimed.rowsAffected !== 1) return { started: false, completed: false, reasonCode: "candidate_review_unavailable", message: "候选已复核、正在复核、已到期或正在执行" };
	let outcome: CandidateReviewOutcome;
	try { outcome = await run(); }
	catch (error) { outcome = { started: true, completed: false, reasonCode: "review_execution_error", message: error instanceof Error ? error.message : String(error) }; }
	try {
		await expirePositionCycleReviews(db);
		const tx = await db.transaction("write");
		try {
			const row = (await tx.execute({ sql: "SELECT * FROM position_cycle_candidates WHERE id=?", args: [candidate.id] })).rows[0];
			const feedback = row ? JSON.parse(String(row.feedback_json)) : {};
			if (!row || feedback.review?.id !== id || feedback.review?.state !== "running") return outcome;
			const executing = Boolean(row.claim_token), linked = Boolean(row.linked_position_uid) || ["opened", "closed_feedback"].includes(String(row.status));
      const waitingAlert = !scannerAlertId && outcome.started && outcome.completed && !outcome.openedPosition && outcome.deferredScannerAlertId;
			const state = executing ? "execution_pending" : linked ? "opened" : !outcome.started ? "not_started" : !outcome.completed ? "failed" :
        waitingAlert ? "waiting_alert" : "no_action";
			const reason = executing ? "复核已结束，开仓执行结果等待核对" : linked ? "复核已形成关联仓位" :
				!outcome.started ? `复核未启动：${outcome.message}` : !outcome.completed ? `复核失败：${outcome.message}` :
        waitingAlert ? "等待原扫描候选的入场提醒" :
				outcome.openedPosition ? "本轮有开仓回报，但本候选未形成关联仓位" : "本轮复核已完成，未形成开仓；等待新的候选信号";
			const terminal = !executing && !linked && !waitingAlert && ["created", "promoted_to_llm"].includes(String(row.status));
			const completedAt = new Date().toISOString();
			feedback.review = { ...review, state, completedAt, reason, outcome, ...(state === "waiting_alert" ? {scannerAlertId:waitingAlert} : {}) };
			if (terminal) { feedback.reason = reason; feedback.reasonCode = `candidate_review_${state}`; }
			await tx.execute({ sql: `UPDATE position_cycle_candidates SET status=?,feedback_json=?,updated_at=?
				WHERE id=? AND json_extract(feedback_json,'$.review.id')=?`,
				args: [terminal ? "rejected" : row.status, JSON.stringify(feedback), completedAt, candidate.id, id] });
			await tx.commit();
		} finally { tx.close(); }
	} catch (error) {
		return { ...outcome, completed: false, reasonCode: "candidate_review_record_failed",
			message: `复核结果保存失败，保留原状态等待核验：${error instanceof Error ? error.message : String(error)}` };
	}
	return outcome;
}
