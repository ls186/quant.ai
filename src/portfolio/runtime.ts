import type { Client } from "@libsql/client";
import { generateText } from "ai";
import { createRuntimeOpenAIClient } from "../agents/llmConfig";
import { extractLlmUsage } from "../utils/llmUsage";
import {
	dispatchExecutionGuard,
	dispatchContext,
	type DispatchOutcome,
} from "../services/decisionDispatch";
import { createExchangeClient } from "../services/exchangeClient";
import { evaluateCurrentEventRisk } from "../services/eventRiskOverlay";
import { isTradingLoopsEnabled } from "../system/tradingLoopsSwitch";
import { quantEnvironment } from "../quant/environment";
import { capturePortfolio } from "./capture";
import type { PortfolioSnapshot } from "./snapshot";
import { baseline, portfolioPrompt, adjudicate, type Verdict } from "./planner";
import { configuration, claimCycle, recordPlan } from "./store";

type ModelResult = { text: string; model: string; usage: unknown };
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
		await deps.assertCurrent();
		adjudicate(s, rules, deps.now());
		reason = "portfolio_provider_failed";
		started = true;
		result = await deps.complete(portfolioPrompt(s));
		reason = "portfolio_changed";
		await deps.assertCurrent();
		reason = "portfolio_invalid_plan";
		let verdict: Verdict;
		try {
			verdict = adjudicate(s, JSON.parse(result.text), deps.now());
		} catch (error) {
			if (
				error instanceof Error &&
				/^(?:entry_[a-z_]+|review_scope|candidate_scope|exit_evidence|invalid_wait|invalid_review_rule|selection_conflict|stale_plan|unbound_evidence)$/.test(
					error.message,
				)
			)
				reason = "portfolio_" + error.message;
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
		return await deps.execute(s, verdict);
	} catch {
		await db.execute({
			sql: "UPDATE ai_portfolio_cycles SET status=CASE WHEN status='reviewing' THEN 'check_required' ELSE 'rejected' END,reason=?,model=?,usage=?,updated=? WHERE id=? AND status IN ('planning','validated','reviewing')",
			args: [
				reason,
				result?.model ?? null,
				JSON.stringify(result?.usage ?? null),
				deps.now(),
				s.snapshotId,
			],
		});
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
		focusSymbols?: string[];
	},
): Promise<DispatchOutcome> {
	const { policy, epoch } = await configuration(db);
	const environment = quantEnvironment().id;
	const readOnly = !!options.review;
	if (policy.mode === "execute" && !readOnly && !dispatchContext.getStore())
		return {
			started: false,
			completed: false,
			reasonCode: "dispatch_required",
			message: "组合执行需要统一调度",
		};
	const assertCurrent = async () => {
		const active = await configuration(db);
		const mode = (
			await db.execute(
				"SELECT value FROM system_config WHERE key='operation_mode'",
			)
		).rows[0]?.value;
		if (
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
	const s = await capturePortfolio({
		db,
		client: createExchangeClient(),
		policy: readOnly ? { ...policy, mode: "shadow" } : policy,
		epoch,
		cycle: options.cycle,
		allowed: readOnly
			? (options.focusSymbols ?? [])
			: await getPortfolioSymbols(),
		risk: getLatestLiveAccountRisk,
		eventRisk: async () => {
			const r = await evaluateCurrentEventRisk("open", { client: db });
			return {
				blocked: readOnly || r?.action === "block",
				reasons: [
					...(r?.reasons ?? []),
					...(readOnly ? ["review_only", options.review!] : []),
				],
			};
		},
	});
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
			const { openai, modelName } = await createRuntimeOpenAIClient();
			const remaining = s.expiresAt - Date.now();
			if (remaining <= 0) throw Error("expired");
			const started = Date.now();
			const response = await generateText({
				model: openai.chat(modelName),
				temperature: 0.1,
				maxRetries: 0,
				maxOutputTokens: 4096,
				abortSignal: AbortSignal.timeout(Math.min(remaining, 60000)),
				prompt,
			});
			if (response.finishReason !== "stop") throw Error("incomplete");
			return {
				text: response.text,
				model: modelName,
				usage: {
					...extractLlmUsage(response),
					latencyMs: Date.now() - started,
					temperature: 0.1,
					maxOutputTokens: 4096,
					finishReason: response.finishReason,
				},
			};
		},
	});
}
