import { createHash } from "node:crypto";
import type { Client } from "@libsql/client";
import { createClient } from "../database/runtimeClient";
import {
	type PositionRiskProfile,
	type PositionTimeHorizon,
	normalizePositionRiskProfile,
	normalizePositionSide,
} from "./positionProfiles";
import { getChinaTimeISO } from "./timeUtils";
import { settlePositionCycleTransitionFeedback } from "./positionCycleTransitionFeedback";

export type PositionCycleRelationType =
	| "independent"
	| "same_direction"
	| "opposite_hedge"
	| "upgrade_transition";

export type PositionCycleTransitionType =
	| "none"
	| "short_to_medium"
	| "short_to_long"
	| "medium_to_long"
	| "opposite_hedge";

export type PositionCycleTransitionStatus =
	| "opened"
	| "opened_pending_source_reduce"
	| "source_reduced"
	| "source_closed"
	| "closed_feedback";

export interface LogicalPositionForCycleRelation {
	positionUid?: string | null;
	symbol: string;
	side: "long" | "short";
	quantity?: number;
	entryPrice?: number;
	leverage?: number;
	marginUsdt?: number;
	riskProfile?: PositionRiskProfile | string | null;
	timeHorizon?: PositionTimeHorizon | string | null;
	openedAt?: string | null;
}

export interface PositionCycleRelation {
	relationType: PositionCycleRelationType;
	sourcePositionUid?: string | null;
	sourceRiskProfile?: PositionRiskProfile;
	targetRiskProfile: PositionRiskProfile;
	side: "long" | "short";
	reason: string;
	suggestedSourceReducePercent?: number;
}

export interface PositionCycleRelationPolicy {
	sameSideMarginCapPercent: number;
	hedgeMarginCapPercent: number;
	shortAgainstLongHedgeMarginCapPercent: number;
	minimumPositionMarginUsdt: number;
	requireHedgeIntent: boolean;
	transitionSourceReducePercent: number;
}

export interface PositionCycleTransitionDecision {
	allowed: boolean;
	action: "pass" | "degrade" | "block";
	adjustedAmountUsdt: number;
	message?: string;
	reasonCode?:
		| "same_side_symbol_margin_cap"
		| "hedge_intent_required"
		| "hedge_margin_cap";
	warnings: string[];
	relations: PositionCycleRelation[];
	transitionType: PositionCycleTransitionType;
	sourcePositionUid?: string | null;
	suggestedSourceReducePercent?: number;
	meta: Record<string, unknown>;
}

export const DEFAULT_POSITION_CYCLE_RELATION_POLICY: PositionCycleRelationPolicy =
	{
		sameSideMarginCapPercent: 0.45,
		hedgeMarginCapPercent: 0.12,
		shortAgainstLongHedgeMarginCapPercent: 0.06,
		minimumPositionMarginUsdt: 10,
		requireHedgeIntent: true,
		transitionSourceReducePercent: 50,
	};

export const POSITION_CYCLE_TRANSITIONS_SQL = `
CREATE TABLE IF NOT EXISTS position_cycle_transitions (
  id TEXT PRIMARY KEY,
  source_position_uid TEXT,
  target_position_uid TEXT,
  symbol TEXT NOT NULL,
  side TEXT NOT NULL,
  from_risk_profile TEXT,
  to_risk_profile TEXT NOT NULL,
  transition_type TEXT NOT NULL,
  relation_type TEXT NOT NULL,
  reason TEXT,
  suggested_source_reduce_percent REAL,
  status TEXT NOT NULL,
  realized_pnl REAL,
  metadata_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  completed_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_position_cycle_transitions_target ON position_cycle_transitions(target_position_uid);
CREATE INDEX IF NOT EXISTS idx_position_cycle_transitions_source ON position_cycle_transitions(source_position_uid);
CREATE INDEX IF NOT EXISTS idx_position_cycle_transitions_status ON position_cycle_transitions(status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_position_cycle_transitions_symbol ON position_cycle_transitions(symbol, created_at DESC);
`;

