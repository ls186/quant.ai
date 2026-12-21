export interface Recommendation {
	profile: "balanced" | "high_liquidity" | "momentum" | "low_vol_etf";
	limit: number;
	minVolume24hUsdt: number;
	maxSpreadBps: number;
	maxPerSector: number;
	excludeLeveragedInverse: boolean;
	refresh: "manual" | "cycle";
}
export interface EquityPreferences {
	equityDiscoveryMode: "off" | "observe" | "authorized";
	equityObserveScope: "selected" | "catalog";
	recommendation: Recommendation;
}
export function preferences(
	input: Partial<EquityPreferences>,
): EquityPreferences {
	const {
		equityDiscoveryMode = "off",
		equityObserveScope = "selected",
		recommendation = {},
	} = input;
	if (
		!["off", "observe", "authorized"].includes(equityDiscoveryMode) ||
		!["selected", "catalog"].includes(equityObserveScope) ||
		!recommendation ||
		typeof recommendation !== "object" ||
		Array.isArray(recommendation)
	)
		throw Error("Invalid equity observation settings");
	const r = recommendation as Partial<Recommendation>;
	const {
		profile = "balanced",
		limit = 6,
		minVolume24hUsdt = profile === "high_liquidity" ? 30000000 : 10000000,
		maxSpreadBps = 15,
		maxPerSector = 2,
		excludeLeveragedInverse = true,
		refresh = "manual",
	} = r;
	const normalized = {
		profile,
		limit,
		minVolume24hUsdt,
		maxSpreadBps,
		maxPerSector,
		excludeLeveragedInverse,
		refresh,
	};
	if (
		Object.keys(r).some((key) => !Object.hasOwn(normalized, key)) ||
		!["balanced", "high_liquidity", "momentum", "low_vol_etf"].includes(
			profile,
		) ||
		!Number.isInteger(limit) ||
		limit < 3 ||
		limit > 10 ||
		!Number.isFinite(minVolume24hUsdt) ||
		minVolume24hUsdt < 0 ||
		!Number.isFinite(maxSpreadBps) ||
		maxSpreadBps < 2 ||
		maxSpreadBps > 50 ||
		!Number.isInteger(maxPerSector) ||
		maxPerSector < 1 ||
		maxPerSector > limit ||
		typeof excludeLeveragedInverse !== "boolean" ||
		!["manual", "cycle"].includes(refresh)
	)
		throw Error("Invalid recommendation preferences");
	return {
		equityDiscoveryMode,
		equityObserveScope,
		recommendation: normalized,
	};
}
