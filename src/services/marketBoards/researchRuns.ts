import { randomUUID } from "node:crypto";
import type { Client } from "@libsql/client";
import { unifiedLabMutex } from "../labMutex";
import { computeCrossLegScenarioAccounting } from "./curatedEngine";
import { evaluateDirectedPair } from "./boardEngine";
import {
	type ActualExecutionRecord,
	executeManifestHistoricalReplay,
	type HistoricalQuoteDepthFrame,
	type HistoricalReplayResult,
	type HistoricalReplayTier,
	type PublicJsonFetcher,
} from "./historicalReplay";
import { fetchAllVenuesBoardSnapshots, fetchVenueBoardSnapshot, MAX_QUOTE_AGE_MS } from "./publicFeeds";
import { ensureBoardResearchStorage, getResearchManifest } from "./researchRegistry";
import type {
	BoardResearchManifest,
	BoardResearchRun,
	BoardResearchRunType,
	DiscreteFundingEvent,
	ForwardEvalOutcomeRow,
	ForwardEvaluationSummary,
} from "./types";

const MAX_RESEARCH_RUNS_PER_PRINCIPAL = 40;
const RUN_TIMEOUT_MS = 45_000;
const MAX_CLOCK_SKEW_FUTURE_MS = 5_000;
const COST_SENSITIVITY_BPS = [0, 6, 12, 18, 24, 36] as const;
const MIN_VERIFICATION_SAMPLES = 10;

const runTablesReady = new WeakMap<object, Promise<void>>();

/**
 * Maximum live-quote sampling lag allowed past `targetAt = firstTradableAt + hMin * 60_000`
 * for real-time `forward_eval` (v2 Section 6.2: never fake a 15m horizon with a 5h-old live price).
 */
export function forwardHorizonToleranceMs(horizonMin: number): number {
	return Math.min(30 * 60_000, Math.max(5 * 60_000, Math.round(horizonMin * 60_000 * 0.5)));
}

function isQuoteFreshAt(observedAt: number, nowMs: number): boolean {
	return nowMs - observedAt <= MAX_QUOTE_AGE_MS && observedAt - nowMs <= MAX_CLOCK_SKEW_FUTURE_MS;
}

function raceWithAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
	if (signal.aborted) {
		void promise.catch(() => {});
		return Promise.reject(new Error("cancelled"));
	}
	return new Promise<T>((resolve, reject) => {
		const onAbort = () => {
			void promise.catch(() => {});
			reject(new Error("cancelled"));
		};
		signal.addEventListener("abort", onAbort, { once: true });
		promise.then(
			(value) => {
				signal.removeEventListener("abort", onAbort);
				resolve(value);
			},
			(err) => {
				signal.removeEventListener("abort", onAbort);
				reject(err);
			},
		);
	});
}

export function ensureResearchRunStorage(db: Pick<Client, "execute">): Promise<void> {
	const cached = runTablesReady.get(db);
	if (cached) return cached;
	const init = (async () => {
		await ensureBoardResearchStorage(db);
		await db.execute(`
			CREATE TABLE IF NOT EXISTS board_research_runs (
				run_id TEXT PRIMARY KEY,
				principal_key TEXT NOT NULL,
				manifest_id TEXT NOT NULL,
				research_run_type TEXT NOT NULL,
				environment TEXT NOT NULL,
				status TEXT NOT NULL,
				created_at TEXT NOT NULL,
				started_at TEXT,
				completed_at TEXT,
				cancelled_at TEXT,
				params_json TEXT NOT NULL,
				result_json TEXT,
				error_message TEXT
			)
		`);
		await db.execute(`
			CREATE INDEX IF NOT EXISTS idx_brr_principal_created
			ON board_research_runs (principal_key, created_at DESC)
		`);
		await db.execute(`
			CREATE TABLE IF NOT EXISTS board_research_outcomes (
				outcome_id TEXT PRIMARY KEY,
				run_id TEXT NOT NULL,
				manifest_id TEXT NOT NULL,
				principal_key TEXT NOT NULL,
				candidate_key TEXT NOT NULL,
				symbol TEXT NOT NULL,
				horizon_min INTEGER NOT NULL,
				selected_at INTEGER NOT NULL,
				data_available_at INTEGER NOT NULL,
				quant_ready_at INTEGER,
				ai_ready_at INTEGER,
				first_tradable_at INTEGER,
				evaluated_at INTEGER NOT NULL,
				status TEXT NOT NULL,
				metrics_json TEXT NOT NULL,
				created_at TEXT NOT NULL
			)
		`);
		await db.execute(`
			CREATE INDEX IF NOT EXISTS idx_brout_run
			ON board_research_outcomes (run_id, symbol)
		`);
		// Crash-recovery per v2 Section 6.3: mark any orphaned `running` rows from previous process crashes as failed.
		const orphanedIso = new Date().toISOString();
		await db.execute({
			sql: `UPDATE board_research_runs
				SET status = 'failed', completed_at = ?, error_message = ?
				WHERE status = 'running'`,
			args: [orphanedIso, "进程重启，未完成的研究任务已终止并释放租约"],
		});
	})().catch((err) => {
		runTablesReady.delete(db);
		throw err;
	});
	runTablesReady.set(db, init);
	return init;
}

/**
 * Deduplicate consecutive entry events for the same `(candidateKey, direction)` within cooldown
 * (v2 Section 6.2: "同一标的连续上榜合并为一次进入事件，离开且满足冷却后再纳入").
 */
export function dedupeForwardEntryEvents<T extends { candidateKey: string; direction: string; eventAt: number }>(
	events: readonly T[],
	cooldownMs = 30 * 60_000,
): { kept: T[]; mergedCount: number } {
	const sorted = [...events].sort((a, b) => a.eventAt - b.eventAt);
	const lastSeen = new Map<string, number>();
	const kept: T[] = [];
	let mergedCount = 0;
	for (const ev of sorted) {
		const key = `${ev.candidateKey}|${ev.direction}`;
		const prev = lastSeen.get(key);
		if (prev !== undefined && ev.eventAt - prev < cooldownMs) {
			mergedCount++;
			continue;
		}
		lastSeen.set(key, ev.eventAt);
		kept.push(ev);
	}
	return { kept, mergedCount };
}