const dbClient = createClient({
	url: process.env.DATABASE_URL || "file:./.voltagent/trading.db",
});

let transitionTableReady: Promise<void> | null = null;

function numberFromEnv(key: string, fallback: number): number {
	const value = Number.parseFloat(String(process.env[key] ?? ""));
	return Number.isFinite(value) ? value : fallback;
}

function fractionFromEnv(key: string, fallback: number): number {
	const raw = numberFromEnv(key, fallback);
	const fraction = raw > 1 ? raw / 100 : raw;
	return Number.isFinite(fraction) && fraction >= 0 ? fraction : fallback;
}

function booleanFromEnv(key: string, fallback: boolean): boolean {
	const value = String(process.env[key] ?? "")
		.trim()
		.toLowerCase();
	if (!value) return fallback;
	return !["0", "false", "off", "no"].includes(value);
}

export function resolvePositionCycleRelationPolicyFromEnv(): PositionCycleRelationPolicy {
	return {
		sameSideMarginCapPercent: fractionFromEnv(
			"POSITION_CYCLE_SAME_SIDE_MARGIN_CAP_PERCENT",
			DEFAULT_POSITION_CYCLE_RELATION_POLICY.sameSideMarginCapPercent,
		),
		hedgeMarginCapPercent: fractionFromEnv(
			"POSITION_CYCLE_HEDGE_MARGIN_CAP_PERCENT",
			DEFAULT_POSITION_CYCLE_RELATION_POLICY.hedgeMarginCapPercent,
		),
		shortAgainstLongHedgeMarginCapPercent: fractionFromEnv(
			"POSITION_CYCLE_SHORT_AGAINST_LONG_HEDGE_MARGIN_CAP_PERCENT",
			DEFAULT_POSITION_CYCLE_RELATION_POLICY.shortAgainstLongHedgeMarginCapPercent,
		),
		minimumPositionMarginUsdt: numberFromEnv(
			"POSITION_CYCLE_MIN_MARGIN_USDT",
			DEFAULT_POSITION_CYCLE_RELATION_POLICY.minimumPositionMarginUsdt,
		),
		requireHedgeIntent: booleanFromEnv(
			"POSITION_CYCLE_REQUIRE_HEDGE_INTENT",
			DEFAULT_POSITION_CYCLE_RELATION_POLICY.requireHedgeIntent,
		),
		transitionSourceReducePercent: numberFromEnv(
			"POSITION_CYCLE_TRANSITION_SOURCE_REDUCE_PERCENT",
			DEFAULT_POSITION_CYCLE_RELATION_POLICY.transitionSourceReducePercent,
		),
	};
}

export async function ensurePositionCycleTransitionTable(
	client?: Pick<Client, 'executeMultiple'>,
): Promise<void> {
	if (client) {
		await client.executeMultiple(POSITION_CYCLE_TRANSITIONS_SQL);
		return;
	}
	if (!transitionTableReady) {
		transitionTableReady = dbClient
			.executeMultiple(POSITION_CYCLE_TRANSITIONS_SQL)
			.then(() => undefined);
	}
	return transitionTableReady;
}

function normalizeSymbolForRelation(value: unknown): string {
	return String(value || "")
		.trim()
		.toUpperCase()
		.replace(/[-_]?USDT(?:[-_]?SWAP)?$/i, "")
		.replace(/[-_]?PERP$/i, "")
		.replace(/[-_]?SWAP$/i, "")
		.replace(/[^A-Z0-9]/g, "");
}

function profileRank(profile: PositionRiskProfile): number {
	if (profile === "scalp") return 1;
	if (profile === "short_term") return 2;
	if (profile === "medium_term") return 3;
	return 4;
}

