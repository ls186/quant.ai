import { withRuntimeConfigSnapshot } from "../utils/runtimeConfig";
import { evaluateEntryCompatibility, type EntryCompatibilityEvidence } from "./entryCompatibility";
import { riskConfigRevision } from "./riskConfigRevision";
import { freezeQuantExitRisk } from "./exitPolicy";
import { getEffectiveProtectionParams } from "../services/riskConfigService";
import { getRiskResolutionEvidence } from "./riskObservation";
import { applyPositionProfileToParams } from "../utils/positionProfiles";
import type { QuantConfig, QuantSignal } from "./strategies";

/** Shared paper/live admission evidence. Evaluation alone never places or records an order. */
export async function captureQuantEntryCompatibility(signal: QuantSignal, config: QuantConfig, entry: number): Promise<EntryCompatibilityEvidence> {
  const mode = process.env.QUANT_ENTRY_COMPATIBILITY_MODE || "observe";
  if(mode !== "observe" && mode !== "reject") throw new Error("QUANT_ENTRY_COMPATIBILITY_MODE 必须为 observe 或 reject");
  const { getStrategyParams, getTradingStrategy } = await import("../agents/tradingAgent");
  const base = getStrategyParams(getTradingStrategy());
  let resolution, runtimeConfigDigest: string | undefined;
  const capturedRevision=riskConfigRevision();
  const resolve=async()=>getRiskResolutionEvidence(await getEffectiveProtectionParams(applyPositionProfileToParams(base,"scalp"),signal.symbol));
  if(mode==="reject") {
    const snapshot=await withRuntimeConfigSnapshot(resolve);resolution=snapshot.value;runtimeConfigDigest=snapshot.digest;
    if(capturedRevision!==riskConfigRevision())throw new Error("quant_entry_config_changed: 读取参数期间配置变化");
  } else {
    try { resolution=await resolve(); } catch { /* Missing observational evidence must not change existing eligibility. */ }
  }
  const risk = freezeQuantExitRisk(signal);
  const compatibility = evaluateEntryCompatibility({signal, config, entry,leverage:config.leverage,
    risk,softEnabled:base.enableCodeLevelProtection,resolution});
  return { protocol:1,mode,checkedAt:Date.now(),revision:riskConfigRevision(),softEnabled:base.enableCodeLevelProtection,resolution,runtimeConfigDigest,risk,result:compatibility };
}
