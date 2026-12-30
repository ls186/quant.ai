import {nativeExitReceipt} from "./nativeExitReceipt";
import type { Client } from "@libsql/client";
import type { IExchangeClient } from "./exchangeClient";
import { quantEnvironment } from "../quant/environment";
import { getChinaTimeISO } from "../utils/timeUtils";

type Leg={type:string;success:boolean;state?:string;intentId?:string;dryRun?:boolean;message?:string;orderId?:string};
export function equityStatus(actions:Leg[]){
  // A same-cycle cancellation supersedes the earlier open receipt, including
  // a fill discovered while cancelling. Keep both receipts in the audit trail.
  const legs=actions.filter((a,i)=>a.type!=="protection" &&
    !(a.type==="place_limit" && a.state==="open" && a.intentId && actions.slice(i+1).some(b=>
      b.type==="cancel_limit" && b.intentId===a.intentId && b.success &&
      ["cancelled","filled","partially_filled"].includes(b.state??""))));
  if(!legs.length) return undefined;
  if(legs.some(a=>a.state==="reconciling"))return "reconciling";
  // A terminal, zero-fill entry is neither an execution failure nor a successful fill.
  const submitted = legs.filter(a => a.state !== "rejected");
  if (submitted.length && submitted.every(a => ["expired","cancelled","unfilled"].includes(a.state ?? ""))) {
    if(submitted.every(a=>a.state==="expired"))return "expired";
    if(submitted.every(a=>a.state==="cancelled"))return "cancelled";
    return "unfilled";
  }
  if(legs.every(a=>a.state==="rejected"))return "rejected";
  if (submitted.length && submitted.every(a => ["open","expired","cancelled","unfilled"].includes(a.state ?? "")) &&
      submitted.some(a => a.state === "open")) return "resting";
  if(legs.some(a=>a.state==="filled" && !a.success) || legs.some(a=>a.state==="partially_filled") || (legs.some(a=>a.success) && legs.some(a=>!a.success)))return "partial";
  if(legs.some(a=>a.state==="open"))return "resting";
  return legs.every(a=>a.success)?"executed":"failed";
}

export async function recordPendingExecution(db:Client,action:string,symbol:string,positionUid:unknown,res:any,stage?:string){
  const intentId=res.quantOrderIntentId || res.orderIntentId;
  if(!intentId)return;
  const entry={action,symbol,positionUid,stage,intentId,status:"reconciling",environment:quantEnvironment().id};
  await db.execute({sql:"INSERT INTO agent_decisions(timestamp,iteration,market_analysis,decision,actions_taken,account_value,positions_count) VALUES(?,0,?,?,?,0,0)",
    args:[getChinaTimeISO(),JSON.stringify({...entry,trigger:action}),"成交待核验 "+symbol,JSON.stringify([entry])]});
}

