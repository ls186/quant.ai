import { createClient } from "../../database/runtimeClient";
import {createHash, randomUUID} from 'node:crypto';
import { loadOpeningTrades, loadForwardOutcomeHistory } from '../../services/forwardOutcomeHistory';
import { freezeForwardOutcome, settleForwardOutcome, type ForwardOutcomeProtocol } from './forwardOutcomeProtocol';
import { createLogger } from "../../utils/loggerUtils";
import { ensureStrategySpecAttribution } from "../../utils/strategySpecAttribution";
import type { ForwardEvaluation } from "../signals/forwardEvaluator";
import type { SignalCandidate } from "../types";
import { buildForwardOutcomeReportAsync, type ForwardReportRow } from './forwardOutcomeReport';
import { FORWARD_CAPTURE_PATTERN, FORWARD_CAPTURE_VERSION, ensureForwardCaptureLedger, readForwardCaptureCoverage, forwardCaptureScope } from './forwardCaptureLedger';
import { captureForwardCostModel, forwardCostIdentity } from './forwardCostModel';
import { scheduleForwardBookCapture } from './forwardBookCapture';
import { gradeFunnel } from "./gradeFunnel";
import { gradeStudyReport } from "./gradeStudy";
import { conflictReport } from "./conflictStudy";
import { readForwardResearch } from "./forwardResearch";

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
      forward_dedupe_key TEXT,
      forward_protocol TEXT,
      outcome_evidence TEXT
    )
