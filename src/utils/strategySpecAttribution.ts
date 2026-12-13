/**
 * StrategySpec 归因工具。
 *
 * 中文注释：交易、前瞻样本和信号后验都可以在写入时挂到当时生效的 StrategySpec 应用，
 * 后续查询优先使用强关联，旧数据再回退到应用时间窗口。
 */
import type { Client } from "@libsql/client";

export type StrategySpecAttributionTable =
	| "trades"
	| "signal_reflections"
	| "scanner_forward_evaluations";

const ATTRIBUTION_COLUMNS: Array<[string, string]> = [
	["strategy_spec_id", "INTEGER"],
	["strategy_spec_hash", "TEXT"],
	["strategy_spec_application_id", "INTEGER"],
	["strategy_spec_applied_at", "TEXT"],
];

async function tableExists(client: Pick<Client, "execute" | "executeMultiple">, table: string): Promise<boolean> {
	const result = await client.execute({
		sql: "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1",
		args: [table],
	});
	return result.rows.length > 0;
}

async function getColumnNames(client: Pick<Client, "execute" | "executeMultiple">, table: string): Promise<Set<string>> {
	const result = await client.execute({
		sql: `PRAGMA table_info(${table})`,
		args: [],
	});
	return new Set(result.rows.map((row: any) => String(row.name)));
}

function isDuplicateColumnError(error: unknown, columnName: string): boolean {
	const message = String((error as any)?.message || error).toLowerCase();
	return message.includes("duplicate column name") && message.includes(columnName.toLowerCase());
}

async function addAttributionColumns(client: Pick<Client, "execute" | "executeMultiple">, table: StrategySpecAttributionTable): Promise<void> {
	const existing = await getColumnNames(client, table);
	for (const [name, definition] of ATTRIBUTION_COLUMNS) {
		if (existing.has(name)) continue;
		try {
			await client.execute({
				sql: `ALTER TABLE ${table} ADD COLUMN ${name} ${definition}`,
				args: [],
			});
		} catch (error) {
			if (isDuplicateColumnError(error, name)) {
				const refreshed = await getColumnNames(client, table);
				if (refreshed.has(name)) {
					existing.add(name);
					continue;
				}
			}
			throw error;
		}
		existing.add(name);
	}
}

async function ensureTradesTrigger(client: Pick<Client, "execute" | "executeMultiple">): Promise<void> {
	await client.execute(`
CREATE TRIGGER IF NOT EXISTS trg_trades_strategy_spec_after_insert
AFTER INSERT ON trades
WHEN NEW.strategy_spec_id IS NULL
BEGIN
  UPDATE trades
  SET
    strategy_spec_id = (
      SELECT strategy_spec_id
      FROM strategy_spec_applications
      WHERE strftime('%s', created_at) <= strftime('%s', NEW.timestamp)
      ORDER BY strftime('%s', created_at) DESC, id DESC
      LIMIT 1
    ),
    strategy_spec_hash = (
      SELECT strategy_spec_hash
      FROM strategy_spec_applications
      WHERE strftime('%s', created_at) <= strftime('%s', NEW.timestamp)
      ORDER BY strftime('%s', created_at) DESC, id DESC
      LIMIT 1
    ),
    strategy_spec_application_id = (
      SELECT id
      FROM strategy_spec_applications
      WHERE strftime('%s', created_at) <= strftime('%s', NEW.timestamp)
      ORDER BY strftime('%s', created_at) DESC, id DESC
      LIMIT 1
    ),
    strategy_spec_applied_at = (
      SELECT created_at
      FROM strategy_spec_applications
      WHERE strftime('%s', created_at) <= strftime('%s', NEW.timestamp)
      ORDER BY strftime('%s', created_at) DESC, id DESC
      LIMIT 1
    )
  WHERE id = NEW.id;
END;
`);
}

