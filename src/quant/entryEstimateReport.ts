import {createHash} from 'node:crypto';

type Row = Record<string,unknown>;
function object(value:unknown):Row|null {
  if(typeof value==='string') {try {value=JSON.parse(value);}catch{return null;}}
  return value!==null && typeof value==='object' && !Array.isArray(value)?value as Row:null;
}
const count=(group:Record<string,number>,key:string)=>{group[key]=(group[key]??0)+1;};
const metric=(value:unknown)=>typeof value==='number'&&Number.isFinite(value)?value:null;

/** Inputs are complete activity-window sources, not paginated lists. No runtime or exchange imports. */
export function buildEntryEstimateReport(events:Iterable<Row>|null,orders:Iterable<Row>|null) {
  const sources={events:{available:events!==null,rows:0,malformedPayloads:0,withoutEstimate:0},
    orders:{available:orders!==null,rows:0,malformedPayloads:0,withoutEstimate:0}};
  const signalStatuses:Record<string,number>={},reasonCodes:Record<string,number>={},orderStatuses:Record<string,number>={};
  const reasonStages:Record<string,number>={};
  const snapshots=new Map<string,Row>();
  let estimateReferences=0,invalidEstimates=0;
  const consume=(value:unknown)=>{
    estimateReferences++;
    const row=object(value);
    if(!row){invalidEstimates++;return;}
    const {hash,...payload}=row;
    const comparison=object(row.comparison),order=object(row.order);
    const valid=typeof hash==='string'&&/^[a-f0-9]{64}$/.test(hash)&&
      createHash('sha256').update(JSON.stringify(payload)).digest('hex')===hash&&row.version===1&&row.mode==='observe'&&
      ['long','short'].includes(String(row.side))&&['market','protected_ioc','passive_maker'].includes(String(order?.executionType))&&
      ['anchor','reference','budget'].every(key=>typeof object(comparison?.[key])?.allowed==='boolean')&&
      (order?.executionType==='market'?comparison?.protectedIoc===null:typeof object(comparison?.protectedIoc)?.allowed==='boolean');
    if(!valid){invalidEstimates++;return;}
    snapshots.set(hash as string,row);
  };
  for(const row of events??[]) {
    sources.events.rows++;
    count(signalStatuses,String(row.status??'unknown'));
    const payload=object(row.payload);
    if(!payload){sources.events.malformedPayloads++;continue;}
    const result=object(payload.result);
    count(reasonCodes,typeof result?.reasonCode==='string'?result.reasonCode:'unclassified');
    if(typeof result?.reasonCode==='string') {
      const stage=object(result.evidence)?.stage;
      count(reasonStages,`${result.reasonCode}:${typeof stage==='string'?stage:'unspecified'}`);
    }
    if(result?.entryEstimate!==undefined)consume(result.entryEstimate);
    else sources.events.withoutEstimate++;
  }
  for(const row of orders??[]) {
    sources.orders.rows++;
    count(orderStatuses,String(row.status??'unknown'));
    const context=object(row.context_json);
    if(!context){sources.orders.malformedPayloads++;continue;}
    if(context.entryEstimate!==undefined)consume(context.entryEstimate);
    else sources.orders.withoutEstimate++;
  }
  const comparisons:Record<string,{eligible:number;allowed:number;blocked:number}>={};
  for(const key of ['anchor','reference','budget','protectedIoc'])comparisons[key]={eligible:0,allowed:0,blocked:0};
  const bySide:Record<string,number>={},byExecutionType:Record<string,number>={};
  const differences={anchorPassBudgetBlock:0,referencePassBudgetBlock:0,budgetBlockIocPass:0,budgetPassIocBlock:0};
  const aggregates:Record<string,{count:number;sum:number;min:number|null;max:number|null}>={};
  const add=(key:string,value:unknown)=>{
    const number=metric(value);if(number===null)return;
    const group=aggregates[key]??={count:0,sum:0,min:null,max:null};
    group.count++;group.sum+=number;group.min=group.min===null?number:Math.min(group.min,number);group.max=group.max===null?number:Math.max(group.max,number);
  };
  for(const row of snapshots.values()) {
    const comparison=object(row.comparison)!;
    count(bySide,String(row.side));count(byExecutionType,String(object(row.order)!.executionType));
    const allowed=(key:string)=>object(comparison[key])?.allowed;
    for(const key of Object.keys(comparisons)) {
      const item=object(comparison[key]);if(!item)continue;
      comparisons[key].eligible++;comparisons[key][item.allowed?'allowed':'blocked']++;
      const evidence=item.allowed?item:object(item.evidence);
      add(key+'.rewardRisk',evidence?.rewardRisk);add(key+'.edgeBps',evidence?.edgeBps);
      const entry=metric(item.entry),stop=metric(evidence?.stopPrice);
      if(entry!==null&&entry>0&&stop!==null)add(key+'.priceRisk',row.side==='long'?(entry-stop)/entry:(stop-entry)/entry);
    }
    if(allowed('anchor')===true&&allowed('budget')===false)differences.anchorPassBudgetBlock++;
    if(allowed('reference')===true&&allowed('budget')===false)differences.referencePassBudgetBlock++;
    if(allowed('budget')===false&&allowed('protectedIoc')===true)differences.budgetBlockIocPass++;
    if(allowed('budget')===true&&allowed('protectedIoc')===false)differences.budgetPassIocBlock++;
    const costs=object(row.costs);
    for(const key of ['feeBpsPerSide','slippageBpsPerSide','maxSpreadBps'])add('costs.'+key,costs?.[key]);
  }
  return {version:1,sources,complete:events!==null&&orders!==null,comparisonEvidenceAvailable:snapshots.size>0,signalStatuses,reasonCodes,reasonStages,orderStatuses,
    estimateReferences,invalidEstimates,uniqueEstimateSnapshots:snapshots.size,
    repeatedValidReferences:estimateReferences-invalidEstimates-snapshots.size,bySide,byExecutionType,comparisons,differences,
    metrics:Object.fromEntries(Object.entries(aggregates).map(([key,value])=>[key,{count:value.count,mean:value.sum/value.count,min:value.min,max:value.max}])),
    limitations:[
      'Activity sources use creation time; statuses are latest in the supplied snapshot, not historical as-of states.',
      'Estimate content hashes are deduplicated across event and order evidence; unique snapshots are not trade or account counts.',
      'Comparisons are recorded same-input estimates, not realized execution outcomes or a profitability experiment.',
      'Missing historical estimates and unclassified reasons remain missing; no quotes or rejection stages are inferred from free text.',
      'Order unfilled counts are journal terminal-zero-fill states, not reconstructed exchange-fill verification; market orders have no IOC comparison.',
      'Complete means both tables were readable; it does not establish historical retention or business evidence completeness.'
    ]};
}
