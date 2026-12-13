/**
 * 数据库迁移辅助工具
 *
 * 中文注释：这里提供轻量级版本记录，避免线上数据库结构和代码预期悄悄漂移。
 * 迁移函数必须保持幂等：重复执行不能破坏已有数据。
 */
import type { Client } from "@libsql/client";
import { createLogger } from "../utils/loggerUtils";

const logger = createLogger({
	name: "database-migrations",
	level: "info",
});

export interface MigrationDefinition {
	id: string;
	description: string;
	checksum: string;
	up: (client: MigrationConnection) => Promise<void>;
}

export type MigrationConnection = Pick<Client, 'execute' | 'executeMultiple'>;

export const CREATE_SCHEMA_MIGRATIONS_SQL = `
CREATE TABLE IF NOT EXISTS schema_migrations (
  id TEXT PRIMARY KEY,
  description TEXT NOT NULL,
  checksum TEXT NOT NULL,
  applied_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_schema_migrations_applied_at ON schema_migrations(applied_at DESC);
`;

export async function ensureMigrationTable(client: MigrationConnection): Promise<void> {
	await client.executeMultiple(CREATE_SCHEMA_MIGRATIONS_SQL);
}

export async function isMigrationApplied(
	client: MigrationConnection,
	id: string,
): Promise<boolean> {
	await ensureMigrationTable(client);
	const result = await client.execute({
		sql: "SELECT id FROM schema_migrations WHERE id = ? LIMIT 1",
		args: [id],
	});
	return result.rows.length > 0;
}

export async function recordMigration(
	client: MigrationConnection,
	migration: Omit<MigrationDefinition, "up">,
): Promise<void> {
	await ensureMigrationTable(client);
	await client.execute({
		sql: `INSERT INTO schema_migrations (id, description, checksum, applied_at)
          VALUES (?, ?, ?, ?)
          ON CONFLICT(id) DO NOTHING`,
		args: [
			migration.id,
			migration.description,
			migration.checksum,
			new Date().toISOString(),
		],
	});
	const recorded = await client.execute({sql:'SELECT checksum FROM schema_migrations WHERE id=?',args:[migration.id]});
	if (recorded.rows[0]?.checksum !== migration.checksum) throw new Error(`migration_checksum_mismatch:${migration.id}`);
}

export async function runMigration(
	client: Client,
	migration: MigrationDefinition,
): Promise<"applied" | "skipped"> {
	await ensureMigrationTable(client);
	const transaction = await client.transaction('write');
	try {
		const applied = await transaction.execute({sql:'SELECT checksum FROM schema_migrations WHERE id=?',args:[migration.id]});
		if (applied.rows.length) {
			if (applied.rows[0].checksum !== migration.checksum) throw new Error(`migration_checksum_mismatch:${migration.id}`);
			await transaction.commit();
			logger.info(`跳过已执行迁移: ${migration.id}`);
			return 'skipped';
		}
		logger.info(`执行数据库迁移: ${migration.id} - ${migration.description}`);
		await migration.up(transaction);
		await recordMigration(transaction, migration);
		await transaction.commit();
		logger.info(`数据库迁移完成: ${migration.id}`);
		return 'applied';
	} catch (error) {
		if (!transaction.closed) await transaction.rollback();
		throw error;
	} finally { transaction.close(); }
}

export async function getAppliedMigrations(client: Client): Promise<
	Array<{
		id: string;
		description: string;
		checksum: string;
		applied_at: string;
	}>
> {
	await ensureMigrationTable(client);
	const result = await client.execute({
		sql: "SELECT id, description, checksum, applied_at FROM schema_migrations ORDER BY applied_at ASC",
		args: [],
	});
	return result.rows.map((row) => ({
		id: String(row.id),
		description: String(row.description),
		checksum: String(row.checksum),
		applied_at: String(row.applied_at),
	}));
}
