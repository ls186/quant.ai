import type { Grade } from "./config";

export type ShortCycleFrequencyMode =
	| "balanced"
	| "conservative"
	| "aggressive";

export interface ShortCycleLossStats {
	total: number;
	losses: number;
	wins: number;
	winRate: number;
}

export interface ShortCycleFrequencyConfigLike {
	directOpenMinGrade?: Grade;
	directOpenCooldownMs?: number;
	directOpenRateLimitPerMinute?: number;
	directOpenTopN?: number;
	directOpenMaxPerDirection?: number;
	directOpenMaxPerCluster?: number;
	shortCycleFrequencyEnabled?: boolean;
	shortCycleFrequencyMode?: ShortCycleFrequencyMode | string;
	scalpDirectOpenCooldownMs?: number;
	shortTermDirectOpenCooldownMs?: number;
	shortCycleRateLimitPerMinute?: number;
	shortCycleLossWindowMinutes?: number;
	shortCycleMaxRecentLosses?: number;
	shortCycleLossPauseMinutes?: number;
}

export interface ShortCycleFrequencyPolicy {
	enabled: boolean;
	riskProfile: string;
	mode: ShortCycleFrequencyMode;
	lossPressureActive: boolean;
	effectiveDirectOpenMinGrade: Grade;
	cooldownMs: number;
	rateLimitPerMinute: number;
	topN: number;
	maxPerDirection: number;
	maxPerCluster: number;
	reason: string;
}

const gradeOrder: Record<Grade, number> = { S: 4, A: 3, B: 2, C: 1 };
const BALANCED_DIRECT_OPEN_MIN_GRADE: Grade = "A";
const CONSERVATIVE_DIRECT_OPEN_MIN_GRADE: Grade = "S";
const LOSS_PRESSURE_MIN_SAMPLES = 8;
const LOSS_PRESSURE_MIN_WIN_RATE = 0.35;
const PRESSURE_SCALP_COOLDOWN_MS = 600_000;
const PRESSURE_SHORT_TERM_COOLDOWN_MS = 1_800_000;

