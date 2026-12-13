import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const DEFAULT_DATABASE_URL = "file:./.voltagent/trading.db";
export const DEFAULT_MEMORY_DATABASE_URL =
	"file:./.voltagent/trading-memory.db";

export function getPrimaryDatabaseUrl(): string {
	return process.env.DATABASE_URL || DEFAULT_DATABASE_URL;
}

export function getTradingMemoryDatabaseUrl(): string {
	return (
		process.env.TRADING_MEMORY_DATABASE_URL ||
		process.env.VOLTAGENT_MEMORY_DATABASE_URL ||
		DEFAULT_MEMORY_DATABASE_URL
	);
}

export function resolveFileDatabasePath(dbUrl: string): string | null {
	if (!dbUrl.startsWith("file:")) return null;
	if (dbUrl === "file::memory:" || dbUrl === ":memory:") return null;
	if (dbUrl.startsWith("file://")) {
		return fileURLToPath(dbUrl);
	}
	const rawPath = dbUrl.replace(/^file:/, "");
	if (!rawPath || rawPath === ":memory:") return null;
	return path.resolve(rawPath);
}

export function ensureFileDatabasePathSync(dbUrl: string): string | null {
	const dbFile = resolveFileDatabasePath(dbUrl);
	if (!dbFile) return null;

	const dir = path.dirname(dbFile);
	if (!existsSync(dir)) {
		mkdirSync(dir, { recursive: true });
	}
	if (!existsSync(dbFile)) {
		writeFileSync(dbFile, "", { flag: "a" });
	}
	return dbFile;
}

export function ensureRuntimeDatabaseFilesSync(): void {
	ensureFileDatabasePathSync(getPrimaryDatabaseUrl());
	ensureFileDatabasePathSync(getTradingMemoryDatabaseUrl());
}
