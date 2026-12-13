import { createClient } from "../../database/runtimeClient";
import {createHash, randomUUID} from 'node:crypto';
import { loadForwardOutcomeHistory } from '../../services/forwardOutcomeHistory';
import { freezeForwardOutcome, settleForwardOutcome, type ForwardOutcomeProtocol } from './forwardOutcomeProtocol';
import { createLogger } from "../../utils/loggerUtils";
import { ensureStrategySpecAttribution } from "../../utils/strategySpecAttribution";
import type { ForwardEvaluation } from "../signals/forwardEvaluator";
import type { SignalCandidate } from "../types";
import { buildForwardOutcomeReportAsync, type ForwardReportRow } from './forwardOutcomeReport';
import { ensureForwardCaptureLedger, readForwardCaptureCoverage, forwardCaptureScope } from './forwardCaptureLedger';
import { captureForwardCostModel, forwardCostIdentity } from './forwardCostModel';
import { scheduleForwardBookCapture } from './forwardBookCapture';

/**
 * 前瞻评估持久化
 *
 * 到达前瞻层的 pass/wait/block 使用同一采样规则；聚合器更早拒绝的候选不属于该总体。
 * 同一去重单元保留首次观察，不覆盖冻结输入或已结算结果。
 */

const logger = createLogger({
	name: "forward-eval-persistence",
	level: "info",
});

const dbClient = createClient({
	url: process.env.DATABASE_URL || "file:./.voltagent/trading.db",
});

let ensured = false;
let ensureTablePromise: Promise<void> | null = null;

type ForwardEvaluationRow = {
	forward_protocol?: unknown;
	outcome_evidence?: unknown;
	id?: unknown;
	forward_dedupe_key?: unknown;
	symbol?: unknown;
	timestamp?: unknown;
	score?: unknown;
	grade?: unknown;
	decision?: unknown;
	regime?: unknown;
	win_probability?: unknown;
	risk_reward?: unknown;
	uncertainty?: unknown;
	candidate?: unknown;
	evaluation?: unknown;
	created_at?: unknown;
	outcome_status?: unknown;
	outcome_price?: unknown;
	outcome_return_pct?: unknown;
	outcome_mfe_pct?: unknown;
	outcome_mae_pct?: unknown;
	outcome_success?: unknown;
	outcome_checked_at?: unknown;
};

type ForwardCandidateSnapshot = SignalCandidate & {
	score: number;
	grade: string;
	metadata: Record<string, unknown>;
};

export interface RecentForwardEvaluation {
	protocol?: ForwardOutcomeProtocol;
	id: string;
	symbol: string;
	timestamp: number;
	score: number;
	grade: string;
	decision: string;
	candidate: ForwardCandidateSnapshot;
	evaluation: ForwardEvaluation;
	createdAt: string;
	outcome?: ForwardEvaluationOutcome;
}

export interface ForwardEvaluationOutcome {
	evidence?: Record<string, unknown>;
	status: string;
	price?: number;
	returnPct?: number;
	mfePct?: number;
	maePct?: number;
	success?: boolean;
	checkedAt?: number;
}

export interface ForwardCalibrationBucket {
	key: string;
	total: number;
	success: number;
	coverage: {success:number;returnPct:number;mfePct:number;maePct:number;predictedWinProbability:number};
	successRate: number | null;
	avgReturnPct: number | null;
	avgMfePct: number | null;
	avgMaePct: number | null;
	avgPredictedWinProbability: number | null;
}

export interface ForwardCalibrationSummary {
	protocolScope: 'legacy_unverified';
	total: number;
	success: number;
	coverage: {success:number;returnPct:number;mfePct:number;maePct:number;predictedWinProbability:number};
	successRate: number | null;
	avgReturnPct: number | null;
	avgMfePct: number | null;
	avgMaePct: number | null;
	byDecision: ForwardCalibrationBucket[];
	byRegime: ForwardCalibrationBucket[];
	recommendation: ForwardCalibrationRecommendation;
}