function estimatePositionMargin(
	position: LogicalPositionForCycleRelation,
): number {
	if (Number.isFinite(position.marginUsdt) && Number(position.marginUsdt) > 0) {
		return Number(position.marginUsdt);
	}
	const quantity = Math.abs(Number(position.quantity || 0));
	const price = Number(position.entryPrice || 0);
	const leverage = Math.max(1, Number(position.leverage || 1));
	if (quantity <= 0 || price <= 0) return 0;
	return (quantity * price) / leverage;
}

function hasIntentNote(value: unknown): boolean {
	return String(value || "").trim().length >= 6;
}

function classifyTransitionType(
	sourceProfile: PositionRiskProfile | undefined,
	targetProfile: PositionRiskProfile,
): PositionCycleTransitionType {
	if (!sourceProfile) return "none";
	const sourceRank = profileRank(sourceProfile);
	const targetRank = profileRank(targetProfile);
	if (targetRank <= sourceRank) return "none";
	if (
		targetProfile === "medium_term" &&
		sourceRank <= profileRank("short_term")
	)
		return "short_to_medium";
	if (targetProfile === "long_term" && sourceProfile === "medium_term")
		return "medium_to_long";
	if (targetProfile === "long_term" && sourceRank <= profileRank("short_term"))
		return "short_to_long";
	return "none";
}

function createPassDecision(params: {
	amountUsdt: number;
	warnings: string[];
	relations: PositionCycleRelation[];
	transitionType: PositionCycleTransitionType;
	sourcePositionUid?: string | null;
	suggestedSourceReducePercent?: number;
	meta: Record<string, unknown>;
}): PositionCycleTransitionDecision {
	return {
		allowed: true,
		action: params.warnings.length > 0 ? "degrade" : "pass",
		adjustedAmountUsdt: params.amountUsdt,
		warnings: params.warnings,
		relations: params.relations,
		transitionType: params.transitionType,
		sourcePositionUid: params.sourcePositionUid,
		suggestedSourceReducePercent: params.suggestedSourceReducePercent,
		meta: params.meta,
	};
}

