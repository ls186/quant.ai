/**
 * Bounded Self-Iteration & Live Performance Feedback for Portfolio AI.
 *
 * L1: Aggregates strictly pre-decision real trade outcomes + entry counterfactuals
 *     + mid-trade review counterfactuals (tighten_stop / reduce / close / add)
 *     into a compact objective performance digest for the planner prompt.
 * L2: Maintains a strictly bounded whitelist of strategy knobs (never loosening
 *     hard loss floors, max leverage, or native exchange stop rules), proposes
 *     single-step Challenger adjustments once minimum evidence accumulates,
 *     validates Champion vs Challenger out-of-sample on newly settled cases,
 *     auto-promotes when out-of-sample edge & drawdown gates pass, and
 *     auto-rolls back to the prior Champion if live post-promotion edge degrades.
 */

import { randomUUID } from "node:crypto";
import type { Client } from "@libsql/client";
import { z } from "zod";

export const ADAPTATION_SCHEMA = `
CREATE TABLE IF NOT EXISTS ai_portfolio_adaptation_state (
  environment TEXT PRIMARY KEY,
  auto_promote INTEGER NOT NULL DEFAULT 1,
  champion_version INTEGER NOT NULL DEFAULT 1,
  champion_knobs TEXT NOT NULL,
  champion_activated_at INTEGER NOT NULL,
  previous_champion_version INTEGER,
  previous_champion_knobs TEXT,
  challenger_json TEXT,
  cooldown_until INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS ai_portfolio_adaptation_events (
  id TEXT PRIMARY KEY,
  environment TEXT NOT NULL,
  event_type TEXT NOT NULL,
  from_version INTEGER NOT NULL,
  to_version INTEGER NOT NULL,
  knobs_before TEXT NOT NULL,
  knobs_after TEXT NOT NULL,
  metrics_json TEXT NOT NULL,
  reason TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS portfolio_adapt_events_lookup
  ON ai_portfolio_adaptation_events(environment, created_at DESC);
`;

export const adaptationKnobsSchema = z.strictObject({
	/** Strictly bounded in [0.5, 1.0]: allows de-risking on negative edge & recovery back to 1.0, never exceeds user ceiling. */
	riskScale: z.number().min(0.5).max(1.0),
	executionBias: z.enum(["balanced", "prefer_gtx", "prefer_ioc"]),
	breakevenMinR: z.number().min(0.6).max(1.2),
	profitReduceMinR: z.number().min(0.8).max(1.5),
	profitCloseMinR: z.number().min(1.5).max(2.4),
	pyramidAddMinR: z.number().min(0.8).max(1.6).transform(value => Math.max(1, value)),
	pyramidAddEnabled: z.boolean(),
	antiChase4hPct: z.number().min(0.035).max(0.055),
	fallbackTpR: z.number().min(2.5).max(3.5),
});

export type AdaptationKnobs = z.infer<typeof adaptationKnobsSchema>;

export const DEFAULT_ADAPTATION_KNOBS: AdaptationKnobs = {
	riskScale: 1.0,
	executionBias: "balanced",
	breakevenMinR: 0.8,
	profitReduceMinR: 1.0,
	profitCloseMinR: 1.8,
	pyramidAddMinR: 1.0,
	pyramidAddEnabled: true,
	antiChase4hPct: 0.045,
	fallbackTpR: 3.0,
};

export interface ShadowChallenger {
	id: string;
	baseVersion: number;
	proposedKnobs: AdaptationKnobs;
	changedKeys: string[];
	rationale: string;
	createdAt: number;
	minShadowSamples: number;
	shadowEvaluations: number;
	championShadowR: number;
	challengerShadowR: number;
	championPeakR: number;
	championMaxDdR: number;
	challengerPeakR: number;
	challengerMaxDdR: number;
	evaluatedCaseIds: string[];
}

export interface PortfolioAdaptationState {
	environment: string;
	autoPromote: boolean;
	championVersion: number;
	championKnobs: AdaptationKnobs;
	championActivatedAt: number;
	previousChampionVersion: number | null;
	previousChampionKnobs: AdaptationKnobs | null;
	challenger: ShadowChallenger | null;
	cooldownUntil: number;
	updatedAt: number;
}

export interface ActionPerformanceBucket {
	count: number;
	avgDeltaR: number | null;
	helpfulRate: number | null;
}

export interface RecentPerformanceFeedback {
	windowDays: number;
	totalEvidence: number;
	sampleSufficient: boolean;
	minRequiredSamples: number;
	realClosedTrades: {
		count: number;
		winRate: number | null;
		netPnlUsdt: number;
		longCount: number;
		longNetPnlUsdt: number;
		shortCount: number;
		shortNetPnlUsdt: number;
	};
	entryCounterfactuals: {
		count: number;
		selectCount: number;
		selectAvgDeltaR: number | null;
		waitAvgDeltaR: number | null;
		gtxVsIocCount: number;
		gtxVsIocAvgDeltaR: number | null;
		longAvgDeltaR: number | null;
		shortAvgDeltaR: number | null;
		winnerMedianMfeR: number | null;
	};
	reviewCounterfactuals: {
		total: number;
		tighten_stop: ActionPerformanceBucket;
		reduce: ActionPerformanceBucket;
		close: ActionPerformanceBucket;
		add: ActionPerformanceBucket;
	};
}

export const MIN_PROPOSAL_SAMPLES = 20;
export const MIN_PROPOSAL_SPAN_MS = 3 * 86_400_000;
export const DEFAULT_MIN_SHADOW_SAMPLES = 12;
export const SHADOW_EXPIRE_MS = 7 * 86_400_000;
export const PROMOTION_MIN_EDGE_R = 0.4;
export const PROMOTION_MAX_DD_PENALTY_R = 0.5;
export const ROLLBACK_MIN_SAMPLES = 8;
export const ROLLBACK_AVG_DELTA_R = -0.25;
export const ROLLBACK_CUM_R = -2.5;
export const PROMOTION_COOLDOWN_MS = 24 * 3_600_000;
export const ROLLBACK_COOLDOWN_MS = 48 * 3_600_000;

const round = (v: number, digits = 4) => {
	const factor = 10 ** digits;
	return Math.round(v * factor) / factor;
};
const clamp = (v: number, min: number, max: number) =>
	Math.max(min, Math.min(max, v));
