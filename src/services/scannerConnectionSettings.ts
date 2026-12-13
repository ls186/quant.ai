import { createClient } from "../database/runtimeClient";
import { type Client } from "@libsql/client";
import { scannerMarketSource } from "./scannerMarketSource";

export const SCANNER_CONNECTION_DEFAULTS = {
	SCANNER_MARKET_DATA_SOURCE: "execution",
	SCALP_DIAGNOSTICS_ENABLED: "false",
	SCANNER_EXECUTION_MAX_PRICE_DEVIATION_BPS: "20",
	SCANNER_EXECUTION_MAX_SPREAD_BPS: "3",
	SCANNER_EXECUTION_MIN_DEPTH_USDT: "100000",
} as const;
export type ConnectionKey = keyof typeof SCANNER_CONNECTION_DEFAULTS;
export function validateScannerConnectionSettings(
	input: Record<string, unknown>,
	exchange = process.env.EXCHANGE || "gate",
) {
	const result: Partial<Record<ConnectionKey, string>> = {};
	for (const [key, value] of Object.entries(input)) {
		if (!Object.prototype.hasOwnProperty.call(SCANNER_CONNECTION_DEFAULTS, key))
			throw new Error(`不支持的配置项：${key}`);
		if (!["string", "number", "boolean"].includes(typeof value))
			throw new Error(`配置值类型无效：${key}`);
		if (key !== "SCALP_DIAGNOSTICS_ENABLED" && typeof value === "boolean")
			throw new Error(`配置值类型无效：${key}`);
		const text = String(value);
		if (key === "SCANNER_MARKET_DATA_SOURCE") {
			if (
				text !== "execution" &&
				!(text === "binance_mainnet" && exchange.toLowerCase() === "binance")
			)
				throw new Error("当前交易所不支持所选行情源");
		} else if (key === "SCALP_DIAGNOSTICS_ENABLED") {
			if (!["true", "false"].includes(text))
				throw new Error("诊断开关必须为布尔值");
		} else {
			const max = key === "SCANNER_EXECUTION_MIN_DEPTH_USDT" ? 1e9 : 1000;
			if (
				!text.trim() ||
				!Number.isFinite(Number(value)) ||
				Number(value) <= 0 ||
				Number(value) > max
			)
				throw new Error(`参数超出范围：${key}`);
		}
		result[key as ConnectionKey] = text;
	}
	return result;
}
export async function readScannerConnectionSettings(db: Client) {
	const saved: Record<string, string> = {};
	for (const key of Object.keys(
		SCANNER_CONNECTION_DEFAULTS,
	) as ConnectionKey[]) {
		const row = await db.execute({
			sql: "SELECT value FROM system_config WHERE key=?",
			args: [`runtime:${key}`],
		});
		saved[key] = String(
			row.rows[0]?.value ??
				process.env[key] ??
				SCANNER_CONNECTION_DEFAULTS[key],
		);
	}
	const exchange = (process.env.EXCHANGE || "gate").toLowerCase();
	return {
		saved,
		exchange,
		executionEnvironment:
			process.env[`${exchange.toUpperCase()}_USE_TESTNET`] === "true"
				? "testnet"
				: "mainnet",
		activeSource: scannerMarketSource(),
		restartRequired: saved.SCANNER_MARKET_DATA_SOURCE !== scannerMarketSource(),
		publicMarketDescription:
			exchange === "okx"
				? "OKX 公共 REST / 公共 WebSocket 行情；模拟盘标记仅用于私有交易接口"
				: "行情源与下单环境分别显示；独立主网行情目前支持 Binance",
		independentExecutionGuardActive:
			exchange === "binance" && scannerMarketSource() === "binance_mainnet",
	};
}
export async function saveScannerConnectionSettings(
	db: Client,
	input: Record<string, unknown>,
) {
	const values = validateScannerConnectionSettings(input);
	const statements = Object.entries(values).map(([key, value]) => ({
		sql: "INSERT INTO system_config(key,value,updated_at) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at",
		args: [`runtime:${key}`, value!, new Date().toISOString()],
	}));
	if (statements.length) await db.batch(statements, "write");
	for (const [key, value] of Object.entries(values))
		if (key !== "SCANNER_MARKET_DATA_SOURCE") process.env[key] = value;
	return readScannerConnectionSettings(db);
}
export async function initializeScannerConnectionSettings() {
	const db = createClient({
		url: process.env.DATABASE_URL || "file:./.voltagent/trading.db",
	});
	try {
		const { saved } = await readScannerConnectionSettings(db);
		const values = validateScannerConnectionSettings(saved);
		for (const [key, value] of Object.entries(values)) process.env[key] = value;
	} finally {
		db.close();
	}
}
