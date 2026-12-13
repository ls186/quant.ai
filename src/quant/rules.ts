/** AI may select a reviewed entry filter profile; exit and account risk limits are not adjustable. */
export const QUANT_RULE_PROFILES = {
	standard: { pullbackVolume: 0.8, reversionDeviation: 1.5, breakoutVolume: 1.3, breakoutRange: 0.04, breakoutRangeAtr: 8 },
	selective: { pullbackVolume: 1, reversionDeviation: 2, breakoutVolume: 1.8, breakoutRange: 0.03, breakoutRangeAtr: 6 },
} as const;
export type QuantRuleProfile = keyof typeof QUANT_RULE_PROFILES;
export type QuantEntryRules = { -readonly [K in keyof typeof QUANT_RULE_PROFILES.standard]: number };

/** Research may tighten entry filters only. No exit, leverage or account fields are accepted. */
export function validateResearchRules(input: unknown): QuantEntryRules {
	if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("入场规则必须为对象");
	const value = input as Record<string, unknown>;
	const limits = { pullbackVolume: [0.8, 3], reversionDeviation: [1.5, 3], breakoutVolume: [1.3, 4], breakoutRange: [0.005, 0.04], breakoutRangeAtr: [1,8] } as const;
	if (![4,5].includes(Object.keys(value).length) || Object.keys(value).some(key => !Object.hasOwn(limits, key))) throw new Error("只能设置白名单入场参数");
	const rules = {} as QuantEntryRules;
	for (const key of Object.keys(limits) as Array<keyof QuantEntryRules>) {
		const n = key === "breakoutRangeAtr" ? (value[key] ?? 8) : value[key], [min, max] = limits[key];
		if (typeof n !== "number" || !Number.isFinite(n) || n < min || n > max) throw new Error(`规则参数超出边界：${key}`);
		rules[key] = n;
	}
	return rules;
}

export function isQuantRuleProfile(value: unknown): value is QuantRuleProfile {
	return typeof value === "string" && Object.hasOwn(QUANT_RULE_PROFILES, value);
}
