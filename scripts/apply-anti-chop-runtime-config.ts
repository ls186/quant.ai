import { createClient } from "@libsql/client";

type DbClient = ReturnType<typeof createClient>;

const runtimePreset: Array<[string, string]> = [
	["runtime:RECENT_CLOSE_COOLDOWN_MINUTES", "45"],
	["runtime:SIGNAL_COOLDOWN_SECONDS", "180"],
	["runtime:DECISION_MIN_INTERVAL_SECONDS", "300"],
	["runtime:MAX_POSITIONS", "3"],
	["runtime:MAX_LEVERAGE", "10"],

	["runtime:SCANNER_MIN_GRADE", "S"],
	["runtime:SCANNER_BRIDGE_MIN_GRADE", "S"],
	["runtime:SCANNER_SIGNAL_COOLDOWN", "900000"],
	["runtime:SCANNER_DEDUP_COOLDOWN_MS", "1800000"],
	["runtime:SCANNER_DEDUP_MIN_SCORE_DELTA", "20"],
	["runtime:SCANNER_DEDUP_GRADE_UPGRADE_BYPASS", "false"],
	["runtime:SCANNER_AUTO_ENABLED", "true"],
	["runtime:SCANNER_AUTO_MIN_GRADE", "S"],
	["runtime:SCANNER_AUTO_FORWARD_TO_TRADING", "true"],
	["runtime:SCANNER_AUTO_CONFIDENCE_THRESHOLD", "0.88"],
	["runtime:SCANNER_AUTO_COOLDOWN_MS", "1800000"],
	["runtime:SCANNER_AUTO_RATE_LIMIT_PER_MINUTE", "1"],
	["runtime:SCANNER_AUTO_DRY_RUN_USE_LLM", "false"],
	["runtime:SCANNER_PRE_LLM_OPEN_GATE_ENABLED", "true"],
	["runtime:SCANNER_PRE_LLM_GATE_LEVERAGE", "5"],
	["runtime:SCANNER_PRE_LLM_GATE_AMOUNT_USDT", "100"],
	["runtime:SCANNER_DIRECT_OPEN_ENABLED", "false"],
	["runtime:SCANNER_DIRECT_OPEN_COOLDOWN_MS", "1800000"],

	["runtime:FORWARD_EVAL_ENABLED", "true"],
	["runtime:FORWARD_WAIT_AS_BLOCK", "true"],
	["runtime:FORWARD_MIN_WIN_PROBABILITY", "0.68"],
	["runtime:FORWARD_MIN_RISK_REWARD", "1.45"],
	["runtime:FORWARD_MAX_UNCERTAINTY", "0.48"],
	[
		"runtime:FORWARD_REGIME_THRESHOLDS",
		JSON.stringify({
			range: { minWinProbability: 0.7, minRiskReward: 1.55, maxUncertainty: 0.44 },
			breakout: { minWinProbability: 0.66, minRiskReward: 1.35, maxUncertainty: 0.5 },
			fake_breakout_risk: { minWinProbability: 0.72, minRiskReward: 1.7, maxUncertainty: 0.4 },
			high_volatility: { minWinProbability: 0.68, minRiskReward: 1.5, maxUncertainty: 0.46 },
			low_liquidity: { minWinProbability: 0.74, minRiskReward: 1.8, maxUncertainty: 0.38 },
			unclear: { minWinProbability: 0.7, minRiskReward: 1.6, maxUncertainty: 0.42 },
		}),
	],

	["runtime:SCANNER_LLM_TRIGGER_MIN_GRADE", "S"],
	["runtime:SCANNER_LLM_REVIEW_HIGH_VALUE_ONLY", "true"],
	["runtime:SCANNER_LLM_REVIEW_MIN_FORWARD_WIN_PROBABILITY", "0.68"],
	["runtime:SCANNER_LLM_REVIEW_MIN_RISK_REWARD", "1.45"],
	["runtime:SCANNER_LLM_REVIEW_MAX_UNCERTAINTY", "0.48"],
	["runtime:SCANNER_LLM_REVIEW_REQUIRE_FORWARD_PASS", "true"],

	["runtime:ENABLE_REGIME_GATE", "true"],
	["runtime:REGIME_SCORE_THRESHOLD", "60"],
	["runtime:OPEN_MAX_SPREAD", "0.8"],
	["runtime:OPEN_LIQUIDITY_DEPTH_MULTIPLIER", "8"],
	["runtime:SCANNER_DIRECT_OPEN_DEPTH_MULTIPLIER", "4"],
	["runtime:OPEN_SLIPPAGE_WARN_PERCENT", "0.8"],
	["runtime:OPEN_SLIPPAGE_ROLLBACK_PERCENT", "0.6"],
	["runtime:ANTI_CHASE_MODE", "block"],
	["runtime:ANTI_CHASE_EMA_DEVIATION_PCT", "1.5"],
	["runtime:ANTI_CHASE_CONSECUTIVE_MOVE_PCT", "2.2"],
	["runtime:PROBE_IN_CHOP_ENABLED", "false"],
	["runtime:CHOP_HIGH_SCORE_ENABLED", "false"],
	["runtime:CHOP_HIGH_SCORE_MIN", "90"],
	["runtime:CHOP_HIGH_SCORE_CAP_PERCENT", "0.03"],
	["runtime:CHOP_HIGH_SCORE_MAX_LEVERAGE", "2"],

	["runtime:SYMBOL_LOSS_COOLDOWN_ENABLED", "true"],
	["runtime:SYMBOL_SAME_SIDE_LOSS_COOLDOWN_MINUTES", "120"],
	["runtime:SYMBOL_SAME_SIDE_LOSS_COOLDOWN_LEVEL3_MINUTES", "360"],
	["runtime:SYMBOL_RECENT_LOSS_COOLDOWN_MINUTES", "120"],
	["runtime:SCANNER_SIGNAL_WHIPSAW_GUARD_ENABLED", "true"],
	["runtime:SCANNER_SIGNAL_WHIPSAW_WINDOW_MINUTES", "90"],
	["runtime:SCANNER_SIGNAL_WHIPSAW_COOLDOWN_MINUTES", "120"],
	["runtime:SCANNER_SIGNAL_WHIPSAW_MIN_SIGNALS", "4"],
	["runtime:SCANNER_SIGNAL_WHIPSAW_MIN_FLIPS", "3"],
	["runtime:SCANNER_BRIDGE_WHIPSAW_GUARD_ENABLED", "true"],
	["runtime:SCANNER_BRIDGE_WHIPSAW_WINDOW_MINUTES", "90"],
	["runtime:SCANNER_BRIDGE_WHIPSAW_MIN_SIGNALS", "4"],
	["runtime:SCANNER_BRIDGE_WHIPSAW_MIN_FLIPS", "3"],
	["runtime:EXECUTION_MARKET_GATE_ENABLED", "true"],
	["runtime:EXECUTION_CHOP_ADX_BLOCK_BELOW", "18"],
	["runtime:EXECUTION_BREAKOUT_MIN_REALTIME_VOLUME_RATIO", "1.2"],
	["runtime:EXECUTION_SHORT_RSI7_FLOOR", "35"],
	["runtime:EXECUTION_LONG_RSI7_CEILING", "65"],
	["runtime:EXECUTION_MARKET_GATE_RETRY_MINUTES", "30"],
];

async function setKV(db: DbClient, key: string, value: string) {
	const now = new Date().toISOString();
	await db.execute({
		sql: "INSERT OR REPLACE INTO system_config (key, value, updated_at) VALUES (?, ?, ?)",
		args: [key, value, now],
	});
}

async function main() {
	const dryRun = process.argv.includes("--dry-run");
	const db = createClient({ url: process.env.DATABASE_URL || "file:./.voltagent/trading.db" });

	for (const [key, value] of runtimePreset) {
		if (dryRun) {
			console.log(`${key} = ${value}`);
			continue;
		}
		await setKV(db, key, value);
	}

	console.log(
		dryRun
			? `已预览震荡防守运行时模板，共 ${runtimePreset.length} 项。`
			: `已应用震荡防守运行时模板，共 ${runtimePreset.length} 项。`,
	);
}

main().catch((error) => {
	console.error(error);
	process.exit(1);
});
