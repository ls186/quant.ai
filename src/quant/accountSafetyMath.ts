import { evaluateAccountLossGuard } from "../scheduler/accountLossGuard";

export type AccountSafetySnapshot={protocol:1;currentEquity:number;initialEquity:number|null;peakEquity:number;liquidationEquity?:number;
  policy:{stopLossEquity:number;maxLossUsdt:number;takeProfitEquity:number;drawdownPercent:number}};
export type AccountSafetyReason="account_equity_floor_reached"|"account_max_loss_reached"|
  "account_take_profit_reached"|"account_drawdown_force_close";

/** Pure calculation only: the caller owns account identity, valuation, history and durable latching. */
export function evaluateAccountSafetySnapshot(input:AccountSafetySnapshot) {
  if(input.protocol!==1||!Number.isFinite(input.currentEquity)||!Number.isFinite(input.peakEquity)||
    (input.initialEquity!==null&&!Number.isFinite(input.initialEquity))||
    ![input.policy?.stopLossEquity,input.policy?.maxLossUsdt,input.policy?.takeProfitEquity,input.policy?.drawdownPercent].every(n=>Number.isFinite(n)&&n>=0))
    throw new Error("账户风控快照或参数无效");
  const p=input.policy;
  const liquidationEquity=input.liquidationEquity??input.currentEquity;
  if(!Number.isFinite(liquidationEquity))throw new Error("账户风控快照或参数无效");
  const guard=evaluateAccountLossGuard({currentEquity:input.currentEquity,initialEquity:input.initialEquity,
    stopLossEquity:p.stopLossEquity,maxLossUsdt:p.maxLossUsdt,liquidationEquity});
  const peakEquity=Math.max(input.currentEquity,input.peakEquity);
  const drawdownPercent=peakEquity>0?(peakEquity-input.currentEquity)/peakEquity*100:0;
  const candidates:AccountSafetyReason[]=[];
  if(liquidationEquity<=p.stopLossEquity)candidates.push("account_equity_floor_reached");
  if(guard.maxLossEnabled&&guard.baselineEquity!==null&&guard.cumulativeLoss>=p.maxLossUsdt)candidates.push("account_max_loss_reached");
  if(p.takeProfitEquity>0&&liquidationEquity>=p.takeProfitEquity)candidates.push("account_take_profit_reached");
  if(peakEquity>0&&drawdownPercent>=p.drawdownPercent)candidates.push("account_drawdown_force_close");
  return {protocol:1 as const,guard,peakEquity,drawdownPercent,candidates,selected:candidates[0]??null};
}
