import { nativeProtectionView } from "./nativeProtectionView";
import type { Client } from "@libsql/client";
import type { IExchangeClient } from "./exchangeClient";
import { quantEnvironment } from "../quant/environment";
import type { AccountHalt } from "./accountSafety";
import { statfs } from "node:fs/promises";

export function haltTiming(halt: AccountHalt | null, now = Date.now()) {
  if (!halt) return null;
  const start = Date.parse(halt.initialTriggeredAt || halt.triggeredAt);
  const durationMs = Number.isFinite(start) && start <= now ? now - start : null;
  return { durationMs, overdue: durationMs === null || durationMs >= 300_000 };
}

export async function readAuditHealth(db: Client, halt: AccountHalt | null) {
  const read = async (key: string) => {
    const row = (await db.execute({sql:"SELECT value FROM system_config WHERE key=?",args:[key]})).rows[0];
    try { return JSON.parse(String(row?.value)); } catch { return null; }
  };
  const reset = await read("safety:last_account_halt_reset");
  const report = await read("audit:demo-execution:" + quantEnvironment().id);
  return {
    halt: haltTiming(halt),
    lastRecovery: reset?.previousHalt ? { ...haltTiming(reset.previousHalt, Date.parse(reset.reconciledAt)),
      mode: reset.mode, reconciledAt: reset.reconciledAt } : null,
    execution: report && { ...report, stale: !(Date.now() - report.at < 15 * 60_000) }
  };
}

type Reader = Pick<IExchangeClient,"getPositions"|"getPendingOrderRisk"|"getExecutionFills"|"getOrder">;
const contract = (s: unknown) => String(s).toUpperCase().replace(/_?USDT$/, "") + "_USDT";
const equal = (a: number, b: number) => Math.abs(a-b) <= Math.max(1e-10,Math.abs(b)*1e-7);
// Exchange order avgPrice / position entryPrice can be rounded (e.g. 7 decimals on Binance)
// while userTrades weighted avg retains full precision.
const avgPriceEqual = (a: number, b: number) => Math.abs(a-b) <= Math.max(1e-7,Math.abs(b)*1e-6);
type Group = { qty:number; cost:number; side:string };
function accumulate(groups:Map<string,Group>, key:string, qty:number, price:number, side:string) {
  const g = groups.get(key) || {qty:0,cost:0,side};
  if(g.side!==side) g.side="mixed";
  g.qty+=qty;
  g.cost+=qty*price;
  groups.set(key,g);
}

