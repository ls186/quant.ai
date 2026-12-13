/** Operational rollback barrier. Deliberately read live, never from an experiment snapshot. */
export function backtestApplicationDisabled(): boolean {
  return process.env.BACKTEST_APPLICATION_DISABLED?.trim().toLowerCase() === 'true';
}

export function assertBacktestApplicationEnabled(): void {
  if (backtestApplicationDisabled()) throw new Error('回测应用已暂停：兼容回退期间禁止自动、手动和强制应用');
}