export interface ForwardSymbolRegimeBucket extends ForwardCalibrationBucket {
	symbol: string;
	regime: string;
	confidence: "low" | "medium" | "high";
	recommendation: ForwardCalibrationRecommendation;
}

export interface ForwardSymbolRegimeValidation {
	protocolScope: 'legacy_unverified';
	total: number;
	buckets: ForwardSymbolRegimeBucket[];
}

export interface ForwardCalibrationRecommendation {
	sampleSize: number;
	confidence: "low" | "medium" | "high";
	suggestedMinWinProbability?: number;
	suggestedMinRiskReward?: number;
	suggestedMaxUncertainty?: number;
	notes: string[];
}

export interface ResolveForwardOutcomesResult {
	checked: number;
	resolved: number;
	skipped: number;
	errors: number;
}

function parseRecordJson(value: unknown): Record<string, unknown> {
	try {
		const parsed = JSON.parse(String(value || "{}"));
		return parsed && typeof parsed === "object"
			? (parsed as Record<string, unknown>)
			: {};
	} catch {
		return {};
	}
}

function asNumber(value: unknown, fallback = 0): number {
	const n = Number(value);
	return Number.isFinite(n) ? n : fallback;
}

function outcomeFromRow(
	row: ForwardEvaluationRow,
): ForwardEvaluationOutcome | undefined {
	const status = String(row.outcome_status || "");
	if (!status) return undefined;
	return {
		status,
		evidence: row.outcome_evidence ? parseRecordJson(row.outcome_evidence) : undefined,
		price:
			row.outcome_price === null || row.outcome_price === undefined
				? undefined
				: asNumber(row.outcome_price),
		returnPct:
			row.outcome_return_pct === null || row.outcome_return_pct === undefined
				? undefined
				: asNumber(row.outcome_return_pct),
		mfePct:
			row.outcome_mfe_pct === null || row.outcome_mfe_pct === undefined
				? undefined
				: asNumber(row.outcome_mfe_pct),
		maePct:
			row.outcome_mae_pct === null || row.outcome_mae_pct === undefined
				? undefined
				: asNumber(row.outcome_mae_pct),
		success:
			row.outcome_success === null || row.outcome_success === undefined
				? undefined
				: Number(row.outcome_success) === 1,
		checkedAt:
			row.outcome_checked_at === null || row.outcome_checked_at === undefined
				? undefined
				: asNumber(row.outcome_checked_at),
	};
}

async function addColumnIfMissing(
	existing: Set<string>,
	name: string,
	definition: string,
): Promise<void> {
	const expectedType = definition.split(' ')[0];
	const expectedDefault = definition.includes(' DEFAULT ') ? definition.split(' DEFAULT ')[1] : null;
	const definitionMatches = async () => {
		const refreshed = await dbClient.execute('PRAGMA table_info(scanner_forward_evaluations)');
		const column = refreshed.rows.find(row => row.name === name);
		return column && column.type === expectedType && column.dflt_value === expectedDefault && Number(column.notnull) === 0 && Number(column.pk) === 0;
	};
	if (existing.has(name)) {
		// The new evidence contract must also survive process restart. Legacy outcome columns retain their old defaults.
		if ((name === 'forward_protocol' || name === 'outcome_evidence') && !await definitionMatches())
			throw new Error(`forward_schema_incompatible:${name}`);
		return;
	}
	try {
		await dbClient.execute(`ALTER TABLE scanner_forward_evaluations ADD COLUMN ${name} ${definition}`);
	} catch (error) {
		// Another process may have migrated after our table_info snapshot. Do not hide unrelated failures.
		if (!String((error as Error)?.message || error).toLowerCase().includes(`duplicate column name: ${name}`)) throw error;
		if (!await definitionMatches()) throw error;
	}
	existing.add(name);
}

