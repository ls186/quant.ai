import type { Client } from "@libsql/client";
import { signalBatch, freshSignals, type SignalBatch } from "../scanner/portfolioSignals";
import { completePortfolio } from "./completion";
import {
	dispatchExecutionGuard,
	recordDispatchModelCall,
	dispatchContext,
	type DispatchOutcome,
} from "../services/decisionDispatch";
import { createExchangeClient } from "../services/exchangeClient";
import { evaluateCurrentEventRisk } from "../services/eventRiskOverlay";
import { isTradingLoopsEnabled } from "../system/tradingLoopsSwitch";
import { quantEnvironment } from "../quant/environment";
import { capturePortfolio } from "./capture";
import type { PortfolioSnapshot } from "./snapshot";
import { baseline, portfolioPrompt, adjudicate, type Verdict, type WaitObservation } from "./planner";
import { retrieveCounterfactualCases } from "./counterfactualCases";
import { buildRecentPerformanceFeedback } from "./adaptation";
import { getExperienceMode, getStandingExperienceLessons } from "./experienceProtocol";
import { configuration, claimCycle, recordPlan } from "./store";
import { assertEntryFresh, executionReason, expiryReason, finalQuoteWindowMs } from "./executionDiagnostics";
import { createLogger } from "../utils/loggerUtils";

const logger = createLogger({ name: "ai-portfolio", level: "info" });

type ModelResult = {
	text: string;
	model: string;
	usage: unknown;
	finishReason?: string;
};

const REPAIRABLE_ADJUDICATION_ERRORS = new Set([
	"invalid_plan",
	"selection_conflict",
	"unbound_evidence",
	"review_scope",
	"candidate_scope",
	"order_scope",
	"exit_evidence",
	"entry_blocked",
	"invalid_wait",
	"invalid_review_rule",
	"entry_method",
]);
const MIN_REPAIR_TTL_MS = 15_000;

