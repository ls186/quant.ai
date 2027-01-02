import type { QuantExitPolicy } from "./exitPolicy";

export function readQuantExitPolicy(note: unknown): QuantExitPolicy | undefined {
  const text = String(note || "").trim();
  if (!text) return;
  let parsed: any;
  try { parsed = JSON.parse(text); }
  catch {
    // Ordinary AI/manual positions store prose. Damaged structured quant evidence must still fail closed.
    if (/^[{\[]/.test(text) || /multiQuant|multi_quant:/.test(text))
      throw new Error("冻结的量化退出备注损坏，无法核验");
    return;
  }
  const policy = parsed?.multiQuant?.exitPolicy;
  if (!policy) return;
  if (policy.protocol !== 1 || !["long", "short"].includes(policy.side) ||
      ![policy.strategyStopPrice, policy.hardStopPrice, policy.stopPrice, policy.targetPrice, policy.maxHoldingHours].every(n => Number.isFinite(n) && n > 0) ||
      !Number.isFinite(policy.extremeRoiPercent) || policy.extremeRoiPercent >= 0 ||
      (policy.side === "long" ? policy.stopPrice >= policy.targetPrice || policy.stopPrice < Math.max(policy.strategyStopPrice, policy.hardStopPrice)
        : policy.stopPrice <= policy.targetPrice || policy.stopPrice > Math.min(policy.strategyStopPrice, policy.hardStopPrice)))
    throw new Error("冻结的量化退出规则损坏或版本不支持");
  return policy;
}
