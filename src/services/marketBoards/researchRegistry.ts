import { randomUUID } from "node:crypto";
import type { Client } from "@libsql/client";
import { MAX_QUOTE_AGE_MS } from "./publicFeeds";
import type {
	BoardAlertEvent,
	BoardCategory,
	BoardResearchManifest,
	BoardResearchManifestCandidate,
	BoardResearchObservation,
	BoardViewMode,
	BoardWatchlistItem,
	CrossExchangeArbRow,
	MarketBoardExchange,
	MarketBoardRow,
	MarketBoardScope,
	PortfolioAiAnalysisMode,
	WatchAlertCondition,
	WatchAlertMetric,
	WatchAlertOperator,
	WatchAlertStateSnapshot,
} from "./types";

const MAX_WATCHLIST_PER_PRINCIPAL = 50;
const MAX_ALERT_EVENTS_PER_PRINCIPAL = 120;
const MAX_OBSERVATIONS_RETENTION = 500;

const initializedDbs = new WeakMap<object, Promise<void>>();

/**
 * Independent research & watchlist tables prefixed `board_research_*`.
 * Strictly isolated from live trading ledger (`positions`, `trades`, `orders`, `ai_decisions`).
 */
export function ensureBoardResearchStorage(db: Pick<Client, "execute">): Promise<void> {
	const cached = initializedDbs.get(db);
	if (cached) return cached;
	const init = (async () => {
		await db.execute(`
			CREATE TABLE IF NOT EXISTS board_research_observations (
				observation_id TEXT PRIMARY KEY,
				principal_key TEXT NOT NULL,
				environment TEXT NOT NULL,
				scope TEXT NOT NULL,
				board TEXT NOT NULL,
				view_mode TEXT NOT NULL,
				rule_version TEXT NOT NULL,
				bucket_minute INTEGER NOT NULL,
				observed_at INTEGER NOT NULL,
				data_available_at INTEGER NOT NULL,
				candidate_count INTEGER NOT NULL,
				top_candidates_json TEXT NOT NULL,
				gaps_json TEXT NOT NULL,
				created_at TEXT NOT NULL
			)
		`);
		await db.execute(`
			CREATE UNIQUE INDEX IF NOT EXISTS idx_bro_dedup
			ON board_research_observations (principal_key, environment, scope, board, view_mode, rule_version, bucket_minute)
		`);
		await db.execute(`
			CREATE TABLE IF NOT EXISTS board_research_manifests (
				manifest_id TEXT PRIMARY KEY,
				parent_manifest_id TEXT,
				principal_key TEXT NOT NULL,
				environment TEXT NOT NULL,
				scope TEXT NOT NULL,
				board TEXT NOT NULL,
				view_mode TEXT NOT NULL,
				mode TEXT NOT NULL,
				asset_class TEXT NOT NULL,
				rule_version TEXT NOT NULL,
				algorithm_version TEXT NOT NULL,
				model_version TEXT,
				report_id TEXT,
				selected_at INTEGER NOT NULL,
				data_available_at INTEGER NOT NULL,
				quant_ready_at INTEGER,
				ai_ready_at INTEGER,
				first_tradable_at INTEGER,
				payload_json TEXT NOT NULL,
				created_at TEXT NOT NULL
			)
		`);
		await db.execute(`
			CREATE INDEX IF NOT EXISTS idx_brm_principal_created
			ON board_research_manifests (principal_key, created_at DESC)
		`);
		await db.execute(`
			CREATE TABLE IF NOT EXISTS board_research_watchlist (
				id TEXT PRIMARY KEY,
				principal_key TEXT NOT NULL,
				candidate_key TEXT NOT NULL,
				symbol TEXT NOT NULL,
				scope TEXT NOT NULL,
				board TEXT NOT NULL,
				asset_class TEXT NOT NULL,
				long_exchange TEXT,
				short_exchange TEXT,
				rule_version TEXT NOT NULL,
				condition_json TEXT,
				enabled INTEGER NOT NULL DEFAULT 1,
				runtime_json TEXT NOT NULL,
				notes TEXT NOT NULL DEFAULT '',
				created_at TEXT NOT NULL,
				updated_at TEXT NOT NULL
			)
		`);
		await db.execute(`
			CREATE UNIQUE INDEX IF NOT EXISTS idx_brw_principal_cand
			ON board_research_watchlist (principal_key, candidate_key)
		`);
		await db.execute(`
			CREATE TABLE IF NOT EXISTS board_research_alert_events (
				id TEXT PRIMARY KEY,
				watchlist_id TEXT NOT NULL,
				principal_key TEXT NOT NULL,
				candidate_key TEXT NOT NULL,
				symbol TEXT NOT NULL,
				rule_version TEXT NOT NULL,
				direction TEXT NOT NULL,
				metric TEXT NOT NULL,
				metric_value REAL NOT NULL,
				threshold_value REAL NOT NULL,
				status TEXT NOT NULL DEFAULT 'active',
				triggered_at TEXT NOT NULL,
				reviewed_at TEXT,
				review_note TEXT
			)
		`);
		await db.execute(`
			CREATE INDEX IF NOT EXISTS idx_brae_principal_triggered
			ON board_research_alert_events (principal_key, triggered_at DESC)
		`);
	})().catch((err) => {
		initializedDbs.delete(db);
		throw err;
	});
	initializedDbs.set(db, init);
	return init;
}