export function evaluatePositionCycleTransitionDecision(params: {
	symbol: string;
	side: "long" | "short";
	riskProfile: PositionRiskProfile;
	timeHorizon?: PositionTimeHorizon;
	amountUsdt: number;
	leverage: number;
	totalBalance: number;
	intentNote?: string | null;
	existingPositions: LogicalPositionForCycleRelation[];
	policy?: Partial<PositionCycleRelationPolicy>;
}): PositionCycleTransitionDecision {
	const policy = {
		...DEFAULT_POSITION_CYCLE_RELATION_POLICY,
		...(params.policy || {}),
	};
	const symbol = normalizeSymbolForRelation(params.symbol);
	const side = normalizePositionSide(params.side);
	const targetProfile = normalizePositionRiskProfile(params.riskProfile);
	const totalBalance = Number(params.totalBalance || 0);
	let amountUsdt = Number(params.amountUsdt || 0);
	const warnings: string[] = [];
	const relations: PositionCycleRelation[] = [];

	const symbolPositions = params.existingPositions
		.map((position) => ({
			...position,
			symbol: normalizeSymbolForRelation(position.symbol),
			side: normalizePositionSide(position.side),
			riskProfile: normalizePositionRiskProfile(position.riskProfile),
			marginUsdt: estimatePositionMargin(position),
		}))
		.filter(
			(position) =>
				position.symbol === symbol && Number(position.marginUsdt || 0) > 0,
		);

	const sameSide = symbolPositions.filter((position) => position.side === side);
	const oppositeSide = symbolPositions.filter(
		(position) => position.side !== side,
	);
	const sameSideMargin = sameSide.reduce(
		(sum, position) => sum + Number(position.marginUsdt || 0),
		0,
	);
	const sameSideCap =
		totalBalance > 0
			? totalBalance * Math.max(0, policy.sameSideMarginCapPercent)
			: Number.POSITIVE_INFINITY;

	const upgradeSource = sameSide
		.filter(
			(position) =>
				profileRank(normalizePositionRiskProfile(position.riskProfile)) <
				profileRank(targetProfile),
		)
		.sort((a, b) => {
			const rankDiff =
				profileRank(normalizePositionRiskProfile(b.riskProfile)) -
				profileRank(normalizePositionRiskProfile(a.riskProfile));
			if (rankDiff !== 0) return rankDiff;
			return Number(b.marginUsdt || 0) - Number(a.marginUsdt || 0);
		})[0];
	const transitionType = classifyTransitionType(
		upgradeSource
			? normalizePositionRiskProfile(upgradeSource.riskProfile)
			: undefined,
		targetProfile,
	);

	if (upgradeSource && transitionType !== "none") {
		relations.push({
			relationType: "upgrade_transition",
			sourcePositionUid: upgradeSource.positionUid || null,
			sourceRiskProfile: normalizePositionRiskProfile(
				upgradeSource.riskProfile,
			),
			targetRiskProfile: targetProfile,
			side,
			reason: `${normalizePositionRiskProfile(upgradeSource.riskProfile)} 转入 ${targetProfile}`,
			suggestedSourceReducePercent: policy.transitionSourceReducePercent,
		});
		warnings.push(
			`检测到同向周期过渡：${upgradeSource.positionUid || symbol} ${normalizePositionRiskProfile(upgradeSource.riskProfile)} -> ${targetProfile}，新仓打开后建议减/平来源仓 ${policy.transitionSourceReducePercent.toFixed(0)}%`,
		);
	} else if (sameSide.length > 0) {
		relations.push({
			relationType: "same_direction",
			sourcePositionUid: sameSide[0]?.positionUid || null,
			sourceRiskProfile: normalizePositionRiskProfile(sameSide[0]?.riskProfile),
			targetRiskProfile: targetProfile,
			side,
			reason: "同向多周期叠加",
		});
	}

	if (
		sameSideCap < Number.POSITIVE_INFINITY &&
		sameSideMargin + amountUsdt > sameSideCap
	) {
		const cappedAmount = Math.max(0, sameSideCap - sameSideMargin);
		if (cappedAmount < policy.minimumPositionMarginUsdt) {
			return {
				allowed: false,
				action: "block",
				adjustedAmountUsdt: amountUsdt,
				reasonCode: "same_side_symbol_margin_cap",
				message: `${symbol} 同向多周期保证金将超过账户 ${(policy.sameSideMarginCapPercent * 100).toFixed(0)}% 上限，剩余额度 ${cappedAmount.toFixed(2)} USDT，不足最小开仓金额`,
				warnings,
				relations,
				transitionType,
				sourcePositionUid: upgradeSource?.positionUid || null,
				suggestedSourceReducePercent: relations.find(
					(item) => item.relationType === "upgrade_transition",
				)?.suggestedSourceReducePercent,
				meta: {
					symbol,
					side,
					sameSideMargin,
					sameSideCap,
					requestedAmountUsdt: params.amountUsdt,
					cappedAmount,
					policy,
					relations,
				},
			};
		}
		warnings.push(
			`${symbol} 同向多周期保证金接近账户 ${(policy.sameSideMarginCapPercent * 100).toFixed(0)}% 上限，开仓金额 ${amountUsdt.toFixed(2)} USDT 已收缩为 ${cappedAmount.toFixed(2)} USDT`,
		);
		amountUsdt = Math.min(amountUsdt, cappedAmount);
	}

	if (oppositeSide.length > 0) {
		const oppositeAnchor = oppositeSide
			.slice()
			.sort(
				(a, b) =>
					profileRank(normalizePositionRiskProfile(b.riskProfile)) -
					profileRank(normalizePositionRiskProfile(a.riskProfile)),
			)[0];
		const anchorProfile = normalizePositionRiskProfile(
			oppositeAnchor?.riskProfile,
		);
		const targetIsShortCycle =
			targetProfile === "scalp" || targetProfile === "short_term";
		const anchorIsLongCycle =
			anchorProfile === "long_term" || anchorProfile === "medium_term";
		const hedgeCapPercent =
			targetIsShortCycle && anchorIsLongCycle
				? Math.min(
						policy.hedgeMarginCapPercent,
						policy.shortAgainstLongHedgeMarginCapPercent,
					)
				: policy.hedgeMarginCapPercent;
		const hedgeCap =
			totalBalance > 0
				? totalBalance * Math.max(0, hedgeCapPercent)
				: Number.POSITIVE_INFINITY;
		const newSideMarginAfter = sameSideMargin + amountUsdt;

		relations.push({
			relationType: "opposite_hedge",
			sourcePositionUid: oppositeAnchor?.positionUid || null,
			sourceRiskProfile: anchorProfile,
			targetRiskProfile: targetProfile,
			side,
			reason: `反向对冲 ${anchorProfile} 仓位`,
		});

		if (policy.requireHedgeIntent && !hasIntentNote(params.intentNote)) {
			return {
				allowed: false,
				action: "block",
				adjustedAmountUsdt: amountUsdt,
				reasonCode: "hedge_intent_required",
				message: `${symbol} 存在反向多周期仓位，开反向 hedge 必须在 intentNote 中说明对冲意图和退出条件`,
				warnings,
				relations,
				transitionType: "opposite_hedge",
				sourcePositionUid: oppositeAnchor?.positionUid || null,
				meta: {
					symbol,
					side,
					anchorProfile,
					hedgeCap,
					hedgeCapPercent,
					sameSideMargin,
					requestedAmountUsdt: params.amountUsdt,
					policy,
					relations,
				},
			};
		}

		if (newSideMarginAfter > hedgeCap) {
			const cappedAmount = Math.max(0, hedgeCap - sameSideMargin);
			if (cappedAmount < policy.minimumPositionMarginUsdt) {
				return {
					allowed: false,
					action: "block",
					adjustedAmountUsdt: amountUsdt,
					reasonCode: "hedge_margin_cap",
					message: `${symbol} 反向 hedge 保证金将超过账户 ${(hedgeCapPercent * 100).toFixed(0)}% 上限，剩余额度 ${cappedAmount.toFixed(2)} USDT，不足最小开仓金额`,
					warnings,
					relations,
					transitionType: "opposite_hedge",
					sourcePositionUid: oppositeAnchor?.positionUid || null,
					meta: {
						symbol,
						side,
						anchorProfile,
						hedgeCap,
						hedgeCapPercent,
						sameSideMargin,
						requestedAmountUsdt: params.amountUsdt,
						cappedAmount,
						policy,
						relations,
					},
				};
			}
			warnings.push(
				`${symbol} 反向 hedge 保证金上限为账户 ${(hedgeCapPercent * 100).toFixed(0)}%，开仓金额 ${amountUsdt.toFixed(2)} USDT 已收缩为 ${cappedAmount.toFixed(2)} USDT`,
			);
			amountUsdt = Math.min(amountUsdt, cappedAmount);
		}
	}

	return createPassDecision({
		amountUsdt,
		warnings,
		relations,
		transitionType: oppositeSide.length > 0 ? "opposite_hedge" : transitionType,
		sourcePositionUid: oppositeSide.length > 0
			? relations.find(item => item.relationType === "opposite_hedge")?.sourcePositionUid || null
			: upgradeSource?.positionUid || null,
		suggestedSourceReducePercent: oppositeSide.length > 0 ? undefined : relations.find(
			(item) => item.relationType === "upgrade_transition",
		)?.suggestedSourceReducePercent,
		meta: {
			symbol,
			side,
			targetProfile,
			sameSideMargin,
			oppositeSideMargin: oppositeSide.reduce(
				(sum, position) => sum + Number(position.marginUsdt || 0),
				0,
			),
			requestedAmountUsdt: params.amountUsdt,
			adjustedAmountUsdt: amountUsdt,
			policy,
			relations,
		},
	});
}

