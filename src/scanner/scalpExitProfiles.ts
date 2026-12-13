export type ScalpExitProfile = {
	takeProfitPct: number;
	stopLossPct: number;
	maxHoldingMs: number;
	staleMomentumMs?: number;
};

/** Percentages are margin ROI (price move × leverage), shared by paper and live so both report the same exits. */
export const SCALP_EXIT_PROFILES: Record<string, ScalpExitProfile> = {
	scalp_lob_fast: {
		takeProfitPct: 0.004,
		stopLossPct: 0.003,
		maxHoldingMs: 15 * 60_000,
	},
	scalp_range_narrow: {
		takeProfitPct: 0.005,
		stopLossPct: 0.004,
		maxHoldingMs: 30 * 60_000,
	},
	scalp_funding_guarded: {
		takeProfitPct: 0.006,
		stopLossPct: 0.005,
		maxHoldingMs: 30 * 60_000,
	},
	scalp_momentum_atr: {
		takeProfitPct: 0.008,
		stopLossPct: 0.006,
		maxHoldingMs: 45 * 60_000,
		staleMomentumMs: 15 * 60_000,
	},
};

export const SCALP_STRATEGY_FAMILY_EXIT_PROFILE: Record<string, string> = {
	lob_momentum: "scalp_lob_fast",
	range_reversion: "scalp_range_narrow",
	funding_aware_filter: "scalp_funding_guarded",
	momentum_breakout: "scalp_momentum_atr",
};

export function resolveScalpExitProfileId(input: { exitProfileId?: string; strategyFamily?: string }): string | undefined {
	const explicit = String(input.exitProfileId || "").trim().toLowerCase();
	if (SCALP_EXIT_PROFILES[explicit]) return explicit;
	return SCALP_STRATEGY_FAMILY_EXIT_PROFILE[String(input.strategyFamily || "").trim().toLowerCase()];
}
