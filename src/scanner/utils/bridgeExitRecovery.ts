import type {IExchangeClient} from "../../services/exchangeClient";
import {checkedPoolFills,poolNear} from "../../quant/positionPoolProof";
import {proveTerminalExitOrders} from "../../quant/terminalExitOrders";

/** Reconcile exact later terminal orders against the observed remaining quantity. */
export async function proveBridgeFullExit(client:IExchangeClient,input:{
  symbol:string;side:"long"|"short";entryOrderId:string;quantity:number;remaining?:number;startTime:number;entryBoundary:number;
}){
  const contract=`${input.symbol}_USDT`,through=Date.now();
  const all=checkedPoolFills(await client.getExecutionFills(contract,{startTime:input.startTime,endTime:through}),
    input.symbol,input.side,input.startTime,through);
  const later=all.filter(f=>f.timestamp>=input.entryBoundary&&f.orderId!==input.entryOrderId);
  if(!later.length||
    later.some(f=>f.timestamp<=input.entryBoundary||f.side!==(input.side==="long"?"sell":"buy"))||
    !poolNear(later.reduce((n,f)=>n+f.quantity,0),input.quantity-(input.remaining??0)))
    throw new Error("bridge_full_exit_fill_evidence_missing");
  await proveTerminalExitOrders(client,contract,input.side,later,input.entryBoundary);
}
