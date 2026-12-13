/** Remaining closed bars to the original predetermined exit. Never extend a deadline to accommodate entry. */
export function resolveCommonExitHorizon(setupBar: number, confirmationBar: number, originalHorizon: number): number | null {
  if (![setupBar, confirmationBar, originalHorizon].every(Number.isSafeInteger)
    || setupBar < 0 || confirmationBar < 0 || originalHorizon < 1) throw new Error('Invalid paired-entry indices');
  if (confirmationBar <= setupBar) return null;
  const remaining = setupBar + originalHorizon - confirmationBar;
  return remaining >= 1 ? remaining : null;
}
