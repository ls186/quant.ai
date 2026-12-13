/**
 * 清理 Scanner 诊断数据。
 * 中文注释：默认 dry-run；真正删除必须显式传 --execute 或 --dry=false。
 *
 * 示例：
 *  - tsx --env-file=.env ./scripts/cleanup-signals.ts --days=30
 *  - tsx --env-file=.env ./scripts/cleanup-signals.ts --include-derived
 *  - tsx --env-file=.env ./scripts/cleanup-signals.ts --tables=scanner_gate_events --execute
 */
import "dotenv/config";
import { pathToFileURL } from "node:url";
import { createClient } from "@libsql/client";
import {
	type ScannerDataCleanupInput,
	cleanupScannerData,
} from "../src/scanner/utils/scannerDataCleanup";
import { createLogger } from "../src/utils/loggerUtils";

const logger = createLogger({ name: "cleanup-signals", level: "info" });

function parseBool(value: string | undefined): boolean | undefined {
	if (value === undefined) return undefined;
	const normalized = value.trim().toLowerCase();
	if (["1", "true", "yes", "y"].includes(normalized)) return true;
	if (["0", "false", "no", "n"].includes(normalized)) return false;
	return undefined;
}

function parseRetentionDays(value: string | undefined) {
	if (!value) return undefined;
	const result: Record<string, number> = {};
	for (const part of value.split(",")) {
		const [key, rawDays] = part.split(":");
		const days = Number(rawDays);
		if (key && Number.isFinite(days) && days > 0) result[key.trim()] = days;
	}
	return Object.keys(result).length > 0 ? result : undefined;
}

function parseArgs(): ScannerDataCleanupInput {
	const args = process.argv.slice(2);
	const flags: ScannerDataCleanupInput = { dry: true };
	for (const arg of args) {
		if (arg === "--all") flags.all = true;
		else if (arg === "--include-derived") flags.includeDerived = true;
		else if (arg === "--execute") flags.dry = false;
		else if (arg === "--dry") flags.dry = true;
		else if (arg.startsWith("--dry=")) {
			const parsed = parseBool(arg.split("=")[1]);
			if (parsed !== undefined) flags.dry = parsed;
		} else if (arg.startsWith("--days="))
			flags.days = Number(arg.split("=")[1]);
		else if (arg.startsWith("--symbol=")) flags.symbol = arg.split("=")[1];
		else if (arg.startsWith("--grade=")) flags.grade = arg.split("=")[1];
		else if (arg.startsWith("--tables=")) flags.tables = arg.split("=")[1];
		else if (arg.startsWith("--retentionDays=")) {
			flags.retentionDays = parseRetentionDays(arg.split("=")[1]);
		}
	}
	return flags;
}

async function main() {
	const flags = parseArgs();
	const dbUrl = process.env.DATABASE_URL || "file:./.voltagent/trading.db";
	const client = createClient({ url: dbUrl });

	try {
		logger.info(`连接数据库: ${dbUrl}`);
		const result = await cleanupScannerData(client, flags);
		logger.info(
			`匹配 ${result.matchedCount} 条，删除 ${result.deletedCount} 条，模式 ${result.mode}${result.dry ? " (dry-run)" : ""}`,
		);
		for (const table of result.tables) {
			logger.info(
				`${table.table}: 匹配 ${table.matchedCount}，删除 ${table.deletedCount}，窗口 ${table.mode}`,
			);
		}
		if (result.dry) {
			logger.info(
				"dry-run 模式未执行删除；传 --execute 或 --dry=false 才会真正删除",
			);
		}
	} catch (error: unknown) {
		const message = error instanceof Error ? error.message : String(error);
		logger.error(`清理失败: ${message}`);
		process.exitCode = 1;
	} finally {
		try {
			client.close();
		} catch {}
	}
}

if (import.meta.url === pathToFileURL(process.argv[1] || "").href) {
	main();
}