async function ensureTable(): Promise<void> {
	if (ensured) return;
	if (ensureTablePromise) return ensureTablePromise;
	ensureTablePromise = (async () => {
		await dbClient.execute(`
    CREATE TABLE IF NOT EXISTS scanner_forward_evaluations (
      id TEXT PRIMARY KEY,
      symbol TEXT NOT NULL,
      timestamp INTEGER NOT NULL,
      score REAL NOT NULL,
      grade TEXT NOT NULL,
      decision TEXT NOT NULL,
      regime TEXT,
      win_probability REAL,
      risk_reward REAL,
      uncertainty REAL,
      candidate TEXT NOT NULL,
      evaluation TEXT NOT NULL,
      created_at TEXT NOT NULL,
      outcome_status TEXT DEFAULT 'pending',
      outcome_price REAL,
      outcome_return_pct REAL,
      outcome_mfe_pct REAL,
      outcome_mae_pct REAL,
      outcome_success INTEGER,
      outcome_checked_at INTEGER,
      forward_dedupe_key TEXT
    )
  `);
		const columns = await dbClient.execute(
			"PRAGMA table_info(scanner_forward_evaluations)",
		);
		const existing = new Set(
			columns.rows.map((row) => String((row as { name?: unknown }).name)),
		);
		await addColumnIfMissing(
			existing,
			"outcome_status",
			"TEXT DEFAULT 'pending'",
		);
		await addColumnIfMissing(existing, "outcome_price", "REAL");
		await addColumnIfMissing(existing, "outcome_return_pct", "REAL");
		await addColumnIfMissing(existing, "outcome_mfe_pct", "REAL");
		await addColumnIfMissing(existing, "outcome_mae_pct", "REAL");
		await addColumnIfMissing(existing, "outcome_success", "INTEGER");
		await addColumnIfMissing(existing, "outcome_checked_at", "INTEGER");
		await addColumnIfMissing(existing, "forward_dedupe_key", "TEXT");
		await addColumnIfMissing(existing, "forward_protocol", "TEXT");
		await addColumnIfMissing(existing, "outcome_evidence", "TEXT");
		await ensureStrategySpecAttribution(dbClient, [
			"scanner_forward_evaluations",
		]);
		await dbClient.execute(
			"CREATE INDEX IF NOT EXISTS idx_scanner_forward_eval_symbol ON scanner_forward_evaluations(symbol)",
		);
		await dbClient.execute(
			"CREATE INDEX IF NOT EXISTS idx_scanner_forward_eval_timestamp ON scanner_forward_evaluations(timestamp DESC)",
		);
		await dbClient.execute(
			"CREATE INDEX IF NOT EXISTS idx_scanner_forward_eval_created_at ON scanner_forward_evaluations(created_at DESC)",
		);
		await dbClient.execute(
			"CREATE INDEX IF NOT EXISTS idx_scanner_forward_eval_decision ON scanner_forward_evaluations(decision)",
		);
		await dbClient.execute(
			"CREATE INDEX IF NOT EXISTS idx_scanner_forward_eval_outcome ON scanner_forward_evaluations(outcome_status, timestamp)",
		);
		await dbClient.execute(
			"CREATE INDEX IF NOT EXISTS idx_scanner_forward_eval_checked ON scanner_forward_evaluations(outcome_status, outcome_checked_at DESC)",
		);
		await dbClient.execute(
			"CREATE INDEX IF NOT EXISTS idx_scanner_forward_eval_legacy_summary ON scanner_forward_evaluations(outcome_status, forward_protocol, outcome_checked_at DESC, symbol, decision, regime, win_probability, outcome_success, outcome_return_pct, outcome_mfe_pct, outcome_mae_pct)",
		);
		await dbClient.execute(
			"CREATE INDEX IF NOT EXISTS idx_scanner_forward_eval_dedupe ON scanner_forward_evaluations(forward_dedupe_key, timestamp DESC)",
		);
		await ensureForwardCaptureLedger(dbClient);
		ensured = true;
	})().catch((error) => {
		ensureTablePromise = null;
		ensured = false;
		throw error;
	});
	return ensureTablePromise;
}