export interface PositionCycleTransitionOpenInput {
	sourcePositionUid?: string | null;
	targetPositionUid: string;
	symbol: string;
	side: "long" | "short";
	fromRiskProfile?: PositionRiskProfile | string | null;
	toRiskProfile: PositionRiskProfile | string;
	transitionType: PositionCycleTransitionType;
	relationType: PositionCycleRelationType;
	reason?: string | null;
	suggestedSourceReducePercent?: number | null;
	metadata?: unknown;
	client?: Client;
}

export interface PositionCycleTransitionPlan {
	version: 1;
	sourcePositionUid: string;
	sourceEntryOrderId: string;
	sourceQuantityAtOpen: number;
	sourceExchange: string;
	symbol: string;
	side: "long" | "short";
	fromRiskProfile: PositionRiskProfile;
	toRiskProfile: PositionRiskProfile;
	transitionType: PositionCycleTransitionType;
	relationType: "upgrade_transition" | "opposite_hedge";
	reason: string | null;
	suggestedSourceReducePercent: number | null;
	metadata: Record<string, unknown>;
}

type TransitionExecutor = Pick<Client, "execute">;

export function validatePositionCycleTransitionPlan(plan: PositionCycleTransitionPlan, symbol: string, side: string, profile: string) {
	if (plan.version !== 1 || plan.symbol !== symbol || plan.side !== side || plan.toRiskProfile !== profile ||
		!["long", "short"].includes(side) || !plan.sourcePositionUid || !plan.sourceEntryOrderId || !plan.sourceExchange ||
		!["scalp", "short_term", "medium_term", "long_term"].includes(plan.fromRiskProfile) ||
		!["scalp", "short_term", "medium_term", "long_term"].includes(plan.toRiskProfile) ||
		!Number.isFinite(plan.sourceQuantityAtOpen) || plan.sourceQuantityAtOpen <= 0 ||
		!["upgrade_transition", "opposite_hedge"].includes(plan.relationType) ||
		plan.transitionType !== (plan.relationType === "opposite_hedge" ? "opposite_hedge" : classifyTransitionType(plan.fromRiskProfile, plan.toRiskProfile)) ||
		plan.transitionType === "none" ||
		(plan.suggestedSourceReducePercent !== null && (!Number.isFinite(plan.suggestedSourceReducePercent) || plan.suggestedSourceReducePercent < 0 || plan.suggestedSourceReducePercent > 100)) ||
		(plan.relationType === "opposite_hedge" && Number(plan.suggestedSourceReducePercent) > 0) ||
		!plan.metadata || Array.isArray(plan.metadata) || typeof plan.metadata !== "object")
		throw new Error("冻结周期关系的来源、方向或减仓计划无效");
}

