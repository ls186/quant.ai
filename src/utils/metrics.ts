/**
 * 简易错误计数器（进程内内存）
 * 中文注释：用于聚合 OKX 接口错误码与端点，便于监控与告警
 */
type Key = string;
const counters: Map<Key, number> = new Map();

export function incMetric(key: string, by: number = 1) {
  const cur = counters.get(key) || 0;
  counters.set(key, cur + by);
}

export function getMetric(key: string): number {
  return counters.get(key) || 0;
}

export function snapshot(prefix?: string): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [k, v] of counters.entries()) {
    if (!prefix || k.startsWith(prefix)) out[k] = v;
  }
  return out;
}

export function reset(prefix?: string) {
  if (!prefix) { counters.clear(); return; }
  for (const k of counters.keys()) {
    if (k.startsWith(prefix)) counters.delete(k);
  }
}