function normalizePositiveInt(value: unknown, fallback: number): number {
	const parsed = Number.parseInt(String(value ?? ""), 10);
	return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export function normalizeShortCycleFrequencyMode(
	value: unknown,
): ShortCycleFrequencyMode {
	const normalized = String(value || "")
		.trim()
		.toLowerCase();
	if (normalized === "conservative" || normalized === "aggressive")
		return normalized;
	return "balanced";
}

export function isShortCycleRiskProfile(riskProfile: unknown): boolean {
	const normalized = String(riskProfile || "")
		.trim()
		.toLowerCase();
	return (
		normalized === "scalp" ||
		normalized === "short_term" ||
		normalized === "short-term"
	);
}

export function gradeMeetsDirectOpenPolicy(
	grade: string,
	minGrade: Grade,
): boolean {
	return (gradeOrder[grade as Grade] || 0) >= (gradeOrder[minGrade] || 0);
}

function stricterGrade(a: Grade, b: Grade): Grade {
	return gradeOrder[a] >= gradeOrder[b] ? a : b;
}

function resolveEffectiveMinGrade(
	cfg: ShortCycleFrequencyConfigLike,
	riskProfile: string,
	mode: ShortCycleFrequencyMode,
): Grade {
	const configured = (cfg.directOpenMinGrade || "S") as Grade;
	if (
		cfg.shortCycleFrequencyEnabled === false ||
		!isShortCycleRiskProfile(riskProfile)
	)
		return configured;
	if (mode === "conservative")
		return stricterGrade(configured, CONSERVATIVE_DIRECT_OPEN_MIN_GRADE);
	if (configured === "S") return BALANCED_DIRECT_OPEN_MIN_GRADE;
	return configured;
}

export function hasShortCycleLossPressure(
	stats: ShortCycleLossStats | undefined,
	maxRecentLosses: number,
): boolean {
	if (!stats) return false;
	const total = Math.max(0, Math.floor(Number(stats.total || 0)));
	const losses = Math.max(0, Math.floor(Number(stats.losses || 0)));
	const winRate = Number.isFinite(Number(stats.winRate))
		? Number(stats.winRate)
		: 1;
	return (
		losses >= maxRecentLosses ||
		(total >= LOSS_PRESSURE_MIN_SAMPLES && winRate < LOSS_PRESSURE_MIN_WIN_RATE)
	);
}

export function resolveShortCycleFrequencyPolicy(
	cfg: ShortCycleFrequencyConfigLike,
	riskProfile: string,
	stats?: ShortCycleLossStats,
): ShortCycleFrequencyPolicy {
	const mode = normalizeShortCycleFrequencyMode(cfg.shortCycleFrequencyMode);
	const shortCycle =
		cfg.shortCycleFrequencyEnabled !== false &&
		isShortCycleRiskProfile(riskProfile);
	const baseCooldown = normalizePositiveInt(cfg.directOpenCooldownMs, 600_000);
	const baseRateLimit = normalizePositiveInt(
		cfg.directOpenRateLimitPerMinute,
		6,
	);
	const baseTopN = normalizePositiveInt(cfg.directOpenTopN, 2);
	const baseMaxPerDirection = Math.max(
		0,
		Math.floor(Number(cfg.directOpenMaxPerDirection || 0)),
	);
	const baseMaxPerCluster = Math.max(
		0,
		Math.floor(Number(cfg.directOpenMaxPerCluster || 0)),
	);
	const shortCycleRateLimit = normalizePositiveInt(
		cfg.shortCycleRateLimitPerMinute,
		4,
	);
	const maxRecentLosses = normalizePositiveInt(
		cfg.shortCycleMaxRecentLosses,
		3,
	);
	const effectiveDirectOpenMinGrade = resolveEffectiveMinGrade(
		cfg,
		riskProfile,
		mode,
	);

	if (!shortCycle) {
		return {
			enabled: false,
			riskProfile,
			mode,
			lossPressureActive: false,
			effectiveDirectOpenMinGrade,
			cooldownMs: baseCooldown,
			rateLimitPerMinute: baseRateLimit,
			topN: baseTopN,
			maxPerDirection: baseMaxPerDirection,
			maxPerCluster: baseMaxPerCluster,
			reason: "非短周期档案，使用通用直开频率",
		};
	}

	let cooldownMs =
		riskProfile === "scalp"
			? normalizePositiveInt(cfg.scalpDirectOpenCooldownMs, 180_000)
			: normalizePositiveInt(cfg.shortTermDirectOpenCooldownMs, 600_000);
	let rateLimitPerMinute = Math.min(baseRateLimit, shortCycleRateLimit);
	let topN = baseTopN;
	let maxPerDirection = baseMaxPerDirection;
	let maxPerCluster = baseMaxPerCluster;
	const lossPressureActive = hasShortCycleLossPressure(stats, maxRecentLosses);

	if (mode === "conservative") {
		rateLimitPerMinute = Math.min(rateLimitPerMinute, 2);
		topN = Math.min(topN, 1);
		maxPerDirection = maxPerDirection > 0 ? Math.min(maxPerDirection, 1) : 1;
		maxPerCluster = maxPerCluster > 0 ? Math.min(maxPerCluster, 1) : 1;
	}

	if (lossPressureActive) {
		cooldownMs = Math.max(
			cooldownMs,
			riskProfile === "scalp"
				? PRESSURE_SCALP_COOLDOWN_MS
				: PRESSURE_SHORT_TERM_COOLDOWN_MS,
		);
		rateLimitPerMinute = Math.min(rateLimitPerMinute, 1);
		topN = Math.min(topN, 1);
	}

	return {
		enabled: true,
		riskProfile,
		mode,
		lossPressureActive,
		effectiveDirectOpenMinGrade,
		cooldownMs,
		rateLimitPerMinute,
		topN,
		maxPerDirection,
		maxPerCluster,
		reason: lossPressureActive
			? "短周期近期亏损压力触发降频"
			: `短周期${mode}模式频率控制`,
	};
}