function buildRepairPrompt(
	basePrompt: string,
	errorCode: string,
	snapshot: PortfolioSnapshot,
): string {
	const hints: Record<string, string> = {
		selection_conflict:
			"choices 中 action=select 的数量最多为 1；恰有 1 个 select 时 preferred 必须严格等于该 candidateId，0 个 select 时 preferred 只能填 cash 或 keep。",
		unbound_evidence:
			"snapshotId 必须原样等于当前快照 snapshotId，且顶层 evidenceIds 只能从“可引用证据”数组中挑选，不可填入 candidateId、ruleId 或自造字符串。",
		candidate_scope:
			"choices 必须逐一、无遗漏、无重复地覆盖“必评候选清单”中的全部 candidateId。",
		review_scope:
			"reviews 必须恰好覆盖每个 manageable=true 的持仓 positionUid，不得遗漏或多余。",
		order_scope:
			"orderReviews 必须恰好覆盖所有 owner=ai 且 status=resting 的挂单，且至多修改 1 笔。",
		exit_evidence:
			"每条 review 的 thesis 必须复制持仓的 exitEvidence，evidenceIds=[evidenceId]；reduce 需满足 weakening/invalidated 或 profitControls.canProfitReduce/canDecayReduce=true 且附带 reduction；close 需满足 invalidated 或 profitControls.canProfitClose/canFundingClose/canDecayClose=true；tighten_stop 需附带 profitControls.stopTargets 中列出的 stopTier；add 仅限 stance=normal 且 profitControls.addOption.scales 中包含所选 addScale（整轮最多 1 笔且不可与 reduce/close 同时执行）。",
		entry_blocked:
			"当前存在阻断条件、活动组合挂单或非 hold 持仓动作（reduce/close/tighten_stop/add），本轮禁止对任何候选输出 action=select，请将 choices 改为 wait/reject 并将 preferred 设为 keep 或 cash。",
		invalid_wait:
			"仅 action=wait 时必须复制候选的 ruleId 并填写 waitFor；select 和 reject 禁止携带 ruleId 或 waitFor。",
		invalid_review_rule:
			"nextReviewRuleId 只能填 periodic 或某个 action=wait 项的 ruleId。",
		entry_method:
			"仅 action=select 允许填写 execution；选择 gtx 时必须满足候选提供有效 makerPrice 且允许挂单。",
		invalid_plan:
			"输出 JSON 未通过严格 Schema 校验，请检查必填字段、枚举值和禁止额外字段约束（不要用 null 占位）。",
	};
	const detail = hints[errorCode] ?? hints.invalid_plan;
	return (
		basePrompt +
		`\n\n【格式与约束纠错重试】你上一轮输出的 JSON 未通过校验（错误码：${errorCode}，snapshotId=${snapshot.snapshotId}）。` +
		`${detail} 请直接重新输出唯一一个完整、合法的严格 JSON 对象，不要附加任何解释或 Markdown。`
	);
}
// Never shorten the time available to review existing exposure.
function entryOnly(s: PortfolioSnapshot) {
	return s.policy.mode === "execute" && s.candidates.length > 0 &&
		!s.holdings.length && !s.orders.some(o => o.status === "resting");
}
// Read only the most recent eligible decision in this environment, epoch and mode.
// Never relay old model prose, prior signal permissions or executable identifiers.
export async function recentWaits(db:Client,s:PortfolioSnapshot):Promise<WaitObservation[]> {
	if(s.blocks.length || !s.candidates.length)return [];
	const row=(await db.execute({
		sql:`SELECT * FROM ai_portfolio_cycles WHERE environment=? AND epoch=? AND mode=?
			AND as_of>=? AND as_of<? AND updated<=? AND status IN ('reviewed','shadow')
			AND cycle NOT LIKE 'alert-%' AND cycle NOT LIKE 'funding-%'
			ORDER BY as_of DESC LIMIT 1`,
		args:[s.environment,s.epoch,s.policy.mode,s.asOf-6*3600000,s.asOf,s.asOf]
	})).rows[0];
	if(!row?.proposal || (s.recheck && row.id!==s.recheck.parent))return [];
	const {readSnapshots}=await import("../database/portfolioArchive");
	const [last]=await readSnapshots(db,[row]);
	if(last.blocks.length || last.reviewSignals)return [];
	const plan=adjudicate(last,JSON.parse(String(row.proposal)),last.asOf);
	return plan.waits.flatMap(w=>{
		const candidate=last.candidates.find(c=>c.id===w.candidateId && c.budget.ok);
		if(!candidate)return [];
		const {symbol,side,entry,spreadBps}=candidate.quote;
		return [{symbol,side,entry,spreadBps,at:last.asOf,reason:w.reasonCode}];
	});
}

