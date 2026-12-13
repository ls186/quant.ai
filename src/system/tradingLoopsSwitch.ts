import { getRuntimeString } from "../utils/runtimeConfig";

export const TRADING_LOOPS_ENABLED_KEY = "TRADING_LOOPS_ENABLED";

function parseEnabled(value: unknown): boolean {
	const text = String(value ?? "false")
		.trim()
		.toLowerCase();
	return ["true", "1", "yes", "on"].includes(text);
}

/**
 * 中文注释：自动交易循环总开关。关闭后只阻止 AI 循环、信号监控和市场扫描循环，
 * 不关闭风控协调器、止损止盈等保护性监控。
 */
export async function isTradingLoopsEnabled(): Promise<boolean> {
	const value = await getRuntimeString(
		TRADING_LOOPS_ENABLED_KEY,
		process.env.TRADING_LOOPS_ENABLED || "false",
	);
	return parseEnabled(value);
}

export function isTradingLoopsEnabledValue(value: unknown): boolean {
	return parseEnabled(value);
}
