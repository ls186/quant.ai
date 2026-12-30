/**
 * Pure Paper Arbitrage Preview & Deterministic Fill Simulator (M2.2a — v2 Section 7.2).
 *
 * Hard isolation boundaries:
 * - Zero exchange credentials, zero request signing, zero live execution capability.
 * - Independent paper SQLite ledger (`arb_paper_runs` in dedicated `data/arb-paper.db` or injected DB).
 *   NEVER writes to the live trading ledger (`positions`, `trades`, `orders`, `funding_payments`).
 * - Deterministic seeded PRNG (Mulberry32) ensures 100% reproducible independent leg latencies,
 *   partial fills, imbalances, and fee/residual accounting from identical frozen inputs + seed.
 * - Always exposes the 4 mandatory risk scenarios from v2 Section 7.2:
 *   1. `single_leg_filled`
 *   2. `asymmetric_partial_fill`
 *   3. `one_venue_frozen`
 *   4. `both_closed_funding_pending`
 */

import { createHash, randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { type Client, createClient } from "@libsql/client";
import { decimalToNumber, formatDecimal, parseDecimal } from "./decimalMath";
import {
	alignCrossExchangeSizing,
	type ArbVenue,
	evaluateResidualLimits,
	type ResidualEvaluation,
	type SizingAlignInput,
	type SizingAlignResult,
} from "./sizingAligner";

export interface PaperRiskScenario {
	scenarioId:
		| "single_leg_filled"
		| "asymmetric_partial_fill"
		| "one_venue_frozen"
		| "both_closed_funding_pending";
	title: string;
	severity: "high" | "medium" | "critical";
	nakedExposureUsdt: number;
	estimatedEmergencyExitCostUsdt: number;
	fundingPendingUsdt: number;
	recommendedAction: string;
	notes: string;
}

export interface PaperPreviewPlan {
	/** Explicitly marked non-executable so future execution service always rejects paper plans. */
	planOrigin: "paper_only";
	executable: false;
	paperPlanId: string;
	inputFingerprint: string;
	marketNetwork: "public_mainnet_research";
	simulatorVersion: string;
	alignment: SizingAlignResult;
	riskScenarios: PaperRiskScenario[];
	dataGaps: string[];
	uncoveredRisks: string[];
	disclaimer: string;
}

export interface PaperLegFillReceipt {
	paperOrderId: string;
	exchange: ArbVenue;
	side: "BUY" | "SELL";
	positionSide: "LONG" | "SHORT";
	contractId: string;
	requestedBaseQty: string;
	filledBaseQty: string;
	fillRatio: number;
	protectiveLimitPrice: string;
	avgFillPrice: string | null;
	filledNotionalUsdt: number;
	feeUsdt: number;
	latencyMs: number;
	status: "FILLED" | "PARTIALLY_FILLED" | "EXPIRED_NO_FILL";
	reason: string;
}

export interface PaperSimulationRun {
	runId: string;
	paperPlanId: string;
	planOrigin: "paper_only";
	executable: false;
	simulatorVersion: string;
	seed: number;
	economicSymbol: string;
	longExchange: ArbVenue;
	shortExchange: ArbVenue;
	outcome: "HEDGED_PAPER_ACTIVE" | "IMBALANCED_PAPER" | "CANCELLED_ZERO_FILL" | "REJECTED_INFEASIBLE";
	longFill: PaperLegFillReceipt | null;
	shortFill: PaperLegFillReceipt | null;
	fillResidual: ResidualEvaluation | null;
	totalFeeUsdt: number;
	netImbalanceUsdt: number;
	effectiveEntrySpreadBps: number | null;
	riskScenarios: PaperRiskScenario[];
	alignment: SizingAlignResult;
	dataGaps: string[];
	createdAt: string;
}

export const PAPER_SIMULATOR_VERSION = "arb-paper-v2.2a-1";
const MAX_PAPER_RUNS_PER_PRINCIPAL = 60;

/** Mulberry32 deterministic PRNG */
function mulberry32(seed: number): () => number {
	let a = seed >>> 0;
	return () => {
		a = (a + 0x6d2b79f5) >>> 0;
		let t = Math.imul(a ^ (a >>> 15), 1 | a);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

function stableInputFingerprint(input: SizingAlignInput): string {
	return createHash("sha256")
		.update(
			JSON.stringify({
				s: input.economicSymbol,
				l: input.longSpec,
				sh: input.shortSpec,
				la: input.longAsks,
				sb: input.shortBids,
				t: input.targetNotionalUsdt,
				sl: input.slippageBps,
				r: input.residualLimits,
				u: input.minUtilizationPct ?? 0,
			}),
		)
		.digest("hex")
		.slice(0, 20);
}

/**
 * Build the 4 mandatory risk scenarios from v2 Section 7.2 for any aligned preview/run.
 */
export function buildMandatoryPaperRiskScenarios(alignment: SizingAlignResult): PaperRiskScenario[] {
	const longLeg = alignment.longLeg;
	const shortLeg = alignment.shortLeg;
	const worst = alignment.worstCase;
	const longNotional = longLeg?.budgetNotionalUsdt ?? 0;
	const shortNotional = shortLeg?.budgetNotionalUsdt ?? 0;
	const maxLegNotional = Math.max(longNotional, shortNotional);
	const avgTakerRate = (
		(longLeg && longLeg.estimatedNotionalUsdt > 0 ? longLeg.estimatedFeeUsdt / longLeg.estimatedNotionalUsdt : 0.0005)
		+ (shortLeg && shortLeg.estimatedNotionalUsdt > 0 ? shortLeg.estimatedFeeUsdt / shortLeg.estimatedNotionalUsdt : 0.0005)
	) / 2;
	const emergencySlipRate = 0.0025; // 25 bps emergency flatten stress assumption

	// Funding pending estimate for 1 interval on both legs
	const lRate = alignment.fundingSchedule.longFundingRate ?? 0;
	const sRate = alignment.fundingSchedule.shortFundingRate ?? 0;
	const pendingFunding = Number(((shortNotional * sRate) - (longNotional * lRate)).toFixed(4));

	const asymDiff = Number((maxLegNotional * 0.4).toFixed(4)); // e.g. 100% vs 60% fill

	return [
		{
			scenarioId: "single_leg_filled",
			title: "仅一腿成交（单边裸露）",
			severity: "critical",
			nakedExposureUsdt: Number(maxLegNotional.toFixed(4)),
			estimatedEmergencyExitCostUsdt: Number((maxLegNotional * (avgTakerRate + emergencySlipRate)).toFixed(4)),
			fundingPendingUsdt: 0,
			recommendedAction: "禁止自动补开缺口腿，立即撤清未决增险单并按授权平掉已证实超额腿",
			notes: `若 ${alignment.fundingSchedule.longExchange}/${alignment.fundingSchedule.shortExchange} 仅一腿全成，最大裸露敞口约 ${maxLegNotional.toFixed(2)} USDT。`,
		},
		{
			scenarioId: "asymmetric_partial_fill",
			title: "两腿不同比例成交（失衡残留）",
			severity: "high",
			nakedExposureUsdt: asymDiff,
			estimatedEmergencyExitCostUsdt: Number((asymDiff * (avgTakerRate + emergencySlipRate)).toFixed(4)),
			fundingPendingUsdt: 0,
			recommendedAction: "先核验双腿真实已成交量，仅减超额腿差额（不双腿同减），低于最小单量残余挂账人工处理",
			notes: `示例 100% vs 60% 成交产生约 ${asymDiff.toFixed(2)} USDT 净失衡，预览与成交复用统一残余阈值（相对 ≤ ${alignment.residualLimits.maxRelativeResidualPct}% / 绝对 ≤ ${alignment.residualLimits.maxAbsoluteResidualUsdt} USDT）。`,
		},
		{
			scenarioId: "one_venue_frozen",
			title: "一方行情冻结或连接中断",
			severity: "critical",
			nakedExposureUsdt: Number((worst?.worstSingleLegNakedUsdt ?? maxLegNotional).toFixed(4)),
			estimatedEmergencyExitCostUsdt: Number((maxLegNotional * (avgTakerRate + emergencySlipRate * 2)).toFixed(4)),
			fundingPendingUsdt: pendingFunding,
			recommendedAction: "立即冻结新增风险并切入 RECONCILING_UNKNOWN，严禁以单次 NOT_FOUND 或旧报价判断零成交，必要时人工接管",
			notes: "单所断流或延迟突增时，软件监控无法替代交易所侧核验；未核清在途委托前保持最坏敞口预留。",
		},
		{
			scenarioId: "both_closed_funding_pending",
			title: "双腿均退出但资金费待到账",
			severity: "medium",
			nakedExposureUsdt: 0,
			estimatedEmergencyExitCostUsdt: 0,
			fundingPendingUsdt: pendingFunding,
			recommendedAction: "进入 FLAT_PENDING_ACCOUNTING 停止撮合，持续拉取迟到成交与资金费账单直至 CLOSED_RECONCILED",
			notes: `仓位归零不等于财务结案；跨所结算周期${alignment.fundingSchedule.synchronized === false ? "不同步" : "需核对"}，预计待核资金费约 ${pendingFunding.toFixed(4)} USDT。`,
		},
	];
}

/**
 * Pure read-only preview for Paper Arbitrage Workbench (M2.2a).
 */
export function buildPaperArbPreview(input: SizingAlignInput, dataGaps: string[] = []): PaperPreviewPlan {
	const alignment = alignCrossExchangeSizing(input);
	const riskScenarios = buildMandatoryPaperRiskScenarios(alignment);
	const gaps = [...dataGaps];
	if (alignment.fundingSchedule.longNextFundingTimeMs == null || alignment.fundingSchedule.shortNextFundingTimeMs == null) {
		gaps.push("missing_next_funding_timestamp");
	}
	if (alignment.fundingSchedule.synchronized === false) {
		gaps.push("asynchronous_funding_settlement_clocks");
	}
	const uncoveredRisks = [
		"纸面模式基于公开盘口快照，无法模拟队列优先级、冰山单与交易所撮合引擎并发抢单",
		"不验证真实子账户 UID/抵押池独立性，不代表实盘可执行性",
		"纸面计划带有 paper_only 标记，无法提交至任何真实执行服务",
	];
	return {
		planOrigin: "paper_only",
		executable: false,
		paperPlanId: `pp_${randomUUID().replace(/-/g, "").slice(0, 16)}`,
		inputFingerprint: stableInputFingerprint(input),
		marketNetwork: "public_mainnet_research",
		simulatorVersion: PAPER_SIMULATOR_VERSION,
		alignment,
		riskScenarios,
		dataGaps: [...new Set(gaps)],
		uncoveredRisks,
		disclaimer: "仅纯纸面模拟试算，无交易所凭据与签名能力，账本独立于主交易系统，不会下发任何真实委托。",
	};
}

export interface PaperSimulateOptions {
	/** Deterministic PRNG seed (uint32). Re-running with identical input + seed yields bit-identical receipts. */
	seed?: number;
	/** Optional explicit depth liquidity drain stress (0..1, defaults to stochastic seeded book drift). */
	bookStressFactor?: number;
	/** Optional injected data gaps from public snapshot fetch. */
	dataGaps?: string[];
	/** Override creation timestamp for deterministic replay tests. */
	nowMs?: number;
}

/**
 * Deterministic non-atomic dual-leg paper fill simulation (v2 Section 7.2).
 * Never assumes atomic success: simulates independent latencies, protective-limit price drift,
 * visible depth caps, fees, and unified residual verification.
 */
export function simulatePaperArbExecution(
	input: SizingAlignInput,
	options: PaperSimulateOptions = {},
): PaperSimulationRun {
	const nowMs = options.nowMs ?? Date.now();
	const seed = (Number.isInteger(options.seed) ? Number(options.seed) : (nowMs & 0xffffffff)) >>> 0;
	const preview = buildPaperArbPreview(input, options.dataGaps ?? []);
	const alignment = preview.alignment;
	const runId = `pr_${createHash("sha256").update(`${preview.inputFingerprint}:${seed}:${nowMs}`).digest("hex").slice(0, 16)}`;
	const createdAt = new Date(nowMs).toISOString();

	if (!alignment.feasible || !alignment.longLeg || !alignment.shortLeg || !alignment.worstCase) {
		return {
			runId,
			paperPlanId: preview.paperPlanId,
			planOrigin: "paper_only",
			executable: false,
			simulatorVersion: PAPER_SIMULATOR_VERSION,
			seed,
			economicSymbol: input.economicSymbol,
			longExchange: input.longSpec.exchange,
			shortExchange: input.shortSpec.exchange,
			outcome: "REJECTED_INFEASIBLE",
			longFill: null,
			shortFill: null,
			fillResidual: null,
			totalFeeUsdt: 0,
			netImbalanceUsdt: 0,
			effectiveEntrySpreadBps: null,
			riskScenarios: preview.riskScenarios,
			alignment,
			dataGaps: preview.dataGaps,
			createdAt,
		};
	}

	const rng = mulberry32(seed);
	const longLeg = alignment.longLeg;
	const shortLeg = alignment.shortLeg;

	const simLeg = (
		leg: typeof longLeg,
		takerFeeBps: number,
		legLabel: "L" | "S",
	): PaperLegFillReceipt => {
		// Independent leg latency 25ms .. 360ms
		const latencyMs = Math.round(25 + rng() * 335);
		// Independent visible liquidity retention factor during network flight
		const baseRetention = typeof options.bookStressFactor === "number"
			? Math.max(0, Math.min(1, 1 - options.bookStressFactor))
			: (0.45 + rng() * 0.85); // can be >1 (full fill) or <1 (partial)
		// Independent small probability (6%) that price moves past protective IOC limit before arrival
		const priceEscaped = rng() < 0.06;

		const requestedSteps = BigInt(leg.integerSteps);
		const baseStep = parseDecimal(leg.baseStep);
		const availDepthBase = decimalToNumber(parseDecimal(leg.depth.availableBaseQty));
		const reqBaseNum = decimalToNumber(parseDecimal(leg.baseQty));
		const effectiveAvailBase = priceEscaped ? 0 : Math.min(reqBaseNum, availDepthBase * baseRetention);

		// Discretize filled quantity to integer multiples of baseStep (strictly 0 when price escaped!)
		const stepNum = decimalToNumber(baseStep);
		const filledStepsNum = priceEscaped
			? 0
			: (stepNum > 0 ? Math.min(Number(requestedSteps), Math.floor((effectiveAvailBase + 1e-12) / stepNum)) : 0);
		const filledSteps = BigInt(Math.max(0, filledStepsNum));
		const filledBaseDec = { value: baseStep.value * filledSteps, scale: baseStep.scale };
		const filledBaseNum = decimalToNumber(filledBaseDec);
		const fillRatio = reqBaseNum > 0 ? Number((filledBaseNum / reqBaseNum).toFixed(6)) : 0;

		// Fill price stays strictly within protective limit (BUY <= limit, SELL >= limit)
		const vwapNum = leg.estimatedVwapPrice ? Number(leg.estimatedVwapPrice) : Number(leg.protectiveLimitPrice);
		const limitNum = Number(leg.protectiveLimitPrice);
		const drift = rng() * 0.5; // moves up to halfway from VWAP toward protective limit
		const fillPriceNum = leg.side === "BUY"
			? Math.min(limitNum, vwapNum + (limitNum - vwapNum) * drift)
			: Math.max(limitNum, vwapNum - (vwapNum - limitNum) * drift);
		const filledNotionalUsdt = Number((filledBaseNum * fillPriceNum).toFixed(6));
		const feeUsdt = Number((filledNotionalUsdt * Math.max(0, takerFeeBps) / 10000).toFixed(6));

		const status: PaperLegFillReceipt["status"] = filledSteps === 0n
			? "EXPIRED_NO_FILL"
			: (filledSteps === requestedSteps ? "FILLED" : "PARTIALLY_FILLED");
		const reason = priceEscaped
			? "保护限价 IOC 到达时盘口已越过限价，零成交撤回"
			: (status === "FILLED"
				? "保护限价内可见深度完全成交"
				: (status === "PARTIALLY_FILLED"
					? "在途期间可见深度收缩，保护限价 IOC 部分成交后剩余自动撤销"
					: "保护限价内不足最小一步成交量"));

		return {
			paperOrderId: `pord_${legLabel}_${seed.toString(16)}_${leg.exchange}`,
			exchange: leg.exchange,
			side: leg.side,
			positionSide: leg.positionSide,
			contractId: leg.contractId,
			requestedBaseQty: leg.baseQty,
			filledBaseQty: filledSteps === 0n ? "0" : formatDecimal(filledBaseDec),
			fillRatio,
			protectiveLimitPrice: leg.protectiveLimitPrice,
			avgFillPrice: filledSteps === 0n ? null : fillPriceNum.toFixed(8).replace(/\.?0+$/, ""),
			filledNotionalUsdt,
			feeUsdt,
			latencyMs,
			status,
			reason,
		};
	};

	const longFill = simLeg(longLeg, input.longSpec.takerFeeBps, "L");
	const shortFill = simLeg(shortLeg, input.shortSpec.takerFeeBps, "S");

	const qL = parseDecimal(longFill.filledBaseQty);
	const qS = parseDecimal(shortFill.filledBaseQty);
	const refPrice = parseDecimal(alignment.worstCase.conservativeRefPrice);
	const fillResidual = evaluateResidualLimits(qL, qS, refPrice, alignment.residualLimits);

	let outcome: PaperSimulationRun["outcome"];
	if (fillResidual.classification === "zero_quantity") {
		outcome = "CANCELLED_ZERO_FILL";
	} else if (fillResidual.passed && qL.value > 0n && qS.value > 0n) {
		outcome = "HEDGED_PAPER_ACTIVE";
	} else {
		outcome = "IMBALANCED_PAPER";
	}

	const longPx = longFill.avgFillPrice ? Number(longFill.avgFillPrice) : null;
	const shortPx = shortFill.avgFillPrice ? Number(shortFill.avgFillPrice) : null;
	// Midpoint denominator matching v2 Section 4.2: 20000 * (B_S - A_L) / (B_S + A_L)
	const effectiveEntrySpreadBps = longPx && shortPx && (longPx + shortPx) > 0
		? Number((((shortPx - longPx) / (longPx + shortPx)) * 20000).toFixed(3))
		: null;

	return {
		runId,
		paperPlanId: preview.paperPlanId,
		planOrigin: "paper_only",
		executable: false,
		simulatorVersion: PAPER_SIMULATOR_VERSION,
		seed,
		economicSymbol: input.economicSymbol,
		longExchange: input.longSpec.exchange,
		shortExchange: input.shortSpec.exchange,
		outcome,
		longFill,
		shortFill,
		fillResidual,
		totalFeeUsdt: Number((longFill.feeUsdt + shortFill.feeUsdt).toFixed(6)),
		netImbalanceUsdt: fillResidual.absoluteResidualUsdt,
		effectiveEntrySpreadBps,
		riskScenarios: preview.riskScenarios,
		alignment,
		dataGaps: preview.dataGaps,
		createdAt,
	};
}

// ============================================================================
// ISOLATED PAPER ARBITRAGE STORAGE (`data/arb-paper.db` — ZERO MAIN DB WRITES)
// ============================================================================

let defaultPaperDb: Client | null = null;
const initializedPaperDbs = new WeakMap<object, Promise<void>>();

/**
 * Open or reuse the dedicated paper-arbitrage SQLite database (`data/arb-paper.db`).
 * Completely isolated from the main `trading.db` database file and connection pool.
 */
export function getDedicatedPaperArbDb(customFilePath?: string): Client {
	if (customFilePath) {
		if (customFilePath !== ":memory:") {
			mkdirSync(dirname(resolve(customFilePath)), { recursive: true });
		}
		return createClient({
			url: customFilePath === ":memory:" ? ":memory:" : `file:${resolve(customFilePath)}`,
		});
	}
	if (!defaultPaperDb) {
		const dbPath = resolve(process.cwd(), process.env.ARB_PAPER_DB_PATH || "data/arb-paper.db");
		mkdirSync(dirname(dbPath), { recursive: true });
		defaultPaperDb = createClient({ url: `file:${dbPath}` });
	}
	return defaultPaperDb;
}

export function ensurePaperArbStorage(db: Pick<Client, "execute">): Promise<void> {
	const cached = initializedPaperDbs.get(db);
	if (cached) return cached;
	const init = (async () => {
		await db.execute(`
			CREATE TABLE IF NOT EXISTS arb_paper_runs (
				principal_key TEXT NOT NULL,
				run_id TEXT NOT NULL,
				paper_plan_id TEXT NOT NULL,
				economic_symbol TEXT NOT NULL,
				long_exchange TEXT NOT NULL,
				short_exchange TEXT NOT NULL,
				seed INTEGER NOT NULL,
				outcome TEXT NOT NULL,
				payload_json TEXT NOT NULL,
				created_at TEXT NOT NULL,
				PRIMARY KEY (principal_key, run_id)
			)
		`);
		await db.execute(`
			CREATE INDEX IF NOT EXISTS idx_apr_principal_created
			ON arb_paper_runs (principal_key, created_at DESC)
		`);
	})().catch((err) => {
		initializedPaperDbs.delete(db);
		throw err;
	});
	initializedPaperDbs.set(db, init);
	return init;
}

export async function savePaperArbRun(
	db: Pick<Client, "execute">,
	principalKey: string,
	run: PaperSimulationRun,
): Promise<PaperSimulationRun> {
	await ensurePaperArbStorage(db);
	await db.execute({
		sql: `INSERT INTO arb_paper_runs (
			principal_key, run_id, paper_plan_id, economic_symbol,
			long_exchange, short_exchange, seed, outcome, payload_json, created_at
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(principal_key, run_id) DO UPDATE SET
			paper_plan_id = excluded.paper_plan_id,
			economic_symbol = excluded.economic_symbol,
			long_exchange = excluded.long_exchange,
			short_exchange = excluded.short_exchange,
			seed = excluded.seed,
			outcome = excluded.outcome,
			payload_json = excluded.payload_json,
			created_at = excluded.created_at`,
		args: [
			principalKey,
			run.runId,
			run.paperPlanId,
			run.economicSymbol,
			run.longExchange,
			run.shortExchange,
			run.seed,
			run.outcome,
			JSON.stringify(run),
			run.createdAt,
		],
	});
	await db.execute({
		sql: `DELETE FROM arb_paper_runs
			WHERE principal_key = ? AND run_id NOT IN (
				SELECT run_id FROM arb_paper_runs WHERE principal_key = ? ORDER BY created_at DESC LIMIT ?
			)`,
		args: [principalKey, principalKey, MAX_PAPER_RUNS_PER_PRINCIPAL],
	});
	return run;
}

export async function getPaperArbRun(
	db: Pick<Client, "execute">,
	principalKey: string,
	runId: string,
): Promise<PaperSimulationRun | null> {
	await ensurePaperArbStorage(db);
	const res = await db.execute({
		sql: `SELECT payload_json FROM arb_paper_runs WHERE run_id = ? AND principal_key = ?`,
		args: [runId, principalKey],
	});
	const row = res.rows[0];
	if (!row) return null;
	try {
		return JSON.parse(String(row.payload_json)) as PaperSimulationRun;
	} catch {
		return null;
	}
}

export async function listPaperArbRuns(
	db: Pick<Client, "execute">,
	principalKey: string,
	limit = 20,
): Promise<PaperSimulationRun[]> {
	await ensurePaperArbStorage(db);
	const cap = Math.max(1, Math.min(50, Math.floor(limit || 20)));
	const res = await db.execute({
		sql: `SELECT payload_json FROM arb_paper_runs WHERE principal_key = ? ORDER BY created_at DESC LIMIT ?`,
		args: [principalKey, cap],
	});
	const out: PaperSimulationRun[] = [];
	for (const row of res.rows) {
		try {
			out.push(JSON.parse(String(row.payload_json)) as PaperSimulationRun);
		} catch {
			// skip corrupted row
		}
	}
	return out;
}
