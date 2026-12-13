import { createShadowAccount,advanceAccountShadowArm } from "./ruleShadowAccount";
import { advanceRuleShadowArm,type ShadowObservation,type ShadowState } from "./ruleShadowEngine";
import type { QuantRuleVersion } from "./ruleRegistry";
import type { AccountSafetySnapshot } from "./accountSafetyMath";

export type ShadowAccountInitialization={source:string;contract:string;startedAt:number;initialEquity:number;policy:AccountSafetySnapshot["policy"]};
export function initialAccountShadowState(input:ShadowAccountInitialization):ShadowState {
  const make=()=>createShadowAccount(input.source,input.contract,input.startedAt,input.initialEquity,input.policy);
  return {protocol:5,candidate:{},baseline:{},errors:0,gaps:0,precisionErrors:0,
    exitCoverage:{observations:0,missing:0,reviewSubstitutes:0},accounts:{candidate:make(),baseline:make()},
    accountCoverage:{observations:0,missing:0},accountSummary:{}};
}
/** Shared dispatch for online persistence and complete offline verification. */
export function advanceShadowProtocolArm(state:ShadowState,name:"candidate"|"baseline",version:QuantRuleVersion,input:ShadowObservation,startedAt:number,stopping:boolean,protocol:2|3|4|5) {
  if(protocol!==5)return advanceRuleShadowArm(state[name],name,version,input,startedAt,stopping,protocol);
  if(!state.accounts?.[name]||state.accounts[name].startedAt!==startedAt||!state.accountCoverage||!state.accountSummary)
    throw new Error("账户影子协议缺少初始账户状态");
  const arm={trading:state[name],account:state.accounts[name]};
  const result=advanceAccountShadowArm(arm,name,version,input,stopping,input.funding??null);
  state[name]=arm.trading;state.accounts[name]=arm.account;
  const last=result.events.at(-1)!;
  state.accountCoverage.observations++;if(last.error||!last.after)state.accountCoverage.missing++;
  state.accountSummary[name]=last.after;
  return result;
}
