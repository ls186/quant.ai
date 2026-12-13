/** Additional dashboard settings with validation shared by save and apply. */
export const DASHBOARD_SETTINGS = {
	AUTH_TOKEN_TTL_HOURS: { default: 24, min: 1 / 60, max: 720 },
	DECISION_MIN_INTERVAL_SECONDS: { default: 60, min: 1, max: 86400, integer: true },
	ENABLE_DATA_SIGNAL_RULES: { default: true },
	ENABLE_PRICE_SPIKE_RULE: { default: true },
	ENABLE_VOLUME_SPIKE_RULE: { default: true },
	ALLOW_TEXT_ALERT_FALLBACK: { default: false },
	ENABLE_AUTO_ALERT_FALLBACK: { default: false },
	SYMBOL_LOSS_COOLDOWN_ENABLED: { default: true },
	SYMBOL_SAME_SIDE_LOSS_COOLDOWN_MINUTES: { default: 120, min: 1, max: 10080 },
	SYMBOL_SAME_SIDE_LOSS_COOLDOWN_LEVEL3_MINUTES: { default: 360, min: 1, max: 10080 },
	SYMBOL_RECENT_LOSS_COOLDOWN_MINUTES: { default: 120, min: 1, max: 10080 },
	QUANT_ENTRY_QUOTE_MAX_AGE_MS: { default: 30000, min: 1000, max: 30000, integer: true },
	SCANNER_SIGNAL_WHIPSAW_GUARD_ENABLED: { default: true },
	SCANNER_SIGNAL_WHIPSAW_WINDOW_MINUTES: { default: 90, min: 1, max: 1440 },
	SCANNER_SIGNAL_WHIPSAW_COOLDOWN_MINUTES: { default: 120, min: 1, max: 10080 },
	SCANNER_SIGNAL_WHIPSAW_MIN_SIGNALS: { default: 4, min: 3, max: 30, integer: true },
	SCANNER_SIGNAL_WHIPSAW_MIN_FLIPS: { default: 3, min: 2, max: 29, integer: true },
	SCANNER_BRIDGE_WHIPSAW_GUARD_ENABLED: { default: true },
	SCANNER_BRIDGE_WHIPSAW_WINDOW_MINUTES: { default: 90, min: 15, max: 1440 },
	SCANNER_BRIDGE_WHIPSAW_MIN_SIGNALS: { default: 4, min: 3, max: 30, integer: true },
	SCANNER_BRIDGE_WHIPSAW_MIN_FLIPS: { default: 3, min: 2, max: 29, integer: true },
} satisfies Record<string, { default: number | boolean; min?: number; max?: number; integer?: boolean }>;

export function validateDashboardSettings(updates: Record<string, unknown>): string | undefined {
	for (const [key, rule] of Object.entries(DASHBOARD_SETTINGS)) {
		if (!(key in updates)) continue;
		const value = updates[key];
		if (typeof rule.default === "boolean") {
			if (![true, false, "true", "false"].includes(value as any)) return `${key} 必须为 true 或 false`;
		} else if ("min" in rule) {
			const num = Number(value);
			if (!["string", "number"].includes(typeof value) || String(value).trim() === "" ||
				!Number.isFinite(num) || num < rule.min || num > rule.max ||
				("integer" in rule && rule.integer && !Number.isInteger(num))) {
				return `${key} 必须为 ${rule.min}～${rule.max} 范围内的${"integer" in rule ? "整数" : "数值"}`;
			}
		}
	}
}