async function ensureSignalReflectionTrigger(client: Pick<Client, "execute" | "executeMultiple">): Promise<void> {
	await client.execute(`
CREATE TRIGGER IF NOT EXISTS trg_signal_reflections_strategy_spec_after_insert
AFTER INSERT ON signal_reflections
WHEN NEW.strategy_spec_id IS NULL
BEGIN
  UPDATE signal_reflections
  SET
    strategy_spec_id = (
      SELECT strategy_spec_id
      FROM strategy_spec_applications
      WHERE strftime('%s', created_at) <= CAST(NEW.signal_timestamp / 1000 AS INTEGER)
      ORDER BY strftime('%s', created_at) DESC, id DESC
      LIMIT 1
    ),
    strategy_spec_hash = (
      SELECT strategy_spec_hash
      FROM strategy_spec_applications
      WHERE strftime('%s', created_at) <= CAST(NEW.signal_timestamp / 1000 AS INTEGER)
      ORDER BY strftime('%s', created_at) DESC, id DESC
      LIMIT 1
    ),
    strategy_spec_application_id = (
      SELECT id
      FROM strategy_spec_applications
      WHERE strftime('%s', created_at) <= CAST(NEW.signal_timestamp / 1000 AS INTEGER)
      ORDER BY strftime('%s', created_at) DESC, id DESC
      LIMIT 1
    ),
    strategy_spec_applied_at = (
      SELECT created_at
      FROM strategy_spec_applications
      WHERE strftime('%s', created_at) <= CAST(NEW.signal_timestamp / 1000 AS INTEGER)
      ORDER BY strftime('%s', created_at) DESC, id DESC
      LIMIT 1
    )
  WHERE signal_id = NEW.signal_id;
END;
`);
}

async function ensureForwardEvaluationTrigger(client: Pick<Client, "execute" | "executeMultiple">): Promise<void> {
	await client.execute(`
CREATE TRIGGER IF NOT EXISTS trg_scanner_forward_evaluations_strategy_spec_after_insert
AFTER INSERT ON scanner_forward_evaluations
WHEN NEW.strategy_spec_id IS NULL
BEGIN
  UPDATE scanner_forward_evaluations
  SET
    strategy_spec_id = (
      SELECT strategy_spec_id
      FROM strategy_spec_applications
      WHERE strftime('%s', created_at) <= CAST(NEW.timestamp / 1000 AS INTEGER)
      ORDER BY strftime('%s', created_at) DESC, id DESC
      LIMIT 1
    ),
    strategy_spec_hash = (
      SELECT strategy_spec_hash
      FROM strategy_spec_applications
      WHERE strftime('%s', created_at) <= CAST(NEW.timestamp / 1000 AS INTEGER)
      ORDER BY strftime('%s', created_at) DESC, id DESC
      LIMIT 1
    ),
    strategy_spec_application_id = (
      SELECT id
      FROM strategy_spec_applications
      WHERE strftime('%s', created_at) <= CAST(NEW.timestamp / 1000 AS INTEGER)
      ORDER BY strftime('%s', created_at) DESC, id DESC
      LIMIT 1
    ),
    strategy_spec_applied_at = (
      SELECT created_at
      FROM strategy_spec_applications
      WHERE strftime('%s', created_at) <= CAST(NEW.timestamp / 1000 AS INTEGER)
      ORDER BY strftime('%s', created_at) DESC, id DESC
      LIMIT 1
    )
  WHERE id = NEW.id;
END;
`);
}

async function ensureAttributionTrigger(client: Pick<Client, "execute" | "executeMultiple">, table: StrategySpecAttributionTable): Promise<void> {
	if (!(await tableExists(client, "strategy_spec_applications"))) return;
	if (table === "trades") await ensureTradesTrigger(client);
	if (table === "signal_reflections") await ensureSignalReflectionTrigger(client);
	if (table === "scanner_forward_evaluations") await ensureForwardEvaluationTrigger(client);
}

