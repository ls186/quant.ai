import {provePositionFillLedger} from "../../quant/positionFillLedger";
import type {ExecutionFill} from "../../services/executionFills";
import {tapeHash,type ChainFrame} from "./executionChainTape";

const near=(a:number,b:number)=>Number.isFinite(a)&&Number.isFinite(b)&&Math.abs(a-b)<=Math.max(1e-8,Math.abs(b)*1e-8);
const number=(v:unknown)=>{
  if(v===null||v===undefined||v===""||typeof v==="boolean"||!Number.isFinite(Number(v))) throw new Error("baseline_missing_number");
  return Number(v);
};
export type BaselineHistory={fills:Map<string,string>;positionUid?:string;entryOrderId?:string};
/** Counterfactual wallet baseline. Funding bills remain observed account cash, not simulated income.
 * Evidence consistency is verified; completeness/source authenticity remains operator-attested. */
export function stripCapturedTarget(input:{
  proof:any;account:ChainFrame["account"];positions:any[];symbol:string;side:"long"|"short";
  environment:string;from:number;through:number;multiplier:number;history:BaselineHistory;
}) {
  const {proof:p,account,positions,symbol,side,environment,from,through,multiplier,history}=input;
  if(!p||p.protocol!=="captured_target_baseline_v1"||p.environment!==environment||p.contract!==`${symbol}_USDT`||
    p.side!==side||p.from!==from||p.through!==through||p.complete!==true||!p.sourceReference?.trim()||
    p.accountSemantics!=="wallet_available_net_trade_cash_minus_position_margin"||!p.positionUid||!p.entryOrderId||
    !Array.isArray(p.fills)||!p.fills.length||!Array.isArray(p.orders)||!p.orders.length||
    history.positionUid&&history.positionUid!==p.positionUid||history.entryOrderId&&history.entryOrderId!==p.entryOrderId)
    throw new Error("baseline_identity_or_window");
  const fills=p.fills as ExecutionFill[],opening=side==="long"?"buy":"sell";
  if(new Set(p.orders.map((o:any)=>o.id)).size!==p.orders.length||
    p.orders.some((o:any)=>!o.id||o.contract!==p.contract||!["filled","cancelled"].includes(o.status)||
      !["buy","sell"].includes(o.side)||typeof o.filledQuantity!=="number"||o.filledQuantity<=0||
      !near(fills.filter(f=>f.orderId===o.id&&f.side===o.side).reduce((n,f)=>n+f.quantity,0),o.filledQuantity))||
    fills.some(f=>!p.orders.some((o:any)=>o.id===f.orderId&&o.side===f.side)||
      f.timestamp<=from||!Number.isFinite(f.realizedPnl)))
    throw new Error("baseline_terminal_orders_or_fills");
  for(const [id,hash] of history.fills) if(!fills.some(f=>f.id===id&&tapeHash(f)===hash)) throw new Error("baseline_history_changed");
  const ledger=provePositionFillLedger({fills,contract:p.contract,side,entryOrderId:p.entryOrderId,
    openings:p.orders.filter((o:any)=>o.side===opening).map((o:any)=>({orderId:o.id,quantity:o.filledQuantity})),
    startTime:from,endTime:through,multiplier});
  const targets=positions.filter(v=>v.contract===p.contract&&number(v.size)!==0);
  if(targets.length!==(ledger.quantity>0?1:0)) throw new Error("baseline_position_count");
  let margin=0,upl=0;
  if(ledger.quantity>0) {
    const v=targets[0],mode=String(v.positionSide??"").toLowerCase();
    const positionSide=["both","net"].includes(mode)?(number(v.size)>0?"long":"short"):mode;
    if(positionSide!==side||!near(Math.abs(number(v.size)),ledger.quantity)||!near(number(v.entryPrice),ledger.entryPrice)||
      number(v.leverage)<=0) throw new Error("baseline_position_mismatch");
    margin=number(v.margin);upl=number(v.unrealisedPnl);
    if(margin<0||!near(upl,(side==="long"?1:-1)*(number(v.markPrice)-ledger.entryPrice)*ledger.quantity*multiplier))
      throw new Error("baseline_margin_or_unrealized");
  }
  const cash=fills.reduce((n,f)=>n+(f.side===opening?0:f.realizedPnl!)-f.fee,0);
  if(number(account.positionMargin)+1e-8<margin) throw new Error("baseline_margin_exceeds_account");
  const normalized={...account,total:String(number(account.total)-cash),
    available:String(number(account.available)-cash+margin),
    positionMargin:String(Math.max(0,number(account.positionMargin)-margin)),
    unrealisedPnl:String(number(account.unrealisedPnl)-upl)};
  if(number(normalized.available)<0) throw new Error("baseline_negative_available");
  history.positionUid=p.positionUid;history.entryOrderId=p.entryOrderId;
  history.fills=new Map(fills.map(f=>[f.id,tapeHash(f)]));
  return {account:normalized,positions:positions.filter(v=>v.contract!==p.contract),
    audit:{protocol:p.protocol,positionUid:p.positionUid,entryOrderId:p.entryOrderId,proofHash:tapeHash(p),
      removedTradeCash:cash,removedMargin:margin,removedUnrealized:upl,remainingQuantity:ledger.quantity,
      fundingTreatment:"retain_observed_account_funding",verifiedAuthenticity:false}};
}