/** Capture the source before the order, while the caller holds the symbol action lock. */
export async function freezePositionCycleTransitionPlan(db: TransitionExecutor, input: Omit<PositionCycleTransitionOpenInput, "targetPositionUid" | "client">): Promise<PositionCycleTransitionPlan> {
	const symbol = normalizeSymbolForRelation(input.symbol), side = normalizePositionSide(input.side);
	const rows = (await db.execute({ sql: "SELECT * FROM positions WHERE position_uid=?", args: [input.sourcePositionUid || ""] })).rows;
	const source = rows[0];
	const from = normalizePositionRiskProfile(input.fromRiskProfile), to = normalizePositionRiskProfile(input.toRiskProfile);
	if (rows.length !== 1 || source.symbol !== symbol || source.risk_profile !== from ||
		!["long", "short"].includes(String(source.side)) || (source.side === side) !== (input.relationType === "upgrade_transition"))
		throw new Error("周期关系与来源逻辑仓身份不一致");
	const plan: PositionCycleTransitionPlan = {
		version: 1, sourcePositionUid: String(source.position_uid), sourceEntryOrderId: String(source.entry_order_id || ""),
		sourceQuantityAtOpen: Number(source.quantity), sourceExchange: String(source.exchange || ""), symbol, side,
		fromRiskProfile: from, toRiskProfile: to, transitionType: input.transitionType,
		relationType: input.relationType as PositionCycleTransitionPlan["relationType"], reason: input.reason || null,
		suggestedSourceReducePercent: input.suggestedSourceReducePercent ?? null,
		metadata: input.metadata && typeof input.metadata === "object" && !Array.isArray(input.metadata) ? input.metadata as Record<string, unknown> : {},
	};
	validatePositionCycleTransitionPlan(plan, symbol, side, to);
	return plan;
}

