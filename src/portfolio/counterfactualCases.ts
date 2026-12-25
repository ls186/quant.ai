/**
 * Counterfactual Decision Attribution Cases for Portfolio AI.
 *
 * Unlike LLM self-critique ("lessons") that tend to hallucinate hindsight rules,
 * each case records strictly objective decision-time dimensionless features,
 * the model's original action/rationale, and the deterministic counterfactual
 * net R difference (`deltaR`) computed from closed post-decision candles.
 */

import type { Client } from "@libsql/client";
import { computeTripleBarrierSample } from "../backtesting/tripleBarrierDiagnostics";
import { appendExperienceLedger, getExperienceModeFromDb } from "./experienceProtocol";
import type { Proposal } from "./planner";
import type { PortfolioSnapshot } from "./snapshot";

export const COUNTERFACTUAL_CASES_SCHEMA = `
CREATE TABLE IF NOT EXISTS ai_portfolio_counterfactual_cases (
  id TEXT PRIMARY KEY,
  environment TEXT NOT NULL,
  cycle_id TEXT NOT NULL,
  symbol TEXT NOT NULL,
  side TEXT NOT NULL,
  mode TEXT NOT NULL,
  as_of INTEGER NOT NULL,
  settled_at INTEGER NOT NULL,
  action TEXT NOT NULL,
  execution TEXT,
  reason_code TEXT NOT NULL,
  stance TEXT NOT NULL,
  rationale TEXT,
  delta_r REAL NOT NULL,
  action_r REAL NOT NULL,
  counterfactual_r REAL NOT NULL,
  execution_delta_r REAL,
  mfe_r REAL,
  mae_r REAL,
  horizon_bars INTEGER NOT NULL,
  features TEXT NOT NULL,
  archived INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS portfolio_cf_lookup
  ON ai_portfolio_counterfactual_cases(environment, archived, settled_at DESC);
CREATE INDEX IF NOT EXISTS portfolio_cf_symbol
  ON ai_portfolio_counterfactual_cases(environment, symbol, side, settled_at DESC);
CREATE TABLE IF NOT EXISTS ai_portfolio_review_counterfactuals (
  id TEXT PRIMARY KEY,
  environment TEXT NOT NULL,
  cycle_id TEXT NOT NULL,
  position_uid TEXT NOT NULL,
  symbol TEXT NOT NULL,
  side TEXT NOT NULL,
  action TEXT NOT NULL,
  detail TEXT,
  unrealized_r REAL NOT NULL,
  action_r REAL NOT NULL,
  counterfactual_r REAL NOT NULL,
  delta_r REAL NOT NULL,
  as_of INTEGER NOT NULL,
  settled_at INTEGER NOT NULL,
  horizon_bars INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS portfolio_rcf_lookup
  ON ai_portfolio_review_counterfactuals(environment, settled_at DESC);
`;

export interface CounterfactualCandle {
	open: number;
	high: number;
	low: number;
	close: number;
	timestampMs: number;
}

export type FeatureScalar = number | string | boolean;
export type CounterfactualFeatureMap = Record<string, FeatureScalar>;

export interface CounterfactualCaseRecord {
	id: string;
	environment: string;
	cycleId: string;
	symbol: string;
	side: "long" | "short";
	mode: string;
	asOf: number;
	settledAt: number;
	action: "select" | "wait" | "reject";
	execution: "ioc" | "gtx" | null;
	reasonCode: string;
	stance: string;
	rationale: string | null;
	deltaR: number;
	actionR: number;
	counterfactualR: number;
	executionDeltaR: number | null;
	mfeR: number | null;
	maeR: number | null;
	horizonBars: number;
	features: CounterfactualFeatureMap;
	archived: boolean;
}

export interface CounterfactualReferenceItem {
	id: string;
	symbol: string;
	side: "long" | "short";
	action: "select" | "wait" | "reject";
	execution: "ioc" | "gtx" | null;
	reasonCode: string;
	stance: string;
	rationale: string | null;
	deltaR: number;
	executionDeltaR: number | null;
	mfeR: number | null;
	maeR: number | null;
	similarity: number;
	polarity: "positive" | "negative";
	context: CounterfactualFeatureMap;
}

const FEATURE_SCALES: Record<string, number> = {
	return4h: 0.04,
	return24h: 0.1,
	relative24h: 0.08,
	volatilityRank: 1.0,
	spreadBps: 10.0,
	breadth: 1.0,
	distancePocAtr: 3.0,
	distanceVahAtr: 3.0,
	distanceValAtr: 3.0,
	imbalance4h: 1.0,
	imbalance24h: 1.0,
};

function round(value: number, digits = 4): number {
	return Number(value.toFixed(digits));
}

function addFinite(
	target: CounterfactualFeatureMap,
	key: string,
	value: unknown,
): void {
	if (typeof value === "number" && Number.isFinite(value)) {
		target[key] = round(value, 5);
	} else if (typeof value === "string" && value.length > 0) {
		target[key] = value.slice(0, 60);
	} else if (typeof value === "boolean") {
		target[key] = value;
	}
}

