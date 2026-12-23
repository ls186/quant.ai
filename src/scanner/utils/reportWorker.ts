import { setPriority } from 'node:os';
import { createClient } from '@libsql/client';
import { readReportSnapshot } from './reportSnapshot';

// Lower this worker's scheduling priority without changing trading threads.
try { setPriority(0, 10); } catch { /* Optional on restricted hosts. */ }

process.once('disconnect', () => process.exit(1));
process.once('message', async (input: {from:string;to:string}) => {
  const db = createClient({url: process.env.DATABASE_URL!});
  let response: {report:unknown} | {error:string};
  try {
    await db.execute('PRAGMA busy_timeout=2000');
    const report = await readReportSnapshot(db, input);
    response = Buffer.byteLength(JSON.stringify(report)) > 4 * 1024 * 1024
      ? {error:'forward_report_window_too_large'} : {report};
  } catch (err) {
    response = {error:err instanceof Error ? err.message : 'forward_report_failed'};
  } finally { db.close(); }
  process.send!(response, (err: Error | null) => process.exit(err ? 1 : 0));
});