const avg = (nums: number[]): number | null =>
	nums.length ? round(nums.reduce((s, x) => s + x, 0) / nums.length, 4) : null;
const median = (nums: number[]): number | null => {
	if (!nums.length) return null;
	const sorted = [...nums].sort((a, b) => a - b);
	const mid = Math.floor(sorted.length / 2);
	return round(
		sorted.length % 2 === 1
			? sorted[mid]
			: (sorted[mid - 1] + sorted[mid]) / 2,
		4,
	);
};

export function sanitizeKnobs(raw: unknown): AdaptationKnobs {
	const parsed = adaptationKnobsSchema.safeParse(raw);
	return parsed.success ? parsed.data : { ...DEFAULT_ADAPTATION_KNOBS };
}

export async function readAdaptationState(
	db: Pick<Client, "execute">,
	environment: string,
	now = Date.now(),
): Promise<PortfolioAdaptationState> {
	const hasTable = (
		await db.execute(
			"SELECT 1 FROM sqlite_master WHERE type='table' AND name='ai_portfolio_adaptation_state'",
		)
	).rows.length;
	if (!hasTable) {
		return {
			environment,
			autoPromote: true,
			championVersion: 1,
			championKnobs: { ...DEFAULT_ADAPTATION_KNOBS },
			championActivatedAt: now,
			previousChampionVersion: null,
			previousChampionKnobs: null,
			challenger: null,
			cooldownUntil: 0,
			updatedAt: now,
		};
	}
	const row = (
		await db.execute({
			sql: "SELECT * FROM ai_portfolio_adaptation_state WHERE environment=?",
			args: [environment],
		})
	).rows[0];
	if (!row) {
		return {
			environment,
			autoPromote: true,
			championVersion: 1,
			championKnobs: { ...DEFAULT_ADAPTATION_KNOBS },
			championActivatedAt: now,
			previousChampionVersion: null,
			previousChampionKnobs: null,
			challenger: null,
			cooldownUntil: 0,
			updatedAt: now,
		};
	}
	let challenger: ShadowChallenger | null = null;
	if (row.challenger_json) {
		try {
			challenger = JSON.parse(String(row.challenger_json)) as ShadowChallenger;
			if (challenger && typeof challenger === "object" && challenger.proposedKnobs) {
				challenger.proposedKnobs = sanitizeKnobs(challenger.proposedKnobs);
			}
		} catch {
			challenger = null;
		}
	}
	return {
		environment,
		autoPromote: Number(row.auto_promote ?? 1) !== 0,
		championVersion: Math.max(1, Number(row.champion_version ?? 1)),
		championKnobs: sanitizeKnobs(JSON.parse(String(row.champion_knobs || "{}"))),
		championActivatedAt: Number(row.champion_activated_at ?? now),
		previousChampionVersion:
			row.previous_champion_version != null
				? Number(row.previous_champion_version)
				: null,
		previousChampionKnobs: row.previous_champion_knobs
			? sanitizeKnobs(JSON.parse(String(row.previous_champion_knobs)))
			: null,
		challenger,
		cooldownUntil: Number(row.cooldown_until ?? 0),
		updatedAt: Number(row.updated_at ?? now),
	};
}

async function saveAdaptationState(
	db: Pick<Client, "execute">,
	state: PortfolioAdaptationState,
): Promise<void> {
	await db.execute({
		sql: `INSERT INTO ai_portfolio_adaptation_state (
      environment, auto_promote, champion_version, champion_knobs, champion_activated_at,
      previous_champion_version, previous_champion_knobs, challenger_json, cooldown_until, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(environment) DO UPDATE SET
      auto_promote = excluded.auto_promote,
      champion_version = excluded.champion_version,
      champion_knobs = excluded.champion_knobs,
      champion_activated_at = excluded.champion_activated_at,
      previous_champion_version = excluded.previous_champion_version,
      previous_champion_knobs = excluded.previous_champion_knobs,
      challenger_json = excluded.challenger_json,
      cooldown_until = excluded.cooldown_until,
      updated_at = excluded.updated_at`,
		args: [
			state.environment,
			state.autoPromote ? 1 : 0,
			state.championVersion,
			JSON.stringify(state.championKnobs),
			state.championActivatedAt,
			state.previousChampionVersion,
			state.previousChampionKnobs
				? JSON.stringify(state.previousChampionKnobs)
				: null,
			state.challenger ? JSON.stringify(state.challenger) : null,
			state.cooldownUntil,
			state.updatedAt,
		],
	});
}