// ============================================================================
// IMMUTABLE RESEARCH MANIFESTS (M3.1a)
// ============================================================================

export interface RegisterManifestInput {
	principalKey: string;
	environment: string;
	parentManifestId?: string | null;
	scope: MarketBoardScope;
	board: BoardCategory;
	viewMode: BoardViewMode;
	mode: PortfolioAiAnalysisMode | "board_selection";
	assetClass: "crypto_perp" | "us_equity";
	ruleVersion: string;
	algorithmVersion?: string;
	modelVersion?: string | null;
	reportId?: string | null;
	selectedAt: number;
	dataAvailableAt: number;
	quantReadyAt?: number | null;
	aiReadyAt?: number | null;
	firstTradableAt?: number | null;
	candidates: BoardResearchManifestCandidate[];
	comparisonGroup: BoardResearchManifest["comparisonGroup"];
	costAssumptions?: Partial<BoardResearchManifest["costAssumptions"]>;
	missingReasons?: string[];
	evidenceSummary?: BoardResearchManifest["evidenceSummary"];
}

export async function registerImmutableManifest(
	db: Pick<Client, "execute">,
	input: RegisterManifestInput,
	now = Date.now(),
): Promise<BoardResearchManifest> {
	await ensureBoardResearchStorage(db);
	if (!Array.isArray(input.candidates) || input.candidates.length === 0) {
		throw new Error("研究清单必须至少包含 1 个有效候选标的");
	}
	if (input.candidates.length > 8) {
		throw new Error("单份研究清单最多登记 8 个候选标的");
	}

	const manifestId = `mf_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
	const createdAt = new Date(now).toISOString();

	const numOrNull = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
	// Sanitize: strip any sensitive notes or excessive lengths; never store raw prompts/positions/keys
	const sanitizedCandidates: BoardResearchManifestCandidate[] = input.candidates.map((c) => ({
		symbol: String(c.symbol).slice(0, 32),
		candidateKey: String(c.candidateKey).slice(0, 128),
		selectionId: c.selectionId ? String(c.selectionId).slice(0, 48) : null,
		scope: c.scope,
		board: c.board,
		assetClass: c.assetClass,
		exchange: c.exchange ?? null,
		longExchange: c.longExchange ?? null,
		shortExchange: c.shortExchange ?? null,
		role: c.role ? String(c.role).slice(0, 32) : null,
		weightPct: numOrNull(c.weightPct),
		observedAt: numOrNull(c.observedAt),
		price: numOrNull(c.price),
		bid: numOrNull(c.bid),
		ask: numOrNull(c.ask),
		longAsk: numOrNull(c.longAsk),
		shortBid: numOrNull(c.shortBid),
		fundingRate: numOrNull(c.fundingRate),
		longFundingRate: numOrNull(c.longFundingRate),
		shortFundingRate: numOrNull(c.shortFundingRate),
		longIntervalHours: numOrNull(c.longIntervalHours),
		shortIntervalHours: numOrNull(c.shortIntervalHours),
		longNextFundingTimeMs: numOrNull(c.longNextFundingTimeMs),
		shortNextFundingTimeMs: numOrNull(c.shortNextFundingTimeMs),
		entryPriceSpreadBps: numOrNull(c.entryPriceSpreadBps),
		annualizedSpreadPct: numOrNull(c.annualizedSpreadPct),
		curatedTier: c.curatedTier ?? null,
	}));

	const finiteOr = (v: unknown, fb: number): number => {
		const n = Number(v);
		return Number.isFinite(n) ? n : fb;
	};

	const manifest: BoardResearchManifest = {
		manifestId,
		parentManifestId: input.parentManifestId ? String(input.parentManifestId).slice(0, 48) : null,
		environment: String(input.environment || "unknown").slice(0, 64),
		scope: input.scope,
		board: input.board,
		viewMode: input.viewMode,
		mode: input.mode,
		assetClass: input.assetClass,
		ruleVersion: String(input.ruleVersion || "raw-v1").slice(0, 48),
		algorithmVersion: String(input.algorithmVersion || "boards-m3.1a-1").slice(0, 48),
		modelVersion: input.modelVersion ? String(input.modelVersion).slice(0, 64) : null,
		reportId: input.reportId ? String(input.reportId).slice(0, 48) : null,
		selectedAt: Math.floor(input.selectedAt),
		dataAvailableAt: Math.floor(input.dataAvailableAt),
		quantReadyAt: input.quantReadyAt != null ? Math.floor(input.quantReadyAt) : null,
		aiReadyAt: input.aiReadyAt != null ? Math.floor(input.aiReadyAt) : null,
		firstTradableAt: input.firstTradableAt != null ? Math.floor(input.firstTradableAt) : null,
		candidates: sanitizedCandidates,
		comparisonGroup: {
			rawTopSymbols: (input.comparisonGroup?.rawTopSymbols || []).slice(0, 20).map((s) => String(s).slice(0, 32)),
			curatedTopSymbols: (input.comparisonGroup?.curatedTopSymbols || []).slice(0, 20).map((s) => String(s).slice(0, 32)),
			...(input.comparisonGroup?.quantOnlyParityWeights ? { quantOnlyParityWeights: input.comparisonGroup.quantOnlyParityWeights } : {}),
			...(input.comparisonGroup?.aiWeights !== undefined ? { aiWeights: input.comparisonGroup.aiWeights } : {}),
		},
		costAssumptions: {
			feeBpsPerLeg: Math.max(0, Math.min(100, finiteOr(input.costAssumptions?.feeBpsPerLeg, 3))),
			slippageBps: Math.max(0, Math.min(200, finiteOr(input.costAssumptions?.slippageBps, 0))),
			referenceNotionalUsdt: Math.max(10, Math.min(1_000_000, finiteOr(input.costAssumptions?.referenceNotionalUsdt, 1000))),
			fundingWindowHours: Math.max(1, Math.min(168, finiteOr(input.costAssumptions?.fundingWindowHours, 8))),
		},
		missingReasons: (input.missingReasons || []).slice(0, 16).map((s) => String(s).slice(0, 120)),
		evidenceSummary: {
			observationId: input.evidenceSummary?.observationId ? String(input.evidenceSummary.observationId).slice(0, 48) : null,
			discoveryBatchId: input.evidenceSummary?.discoveryBatchId ? String(input.evidenceSummary.discoveryBatchId).slice(0, 64) : null,
			discoveryReason: input.evidenceSummary?.discoveryReason ? String(input.evidenceSummary.discoveryReason).slice(0, 64) : null,
			discoveryAccess: input.evidenceSummary?.discoveryAccess ? String(input.evidenceSummary.discoveryAccess).slice(0, 64) : null,
			notes: input.evidenceSummary?.notes ? String(input.evidenceSummary.notes).slice(0, 200) : null,
		},
		immutable: true,
		createdAt,
	};

	// Strict INSERT (never REPLACE) to enforce append-only immutability
	await db.execute({
		sql: `INSERT INTO board_research_manifests (
			manifest_id, parent_manifest_id, principal_key, environment, scope, board, view_mode, mode, asset_class,
			rule_version, algorithm_version, model_version, report_id,
			selected_at, data_available_at, quant_ready_at, ai_ready_at, first_tradable_at,
			payload_json, created_at
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		args: [
			manifest.manifestId,
			manifest.parentManifestId,
			input.principalKey,
			manifest.environment,
			manifest.scope,
			manifest.board,
			manifest.viewMode,
			manifest.mode,
			manifest.assetClass,
			manifest.ruleVersion,
			manifest.algorithmVersion,
			manifest.modelVersion,
			manifest.reportId,
			manifest.selectedAt,
			manifest.dataAvailableAt,
			manifest.quantReadyAt,
			manifest.aiReadyAt,
			manifest.firstTradableAt,
			JSON.stringify(manifest),
			manifest.createdAt,
		],
	});

	return manifest;
}

