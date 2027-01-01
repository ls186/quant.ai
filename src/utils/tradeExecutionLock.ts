// 底层执行锁不使用 TTL。订单尚未返回时不能自动把锁转交给第二笔订单。
// 增仓共用账户锁，防止不同币种同时消费同一份余额/敞口预算；平仓按币种互斥。
const symbols = new Set<string>();
let increasingRisk = false;
let revision = 0;
const lastChanged = new Map<string, number>();
function normalizeSymbol(symbol: string): string {
  return symbol.trim().toUpperCase().replace(/[-_]?USDT(?:[-_]?SWAP)?$/, "");
}

export function captureTradeExecutionState() {
  return { revision, busySymbols: new Set(symbols) };
}

/** 快照读取期间执行过交易的币种必须等下一轮，不能用旧快照回写新仓位。 */
export function isPositionSnapshotCurrent(symbol: string, snapshot: ReturnType<typeof captureTradeExecutionState>): boolean {
  const key = normalizeSymbol(symbol);
  return !snapshot.busySymbols.has(key) && (lastChanged.get(key) || 0) <= snapshot.revision;
}

export function tryAcquirePositionReconciliation(symbol: string, snapshot: ReturnType<typeof captureTradeExecutionState>): (() => void) | null {
  if (!isPositionSnapshotCurrent(symbol, snapshot)) return null;
  return tryAcquireTradeExecution(normalizeSymbol(symbol), false);
}

export function tryAcquireTradeExecution(symbol: string, increase: boolean): (() => void) | null {
  const key = normalizeSymbol(symbol);
  if (symbols.has(key) || (increase && increasingRisk)) return null;
  symbols.add(key);
  lastChanged.set(key, ++revision);
  if (increase) increasingRisk = true;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    symbols.delete(key);
    lastChanged.set(key, ++revision);
    if (increase) increasingRisk = false;
  };
}
