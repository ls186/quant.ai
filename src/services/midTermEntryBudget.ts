/** 4H entries only. riskPercent is in percentage points, stopPct is a ratio. */
export function midTermEntryBudget(input: {
  engine: "ema20_gtx" | "keltner";
  equity: number;
  available: number;
  riskPercent: number;
  riskScale: number;
  leverage: number;
  stopPct: number;
  sameSideCount: number;
  sameSideDecayEnabled?: boolean;
}) {
  const { equity, available, riskPercent, riskScale, leverage, stopPct, sameSideCount } = input;
  if (![equity, riskPercent, riskScale, stopPct].every(n => Number.isFinite(n) && n > 0) ||
      !Number.isFinite(available) || available < 0 || !Number.isInteger(leverage) || leverage < 1 ||
      !Number.isSafeInteger(sameSideCount) || sameSideCount < 0)
    throw new Error("midterm_4h_invalid_budget");

  const baseRiskPct = riskPercent * Math.max(0.2, Math.min(1, riskScale));
  const cost = input.engine === "keltner" ? 0.0014 : 0.0012;
  const maxNotional = equity * 0.30;
  const targetNotional = Math.min(maxNotional, equity * (baseRiskPct / 100) / (stopPct + cost));
  const baseMargin = Math.min(available * 0.85, equity * 0.15, targetNotional / leverage);

  // Reduce the capped amount too. Merely lowering riskPercent can leave an
  // order unchanged when the margin or notional limit is already binding.
  const decay = input.sameSideDecayEnabled === true && sameSideCount > 0;
  const scale = decay ? 1 / (1 + sameSideCount) : 1;
  const marginBudget = baseMargin * scale;
  // Existing GTX entries use cents. Never round a reduced amount upwards.
  const amountUsdt = input.engine === "keltner" ? marginBudget
    : decay ? Math.floor(marginBudget * 100) / 100 : Number(marginBudget.toFixed(2));
  return { maxNotional, effectiveRiskPct: baseRiskPct * scale, marginBudget, amountUsdt,
    sameSide: { enabled: input.sameSideDecayEnabled === true, count: sameSideCount, scale, baseMargin } };
}