`);
		let columns = (await dbClient.execute("PRAGMA table_info(scanner_forward_evaluations)")).rows;
		for (const name of ["forward_protocol","outcome_evidence","forward_dedupe_key"]) {
			if (!columns.some(row => row.name === name)) {
				await dbClient.execute(`ALTER TABLE scanner_forward_evaluations ADD COLUMN ${name} TEXT`);
				columns = (await dbClient.execute("PRAGMA table_info(scanner_forward_evaluations)")).rows;
			}
			const column = columns.find(row => row.name === name);
			if (!column || column.type !== "TEXT" || column.dflt_value !== null || Number(column.notnull) || Number(column.pk))
				throw new Error(`forward_schema_incompatible:${name}`);
		}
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
		FORWARD_CAPTURE_VERSION,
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
      forwardCostIdentity(event.evaluation.simulatedCostModel),event.evaluation.scannerEntry?.version ?? null,event.evaluation.structureEntry?.version ?? null,
      ...(event.evaluation.entryCost ? [event.evaluation.entryCost.version, event.evaluation.entryCost.status] : [])])).digest('hex'),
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
		event.evaluation.simulatedCostModel ??= captureForwardCostModel(process.env.SCANNER_FORWARD_COST_MODEL_JSON, Date.now());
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
		sql: "SELECT * FROM scanner_forward_evaluations WHERE forward_dedupe_key GLOB ? ORDER BY timestamp DESC LIMIT ?",
		args: [FORWARD_CAPTURE_PATTERN, safeLimit],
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
      WHERE forward_dedupe_key GLOB ? AND outcome_status = 'pending' AND forward_protocol IS NOT NULL
        AND (outcome_checked_at IS NULL OR outcome_checked_at <= ?)
      ORDER BY COALESCE(outcome_checked_at, 0), timestamp ASC LIMIT 1000`,
    args: [FORWARD_CAPTURE_PATTERN, now - 60_000],
  });
  const stats: ResolveForwardOutcomesResult = { checked: 0, resolved: 0, skipped: 0, errors: 0 };
  for (const rawRow of result.rows) {
    if (stats.checked >= safeLimit) break;
    const row = rawRow as ForwardEvaluationRow;
    const protocol = parseRecordJson(row.forward_protocol) as unknown as ForwardOutcomeProtocol;
    const preflight = settleForwardOutcome(protocol, { source: protocol.source, symbol: protocol.symbol, candles: [], now });
    if (preflight.status === 'pending' && (
      preflight.reason === 'not_due' ||
      (protocol.source.exchange === 'binance' && now - protocol.targetAt < BINANCE_FORWARD_CLOSE_GRACE_MS)
    )) continue;
    stats.checked++;
    let evidence: Record<string, unknown>;
    let status = 'pending';
    let price: number | null = null, ret: number | null = null, mfe: number | null = null, mae: number | null = null, success: number | null = null;
    try {
      // Validate the frozen envelope before issuing any network request.
      if (preflight.status === 'invalid') {
        status = 'invalid'; evidence = { ...preflight };
      } else {
        const candles = await loadForwardOutcomeHistory(protocol);
        const snapshot = { source: protocol.source, symbol: protocol.symbol, candles, now: Date.now() };
        let outcome = settleForwardOutcome(protocol, snapshot);
        let opening;
        if(outcome.status==="resolved" && outcome.firstPartialMinuteMissing){
          opening=await loadOpeningTrades(protocol).catch(()=>undefined);
          if(opening)outcome=settleForwardOutcome(protocol,{...snapshot,opening,now:Date.now()});
        }
        evidence = { protocolVersion: 1, ...outcome, opening, source: protocol.source, symbol: protocol.symbol, candles };
        status = outcome.status;
        if (outcome.status === 'resolved') {
          price = outcome.outcomePrice; ret = outcome.directionReturnPct;
          mfe = outcome.mfePct; mae = outcome.maePct; success = ret > 0 ? 1 : 0;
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
        WHERE id=? AND outcome_status='pending'
        AND outcome_checked_at IS ?`,
      args: [status, price, ret, mfe, mae, success, now, JSON.stringify(evidence), String(row.id || ''),
        row.outcome_checked_at === null || row.outcome_checked_at === undefined ? null : Number(row.outcome_checked_at)],
    });
    if (updated.rowsAffected && status === 'resolved') stats.resolved++;
    else stats.skipped++;
  }
  return stats;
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
  let funnel: Awaited<ReturnType<typeof gradeFunnel>> = null;
  let gradeStudy: Awaited<ReturnType<typeof gradeStudyReport>> = null;
  let conflicts: Awaited<ReturnType<typeof conflictReport>> = null;
  let research: Awaited<ReturnType<typeof readForwardResearch>> = null;
  let coverage: { earliestStoredAt: number | null; latestStoredAt: number | null; rowsRead: number; evidenceBytes: number };
  try {
    const args = [FORWARD_CAPTURE_PATTERN, from - 1441 * 60000, to];
    const budget = (await tx.execute({ sql: `SELECT COUNT(*) AS count,
      COALESCE(SUM(length(CAST(COALESCE(candidate,'') || COALESCE(evaluation,'') || COALESCE(forward_protocol,'') || COALESCE(outcome_evidence,'') AS BLOB))),0) AS bytes
      FROM scanner_forward_evaluations WHERE forward_dedupe_key GLOB ? AND timestamp >= ? AND timestamp < ?`, args })).rows[0];
    const count = Number(budget.count), bytes = Number(budget.bytes);
    if (count > 5000 || bytes > 16 * 1024 * 1024) throw new Error('forward_report_window_too_large');
    const boundaries = (await tx.execute({sql:'SELECT MIN(timestamp) AS earliest, MAX(timestamp) AS latest FROM scanner_forward_evaluations WHERE forward_dedupe_key GLOB ?',args:[FORWARD_CAPTURE_PATTERN]})).rows[0];
    coverage = { earliestStoredAt: boundaries.earliest === null ? null : Number(boundaries.earliest),
      latestStoredAt: boundaries.latest === null ? null : Number(boundaries.latest), rowsRead: count, evidenceBytes: bytes };
    rows = (await tx.execute({ sql: 'SELECT * FROM scanner_forward_evaluations WHERE forward_dedupe_key GLOB ? AND timestamp >= ? AND timestamp < ? ORDER BY timestamp, id', args })).rows as ForwardReportRow[];
    if (rows.length !== count) throw new Error('forward_report_snapshot_mismatch');
    capture = await readForwardCaptureCoverage(tx, from, to, asOf);
    funnel = await gradeFunnel(tx,from,to).catch(()=>null);
    gradeStudy = await gradeStudyReport(tx,from,to,asOf).catch(()=>null);
    conflicts = await conflictReport(tx,from,to,asOf).catch(()=>null);
    research = await readForwardResearch(tx, from, to).catch(() => null);
  } finally { tx.close(); }
  const current = captureForwardCostModel(process.env.SCANNER_FORWARD_COST_MODEL_JSON, asOf);
  return { ...await buildForwardOutcomeReportAsync(rows, { from, to, asOf }, current.status==="configured"?current.model:undefined), completeStoredWindow: true, coverage, capture, research, conflicts, gradeStudy, funnel,
    captureRetentionRate: capture.registeredUnitRetentionRate };
}
