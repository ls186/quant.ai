import { reportGatePreflightFailed } from '../database/reportGateRetention';
import { syncScannerExecutions } from '../database/scannerExecutionSchema';
import type { Client } from '@libsql/client';
import { cleanupRetainedData, compactRejectedQuantResearchSnapshots, readRetentionConfig, reclaimIncrementalVacuumPages } from '../database/dataRetention';
import { checkpointWal } from '../database/wal';
import { createLogger } from '../utils/loggerUtils';

type RetentionLogger = { info(message: string): void; warn(message: string): void };

/** Delayed startup avoids doing maintenance on the trading bootstrap path. */
export function createDataRetentionScheduler(
  db: Pick<Client, 'execute'> & Partial<Pick<Client,'transaction' | 'executeMultiple' | 'batch'>>,
  options: {
    env?: Record<string, string | undefined>;
    logger?: RetentionLogger;
    initialDelayMs?: number;
    intervalMs?: number;
    reportIntervalMs?: number;
  } = {},
) {
  const logger = options.logger ?? createLogger({ name: 'data-retention', level: 'info' });
  let timer: ReturnType<typeof setTimeout> | undefined;
  let started = false;
  let running: Promise<void> | undefined;
  let controller: AbortController | undefined;

  function run(reportOnly: boolean): Promise<void> {
    if (running) return Promise.resolve();
    controller = new AbortController();
    const signal = controller.signal;
    running = (async () => {
      let cleaned = false;
      try {
        if (!reportOnly) {
          try {
            const inserted = await syncScannerExecutions(db);
            if (inserted) logger.info(`已核验并补录 ${inserted} 条扫描器开仓摘要`);
          } catch {
            logger.warn('扫描器开仓摘要同步失败，保留原始账本，等待下轮重试');
          }
        }
        const config = readRetentionConfig(options.env);
        if (!config.enabled) return;
        const result = await cleanupRetainedData(db, config, { dry: false, signal, reportOnly, scheduled: true });
        cleaned = true;
        if (reportOnly) {
          for (const error of result.errors) logger.warn(`Report retention skipped: ${error.message}`);
          return;
        }
        logger.info(`数据保留清理: 删除 ${result.deletedCount} 条; 过程 ${config.processDays} 天, 评估 ${config.evaluationDays} 天; ${JSON.stringify(result.tables)}`);
        if (result.archive) logger.info(`组合快照归档 ${JSON.stringify(result.archive)}`);
        for (const error of result.errors) logger.warn(`数据保留清理跳过 ${error.table}: ${error.message}`);
        let compacted = { compactedCount: 0, savedBytes: 0 };
        if (!signal.aborted) {
          try {
            const researchRetainDays = Number(options.env?.QUANT_RESEARCH_SNAPSHOT_COMPACT_DAYS ?? process.env.QUANT_RESEARCH_SNAPSHOT_COMPACT_DAYS ?? 14);
            compacted = await compactRejectedQuantResearchSnapshots(db, {
              retainDays: Number.isFinite(researchRetainDays) && researchRetainDays >= 1 ? researchRetainDays : 14,
            });
            if (compacted.compactedCount > 0) {
              logger.info(`研究快照瘦身: 压缩 ${compacted.compactedCount} 条未通过研究记录, 释放 ${(compacted.savedBytes / 1048576).toFixed(2)} MB`);
            }
          } catch (error) {
            logger.warn(`研究快照瘦身跳过: ${error instanceof Error ? error.message : String(error)}`);
          }
        }
        if (!signal.aborted) {
          try {
            // Even when scheduled age-deletion count is 0, scanner_gate_events row-cap trimming
            // (trimGateDiagnostics) can leave freelist pages; reclaim whenever freelist accumulates.
            const freelistCount = Number((await db.execute('PRAGMA freelist_count')).rows[0]?.freelist_count ?? 0);
            const shouldVacuum =
              result.deletedCount >= 200 ||
              compacted.compactedCount > 0 ||
              Boolean(result.archive?.archived) ||
              freelistCount >= 64;
            if (shouldVacuum) {
              const vacuum = await reclaimIncrementalVacuumPages(db, freelistCount >= 256 ? 256 : 64);
              if (vacuum.reclaimedPages > 0) {
                logger.info(`SQLite 增量空间回收: 释放 ${vacuum.reclaimedPages} 页 (剩余空闲页 ${vacuum.freelistAfter})`);
              } else if (vacuum.mode !== 2 && vacuum.freelistBefore > 0) {
                logger.warn(`SQLite 当前 auto_vacuum=${vacuum.mode}（非 INCREMENTAL），存在 ${vacuum.freelistBefore} 个空闲页未退还 OS；建议在停服维护窗口执行 PRAGMA auto_vacuum=INCREMENTAL; VACUUM;`);
              }
            }
          } catch {}
        }
        if (!signal.aborted) {
          try {
            const ckpt = await checkpointWal(db, 'PASSIVE');
            if (ckpt.checkpointed > 0) {
              logger.info(`SQLite WAL PASSIVE 检查点完成: 回写 ${ckpt.checkpointed}/${ckpt.log} 页 (busy=${ckpt.busy})`);
            }
          } catch {}
        }
      } catch (error) {
        if (!cleaned) reportGatePreflightFailed(db);
        logger.warn(`数据保留清理未完成，等待下一轮: ${error instanceof Error ? error.message : String(error)}`);
      }
    })().finally(() => { running = undefined; controller = undefined; });
    return running;
  }

  // Keep hourly work on its original cadence. A single timer prevents overlap
  // and allows stop() to cancel both paths without queuing catch-up bursts.
  let nextFull = 0;
  function schedule(delay: number) {
    timer = setTimeout(() => {
      timer = undefined;
      const reportOnly = performance.now() < nextFull;
      void run(reportOnly).finally(() => {
        if (!started) return;
        if (!reportOnly) nextFull = performance.now() + (options.intervalMs ?? 60 * 60_000);
        schedule(Math.max(1, Math.min(options.reportIntervalMs ?? 10_000, nextFull - performance.now())));
      });
    }, delay);
    timer.unref();
  }

  return {
    runOnce: () => run(false),
    start() {
      if (started) return;
      started = true;
      nextFull = 0;
      schedule(options.initialDelayMs ?? 60_000);
    },
    async stop() {
      started = false;
      if (timer) clearTimeout(timer);
      timer = undefined;
      controller?.abort();
      await running;
    },
  };
}