function buildForwardDedupeKey(event: {
	candidate: SignalCandidate;
	evaluation: ForwardEvaluation;
}): string {
	const filters =
		event.candidate.filterResults
			.map((item) => String(item.filterId || ""))
			.filter(Boolean)
			.sort()
			.join("+") || "none";
	const direction = event.evaluation.direction || "unknown";
	const regime = event.evaluation.regime || "unknown";
	const decision = event.evaluation.decision || "unknown";
	const candleSlot = Math.floor(
		Number(event.candidate.timestamp || Date.now()) / 60_000,
	);
	return [
		"capture5",
		String(event.candidate.symbol || "unknown").toUpperCase(),
		direction,
		filters.replace(/[^a-z0-9_+.-]/gi, "_"),
		regime,
		decision,
		candleSlot,
    createHash('sha256').update(JSON.stringify([event.evaluation.horizonMinutes,event.evaluation.thresholds.minWinProbability,
      event.evaluation.thresholds.minRiskReward,event.evaluation.thresholds.maxUncertainty,
      event.evaluation.executionPolicy??null,event.evaluation.originalDecision??null,
      event.candidate.marketData.priceSource?.exchange ?? null,
      event.candidate.marketData.priceSource?.environment ?? null,
      event.candidate.marketData.priceSource?.market ?? null,
      forwardCostIdentity(event.evaluation.simulatedCostModel)])).digest('hex'),
	].join("|");
}

export async function saveForwardEvaluation(event: {
	candidate: SignalCandidate;
	evaluation: ForwardEvaluation;
	score: number;
	grade: string;
}): Promise<{status:'inserted'|'duplicate'|'failed';id?:string}> {
	let attemptId: string | undefined;
	try {
		event = structuredClone(event);
		event.evaluation.simulatedCostModel = captureForwardCostModel(process.env.SCANNER_FORWARD_COST_MODEL_JSON, Date.now());
		await ensureTable();
		const dedupeKey = buildForwardDedupeKey(event);
		const id = `fe_${Buffer.from(dedupeKey).toString("base64url")}`;
		attemptId = randomUUID();
		const scope = forwardCaptureScope(event.candidate.marketData.priceSource, event.evaluation.horizonMinutes);
		await dbClient.execute({ sql: `INSERT INTO scanner_forward_capture_attempts
			(id,timestamp,symbol,grade,observation_id,dedupe_key,status,registered_at,price_source,horizon_minutes) VALUES (?,?,?,?,?,?,'registered',?,?,?)`,
			args: [attemptId, event.candidate.timestamp, event.candidate.symbol, event.grade, id, dedupeKey, Date.now(), scope.priceSource, scope.horizonMinutes] });
		let protocol: ForwardOutcomeProtocol | undefined;
		let invalidReason: string | undefined;
		try {
			if (!event.candidate.marketData.priceSource) throw new Error('missing_price_source');
			protocol = freezeForwardOutcome({ symbol: event.candidate.symbol, source: event.candidate.marketData.priceSource,
				observedAt: event.candidate.timestamp, entryPrice: event.candidate.marketData.price,
				direction: event.evaluation.direction!, horizonMinutes: event.evaluation.horizonMinutes });
		} catch (error) { invalidReason = error instanceof Error ? error.message : 'invalid_protocol'; }
		const inserted=await dbClient.execute({
			sql: `INSERT INTO scanner_forward_evaluations
            (id, symbol, timestamp, score, grade, decision, regime, win_probability, risk_reward, uncertainty, candidate, evaluation, created_at, outcome_status, forward_dedupe_key, forward_protocol, outcome_evidence)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(id) DO NOTHING`,
			args: [
				id,
				event.candidate.symbol,
				Number(event.candidate.timestamp || Date.now()),
				Number(event.score || 0),
				String(event.grade || "C"),
				event.evaluation.decision,
				event.evaluation.regime,
				Number(event.evaluation.winProbability || 0),
				Number(event.evaluation.riskReward || 0),
				Number(event.evaluation.uncertainty || 0),
				JSON.stringify(event.candidate),
				JSON.stringify({...event.evaluation,observationSampling:{version:3,policy:'first_per_dedupe_unit',
          population:'candidates_reaching_forward_layer',unit:'symbol_direction_filters_regime_decision_minute_horizon_thresholds_policy_price_source_cost_model'}}),
				new Date().toISOString(),
				protocol ? 'pending' : 'unverified',
				dedupeKey,
				protocol ? JSON.stringify(protocol) : null,
				invalidReason ? JSON.stringify({ status: 'unverified', reason: invalidReason, protocolVersion: 1 }) : null,
			],
		});
    const status = inserted.rowsAffected ? 'inserted' : 'duplicate';
    if (status === 'inserted' && protocol) scheduleForwardBookCapture(id, protocol);
    try {
      await dbClient.execute({ sql: "UPDATE scanner_forward_capture_attempts SET status=?,finished_at=? WHERE id=? AND status='registered'",
        args: [status, Date.now(), attemptId] });
    } catch (error) { logger.warn(`前瞻观察已保存，采集登记完成状态未写入: ${String(error)}`); }
    return {status,id};
	} catch (error) {
		if (attemptId) {
			try { await dbClient.execute({ sql: "UPDATE scanner_forward_capture_attempts SET status='failed',finished_at=?,reason='observation_write_failed' WHERE id=? AND status='registered'",
				args: [Date.now(), attemptId] }); } catch { /* The durable registration remains unfinished if the database is unavailable. */ }
		}
		logger.warn(`保存前瞻评估记录失败: ${String(error)}`);
    return {status:'failed'};
	}
}