const messages:Record<string,string>={expired:"挂单到期 · 未成交",rejected:"已拒绝",filled:"已成交",partially_filled:"部分成交",unfilled:"未成交",failed:"执行失败",cancelled:"已撤单",open:"挂单中",reconciling:"成交待核验"};
const parse=(s:unknown)=>{try{return JSON.parse(String(s));}catch{return null;}};
const ok=(state:string)=>["filled","partially_filled","open"].includes(state);
const indexedDbs = new WeakSet<object>();
export async function syncBusinessReceipts(db:Client,client:IExchangeClient,env=quantEnvironment().id){
  const tables=new Set((await db.execute("SELECT name FROM sqlite_master WHERE type='table'")).rows.map(r=>r.name));
  const ensureIndexes = !indexedDbs.has(db);
  const rows=async(sql:string,...args:any[])=>(await db.execute({sql,args})).rows;
  const lookup=async(id:string,table="quant_order_intents")=>{
    if(!id || !tables.has(table))return;
    const resting=table.endsWith("resting_orders");
    const row=(await rows(`SELECT * FROM ${table} WHERE environment=? AND ${resting?"id":"client_order_id"}=?`,env,id))[0];
    if(!row)return;
    let state=String(row.status);
    if(state==="completed"){
      const requested=Math.abs(Number(parse(row.request_json)?.size));
      let filled=Number(row.observed_quantity);
      if(table==="quant_order_intents" && tables.has("trades")){
        const t=(await rows("SELECT SUM(quantity) AS q FROM trades WHERE symbol=? AND order_id=? AND type=? AND status='filled'",row.symbol,row.order_id,row.action))[0];
        if(t?.q==null || !Number.isFinite(Number(t.q)) || Number(t.q)<=0) return;
        filled=Number(t.q);
      }
      state=filled>0 && requested>filled+1e-10?"partially_filled":"filled";
    }
    if(state==="unfilled" && !row.order_id && row.action==="close"){
      if(table==="quant_order_intents" && tables.has("quant_events")){
        const native=await nativeExitReceipt(db,env,id,String(row.symbol),parse(row.context_json)?.position?.position_uid);
        if(native) return native;
      }
      if(table==="tokenized_stock_contract_orders" && row.fill_evidence_json){
        const proof=parse(row.fill_evidence_json);
        if(proof?.environment===env && proof.clientOrderId===id && proof.nativeOrderId &&
            ["native_stop_triggered","native_take_profit"].includes(proof.source)){
          const tp=proof.source==="native_take_profit";
          return {state:"filled",success:true,message:tp?"原生止盈已成交":"原生止损已成交",orderId:proof.nativeOrderId,
            quantity:proof.quantity,source:tp?"native_take_profit":"native_stop",intentState:"unfilled"};
        }
      }
    }
    if(state==="aborted")state="failed";
    if(table==="tokenized_stock_resting_orders" && ["expired","cancelled"].includes(state)){
      if(row.filled_quantity==null || Number(row.filled_quantity)!==0)return;
      if(row.cancel_reason==="exchange_rejected")state="rejected";
      else if(state==="expired" && /^exchange_cancell?ed$/.test(String(row.cancel_reason)) &&
        Date.parse(String(row.updated_at)) < Date.parse(String(row.expires_at)))state="cancelled";
    } else if(state==="expired")state="cancelled";
    if(!messages[state] || state==="reconciling")return;
    return {state,success:ok(state),message:messages[state],orderId:row.order_id?String(row.order_id):undefined};
  };
  if(tables.has("midterm_trend_events")){
    try {
      if (ensureIndexes) await db.execute("CREATE INDEX IF NOT EXISTS idx_pending_4h_receipts ON midterm_trend_events(environment) WHERE status='receipt_pending'");
      for(const row of await rows("SELECT id,details_json FROM midterm_trend_events WHERE status='receipt_pending' AND environment=?",env)){
        try {
          const d=parse(row.details_json);
          const gtx=d?.orderResult?.clientOrderId;
          const result=await lookup(gtx || d?.intentId,gtx?"llm_resting_orders":"quant_order_intents");
          if(!result)continue;
          const status=gtx?(result.state==="open"?"placed":result.state):
            result.source || (result.state==="filled"?"reversal_exit":"reversal_exit_"+result.state);
          await rows("UPDATE midterm_trend_events SET status=?,reason=?,details_json=? WHERE id=? AND environment=? AND status='receipt_pending'",
            status,result.message,JSON.stringify({...d,receipt:result}),row.id,env);
        } catch {}
      }
    } catch {}
  }
  if(tables.has("agent_decisions")){
    try {
      if (ensureIndexes) await db.execute("CREATE INDEX IF NOT EXISTS idx_pending_decision_receipts ON agent_decisions(decision) WHERE decision GLOB '成交待核验 *'");
      for(const row of await rows("SELECT id,market_analysis,actions_taken FROM agent_decisions WHERE decision GLOB '成交待核验 *'")){
        try {
          const entry=parse(row.market_analysis);
          if(entry?.environment!==env)continue;
          const result=await lookup(entry.intentId);
          if(!result)continue;
          const update={...result,status:result.state};
          const parsedActions=parse(row.actions_taken);
          const firstAction=Array.isArray(parsedActions) && parsedActions[0] && typeof parsedActions[0]==="object" ? parsedActions[0] : {};
          await rows("UPDATE agent_decisions SET market_analysis=?,decision=?,actions_taken=? WHERE id=? AND actions_taken=?",
            JSON.stringify({...entry,...update}),result.message+" "+entry.symbol,JSON.stringify([{...firstAction,...update}]),row.id,row.actions_taken);
        } catch {}
      }
    } catch {}
  }
  if(tables.has("system_config")){
    try {
      if (ensureIndexes) await db.execute(`CREATE INDEX IF NOT EXISTS idx_pending_review_receipts ON system_config(key) WHERE key GLOB 'audit:decision-dispatch:*' AND instr(value,'"status":"reconciling"')>0`);
      for(const row of await rows(`SELECT key,value FROM system_config WHERE key GLOB 'audit:decision-dispatch:*' AND instr(value,'"status":"reconciling"')>0`)){
        try {
          const job=parse(row.value);
          if(job?.environment!==env || job.status==="running" || !Array.isArray(job.executions))continue;
          let change=false;
          for(const e of job.executions){
            if(e?.status!=="reconciling")continue;
            const result=await lookup(e.result?.quantOrderIntentId);
            if(!result)continue;
            e.status=result.state;e.result={...e.result,...result,reasonCode:result.state,recovered:true};change=true;
          }
          if(change)await rows("UPDATE system_config SET value=? WHERE key=? AND value=?",JSON.stringify(job),row.key,row.value);
        } catch {}
      }
    } catch {}
  }
  if(tables.has("tokenized_stock_contract_cycles")){
    try {
      if (ensureIndexes) await db.execute("CREATE INDEX IF NOT EXISTS idx_equity_cycle_receipts ON tokenized_stock_contract_cycles(environment,status)");
      for(const row of await rows(`SELECT id,status,actions_json FROM tokenized_stock_contract_cycles WHERE environment=? AND (status IN ('reconciling','resting') OR (status='failed' AND (instr(actions_json,'"state":"cancelled"')>0 OR instr(actions_json,'"state":"expired"')>0)) OR (status='partial' AND instr(actions_json,'"state":"open"')>0))`,env)){
        try {
          const legs:Leg[]=parse(row.actions_json);
          if(!Array.isArray(legs))continue;
          let confirmed=false;
          const legacy=row.status==="failed";
          const terminal = legs.filter(a => a.state !== "rejected");
          if(legacy && (!terminal.length || legs.some(a => a.type !== "place_limit") ||
            terminal.some(a => !a.intentId || a.dryRun || !["expired","cancelled"].includes(a.state ?? ""))))continue;
          let matched = 0;
          for(const a of legs){
            if(!a.intentId || a.dryRun || (legacy && a.state==="rejected") || (!legacy && !["reconciling","open"].includes(a.state || "")))continue;
            const result=await lookup(a.intentId,a.type.endsWith("_limit")?"tokenized_stock_resting_orders":"tokenized_stock_contract_orders");
            if(!result || (a.type==="cancel_limit" && result.state==="open"))continue;
            if(legacy && (!a.orderId || result.orderId!==a.orderId || !["expired","cancelled"].includes(result.state)))continue;
            matched++;
            confirmed=true;
            Object.assign(a,result,{success:a.type==="cancel_limit"?result.state==="cancelled":result.success});
          }
          const json=JSON.stringify(legs);
          if(confirmed && (!legacy || matched===terminal.length) && (legacy || json!==row.actions_json))await rows("UPDATE tokenized_stock_contract_cycles SET actions_json=?,status=?,updated_at=? WHERE environment=? AND id=? AND actions_json=? AND status=?",
            json,equityStatus(legs),new Date().toISOString(),env,row.id,row.actions_json,row.status);
        } catch {}
      }
    } catch {}
  }
  if(tables.has("dashboard_trade_receipts")){
    try {
      let remoteReads=0;
      for(const row of await rows("SELECT id,response FROM dashboard_trade_receipts WHERE http=202 AND response IS NOT NULL ORDER BY random()")){
        try {
          const data=parse(row.response);
          if(data?.receiptEnvironment!==env || data.state!=="reconciling")continue;
          const inner=data.result || data;
          const id=inner.intentId || inner.quantOrderIntentId || inner.clientOrderId || data.intentId || data.data?.quantOrderIntentId;
          if(!id)continue;
          let result;
          if(inner.executionType==="limit" && inner.contract && inner.clientOrderId){
            if(++remoteReads>3)continue;
            const {verifyManualOrder}=await import("./manualPositionOpsService");
            result=await verifyManualOrder(client,inner.contract,inner.orderId,id);
          }else if(String(id).startsWith("open:") && tables.has("position_action_intents")){
            const a=(await rows("SELECT status,order_id FROM position_action_intents WHERE intent_id=?",id))[0];
            if(a?.status==="committed")result={success:true,state:"filled",orderId:a.order_id,message:"已成交"};
            else if(inner.contract && inner.clientOrderId && ++remoteReads<=3){
              const {verifyManualOrder}=await import("./manualPositionOpsService");
              const confirmed=await verifyManualOrder(client,inner.contract,String(a?.order_id || ""),inner.clientOrderId);
              if(["unfilled","rejected"].includes(confirmed.state))result=confirmed;
              else if(["filled","partially_filled"].includes(confirmed.state) && tables.has("trades")){
                const symbol=inner.contract.replace(/_USDT$/,"");
                const t=(await rows("SELECT quantity FROM trades WHERE type='open' AND status='filled' AND symbol=? AND order_id=?",symbol,confirmed.orderId))[0];
                if(t && "filledQuantity" in confirmed && Number(t.quantity)===confirmed.filledQuantity)result=confirmed;
              }
            }
          }else{
            result=await lookup(id) || await lookup(id,"llm_resting_orders") || await lookup(id,"tokenized_stock_contract_orders") || await lookup(id,"tokenized_stock_resting_orders");
          }
          if(!result || result.state==="reconciling")continue;
          for(const target of [inner,data,data.data]){
            if(target?.reasonCode==="receipt_pending")delete target.reasonCode;
          }
          Object.assign(inner,result);Object.assign(data,result);
          if(data.data?.state==="reconciling")Object.assign(data.data,result);
          await rows("UPDATE dashboard_trade_receipts SET response=?,http=? WHERE id=? AND response=?",JSON.stringify(data),result.success?200:409,row.id,row.response);
        } catch {}
      }
    } catch {}
  }
  if (ensureIndexes && tables.has("midterm_trend_events") && tables.has("agent_decisions") && tables.has("system_config") && tables.has("tokenized_stock_contract_cycles")) {
    indexedDbs.add(db);
  }
}