export async function listResearchManifests(
	db: Pick<Client, "execute">,
	principalKey: string,
	limit = 20,
): Promise<BoardResearchManifest[]> {
	await ensureBoardResearchStorage(db);
	const safeLimit = Math.max(1, Math.min(50, Math.floor(limit)));
	const res = await db.execute({
		sql: `SELECT payload_json FROM board_research_manifests
			WHERE principal_key = ?
			ORDER BY created_at DESC LIMIT ?`,
		args: [principalKey, safeLimit],
	});
	return res.rows.map((r) => JSON.parse(String(r.payload_json)) as BoardResearchManifest);
}

export async function getResearchManifest(
	db: Pick<Client, "execute">,
	principalKey: string,
	manifestId: string,
): Promise<BoardResearchManifest | null> {
	await ensureBoardResearchStorage(db);
	const res = await db.execute({
		sql: `SELECT payload_json FROM board_research_manifests
			WHERE manifest_id = ? AND principal_key = ?`,
		args: [manifestId, principalKey],
	});
	if (!res.rows.length) return null;
	return JSON.parse(String(res.rows[0].payload_json)) as BoardResearchManifest;
}

// ============================================================================
// DEDUPLICATED BOARD OBSERVATIONS (M3.1a — ZERO SSE-FRAME DUPLICATION)
// ============================================================================