export async function getRecentForwardEvaluations(
	limit = 20,
): Promise<RecentForwardEvaluation[]> {
	await ensureTable();
	const safeLimit = Math.max(1, Math.min(100, Number(limit) || 20));
	const result = await dbClient.execute({
		sql: "SELECT * FROM scanner_forward_evaluations ORDER BY timestamp DESC LIMIT ?",
		args: [safeLimit],
	});
	return result.rows.map((rawRow) => {
		const row = rawRow as ForwardEvaluationRow;
		const candidate = parseRecordJson(
			row.candidate,
		) as Partial<SignalCandidate> & {
			metadata?: Record<string, unknown>;
		};
		const evaluation = parseRecordJson(
			row.evaluation,
		) as unknown as ForwardEvaluation;
		// Legacy JSON can be incomplete; recover only values explicitly stored in the row.
		for (const [key, value] of Object.entries({decision: row.decision, regime: row.regime,
			winProbability: row.win_probability, riskReward: row.risk_reward, uncertainty: row.uncertainty})) {
			const fields = evaluation as unknown as Record<string, unknown>;
			if (fields[key] == null && value != null) fields[key] = value;
		}
		const score = asNumber(row.score);
		const grade = String(row.grade || "C");
		const outcome = outcomeFromRow(row);
		return {
			id: String(row.id || ""),
			symbol: String(row.symbol || candidate.symbol || ""),
			timestamp: asNumber(row.timestamp),
			score,
			grade,
			decision: String(row.decision || evaluation.decision || ""),
			candidate: {
				...candidate,
				symbol: String(row.symbol || candidate.symbol || ""),
				timestamp: asNumber(row.timestamp),
				score,
				grade,
				metadata: {
					...(candidate.metadata || {}),
					_forwardEvaluation: evaluation,
					_forwardOutcome: outcome,
				},
			} as ForwardCandidateSnapshot,
			evaluation,
			createdAt: String(row.created_at || ""),
			protocol: row.forward_protocol ? parseRecordJson(row.forward_protocol) as unknown as ForwardOutcomeProtocol : undefined,
			outcome,
		};
	});
}

