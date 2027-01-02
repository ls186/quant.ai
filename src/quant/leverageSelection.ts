import type { CompatibilityInput } from "./entryCompatibility";
import { evaluateEntryCompatibility } from "./entryCompatibility";
import type { QuantAllocation } from "./portfolio";
import { updateEntrySizing } from "../services/entryRiskSizing";
import type { QuantConfig } from "./strategies";
import { assertQuantLeverage } from "./leverage";
import { quantFilledStopRisk } from "./entryPlan";
import { sizeQuantSimulation } from "./simulationExecution";

export type LeverageCandidate = { leverage: number; accepted: boolean; reason: string;
  compatibility?: ReturnType<typeof evaluateEntryCompatibility>; allocation?: QuantAllocation;
  sizing?: ReturnType<typeof sizeQuantSimulation> };
/** Clamp a re-evaluated allocation so lowering leverage never enlarges the original margin or risk ceiling. */
export function clampQuantAllocation(
  allocation: QuantAllocation,
  maxMargin: number,
  maxRiskBudget: number,
  leverage: number,
  execution: QuantConfig["execution"] = "paper",
): QuantAllocation {
  // Live and testnet use their own final quote, contract sizing and fill-risk
  // checks in tradeExecution. Keep their provisional estimate unchanged.
  const paper = execution === "paper";
  const report = paper ? allocation.sizing : undefined;
  const riskBudget = Math.max(0, Math.min(allocation.riskBudget, maxRiskBudget, report?.approvedRiskUsdt ?? Infinity));
  const marginCap = Math.max(0, Math.min(allocation.margin, maxMargin));
  const tolerance = paper ? 0 : 1e-12;
  if (marginCap >= allocation.margin - tolerance && riskBudget >= allocation.riskBudget - tolerance &&
      (!report || report.approvedRiskUsdt === riskBudget)) return allocation;

  // A tighter loss limit can bind even when the earlier margin cap does not.
  // Scale from this quote's estimated loss, never from an unused risk allowance.
  const loss = report?.estimatedLoss ?? allocation.risk;
  const margin = paper && loss > riskBudget
    ? Math.min(marginCap, allocation.margin * (riskBudget / loss)) : marginCap;
  const sizing = report && {...report, approvedRiskUsdt: riskBudget, steps: [...report.steps]};
  if (sizing) updateEntrySizing(sizing, margin, leverage, "可用预算已变化");
  return {
    ...allocation, margin, notional: margin * leverage, riskBudget,
    risk: sizing?.estimatedLoss ?? (allocation.margin > 0 ? allocation.risk * (margin / allocation.margin) : 0),
    ...(sizing ? {sizing} : {}),
  };
}

/** Enumerate only downward. Every candidate is independently allocated; never compensate with extra margin. */
export async function selectCompatibleLeverage(input: CompatibilityInput & {marginCap?: number}, instrument: unknown,
  allocate: (config: QuantConfig) => Promise<QuantAllocation>, assertCurrent: () => void = () => {}) {
  if(!Number.isInteger(input.leverage)||input.leverage<1||input.leverage>125||input.config.leverage!==input.leverage)
    throw new Error("降杠杆原始配置无效");
  assertCurrent();
  const originalAllocation=await allocate({...input.config});
  const originalMarginLimit=Math.min(input.config.marginUsdt, originalAllocation.margin, input.marginCap ?? Infinity);
  const originalRiskLimit=Math.min(input.config.maxTradeLossUsdt,originalAllocation.riskBudget);
  if(!Number.isFinite(originalMarginLimit)||originalMarginLimit<=0||!Number.isFinite(originalRiskLimit)||originalRiskLimit<=0)
    throw new Error("降杠杆不能绕过原始组合预算拒绝");
  const candidates: LeverageCandidate[]=[];
  for(let leverage=input.leverage;leverage>=1;leverage--) {
    assertCurrent();
    let compatibility: ReturnType<typeof evaluateEntryCompatibility> | undefined;
    let allocationFailed = false;
    try {
      assertQuantLeverage(leverage,instrument);
      const compatConfig={...input.config,leverage,marginUsdt:originalMarginLimit,maxTradeLossUsdt:originalRiskLimit};
      compatibility=evaluateEntryCompatibility({...input,config:compatConfig,leverage});
      if(!compatibility.compatible){candidates.push({leverage,accepted:false,reason:compatibility.issues.join(","),compatibility});continue;}
      // Allocate from unscaled base caps so volatility/health riskScale is applied once,
      // then clamp to originalMarginLimit / originalRiskLimit so lowering leverage never enlarges size.
      const unscaledConfig={...input.config,leverage};
      let rawAllocation: QuantAllocation;
      try { rawAllocation=await allocate(unscaledConfig); }
      catch(error) { allocationFailed=true; throw error; }
      assertCurrent();
      if(!Number.isFinite(rawAllocation.margin)||rawAllocation.margin<=0||rawAllocation.margin>input.config.marginUsdt+1e-8||
        !Number.isFinite(rawAllocation.riskBudget)||rawAllocation.riskBudget<=0)throw new Error("候选组合分配不可核验或超出原保证金上限");
      const allocation=clampQuantAllocation(rawAllocation,originalMarginLimit,originalRiskLimit,leverage,input.config.execution);
      const approved={...compatConfig,marginUsdt:Math.min(originalMarginLimit,allocation.margin),
        maxTradeLossUsdt:Math.min(originalRiskLimit,allocation.riskBudget)};
      const sizing=sizeQuantSimulation(instrument,input.entry,approved.marginUsdt,leverage,
        input.config.execution === "paper" ? input.marginCap : undefined);
      if(quantFilledStopRisk(input.signal,approved,input.entry,sizing.quantity)>approved.maxTradeLossUsdt+1e-8)
        throw new Error("候选数量舍入后超过单笔风险预算");
      candidates.push({leverage,accepted:true,reason:"兼容与候选预算复核通过；仍需执行层重新确认",compatibility,allocation,sizing});
      return {config:approved,allocationConfig:unscaledConfig,marginCap:approved.marginUsdt,riskCap:approved.maxTradeLossUsdt,
        evidence:{protocol:1 as const,requestedLeverage:input.leverage,selectedLeverage:leverage,
        originalMarginLimit,originalAllocation,candidates,protection:{risk:input.risk,resolution:input.resolution,softEnabled:input.softEnabled},provisionalQuantity:true,checkedAt:Date.now()}};
    }catch(error){
      if(allocationFailed)throw error; // Unavailable exposure/account data is not a reason to try another leverage.
      candidates.push({leverage,accepted:false,reason:error instanceof Error?error.message:String(error),compatibility});
    }
  }
  return {config:null,allocationConfig:null,marginCap:0,riskCap:0,evidence:{protocol:1 as const,requestedLeverage:input.leverage,selectedLeverage:null,
    originalMarginLimit,originalAllocation,candidates,protection:{risk:input.risk,resolution:input.resolution,softEnabled:input.softEnabled},provisionalQuantity:true,checkedAt:Date.now()}};
}
export type LeverageSelectionEvidence = Awaited<ReturnType<typeof selectCompatibleLeverage>>["evidence"];
