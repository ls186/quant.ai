import type {ExecutionFill} from "../services/executionFills";

export type ExitAllocationMember = {positionUid:string;quantity:number;remainingOpenFee:number};
export type ExitAssignment = {orderId:string;members:Array<{positionUid:string;quantity:number}>};
const near=(a:number,b:number)=>Math.abs(a-b)<=Math.max(1e-10,Math.abs(b)*1e-8);

/**
 * Pure allocation after order/fill proof. Explicit quantities describe actual fills, not requested
 * sizes. No inferred owner, FIFO or proportional fallback for an unknown partial exit.
 */
export function allocatePoolExits(members:ExitAllocationMember[], fills:ExecutionFill[], assignments:ExitAssignment[]) {
  if(!members.length||!fills.length||new Set(members.map(m=>m.positionUid)).size!==members.length||
    members.some(m=>!m.positionUid||!Number.isFinite(m.quantity)||m.quantity<=0||!Number.isFinite(m.remainingOpenFee)))
    throw new Error("invalid_allocation_members");
  if(new Set(fills.map(f=>f.id)).size!==fills.length||
    fills.some(f=>!f.id||!f.orderId||!Number.isFinite(f.quantity)||f.quantity<=0||
      !Number.isFinite(f.fee)||!Number.isFinite(f.realizedPnl)||!Number.isSafeInteger(f.timestamp)))
    throw new Error("invalid_allocation_fills");
  const orderIds=new Set(fills.map(f=>f.orderId));
  if(assignments.length!==orderIds.size||new Set(assignments.map(a=>a.orderId)).size!==assignments.length||
    assignments.some(a=>!orderIds.has(a.orderId))) throw new Error("missing_or_duplicate_exit_assignment");
  const remaining=new Map(members.map(m=>[m.positionUid,{...m}]));
  const rows:Array<{fill:ExecutionFill;positionUid:string;quantity:number;fee:number;gross:number;openFee:number;pnl:number}>=[];
  // Allocation has no temporal inference: every order already carries explicit member quantities.
  for(const assignment of assignments) {
    const own=fills.filter(f=>f.orderId===assignment.orderId);
    const total=own.reduce((s,f)=>s+f.quantity,0);
    if(!assignment.members.length||new Set(assignment.members.map(m=>m.positionUid)).size!==assignment.members.length||
      assignment.members.some(m=>!remaining.has(m.positionUid)||!Number.isFinite(m.quantity)||m.quantity<=0)||
      !near(assignment.members.reduce((s,m)=>s+m.quantity,0),total))
      throw new Error("invalid_exit_assignment_quantity");
    for(const m of assignment.members) {
      const available=remaining.get(m.positionUid)!;
      if(m.quantity>available.quantity&&!near(m.quantity,available.quantity)) throw new Error("exit_assignment_overdraw");
    }
    for(const fill of own) {
      let q=0,fee=0,gross=0;
      for(const [i,m] of assignment.members.entries()) {
        const last=i===assignment.members.length-1, ratio=m.quantity/total;
        const quantity=last?fill.quantity-q:fill.quantity*ratio;
        const closeFee=last?fill.fee-fee:fill.fee*ratio;
        const pnlGross=last?fill.realizedPnl!-gross:fill.realizedPnl!*ratio;
        const original=members.find(x=>x.positionUid===m.positionUid)!;
        const openFee=original.remainingOpenFee*quantity/original.quantity;
        q+=quantity;fee+=closeFee;gross+=pnlGross;
        rows.push({fill,positionUid:m.positionUid,quantity,fee:closeFee,gross:pnlGross,openFee,pnl:pnlGross-closeFee-openFee});
      }
    }
    for(const m of assignment.members) {
      const r=remaining.get(m.positionUid)!, original=members.find(x=>x.positionUid===m.positionUid)!;
      r.quantity=Math.max(0,r.quantity-m.quantity);
      r.remainingOpenFee=original.remainingOpenFee*r.quantity/original.quantity;
    }
  }
  return {rows,remaining:[...remaining.values()]};
}
