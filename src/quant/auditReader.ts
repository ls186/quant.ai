import { fork } from 'node:child_process';
import type { readQuantAiFeedback } from './aiFeedback';

type Feedback = Awaited<ReturnType<typeof readQuantAiFeedback>>;
type AuditReply = { feedback: Feedback } | { failed: true };
export const QUANT_AUDIT_WORKER_ARG = '--quant-audit-reader';
const AUDIT_TIMEOUT_MS = 60_000;

export function createQuantAuditReader<T>(run: () => Promise<T>): () => Promise<T> {
  let active: Promise<T> | undefined;
  return () => {
    active ??= Promise.resolve().then(run).finally(() => { active = undefined; });
    return active;
  };
}

export async function readQuantAuditInChild(): Promise<Feedback> {
  const databaseUrl = process.env.DATABASE_URL || 'file:./.voltagent/trading.db';
  if (!databaseUrl.startsWith('file:')) throw new Error('独立量化审计要求本地数据库文件');
  return new Promise((resolve, reject) => {
    const child = fork(process.argv[1], [QUANT_AUDIT_WORKER_ARG], {
      execArgv: [],
      env: { DATABASE_URL: databaseUrl, NODE_ENV: process.env.NODE_ENV, TZ: process.env.TZ },
      stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
    });
    let reply: AuditReply | undefined;
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, AUDIT_TIMEOUT_MS);
    child.once('message', message => { reply = message as AuditReply; });
    child.once('error', () => {
      clearTimeout(timer);
      reject(new Error('无法启动独立量化审计进程'));
    });
    child.once('close', code => {
      clearTimeout(timer);
      if (timedOut) reject(new Error('独立量化审计读取超时，请稍后重试'));
      else if (code === 0 && reply && 'feedback' in reply) resolve(reply.feedback);
      else reject(new Error('独立量化审计读取失败，请检查运行日志'));
    });
  });
}

export const readIsolatedQuantAudit = createQuantAuditReader(async () => {
  const { initQuantStorage } = await import('./storage');
  await initQuantStorage();
  return readQuantAuditInChild();
});
