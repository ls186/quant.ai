import { readFile } from 'node:fs/promises';
import { freemem } from 'node:os';
import { join } from 'node:path';

const MiB = 1024 * 1024;
export type MemoryBudget = { limit: number; used: number; free: number };

async function hostAvailableMemory(): Promise<number> {
  try {
    const info = await readFile('/proc/meminfo', 'utf8');
    const match = info.match(/^MemAvailable:\s+(\d+)\s+kB$/m);
    if (match) {
      const bytes = Number(match[1]) * 1024;
      if (Number.isSafeInteger(bytes) && bytes >= 0) return bytes;
    }
  } catch { /* fallback to freemem */ }
  return freemem();
}

// v1 charges the service and its children together. v2 uses the unified hierarchy.
export async function reportMemoryBudget(): Promise<MemoryBudget | undefined> {
  if (process.platform !== 'linux') return;
  try {
    const groups = (await readFile('/proc/self/cgroup','utf8')).split('\n');
    const legacy = groups.find(line=>line.split(':')[1]?.split(',').includes('memory'));
    const line = legacy ?? groups.find(row=>row.startsWith('0::'));
    if (!line) return;
    const path = line.split(':').slice(2).join(':');
    if (!path.startsWith('/') || path.split('/').includes('..')) return;
    const dir = join(legacy ? '/sys/fs/cgroup/memory' : '/sys/fs/cgroup', path);
    const [limit,rawUsed,statText,free] = await Promise.all([
      readFile(join(dir, legacy ? 'memory.limit_in_bytes' : 'memory.max'), 'utf8').then(Number),
      readFile(join(dir, legacy ? 'memory.usage_in_bytes' : 'memory.current'), 'utf8').then(Number),
      readFile(join(dir, 'memory.stat'), 'utf8').catch(() => ''),
      hostAvailableMemory(),
    ]);
    if (!Number.isSafeInteger(limit) || limit<=0 || !Number.isSafeInteger(rawUsed) || rawUsed<=0) return;
    // Subtract reclaimable page cache (e.g. SQLite DB pages) so warmed file cache does not falsely block reports.
    const cacheMatch = statText.match(legacy ? /^total_cache\s+(\d+)$/m : /^file\s+(\d+)$/m)
      ?? statText.match(/^cache\s+(\d+)$/m);
    const cacheBytes = cacheMatch ? Number(cacheMatch[1]) : 0;
    const used = Number.isSafeInteger(cacheBytes) && cacheBytes > 0 && cacheBytes < rawUsed
      ? rawUsed - cacheBytes : rawUsed;
    return {limit,used,free};
  } catch { return; }
}

export function hasReportHeadroom(rssMb:number, budget?:MemoryBudget) {
  if (!budget) return rssMb < 360;
  // Keep at least 144 MiB for worker RSS and trading bursts. Also respect
  // parent RSS when the kernel accounts shared pages to another cgroup.
  return budget.free >= 256*MiB &&
    budget.limit - Math.max(budget.used,rssMb*MiB) >= 144*MiB;
}