// Independent observation only. Never repair trades or write to order/position tables.
export async function auditDemoExecution(db:Client, client:Reader, now=Date.now()) {
  const env=quantEnvironment();
  if(env.exchange!=="binance" || env.network!=="testnet" || env.account==="unconfigured")return;
  const key="audit:demo-execution:"+env.id;
  const issues:string[]=[];
  const unavailable:string[]=[];
  const counts={orders:0,fills:0,positions:0,protections:0,receipts:0,zeroFill:0};
  const disk=await statfs(".voltagent").catch(()=>null);
  const freeMiB=disk ? Math.floor(disk.bavail*disk.bsize/1048576) : null;
  const diskWarning=!disk || disk.bavail<disk.blocks*0.15 || Number(freeMiB)<2048;
  const since=new Date(now-86400000).toISOString();
  const rows=async(sql:string,...args:string[])=>(await db.execute({sql,args})).rows;
  let stage="binding";
  try {
    const binding=(await rows("SELECT value FROM system_config WHERE key='quant:execution_environment'"))[0];
    if(JSON.parse(String(binding?.value)).id!==env.id)throw Error("environment");
    stage="positions";
    const positions=await client.getPositions(2,{forceRefresh:true});
    const pending=await client.getPendingOrderRisk();
    const pointers = new Map((await rows(`SELECT key,value FROM system_config
      WHERE key GLOB 'safety:native_stop:*' OR key GLOB 'safety:native_tp:*'`))
      .map(row => [String(row.key), nativeProtectionView(String(row.key), row.value, env.id)]));
    const local=await rows(`SELECT symbol,side,quantity,entry_price,0 equity,NULL sl,NULL tp,NULL stop_loss,NULL take_profit FROM positions WHERE quantity<>0
      UNION ALL SELECT symbol,side,quantity,entry_price,1,
        COALESCE(NULLIF(native_stop_order_id,''),json_extract(metadata_json,'$.nativeStopOrderId')),
        json_extract(metadata_json,'$.nativeTpOrderId'),stop_loss,take_profit
      FROM tokenized_stock_contract_positions WHERE status='OPEN'`);
    const symbols=new Set<string>();
    const book=new Map<string,Group>();
    const remote=new Map<string,Group>();
    const verified = new Set<string>();
    for(const p of local){
      const c=contract(p.symbol);
      symbols.add(c);
      accumulate(book,c+":"+p.side,Math.abs(Number(p.quantity)),Number(p.entry_price),String(p.side));
      for(const field of ["sl","tp"]){
        const key = "safety:native_" + (field === "sl" ? "stop" : "tp") + ":" + c + ":" + p.side;
        const pointer = pointers.get(key);
        const id = p.equity ? p[field] : pointer?.id;
        const price = p.equity ? Number(field === "sl" ? p.stop_loss : p.take_profit) : pointer?.price;
        // TP is optional, but a corrupt or foreign pointer must not disappear from the audit.
        if (field === "tp" && !id && (p.equity || !pointers.has(key))) continue;
        if (!id || !price || !pending.some(o => {
          const a = o.algo;
          return o.kind === "conditional" && o.id === String(id) && contract(o.contract) === c && o.reduceOnly &&
            a?.closePosition && a.status === "NEW" && a.side === (p.side === "short" ? "buy" : "sell") &&
            (a.positionSide === p.side || a.positionSide === "both") &&
            a.type === (field === "sl" ? "STOP_MARKET" : "TAKE_PROFIT_MARKET") && equal(a.price, price);
        })) issues.push("protection:"+c+":"+field);
        else verified.add(String(id));
      }
    }
    counts.protections = verified.size;
    for (const o of pending) {
      if (o.kind === "conditional" && o.algo?.closePosition && !verified.has(o.id) &&
          ["STOP_MARKET","TAKE_PROFIT_MARKET"].includes(o.algo.type) &&
          !issues.includes("protection:"+contract(o.contract)+":"+(o.algo.type === "STOP_MARKET" ? "sl" : "tp")))
        issues.push("untracked_protection:"+contract(o.contract)+":"+o.id);
    }
    for(const p of positions){
      if(Number(p.size)===0)continue;
      const c=contract(p.contract);
      symbols.add(c);
      const side=p.positionSide==="short" || Number(p.size)<0?"short":"long";
      accumulate(remote,c+":"+side,Math.abs(Number(p.size)),Number(p.entryPrice),side);
      counts.positions++;
    }
    function compare(a:Map<string,Group>,b:Map<string,Group>,label:string){
      for(const id of new Set([...a.keys(),...b.keys()])){
        const x=a.get(id),y=b.get(id);
        if(!x || !y || !equal(x.qty,y.qty) || !avgPriceEqual(x.cost/x.qty,y.cost/y.qty) || x.side!==y.side)
          issues.push(label+":"+id);
      }
    }
    compare(book,remote,"position");
    stage="ledger";
    const receiptSince=new Date(now-86400000-3600000).toISOString();
    const ledger=new Map<string,Group>();
    const receiptLedger=new Map<string,Group>();
    const trades=await rows(`SELECT symbol,order_id,quantity,price,type,side,timestamp FROM trades WHERE status='filled' AND julianday(timestamp)>=julianday(?)
      UNION ALL SELECT symbol,order_id,quantity,price,type,side,timestamp FROM tokenized_stock_contract_trades WHERE julianday(timestamp)>=julianday(?)`,receiptSince,receiptSince);
    for(const t of trades){
      const c=contract(t.symbol);
      const side=(t.type==="open")===(t.side==="long")?"buy":"sell";
      accumulate(receiptLedger,c+":"+t.order_id,Number(t.quantity),Number(t.price),side);
      const ts=Date.parse(String(t.timestamp||""));
      if(!Number.isFinite(ts) || ts>=now-86400000){
        symbols.add(c);
        accumulate(ledger,c+":"+t.order_id,Number(t.quantity),Number(t.price),side);
      }
    }
    const intents=await rows(`SELECT symbol,order_id,status FROM quant_order_intents WHERE environment=? AND julianday(updated_at)>=julianday(?)
      UNION ALL SELECT symbol,order_id,status FROM tokenized_stock_resting_orders WHERE environment=? AND julianday(updated_at)>=julianday(?)
      UNION ALL SELECT symbol,order_id,status FROM llm_resting_orders WHERE environment=? AND julianday(updated_at)>=julianday(?)
      UNION ALL SELECT contract,order_id,status FROM tokenized_stock_contract_orders WHERE environment=? AND julianday(created_at)>=julianday(?)`,
      env.id,since,env.id,since,env.id,since,env.id,since);
    const zero=new Set<string>();
    const resting=await rows(`SELECT symbol,order_id FROM tokenized_stock_resting_orders WHERE environment=? AND status='open'
      UNION ALL SELECT symbol,order_id FROM llm_resting_orders WHERE environment=? AND status='open'`,env.id,env.id);
    for(const order of resting){
      const c=contract(order.symbol);
      symbols.add(c);
      if(!pending.some(o=>o.id===String(order.order_id) && contract(o.contract)===c && o.kind==="regular"))
        issues.push("missing_order:"+c+":"+order.order_id);
    }
    for(const order of pending){
      if(order.kind!=="regular")continue;
      const c=contract(order.contract);
      symbols.add(c);
      if(!order.reduceOnly && ![...resting,...intents].some(i=>contract(i.symbol)===c && String(i.order_id)===order.id))
        issues.push("untracked_order:"+c+":"+order.id);
    }
    for(const i of intents){
      if(!i.order_id)continue;
      const c=contract(i.symbol),id=c+":"+i.order_id;
      symbols.add(c);
      if(["expired","cancelled","unfilled"].includes(String(i.status)))zero.add(id);
      if(["filled","completed"].includes(String(i.status)) && !receiptLedger.has(id))issues.push("missing_trade:"+id);
    }
    stage="receipts";
    const receipts=await rows(`SELECT a.status,a.receipt FROM ai_portfolio_actions a JOIN ai_portfolio_cycles c ON a.cycle_id=c.id WHERE c.environment=? AND a.updated>=? AND a.receipt IS NOT NULL`,env.id,String(now-86400000));
    for(const r of receipts){
      const receipt=JSON.parse(String(r.receipt));
      if(!receipt?.orderId)continue;
      counts.receipts++;
      const matches=[...receiptLedger].filter(([k])=>k.endsWith(":"+receipt.orderId));
      if(r.status==="settled" ? matches.length!==1 || !equal(matches[0][1].qty,Number(receipt.quantity)) :
        matches.length && ["failed","rejected","cancelled","unfilled"].includes(String(r.status)))
        issues.push("portfolio_receipt:"+receipt.orderId);
    }
    for(const cycle of await rows("SELECT actions_json,status FROM tokenized_stock_contract_cycles WHERE environment=? AND julianday(updated_at)>=julianday(?)",env.id,since)){
      for(const a of JSON.parse(String(cycle.actions_json))){
        if(!a.orderId || a.dryRun || a.type==="protection")continue;
        const id=contract(a.symbol)+":"+a.orderId;
        counts.receipts++;
        if((["filled","partially_filled"].includes(a.state) && !receiptLedger.has(id)) ||
          (["expired","cancelled","unfilled","rejected","failed"].includes(a.state) && receiptLedger.has(id)) ||
          (cycle.status==="failed" && a.type==="place_limit" && ["cancelled","expired"].includes(a.state)))
          issues.push("equity_receipt:"+id);
      }
    }
    stage="exchange";
    const fills=new Map<string,Group>();
    const checked=new Set<string>();
    if(symbols.size>16 || zero.size>8)unavailable.push("query_budget");
    for(const c of [...symbols].slice(0,16)){
      try {
        for(const f of await client.getExecutionFills(c,{startTime:now-86400000,endTime:now})){
          accumulate(fills,c+":"+f.orderId,f.quantity,f.price,f.side);
          counts.fills++;
        }
        checked.add(c);
      } catch {unavailable.push("fills:"+c);}
    }
    counts.orders=fills.size;
    compare(new Map([...ledger].filter(([id])=>checked.has(id.split(":")[0]))),fills,"trade");
    for(const id of [...zero].slice(0,8)){
      const [c,oid]=id.split(":");
      try {
        const o=await client.getOrder(oid,c);
        if(o.id!==oid || !["cancelled","expired","rejected"].includes(o.status) || o.filled==null ||
          Number(o.filled)!==0 || receiptLedger.has(id) || fills.has(id))issues.push("zero_fill:"+id);
        counts.zeroFill++;
      } catch {unavailable.push("order:"+id);}
    }
  } catch { unavailable.push(stage); }
  const result={at:now,since,counts,freeMiB,diskWarning,issues:issues.slice(0,30),issueCount:issues.length,unavailable,
    status:unavailable.length?"incomplete":issues.length?"mismatch":"matched"};
  // Keep one day of five-minute observations, including transient discrepancies.
  await db.execute("CREATE TABLE IF NOT EXISTS demo_execution_audits(environment TEXT,at INTEGER,report TEXT NOT NULL,PRIMARY KEY(environment,at))");
  const json=JSON.stringify(result);
  await db.batch([
    {sql:"INSERT OR REPLACE INTO demo_execution_audits VALUES(?,?,?)",args:[env.id,now,json]},
    {sql:"DELETE FROM demo_execution_audits WHERE environment=? AND at<?",args:[env.id,now-86400000]},
    {sql:"INSERT OR REPLACE INTO system_config(key,value,updated_at) VALUES(?,?,?)",args:[key,json,new Date(now).toISOString()]}
  ],"write");
  return result;
}
