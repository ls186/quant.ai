/** Safe retention CLI: no exchange imports, preview by default, explicit --execute to delete. */
import 'dotenv/config';
import { createClient } from '../src/database/runtimeClient';
import { cleanupRetainedData, prepareRetentionIndexes, readRetentionConfig } from '../src/database/dataRetention';
import { createLogger } from '../src/utils/loggerUtils';

const logger = createLogger({ name: 'cleanup-process-data', level: 'info' });
const flags = process.argv.slice(2);
if (flags.some(flag => !['--execute', '--prepare-indexes'].includes(flag)) || (flags.includes('--execute') && flags.includes('--prepare-indexes'))) {
  logger.error('Usage: npm run db:cleanup:process -- [--execute | --prepare-indexes]');
  process.exitCode = 1;
} else {
  try {
    const db = createClient({ url: process.env.DATABASE_URL || 'file:./.voltagent/trading.db' });
    try {
      // Match startup precedence on this same connection. A lower-priority
      // value may be invalid but superseded by a valid persisted setting.
      const settings = {...process.env};
      if ((await db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='system_config'")).rows.length) {
        const saved = await db.execute(`SELECT key,value FROM system_config
          WHERE key GLOB 'startup:DATA_RETENTION_*' OR key GLOB 'runtime:DATA_RETENTION_*' ORDER BY key`);
        // ORDER BY key applies runtime: first, then startup:.
        for (const row of saved.rows) settings[String(row.key).slice(8)] = String(row.value);
      }
      // Only the optional table override supports an explicit empty reset.
      if (settings.DATA_RETENTION_TABLE_DAYS === '') delete settings.DATA_RETENTION_TABLE_DAYS;
      const config = readRetentionConfig(settings);
      if (flags.includes('--prepare-indexes')) {
        await prepareRetentionIndexes(db, config);
        logger.info('数据保留索引已准备，未删除数据；后续新建的可选表需再次准备索引。');
      } else {
        const result = await cleanupRetainedData(db, config, { dry: !flags.includes('--execute') });
        logger.info(JSON.stringify({ gateDays: config.gateDays, snapshotDays: config.snapshotDays, processDays: config.processDays, evaluationDays: config.evaluationDays, tableDays: config.tableDays, enabled: config.enabled, ...result }));
        if (result.errors.length) process.exitCode = 1;
      }
    } finally { db.close(); }
  } catch (error) {
    logger.error(`数据保留清理失败: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