export async function ensureStrategySpecAttribution(
	client: Pick<Client, "execute" | "executeMultiple">,
	tables: StrategySpecAttributionTable[] = ["trades", "signal_reflections", "scanner_forward_evaluations"],
): Promise<void> {
	for (const table of tables) {
		if (!(await tableExists(client, table))) continue;
		await addAttributionColumns(client, table);
		await ensureAttributionTrigger(client, table);
		await client.execute({
			sql: `CREATE INDEX IF NOT EXISTS idx_${table}_strategy_spec ON ${table}(strategy_spec_id)`,
			args: [],
		});
		await client.execute({
			sql: `CREATE INDEX IF NOT EXISTS idx_${table}_strategy_spec_app ON ${table}(strategy_spec_application_id)`,
			args: [],
		});
	}
}

export async function backfillStrategySpecAttribution(
	client: Pick<Client, "execute" | "executeMultiple">,
	tables: StrategySpecAttributionTable[] = ["trades", "signal_reflections", "scanner_forward_evaluations"],
): Promise<void> {
	if (!(await tableExists(client, "strategy_spec_applications"))) return;
	await ensureStrategySpecAttribution(client, tables);
	for (const table of tables) {
		if (!(await tableExists(client, table))) continue;
		if (table === "trades") {
			await client.execute(`
UPDATE trades
SET
  strategy_spec_id = (
    SELECT strategy_spec_id
    FROM strategy_spec_applications
    WHERE strftime('%s', created_at) <= strftime('%s', trades.timestamp)
    ORDER BY strftime('%s', created_at) DESC, id DESC
    LIMIT 1
  ),
  strategy_spec_hash = (
    SELECT strategy_spec_hash
    FROM strategy_spec_applications
    WHERE strftime('%s', created_at) <= strftime('%s', trades.timestamp)
    ORDER BY strftime('%s', created_at) DESC, id DESC
    LIMIT 1
  ),
  strategy_spec_application_id = (
    SELECT id
    FROM strategy_spec_applications
    WHERE strftime('%s', created_at) <= strftime('%s', trades.timestamp)
    ORDER BY strftime('%s', created_at) DESC, id DESC
    LIMIT 1
  ),
  strategy_spec_applied_at = (
    SELECT created_at
    FROM strategy_spec_applications
    WHERE strftime('%s', created_at) <= strftime('%s', trades.timestamp)
    ORDER BY strftime('%s', created_at) DESC, id DESC
    LIMIT 1
  )
WHERE strategy_spec_application_id IS NULL;
`);
		} else {
			const timeColumn = table === "signal_reflections" ? "signal_timestamp" : "timestamp";
			const idColumn = table === "signal_reflections" ? "signal_id" : "id";
			await client.execute(`
UPDATE ${table}
SET
  strategy_spec_id = (
    SELECT strategy_spec_id
    FROM strategy_spec_applications
    WHERE strftime('%s', created_at) <= CAST(${table}.${timeColumn} / 1000 AS INTEGER)
    ORDER BY strftime('%s', created_at) DESC, id DESC
    LIMIT 1
  ),
  strategy_spec_hash = (
    SELECT strategy_spec_hash
    FROM strategy_spec_applications
    WHERE strftime('%s', created_at) <= CAST(${table}.${timeColumn} / 1000 AS INTEGER)
    ORDER BY strftime('%s', created_at) DESC, id DESC
    LIMIT 1
  ),
  strategy_spec_application_id = (
    SELECT id
    FROM strategy_spec_applications
    WHERE strftime('%s', created_at) <= CAST(${table}.${timeColumn} / 1000 AS INTEGER)
    ORDER BY strftime('%s', created_at) DESC, id DESC
    LIMIT 1
  ),
  strategy_spec_applied_at = (
    SELECT created_at
    FROM strategy_spec_applications
    WHERE strftime('%s', created_at) <= CAST(${table}.${timeColumn} / 1000 AS INTEGER)
    ORDER BY strftime('%s', created_at) DESC, id DESC
    LIMIT 1
  )
WHERE strategy_spec_application_id IS NULL AND ${idColumn} IS NOT NULL;
`);
		}
	}
}
