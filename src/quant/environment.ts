import { createHash } from "node:crypto";
import type { Client } from "@libsql/client";
import type { QuantConfig } from "./strategies";

export type QuantEnvironment = { exchange: "binance" | "okx" | "gate"; network: "testnet" | "live"; account: string; id: string };

/** Never persist keys. An explicit account ID survives key rotation; otherwise isolate by key fingerprint. */
export function quantEnvironment(): QuantEnvironment {
	const exchange = (process.env.EXCHANGE || "gate").toLowerCase();
	if (exchange !== "binance" && exchange !== "okx" && exchange !== "gate") throw new Error("不支持的量化交易所");
	const network = process.env[`${exchange.toUpperCase()}_USE_TESTNET`] === "true" ? "testnet" : "live";
	const identity = process.env.TRADING_ACCOUNT_ID || process.env[`${exchange.toUpperCase()}_API_KEY`];
	const account = identity ? createHash("sha256").update(`${exchange}:${identity}`).digest("hex").slice(0, 24) : "unconfigured";
	return { exchange, network, account, id: `${exchange}:${network}:${account}` };
}

export function assertQuantEnvironment(execution: QuantConfig["execution"], expected?: string) {
	const environment = quantEnvironment();
	if (execution !== "paper") {
		if (environment.network !== execution) throw new Error(`量化选择 ${execution}，但当前交易所连接为 ${environment.network}，禁止跨环境下单`);
		if (environment.account === "unconfigured") throw new Error("量化实际执行缺少交易账户配置");
		if (execution === "live" && process.env[`${environment.exchange.toUpperCase()}_USE_TESTNET`] !== "false")
			throw new Error("正式盘要求明确配置对应交易所 USE_TESTNET=false");
	}
	if (expected && expected !== environment.id) throw new Error("交易环境或账户已变化，本批次禁止继续开仓");
	return environment;
}

/** One execution DB belongs to one account/network. Never relabel historical testnet fills as live. */
export async function bindQuantEnvironment(db: Client, execution: QuantConfig["execution"]) {
	const environment = assertQuantEnvironment(execution);
	if (execution === "paper") return environment;
	const key = "quant:execution_environment";
	const existing = await db.execute({ sql: "SELECT value FROM system_config WHERE key=?", args: [key] });
	if (!existing.rows.length) {
		const history = await db.execute("SELECT DISTINCT execution FROM quant_events WHERE execution<>'paper'");
		if (history.rows.some(row => row.execution !== execution)) throw new Error("数据库已有其他执行环境的量化记录，请使用该账户/环境的独立 DATABASE_URL");
		// Old live positions have no network/account attribution. Require reconciliation before adopting them.
		if (execution === "live") {
			const table = await db.execute("SELECT name FROM sqlite_master WHERE type='table' AND name='positions'");
			if (table.rows.length) {
				const positions = await db.execute("SELECT COUNT(*) AS n FROM positions WHERE ABS(CAST(quantity AS REAL))>0");
				if (Number(positions.rows[0].n)) throw new Error("首次绑定正式量化账户前存在未归属环境的持仓，请先完成账户与持仓核对");
			}
		}
		await db.execute({ sql: "INSERT OR IGNORE INTO system_config(key,value,updated_at) VALUES(?,?,?)", args: [key, JSON.stringify(environment), new Date().toISOString()] });
	}
	const stored = await db.execute({ sql: "SELECT value FROM system_config WHERE key=?", args: [key] });
	if (JSON.parse(String(stored.rows[0]?.value)).id !== environment.id)
		throw new Error("当前交易账户/环境与量化账本绑定不一致，请使用对应的独立 DATABASE_URL");
	return environment;
}
