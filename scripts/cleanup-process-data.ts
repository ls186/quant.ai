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
  // Validate before opening a database; typoed windows must never cause deletion.
  try {
    readRetentionConfig();
    const db = createClient({ url: process.env.DATABASE_URL || 'file:./.voltagent/trading.db' });
    try {
      const settings = {...process.env};
      if ((await db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='system_config'")).rows.length) {
        const saved = await db.execute(`SELECT key,value FROM system_config
          WHERE key GLOB 'startup:DATA_RETENTION_*' OR key GLOB 'runtime:DATA_RETENTION_*' ORDER BY key`);
        for (const row of saved.rows) {
          const key=String(row.key).slice(8);
          if (key==="DATA_RETENTION_TABLE_DAYS" && row.value==="") delete settings[key];
          else settings[key]=String(row.value);
        }
      }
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
