import type { CompatibilityInput } from "./entryCompatibility";
import { evaluateEntryCompatibility } from "./entryCompatibility";
import type { QuantAllocation } from "./portfolio";
import type { QuantConfig } from "./strategies";
import { assertQuantLeverage } from "./leverage";
import { quantFilledStopRisk } from "./entryPlan";
import { sizeQuantSimulation } from "./simulationExecution";

export type LeverageCandidate = { leverage: number; accepted: boolean; reason: string;
  compatibility?: ReturnType<typeof evaluateEntryCompatibility>; allocation?: QuantAllocation;
  sizing?: ReturnType<typeof sizeQuantSimulation> };
/** Enumerate only downward. Every candidate is independently allocated; never compensate with extra margin. */
export async function selectCompatibleLeverage(input: CompatibilityInput, instrument: unknown,
  allocate: (config: QuantConfig) => Promise<QuantAllocation>, assertCurrent: () => void = () => {}) {
  if(!Number.isInteger(input.leverage)||input.leverage<1||input.leverage>125||input.config.leverage!==input.leverage)
    throw new Error("降杠杆原始配置无效");
  assertCurrent();
  const originalAllocation=await allocate({...input.config});
  const originalMarginLimit=Math.min(input.config.marginUsdt,originalAllocation.margin);
  if(!Number.isFinite(originalMarginLimit)||originalMarginLimit<=0||!Number.isFinite(originalAllocation.riskBudget)||originalAllocation.riskBudget<=0)
    throw new Error("降杠杆不能绕过原始组合预算拒绝");
  const candidates: LeverageCandidate[]=[];
  for(let leverage=input.leverage;leverage>=1;leverage--) {
    assertCurrent();
    let compatibility: ReturnType<typeof evaluateEntryCompatibility> | undefined;
    let allocationFailed = false;
    try {
      assertQuantLeverage(leverage,instrument);
      const config={...input.config,leverage,marginUsdt:originalMarginLimit,
        maxTradeLossUsdt:Math.min(input.config.maxTradeLossUsdt,originalAllocation.riskBudget)};
      compatibility=evaluateEntryCompatibility({...input,config,leverage});
      if(!compatibility.compatible){candidates.push({leverage,accepted:false,reason:compatibility.issues.join(","),compatibility});continue;}
      let allocation: QuantAllocation;
      try { allocation=await allocate(config); }
      catch(error) { allocationFailed=true; throw error; }
      assertCurrent();
      if(!Number.isFinite(allocation.margin)||allocation.margin<=0||allocation.margin>originalMarginLimit+1e-8||
        !Number.isFinite(allocation.riskBudget)||allocation.riskBudget<=0)throw new Error("候选组合分配不可核验或超出原保证金上限");
      const approved={...config,marginUsdt:Math.min(originalMarginLimit,allocation.margin),
        maxTradeLossUsdt:Math.min(config.maxTradeLossUsdt,allocation.riskBudget)};
      const sizing=sizeQuantSimulation(instrument,input.entry,approved.marginUsdt,leverage);
      if(quantFilledStopRisk(input.signal,approved,input.entry,sizing.quantity)>approved.maxTradeLossUsdt+1e-8)
        throw new Error("候选数量舍入后超过单笔风险预算");
      candidates.push({leverage,accepted:true,reason:"兼容与候选预算复核通过；仍需执行层重新确认",compatibility,allocation,sizing});
      return {config:approved,evidence:{protocol:1 as const,requestedLeverage:input.leverage,selectedLeverage:leverage,
        originalMarginLimit,originalAllocation,candidates,protection:{risk:input.risk,resolution:input.resolution,softEnabled:input.softEnabled},provisionalQuantity:true,checkedAt:Date.now()}};
    }catch(error){
      if(allocationFailed)throw error; // Unavailable exposure/account data is not a reason to try another leverage.
      candidates.push({leverage,accepted:false,reason:error instanceof Error?error.message:String(error),compatibility});
    }
  }
  return {config:null,evidence:{protocol:1 as const,requestedLeverage:input.leverage,selectedLeverage:null,
    originalMarginLimit,originalAllocation,candidates,protection:{risk:input.risk,resolution:input.resolution,softEnabled:input.softEnabled},provisionalQuantity:true,checkedAt:Date.now()}};
}
export type LeverageSelectionEvidence = Awaited<ReturnType<typeof selectCompatibleLeverage>>["evidence"];