export function positionCycleTransitionId(plan: Pick<PositionCycleTransitionPlan, "sourcePositionUid" | "relationType">, targetPositionUid: string) {
	return `cycle_transition_${createHash("sha256").update(JSON.stringify([targetPositionUid, plan.sourcePositionUid, plan.relationType])).digest("hex")}`;
}

/** Caller transaction covers target creation/linking as well as its frozen relation. */
export async function persistPositionCycleTransitionPlan(db: TransitionExecutor, plan: PositionCycleTransitionPlan, targetPositionUid: string): Promise<string> {
	validatePositionCycleTransitionPlan(plan, plan.symbol, plan.side, plan.toRiskProfile);
	if (!targetPositionUid || targetPositionUid === plan.sourcePositionUid) throw new Error("周期关系来源仓不能等于目标仓");
	const prior = (await db.execute({ sql: "SELECT * FROM position_cycle_transitions WHERE target_position_uid=? AND source_position_uid=?", args: [targetPositionUid, plan.sourcePositionUid] })).rows;
	if (prior.length) {
		const row = prior[0], metadata = JSON.parse(String(row.metadata_json));
		if (prior.length !== 1 || row.symbol !== plan.symbol || row.side !== plan.side || row.from_risk_profile !== plan.fromRiskProfile ||
			row.to_risk_profile !== plan.toRiskProfile || row.transition_type !== plan.transitionType || row.relation_type !== plan.relationType ||
			metadata.sourceEntryOrderId !== plan.sourceEntryOrderId || metadata.sourceQuantityAtOpen !== plan.sourceQuantityAtOpen ||
			row.suggested_source_reduce_percent !== plan.suggestedSourceReducePercent || row.reason !== plan.reason)
			throw new Error("已有周期关系与冻结计划冲突");
		return String(row.id);
	}
	const rows = (await db.execute({ sql: "SELECT * FROM positions WHERE position_uid IN (?,?)", args: [plan.sourcePositionUid, targetPositionUid] })).rows;
	const source = rows.find(row => row.position_uid === plan.sourcePositionUid), target = rows.find(row => row.position_uid === targetPositionUid);
	const sourceSide = plan.relationType === "upgrade_transition" ? plan.side : plan.side === "long" ? "short" : "long";
	if (!target || target.symbol !== plan.symbol || target.side !== plan.side || target.risk_profile !== plan.toRiskProfile ||
		target.exchange !== plan.sourceExchange || !Number.isFinite(Number(target.quantity)) || Number(target.quantity) <= 0 || !target.entry_order_id ||
		(source && (source.symbol !== plan.symbol || source.side !== sourceSide || source.risk_profile !== plan.fromRiskProfile ||
			source.entry_order_id !== plan.sourceEntryOrderId || source.exchange !== plan.sourceExchange)))
		throw new Error("周期关系与来源或目标逻辑仓凭据不一致");
	if (!source) {
		const entry = (await db.execute({ sql: "SELECT * FROM trades WHERE position_uid=? AND order_id=? AND type='open' AND status='filled'", args: [plan.sourcePositionUid, plan.sourceEntryOrderId] })).rows;
		if (entry.length !== 1 || entry[0].symbol !== plan.symbol || entry[0].side !== sourceSide || entry[0].risk_profile !== plan.fromRiskProfile)
			throw new Error("周期关系来源仓已消失且缺少原始成交凭据");
	}
	const id = positionCycleTransitionId(plan, targetPositionUid), now = getChinaTimeISO();
	const metadata = { ...plan.metadata, sourceQuantityAtOpen: plan.sourceQuantityAtOpen, sourceEntryOrderId: plan.sourceEntryOrderId };
	await db.execute({ sql: `INSERT INTO position_cycle_transitions
      (id,source_position_uid,target_position_uid,symbol,side,from_risk_profile,to_risk_profile,transition_type,relation_type,reason,
       suggested_source_reduce_percent,status,realized_pnl,metadata_json,created_at,updated_at,completed_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,NULL,?,?,?,NULL)`,
		args: [id, plan.sourcePositionUid, targetPositionUid, plan.symbol, plan.side, plan.fromRiskProfile, plan.toRiskProfile, plan.transitionType,
			plan.relationType, plan.reason, plan.suggestedSourceReducePercent,
			plan.relationType === "upgrade_transition" && Number(plan.suggestedSourceReducePercent) > 0 ? "opened_pending_source_reduce" : "opened", JSON.stringify(metadata), now, now] });
	// A source reduced/closed during the interrupted entry must be reflected without changing its frozen baseline.
	if (!source || Number(source.quantity) !== plan.sourceQuantityAtOpen) await settlePositionCycleTransitionFeedback(db, plan.sourcePositionUid);
	return id;
}