export interface RecordObservationInput {
	principalKey: string;
	environment: string;
	scope: MarketBoardScope;
	board: BoardCategory;
	viewMode: BoardViewMode;
	ruleVersion: string;
	observedAt: number;
	dataAvailableAt: number;
	candidateCount: number;
	topCandidates: BoardResearchObservation["topCandidates"];
	gaps: string[];
	bucketMinutes?: number;
}

export async function recordBoardObservation(
	db: Pick<Client, "execute">,
	input: RecordObservationInput,
	now = Date.now(),
): Promise<{ observation: BoardResearchObservation; deduplicated: boolean }> {
	await ensureBoardResearchStorage(db);
	const bucketSizeMin = Math.max(1, Math.min(60, Math.floor(input.bucketMinutes ?? 5)));
	const bucketMinute = Math.floor(input.observedAt / (bucketSizeMin * 60_000)) * bucketSizeMin;

	const existing = await db.execute({
		sql: `SELECT observation_id, observed_at, data_available_at, candidate_count, top_candidates_json, gaps_json, created_at
			FROM board_research_observations
			WHERE principal_key = ? AND environment = ? AND scope = ? AND board = ?
			  AND view_mode = ? AND rule_version = ? AND bucket_minute = ?`,
		args: [
			input.principalKey,
			input.environment,
			input.scope,
			input.board,
			input.viewMode,
			input.ruleVersion,
			bucketMinute,
		],
	});
	if (existing.rows.length) {
		const row = existing.rows[0];
		return {
			deduplicated: true,
			observation: {
				observationId: String(row.observation_id),
				environment: input.environment,
				scope: input.scope,
				board: input.board,
				viewMode: input.viewMode,
				ruleVersion: input.ruleVersion,
				bucketMinute,
				observedAt: Number(row.observed_at),
				dataAvailableAt: Number(row.data_available_at),
				candidateCount: Number(row.candidate_count),
				topCandidates: JSON.parse(String(row.top_candidates_json || "[]")),
				gaps: JSON.parse(String(row.gaps_json || "[]")),
				createdAt: String(row.created_at),
			},
		};
	}

	const observation: BoardResearchObservation = {
		observationId: `obs_${randomUUID().replace(/-/g, "").slice(0, 16)}`,
		environment: input.environment,
		scope: input.scope,
		board: input.board,
		viewMode: input.viewMode,
		ruleVersion: input.ruleVersion,
		bucketMinute,
		observedAt: Math.floor(input.observedAt),
		dataAvailableAt: Math.floor(input.dataAvailableAt),
		candidateCount: Math.max(0, Math.floor(input.candidateCount)),
		topCandidates: input.topCandidates.slice(0, 15),
		gaps: input.gaps.slice(0, 10),
		createdAt: new Date(now).toISOString(),
	};

	const ins = await db.execute({
		sql: `INSERT OR IGNORE INTO board_research_observations (
			observation_id, principal_key, environment, scope, board, view_mode, rule_version,
			bucket_minute, observed_at, data_available_at, candidate_count, top_candidates_json, gaps_json, created_at
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		args: [
			observation.observationId,
			input.principalKey,
			observation.environment,
			observation.scope,
			observation.board,
			observation.viewMode,
			observation.ruleVersion,
			observation.bucketMinute,
			observation.observedAt,
			observation.dataAvailableAt,
			observation.candidateCount,
			JSON.stringify(observation.topCandidates),
			JSON.stringify(observation.gaps),
			observation.createdAt,
		],
	});

	// Handle concurrent race: if INSERT OR IGNORE affected 0 rows, re-query winning row!
	if ((ins.rowsAffected ?? 0) === 0) {
		const winner = await db.execute({
			sql: `SELECT observation_id, observed_at, data_available_at, candidate_count, top_candidates_json, gaps_json, created_at
				FROM board_research_observations
				WHERE principal_key = ? AND environment = ? AND scope = ? AND board = ?
				  AND view_mode = ? AND rule_version = ? AND bucket_minute = ?`,
			args: [
				input.principalKey,
				input.environment,
				input.scope,
				input.board,
				input.viewMode,
				input.ruleVersion,
				bucketMinute,
			],
		});
		if (winner.rows.length) {
			const row = winner.rows[0];
			return {
				deduplicated: true,
				observation: {
					observationId: String(row.observation_id),
					environment: input.environment,
					scope: input.scope,
					board: input.board,
					viewMode: input.viewMode,
					ruleVersion: input.ruleVersion,
					bucketMinute,
					observedAt: Number(row.observed_at),
					dataAvailableAt: Number(row.data_available_at),
					candidateCount: Number(row.candidate_count),
					topCandidates: JSON.parse(String(row.top_candidates_json || "[]")),
					gaps: JSON.parse(String(row.gaps_json || "[]")),
					createdAt: String(row.created_at),
				},
			};
		}
	}

	// Bound storage per principal
	await db.execute({
		sql: `DELETE FROM board_research_observations
			WHERE principal_key = ? AND observation_id NOT IN (
				SELECT observation_id FROM board_research_observations
				WHERE principal_key = ? ORDER BY created_at DESC LIMIT ?
			)`,
		args: [input.principalKey, input.principalKey, MAX_OBSERVATIONS_RETENTION],
	});

	return { observation, deduplicated: false };
}

export async function listBoardObservations(
	db: Pick<Client, "execute">,
	principalKey: string,
	limit = 20,
): Promise<BoardResearchObservation[]> {
	await ensureBoardResearchStorage(db);
	const safeLimit = Math.max(1, Math.min(50, Math.floor(limit)));
	const res = await db.execute({
		sql: `SELECT observation_id, environment, scope, board, view_mode, rule_version,
			bucket_minute, observed_at, data_available_at, candidate_count, top_candidates_json, gaps_json, created_at
			FROM board_research_observations
			WHERE principal_key = ?
			ORDER BY created_at DESC LIMIT ?`,
		args: [principalKey, safeLimit],
	});
	return res.rows.map((r) => ({
		observationId: String(r.observation_id),
		environment: String(r.environment),
		scope: String(r.scope) as MarketBoardScope,
		board: String(r.board) as BoardCategory,
		viewMode: String(r.view_mode) as BoardViewMode,
		ruleVersion: String(r.rule_version),
		bucketMinute: Number(r.bucket_minute),
		observedAt: Number(r.observed_at),
		dataAvailableAt: Number(r.data_available_at),
		candidateCount: Number(r.candidate_count),
		topCandidates: JSON.parse(String(r.top_candidates_json || "[]")),
		gaps: JSON.parse(String(r.gaps_json || "[]")),
		createdAt: String(r.created_at),
	}));
}

// ============================================================================
// WATCHLIST & THRESHOLD / DWELL / HYSTERESIS / COOLDOWN ALERT ENGINE (M2.1a)
// ============================================================================

export function defaultWatchRuntime(): WatchAlertStateSnapshot {
	return {
		status: "idle",
		dwellStartedAt: null,
		lastSampleAt: null,
		lastTriggeredAt: null,
		lastMetricValue: null,
		invalidReason: null,
		triggerCount: 0,
	};
}

/**
 * Pure stateful evaluator for a watchlist threshold alert:
 * - Threshold crossing (`gte` / `lte`)
 * - Minimum dwell duration (`minDwellSec`)
 * - Quote-gap interruption resets dwell duration (v2 Section 4.4)
 * - Exit hysteresis prevents chatter while condition oscillates around threshold
 * - Cooldown deduplication (`cooldownSec`) per (principal, candidateKey, ruleVersion, direction)
 * - Invalidation when candidate/metric is unavailable or stale
 */
export function evaluateWatchAlertTransition(
	condition: WatchAlertCondition,
	prev: WatchAlertStateSnapshot,
	sample: { value: number | null; observedAt: number | null; invalidReason?: string | null },
	now: number,
): { next: WatchAlertStateSnapshot; triggered: boolean } {
	if (sample.invalidReason || sample.value === null || !Number.isFinite(sample.value) || sample.observedAt === null) {
		return {
			triggered: false,
			next: {
				...prev,
				status: "invalidated",
				dwellStartedAt: null,
				lastSampleAt: now,
				lastMetricValue: null,
				invalidReason: sample.invalidReason || "候选行情不可用或字段缺失",
			},
		};
	}

	// Quote staleness or continuity gap > MAX_QUOTE_AGE_MS resets dwell accumulation
	const quoteTooOld = now - sample.observedAt > MAX_QUOTE_AGE_MS;
	const streamInterrupted = prev.lastSampleAt !== null && now - prev.lastSampleAt > MAX_QUOTE_AGE_MS;
	if (quoteTooOld) {
		return {
			triggered: false,
			next: {
				...prev,
				status: "invalidated",
				dwellStartedAt: null,
				lastSampleAt: now,
				lastMetricValue: sample.value,
				invalidReason: "行情已过期，已重置持续计时",
			},
		};
	}

	const val = sample.value;
	const thr = condition.threshold;
	const hyst = Math.max(0, condition.hysteresis);
	const minDwellMs = Math.max(0, condition.minDwellSec) * 1000;
	const cooldownMs = Math.max(0, condition.cooldownSec) * 1000;

	const meetsTrigger = condition.operator === "gte" ? val >= thr : val <= thr;
	const exitedHysteresis = condition.operator === "gte" ? val < thr - hyst : val > thr + hyst;

	// If already triggered, stay latched until metric drops past exit hysteresis
	if (prev.status === "triggered") {
		if (exitedHysteresis) {
			return {
				triggered: false,
				next: {
					...prev,
					status: "idle",
					dwellStartedAt: null,
					lastSampleAt: now,
					lastMetricValue: val,
					invalidReason: null,
				},
			};
		}
		return {
			triggered: false,
			next: {
				...prev,
				status: "triggered",
				lastSampleAt: now,
				lastMetricValue: val,
				invalidReason: null,
			},
		};
	}

	if (!meetsTrigger) {
		return {
			triggered: false,
			next: {
				...prev,
				status: "idle",
				dwellStartedAt: null,
				lastSampleAt: now,
				lastMetricValue: val,
				invalidReason: null,
			},
		};
	}

	// Condition is met: start or continue dwell accumulation (resetting if stream was interrupted)
	const dwellStart = streamInterrupted || prev.dwellStartedAt === null ? now : prev.dwellStartedAt;
	const dwelledMs = now - dwellStart;
	const inCooldown = prev.lastTriggeredAt !== null && now - prev.lastTriggeredAt < cooldownMs;

	if (dwelledMs >= minDwellMs && !inCooldown) {
		return {
			triggered: true,
			next: {
				...prev,
				status: "triggered",
				dwellStartedAt: dwellStart,
				lastSampleAt: now,
				lastTriggeredAt: now,
				lastMetricValue: val,
				invalidReason: null,
				triggerCount: prev.triggerCount + 1,
			},
		};
	}

	return {
		triggered: false,
		next: {
			...prev,
			status: "dwelling",
			dwellStartedAt: dwellStart,
			lastSampleAt: now,
			lastMetricValue: val,
			invalidReason: null,
		},
	};
}

export function extractWatchMetricFromRow(
	metric: WatchAlertMetric,
	row: MarketBoardRow | CrossExchangeArbRow | null,
): { value: number | null; observedAt: number | null } {
	if (!row) return { value: null, observedAt: null };
	const obs = row.observedAt ?? null;
	if ("longExchange" in row) {
		switch (metric) {
			case "entryPriceSpreadBps":
				return { value: row.entryPriceSpreadBps, observedAt: obs };
			case "annualizedSpreadPct":
				return { value: row.annualizedSpreadPct, observedAt: obs };
			default:
				return { value: null, observedAt: obs };
		}
	}
	switch (metric) {
		case "price":
			return { value: row.price, observedAt: obs };
		case "priceChange24h":
			return { value: row.priceChange24h, observedAt: obs };
		case "spreadBps":
			return { value: row.spreadBps, observedAt: obs };
		case "fundingAnnualizedPct":
			return { value: row.fundingAnnualizedPct, observedAt: obs };
		default:
			return { value: null, observedAt: obs };
	}
}

export async function listWatchlistItems(
	db: Pick<Client, "execute">,
	principalKey: string,
): Promise<BoardWatchlistItem[]> {
	await ensureBoardResearchStorage(db);
	const res = await db.execute({
		sql: `SELECT * FROM board_research_watchlist WHERE principal_key = ? ORDER BY updated_at DESC LIMIT ?`,
		args: [principalKey, MAX_WATCHLIST_PER_PRINCIPAL],
	});
	return res.rows.map((r) => ({
		id: String(r.id),
		candidateKey: String(r.candidate_key),
		symbol: String(r.symbol),
		scope: String(r.scope) as MarketBoardScope,
		board: String(r.board) as BoardCategory,
		assetClass: (String(r.asset_class) === "us_equity" ? "us_equity" : "crypto_perp"),
		longExchange: r.long_exchange ? (String(r.long_exchange) as MarketBoardExchange) : null,
		shortExchange: r.short_exchange ? (String(r.short_exchange) as MarketBoardExchange) : null,
		ruleVersion: String(r.rule_version),
		condition: r.condition_json ? (JSON.parse(String(r.condition_json)) as WatchAlertCondition) : null,
		enabled: Number(r.enabled) !== 0,
		runtime: JSON.parse(String(r.runtime_json || "{}")) as WatchAlertStateSnapshot,
		notes: String(r.notes || ""),
		createdAt: String(r.created_at),
		updatedAt: String(r.updated_at),
	}));
}

export async function upsertWatchlistItem(
	db: Pick<Client, "execute">,
	principalKey: string,
	input: {
		candidateKey: string;
		symbol: string;
		scope: MarketBoardScope;
		board: BoardCategory;
		assetClass: "crypto_perp" | "us_equity";
		longExchange?: MarketBoardExchange | null;
		shortExchange?: MarketBoardExchange | null;
		ruleVersion?: string;
		condition?: WatchAlertCondition | null;
		enabled?: boolean;
		notes?: string;
	},
	now = Date.now(),
): Promise<BoardWatchlistItem> {
	await ensureBoardResearchStorage(db);
	const iso = new Date(now).toISOString();
	const existing = await db.execute({
		sql: `SELECT * FROM board_research_watchlist WHERE principal_key = ? AND candidate_key = ?`,
		args: [principalKey, input.candidateKey],
	});
	if (!existing.rows.length) {
		const countRes = await db.execute({
			sql: `SELECT COUNT(*) AS cnt FROM board_research_watchlist WHERE principal_key = ?`,
			args: [principalKey],
		});
		if (Number(countRes.rows[0]?.cnt ?? 0) >= MAX_WATCHLIST_PER_PRINCIPAL) {
			throw new Error(`最多关注 ${MAX_WATCHLIST_PER_PRINCIPAL} 个研究候选`);
		}
	}
	const id = existing.rows.length ? String(existing.rows[0].id) : `wl_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
	const createdAt = existing.rows.length ? String(existing.rows[0].created_at) : iso;
	const ruleVersion = input.ruleVersion || "watch-v1";
	// Reset dwell state if condition changed
	const prevRuntime = existing.rows.length
		? (JSON.parse(String(existing.rows[0].runtime_json || "{}")) as WatchAlertStateSnapshot)
		: defaultWatchRuntime();
	const existingCondStr = existing.rows.length && existing.rows[0].condition_json != null
		? String(existing.rows[0].condition_json)
		: null;
	const nextCondStr = input.condition ? JSON.stringify(input.condition) : null;
	const condChanged = existing.rows.length ? existingCondStr !== nextCondStr : true;
	const runtime = condChanged ? { ...defaultWatchRuntime(), triggerCount: prevRuntime.triggerCount || 0 } : prevRuntime;

	const item: BoardWatchlistItem = {
		id,
		candidateKey: input.candidateKey,
		symbol: input.symbol,
		scope: input.scope,
		board: input.board,
		assetClass: input.assetClass,
		longExchange: input.longExchange ?? null,
		shortExchange: input.shortExchange ?? null,
		ruleVersion,
		condition: input.condition ?? null,
		enabled: input.enabled !== false,
		runtime,
		notes: String(input.notes || "").slice(0, 200),
		createdAt,
		updatedAt: iso,
	};

	await db.execute({
		sql: `INSERT OR REPLACE INTO board_research_watchlist (
			id, principal_key, candidate_key, symbol, scope, board, asset_class,
			long_exchange, short_exchange, rule_version, condition_json, enabled, runtime_json, notes, created_at, updated_at
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		args: [
			item.id,
			principalKey,
			item.candidateKey,
			item.symbol,
			item.scope,
			item.board,
			item.assetClass,
			item.longExchange ?? null,
			item.shortExchange ?? null,
			item.ruleVersion,
			item.condition ? JSON.stringify(item.condition) : null,
			item.enabled ? 1 : 0,
			JSON.stringify(item.runtime),
			item.notes,
			item.createdAt,
			item.updatedAt,
		],
	});
	return item;
}

export async function deleteWatchlistItem(
	db: Pick<Client, "execute">,
	principalKey: string,
	id: string,
): Promise<boolean> {
	await ensureBoardResearchStorage(db);
	const res = await db.execute({
		sql: `DELETE FROM board_research_watchlist WHERE id = ? AND principal_key = ?`,
		args: [id, principalKey],
	});
	return (res.rowsAffected ?? 0) > 0;
}

export async function listWatchAlertEvents(
	db: Pick<Client, "execute">,
	principalKey: string,
	limit = 30,
): Promise<BoardAlertEvent[]> {
	await ensureBoardResearchStorage(db);
	const safeLimit = Math.max(1, Math.min(MAX_ALERT_EVENTS_PER_PRINCIPAL, Math.floor(limit)));
	const res = await db.execute({
		sql: `SELECT * FROM board_research_alert_events WHERE principal_key = ? ORDER BY triggered_at DESC LIMIT ?`,
		args: [principalKey, safeLimit],
	});
	return res.rows.map((r) => ({
		id: String(r.id),
		watchlistId: String(r.watchlist_id),
		candidateKey: String(r.candidate_key),
		symbol: String(r.symbol),
		ruleVersion: String(r.rule_version),
		direction: String(r.direction) as WatchAlertOperator,
		metric: String(r.metric) as WatchAlertMetric,
		metricValue: Number(r.metric_value),
		thresholdValue: Number(r.threshold_value),
		status: String(r.status) as BoardAlertEvent["status"],
		triggeredAt: String(r.triggered_at),
		reviewedAt: r.reviewed_at ? String(r.reviewed_at) : null,
		reviewNote: r.review_note ? String(r.review_note) : null,
	}));
}

export async function markAlertEventReviewed(
	db: Pick<Client, "execute">,
	principalKey: string,
	eventId: string,
	reviewNote: string,
	now = Date.now(),
): Promise<boolean> {
	await ensureBoardResearchStorage(db);
	const res = await db.execute({
		sql: `UPDATE board_research_alert_events
			SET status = 'reviewed', reviewed_at = ?, review_note = ?
			WHERE id = ? AND principal_key = ?`,
		args: [new Date(now).toISOString(), reviewNote.slice(0, 200), eventId, principalKey],
	});
	return (res.rowsAffected ?? 0) > 0;
}

/**
 * Evaluate all enabled watchlist items with alert conditions for an active user session (in-app only;
 * zero external webhooks/notifications). Persists updated dwell/hysteresis/cooldown runtime state
 * and records deduplicated alert events when threshold + dwell + cooldown are satisfied.
 */
export async function evaluatePrincipalWatchlist(
	db: Pick<Client, "execute">,
	principalKey: string,
	lookupCandidate: (item: BoardWatchlistItem) => {
		value: number | null;
		observedAt: number | null;
		invalidReason?: string | null;
	},
	now = Date.now(),
): Promise<{ items: BoardWatchlistItem[]; newlyTriggered: BoardAlertEvent[] }> {
	const items = await listWatchlistItems(db, principalKey);
	const newlyTriggered: BoardAlertEvent[] = [];
	const updatedItems: BoardWatchlistItem[] = [];

	for (const item of items) {
		if (!item.enabled || !item.condition) {
			updatedItems.push(item);
			continue;
		}
		const sample = lookupCandidate(item);
		const { next, triggered } = evaluateWatchAlertTransition(item.condition, item.runtime, sample, now);
		const nextItem: BoardWatchlistItem = { ...item, runtime: next, updatedAt: new Date(now).toISOString() };
		updatedItems.push(nextItem);

		await db.execute({
			sql: `UPDATE board_research_watchlist SET runtime_json = ?, updated_at = ? WHERE id = ? AND principal_key = ?`,
			args: [JSON.stringify(next), nextItem.updatedAt, item.id, principalKey],
		});

		if (triggered && sample.value !== null) {
			const ev: BoardAlertEvent = {
				id: `al_${randomUUID().replace(/-/g, "").slice(0, 12)}`,
				watchlistId: item.id,
				candidateKey: item.candidateKey,
				symbol: item.symbol,
				ruleVersion: item.ruleVersion,
				direction: item.condition.operator,
				metric: item.condition.metric,
				metricValue: sample.value,
				thresholdValue: item.condition.threshold,
				status: "active",
				triggeredAt: new Date(now).toISOString(),
				reviewedAt: null,
				reviewNote: null,
			};
			await db.execute({
				sql: `INSERT INTO board_research_alert_events (
					id, watchlist_id, principal_key, candidate_key, symbol, rule_version,
					direction, metric, metric_value, threshold_value, status, triggered_at, reviewed_at, review_note
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL)`,
				args: [
					ev.id,
					ev.watchlistId,
					principalKey,
					ev.candidateKey,
					ev.symbol,
					ev.ruleVersion,
					ev.direction,
					ev.metric,
					ev.metricValue,
					ev.thresholdValue,
					ev.status,
					ev.triggeredAt,
				],
			});
			newlyTriggered.push(ev);
		}
	}

	if (newlyTriggered.length) {
		await db.execute({
			sql: `DELETE FROM board_research_alert_events
				WHERE principal_key = ? AND id NOT IN (
					SELECT id FROM board_research_alert_events
					WHERE principal_key = ? ORDER BY triggered_at DESC LIMIT ?
				)`,
			args: [principalKey, principalKey, MAX_ALERT_EVENTS_PER_PRINCIPAL],
		});
	}

	return { items: updatedItems, newlyTriggered };
}