/** Extract strictly decision-time, price-unit-free features for a snapshot candidate. */
export function extractCandidateFeatures(
	snapshot: PortfolioSnapshot,
	candidateId: string,
	rulePick = false,
): CounterfactualFeatureMap {
	const out: CounterfactualFeatureMap = {};
	const candidate = snapshot.candidates.find((c) => c.id === candidateId);
	if (!candidate) return out;

	const fact = snapshot.universe.find(
		(u) => u.symbol === candidate.quote.symbol,
	);
	addFinite(out, "candidate.side", candidate.quote.side);
	addFinite(out, "candidate.rulePick", rulePick);
	addFinite(out, "candidate.hasSignal", Boolean(candidate.signalId));
	addFinite(out, "market.breadth", snapshot.breadth);
	addFinite(out, "market.spreadBps", candidate.quote.spreadBps);

	if (fact) {
		addFinite(out, "market.return4h", fact.return4h);
		addFinite(out, "market.return24h", fact.return24h);
		addFinite(out, "market.relative24h", fact.relative24h);
		addFinite(out, "market.volatilityRank", fact.volatilityRank);

		const micro = (
			fact as {
				microstructure?: {
					vp?: Record<string, unknown>;
					flow?: Record<string, unknown>;
				};
			}
		).microstructure;
		if (micro?.vp) {
			addFinite(out, "vp.location", micro.vp.location);
			addFinite(out, "vp.pocMigration", micro.vp.pocMigration);
			addFinite(out, "vp.valueAreaShift", micro.vp.valueAreaShift);
			addFinite(out, "vp.event", micro.vp.event);
			addFinite(out, "vp.distancePocAtr", micro.vp.distancePocAtr);
			addFinite(out, "vp.distanceVahAtr", micro.vp.distanceVahAtr);
			addFinite(out, "vp.distanceValAtr", micro.vp.distanceValAtr);
		}
		if (micro?.flow) {
			addFinite(out, "flow.divergence", micro.flow.divergence);
			addFinite(out, "flow.imbalance4h", micro.flow.imbalance4h);
			addFinite(out, "flow.imbalance24h", micro.flow.imbalance24h);
		}
	}
	return out;
}

/**
 * Equal-weight per-section similarity in [0, 1] so sections with more fields
 * cannot dominate retrieval. Missing fields on candidates receive 0.
 */
export function featureSimilarity(
	query: CounterfactualFeatureMap,
	candidate: CounterfactualFeatureMap,
): number {
	const groups = new Map<string, number[]>();
	for (const [key, qVal] of Object.entries(query)) {
		const dot = key.indexOf(".");
		const section = dot > 0 ? key.slice(0, dot) : "misc";
		const name = dot > 0 ? key.slice(dot + 1) : key;
		const cVal = candidate[key];
		let score = 0;
		if (cVal !== undefined) {
			if (typeof qVal === "number" && typeof cVal === "number") {
				const scale = FEATURE_SCALES[name] ?? 1.0;
				score = Math.max(0, 1 - Math.abs(qVal - cVal) / scale);
			} else {
				score = qVal === cVal ? 1 : 0;
			}
		}
		const bucket = groups.get(section) ?? [];
		bucket.push(score);
		groups.set(section, bucket);
	}
	if (groups.size === 0) return 0;
	let sum = 0;
	for (const scores of groups.values()) {
		sum += scores.reduce((acc, s) => acc + s, 0) / scores.length;
	}
	return round(sum / groups.size, 4);
}

/**
 * Passive single-trade net-R simulation (no post-entry discretionary intervention).
 * Same-bar TP/SL conflict resolves conservatively to SL.
 */
export function simulatePassiveNetR(params: {
	side: "long" | "short";
	entry: number;
	stop: number;
	tp: number;
	costBps: number;
	orderType: "ioc" | "gtx";
	futureCandles: ReadonlyArray<CounterfactualCandle>;
}): { filled: boolean; netR: number } {
	const { side, entry, stop, tp, costBps, orderType, futureCandles } = params;
	const risk = Math.abs(entry - stop);
	if (
		![entry, stop, tp, costBps].every(Number.isFinite) ||
		!(entry > 0 && risk > 0) ||
		futureCandles.length === 0
	) {
		return { filled: false, netR: 0 };
	}

	const isLong = side === "long";
	const rOf = (px: number) =>
		isLong ? (px - entry) / risk : (entry - px) / risk;
	// Round-trip cost expressed in R units.
	const costR = (entry * (Math.max(0, costBps) / 10_000)) / risk;

	let fillIndex = -1;
	if (orderType === "ioc") {
		fillIndex = 0;
	} else {
		for (let i = 0; i < futureCandles.length; i++) {
			const bar = futureCandles[i];
			const hit = isLong ? bar.low <= entry : bar.high >= entry;
			if (hit) {
				fillIndex = i;
				break;
			}
		}
	}

	if (fillIndex < 0) {
		return { filled: false, netR: 0 };
	}

	// On a passive GTX fill bar, conservatively check stop against bar extreme and close.
	for (let i = fillIndex; i < futureCandles.length; i++) {
		const bar = futureCandles[i];
		const isFillBar = orderType === "gtx" && i === fillIndex;
		const hitSl = isLong ? bar.low <= stop : bar.high >= stop;
		const hitTp = isFillBar
			? isLong
				? bar.close >= tp
				: bar.close <= tp
			: isLong
				? bar.high >= tp
				: bar.low <= tp;

		if (hitSl && hitTp) {
			return { filled: true, netR: round(rOf(stop) - costR) };
		}
		if (hitSl) {
			return { filled: true, netR: round(rOf(stop) - costR) };
		}
		if (hitTp) {
			return { filled: true, netR: round(rOf(tp) - costR) };
		}
	}

	const terminalClose = futureCandles[futureCandles.length - 1].close;
	return { filled: true, netR: round(rOf(terminalClose) - costR) };
}