/**
 * Validate AI-weighted portfolio allocations strictly per v2 Section 6.1:
 * - Only positive-weight `core_long / core_short / hedge_long / hedge_short` are included
 * - `watch / avoid` or `weight <= 0` are placed in `excluded`
 * - NEVER silently re-normalizes remaining weights to 100%; residual stays explicit `cashPct`
 * - Explicitly computes `longWeightPct`, `shortWeightPct`, `netExposurePct`, and flags `overAllocated` (>100%)
 */
export function validateWeightedManifestPool(manifest: BoardResearchManifest): {
	active: BoardResearchManifest["candidates"];
	excluded: Array<{ symbol: string; reason: string }>;
	longWeightPct: number;
	shortWeightPct: number;
	grossWeightPct: number;
	netExposurePct: number;
	cashPct: number;
	overAllocated: boolean;
} {
	const activeRoles = new Set(["core_long", "core_short", "hedge_long", "hedge_short"]);
	const longRoles = new Set(["core_long", "hedge_long"]);
	const shortRoles = new Set(["core_short", "hedge_short"]);
	const active: BoardResearchManifest["candidates"] = [];
	const excluded: Array<{ symbol: string; reason: string }> = [];
	let longW = 0;
	let shortW = 0;
	let gross = 0;

	for (const c of manifest.candidates) {
		if (c.role && !activeRoles.has(c.role)) {
			excluded.push({ symbol: c.symbol, reason: `role_${c.role}` });
			continue;
		}
		if (c.weightPct !== null && c.weightPct !== undefined && c.weightPct <= 0) {
			excluded.push({ symbol: c.symbol, reason: "zero_weight" });
			continue;
		}
		active.push(c);
		if (typeof c.weightPct === "number" && Number.isFinite(c.weightPct) && c.weightPct > 0) {
			gross += c.weightPct;
			if (c.role && shortRoles.has(c.role)) shortW += c.weightPct;
			else if (c.role && longRoles.has(c.role)) longW += c.weightPct;
		}
	}

	const longWeightPct = Number(longW.toFixed(2));
	const shortWeightPct = Number(shortW.toFixed(2));
	const grossWeightPct = Number(gross.toFixed(2));
	const netExposurePct = Number((longWeightPct - shortWeightPct).toFixed(2));
	const overAllocated = grossWeightPct > 100.01;
	const cashPct = Number(Math.max(0, 100 - grossWeightPct).toFixed(2));
	return { active, excluded, longWeightPct, shortWeightPct, grossWeightPct, netExposurePct, cashPct, overAllocated };
}

function round(n: number, digits = 2): number {
	if (!Number.isFinite(n)) return 0;
	const f = 10 ** digits;
	return Math.round((n + Number.EPSILON) * f) / f;
}

export interface RunExecutionDeps {
	now?: () => number;
	extraBusy?: () => boolean;
	/** Optional injected live quote reader for deterministic testing. */
	quoteReader?: (
		scope: BoardResearchManifest["scope"],
		assetClass: BoardResearchManifest["assetClass"],
		signal?: AbortSignal,
	) => Promise<{
		allVenues?: Awaited<ReturnType<typeof fetchAllVenuesBoardSnapshots>> | null;
		singleSnap?: Awaited<ReturnType<typeof fetchVenueBoardSnapshot>> | null;
	}>;
	/** Optional injected public JSON fetcher & budget gate for tiered historical replay tests. */
	replayFetcher?: PublicJsonFetcher;
	replayReserveBudget?: (ex: "binance" | "okx" | "gate", weight: number) => boolean;
	replayUseWorker?: boolean;
}

interface ActiveRunControl {
	runId: string;
	principalKey: string;
	controller: AbortController;
	releaseLease: () => void;
}

const activeRuns = new Map<string, ActiveRunControl>();

/**
 * Compute forward evaluation or scenario snapshot strictly from an immutable manifest.
 * Strictly separates `unobserved` (horizon not yet elapsed) vs `untradable` (quote missing/stale/missed window)
 * vs `evaluated` (valid entry & evaluation quotes after `firstTradableAt`).
 */
