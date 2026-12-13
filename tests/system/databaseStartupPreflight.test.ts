/**
 * 数据库启动预检测试（手动执行）。
 * 中文注释：验证冷部署缺少数据库文件时，会先创建目录和文件，并可继续执行 schema 初始化。
 */
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import { tmpdir } from "node:os";
import { createClient } from "@libsql/client";

function assert(condition: boolean, message: string) {
	if (!condition) throw new Error(message);
}

type SqlRow = Record<string, unknown>;

async function main() {
	const root = mkdtempSync(resolve(tmpdir(), "nof1_startup_preflight_"));
	const dbPath = resolve(root, "nested", "trading.db");
	const memoryPath = resolve(root, "nested", "trading-memory.db");

	process.env.DATABASE_URL = `file:${dbPath.replace(/\\/g, "/")}`;
	process.env.TRADING_MEMORY_DATABASE_URL = `file:${memoryPath.replace(/\\/g, "/")}`;
	process.env.INITIAL_BALANCE = "1000";
	process.env.EXCHANGE = "binance";

	await import("../../src/database/startupPreflight");

	assert(existsSync(dbPath), "主数据库文件应被启动预检创建");
	assert(existsSync(memoryPath), "VoltAgent memory 数据库文件应被启动预检创建");
	for (const url of [process.env.DATABASE_URL!, process.env.TRADING_MEMORY_DATABASE_URL!]) {
		const check = createClient({ url });
		try { assert((await check.execute("PRAGMA journal_mode")).rows[0].journal_mode === "wal", "业务初始化前两个数据库均应持久启用 WAL"); }
		finally { check.close(); }
	}

	const { initDatabase } = await import("../../src/database/init");
	await initDatabase({ exitOnError: false });

	const client = createClient({ url: process.env.DATABASE_URL });
	const positions = await client.execute(
		"SELECT name FROM sqlite_master WHERE type='table' AND name='positions'",
	);
	assert(positions.rows.length === 1, "初始化后应存在 positions 表");

	const account = await client.execute(
		"SELECT COUNT(*) AS count FROM account_history",
	);
	assert(
		Number((account.rows[0] as SqlRow | undefined)?.count || 0) >= 1,
		"初始化后应写入初始账户记录",
	);

	const runtimeDefaults = await client.execute({
		sql: "SELECT key, value FROM system_config WHERE key IN (?, ?, ?, ?) ORDER BY key",
		args: [
			"runtime:SCANNER_DIRECT_OPEN_S_POSITION_PERCENT",
			"runtime:TOKENIZED_EQUITY_ENABLED",
			"runtime:TIME_DECAY_ENABLED",
			"runtime:XSTOCKS_API_BASE_URL",
		],
	});
	const defaults = new Map(
		runtimeDefaults.rows.map((row) => {
			const item = row as SqlRow;
			return [String(item.key), String(item.value)];
		}),
	);
	assert(
		defaults.get("runtime:SCANNER_DIRECT_OPEN_S_POSITION_PERCENT") === "0.08",
		"初始化后应补齐扫描器直开 S 级默认仓位",
	);
	assert(
		defaults.get("runtime:TOKENIZED_EQUITY_ENABLED") === "false",
		"初始化后应补齐股票代币默认开关",
	);
	assert(
		defaults.get("runtime:TIME_DECAY_ENABLED") === "true",
		"初始化后应补齐时间衰减默认开关",
	);
	assert(
		defaults.get("runtime:XSTOCKS_API_BASE_URL") ===
			"https://api.xstocks.fi/api/v2",
		"初始化后应补齐 xStocks 默认 API 地址",
	);
	client.close();

	try {
		rmSync(root, { recursive: true, force: true });
	} catch {
		// 中文注释：Windows 下 LibSQL 文件句柄可能稍晚释放，清理失败不影响测试结论。
	}
	console.log("数据库启动预检测试通过");
}

main().catch((error) => {
	console.error("数据库启动预检测试失败:", error);
	process.exit(1);
});