async function recordAdaptationEvent(
	db: Pick<Client, "execute">,
	event: {
		environment: string;
		eventType:
			| "challenger_created"
			| "auto_promoted"
			| "shadow_rejected"
			| "auto_rollback"
			| "manual_rollback"
			| "config_updated";
		fromVersion: number;
		toVersion: number;
		knobsBefore: AdaptationKnobs;
		knobsAfter: AdaptationKnobs;
		metrics: Record<string, unknown>;
		reason: string;
		now: number;
	},
): Promise<void> {
	await db.execute({
		sql: `INSERT INTO ai_portfolio_adaptation_events (
      id, environment, event_type, from_version, to_version,
      knobs_before, knobs_after, metrics_json, reason, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		args: [
			randomUUID(),
			event.environment,
			event.eventType,
			event.fromVersion,
			event.toVersion,
			JSON.stringify(event.knobsBefore),
			JSON.stringify(event.knobsAfter),
			JSON.stringify(event.metrics),
			event.reason,
			event.now,
		],
	});
}

/**
 * L1: Build strictly pre-`asOf` objective recent performance feedback for Portfolio AI.
 */
export async function buildRecentPerformanceFeedback(
	db: Pick<Client, "execute">,
	environment: string,
	asOf = Date.now(),
	windowDays = 14,
): Promise<RecentPerformanceFeedback> {
	const sinceMs = asOf - windowDays * 86_400_000;
	const tables = new Set(
		(
			await db.execute("SELECT name FROM sqlite_master WHERE type='table'")
		).rows.map((r) => String(r.name)),
	);

	// 1. Real closed portfolio positions (joined via ai_portfolio_actions receipt.uid or trades attribution)
	let closedCount = 0;
	let wins = 0;
	let netPnlUsdt = 0;
	let longCount = 0;
	let longNetPnlUsdt = 0;
	let shortCount = 0;
	let shortNetPnlUsdt = 0;
	if (tables.has("trades") && tables.has("ai_portfolio_actions")) {
		const tradeRows = (
			await db.execute({
				sql: `WITH pf_uids AS (
          SELECT DISTINCT json_extract(a.receipt, '$.uid') AS uid
          FROM ai_portfolio_actions a
          JOIN ai_portfolio_cycles c ON c.id = a.cycle_id
          WHERE c.environment = ? AND a.action = 'select'
            AND a.status IN ('settled', 'partially_filled')
            AND json_extract(a.receipt, '$.uid') IS NOT NULL
        )
        SELECT t.position_uid, t.side,
          SUM(CASE WHEN t.type='open' THEN abs(t.quantity) ELSE 0 END) AS open_qty,
          SUM(CASE WHEN t.type='close' THEN abs(t.quantity) ELSE 0 END) AS close_qty,
          SUM(CASE WHEN t.type='close' THEN t.pnl ELSE 0 END) AS net_pnl,
          MAX(CASE WHEN t.type='close' THEN t.timestamp END) AS closed_at
        FROM trades t
        JOIN pf_uids u ON u.uid = t.position_uid
        WHERE t.status = 'filled'
        GROUP BY t.position_uid
        HAVING open_qty > 0 AND abs(open_qty - close_qty) <= 1e-8`,
				args: [environment],
			})
		).rows;
		// Parse timestamps in JS so mixed +08:00 and UTC 'Z' strings never suffer 8h lexical drift.
		const filtered = tradeRows
			.map((r) => ({ r, closedMs: Date.parse(String(r.closed_at || "")) }))
			.filter(({ closedMs }) => Number.isFinite(closedMs) && closedMs >= sinceMs && closedMs < asOf)
			.sort((a, b) => b.closedMs - a.closedMs)
			.slice(0, 40);
		for (const { r } of filtered) {
			const pnl = Number(r.net_pnl);
			if (!Number.isFinite(pnl)) continue;
			closedCount++;
			netPnlUsdt += pnl;
			if (pnl > 0) wins++;
			if (r.side === "long") {
				longCount++;
				longNetPnlUsdt += pnl;
			} else if (r.side === "short") {
				shortCount++;
				shortNetPnlUsdt += pnl;
			}
		}
	}

	// 2. Entry counterfactuals strictly settled before asOf
	const selectDeltas: number[] = [];
	const waitDeltas: number[] = [];
	const execDeltas: number[] = [];
	const longDeltas: number[] = [];
	const shortDeltas: number[] = [];
	const winnerMfes: number[] = [];
	let entryCfCount = 0;
	if (tables.has("ai_portfolio_counterfactual_cases")) {
		const cfRows = (
			await db.execute({
				sql: `SELECT action, side, delta_r, execution_delta_r, action_r, mfe_r
          FROM ai_portfolio_counterfactual_cases
          WHERE environment = ? AND settled_at >= ? AND settled_at < ?
          ORDER BY settled_at DESC LIMIT 80`,
				args: [environment, sinceMs, asOf],
			})
		).rows;
		entryCfCount = cfRows.length;
		for (const r of cfRows) {
			const d = Number(r.delta_r);
			if (!Number.isFinite(d)) continue;
			if (r.action === "select") {
				selectDeltas.push(d);
				if (r.side === "long") longDeltas.push(d);
				else if (r.side === "short") shortDeltas.push(d);
				const mfe = Number(r.mfe_r);
				const actR = Number(r.action_r);
				if (Number.isFinite(mfe) && mfe > 0 && Number.isFinite(actR) && actR > 0) {
					winnerMfes.push(mfe);
				}
			} else if (r.action === "wait") {
				waitDeltas.push(d);
			}
			if (r.execution_delta_r !== null && r.execution_delta_r !== undefined) {
				const ed = Number(r.execution_delta_r);
				if (Number.isFinite(ed)) execDeltas.push(ed);
			}
		}
	}

	// 3. Mid-trade review counterfactuals strictly settled before asOf
	const reviewBuckets: Record<"tighten_stop" | "reduce" | "close" | "add", number[]> = {
		tighten_stop: [],
		reduce: [],
		close: [],
		add: [],
	};
	let reviewTotal = 0;
	if (tables.has("ai_portfolio_review_counterfactuals")) {
		const rcfRows = (
			await db.execute({
				sql: `SELECT action, delta_r
          FROM ai_portfolio_review_counterfactuals
          WHERE environment = ? AND settled_at >= ? AND settled_at < ?
          ORDER BY settled_at DESC LIMIT 80`,
				args: [environment, sinceMs, asOf],
			})
		).rows;
		for (const r of rcfRows) {
			const act = String(r.action);
			const d = Number(r.delta_r);
			if (
				Number.isFinite(d) &&
				(act === "tighten_stop" || act === "reduce" || act === "close" || act === "add")
			) {
				reviewBuckets[act].push(d);
				reviewTotal++;
			}
		}
	}

	const toBucket = (vals: number[]): ActionPerformanceBucket => ({
		count: vals.length,
		avgDeltaR: avg(vals),
		helpfulRate: vals.length
			? round(vals.filter((v) => v > 0).length / vals.length, 3)
			: null,
	});

	const totalEvidence = entryCfCount + reviewTotal;
	return {
		windowDays,
		totalEvidence,
		sampleSufficient: totalEvidence >= MIN_PROPOSAL_SAMPLES,
		minRequiredSamples: MIN_PROPOSAL_SAMPLES,
		realClosedTrades: {
			count: closedCount,
			winRate: closedCount > 0 ? round(wins / closedCount, 3) : null,
			netPnlUsdt: round(netPnlUsdt, 2),
			longCount,
			longNetPnlUsdt: round(longNetPnlUsdt, 2),
			shortCount,
			shortNetPnlUsdt: round(shortNetPnlUsdt, 2),
		},
		entryCounterfactuals: {
			count: entryCfCount,
			selectCount: selectDeltas.length,
			selectAvgDeltaR: avg(selectDeltas),
			waitAvgDeltaR: avg(waitDeltas),
			gtxVsIocCount: execDeltas.length,
			gtxVsIocAvgDeltaR: avg(execDeltas),
			longAvgDeltaR: avg(longDeltas),
			shortAvgDeltaR: avg(shortDeltas),
			winnerMedianMfeR: median(winnerMfes),
		},
		reviewCounterfactuals: {
			total: reviewTotal,
			tighten_stop: toBucket(reviewBuckets.tighten_stop),
			reduce: toBucket(reviewBuckets.reduce),
			close: toBucket(reviewBuckets.close),
			add: toBucket(reviewBuckets.add),
		},
	};
}

/**
 * Deterministic bounded Challenger proposal generator (max 1-2 knobs changed, <= 20% step).
 * Never proposes changes outside strict whitelist bounds.
 */
export function proposeBoundedChallenger(
	champion: AdaptationKnobs,
	feedback: RecentPerformanceFeedback,
): { proposedKnobs: AdaptationKnobs; changedKeys: string[]; rationale: string } | null {
	if (!feedback.sampleSufficient) return null;
	const next: AdaptationKnobs = { ...champion };
	const reasons: string[] = [];
	const changed: string[] = [];

	// Priority 1: Risk scale de-risk on persistent negative selection edge, or recover when edge turns positive
	const sel = feedback.entryCounterfactuals;
	if (sel.selectCount >= 12 && sel.selectAvgDeltaR !== null) {
		if (sel.selectAvgDeltaR <= -0.2 && champion.riskScale > 0.5) {
			next.riskScale = round(clamp(champion.riskScale - 0.15, 0.5, 1.0), 2);
			if (next.riskScale !== champion.riskScale) {
				changed.push("riskScale");
				reasons.push(
					`近期开仓均值 deltaR=${sel.selectAvgDeltaR.toFixed(2)}R (${sel.selectCount}笔)，收缩风险系数 ${champion.riskScale}→${next.riskScale}`,
				);
			}
		} else if (sel.selectAvgDeltaR >= 0.15 && champion.riskScale < 1.0) {
			next.riskScale = round(clamp(champion.riskScale + 0.15, 0.5, 1.0), 2);
			if (next.riskScale !== champion.riskScale) {
				changed.push("riskScale");
				reasons.push(
					`近期开仓均值 deltaR=+${sel.selectAvgDeltaR.toFixed(2)}R (${sel.selectCount}笔)，恢复风险系数 ${champion.riskScale}→${next.riskScale}`,
				);
			}
		}
	}

	// Priority 2: Execution bias (GTX vs IOC) if clear evidence
	if (
		changed.length < 2 &&
		sel.gtxVsIocCount >= 8 &&
		sel.gtxVsIocAvgDeltaR !== null
	) {
		if (sel.gtxVsIocAvgDeltaR >= 0.18 && champion.executionBias !== "prefer_gtx") {
			next.executionBias = "prefer_gtx";
			changed.push("executionBias");
			reasons.push(
				`GTX 相对 IOC 净差 +${sel.gtxVsIocAvgDeltaR.toFixed(2)}R (${sel.gtxVsIocCount}笔)，倾向优先挂单`,
			);
		} else if (
			sel.gtxVsIocAvgDeltaR <= -0.18 &&
			champion.executionBias !== "prefer_ioc"
		) {
			next.executionBias = "prefer_ioc";
			changed.push("executionBias");
			reasons.push(
				`GTX 相对 IOC 净差 ${sel.gtxVsIocAvgDeltaR.toFixed(2)}R (${sel.gtxVsIocCount}笔)，倾向优先 IOC`,
			);
		}
	}

	// Priority 3: Mid-trade breakeven tighten_stop threshold
	const ts = feedback.reviewCounterfactuals.tighten_stop;
	if (changed.length < 2 && ts.count >= 6 && ts.avgDeltaR !== null) {
		if (ts.avgDeltaR <= -0.15 && champion.breakevenMinR < 1.2) {
			next.breakevenMinR = round(clamp(champion.breakevenMinR + 0.15, 0.6, 1.2), 2);
			if (next.breakevenMinR !== champion.breakevenMinR) {
				changed.push("breakevenMinR");
				reasons.push(
					`推保本反事实均值 ${ts.avgDeltaR.toFixed(2)}R (${ts.count}笔)，延后保本门槛 ${champion.breakevenMinR}R→${next.breakevenMinR}R`,
				);
			}
		} else if (ts.avgDeltaR >= 0.15 && champion.breakevenMinR > 0.6) {
			next.breakevenMinR = round(clamp(champion.breakevenMinR - 0.1, 0.6, 1.2), 2);
			if (next.breakevenMinR !== champion.breakevenMinR) {
				changed.push("breakevenMinR");
				reasons.push(
					`推保本反事实均值 +${ts.avgDeltaR.toFixed(2)}R (${ts.count}笔)，适度前移保本门槛 ${champion.breakevenMinR}R→${next.breakevenMinR}R`,
				);
			}
		}
	}

	// Priority 4: Mid-trade profit reduce threshold
	const red = feedback.reviewCounterfactuals.reduce;
	if (changed.length < 2 && red.count >= 6 && red.avgDeltaR !== null) {
		if (red.avgDeltaR <= -0.15 && champion.profitReduceMinR < 1.5) {
			next.profitReduceMinR = round(clamp(champion.profitReduceMinR + 0.15, 0.8, 1.5), 2);
			if (next.profitReduceMinR !== champion.profitReduceMinR) {
				changed.push("profitReduceMinR");
				reasons.push(
					`分批减仓反事实均值 ${red.avgDeltaR.toFixed(2)}R (${red.count}笔)，抬高止盈减仓门槛 ${champion.profitReduceMinR}R→${next.profitReduceMinR}R`,
				);
			}
		} else if (red.avgDeltaR >= 0.15 && champion.profitReduceMinR > 0.8) {
			next.profitReduceMinR = round(clamp(champion.profitReduceMinR - 0.1, 0.8, 1.5), 2);
			if (next.profitReduceMinR !== champion.profitReduceMinR) {
				changed.push("profitReduceMinR");
				reasons.push(
					`分批减仓反事实均值 +${red.avgDeltaR.toFixed(2)}R (${red.count}笔)，适度前移减仓门槛 ${champion.profitReduceMinR}R→${next.profitReduceMinR}R`,
				);
			}
		}
	}

	// Priority 5: Pyramid add performance guard
	const addStats = feedback.reviewCounterfactuals.add;
	if (changed.length < 2 && addStats.count >= 5 && addStats.avgDeltaR !== null) {
		if (addStats.avgDeltaR <= -0.2) {
			if (champion.pyramidAddEnabled && champion.pyramidAddMinR >= 1.4) {
				next.pyramidAddEnabled = false;
				changed.push("pyramidAddEnabled");
				reasons.push(
					`浮盈加仓反事实均值 ${addStats.avgDeltaR.toFixed(2)}R (${addStats.count}笔)，暂停组合自动加仓`,
				);
			} else if (champion.pyramidAddEnabled) {
				next.pyramidAddMinR = round(clamp(champion.pyramidAddMinR + 0.2, 0.8, 1.6), 2);
				changed.push("pyramidAddMinR");
				reasons.push(
					`浮盈加仓反事实均值 ${addStats.avgDeltaR.toFixed(2)}R (${addStats.count}笔)，提高加仓门槛 ${champion.pyramidAddMinR}R→${next.pyramidAddMinR}R`,
				);
			}
		}
	}

	// Priority 6: Fallback TP R-multiple calibration from winner MFE distribution
	if (
		changed.length < 2 &&
		sel.selectCount >= 15 &&
		sel.winnerMedianMfeR !== null
	) {
		if (sel.winnerMedianMfeR < 2.6 && champion.fallbackTpR > 2.5) {
			next.fallbackTpR = round(clamp(champion.fallbackTpR - 0.25, 2.5, 3.5), 2);
			if (next.fallbackTpR !== champion.fallbackTpR) {
				changed.push("fallbackTpR");
				reasons.push(
					`盈利单中位 MFE=${sel.winnerMedianMfeR.toFixed(2)}R，收拢兜底止盈 ${champion.fallbackTpR}R→${next.fallbackTpR}R`,
				);
			}
		} else if (sel.winnerMedianMfeR > 3.2 && champion.fallbackTpR < 3.5) {
			next.fallbackTpR = round(clamp(champion.fallbackTpR + 0.25, 2.5, 3.5), 2);
			if (next.fallbackTpR !== champion.fallbackTpR) {
				changed.push("fallbackTpR");
				reasons.push(
					`盈利单中位 MFE=${sel.winnerMedianMfeR.toFixed(2)}R，放宽兜底止盈 ${champion.fallbackTpR}R→${next.fallbackTpR}R`,
				);
			}
		}
	}

	if (!changed.length) return null;
	return {
		proposedKnobs: adaptationKnobsSchema.parse(next),
		changedKeys: changed,
		rationale: reasons.join("；"),
	};
}

/**
 * Deterministically score Champion vs Challenger on one newly settled out-of-sample case.
 */
function scoreOutOfSampleEntryCase(
	knobs: AdaptationKnobs,
	row: {
		action: string;
		execution: string | null;
		action_r: number;
		counterfactual_r: number;
		execution_delta_r: number | null;
		mfe_r: number | null;
		features: Record<string, unknown>;
	},
): number {
	if (row.action !== "select") return 0;
	let baseR = Number(row.action_r || 0);
	// Anti-chase filter effect (supports both nested 'market.return4h' and legacy flat 'return4h')
	const ret4h = Math.abs(Number(row.features?.["market.return4h"] ?? row.features?.return4h ?? 0));
	if (Number.isFinite(ret4h) && ret4h > knobs.antiChase4hPct) {
		return 0;
	}
	// Execution bias effect (when execution_delta_r is observed)
	if (row.execution_delta_r !== null && Number.isFinite(row.execution_delta_r)) {
		if (knobs.executionBias === "prefer_gtx" && row.execution === "ioc") {
			baseR += row.execution_delta_r;
		} else if (knobs.executionBias === "prefer_ioc" && row.execution === "gtx") {
			baseR -= row.execution_delta_r;
		}
	}
	// Fallback TP R calibration effect
	if (row.mfe_r !== null && Number.isFinite(row.mfe_r)) {
		if (row.mfe_r >= knobs.fallbackTpR && baseR < knobs.fallbackTpR) {
			baseR = knobs.fallbackTpR - 0.05;
		}
	}
	return round(baseR * knobs.riskScale, 4);
}

function scoreOutOfSampleReviewCase(
	knobs: AdaptationKnobs,
	row: {
		action: string;
		unrealized_r: number;
		action_r: number;
		counterfactual_r: number;
	},
): number {
	const uR = Number(row.unrealized_r || 0);
	let actionAllowed = true;
	if (row.action === "tighten_stop") {
		actionAllowed = uR >= knobs.breakevenMinR;
	} else if (row.action === "reduce") {
		actionAllowed = uR >= knobs.profitReduceMinR;
	} else if (row.action === "close") {
		actionAllowed = uR >= knobs.profitCloseMinR;
	} else if (row.action === "add") {
		actionAllowed = knobs.pyramidAddEnabled && uR >= knobs.pyramidAddMinR;
	}
	const rawR = actionAllowed ? Number(row.action_r || 0) : Number(row.counterfactual_r || 0);
	return round(rawR * knobs.riskScale, 4);
}

/**
 * Full L2 self-iteration cycle:
 * 1. Check post-promotion auto-rollback guard on current Champion.
 * 2. Score active Shadow Challenger on strictly out-of-sample settled cases -> auto-promote or reject.
 * 3. If idle & cooled down & sampleSufficient (>= 20 samples spanning >= 3 days), propose next bounded Challenger.
 */
export async function runPortfolioAdaptationCycle(
	db: Client,
	options: {
		environment: string;
		now?: number;
		minProposalSamples?: number;
		minProposalSpanMs?: number;
		minShadowSamples?: number;
	},
): Promise<{
	action:
		| "noop"
		| "auto_rollback"
		| "shadow_progress"
		| "auto_promoted"
		| "shadow_rejected"
		| "challenger_created";
	state: PortfolioAdaptationState;
	detail?: string;
}> {
	const now = options.now ?? Date.now();
	const minProposalSamples = options.minProposalSamples ?? MIN_PROPOSAL_SAMPLES;
	const minProposalSpanMs = options.minProposalSpanMs ?? MIN_PROPOSAL_SPAN_MS;
	const minShadowSamples = options.minShadowSamples ?? DEFAULT_MIN_SHADOW_SAMPLES;
	await db.executeMultiple(ADAPTATION_SCHEMA);
	const state = await readAdaptationState(db, options.environment, now);
	const hasTables = new Set(
		(await db.execute("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('ai_portfolio_counterfactual_cases','ai_portfolio_review_counterfactuals')")).rows.map((r) => String(r.name)),
	);

	// Step 1: Post-promotion Auto-Rollback Guard
	if (state.championVersion > 1 && state.previousChampionKnobs) {
		const postEntries = hasTables.has("ai_portfolio_counterfactual_cases")
			? (
				await db.execute({
					sql: `SELECT delta_r, action_r FROM ai_portfolio_counterfactual_cases
          WHERE environment = ? AND settled_at > ? AND action = 'select'`,
					args: [options.environment, state.championActivatedAt],
				})
			).rows
			: [];
		const postReviews = hasTables.has("ai_portfolio_review_counterfactuals")
			? (
				await db.execute({
					sql: `SELECT delta_r FROM ai_portfolio_review_counterfactuals
          WHERE environment = ? AND settled_at > ?`,
					args: [options.environment, state.championActivatedAt],
				})
			).rows
			: [];
		const deltas = [
			...postEntries.map((r) => Number(r.delta_r)),
			...postReviews.map((r) => Number(r.delta_r)),
		].filter(Number.isFinite);
		const cumR = deltas.reduce((s, x) => s + x, 0);
		const meanR = deltas.length ? cumR / deltas.length : 0;
		if (
			deltas.length >= ROLLBACK_MIN_SAMPLES &&
			(meanR <= ROLLBACK_AVG_DELTA_R || cumR <= ROLLBACK_CUM_R)
		) {
			const before = state.championKnobs;
			const fromVersion = state.championVersion;
			const restored = state.previousChampionKnobs;
			const nextVersion = fromVersion + 1;
			state.championVersion = nextVersion;
			state.championKnobs = restored;
			state.championActivatedAt = now;
			state.previousChampionVersion = null;
			state.previousChampionKnobs = null;
			state.challenger = null;
			state.cooldownUntil = now + ROLLBACK_COOLDOWN_MS;
			state.updatedAt = now;
			await saveAdaptationState(db, state);
			const reason = `晋升后实盘表现劣化（${deltas.length}笔均值 ${meanR.toFixed(2)}R，累计 ${cumR.toFixed(2)}R），自动回滚至上一稳定版本`;
			await recordAdaptationEvent(db, {
				environment: options.environment,
				eventType: "auto_rollback",
				fromVersion,
				toVersion: nextVersion,
				knobsBefore: before,
				knobsAfter: restored,
				metrics: { samples: deltas.length, meanDeltaR: round(meanR, 4), cumDeltaR: round(cumR, 4) },
				reason,
				now,
			});
			return { action: "auto_rollback", state, detail: reason };
		}
	}

	// Step 2: Out-of-sample Shadow Validation & Auto-Promotion of Active Challenger
	if (state.challenger) {
		const ch = state.challenger;
		const seen = new Set(ch.evaluatedCaseIds || []);
		const newEntries = hasTables.has("ai_portfolio_counterfactual_cases")
			? (
				await db.execute({
					sql: `SELECT id, action, execution, action_r, counterfactual_r, execution_delta_r, mfe_r, features, settled_at
          FROM ai_portfolio_counterfactual_cases
          WHERE environment = ? AND settled_at > ?
          ORDER BY settled_at ASC LIMIT 200`,
					args: [options.environment, ch.createdAt],
				})
			).rows
			: [];
		const newReviews = hasTables.has("ai_portfolio_review_counterfactuals")
			? (
				await db.execute({
					sql: `SELECT id, action, unrealized_r, action_r, counterfactual_r, settled_at
          FROM ai_portfolio_review_counterfactuals
          WHERE environment = ? AND settled_at > ?
          ORDER BY settled_at ASC LIMIT 200`,
					args: [options.environment, ch.createdAt],
				})
			).rows
			: [];

		type UnifiedShadowItem =
			| { kind: "entry"; id: string; settledAt: number; row: any }
			| { kind: "review"; id: string; settledAt: number; row: any };
		const unified: UnifiedShadowItem[] = [
			...newEntries.map((row) => ({
				kind: "entry" as const,
				id: "e:" + String(row.id),
				settledAt: Number(row.settled_at),
				row,
			})),
			...newReviews.map((row) => ({
				kind: "review" as const,
				id: "r:" + String(row.id),
				settledAt: Number(row.settled_at),
				row,
			})),
		]
			.filter((item) => !seen.has(item.id))
			.sort((a, b) => a.settledAt - b.settledAt);

		let progressed = false;
		for (const item of unified) {
			let champR = 0;
			let challR = 0;
			if (item.kind === "entry") {
				let feats: Record<string, unknown> = {};
				try {
					feats = JSON.parse(String(item.row.features || "{}"));
				} catch {}
				const payload = {
					action: String(item.row.action),
					execution: item.row.execution ? String(item.row.execution) : null,
					action_r: Number(item.row.action_r || 0),
					counterfactual_r: Number(item.row.counterfactual_r || 0),
					execution_delta_r:
						item.row.execution_delta_r !== null && item.row.execution_delta_r !== undefined
							? Number(item.row.execution_delta_r)
							: null,
					mfe_r:
						item.row.mfe_r !== null && item.row.mfe_r !== undefined
							? Number(item.row.mfe_r)
							: null,
					features: feats,
				};
				champR = scoreOutOfSampleEntryCase(state.championKnobs, payload);
				challR = scoreOutOfSampleEntryCase(ch.proposedKnobs, payload);
			} else {
				const payload = {
					action: String(item.row.action),
					unrealized_r: Number(item.row.unrealized_r || 0),
					action_r: Number(item.row.action_r || 0),
					counterfactual_r: Number(item.row.counterfactual_r || 0),
				};
				champR = scoreOutOfSampleReviewCase(state.championKnobs, payload);
				challR = scoreOutOfSampleReviewCase(ch.proposedKnobs, payload);
			}
			// Do not dilute shadowEvaluations with zero-impact wait/reject entry candidates.
			const isZeroNonSelectEntry =
				item.kind === "entry" &&
				String(item.row.action) !== "select" &&
				champR === 0 &&
				challR === 0;
			if (!isZeroNonSelectEntry) {
				ch.shadowEvaluations += 1;
				ch.championShadowR = round(ch.championShadowR + champR, 4);
				ch.challengerShadowR = round(ch.challengerShadowR + challR, 4);
				ch.championPeakR = Math.max(ch.championPeakR, ch.championShadowR);
				ch.challengerPeakR = Math.max(ch.challengerPeakR, ch.challengerShadowR);
				ch.championMaxDdR = round(
					Math.max(ch.championMaxDdR, ch.championPeakR - ch.championShadowR),
					4,
				);
				ch.challengerMaxDdR = round(
					Math.max(ch.challengerMaxDdR, ch.challengerPeakR - ch.challengerShadowR),
					4,
				);
			}
			seen.add(item.id);
			ch.evaluatedCaseIds = [...seen].slice(-200);
			progressed = true;
		}

		const edgeDiff = round(ch.challengerShadowR - ch.championShadowR, 4);
		const ddOk = ch.challengerMaxDdR <= ch.championMaxDdR + PROMOTION_MAX_DD_PENALTY_R;
		const expired = now - ch.createdAt >= SHADOW_EXPIRE_MS;
		const earlyFail = ch.shadowEvaluations >= Math.max(4, Math.floor(ch.minShadowSamples / 2)) && edgeDiff <= -0.8;

		if (ch.shadowEvaluations >= ch.minShadowSamples) {
			if (edgeDiff >= PROMOTION_MIN_EDGE_R && ddOk) {
				if (!state.autoPromote) {
					// Shadow-only observation mode: retain winning challenger for operator review instead of rejecting it.
					if (progressed) {
						state.updatedAt = now;
						await saveAdaptationState(db, state);
					}
					return {
						action: "shadow_progress",
						state,
						detail: `影子对照已达晋升门槛（${ch.shadowEvaluations}笔：净胜 +${edgeDiff.toFixed(2)}R），当前为仅观察模式，保留候选待开启自动切换`,
					};
				}
				const fromVersion = state.championVersion;
				const nextVersion = fromVersion + 1;
				const before = state.championKnobs;
				state.previousChampionVersion = fromVersion;
				state.previousChampionKnobs = before;
				state.championVersion = nextVersion;
				state.championKnobs = ch.proposedKnobs;
				state.championActivatedAt = now;
				state.challenger = null;
				state.cooldownUntil = now + PROMOTION_COOLDOWN_MS;
				state.updatedAt = now;
				await saveAdaptationState(db, state);
				const detail = `影子对照胜出（${ch.shadowEvaluations}笔样本外验证：Challenger ${ch.challengerShadowR.toFixed(2)}R vs Champion ${ch.championShadowR.toFixed(2)}R，净胜 +${edgeDiff.toFixed(2)}R），自动切换至 v${nextVersion}（${ch.rationale}）`;
				await recordAdaptationEvent(db, {
					environment: options.environment,
					eventType: "auto_promoted",
					fromVersion,
					toVersion: nextVersion,
					knobsBefore: before,
					knobsAfter: state.championKnobs,
					metrics: {
						shadowEvaluations: ch.shadowEvaluations,
						championShadowR: ch.championShadowR,
						challengerShadowR: ch.challengerShadowR,
						edgeDiff,
						championMaxDdR: ch.championMaxDdR,
						challengerMaxDdR: ch.challengerMaxDdR,
						changedKeys: ch.changedKeys,
					},
					reason: detail,
					now,
				});
				return { action: "auto_promoted", state, detail };
			}
			// Failed promotion gate -> reject challenger cleanly
			const detail = `影子对照未达晋升门槛（${ch.shadowEvaluations}笔：净差 ${edgeDiff >= 0 ? "+" : ""}${edgeDiff.toFixed(2)}R，回撤 ${ch.challengerMaxDdR.toFixed(2)}R vs ${ch.championMaxDdR.toFixed(2)}R），淘汰候选方案`;
			state.challenger = null;
			state.cooldownUntil = now + PROMOTION_COOLDOWN_MS;
			state.updatedAt = now;
			await saveAdaptationState(db, state);
			await recordAdaptationEvent(db, {
				environment: options.environment,
				eventType: "shadow_rejected",
				fromVersion: state.championVersion,
				toVersion: state.championVersion,
				knobsBefore: state.championKnobs,
				knobsAfter: state.championKnobs,
				metrics: {
					shadowEvaluations: ch.shadowEvaluations,
					championShadowR: ch.championShadowR,
					challengerShadowR: ch.challengerShadowR,
					edgeDiff,
					championMaxDdR: ch.championMaxDdR,
					challengerMaxDdR: ch.challengerMaxDdR,
					changedKeys: ch.changedKeys,
				},
				reason: detail,
				now,
			});
			return { action: "shadow_rejected", state, detail };
		}

		if (earlyFail || expired) {
			const detail = earlyFail
				? `影子对照提前淘汰（${ch.shadowEvaluations}笔净差 ${edgeDiff.toFixed(2)}R <= -0.8R）`
				: `影子对照超过 7 天样本不足（${ch.shadowEvaluations}/${ch.minShadowSamples}笔），自动过期关闭`;
			state.challenger = null;
			state.cooldownUntil = now + PROMOTION_COOLDOWN_MS;
			state.updatedAt = now;
			await saveAdaptationState(db, state);
			await recordAdaptationEvent(db, {
				environment: options.environment,
				eventType: "shadow_rejected",
				fromVersion: state.championVersion,
				toVersion: state.championVersion,
				knobsBefore: state.championKnobs,
				knobsAfter: state.championKnobs,
				metrics: { shadowEvaluations: ch.shadowEvaluations, edgeDiff, expired, earlyFail },
				reason: detail,
				now,
			});
			return { action: "shadow_rejected", state, detail };
		}

		if (progressed) {
			state.updatedAt = now;
			await saveAdaptationState(db, state);
			return {
				action: "shadow_progress",
				state,
				detail: `影子对照推进中：${ch.shadowEvaluations}/${ch.minShadowSamples} 笔（净差 ${edgeDiff >= 0 ? "+" : ""}${edgeDiff.toFixed(2)}R）`,
			};
		}
		return { action: "noop", state };
	}

	// Step 3: Propose a new bounded Shadow Challenger if cooldown elapsed & sample/span gates pass
	if (now < state.cooldownUntil) {
		return { action: "noop", state };
	}
	const feedback = await buildRecentPerformanceFeedback(db, options.environment, now, 14);
	if (feedback.totalEvidence < minProposalSamples) {
		return { action: "noop", state };
	}
	// Span guard: ensure evidence spans at least minProposalSpanMs to prevent single-day noise overfitting
	const spanRow = (
		await db.execute({
			sql: `SELECT MIN(ts) AS min_ts, MAX(ts) AS max_ts FROM (
        SELECT settled_at AS ts FROM ai_portfolio_counterfactual_cases WHERE environment = ?
        UNION ALL
        SELECT settled_at AS ts FROM ai_portfolio_review_counterfactuals WHERE environment = ?
      )`,
			args: [options.environment, options.environment],
		})
	).rows[0];
	const spanMs =
		spanRow?.min_ts != null && spanRow?.max_ts != null
			? Number(spanRow.max_ts) - Number(spanRow.min_ts)
			: 0;
	if (spanMs < minProposalSpanMs) {
		return { action: "noop", state };
	}

	const proposal = proposeBoundedChallenger(state.championKnobs, {
		...feedback,
		sampleSufficient: true,
	});
	if (!proposal) return { action: "noop", state };

	const challenger: ShadowChallenger = {
		id: randomUUID(),
		baseVersion: state.championVersion,
		proposedKnobs: proposal.proposedKnobs,
		changedKeys: proposal.changedKeys,
		rationale: proposal.rationale,
		createdAt: now,
		minShadowSamples,
		shadowEvaluations: 0,
		championShadowR: 0,
		challengerShadowR: 0,
		championPeakR: 0,
		championMaxDdR: 0,
		challengerPeakR: 0,
		challengerMaxDdR: 0,
		evaluatedCaseIds: [],
	};
	state.challenger = challenger;
	state.updatedAt = now;
	await saveAdaptationState(db, state);
	await recordAdaptationEvent(db, {
		environment: options.environment,
		eventType: "challenger_created",
		fromVersion: state.championVersion,
		toVersion: state.championVersion,
		knobsBefore: state.championKnobs,
		knobsAfter: challenger.proposedKnobs,
		metrics: {
			totalEvidence: feedback.totalEvidence,
			changedKeys: challenger.changedKeys,
			minShadowSamples,
		},
		reason: challenger.rationale,
		now,
	});
	return { action: "challenger_created", state, detail: challenger.rationale };
}

export async function manualRollbackAdaptation(
	db: Client,
	environment: string,
	now = Date.now(),
): Promise<{ success: boolean; message: string; state: PortfolioAdaptationState }> {
	await db.executeMultiple(ADAPTATION_SCHEMA);
	const state = await readAdaptationState(db, environment, now);
	if (!state.previousChampionKnobs && JSON.stringify(state.championKnobs) === JSON.stringify(DEFAULT_ADAPTATION_KNOBS)) {
		return { success: false, message: "当前已是默认基准策略，无需回滚", state };
	}
	const before = state.championKnobs;
	const targetKnobs = state.previousChampionKnobs ?? { ...DEFAULT_ADAPTATION_KNOBS };
	const fromVersion = state.championVersion;
	const toVersion = fromVersion + 1;
	state.championVersion = toVersion;
	state.championKnobs = targetKnobs;
	state.championActivatedAt = now;
	state.previousChampionVersion = null;
	state.previousChampionKnobs = null;
	state.challenger = null;
	state.cooldownUntil = now + PROMOTION_COOLDOWN_MS;
	state.updatedAt = now;
	await saveAdaptationState(db, state);
	const reason = "管理员手动回滚策略迭代版本";
	await recordAdaptationEvent(db, {
		environment,
		eventType: "manual_rollback",
		fromVersion,
		toVersion,
		knobsBefore: before,
		knobsAfter: targetKnobs,
		metrics: {},
		reason,
		now,
	});
	return { success: true, message: `已回滚并切换至 v${toVersion}`, state };
}

export async function setAdaptationAutoPromote(
	db: Client,
	environment: string,
	autoPromote: boolean,
	now = Date.now(),
): Promise<PortfolioAdaptationState> {
	await db.executeMultiple(ADAPTATION_SCHEMA);
	const state = await readAdaptationState(db, environment, now);
	state.autoPromote = autoPromote;
	state.updatedAt = now;
	await saveAdaptationState(db, state);
	await recordAdaptationEvent(db, {
		environment,
		eventType: "config_updated",
		fromVersion: state.championVersion,
		toVersion: state.championVersion,
		knobsBefore: state.championKnobs,
		knobsAfter: state.championKnobs,
		metrics: { autoPromote },
		reason: autoPromote ? "开启影子验证自动切换" : "暂停自动切换（仅影子对照观测）",
		now,
	});
	return state;
}

export async function summarizePortfolioAdaptation(
	db: Pick<Client, "execute">,
	environment: string,
	now = Date.now(),
) {
	const [state, recentPerformance] = await Promise.all([
		readAdaptationState(db, environment, now),
		buildRecentPerformanceFeedback(db, environment, now, 14),
	]);
	const hasEvents = (
		await db.execute(
			"SELECT 1 FROM sqlite_master WHERE type='table' AND name='ai_portfolio_adaptation_events'",
		)
	).rows.length;
	const events = hasEvents
		? (
				await db.execute({
					sql: `SELECT id, event_type, from_version, to_version, knobs_before, knobs_after, metrics_json, reason, created_at
            FROM ai_portfolio_adaptation_events
            WHERE environment = ?
            ORDER BY created_at DESC LIMIT 20`,
					args: [environment],
				})
			).rows.map((r) => ({
				id: String(r.id),
				eventType: String(r.event_type),
				fromVersion: Number(r.from_version),
				toVersion: Number(r.to_version),
				knobsBefore: JSON.parse(String(r.knobs_before || "{}")),
				knobsAfter: JSON.parse(String(r.knobs_after || "{}")),
				metrics: JSON.parse(String(r.metrics_json || "{}")),
				reason: String(r.reason),
				createdAt: Number(r.created_at),
			}))
		: [];
	return { state, recentPerformance, events };
}
