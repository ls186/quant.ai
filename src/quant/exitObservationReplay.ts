import { createHash } from "node:crypto";
import { advanceExitEvent, initialExitEventState, type ExitEvent, type ExitEventState } from "./exitEventState";
import { simulateExitFill, type PaperExitQuote } from "./exitFillSimulation";
import { readQuantExitPolicy } from "./exitPolicy";

export type ExitObservationRow={position_id:unknown;revision:unknown;observed_at:unknown;payload:unknown};
function stable(value:any):string {
  if(typeof value==="number"&&!Number.isFinite(value))throw new Error("nonfinite_exit_evidence");
  if(value===null||typeof value!=="object")return JSON.stringify(value);
  if(Array.isArray(value))return `[${value.map(stable).join(",")}]`;
  // JSON persistence omits optional undefined object fields. Recomputed states may
  // still own those keys; compare the persisted representation without erasing null
  // or weakening the remaining state, continuity and settlement checks.
  return `{${Object.keys(value).filter(key=>value[key]!==undefined).sort().map(key=>`${JSON.stringify(key)}:${stable(value[key])}`).join(",")}}`;
}
const equal=(a:unknown,b:unknown)=>stable(a)===stable(b);

/** Re-executes recorded decisions and terminal fills, never re-queries markets or calls a model. */
export function replayExitObservations(rows:ExitObservationRow[],maximumRows=20000) {
  if(!Number.isSafeInteger(maximumRows)||maximumRows<1||maximumRows>100000||rows.length>maximumRows)
    throw new Error("退出回放超出明确读取上限");
  const positions=new Map<string,{revision:number;state:ExitEventState;quantity:number;basis:string}>();
  const digest=createHash("sha256"),reasons:Record<string,number>={},limitations=new Set<string>();
  let fills=0,netPnl=0,fees=0,gaps=0;
  for(let index=0;index<rows.length;index++) {
    try {
      const row=rows[index],id=String(row.position_id),revision=Number(row.revision),at=Number(row.observed_at);
      const p=typeof row.payload==="string"?JSON.parse(row.payload):row.payload as any;
      if(!p || typeof p!=="object" || !id || !Number.isSafeInteger(revision)||revision<1||!Number.isSafeInteger(at)||at<1)
        throw new Error("row");
      const event=p.event as ExitEvent,quote=p.quote as PaperExitQuote;
      if(!event||!quote||event.positionId!==id||event.observedAt!==at)throw new Error("identity");
      if(!readQuantExitPolicy(JSON.stringify({multiQuant:{exitPolicy:event.policy}})))throw new Error("policy");
      if(p.coverage?.limitations?.includes("monitor_state_unreadable_fixed_exit_only"))throw new Error("state_recovery_gap");
      const old=positions.get(id),before=old?.state??initialExitEventState(id,event.openedAt);
      const basis=stable([event.entry,event.leverage,event.side,event.openedAt,event.expiresAt,event.policy]);
      if(revision!==(old?.revision??0)+1 || !equal(p.before,before) || (old&&(old.quantity!==event.quantity||old.basis!==basis||old.quantity<=0)) ||
        at<=before.lastObservedAt)throw new Error("continuity");
      if(at-(old?before.lastObservedAt:event.openedAt)>30000)gaps++;
      const result=advanceExitEvent(before,event),fill=simulateExitFill(result,event,quote);
      if(!equal(p.after,fill.state)||!equal(p.candidates,result.candidates)||!equal(p.selected,result.selected??null)||
        !equal(p.coverage,result.coverage)||!equal(p.settlement,fill.settlement??null))throw new Error("reproduction");
      const remaining=fill.settlement?.remaining??event.quantity;
      positions.set(id,{revision,state:fill.state,quantity:remaining,basis});
      if(fill.settlement){fills++;netPnl+=fill.settlement.pnl;fees+=fill.settlement.fee;const reason=result.selected!.reason;reasons[reason]=(reasons[reason]??0)+1;}
      for(const limitation of result.coverage.limitations)limitations.add(limitation);
      if(event.priceSource!=="mark")limitations.add("last_price_is_not_mark_price");
      digest.update(stable([id,revision,at,p]));
    } catch {
      // No raw row/config/error content escapes into the result.
      return {protocol:1 as const,verified:false,failedRow:index+1,observationsVerified:index,
        automaticPromotionEligible:false,reason:"missing_invalid_or_nonreproducible_exit_evidence"};
    }
  }
  limitations.add("market_input_authenticity_not_proven");limitations.add("funding_not_in_exit_ledger");
  if(gaps)limitations.add("observation_gaps_over_30s");
  return {protocol:1 as const,verified:rows.length>0,observationsVerified:rows.length,positions:positions.size,
    closedPositions:[...positions.values()].filter(p=>p.quantity===0).length,fills,netPnl,fees,reasons,gaps,
    evidenceDigest:digest.digest("hex"),automaticPromotionEligible:false,
    limitations:[...limitations].sort()};
}