/**
 * Evaluate a single portfolio candidate choice against its counterfactual baseline.
 *
 * - For `select`: compares chosen execution (`ioc` or `gtx`) against doing nothing (`0R`),
 *   and for `gtx` also computes `executionDeltaR = gtxR - iocR`.
 * - For `wait`/`reject`: compares doing nothing (`0R`) against taking the candidate via `ioc`,
 *   so avoiding a losing trade yields positive `deltaR` while missing a winner yields negative `deltaR`.
 */
export function evaluateCounterfactualChoice(params: {
	snapshot: PortfolioSnapshot;
	proposal: Proposal;
	candidateId: string;
	rulePick?: boolean;
	futureCandles: ReadonlyArray<CounterfactualCandle>;
	tpMultiple?: number;
}): CounterfactualCaseRecord | null {
	const {
		snapshot,
		proposal,
		candidateId,
		rulePick = false,
		futureCandles,
		tpMultiple = 3.0,
	} = params;
	if (futureCandles.length === 0) return null;

	const candidate = snapshot.candidates.find((c) => c.id === candidateId);
	const choice = proposal.choices.find((c) => c.candidateId === candidateId);
	if (!candidate || !choice) return null;

	const { symbol, side, entry, stop } = candidate.quote;
	const risk = Math.abs(entry - stop);
	if (!(risk > 0 && tpMultiple > 0)) return null;

	const isLong = side === "long";
	const tp = isLong ? entry + risk * tpMultiple : entry - risk * tpMultiple;
	const ioc = simulatePassiveNetR({
		side,
		entry,
		stop,
		tp,
		costBps: snapshot.policy.costBps,
		orderType: "ioc",
		futureCandles,
	});

	let actionR = 0;
	let counterfactualR = 0;
	let executionDeltaR: number | null = null;
	const execution: "ioc" | "gtx" | null =
		choice.action === "select" ? (choice.execution ?? "ioc") : null;

	if (choice.action === "select") {
		counterfactualR = 0;
		if (candidate.makerPrice) {
			const gtxRisk = Math.abs(candidate.makerPrice - stop);
			const gtxTp = isLong
				? candidate.makerPrice + gtxRisk * tpMultiple
				: candidate.makerPrice - gtxRisk * tpMultiple;
			// Maker execution assumes lower cost (half of taker costBps).
			const gtx = simulatePassiveNetR({
				side,
				entry: candidate.makerPrice,
				stop,
				tp: gtxTp,
				costBps: snapshot.policy.costBps * 0.5,
				orderType: "gtx",
				futureCandles,
			});
			actionR = execution === "gtx" ? gtx.netR : ioc.netR;
			// Positive executionDeltaR means GTX outperformed IOC; computed for both GTX and IOC selects
			// so adaptation can evaluate both prefer_gtx and prefer_ioc challengers symmetrically.
			executionDeltaR = round(gtx.netR - ioc.netR);
		} else {
			actionR = ioc.netR;
		}
	} else {
		actionR = 0;
		counterfactualR = ioc.netR;
	}

	const deltaR = round(actionR - counterfactualR);
	const tb = computeTripleBarrierSample({
		direction: side,
		entryPrice: entry,
		stopPrice: stop,
		tpPrice: tp,
		futureCandles,
	});

	const settledAt = futureCandles[futureCandles.length - 1].timestampMs;
	return {
		id: `${snapshot.snapshotId}:${candidateId}`,
		environment: snapshot.environment,
		cycleId: snapshot.snapshotId,
		symbol,
		side,
		mode: snapshot.policy.mode,
		asOf: snapshot.asOf,
		settledAt,
		action: choice.action,
		execution,
		reasonCode: choice.reasonCode,
		stance: proposal.stance,
		rationale: choice.rationale ?? null,
		deltaR,
		actionR,
		counterfactualR,
		executionDeltaR,
		mfeR: tb?.mfeR ?? null,
		maeR: tb?.maeR ?? null,
		horizonBars: futureCandles.length,
		features: extractCandidateFeatures(snapshot, candidateId, rulePick),
		archived: false,
	};
}

