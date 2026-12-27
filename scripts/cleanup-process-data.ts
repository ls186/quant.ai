/** Safe retention CLI: no exchange imports, preview by default, explicit --execute to delete. */
import 'dotenv/config';
import { statSync } from 'node:fs';
import { expandConfig } from '@libsql/core/config';
import { getPrimaryDatabaseUrl } from '../src/database/fileDatabase';
import { readAdvancedLayer } from '../src/services/advancedSettingsService';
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
    const url = getPrimaryDatabaseUrl();
    // Resolve the same percent-decoded path as the driver before it can create a file or parent.
    const target = expandConfig({ url }, true);
    if (target.scheme === 'file' && !statSync(target.path, { throwIfNoEntry: false })?.isFile())
      throw new Error('Cleanup requires an existing database file');
    const db = createClient({ url });
    try {
      // Match startup precedence on this same connection. A lower-priority
      // value may be invalid but superseded by a valid persisted setting.
      const settings = {...process.env};
      const source = await db.execute("SELECT type FROM sqlite_master WHERE name='system_config' COLLATE NOCASE");
      if (source.rows.length) {
        if (source.rows.length !== 1 || !['table','view'].includes(String(source.rows[0].type)))
          throw new Error('Ambiguous or unsupported system_config source');
        Object.assign(settings, await readAdvancedLayer(db, 'runtime', true), await readAdvancedLayer(db, 'startup', true));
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
