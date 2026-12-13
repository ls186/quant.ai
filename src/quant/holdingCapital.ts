type Row=Record<string,unknown>;
const obj=(v:unknown):Row=>v!==null&&typeof v==="object"&&!Array.isArray(v)?v as Row:{};
const positive=(v:unknown):number|null=>typeof v==="number"&&Number.isFinite(v)&&v>0?v:null;
const safeId=(v:unknown):string|null=>typeof v==="string"&&/^[\w:./-]{1,200}$/.test(v)?v:null;
const near=(a:number,b:number)=>Number.isFinite(a)&&Number.isFinite(b)&&Math.abs(a-b)<=Math.max(1e-10,Math.max(Math.abs(a),Math.abs(b))*1e-8);
type Open={orderId:string;quantity:number;price:number|null;at:number;basis:string};

/** Historical evidence only. No current multiplier, leverage or configuration may fill a gap. */
export function holdingCapital(input:{environment:string|null;positionUid:string;symbol:string|null;side:string|null;validStructure:boolean;
  opens:Open[];orders:Array<{row:Row;context:Row}>;events:Array<{row:Row;payload:Row}>;ambiguousOrderIds:Set<string>}) {
  const entries=[...new Set(input.opens.map(f=>f.orderId))].map(orderId=>{
    const fills=input.opens.filter(f=>f.orderId===orderId),quantity=fills.reduce((n,f)=>n+f.quantity,0);
    const price=fills.every(f=>positive(f.price)!==null)?fills.reduce((n,f)=>n+f.quantity*f.price!,0)/quantity:null;
    const journals=input.orders.filter(o=>input.environment&&o.row.order_id===orderId&&o.row.action==="open"&&o.row.environment===input.environment&&
      o.row.symbol===input.symbol&&obj(o.context.signal).symbol===input.symbol&&obj(o.context.signal).side===input.side&&
      Date.parse(String(o.row.created_at))<=Math.min(...fills.map(f=>f.at)));
    const issues:string[]=[];
    const journal=journals.length===1?journals[0]:undefined;
    if(!journal)issues.push(journals.length?"opening_journal_ambiguous":"opening_journal_missing");
    const config=obj(journal?.context.config);
    const approvedMarginCapUsdt=positive(config.marginUsdt),approvedLossBudgetUsdt=positive(config.maxTradeLossUsdt);
    const requestedLeverage=positive(journal?.context.leverage);
    if(approvedMarginCapUsdt===null||approvedLossBudgetUsdt===null)issues.push("approved_budget_missing");
    const results=input.events.filter(e=>{
      const r=obj(e.payload.result);
      const explicitEnvironment=typeof e.payload.environment==="string"?e.payload.environment:obj(e.payload.environment).id;
      if(explicitEnvironment!==undefined&&explicitEnvironment!==input.environment)return false;
      if(!journal||e.row.status!=="opened"||e.row.symbol!==input.symbol||e.row.execution!==journal.row.execution||
        r.success!==true||r.positionUid!==input.positionUid||r.orderId!==orderId)return false;
      if(r.quantOrderIntentId!==undefined)return r.quantOrderIntentId===journal.row.client_order_id;
      return !input.ambiguousOrderIds.has(orderId);
    }).map(e=>({id:e.row.id,result:obj(e.payload.result)}));
    let notionalUsdt:number|null=null,initialMarginEstimateUsdt:number|null=null,recordedExecutionLeverage:number|null=null,baseQuantity:number|null=null;
    const projections=results.map(({result:r})=>({size:r.size,price:r.price,contractAmount:r.contractAmount,leverage:r.leverage,actualMargin:r.actualMargin,side:r.side,symbol:r.symbol}));
    if(!results.length)issues.push("execution_result_missing_or_ambiguous");
    else if(new Set(projections.map(p=>JSON.stringify(p))).size!==1)issues.push("execution_result_conflict");
    else{
      const r=projections[0],size=positive(r.size),base=positive(r.contractAmount),executionPrice=positive(r.price),leverage=positive(r.leverage),margin=positive(r.actualMargin);
      if(!input.validStructure||fills.some(f=>f.basis!=="owned_fills")||price===null||!size||!base||!executionPrice||!leverage||leverage<1||!margin||
        r.side!==input.side||r.symbol!==input.symbol||!near(size,quantity)||!near(executionPrice,price)||!near(base*executionPrice/leverage,margin))
        issues.push("execution_result_not_reconciled");
      else{baseQuantity=base;notionalUsdt=base*executionPrice;initialMarginEstimateUsdt=margin;recordedExecutionLeverage=leverage;}
    }
    return {orderId,filledContracts:quantity,baseQuantity,notionalUsdt,initialMarginEstimateUsdt,recordedExecutionLeverage,requestedLeverage,
      approvedMarginCapUsdt,approvedLossBudgetUsdt,issues,
      evidence:{journalId:safeId(journal?.row.client_order_id),resultEventIds:results.map(r=>safeId(r.id)).filter((id):id is string=>id!==null),
        basis:"owned_fills_and_recorded_execution_result",marginBasis:"notional_divided_by_recorded_leverage_not_exchange_margin_balance"}};
  });
  const sum=(key:"notionalUsdt"|"initialMarginEstimateUsdt")=>{const value=entries.reduce((n,e)=>n+(e[key]??0),0);return Number.isFinite(value)?value:null;};
  const complete=entries.length>0&&entries.every(e=>e.notionalUsdt!==null&&e.initialMarginEstimateUsdt!==null)&&sum("notionalUsdt")!==null&&sum("initialMarginEstimateUsdt")!==null;
  return {protocol:1,entries,complete,openingNotionalUsdt:complete?sum("notionalUsdt"):null,
    openingMarginEstimateUsdt:complete?sum("initialMarginEstimateUsdt"):null,
    limitations:["opening_turnover_not_current_exposure","margin_estimate_not_exchange_balance","budgets_are_per_order_not_additive","missing_history_not_filled_from_current_configuration"]};
}
