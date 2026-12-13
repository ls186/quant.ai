import { createClient } from "../../database/runtimeClient";
import { getChinaTimeISO } from "../../utils/timeUtils";

const dbClient = createClient({
	url: process.env.DATABASE_URL || "file:./.voltagent/trading.db",
});

export interface AgentDecisionAuditInput {
	decision: string;
	marketAnalysis?: string;
	actionsTaken?: string;
	result?: string;
	accountValue?: number;
	positionsCount?: number;
	iteration?: number;
	timestamp?: string;
}

let ensurePromise: Promise<void> | null = null;

async function ensureAgentDecisionsAuditTable() {
	if (!ensurePromise) {
		ensurePromise = (async () => {
			await dbClient.execute(`
CREATE TABLE IF NOT EXISTS agent_decisions (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	timestamp TEXT NOT NULL,
	iteration INTEGER NOT NULL,
	market_analysis TEXT NOT NULL,
	decision TEXT NOT NULL,
	actions_taken TEXT NOT NULL,
	account_value REAL NOT NULL,
	positions_count INTEGER NOT NULL,
	result TEXT
)`);
			const columns = await dbClient.execute(
				"PRAGMA table_info(agent_decisions)",
			);
			const hasResult = columns.rows.some(
				(row) => String(row.name) === "result",
			);
			if (!hasResult) {
				await dbClient.execute(
					"ALTER TABLE agent_decisions ADD COLUMN result TEXT",
				);
			}
		})();
	}
	return ensurePromise;
}

export async function recordAgentDecisionAudit(
	input: AgentDecisionAuditInput,
): Promise<void> {
	await ensureAgentDecisionsAuditTable();
	const actionsTaken = input.actionsTaken || input.result || input.decision;
	await dbClient.execute({
		sql: `INSERT INTO agent_decisions
		      (timestamp, iteration, market_analysis, decision, actions_taken, account_value, positions_count, result)
		      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
		args: [
			input.timestamp || getChinaTimeISO(),
			Math.max(0, Math.floor(Number(input.iteration || 0))),
			input.marketAnalysis || input.decision,
			input.decision,
			actionsTaken,
			Number.isFinite(Number(input.accountValue))
				? Number(input.accountValue)
				: 0,
			Number.isFinite(Number(input.positionsCount))
				? Number(input.positionsCount)
				: 0,
			input.result || actionsTaken,
		],
	});
}
