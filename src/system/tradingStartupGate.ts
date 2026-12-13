export function createTradingStartupCheckGate(now = Date.now) {
  let lastSuccessAt: number | undefined;
  return async (minimumIntervalMs: number, check: () => Promise<boolean>): Promise<void> => {
    const startedAt = now();
    if (lastSuccessAt !== undefined && startedAt - lastSuccessAt < minimumIntervalMs) return;
    if (await check()) lastSuccessAt = now();
  };
}

export function tradingIntervalMs(value: unknown): number {
  const text = String(value).trim();
  const minutes = /^\d+$/.test(text) ? Number(text) : NaN;
  const intervalMs = minutes * 60_000;
  if (!Number.isSafeInteger(intervalMs) || intervalMs < 60_000 || intervalMs > 2_147_483_647) {
    throw new Error("交易循环间隔必须为 1 至 35791 的整数分钟");
  }
  return intervalMs;
}
