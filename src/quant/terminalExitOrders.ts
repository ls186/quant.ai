import type {ExecutionFill} from "../services/executionFills";
import {inspectRecoveryOrder} from "./orderObservation";
import {recordQuantOrderObservation} from "./orderObservation";
import {createHash} from "node:crypto";
import type {Client} from "@libsql/client";
import {poolNear} from "./positionPoolProof";

/** Each exact exit ID must be terminal; a balance change or nearby timestamp is not an order link. */
export async function proveTerminalExitOrders(client:{getOrder?:(id:string,contract:string)=>Promise<any>},
  contract:string,side:"long"|"short",fills:ExecutionFill[],boundary:number,
  journal?:{db:Client;environment:string;symbol:string}){
  if(!client.getOrder||!fills.length||fills.some(f=>f.contract!==contract||f.positionSide!==side||
    f.side!==(side==="long"?"sell":"buy")||f.timestamp<=boundary||!Number.isFinite(f.realizedPnl)))
    throw new Error("incomplete_terminal_exit_evidence");
  for(const id of new Set(fills.map(f=>f.orderId))){
    const group=fills.filter(f=>f.orderId===id),quantity=group.reduce((n,f)=>n+f.quantity,0);
    const raw=await client.getOrder(id,contract),size=Number(raw?.size);
    if(!Number.isFinite(size)||Math.sign(size)!==(side==="long"?-1:1)||Math.abs(size)<quantity-1e-10)
      throw new Error("exit_order_direction_or_quantity_conflict");
    const observed=inspectRecoveryOrder(raw,{contract,size,reduceOnly:true},id);
    if(journal)await recordQuantOrderObservation(journal.db,{environment:journal.environment,symbol:journal.symbol,
      client_order_id:`bridge-exit-${createHash("sha256").update(JSON.stringify([journal.environment,contract,id])).digest("hex")}`},observed);
    if(!observed.isTerminal||!poolNear(observed.filledSize,quantity))throw new Error("exit_order_not_terminal_or_incomplete");
  }
}
