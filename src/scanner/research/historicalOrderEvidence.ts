import {proveOpeningFills} from "../../quant/openFillProof";
import {checkedPoolFills} from "../../quant/fillFieldsProof";
import {tapeHash} from "./executionChainTape";
/** Persisted exact IDs only. This tier cannot impersonate a full market/account tape. */
export function replayHistoricalOrderEvidence(input:any){
  if(input.protocol!=="okx_order_evidence_v1"||input.source!=="okx:testnet"||
    ![input.orders,input.observations,input.fills,input.fundingBills].every(Array.isArray))
    throw new Error("invalid_historical_order_evidence");
  if(new Set(input.orders.map((o:any)=>`${o.environment}:${o.client_order_id}`)).size!==input.orders.length)
    throw new Error("duplicate_historical_order_identity");
  const results=input.orders.map((order:any)=>{
    try{
      if(!/^okx:testnet:[a-z0-9]+$/.test(order.environment)||!order.order_id||
        !["open","close"].includes(order.action))throw new Error("missing_order_identity");
      if(input.orders.filter((o:any)=>o.environment===order.environment&&o.order_id===order.order_id).length!==1)
        throw new Error("order_identity_not_unique");
      const request=JSON.parse(order.request_json);
      if(request.clientOrderId!==order.client_order_id||request.contract!==`${order.symbol}_USDT`||
        !Number.isFinite(request.size)||request.size===0)throw new Error("invalid_historical_request");
      const receipts=input.observations.filter((o:any)=>o.client_order_id===order.client_order_id)
        .sort((a:any,b:any)=>a.observed_at-b.observed_at).map((o:any)=>{
          const r=JSON.parse(o.payload);
          if(o.id!==tapeHash(r)||r.protocol!==1||typeof r.isTerminal!=="boolean"||
            !Number.isSafeInteger(o.observed_at)||o.observed_at<=0)throw new Error("invalid_observation_integrity");
          return r;
        });
      if(!receipts.length||receipts.some((r:any)=>r.environment!==order.environment||r.clientOrderId!==order.client_order_id||
        r.orderId!==order.order_id||r.contract!==request.contract||r.size!==request.size||
        !Number.isFinite(r.filledSize)||r.filledSize<0||r.filledSize>Math.abs(request.size)))
        throw new Error("missing_or_conflicting_order_receipts");
      const terminal=receipts.filter((r:any)=>r.isTerminal===true);
      if(!terminal.length||terminal.some((r:any)=>r.filledSize!==terminal[0].filledSize)||
        receipts.some((r:any,i:number)=>r.filledSize>terminal[0].filledSize||
          (i>0&&(r.filledSize<receipts[i-1].filledSize||(receipts[i-1].isTerminal&&!r.isTerminal)))))
        throw new Error("terminal_fill_conflict");
      const rows=input.fills.filter((f:any)=>f.environment===order.environment&&f.order_id===order.order_id);
      const fills=rows.map((r:any)=>JSON.parse(r.payload));
      const side=order.action==="open"?(request.size>0?"long":"short"):(request.size<0?"long":"short");
      if(rows.some((r:any,i:number)=>r.fill_id!==fills[i].id||r.contract!==request.contract||
        r.timestamp!==fills[i].timestamp||r.type!==order.action||!r.position_uid)||
        new Set(rows.map((r:any)=>r.position_uid)).size>1)throw new Error("fill_assignment_conflict");
      checkedPoolFills(fills,order.symbol,side,0,Number.MAX_SAFE_INTEGER);
      if(fills.some((f:any)=>f.orderId!==order.order_id||f.positionSide!==side||
        f.side!==(request.size>0?"buy":"sell"))||
        Math.abs(fills.reduce((n:number,f:any)=>n+f.quantity,0)-terminal[0].filledSize)>1e-9)
        throw new Error("incomplete_order_fills");
      if(terminal[0].filledSize>0&&order.action==="open")
        proveOpeningFills(fills,{orderId:order.order_id,contract:request.contract,side,startTime:0,
          endTime:Number.MAX_SAFE_INTEGER,filledSize:terminal[0].filledSize});
      return {clientOrderId:order.client_order_id,orderId:order.order_id,status:"verified_order_evidence",
        action:order.action,quantity:terminal[0].filledSize,fillCount:fills.length,
        averagePrice:fills.length?fills.reduce((n:number,f:any)=>n+f.quantity*f.price,0)/terminal[0].filledSize:null,
        fee:fills.reduce((n:number,f:any)=>n+f.fee,0)};
    }catch(e){return {clientOrderId:order.client_order_id,orderId:order.order_id,status:"insufficient_evidence",reason:String(e)};}
  });
  return {protocol:"historical_order_evidence_replay_v1",source:input.source,inputHash:tapeHash(input),
    results,total:results.length,verified:results.filter((r:any)=>r.status==="verified_order_evidence").length,
    fundingBillCount:input.fundingBills.length,fullDownstreamPassed:false,eligibleForPromotion:false,
    limitations:["persisted_receipts_not_external_authentication","no_complete_market_account_ai_tape",
      "funding_bills_not_complete_query_coverage","order_evidence_not_strategy_profitability"]};
}