export async function evaluatePortfolio(
	db: Client,
	s: PortfolioSnapshot,
	deps: {
		complete: (prompt: string) => Promise<ModelResult>;
		assertCurrent: () => Promise<void>;
		now: () => number;
		execute?: (s: PortfolioSnapshot, v: Verdict) => Promise<DispatchOutcome>;
	},
): Promise<DispatchOutcome> {
	if (s.policy.mode === "legacy") throw Error("legacy_request");
	const rules = baseline(s);
	if (!(await claimCycle(db, s, rules)))
		return {
			started: false,
			completed: false,
			reasonCode: "duplicate_cycle",
			message: "组合周期已领取",
		};
	let started = false,
		reason = "portfolio_expired";
	let result: ModelResult | undefined;
	try {
		if (entryOnly(s)) assertEntryFresh(s, deps.now(), finalQuoteWindowMs);
		await deps.assertCurrent();
		adjudicate(s, rules, deps.now());
		const hasManageableHolding = s.holdings.some((h) => h.manageable);
		const hasActionableHolding = s.holdings.some((h) => {
			if (!h.manageable) return false;
			if (h.exitEvidence === "invalidated" || h.exitEvidence === "weakening") return true;
			const pc = h.profitControls;
			if (!pc) return false;
			return Boolean(
				pc.canProfitReduce ||
					pc.canProfitClose ||
					pc.canFundingClose ||
					pc.canDecayReduce ||
					pc.canDecayClose ||
					(pc.stopTargets && pc.stopTargets.length > 0) ||
					pc.addOption,
			);
		});
		const hasAiRestingOrder = s.orders.some(
			(o) => o.owner === "ai" && o.status === "resting",
		);
		const hasEligibleCandidate = s.candidates.some((c) => c.budget.ok);
		if (
			s.policy.mode === "execute" &&
			!hasManageableHolding &&
			!hasAiRestingOrder &&
			(s.blocks.length > 0 || !hasEligibleCandidate)
		) {
			const skipReason =
				s.blocks.length > 0 ? "portfolio_entry_blocked" : "no_eligible_entry";
			await db.execute({
				sql: "UPDATE ai_portfolio_cycles SET status='reviewed',reason=?,updated=? WHERE id=? AND status='planning'",
				args: [skipReason, deps.now(), s.snapshotId],
			});
			return {
				started: false,
				completed: true,
				reasonCode: skipReason,
				message:
					s.blocks.length > 0
						? "组合存在阻断条件，已跳过无效评估"
						: "无合格候选，已跳过无效评估",
			};
		}
		// 常规无阻断周期下，若无合格新候选、无活动挂单，且所有可管仓位在硬护栏下仅允许 hold（无任何可合法触发的减仓/平仓/收紧止损/加仓选项），直接跳过冗余模型调用
		if (
			s.policy.mode === "execute" &&
			hasManageableHolding &&
			!hasActionableHolding &&
			!hasAiRestingOrder &&
			!hasEligibleCandidate &&
			s.blocks.length === 0 &&
			!s.reviewSignals &&
			!s.recheck &&
			!s.cycle.startsWith("alert-") &&
			!s.cycle.startsWith("funding-")
		) {
			await db.execute({
				sql: "UPDATE ai_portfolio_cycles SET status='reviewed',reason='no_actionable_review',updated=? WHERE id=? AND status='planning'",
				args: [deps.now(), s.snapshotId],
			});
			return {
				started: false,
				completed: true,
				reasonCode: "no_actionable_review",
				message: "在持仓位状态正常且暂无可触发动作或合格新候选，已跳过冗余 HOLD 评估",
			};
		}
		const prior=await recentWaits(db,s).catch(()=>[]);
		const counterfactualCases = s.policy.counterfactualRecall
			? await retrieveCounterfactualCases(db, s, {
					candidateRulePickId: rules.choices.find((c) => c.action === "select")
						?.candidateId,
				}).catch(() => [])
			: [];
		const recentPerformance = await buildRecentPerformanceFeedback(
			db,
			s.environment,
			s.asOf,
		).catch(() => null);
		const standingExperience =
			getExperienceMode() !== "off"
				? await getStandingExperienceLessons(db, s.environment, s.asOf).catch(() => [])
				: [];
		if(deps.now()>=s.expiresAt)throw Error("stale_plan");
		const basePrompt = portfolioPrompt(
			s,
			prior,
			counterfactualCases,
			recentPerformance,
			standingExperience,
		);
		const parseAndValidate = (rawResult: ModelResult) => {
			if (rawResult.finishReason !== undefined && rawResult.finishReason !== "stop") {
				reason =
					rawResult.finishReason === "length"
						? "portfolio_output_truncated"
						: "portfolio_incomplete";
				throw Error(reason);
			}
			if (!rawResult.text.trim()) {
				reason = "portfolio_empty_response";
				throw Error(reason);
			}
			let parsed: unknown;
			try {
				parsed = JSON.parse(rawResult.text);
			} catch (parseErr) {
				return { ok: false as const, parsed: undefined, error: parseErr };
			}
			try {
				return {
					ok: true as const,
					parsed,
					verdict: adjudicate(s, parsed, deps.now()),
				};
			} catch (adjErr) {
				return { ok: false as const, parsed, error: adjErr };
			}
		};

		if (entryOnly(s)) assertEntryFresh(s, deps.now(), finalQuoteWindowMs);
		reason = "portfolio_provider_failed";
		started = true;
		result = await deps.complete(basePrompt);
		if (result.finishReason !== undefined && result.finishReason !== "stop") {
			reason =
				result.finishReason === "length"
					? "portfolio_output_truncated"
					: "portfolio_incomplete";
			throw Error(reason);
		}
		if (!result.text.trim()) {
			reason = "portfolio_empty_response";
			throw Error(reason);
		}
		reason = "portfolio_changed";
		await deps.assertCurrent();
		reason = "portfolio_invalid_plan";
		let verdict: Verdict;
		let parsedProposal: unknown;
		let attempt = parseAndValidate(result);
		parsedProposal = attempt.parsed;
		if (
			!attempt.ok &&
			parsedProposal &&
			typeof parsedProposal === "object" &&
			!Array.isArray(parsedProposal) &&
			attempt.error instanceof Error &&
			REPAIRABLE_ADJUDICATION_ERRORS.has(attempt.error.message) &&
			s.expiresAt - deps.now() >= MIN_REPAIR_TTL_MS
		) {
			const repairCode = attempt.error.message;
			logger.warn("组合计划触发单次纠错重试", {
				cycleId: s.snapshotId,
				error: repairCode,
				remainingTtlMs: s.expiresAt - deps.now(),
			});
			reason = "portfolio_changed";
			await deps.assertCurrent();
			reason = "portfolio_provider_failed";
			if (entryOnly(s)) {
				reason = "portfolio_expired";
				assertEntryFresh(s, deps.now(), finalQuoteWindowMs);
				reason = "portfolio_provider_failed";
			}
			const repairedResult = await deps.complete(
				buildRepairPrompt(basePrompt, repairCode, s),
			);
			result = repairedResult;
			if (result.finishReason !== undefined && result.finishReason !== "stop") {
				reason =
					result.finishReason === "length"
						? "portfolio_output_truncated"
						: "portfolio_incomplete";
				throw Error(reason);
			}
			if (!result.text.trim()) {
				reason = "portfolio_empty_response";
				throw Error(reason);
			}
			reason = "portfolio_changed";
			await deps.assertCurrent();
			reason = "portfolio_invalid_plan";
			attempt = parseAndValidate(result);
			parsedProposal = attempt.parsed;
		}
		if (attempt.ok) {
			verdict = attempt.verdict;
		} else {
			const error = attempt.error;
			if (
				error instanceof Error &&
				/^(?:entry_[a-z_]+|review_scope|order_scope|candidate_scope|exit_evidence|invalid_wait|invalid_review_rule|selection_conflict|stale_plan|unbound_evidence)$/.test(
					error.message,
				)
			)
				reason = "portfolio_" + error.message;
			const rawObj =
				parsedProposal && typeof parsedProposal === "object" && !Array.isArray(parsedProposal)
					? (parsedProposal as Record<string, unknown>)
					: null;
			const rawChoices = rawObj && Array.isArray(rawObj.choices) ? rawObj.choices : null;
			const choiceSummaries = rawChoices
				? rawChoices.slice(0, 12).map((item) => {
						const c = item && typeof item === "object" ? (item as Record<string, unknown>) : null;
						return {
							id: typeof c?.candidateId === "string" ? c.candidateId : null,
							action: typeof c?.action === "string" ? c.action : null,
							execution: typeof c?.execution === "string" ? c.execution : null,
							reasonCode: typeof c?.reasonCode === "string" ? c.reasonCode : null,
						};
					})
				: null;
			const diag = rawObj
				? {
						snapshotMatch: rawObj.snapshotId === s.snapshotId,
						evidenceIds: Array.isArray(rawObj.evidenceIds)
							? (rawObj.evidenceIds as unknown[]).slice(0, 12)
							: null,
						preferred: rawObj.preferred ?? null,
						stance: rawObj.stance ?? null,
						selectedCount: choiceSummaries
							? choiceSummaries.filter((c) => c.action === "select").length
							: null,
						choices: choiceSummaries,
					}
				: { parseOk: parsedProposal !== undefined };
			logger.warn("组合计划校验未通过", {
				cycleId: s.snapshotId,
				reason,
				model: result.model,
				error: error instanceof Error ? error.message : String(error),
				diag,
			});
			throw error;
		}
		reason = "portfolio_audit_failed";
		await recordPlan(db, s, verdict, result.model, result.usage, deps.now());
		if (s.policy.mode === "shadow")
			return {
				started,
				completed: true,
				reasonCode: "portfolio_shadow",
				message: "组合影子计划已记录",
			};
		reason = "portfolio_execution_unavailable";
		if (!deps.execute) throw Error(reason);
		reason = "portfolio_execution_failed";
		if (verdict.entry) assertEntryFresh(s, deps.now(), finalQuoteWindowMs);
		return await deps.execute(s, verdict);
	} catch (err) {
		const now = deps.now();
		if (reason === "portfolio_execution_failed" || reason === "portfolio_expired")
			reason = executionReason(err, reason);
		if (reason === "portfolio_provider_failed" && err instanceof Error &&
			["TimeoutError","AbortError"].includes(err.name)) reason = "portfolio_model_timeout";
		if (reason !== "portfolio_execution_failed") reason = expiryReason(s, now) ?? reason;
		// Never touch a sending/reserved action here. Only its bound receipt or the
		// recovery worker can release the reservation after the dispatch boundary.
		await db.batch([{
			sql: `UPDATE ai_portfolio_cycles SET status=CASE WHEN status='reviewing' AND EXISTS (
				SELECT 1 FROM ai_portfolio_actions a WHERE a.cycle_id=ai_portfolio_cycles.id
					AND a.status IN ('submitting','check_required','settled')) THEN 'check_required'
				ELSE 'rejected' END,reason=?,model=?,usage=?,updated=?
				WHERE id=? AND status IN ('planning','validated','reviewing')`,
			args: [reason,result?.model ?? null,JSON.stringify(result?.usage ?? null),now,s.snapshotId],
		},{
			sql: `UPDATE ai_portfolio_actions SET status=CASE WHEN status='submitting' THEN 'check_required'
				ELSE 'rejected' END,updated=? WHERE cycle_id=? AND status IN ('validated','submitting')
				AND intent_id IS NULL AND receipt IS NULL AND EXISTS (
					SELECT 1 FROM ai_portfolio_cycles WHERE id=? AND status IN ('rejected','check_required'))`,
			args: [now,s.snapshotId,s.snapshotId],
		}], "write");
		return {
			started,
			completed: false,
			reasonCode: reason,
			message: "组合评估未通过，已记录原因",
		};
	}
}
export async function runPortfolio(
	db: Client,
	options: {
		epoch: string;
		cycle: string;
		review?: string;
		recheckOf?: string;
		focusSymbols?: string[];
		signalBatch?: SignalBatch;
		reviewSignals?: import("../scanner/portfolioSignals").BridgeEvidence[];
	},
): Promise<DispatchOutcome> {
	const { policy, epoch } = await configuration(db);
	const environment = quantEnvironment().id;
	const readOnly = !!options.review;
	const batch = options.signalBatch && signalBatch.parse(options.signalBatch);
	if (batch) {
		const job = dispatchContext.getStore()?.job;
		if (readOnly || !["event","hybrid"].includes(policy.trigger ?? "") ||
			job?.sources.length !== 1 || job.sources[0] !== "scanner" || job.symbol !== "ALL" ||
			options.cycle !== "event-" + batch.closedAt || !freshSignals(batch, Date.now()))
			throw Error("invalid_portfolio_event");
	} else if (!readOnly && policy.trigger === "event") {
		throw Error("periodic_disabled");
	}
	if (policy.mode === "execute" && !readOnly && !dispatchContext.getStore())
		return {
			started: false,
			completed: false,
			reasonCode: "dispatch_required",
			message: "组合执行需要统一调度",
		};
	const assertCurrent = async () => {
		if (batch && !(await (await import("../scanner/portfolioBridge")).signalPipelineEnabled()))
			throw Error("portfolio_changed");
		const active = await configuration(db);
		const mode = (
			await db.execute(
				"SELECT value FROM system_config WHERE key='operation_mode'",
			)
		).rows[0]?.value;
		if (
			(batch && !freshSignals(batch,Date.now())) ||
			mode !== "trading_loop" ||
			epoch !== options.epoch ||
			epoch !== active.epoch ||
			environment !== quantEnvironment().id ||
			!(await isTradingLoopsEnabled()) ||
			policy.mode === "legacy" ||
			(policy.mode === "execute" && !readOnly && !dispatchContext.getStore()) ||
			(await dispatchExecutionGuard(db))
		)
			throw Error("portfolio_changed");
	};
	await assertCurrent();
	const { getPortfolioSymbols } = await import("../scheduler/tradingLoop");
	const { getLatestLiveAccountRisk } = await import(
		"../scheduler/riskCoordinator"
	);
	let recheck: import("./review").WaitWindow | undefined;
	if (options.recheckOf || options.cycle.startsWith("recheck-")) {
		const ctx = dispatchContext.getStore();
		const cfg = await (await import("../services/decisionDispatch")).loadDispatchConfig(db);
		if (!policy.waitRecheck || !cfg.enabled || batch || readOnly || options.reviewSignals || !options.recheckOf ||
			options.cycle !== "recheck-"+options.recheckOf || !ctx?.valid ||
			ctx.job.sources.length !== 1 || ctx.job.sources[0] !== "periodic" || ctx.job.symbol !== "ALL" ||
			ctx.job.options.recheckOf !== options.recheckOf) throw Error("invalid_wait");
		recheck = await (await import("./review")).resolveRecheck(db,environment,epoch,options.recheckOf,Date.now(),cfg.minIntervalMinutes,cfg.gapMinutes);
	}
	const allowed = readOnly ? (options.focusSymbols ?? []) : await getPortfolioSymbols();
	if (batch?.signals.some(item=>!allowed.includes(item.symbol))) throw Error("portfolio_scope");
	const reviewCanExecute = readOnly && policy.mode === "execute" && Boolean(dispatchContext.getStore());
	const s = await capturePortfolio({
		db,
		client: createExchangeClient(),
		policy:
			(readOnly && !reviewCanExecute) || batch?.signals.every((e) => e.readOnly)
				? { ...policy, mode: "shadow" }
				: policy,
		epoch,
		cycle: options.cycle,
		allowed,
		signalBatch: batch,
		reviewSignals: readOnly ? options.reviewSignals : undefined,
		reviewOnly: readOnly,
		recheck,
		risk: getLatestLiveAccountRisk,
		marketGate: true,
		eventRisk: async () => {
			const r = await evaluateCurrentEventRisk("open", { client: db });
			return {
				blocked: r?.action === "block",
				reasons: [
					...(r?.reasons ?? []),
					...(readOnly ? ["review_only", options.review!] : []),
				],
			};
		},
	});
	if (recheck && (s.blocks.length || !s.candidates.some(c => c.budget.ok)))
		return {started:false,completed:false,reasonCode:"wait_invalidated",message:"等待条件失效，已跳过复评"};
	return evaluatePortfolio(db, s, {
		assertCurrent,
		now: Date.now,
		execute: async (snapshot, plan) => {
			const { executePortfolio } = await import("./executor");
			return executePortfolio(
				db,
				createExchangeClient(),
				snapshot,
				plan,
				assertCurrent,
				getLatestLiveAccountRisk,
			);
		},
		complete: async (prompt) => {
			const startedAt = Date.now();
			const deadline = s.expiresAt - (entryOnly(s) ? finalQuoteWindowMs : 0);
			const response = await completePortfolio(prompt, deadline);
			await recordDispatchModelCall(db, {
				model: response.model, startedAt, durationMs: response.usage.latencyMs,
				finishReason: response.finishReason, usage: response.usage,
				textChars: response.text.length, maxOutputTokens: response.usage.maxOutputTokens,
				timeoutMs: Math.min(60000, deadline - startedAt),
			});
			return response;
		},
	});
}