export async function recordPositionCycleTransitionOpen(input: PositionCycleTransitionOpenInput): Promise<string | null> {
	if (!input.targetPositionUid) return null;
	if (
		input.relationType === "independent" ||
		input.relationType === "same_direction"
	)
		return null;
	const client = input.client || dbClient;
	await ensurePositionCycleTransitionTable(client);
	const symbol = normalizeSymbolForRelation(input.symbol), side = normalizePositionSide(input.side);
	const from = input.fromRiskProfile ? normalizePositionRiskProfile(input.fromRiskProfile) : null;
	const to = normalizePositionRiskProfile(input.toRiskProfile);
	if (!input.sourcePositionUid || input.sourcePositionUid===input.targetPositionUid || !from ||
		input.transitionType !== (input.relationType==="opposite_hedge" ? "opposite_hedge" : classifyTransitionType(from,to)))
		throw new Error("周期关系缺少一致的来源仓、目标仓或转档类型");
	const percent = input.suggestedSourceReducePercent ?? null;
	if (percent!==null && (!Number.isFinite(percent) || percent<0 || percent>100)) throw new Error("来源仓建议减仓比例无效");
	const tx = await client.transaction("write");
	try {
		const prior = (await tx.execute({sql:"SELECT * FROM position_cycle_transitions WHERE target_position_uid=? AND source_position_uid=?",args:[input.targetPositionUid,input.sourcePositionUid]})).rows;
		if (prior.length) {
			const row=prior[0];
			if (prior.length!==1 || row.symbol!==symbol || row.side!==side || row.from_risk_profile!==from || row.to_risk_profile!==to ||
				row.transition_type!==input.transitionType || row.relation_type!==input.relationType) throw new Error("已有周期关系身份冲突");
			return String(row.id); // Replays retain original rationale, source baseline and terminal feedback.
		}
		const plan = await freezePositionCycleTransitionPlan(tx, input);
		const id = await persistPositionCycleTransitionPlan(tx, plan, input.targetPositionUid);
		await tx.commit(); return id;
	} finally {tx.close();}
}
