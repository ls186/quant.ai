import { setPriority } from 'node:os';
import { createLogger } from '../utils/loggerUtils';
import { readQuantAiFeedback } from './aiFeedback';
import { quantDb } from './storage';

export async function runQuantAuditWorker(): Promise<never> {
  if (!process.send) throw new Error('Quant audit worker requires a parent IPC channel');
  const send = process.send.bind(process);
  process.once('disconnect', () => process.exit(1));
  const logger = createLogger({ name: 'quant-audit-worker', level: 'info' });
  const database = {
    transaction: async (mode?: 'read' | 'write' | 'deferred') => {
      if (mode !== 'read') throw new Error('Quant audit requires a read transaction');
      const tx = await quantDb.transaction('read');
      try {
        const guard = (await tx.execute('PRAGMA query_only')).rows[0];
        if (Number(guard?.query_only) !== 1) throw new Error('Quant audit transaction is not read-only');
        return tx;
      } catch (error) {
        tx.close();
        throw error;
      }
    },
  };
  let exitCode = 0;
  try {
    setPriority(8);
    const result = await readQuantAiFeedback(database);
    await new Promise<void>((resolve, reject) => send({ feedback: result }, (error: Error | null) => error ? reject(error) : resolve()));
  } catch (error) {
    logger.error({ error: error instanceof Error ? error.message : String(error) }, '独立量化审计读取失败');
    exitCode = 1;
  } finally {
    quantDb.close();
  }
  process.exit(exitCode);
}