const BINANCE_FORWARD_CLOSE_GRACE_MS = 60_000;

export async function resolveForwardEvaluationOutcomes(
  limit = 30,
): Promise<ResolveForwardOutcomesResult> {
  await ensureTable();
  const safeLimit = Math.max(1, Math.min(100, Math.floor(Number(limit) || 30)));
  const now = Date.now();
  const result = await dbClient.execute({
    sql: `SELECT * FROM scanner_forward_evaluations
      WHERE (outcome_status IS NULL OR outcome_status = 'pending')
        AND (outcome_checked_at IS NULL OR outcome_checked_at <= ?)
      ORDER BY COALESCE(outcome_checked_at, 0), timestamp ASC LIMIT 1000`,
    args: [now - 60_000],
  });
  const stats: ResolveForwardOutcomesResult = { checked: 0, resolved: 0, skipped: 0, errors: 0 };
  for (const rawRow of result.rows) {
    if (stats.checked >= safeLimit) break;
    const row = rawRow as ForwardEvaluationRow;
    const protocol = row.forward_protocol ? parseRecordJson(row.forward_protocol) as unknown as ForwardOutcomeProtocol : undefined;
    const preflight = protocol ? settleForwardOutcome(protocol, { source: protocol.source, symbol: protocol.symbol, candles: [], now }) : undefined;
    if (preflight?.status === 'pending' && (
      preflight.reason === 'not_due' ||
      (protocol?.source.exchange === 'binance' && now - protocol.targetAt < BINANCE_FORWARD_CLOSE_GRACE_MS)
    )) continue;
    stats.checked++;
    let evidence: Record<string, unknown>;
    let status = 'pending';
    let price: number | null = null, ret: number | null = null, mfe: number | null = null, mae: number | null = null, success: number | null = null;
    try {
      if (!protocol) {
        status = 'unverified';
        evidence = { status, reason: 'legacy_protocol_unverified' };
      } else {
        // Validate the frozen envelope before issuing any network request.
        if (preflight?.status === 'invalid') {
          status = 'invalid'; evidence = { ...preflight };
        } else {
          const candles = await loadForwardOutcomeHistory(protocol);
          const outcome = settleForwardOutcome(protocol, { source: protocol.source, symbol: protocol.symbol, candles, now: Date.now() });
          evidence = { protocolVersion: 1, ...outcome, source: protocol.source, symbol: protocol.symbol, candles };
          status = outcome.status;
          if (outcome.status === 'resolved') {
            price = outcome.outcomePrice; ret = outcome.directionReturnPct;
            mfe = outcome.mfePct; mae = outcome.maePct; success = ret > 0 ? 1 : 0;
          }
        }
      }
    } catch (error) {
      const reason = error instanceof Error ? error.message : 'history_read_failed';
      evidence = { status: 'pending', reason, protocolVersion: 1 };
      stats.errors++;
    }
    const updated = await dbClient.execute({
      sql: `UPDATE scanner_forward_evaluations SET outcome_status=?, outcome_price=?, outcome_return_pct=?,
        outcome_mfe_pct=?, outcome_mae_pct=?, outcome_success=?, outcome_checked_at=?, outcome_evidence=?
        WHERE id=? AND (outcome_status IS NULL OR outcome_status='pending')
        AND outcome_checked_at IS ?`,
      args: [status, price, ret, mfe, mae, success, now, JSON.stringify(evidence), String(row.id || ''),
        row.outcome_checked_at === null || row.outcome_checked_at === undefined ? null : Number(row.outcome_checked_at)],
    });
    if (updated.rowsAffected && status === 'resolved') stats.resolved++;
    else stats.skipped++;
  }
  return stats;
}

function legacyNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function legacyMetrics(rows: ForwardEvaluationRow[]) {
  const average = (key: keyof ForwardEvaluationRow) => {
    const values = rows.map(row => legacyNumber(row[key])).filter((v): v is number => v !== null);
    return {count:values.length,value:values.length ? values.reduce((a,b)=>a+b,0)/values.length : null};
  };
  const results=rows.filter(row=>row.outcome_success===0||row.outcome_success===1);
  const success=results.filter(row=>row.outcome_success===1).length;
  const returns=average('outcome_return_pct'),mfe=average('outcome_mfe_pct'),mae=average('outcome_mae_pct'),predicted=average('win_probability');
  return {total:rows.length,success,successRate:results.length?success/results.length:null,
    avgReturnPct:returns.value,avgMfePct:mfe.value,avgMaePct:mae.value,avgPredictedWinProbability:predicted.value,
    coverage:{success:results.length,returnPct:returns.count,mfePct:mfe.count,maePct:mae.count,predictedWinProbability:predicted.count}};
}

function buildBucket(
	rows: ForwardEvaluationRow[],
	keyGetter: (row: ForwardEvaluationRow) => string,
): ForwardCalibrationBucket[] {
	const buckets = new Map<string, ForwardEvaluationRow[]>();
	for (const row of rows) {
		const key = keyGetter(row) || "unknown";
		const list = buckets.get(key) || [];
		list.push(row);
		buckets.set(key, list);
	}
	return Array.from(buckets.entries())
		.map(([key, items]) => ({key,...legacyMetrics(items)}))
		.sort((a, b) => b.total - a.total);
}

function buildRecommendation(rows: ForwardEvaluationRow[]): ForwardCalibrationRecommendation {
  return {sampleSize:rows.length,confidence:'low',notes:[
    '旧协议缺少可复核的冻结输入与结算证据，仅作历史描述，不生成阈值调整建议；字段齐全或样本增加不能替代协议验证。',
  ]};
}

export async function getForwardCalibrationSummary(
	limit = 500,
): Promise<ForwardCalibrationSummary> {
	await ensureTable();
	const safeLimit = Math.max(1, Math.min(2000, Number(limit) || 500));
	// +rowid preserves the prior checked-index tie order. The identity expression
	// lets SQLite choose the covering index and sort ties without reading JSON overflow pages.
	const result = await dbClient.execute({
		sql: `SELECT symbol, decision, regime, win_probability,
          outcome_success, outcome_return_pct, outcome_mfe_pct, outcome_mae_pct
          FROM scanner_forward_evaluations
          WHERE outcome_status = 'resolved' AND forward_protocol IS NULL
          ORDER BY outcome_checked_at DESC, +rowid ASC
          LIMIT ?`,
		args: [safeLimit],
	});
	const rows = result.rows as ForwardEvaluationRow[];
	const metrics=legacyMetrics(rows);
	const recommendation=buildRecommendation(rows);
	return {
		...metrics,
		byDecision: buildBucket(rows, (row) => String(row.decision || "unknown")),
		protocolScope: 'legacy_unverified',
		byRegime: buildBucket(rows, (row) => String(row.regime || "unknown")),
		recommendation,
	};
}

/** Complete bounded read snapshot; over-budget queries fail explicitly rather than silently truncate. */
export async function getStrictForwardOutcomeReport(input: { from: string; to: string }) {
  if (strictReportRunning) throw new Error('forward_report_busy');
  strictReportRunning = true;
  try { return await readStrictForwardOutcomeReport(input); }
  finally { strictReportRunning = false; }
}

