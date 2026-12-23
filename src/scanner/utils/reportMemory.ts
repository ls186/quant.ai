import { readFile } from 'node:fs/promises';
import { freemem } from 'node:os';
import { join } from 'node:path';

const MiB = 1024 * 1024;
export type MemoryBudget = { limit: number; used: number; free: number };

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
    const [limit,used] = await Promise.all((legacy ?
      ['memory.limit_in_bytes','memory.usage_in_bytes'] : ['memory.max','memory.current'])
      .map(async file=>Number(await readFile(join(dir,file),'utf8'))));
    if (!Number.isSafeInteger(limit) || limit<=0 || !Number.isSafeInteger(used) || used<=0) return;
    return {limit,used,free:freemem()};
  } catch { return; }
}

export function hasReportHeadroom(rssMb:number, budget?:MemoryBudget) {
  if (!budget) return rssMb < 360;
  // Keep at least 144 MiB for worker RSS and trading bursts. Also respect
  // parent RSS when the kernel accounts shared pages to another cgroup.
  return budget.free >= 256*MiB &&
    budget.limit - Math.max(budget.used,rssMb*MiB) >= 144*MiB;
}