export async function saveCounterfactualCase(
	db: Pick<Client, "execute">,
	record: CounterfactualCaseRecord,
	now = Date.now(),
): Promise<boolean> {
	const result = await db.execute({
		sql: `INSERT OR IGNORE INTO ai_portfolio_counterfactual_cases (
      id, environment, cycle_id, symbol, side, mode, as_of, settled_at,
      action, execution, reason_code, stance, rationale,
      delta_r, action_r, counterfactual_r, execution_delta_r,
      mfe_r, mae_r, horizon_bars, features, archived, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		args: [
			record.id,
			record.environment,
			record.cycleId,
			record.symbol,
			record.side,
			record.mode,
			record.asOf,
			record.settledAt,
			record.action,
			record.execution,
			record.reasonCode,
			record.stance,
			record.rationale,
			record.deltaR,
			record.actionR,
			record.counterfactualR,
			record.executionDeltaR,
			record.mfeR,
			record.maeR,
			record.horizonBars,
			JSON.stringify(record.features),
			record.archived ? 1 : 0,
			now,
		],
	});
	return result.rowsAffected === 1;
}

/**
 * Retrieve balanced positive/negative settled counterfactual cases strictly before `snapshot.asOf`.
 * Enforces anti-leakage (`settled_at < asOf`) and temporal overlap exclusion.
 */
export async function retrieveCounterfactualCases(
	db: Pick<Client, "execute">,
	snapshot: PortfolioSnapshot,
	options?: {
		perSide?: number;
		minAbsDeltaR?: number;
		overlapExcludeMs?: number;
		candidateRulePickId?: string;
	},
): Promise<CounterfactualReferenceItem[]> {
	if (snapshot.blocks.length > 0 || snapshot.candidates.length === 0) return [];
	const perSide = Math.max(1, Math.min(5, options?.perSide ?? 3));
	const minAbsDeltaR = Math.max(0, options?.minAbsDeltaR ?? 0.1);
	const overlapExcludeMs = Math.max(
		0,
		options?.overlapExcludeMs ?? 24 * 3600_000,
	);

	const rows = (
		await db.execute({
			sql: `SELECT id, symbol, side, as_of, settled_at, action, execution, reason_code, stance, rationale,
        delta_r, execution_delta_r, mfe_r, mae_r, features
        FROM ai_portfolio_counterfactual_cases
        WHERE environment = ? AND archived = 0 AND settled_at < ? AND ABS(delta_r) >= ?
        ORDER BY settled_at DESC LIMIT 200`,
			args: [snapshot.environment, snapshot.asOf, minAbsDeltaR],
		})
	).rows;

	if (rows.length === 0) return [];

	const candidateQueries = snapshot.candidates.map((c) => ({
		symbol: c.quote.symbol,
		side: c.quote.side,
		features: extractCandidateFeatures(
			snapshot,
			c.id,
			c.id === options?.candidateRulePickId,
		),
	}));

	const scored: CounterfactualReferenceItem[] = [];
	for (const row of rows) {
		const asOf = Number(row.as_of);
		const settledAt = Number(row.settled_at);
		if (settledAt >= snapshot.asOf) continue;
		if (
			overlapExcludeMs > 0 &&
			Math.abs(asOf - snapshot.asOf) <= overlapExcludeMs
		) {
			continue;
		}
		let features: CounterfactualFeatureMap = {};
		try {
			features = JSON.parse(
				String(row.features || "{}"),
			) as CounterfactualFeatureMap;
		} catch {
			features = {};
		}
		const symbol = String(row.symbol);
		const side = String(row.side) as "long" | "short";
		// Match against the best-aligned active candidate in the current snapshot.
		let bestSim = 0;
		for (const q of candidateQueries) {
			let sim = featureSimilarity(q.features, features);
			if (q.symbol === symbol && q.side === side) {
				sim = Math.min(1, round(sim + 0.05, 4));
			}
			if (sim > bestSim) bestSim = sim;
		}
		const deltaR = Number(row.delta_r);
		scored.push({
			id: String(row.id),
			symbol,
			side,
			action: String(row.action) as "select" | "wait" | "reject",
			execution: row.execution
				? (String(row.execution) as "ioc" | "gtx")
				: null,
			reasonCode: String(row.reason_code),
			stance: String(row.stance),
			rationale: row.rationale ? String(row.rationale) : null,
			deltaR: round(deltaR),
			executionDeltaR:
				row.execution_delta_r === null || row.execution_delta_r === undefined
					? null
					: round(Number(row.execution_delta_r)),
			mfeR:
				row.mfe_r === null || row.mfe_r === undefined
					? null
					: round(Number(row.mfe_r)),
			maeR:
				row.mae_r === null || row.mae_r === undefined
					? null
					: round(Number(row.mae_r)),
			similarity: bestSim,
			polarity: deltaR > 0 ? "positive" : "negative",
			context: features,
		});
	}

	scored.sort(
		(a, b) =>
			b.similarity - a.similarity ||
			Math.abs(b.deltaR) - Math.abs(a.deltaR) ||
			a.id.localeCompare(b.id),
	);

	const positive = scored
		.filter((c) => c.polarity === "positive")
		.slice(0, perSide);
	const negative = scored
		.filter((c) => c.polarity === "negative")
		.slice(0, perSide);
	return [...positive, ...negative];
}

/**
 * Diversity-preserving archival compression when one polarity exceeds `triggerCount`.
 * Retains `keepCount` cases spanning distinct (action, reasonCode, symbol, side) buckets
 * and highest |deltaR|, marking the rest as `archived = 1` (never hard-deleted).
 */
export async function archiveExcessCounterfactualCases(
	db: Pick<Client, "execute">,
	environment: string,
	options?: { triggerCount?: number; keepCount?: number },
): Promise<{ archivedPositive: number; archivedNegative: number }> {
	const triggerCount = Math.max(10, options?.triggerCount ?? 45);
	const keepCount = Math.max(
		5,
		Math.min(triggerCount - 1, options?.keepCount ?? 30),
	);

	const rows = (
		await db.execute({
			sql: `SELECT id, symbol, side, action, reason_code, delta_r, settled_at
        FROM ai_portfolio_counterfactual_cases
        WHERE environment = ? AND archived = 0`,
			args: [environment],
		})
	).rows;

	const compressSide = async (sideRows: typeof rows): Promise<number> => {
		if (sideRows.length < triggerCount) return 0;
		const sorted = [...sideRows].sort(
			(a, b) =>
				Math.abs(Number(b.delta_r)) - Math.abs(Number(a.delta_r)) ||
				Number(b.settled_at) - Number(a.settled_at),
		);
		const kept = new Set<string>();
		const seenBuckets = new Set<string>();
		// Pass 1: maximize diversity across (action, reason_code, symbol, side).
		for (const row of sorted) {
			if (kept.size >= keepCount) break;
			const bucket = `${row.action}|${row.reason_code}|${row.symbol}|${row.side}`;
			if (!seenBuckets.has(bucket)) {
				seenBuckets.add(bucket);
				kept.add(String(row.id));
			}
		}
		// Pass 2: fill remaining slots by highest |delta_r|.
		for (const row of sorted) {
			if (kept.size >= keepCount) break;
			kept.add(String(row.id));
		}
		const toArchive = sorted
			.map((r) => String(r.id))
			.filter((id) => !kept.has(id));
		for (const id of toArchive) {
			await db.execute({
				sql: "UPDATE ai_portfolio_counterfactual_cases SET archived = 1 WHERE id = ?",
				args: [id],
			});
		}
		return toArchive.length;
	};

	const positives = rows.filter((r) => Number(r.delta_r) > 0);
	const negatives = rows.filter((r) => Number(r.delta_r) < 0);
	return {
		archivedPositive: await compressSide(positives),
		archivedNegative: await compressSide(negatives),
	};
}

/**
 * Batch-settle eligible historical portfolio cycles into counterfactual attribution cases.
 * Idempotent: skips already-settled cycle/candidate pairs via `INSERT OR IGNORE`.
 */
export async function settlePendingCounterfactualCases(
	db: Client,
	options: {
		environment: string;
		now: number;
		horizonMs?: number;
		maxCycles?: number;
		loadFutureCandles: (
			symbol: string,
			afterMs: number,
			untilMs: number,
		) => Promise<CounterfactualCandle[]>;
	},
): Promise<{ cyclesProcessed: number; casesSaved: number }> {
	const horizonMs = options.horizonMs ?? 24 * 3600_000;
	const maxCycles = Math.max(1, options.maxCycles ?? 20);
	const cutoffAsOf = options.now - horizonMs;
	const minAsOf = options.now - Math.max(30 * 86_400_000, horizonMs * 3);

	const rows = (
		await db.execute({
			sql: `SELECT * FROM ai_portfolio_cycles
        WHERE environment = ? AND status IN ('shadow', 'reviewed', 'settled', 'partially_filled')
          AND proposal IS NOT NULL AND as_of <= ? AND as_of >= ?
          AND NOT EXISTS (
            SELECT 1 FROM ai_portfolio_counterfactual_cases cf
            WHERE cf.cycle_id = ai_portfolio_cycles.id
          )
        ORDER BY as_of ASC LIMIT ?`,
			args: [options.environment, cutoffAsOf, minAsOf, maxCycles],
		})
	).rows;

	if (rows.length === 0) return { cyclesProcessed: 0, casesSaved: 0 };

	const { readSnapshots } = await import("../database/portfolioArchive");
	const snapshots = await readSnapshots(db, rows);
	let cyclesProcessed = 0;
	let casesSaved = 0;

	for (let i = 0; i < rows.length; i++) {
		const row = rows[i];
		const snapshot = snapshots[i];
		if (
			!snapshot ||
			snapshot.blocks.length > 0 ||
			snapshot.candidates.length === 0
		) {
			continue;
		}
		let proposal: Proposal;
		try {
			proposal = JSON.parse(String(row.proposal)) as Proposal;
		} catch {
			continue;
		}
		const baselineWinner = (() => {
			try {
				const b = JSON.parse(String(row.baseline || "{}")) as Partial<Proposal>;
				return b.choices?.find((c) => c.action === "select")?.candidateId;
			} catch {
				return undefined;
			}
		})();

		cyclesProcessed++;
		for (const candidate of snapshot.candidates) {
			const future = await options.loadFutureCandles(
				candidate.quote.symbol,
				snapshot.asOf,
				snapshot.asOf + horizonMs,
			);
			const closedFuture = future.filter(
				(bar) =>
					bar.timestampMs > snapshot.asOf && bar.timestampMs <= options.now,
			);
			if (closedFuture.length === 0) continue;
			const record = evaluateCounterfactualChoice({
				snapshot,
				proposal,
				candidateId: candidate.id,
				rulePick: candidate.id === baselineWinner,
				futureCandles: closedFuture,
			});
			if (record && (await saveCounterfactualCase(db, record, options.now))) {
				casesSaved++;
				// 当经验自进化模式非 off 时，把已结算的反事实事实自动追加写入不可变账本（绝不干扰结算主链路）
				try {
					if ((await getExperienceModeFromDb(db)) !== "off") {
						await appendExperienceLedger(db, {
							environment: options.environment,
							taskId: record.cycleId,
							symbol: record.symbol,
							strategy: "portfolio_ai",
							action: record.execution ? `${record.action}_${record.execution}` : record.action,
							hypothesis: record.rationale || `${record.action} (${record.reasonCode})`,
							outcome: `反事实结算 deltaR=${record.deltaR.toFixed(2)}R` +
								(record.executionDeltaR !== null ? `, execDeltaR=${record.executionDeltaR.toFixed(2)}R` : ""),
							deltaR: record.deltaR,
							runRef: record.id,
							now: options.now,
						});
					}
				} catch {}
			}
		}
	}

	if (casesSaved > 0) {
		await archiveExcessCounterfactualCases(db, options.environment);
	}
	return { cyclesProcessed, casesSaved };
}

export interface CounterfactualCaseSummary {
	environment: string;
	activeCount: number;
	archivedCount: number;
	positiveCount: number;
	negativeCount: number;
	avgDeltaR: number | null;
	recent: Array<{
		id: string;
		symbol: string;
		side: string;
		action: string;
		execution: string | null;
		reasonCode: string;
		deltaR: number;
		executionDeltaR: number | null;
		mfeR: number | null;
		maeR: number | null;
		settledAt: number;
		archived: boolean;
	}>;
}

export async function summarizeCounterfactualCases(
	db: Pick<Client, "execute">,
	environment: string,
	limit = 20,
): Promise<CounterfactualCaseSummary> {
	const agg = (
		await db.execute({
			sql: `SELECT
        SUM(CASE WHEN archived = 0 THEN 1 ELSE 0 END) AS active_count,
        SUM(CASE WHEN archived = 1 THEN 1 ELSE 0 END) AS archived_count,
        SUM(CASE WHEN archived = 0 AND delta_r > 0 THEN 1 ELSE 0 END) AS positive_count,
        SUM(CASE WHEN archived = 0 AND delta_r < 0 THEN 1 ELSE 0 END) AS negative_count,
        AVG(CASE WHEN archived = 0 THEN delta_r END) AS avg_delta_r
        FROM ai_portfolio_counterfactual_cases
        WHERE environment = ?`,
			args: [environment],
		})
	).rows[0];

	const recentRows = (
		await db.execute({
			sql: `SELECT id, symbol, side, action, execution, reason_code, delta_r,
        execution_delta_r, mfe_r, mae_r, settled_at, archived
        FROM ai_portfolio_counterfactual_cases
        WHERE environment = ?
        ORDER BY settled_at DESC LIMIT ?`,
			args: [environment, Math.max(1, Math.min(50, limit))],
		})
	).rows;

	const avgRaw = agg?.avg_delta_r;
	return {
		environment,
		activeCount: Number(agg?.active_count ?? 0),
		archivedCount: Number(agg?.archived_count ?? 0),
		positiveCount: Number(agg?.positive_count ?? 0),
		negativeCount: Number(agg?.negative_count ?? 0),
		avgDeltaR:
			avgRaw === null || avgRaw === undefined || !Number.isFinite(Number(avgRaw))
				? null
				: round(Number(avgRaw)),
		recent: recentRows.map((row) => ({
			id: String(row.id),
			symbol: String(row.symbol),
			side: String(row.side),
			action: String(row.action),
			execution: row.execution ? String(row.execution) : null,
			reasonCode: String(row.reason_code),
			deltaR: round(Number(row.delta_r)),
			executionDeltaR:
				row.execution_delta_r === null || row.execution_delta_r === undefined
					? null
					: round(Number(row.execution_delta_r)),
			mfeR:
				row.mfe_r === null || row.mfe_r === undefined
					? null
					: round(Number(row.mfe_r)),
			maeR:
				row.mae_r === null || row.mae_r === undefined
					? null
					: round(Number(row.mae_r)),
			settledAt: Number(row.settled_at),
			archived: Number(row.archived) === 1,
		})),
	};
}

export interface ReviewCounterfactualRecord {
	id: string;
	environment: string;
	cycleId: string;
	positionUid: string;
	symbol: string;
	side: "long" | "short";
	action: "tighten_stop" | "reduce" | "close" | "add";
	detail: string | null;
	unrealizedR: number;
	actionR: number;
	counterfactualR: number;
	deltaR: number;
	asOf: number;
	settledAt: number;
	horizonBars: number;
}

/**
 * Compute deterministic net-R delta for a settled mid-trade position management action
 * (`tighten_stop` / `reduce` / `close` / `add`) against a counterfactual "do nothing (hold)" baseline
 * using closed post-decision 1H candles.
 */
export function evaluateReviewCounterfactual(params: {
	environment: string;
	cycleId: string;
	asOf: number;
	holding: PortfolioSnapshot["holdings"][number];
	review: Proposal["reviews"][number];
	receipt: Record<string, unknown>;
	costBps: number;
	futureCandles: CounterfactualCandle[];
}): ReviewCounterfactualRecord | null {
	const {
		environment,
		cycleId,
		asOf,
		holding,
		review,
		receipt,
		costBps,
		futureCandles,
	} = params;
	if (
		futureCandles.length === 0 ||
		!["tighten_stop", "reduce", "close", "add"].includes(review.action)
	) {
		return null;
	}
	const sign = holding.side === "long" ? 1 : -1;
	const thesisRisk =
		holding.thesis && Number.isFinite(holding.thesis.invalidAt)
			? sign * (holding.entry - holding.thesis.invalidAt)
			: 0;
	const stopRisk =
		typeof holding.stop === "number" && Number.isFinite(holding.stop)
			? sign * (holding.entry - holding.stop)
			: 0;
	const initialRiskDist = thesisRisk > 0 ? thesisRisk : stopRisk;
	if (!(initialRiskDist > 0) || !(holding.entry > 0) || !(holding.mark > 0)) {
		return null;
	}
	const unrealizedR =
		typeof holding.profitControls?.unrealizedR === "number"
			? holding.profitControls.unrealizedR
			: round((sign * (holding.mark - holding.entry)) / initialRiskDist, 2);
	const oldStop =
		Number(receipt.oldStop) > 0
			? Number(receipt.oldStop)
			: Number(holding.stop ?? holding.thesis?.invalidAt ?? 0);
	if (!(oldStop > 0)) return null;
	const tp =
		typeof holding.takeProfit === "number" && holding.takeProfit > 0
			? holding.takeProfit
			: holding.side === "long"
				? holding.entry + initialRiskDist * 3
				: Math.max(holding.entry - initialRiskDist * 3, holding.entry * 0.1);

	const simHoldFromMark = (stopPrice: number, entryAnchor = holding.entry) => {
		const isLong = holding.side === "long";
		let exitPrice = futureCandles[futureCandles.length - 1].close;
		for (const bar of futureCandles) {
			const hitStop = isLong ? bar.low <= stopPrice : bar.high >= stopPrice;
			const hitTp = isLong ? bar.high >= tp : bar.low <= tp;
			if (hitStop && hitTp) {
				exitPrice = stopPrice;
				break;
			}
			if (hitStop) {
				exitPrice = stopPrice;
				break;
			}
			if (hitTp) {
				exitPrice = tp;
				break;
			}
		}
		return round(
			(sign * (exitPrice - entryAnchor)) / initialRiskDist -
				((costBps / 10000) * entryAnchor) / initialRiskDist,
			4,
		);
	};

	const counterfactualR = simHoldFromMark(oldStop, holding.entry);
	let actionR = counterfactualR;
	let detail: string | null = null;
	const singleSideCostR = ((costBps / 20000) * holding.mark) / initialRiskDist;

	if (review.action === "tighten_stop") {
		const newStop = Number(receipt.newStop ?? receipt.stopPrice ?? 0);
		if (!(newStop > 0)) return null;
		actionR = simHoldFromMark(newStop, holding.entry);
		detail = String(review.stopTier ?? receipt.tier ?? "tighten");
	} else if (review.action === "close") {
		actionR = round(unrealizedR - singleSideCostR, 4);
		detail = "full_close";
	} else if (review.action === "reduce") {
		const pct = review.reduction === "half" ? 0.5 : 0.25;
		const closedPartR = unrealizedR - singleSideCostR;
		actionR = round(pct * closedPartR + (1 - pct) * counterfactualR, 4);
		detail = String(review.reduction ?? "quarter");
	} else if (review.action === "add") {
		const addScale = review.addScale === "half" ? 0.5 : 0.25;
		const newStop = Number(receipt.stopPrice ?? receipt.newStop ?? oldStop);
		const addFillPrice = Number(receipt.price ?? holding.mark);
		const origUnderNewStop = simHoldFromMark(newStop, holding.entry);
		const addedUnderNewStop = simHoldFromMark(newStop, addFillPrice);
		actionR = round(origUnderNewStop + addScale * addedUnderNewStop, 4);
		detail = String(review.addScale ?? "quarter");
	}

	const deltaR = round(actionR - counterfactualR, 4);
	const settledAt = futureCandles[futureCandles.length - 1].timestampMs;
	return {
		id: `${cycleId}:${holding.uid}:${review.action}`,
		environment,
		cycleId,
		positionUid: holding.uid,
		symbol: holding.symbol,
		side: holding.side,
		action: review.action as ReviewCounterfactualRecord["action"],
		detail,
		unrealizedR,
		actionR,
		counterfactualR,
		deltaR,
		asOf,
		settledAt,
		horizonBars: futureCandles.length,
	};
}

export async function saveReviewCounterfactual(
	db: Pick<Client, "execute">,
	record: ReviewCounterfactualRecord,
	now = Date.now(),
): Promise<boolean> {
	const result = await db.execute({
		sql: `INSERT OR IGNORE INTO ai_portfolio_review_counterfactuals (
      id, environment, cycle_id, position_uid, symbol, side, action, detail,
      unrealized_r, action_r, counterfactual_r, delta_r, as_of, settled_at, horizon_bars, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		args: [
			record.id,
			record.environment,
			record.cycleId,
			record.positionUid,
			record.symbol,
			record.side,
			record.action,
			record.detail,
			record.unrealizedR,
			record.actionR,
			record.counterfactualR,
			record.deltaR,
			record.asOf,
			record.settledAt,
			record.horizonBars,
			now,
		],
	});
	return result.rowsAffected === 1;
}

/**
 * Batch-settle matured mid-trade review actions (`tighten_stop`, `reduce`, `close`, `add`)
 * into `ai_portfolio_review_counterfactuals`. Idempotent via `INSERT OR IGNORE`.
 */
export async function settlePendingReviewCounterfactuals(
	db: Client,
	options: {
		environment: string;
		now: number;
		horizonMs?: number;
		maxCycles?: number;
		loadFutureCandles: (
			symbol: string,
			afterMs: number,
			untilMs: number,
		) => Promise<CounterfactualCandle[]>;
	},
): Promise<{ cyclesProcessed: number; casesSaved: number }> {
	const horizonMs = options.horizonMs ?? 24 * 3600_000;
	const maxCycles = Math.max(1, options.maxCycles ?? 20);
	const cutoffAsOf = options.now - horizonMs;
	const minAsOf = options.now - Math.max(30 * 86_400_000, horizonMs * 3);

	const rows = (
		await db.execute({
			sql: `SELECT c.* FROM ai_portfolio_cycles c
        WHERE c.environment = ? AND c.status IN ('reviewed', 'settled')
          AND c.proposal IS NOT NULL AND c.as_of <= ? AND c.as_of >= ?
          AND EXISTS (
            SELECT 1 FROM ai_portfolio_actions a
            WHERE a.cycle_id = c.id
              AND a.action IN ('tighten_stop', 'reduce', 'close', 'add')
              AND a.status = 'settled'
          )
          AND NOT EXISTS (
            SELECT 1 FROM ai_portfolio_review_counterfactuals r
            WHERE r.cycle_id = c.id
          )
        ORDER BY c.as_of ASC LIMIT ?`,
			args: [options.environment, cutoffAsOf, minAsOf, maxCycles],
		})
	).rows;

	if (rows.length === 0) return { cyclesProcessed: 0, casesSaved: 0 };

	const { readSnapshots } = await import("../database/portfolioArchive");
	const snapshots = await readSnapshots(db, rows);
	let cyclesProcessed = 0;
	let casesSaved = 0;

	for (let i = 0; i < rows.length; i++) {
		const row = rows[i];
		const snapshot = snapshots[i];
		if (!snapshot) continue;
		let proposal: Proposal;
		try {
			proposal = JSON.parse(String(row.proposal)) as Proposal;
		} catch {
			continue;
		}
		const settledActs = (
			await db.execute({
				sql: `SELECT target, action, receipt FROM ai_portfolio_actions
          WHERE cycle_id = ? AND action IN ('tighten_stop', 'reduce', 'close', 'add') AND status = 'settled'`,
				args: [String(row.id)],
			})
		).rows;
		if (!settledActs.length) continue;
		cyclesProcessed++;

		for (const act of settledActs) {
			const uid = String(act.target || "").replace(/^position:/, "");
			const holding = snapshot.holdings.find((h) => h.uid === uid);
			const review = proposal.reviews.find((r) => r.positionUid === uid);
			if (!holding || !review) continue;
			let receipt: Record<string, unknown> = {};
			try {
				receipt = JSON.parse(String(act.receipt || "{}")) || {};
			} catch {}
			const future = await options.loadFutureCandles(
				holding.symbol,
				snapshot.asOf,
				snapshot.asOf + horizonMs,
			);
			const closedFuture = future.filter(
				(bar) =>
					bar.timestampMs > snapshot.asOf && bar.timestampMs <= options.now,
			);
			if (!closedFuture.length) continue;
			const rec = evaluateReviewCounterfactual({
				environment: options.environment,
				cycleId: String(row.id),
				asOf: snapshot.asOf,
				holding,
				review,
				receipt,
				costBps: snapshot.policy.costBps,
				futureCandles: closedFuture,
			});
			if (rec && (await saveReviewCounterfactual(db, rec, options.now))) {
				casesSaved++;
			}
		}
	}
	return { cyclesProcessed, casesSaved };
}