let strictReportRunning = false;
async function readStrictForwardOutcomeReport(input: { from: string; to: string }) {
  const parse = (value: string) => {
    if (!/^\d{4}-\d{2}-\d{2}T.+(?:Z|[+-]\d{2}:\d{2})$/.test(value)) throw new Error('invalid_forward_report_window');
    const time = Date.parse(value);
    if (!Number.isSafeInteger(time)) throw new Error('invalid_forward_report_window');
    return time;
  };
  const from = parse(input.from), to = parse(input.to), asOf = Date.now();
  if (from >= to || to > asOf || to - from > 7 * 86400000) throw new Error('invalid_forward_report_window');
  await ensureTable();
  const tx = await dbClient.transaction('read');
  let rows: ForwardReportRow[];
  let capture: Awaited<ReturnType<typeof readForwardCaptureCoverage>>;
  let coverage: { earliestStoredAt: number | null; latestStoredAt: number | null; rowsRead: number; evidenceBytes: number };
  try {
    const args = [from - 1441 * 60000, to];
    const budget = (await tx.execute({ sql: `SELECT COUNT(*) AS count,
      COALESCE(SUM(length(CAST(COALESCE(candidate,'') || COALESCE(evaluation,'') || COALESCE(forward_protocol,'') || COALESCE(outcome_evidence,'') AS BLOB))),0) AS bytes
      FROM scanner_forward_evaluations WHERE timestamp >= ? AND timestamp < ?`, args })).rows[0];
    const count = Number(budget.count), bytes = Number(budget.bytes);
    if (count > 5000 || bytes > 16 * 1024 * 1024) throw new Error('forward_report_window_too_large');
    const boundaries = (await tx.execute('SELECT MIN(timestamp) AS earliest, MAX(timestamp) AS latest FROM scanner_forward_evaluations')).rows[0];
    coverage = { earliestStoredAt: boundaries.earliest === null ? null : Number(boundaries.earliest),
      latestStoredAt: boundaries.latest === null ? null : Number(boundaries.latest), rowsRead: count, evidenceBytes: bytes };
    rows = (await tx.execute({ sql: 'SELECT * FROM scanner_forward_evaluations WHERE timestamp >= ? AND timestamp < ? ORDER BY timestamp, id', args })).rows as ForwardReportRow[];
    if (rows.length !== count) throw new Error('forward_report_snapshot_mismatch');
    capture = await readForwardCaptureCoverage(tx, from, to, asOf);
  } finally { tx.close(); }
  return { ...await buildForwardOutcomeReportAsync(rows, { from, to, asOf }), completeStoredWindow: true, coverage, capture,
    captureRetentionRate: capture.registeredUnitRetentionRate };
}

export async function getForwardSymbolRegimeValidation(
	limit = 1000,
): Promise<ForwardSymbolRegimeValidation> {
	await ensureTable();
	const safeLimit = Math.max(1, Math.min(5000, Number(limit) || 1000));
	// Match the calibration query's stable tie order and covering-index plan.
	const result = await dbClient.execute({
		sql: `SELECT symbol, decision, regime, win_probability,
          outcome_success, outcome_return_pct, outcome_mfe_pct, outcome_mae_pct
          FROM scanner_forward_evaluations
          WHERE outcome_status = 'resolved' AND forward_protocol IS NULL
          ORDER BY outcome_checked_at DESC, +rowid ASC
          LIMIT ?`,
		args: [safeLimit],
	});
	const rows = result.rows as ForwardEvaluationRow[];
	const groups = new Map<string, ForwardEvaluationRow[]>();
	for (const row of rows) {
		const symbol = String(row.symbol || "unknown");
		const regime = String(row.regime || "unknown");
		const key = `${symbol}|${regime}`;
		const list = groups.get(key) || [];
		list.push(row);
		groups.set(key, list);
	}
	const buckets: ForwardSymbolRegimeBucket[] = Array.from(groups.entries()).map(
		([key, items]) => {
			const [symbol, regime] = key.split("|");
			const bucket = buildBucket(items, () => key)[0];
			const recommendation=buildRecommendation(items);
			const confidence=recommendation.confidence;
			return {
				...bucket,
				symbol: symbol || "unknown",
				regime: regime || "unknown",
				confidence,
				recommendation,
			};
		},
	);
	buckets.sort((a, b) => b.total - a.total);
	return {
		total: rows.length,
		protocolScope: 'legacy_unverified',
		buckets,
	};
}
