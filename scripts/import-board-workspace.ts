// Offline, one-shot import from a consistent backup. Never open the source for writes.
import { closeSync, existsSync, openSync } from "node:fs";
import { resolve } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { fileURLToPath } from "node:url";
import type { Client, InStatement } from "@libsql/client";
import { ensureConfigTable, ensureReportStorage, ensureResearchRunStorage } from "../src/services/marketBoards/boardSchema";

const TABLES = [
	"system_config", "market_board_ai_reports", "board_research_observations", "board_research_manifests",
	"board_research_watchlist", "board_research_alert_events", "board_research_runs", "board_research_outcomes",
] as const;
const OWNER = "dashboard-admin";

export async function importBoardWorkspace(backup: string, destination: string) {
	if (existsSync(destination)) throw new Error("Output already exists");
	const source = new DatabaseSync(backup, { readOnly: true });
	const dest = new DatabaseSync(":memory:");
	const counts: Record<string, number> = {};
	let skippedReports = 0;
	try {
		// Only schema initialization uses this adapter. No application or exchange runtime is loaded.
		const schema = {
			async execute(stmt: InStatement) {
				const { sql, args = [] } = typeof stmt === "string" ? { sql: stmt } : stmt;
				if (!Array.isArray(args)) throw new Error("Unsupported schema arguments");
				return { rows: dest.prepare(sql).all(...args as SQLInputValue[]) };
			},
		} as Pick<Client, "execute">;
		await ensureConfigTable(schema);
		await ensureReportStorage(schema);
		await ensureResearchRunStorage(schema);
		source.exec("BEGIN");
		const exists = source.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?");
		for (const table of TABLES) {
			if (!exists.get(table)) continue;
			const fields = dest.prepare(`PRAGMA table_info(${table})`).all().map(c => String(c.name));
			const insert = dest.prepare(`INSERT INTO ${table} (${fields.join(",")}) VALUES (${fields.map(() => "?").join(",")})`);
			const where = table === "system_config" ? " WHERE key='market_boards:presets'"
				: table === "market_board_ai_reports" ? "" : " WHERE principal_key='dashboard-admin'";
			counts[table] = 0;
			for (const row of source.prepare(`SELECT * FROM ${table}${where}`).iterate()) {
				if (table === "market_board_ai_reports") {
					const report = JSON.parse(String(row.report_json));
					if (!report || report.id !== row.id || (report.principalKey != null && report.principalKey !== OWNER)
						|| (row.principal_key != null && row.principal_key !== OWNER)) {
						skippedReports++;
						continue;
					}
					// Phase 1 predated principal keys and had a single dashboard owner.
					row.principal_key = OWNER;
					row.report_json = JSON.stringify({ ...report, principalKey: OWNER });
				}
				insert.run(...fields.map(f => row[f] ?? null));
				counts[table]++;
			}
		}
		source.exec("COMMIT");
		if (!Object.values(counts).some(Boolean)) throw new Error("No dashboard board records found");
		if (dest.prepare("PRAGMA quick_check").get()?.quick_check !== "ok") throw new Error("Board validation failed");
		// Refuse replacement even if a concurrent process created the destination after our first check.
		closeSync(openSync(destination, "wx", 0o600));
		dest.prepare("VACUUM INTO ?").run(resolve(destination));
		return { counts, skippedReports };
	} finally {
		dest.close();
		source.close();
	}
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	const [, , source, output] = process.argv;
	if (!source || !output) throw new Error("Usage: node --import tsx scripts/import-board-workspace.ts <offline-backup> <new-board-file>");
	console.log(JSON.stringify(await importBoardWorkspace(source, output)));
}