export async function executeBoardResearchRun(
	db: Pick<Client, "execute">,
	params: {
		principalKey: string;
		manifestId: string;
		researchRunType: BoardResearchRunType;
		horizonsMinutes?: number[];
		cooldownMinutes?: number;
		extraSlippageBps?: number;
		replayTier?: HistoricalReplayTier;
		lookbackDays?: number;
		notionalPerLegUsdt?: number;
		initialBalancePerVenueUsdt?: number;
		maintenanceMarginRate?: number;
		feeBpsPerLeg?: number;
		stressShockBps?: number;
		actualRecords?: ActualExecutionRecord[];
		quoteDepthBySymbol?: Record<string, HistoricalQuoteDepthFrame[]>;
	},
	deps: RunExecutionDeps = {},
): Promise<{ run: BoardResearchRun; done: Promise<BoardResearchRun> }> {
	await ensureResearchRunStorage(db);

	const allowedTypes = new Set<BoardResearchRunType>(["forward_eval", "scenario_snapshot", "historical_replay"]);
	if (!allowedTypes.has(params.researchRunType)) {
		throw new ResearchRunError("不支持的研究任务类型", 400);
	}

	const manifest = await getResearchManifest(db, params.principalKey, params.manifestId);
	if (!manifest) {
		throw new ResearchRunError("研究清单不存在或无权访问", 404);
	}
	if (!manifest.candidates.length) {
		throw new ResearchRunError("研究清单为空，拒绝启动研究任务", 400);
	}
	if (params.researchRunType === "historical_replay") {
		const precheck = validateWeightedManifestPool(manifest);
		if (precheck.active.length === 0) {
			throw new ResearchRunError("有效研究候选池为空（全部为观察/回避或零权重），拒绝启动历史回放", 422);
		}
	}

	const runId = `brr_${randomUUID().replace(/-/g, "").slice(0, 14)}`;
	const lease = unifiedLabMutex.tryAcquire("board_research", {
		jobId: runId,
		extraBusy: deps.extraBusy,
	});
	if (!lease) {
		throw new ResearchRunError("当前主机已有回测或研究任务运行中，请等待完成或取消后再试", 409);
	}

	let leaseHandedOff = false;
	try {
		const nowFn = deps.now ?? Date.now;
		const createdAt = new Date(nowFn()).toISOString();
		const horizons = (params.horizonsMinutes?.length ? params.horizonsMinutes : [15, 60, 240])
			.map((h) => Math.max(1, Math.min(1440, Math.floor(Number(h) || 60))))
			.filter((v, i, arr) => arr.indexOf(v) === i)
			.slice(0, 4);
		const cooldownMinutes = Math.max(1, Math.min(1440, Math.floor(Number(params.cooldownMinutes ?? 30) || 30)));
		const extraSlippageBps = Math.max(0, Math.min(200, Number(params.extraSlippageBps ?? manifest.costAssumptions.slippageBps) || 0));

		const runParams: BoardResearchRun["params"] = {
			horizonsMinutes: horizons,
			cooldownMinutes,
			extraSlippageBps,
			...(params.researchRunType === "historical_replay"
				? {
					replayTier: params.replayTier && ["R0", "R1", "R2", "R3"].includes(params.replayTier) ? params.replayTier : "R1",
					lookbackDays: Math.max(1, Math.min(90, Math.floor(Number(params.lookbackDays ?? 7) || 7))),
					notionalPerLegUsdt: Math.max(10, Math.min(500_000, Number(params.notionalPerLegUsdt ?? manifest.costAssumptions.referenceNotionalUsdt ?? 1000) || 1000)),
					initialBalancePerVenueUsdt: Math.max(50, Math.min(10_000_000, Number(params.initialBalancePerVenueUsdt ?? 2000) || 2000)),
					stressShockBps: Math.max(10, Math.min(2000, Number(params.stressShockBps ?? 150) || 150)),
				}
				: {}),
		};
		const initialRun: BoardResearchRun = {
			runId,
			manifestId: manifest.manifestId,
			researchRunType: params.researchRunType,
			environment: manifest.environment,
			status: "running",
			canApplyToLive: false,
			createdAt,
			startedAt: createdAt,
			completedAt: null,
			cancelledAt: null,
			params: runParams,
			result: null,
			historicalReplay: null,
			errorMessage: null,
		};

		await db.execute({
			sql: `INSERT INTO board_research_runs (
				run_id, principal_key, manifest_id, research_run_type, environment,
				status, created_at, started_at, completed_at, cancelled_at, params_json, result_json, error_message
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, NULL, NULL)`,
			args: [
				runId,
				params.principalKey,
				manifest.manifestId,
				params.researchRunType,
				manifest.environment,
				"running",
				createdAt,
				createdAt,
				JSON.stringify(runParams),
			],
		});

		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(new Error("research_run_timeout")), RUN_TIMEOUT_MS);
		activeRuns.set(runId, { runId, principalKey: params.principalKey, controller, releaseLease: lease.release });
		leaseHandedOff = true;

		const done = (async (): Promise<BoardResearchRun> => {
			try {
				const evaluatedAt = nowFn();
				if (controller.signal.aborted) throw new Error("cancelled");

				// Branch A: Tiered Historical Replay (M3.1b — R0/R1/R2/R3 in isolated worker_threads)
				if (params.researchRunType === "historical_replay") {
					const weights = validateWeightedManifestPool(manifest);
					const replayResult: HistoricalReplayResult = await executeManifestHistoricalReplay(
						manifest,
						{
							active: weights.active,
							weightsAudit: {
								longWeightPct: weights.longWeightPct,
								shortWeightPct: weights.shortWeightPct,
								grossWeightPct: weights.grossWeightPct,
								netExposurePct: weights.netExposurePct,
								cashPct: weights.cashPct,
								overAllocated: weights.overAllocated,
								excludedItems: weights.excluded,
							},
						},
						{
							tier: runParams.replayTier ?? "R1",
							lookbackDays: runParams.lookbackDays ?? 7,
							notionalPerLegUsdt: runParams.notionalPerLegUsdt,
							initialBalancePerVenueUsdt: runParams.initialBalancePerVenueUsdt,
							maintenanceMarginRate: params.maintenanceMarginRate,
							feeBpsPerLeg: params.feeBpsPerLeg ?? manifest.costAssumptions.feeBpsPerLeg,
							stressShockBps: runParams.stressShockBps ?? 150,
							actualRecords: params.actualRecords,
							quoteDepthBySymbol: params.quoteDepthBySymbol,
							nowMs: evaluatedAt,
							signal: controller.signal,
							fetcher: deps.replayFetcher,
							reserveBudget: deps.replayReserveBudget,
							useWorker: deps.replayUseWorker,
						},
					);
					if (controller.signal.aborted) throw new Error("cancelled");

					const completedAt = new Date(nowFn()).toISOString();
					const wrappedPayload = { kind: "historical_replay", historicalReplay: replayResult };
					const updateRes = await db.execute({
						sql: `UPDATE board_research_runs
							SET status = 'completed', completed_at = ?, result_json = ?
							WHERE run_id = ? AND principal_key = ? AND status = 'running'`,
						args: [completedAt, JSON.stringify(wrappedPayload), runId, params.principalKey],
					});
					if (!updateRes.rowsAffected) {
						const latest = await getBoardResearchRun(db, params.principalKey, runId);
						return latest ?? { ...initialRun, status: "cancelled", cancelledAt: completedAt, errorMessage: "任务已取消或超时" };
					}
					await db.execute({
						sql: `DELETE FROM board_research_runs
							WHERE principal_key = ? AND run_id NOT IN (
								SELECT run_id FROM board_research_runs WHERE principal_key = ? ORDER BY created_at DESC LIMIT ?
							)`,
						args: [params.principalKey, params.principalKey, MAX_RESEARCH_RUNS_PER_PRINCIPAL],
					});
					return { ...initialRun, status: "completed", completedAt, result: null, historicalReplay: replayResult };
				}

				// Fetch live/injected evaluation quotes with cooperative AbortSignal racing
				let allVenues: Awaited<ReturnType<typeof fetchAllVenuesBoardSnapshots>> | null = null;
				let singleSnap: Awaited<ReturnType<typeof fetchVenueBoardSnapshot>> | null = null;
				if (deps.quoteReader) {
					const q = await raceWithAbort(
						deps.quoteReader(manifest.scope, manifest.assetClass, controller.signal),
						controller.signal,
					);
					allVenues = q.allVenues ?? null;
					singleSnap = q.singleSnap ?? null;
				} else if (manifest.scope === "cross") {
					allVenues = await raceWithAbort(
						fetchAllVenuesBoardSnapshots().catch(() => null),
						controller.signal,
					);
				} else {
					singleSnap = await raceWithAbort(
						fetchVenueBoardSnapshot(manifest.scope).catch(() => null),
						controller.signal,
					);
				}
				if (controller.signal.aborted) throw new Error("cancelled");

				const weights = validateWeightedManifestPool(manifest);
				const { active, excluded, grossWeightPct, cashPct } = weights;
				// Clock protocol: firstTradableAt MUST be strictly >= max(selectedAt, dataAvailableAt, quantReadyAt, aiReadyAt)
				const commonReadyAt = Math.max(
					manifest.selectedAt,
					manifest.dataAvailableAt,
					manifest.quantReadyAt ?? 0,
					manifest.aiReadyAt ?? 0,
				);
				const firstTradableAt = manifest.firstTradableAt != null
					? Math.max(manifest.firstTradableAt, commonReadyAt)
					: commonReadyAt;
				const waitDelayMs = Math.max(0, firstTradableAt - manifest.selectedAt);

				// Deduplicate consecutive entry events per (candidateKey, direction)
				const rawEvents = active.map((c) => ({
					candidate: c,
					candidateKey: c.candidateKey,
					direction: c.role || (c.longExchange && c.shortExchange ? `${c.longExchange}->${c.shortExchange}` : "neutral"),
					eventAt: c.observedAt ?? manifest.selectedAt,
				}));
				const { kept: dedupedEvents, mergedCount } = dedupeForwardEntryEvents(rawEvents, cooldownMinutes * 60_000);

				const outcomes: ForwardEvalOutcomeRow[] = [];
				const primaryHorizonMin = horizons[0] ?? 15;
				const refNotional = manifest.costAssumptions.referenceNotionalUsdt || 1000;
				const feePerLegBps = manifest.costAssumptions.feeBpsPerLeg ?? 3;
				let anyCrossFundingUncovered = false;

				for (const ev of dedupedEvents) {
					const c = ev.candidate;
					const isCross = manifest.scope === "cross" && Boolean(c.longExchange && c.shortExchange);
					const isShort = c.role === "core_short" || c.role === "hedge_short";
					const isDirectedSingle = !isCross && (c.role === "core_long" || c.role === "hedge_long" || isShort);
					const candidateEvalMode: ForwardEvalOutcomeRow["evaluationMode"] = isCross
						? "cross_arb"
						: isDirectedSingle
							? "directed"
							: "undirected_volatility";

					for (const hMin of horizons) {
						const targetAt = firstTradableAt + hMin * 60_000;
						const elapsedMs = evaluatedAt - firstTradableAt;
						// For forward_eval, unelapsed horizons -> strictly `unobserved` (NEVER fabricate!)
						if (params.researchRunType === "forward_eval" && evaluatedAt < targetAt) {
							outcomes.push({
								outcomeId: `out_${randomUUID().replace(/-/g, "").slice(0, 12)}`,
								candidateKey: c.candidateKey,
								symbol: c.symbol,
								horizonMin: hMin,
								evaluationMode: candidateEvalMode,
								status: "unobserved",
								reason: `观察窗口 ${hMin} 分钟尚未到期（已过 ${Math.max(0, Math.floor(elapsedMs / 60_000))}m）`,
								selectedAt: manifest.selectedAt,
								dataAvailableAt: manifest.dataAvailableAt,
								quantReadyAt: manifest.quantReadyAt,
								aiReadyAt: manifest.aiReadyAt,
								firstTradableAt,
								evaluatedAt,
								entryPrice: c.price ?? null,
								evalPrice: null,
								absMoveBps: null,
								grossReturnBps: null,
								netReturnBps: null,
								netPnlUsdt: null,
							});
							continue;
						}

						// For forward_eval, reject stale live-quote reuse long after the target horizon closed!
						const tolMs = forwardHorizonToleranceMs(hMin);
						if (params.researchRunType === "forward_eval" && evaluatedAt > targetAt + tolMs) {
							outcomes.push({
								outcomeId: `out_${randomUUID().replace(/-/g, "").slice(0, 12)}`,
								candidateKey: c.candidateKey,
								symbol: c.symbol,
								horizonMin: hMin,
								evaluationMode: candidateEvalMode,
								status: "untradable",
								reason: `观察窗口 ${hMin}m 已超实时采价容差（延迟 ${Math.floor((evaluatedAt - targetAt) / 60_000)}m），需历史回放核验`,
								selectedAt: manifest.selectedAt,
								dataAvailableAt: manifest.dataAvailableAt,
								quantReadyAt: manifest.quantReadyAt,
								aiReadyAt: manifest.aiReadyAt,
								firstTradableAt,
								evaluatedAt,
								entryPrice: c.price ?? null,
								evalPrice: null,
								absMoveBps: null,
								grossReturnBps: null,
								netReturnBps: null,
								netPnlUsdt: null,
							});
							continue;
						}

						// Evaluate actual tradable exit quote
						if (isCross && c.longExchange && c.shortExchange) {
							const lRow = allVenues?.[c.longExchange]?.rows.find((r) => r.symbol === c.symbol && r.assetClass === "crypto_perp");
							const sRow = allVenues?.[c.shortExchange]?.rows.find((r) => r.symbol === c.symbol && r.assetClass === "crypto_perp");
							const pair = lRow && sRow ? evaluateDirectedPair(lRow, sRow, manifest.board === "cross_spread", evaluatedAt, {}) : null;

							// Reconstruct entry executable legs strictly from real recorded quotes; NEVER substitute 0 for missing spread!
							let longEntryPx: number | null = typeof c.longAsk === "number" && c.longAsk > 0 ? c.longAsk : null;
							let shortEntryPx: number | null = typeof c.shortBid === "number" && c.shortBid > 0 ? c.shortBid : null;
							if ((longEntryPx == null || shortEntryPx == null) && typeof c.price === "number" && c.price > 0 && typeof c.entryPriceSpreadBps === "number" && Number.isFinite(c.entryPriceSpreadBps)) {
								// Exact inversion of (shortBid - longAsk) / ((shortBid + longAsk)/2) = f -> shortBid/longAsk = (2+f)/(2-f)
								const f = c.entryPriceSpreadBps / 10_000;
								if (Math.abs(f) < 0.5) {
									longEntryPx = c.price;
									shortEntryPx = c.price * ((2 + f) / (2 - f));
								}
							}

							if (
								!lRow ||
								!sRow ||
								!pair ||
								lRow.bid === null ||
								lRow.bid <= 0 ||
								sRow.ask === null ||
								sRow.ask <= 0 ||
								longEntryPx == null ||
								shortEntryPx == null
							) {
								outcomes.push({
									outcomeId: `out_${randomUUID().replace(/-/g, "").slice(0, 12)}`,
									candidateKey: c.candidateKey,
									symbol: c.symbol,
									horizonMin: hMin,
									evaluationMode: "cross_arb",
									status: "untradable",
									reason: "跨所入场或到期双腿盘口报价缺失/过期",
									selectedAt: manifest.selectedAt,
									dataAvailableAt: manifest.dataAvailableAt,
									quantReadyAt: manifest.quantReadyAt,
									aiReadyAt: manifest.aiReadyAt,
									firstTradableAt,
									evaluatedAt,
									entryPrice: longEntryPx,
									evalPrice: null,
									absMoveBps: null,
									grossReturnBps: null,
									netReturnBps: null,
									netPnlUsdt: null,
									fundingCashflowCovered: false,
								});
								continue;
							}

							// Include known discrete funding events occurring inside (firstTradableAt, evaluatedAt] if recorded
							const fundingEvents: DiscreteFundingEvent[] = [];
							let fundingCovered = true;
							const qty = refNotional / longEntryPx;
							const checkFunding = (
								leg: "long" | "short",
								nextTs: number | null | undefined,
								rate: number | null | undefined,
								intervalH: number | null | undefined,
								refMark: number,
							) => {
								if (nextTs == null || rate == null) {
									fundingCovered = false;
									return;
								}
								if (nextTs > firstTradableAt && nextTs <= evaluatedAt) {
									fundingEvents.push({
										leg,
										settlementTimeMs: nextTs,
										notionalUsdt: qty * refMark,
										rate,
									});
									const stepMs = (intervalH && intervalH > 0 ? intervalH : 8) * 3_600_000;
									if (nextTs + stepMs <= evaluatedAt) {
										// Multi-settlement historical realized rates require M3.1b replay archive
										fundingCovered = false;
									}
								}
							};
							checkFunding("long", c.longNextFundingTimeMs, c.longFundingRate, c.longIntervalHours, (longEntryPx + lRow.bid) / 2);
							checkFunding("short", c.shortNextFundingTimeMs, c.shortFundingRate, c.shortIntervalHours, (shortEntryPx + sRow.ask) / 2);
							if (!fundingCovered) anyCrossFundingUncovered = true;

							const slipUsdt = (refNotional * extraSlippageBps) / 10_000;
							const acct = computeCrossLegScenarioAccounting({
								longEntryPrice: longEntryPx,
								shortEntryPrice: shortEntryPx,
								longExitPrice: lRow.bid,
								shortExitPrice: sRow.ask,
								longQty: qty,
								shortQty: qty,
								feeBpsPerLeg: feePerLegBps,
								entryTimeMs: firstTradableAt,
								exitTimeMs: evaluatedAt,
								fundingEvents,
								extraSlippageUsdt: slipUsdt,
							});
							// Gross includes price edge + covered discrete funding before fees & extra slippage
							const grossUsdt = acct.pricePnlUsdt + acct.fundingCashflowUsdt;
							const grossBps = refNotional > 0 ? round((grossUsdt / refNotional) * 10_000, 2) : null;
							outcomes.push({
								outcomeId: `out_${randomUUID().replace(/-/g, "").slice(0, 12)}`,
								candidateKey: c.candidateKey,
								symbol: c.symbol,
								horizonMin: hMin,
								evaluationMode: "cross_arb",
								status: "evaluated",
								reason: fundingCovered ? "双腿盘口退出有效" : "双腿盘口退出有效（资金费未完整覆盖）",
								selectedAt: manifest.selectedAt,
								dataAvailableAt: manifest.dataAvailableAt,
								quantReadyAt: manifest.quantReadyAt,
								aiReadyAt: manifest.aiReadyAt,
								firstTradableAt,
								evaluatedAt,
								entryPrice: longEntryPx,
								evalPrice: lRow.bid,
								absMoveBps: grossBps !== null ? Math.abs(grossBps) : null,
								grossReturnBps: grossBps,
								netReturnBps: acct.netReturnOnSingleLegNotionalBps,
								netPnlUsdt: acct.netPnlUsdt,
								fundingCashflowCovered: fundingCovered,
							});
						} else {
							const rows = manifest.assetClass === "us_equity" ? (singleSnap?.equities ?? []) : (singleSnap?.rows ?? []);
							const row = rows.find((r) => r.symbol === c.symbol && r.assetClass === manifest.assetClass);
							const fresh = row ? isQuoteFreshAt(row.observedAt, evaluatedAt) : false;
							const hasValidBook = Boolean(row && row.bid !== null && row.bid > 0 && row.ask !== null && row.ask > 0);
							if (
								!row ||
								!fresh ||
								c.price == null ||
								c.price <= 0 ||
								row.price <= 0 ||
								(isDirectedSingle && !hasValidBook)
							) {
								outcomes.push({
									outcomeId: `out_${randomUUID().replace(/-/g, "").slice(0, 12)}`,
									candidateKey: c.candidateKey,
									symbol: c.symbol,
									horizonMin: hMin,
									evaluationMode: candidateEvalMode,
									status: "untradable",
									reason: isDirectedSingle && row && fresh && !hasValidBook
										? "到期时买一卖一盘口缺失，无法估算可执行退出价"
										: "到期时有效报价缺失或已过期",
									selectedAt: manifest.selectedAt,
									dataAvailableAt: manifest.dataAvailableAt,
									quantReadyAt: manifest.quantReadyAt,
									aiReadyAt: manifest.aiReadyAt,
									firstTradableAt,
									evaluatedAt,
									entryPrice: c.price ?? null,
									evalPrice: null,
									absMoveBps: null,
									grossReturnBps: null,
									netReturnBps: null,
									netPnlUsdt: null,
								});
								continue;
							}

							if (!isDirectedSingle) {
								// Undirected board item: measure absolute volatility/follow-through ONLY; NEVER fabricate signed net return!
								const rawMoveBps = round(((row.price - c.price) / c.price) * 10_000, 2);
								outcomes.push({
									outcomeId: `out_${randomUUID().replace(/-/g, "").slice(0, 12)}`,
									candidateKey: c.candidateKey,
									symbol: c.symbol,
									horizonMin: hMin,
									evaluationMode: "undirected_volatility",
									status: "evaluated",
									reason: "无方向后续波动已核验",
									selectedAt: manifest.selectedAt,
									dataAvailableAt: manifest.dataAvailableAt,
									quantReadyAt: manifest.quantReadyAt,
									aiReadyAt: manifest.aiReadyAt,
									firstTradableAt,
									evaluatedAt,
									entryPrice: c.price,
									evalPrice: row.price,
									absMoveBps: Math.abs(rawMoveBps),
									grossReturnBps: null,
									netReturnBps: null,
									netPnlUsdt: null,
								});
							} else {
								// Directed role: use real executable bid/ask sides so spread is naturally captured in grossBps
								const entryExecPx = isShort
									? (typeof c.bid === "number" && c.bid > 0 ? c.bid : c.price)
									: (typeof c.ask === "number" && c.ask > 0 ? c.ask : c.price);
								const exitExecPx = isShort ? (row.ask as number) : (row.bid as number);
								const rawSignedBps = round(((exitExecPx - entryExecPx) / entryExecPx) * 10_000, 2);
								const grossBps = isShort ? -rawSignedBps : rawSignedBps;
								// Entry book side missing fallback: subtract half spread once conservatively
								const missingEntrySideSlipBps = (isShort ? c.bid == null : c.ask == null) ? ((row.spreadBps ?? 0) / 2) : 0;
								const totalFeeBps = feePerLegBps * 2;
								const netBps = round(grossBps - totalFeeBps - extraSlippageBps - missingEntrySideSlipBps, 2);
								const netUsdt = round((refNotional * netBps) / 10_000, 4);
								outcomes.push({
									outcomeId: `out_${randomUUID().replace(/-/g, "").slice(0, 12)}`,
									candidateKey: c.candidateKey,
									symbol: c.symbol,
									horizonMin: hMin,
									evaluationMode: "directed",
									status: "evaluated",
									reason: "定向收益已核验",
									selectedAt: manifest.selectedAt,
									dataAvailableAt: manifest.dataAvailableAt,
									quantReadyAt: manifest.quantReadyAt,
									aiReadyAt: manifest.aiReadyAt,
									firstTradableAt,
									evaluatedAt,
									entryPrice: entryExecPx,
									evalPrice: exitExecPx,
									absMoveBps: Math.abs(rawSignedBps),
									grossReturnBps: round(grossBps - missingEntrySideSlipBps, 2),
									netReturnBps: netBps,
									netPnlUsdt: netUsdt,
								});
							}
						}
					}
				}

				// Aggregate counts strictly separating unobserved / untradable / evaluated
				const primaryOutcomes = outcomes.filter((o) => o.horizonMin === primaryHorizonMin);
				const evaluatedRows = primaryOutcomes.filter((o) => o.status === "evaluated");
				const unobservedCount = primaryOutcomes.filter((o) => o.status === "unobserved").length;
				const untradableCount = primaryOutcomes.filter((o) => o.status === "untradable").length;
				const allEvaluated = outcomes.filter((o) => o.status === "evaluated").length;
				const allUnobserved = outcomes.filter((o) => o.status === "unobserved").length;
				const allUntradable = outcomes.filter((o) => o.status === "untradable").length;

				// Coverage rate strictly uses DUE samples (evaluated + untradable) as denominator; NEVER dilutes with unelapsed unobserved!
				const dueCount = evaluatedRows.length + untradableCount;
				const coverageRate = dueCount > 0 ? round(evaluatedRows.length / dueCount, 4) : null;

				const modesSeen = new Set(primaryOutcomes.map((o) => o.evaluationMode));
				const summaryEvalMode: ForwardEvaluationSummary["evaluationMode"] =
					modesSeen.size === 1
						? ([...modesSeen][0] as ForwardEvaluationSummary["evaluationMode"])
						: modesSeen.size === 0
							? "undirected_volatility"
							: "mixed";

				const directedEvaluated = evaluatedRows.filter(
					(o) => o.evaluationMode !== "undirected_volatility" && o.netReturnBps !== null && o.grossReturnBps !== null,
				);
				const avgNetBps = directedEvaluated.length > 0
					? round(directedEvaluated.reduce((s, o) => s + (o.netReturnBps as number), 0) / directedEvaluated.length, 2)
					: null;
				const absMoveRows = evaluatedRows.filter((o) => o.absMoveBps !== null && o.absMoveBps !== undefined);
				const avgAbsMoveBps = absMoveRows.length > 0
					? round(absMoveRows.reduce((s, o) => s + (o.absMoveBps as number), 0) / absMoveRows.length, 2)
					: null;

				// Cost sensitivity grid (0 / 6 / 12 / 18 / 24 / 36 bps total round-trip fee, consistent with extraSlippageBps)
				const costSensitivity = COST_SENSITIVITY_BPS.map((totalFeeBps) => {
					const positiveCount = directedEvaluated.filter(
						(o) => (o.grossReturnBps as number) - totalFeeBps - extraSlippageBps > 0,
					).length;
					const meanNetBps = directedEvaluated.length > 0
						? round(
							directedEvaluated.reduce(
								(s, o) => s + ((o.grossReturnBps as number) - totalFeeBps - extraSlippageBps),
								0,
							) / directedEvaluated.length,
							2,
						)
						: null;
					return { totalFeeBps, positiveCount, totalEvaluated: directedEvaluated.length, meanNetBps };
				});

				// Paired comparison: Raw vs Curated overlap + Quant-only vs AI weights
				const rawSet = new Set(manifest.comparisonGroup.rawTopSymbols);
				const curatedSet = new Set(manifest.comparisonGroup.curatedTopSymbols);
				const rawCuratedOverlap = [...curatedSet].filter((s) => rawSet.has(s)).length;

				// Undirected volatility runs NEVER produce directional edge verdicts
				const verdict: ForwardEvaluationSummary["verdict"] =
					summaryEvalMode === "undirected_volatility" || directedEvaluated.length < MIN_VERIFICATION_SAMPLES
						? "pending_verification"
						: avgNetBps !== null && avgNetBps > 0 && coverageRate !== null && coverageRate >= 0.7
							? "promising_needs_holdout"
							: "no_clear_edge";

				const biasDisclosures: string[] = [];
				if (params.researchRunType === "scenario_snapshot") {
					biasDisclosures.push("固定组合情景回放存在事后选择与幸存者偏差，仅用于风险压力评估，不可归因于 AI 择时。");
				}
				if (summaryEvalMode === "undirected_volatility") {
					biasDisclosures.push("无方向异动清单仅衡量后续绝对波动幅度，不计算定向净收益，也不构成策略优势结论。");
				} else if (directedEvaluated.length < MIN_VERIFICATION_SAMPLES) {
					biasDisclosures.push(`有效定向到期样本数（${directedEvaluated.length}）低于最低验证门槛（${MIN_VERIFICATION_SAMPLES}），当前结论为「待验证」。`);
				}
				if (anyCrossFundingUncovered) {
					biasDisclosures.push("跨所前向快照未完整覆盖期中实结资金费流水，净收益仅含盘口价差与已知单期费率。");
				}
				if (weights.overAllocated) {
					biasDisclosures.push(`组合总配置权重 ${grossWeightPct}% 超过 100%，需在回测与风控中显式按杠杆或现金约束审视。`);
				}
				if (waitDelayMs > 0) {
					biasDisclosures.push(`清单从入选到首个可交易时刻存在 ${Math.round(waitDelayMs / 1000)}s 等待延迟，入场基准价采用清单登记快照。`);
				}
				if (manifest.missingReasons.length) {
					biasDisclosures.push(`清单登记时存在缺失项：${manifest.missingReasons.join("; ")}`);
				}

				const result: ForwardEvaluationSummary = {
					researchRunType: params.researchRunType,
					evaluationMode: summaryEvalMode,
					manifestId: manifest.manifestId,
					ruleVersion: manifest.ruleVersion,
					viewMode: manifest.viewMode,
					primaryHorizonMin,
					clocks: {
						selectedAt: manifest.selectedAt,
						dataAvailableAt: manifest.dataAvailableAt,
						quantReadyAt: manifest.quantReadyAt,
						aiReadyAt: manifest.aiReadyAt,
						firstTradableAt,
						evaluatedAt,
						waitDelayMs,
					},
					counts: {
						manifestTotal: manifest.candidates.length,
						activeEvaluatedPool: dedupedEvents.length,
						excludedByRoleOrWeight: excluded.length,
						dedupedMergedEvents: mergedCount,
						evaluated: evaluatedRows.length,
						unobserved: unobservedCount,
						untradable: untradableCount,
						allHorizons: {
							evaluated: allEvaluated,
							unobserved: allUnobserved,
							untradable: allUntradable,
						},
					},
					weightsAudit: {
						longWeightPct: weights.longWeightPct,
						shortWeightPct: weights.shortWeightPct,
						grossWeightPct,
						netExposurePct: weights.netExposurePct,
						cashPct,
						overAllocated: weights.overAllocated,
						excludedItems: excluded,
					},
					coverageRate,
					avgNetReturnBps: avgNetBps,
					avgAbsMoveBps,
					costSensitivity,
					pairedComparison: {
						rawTopCount: manifest.comparisonGroup.rawTopSymbols.length,
						curatedTopCount: manifest.comparisonGroup.curatedTopSymbols.length,
						rawCuratedOverlap,
						hasQuantBaseline: Boolean(manifest.comparisonGroup.quantOnlyParityWeights),
						hasAiWeights: Boolean(manifest.comparisonGroup.aiWeights),
					},
					biasDisclosures,
					verdict,
					outcomes,
				};

				if (controller.signal.aborted) throw new Error("cancelled");

				// Atomically transition `running -> completed` so concurrent cancellation can NEVER be overwritten!
				const completedAt = new Date(nowFn()).toISOString();
				const updateRes = await db.execute({
					sql: `UPDATE board_research_runs
						SET status = 'completed', completed_at = ?, result_json = ?
						WHERE run_id = ? AND principal_key = ? AND status = 'running'`,
					args: [completedAt, JSON.stringify(result), runId, params.principalKey],
				});
				if (!updateRes.rowsAffected) {
					const latest = await getBoardResearchRun(db, params.principalKey, runId);
					return latest ?? { ...initialRun, status: "cancelled", cancelledAt: completedAt, errorMessage: "任务已取消或超时" };
				}

				for (const o of outcomes) {
					await db.execute({
						sql: `INSERT INTO board_research_outcomes (
							outcome_id, run_id, manifest_id, principal_key, candidate_key, symbol,
							horizon_min, selected_at, data_available_at, quant_ready_at, ai_ready_at,
							first_tradable_at, evaluated_at, status, metrics_json, created_at
						) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
						args: [
							o.outcomeId,
							runId,
							manifest.manifestId,
							params.principalKey,
							o.candidateKey,
							o.symbol,
							o.horizonMin,
							o.selectedAt,
							o.dataAvailableAt,
							o.quantReadyAt,
							o.aiReadyAt,
							o.firstTradableAt,
							o.evaluatedAt,
							o.status,
							JSON.stringify({
								evaluationMode: o.evaluationMode,
								reason: o.reason,
								entryPrice: o.entryPrice,
								evalPrice: o.evalPrice,
								absMoveBps: o.absMoveBps ?? null,
								grossReturnBps: o.grossReturnBps,
								netReturnBps: o.netReturnBps,
								netPnlUsdt: o.netPnlUsdt,
								fundingCashflowCovered: o.fundingCashflowCovered ?? null,
							}),
							completedAt,
						],
					});
				}

				// Bound retained runs per principal AND cascade-clean orphaned outcome rows
				await db.execute({
					sql: `DELETE FROM board_research_runs
						WHERE principal_key = ? AND run_id NOT IN (
							SELECT run_id FROM board_research_runs WHERE principal_key = ? ORDER BY created_at DESC LIMIT ?
						)`,
					args: [params.principalKey, params.principalKey, MAX_RESEARCH_RUNS_PER_PRINCIPAL],
				});
				await db.execute({
					sql: `DELETE FROM board_research_outcomes
						WHERE principal_key = ? AND run_id NOT IN (
							SELECT run_id FROM board_research_runs WHERE principal_key = ?
						)`,
					args: [params.principalKey, params.principalKey],
				});

				return { ...initialRun, status: "completed", completedAt, result };
			} catch (err) {
				const isCancelled = controller.signal.aborted || (err instanceof Error && err.message === "cancelled");
				const status = isCancelled ? "cancelled" : "failed";
				const endIso = new Date(nowFn()).toISOString();
				const errMsg = isCancelled ? "任务已取消或超时" : (err instanceof Error ? err.message : "研究任务执行失败");
				await db.execute({
					sql: `UPDATE board_research_runs
						SET status = ?, ${isCancelled ? "cancelled_at" : "completed_at"} = ?, error_message = ?
						WHERE run_id = ? AND principal_key = ? AND status = 'running'`,
					args: [status, endIso, errMsg, runId, params.principalKey],
				}).catch(() => {});
				return {
					...initialRun,
					status,
					cancelledAt: isCancelled ? endIso : null,
					completedAt: isCancelled ? null : endIso,
					errorMessage: errMsg,
				};
			} finally {
				clearTimeout(timer);
				activeRuns.delete(runId);
				lease.release();
			}
		})();

		void done.catch(() => {});
		return { run: initialRun, done };
	} finally {
		if (!leaseHandedOff) lease.release();
	}
}

export class ResearchRunError extends Error {
	readonly status: number;
	constructor(message: string, status: 400 | 403 | 404 | 409 | 422 = 400) {
		super(message);
		this.status = status;
	}
}

export async function cancelBoardResearchRun(
	db: Pick<Client, "execute">,
	principalKey: string,
	runId: string,
): Promise<{ cancelled: boolean; status: string }> {
	await ensureResearchRunStorage(db);
	const active = activeRuns.get(runId);
	if (active) {
		if (active.principalKey !== principalKey) {
			throw new ResearchRunError("研究任务不存在", 404);
		}
		active.controller.abort(new Error("cancelled"));
		const cancelledAt = new Date().toISOString();
		await db.execute({
			sql: `UPDATE board_research_runs
				SET status = 'cancelled', cancelled_at = ?, error_message = ?
				WHERE run_id = ? AND principal_key = ? AND status = 'running'`,
			args: [cancelledAt, "任务已取消或超时", runId, principalKey],
		}).catch(() => {});
		const latest = await getBoardResearchRun(db, principalKey, runId);
		return { cancelled: latest?.status === "cancelled", status: latest?.status ?? "cancelled" };
	}
	const existing = await getBoardResearchRun(db, principalKey, runId);
	if (!existing) throw new ResearchRunError("研究任务不存在", 404);
	// If a stale `running` row survived without an active controller (e.g. crash), close it safely.
	if (existing.status === "running") {
		const cancelledAt = new Date().toISOString();
		await db.execute({
			sql: `UPDATE board_research_runs
				SET status = 'cancelled', cancelled_at = ?, error_message = ?
				WHERE run_id = ? AND principal_key = ? AND status = 'running'`,
			args: [cancelledAt, "任务已取消或超时", runId, principalKey],
		});
		return { cancelled: true, status: "cancelled" };
	}
	return { cancelled: existing.status === "cancelled", status: existing.status };
}

export async function getBoardResearchRun(
	db: Pick<Client, "execute">,
	principalKey: string,
	runId: string,
): Promise<BoardResearchRun | null> {
	await ensureResearchRunStorage(db);
	const res = await db.execute({
		sql: `SELECT * FROM board_research_runs WHERE run_id = ? AND principal_key = ?`,
		args: [runId, principalKey],
	});
	const row = res.rows[0];
	if (!row) return null;
	return hydrateResearchRunRow(row);
}

export async function listBoardResearchRuns(
	db: Pick<Client, "execute">,
	principalKey: string,
	limit = 20,
): Promise<BoardResearchRun[]> {
	await ensureResearchRunStorage(db);
	const cap = Math.max(1, Math.min(50, Math.floor(limit || 20)));
	const res = await db.execute({
		sql: `SELECT * FROM board_research_runs WHERE principal_key = ? ORDER BY created_at DESC LIMIT ?`,
		args: [principalKey, cap],
	});
	return res.rows.map(hydrateResearchRunRow);
}

function hydrateResearchRunRow(row: Record<string, unknown>): BoardResearchRun {
	const parsedResult = row.result_json != null ? safeParseJson<Record<string, unknown> | null>(row.result_json, null) : null;
	const isHistorical = parsedResult && parsedResult.kind === "historical_replay" && "historicalReplay" in parsedResult;
	return {
		runId: String(row.run_id),
		manifestId: String(row.manifest_id),
		researchRunType: String(row.research_run_type) as BoardResearchRunType,
		environment: String(row.environment),
		status: String(row.status) as BoardResearchRun["status"],
		canApplyToLive: false,
		createdAt: String(row.created_at),
		startedAt: row.started_at != null ? String(row.started_at) : null,
		completedAt: row.completed_at != null ? String(row.completed_at) : null,
		cancelledAt: row.cancelled_at != null ? String(row.cancelled_at) : null,
		params: safeParseJson<BoardResearchRun["params"]>(row.params_json, {
			horizonsMinutes: [15, 60, 240],
			cooldownMinutes: 30,
			extraSlippageBps: 0,
		}),
		result: isHistorical ? null : (parsedResult as ForwardEvaluationSummary | null),
		historicalReplay: isHistorical ? parsedResult.historicalReplay : null,
		errorMessage: row.error_message != null ? String(row.error_message) : null,
	};
}

function safeParseJson<T>(raw: unknown, fallback: T): T {
	try {
		return JSON.parse(String(raw)) as T;
	} catch {
		return fallback;
	}
}
