import { createHash } from "node:crypto";
let revision = 0;
export function advanceRiskConfigRevision() { revision++; }
/** Synchronous final-send fence for supported in-process config updates; no secrets are returned. */
export function riskConfigRevision() {
  const env = Object.entries(process.env).filter(([k]) => /^(TRADING_STRATEGY$|EXTREME_STOP_LOSS_PERCENT$|GLOBAL_|MIN_HOLD_|STOPLOSS_|QUANT_ENTRY_COMPATIBILITY|QUANT_AUTO_LOWER_LEVERAGE|QUANT_CANDIDATE_EXECUTION_MODE$|QUANT_RANGE_GTX_COST_GUARD$)/.test(k)).sort(([a],[b]) => a.localeCompare(b));
  return createHash("sha256").update(JSON.stringify([revision, env])).digest("hex");
}
