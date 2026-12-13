import {evidenceTime, object, type EvidenceRow} from '../../quant/holdingDiagnostics';
import type {buildHistoricalEntries} from './historicalEntries';
type Entry = ReturnType<typeof buildHistoricalEntries>['items'][number];

// This is the persisted runtime identity, not a nearest-time match.
function signalIdentity(signal: EvidenceRow, execution: unknown): string | null {
  if (typeof signal.symbol !== 'string' || typeof signal.strategy !== 'string' ||
    !Number.isSafeInteger(signal.barClose) || !['paper','testnet','live'].includes(String(execution))) return null;
  if (signal.validation != null && signal.validation !== 'testnet_cadence') return null;
  const cadenceSuffix = signal.validation === 'testnet_cadence' ? ':validation' : '';
  return `signal:${signal.symbol}:${signal.strategy}:${signal.barClose}:${execution}${cadenceSuffix}`;
}
function sameSignal(left: EvidenceRow, right: EvidenceRow) {
  const canonical=(value:unknown):unknown => Array.isArray(value) ? value.map(canonical) :
    value!==null && typeof value==='object' ? Object.fromEntries(Object.entries(value).sort(([a],[b])=>a.localeCompare(b)).map(([key,item])=>[key,canonical(item)])) : value;
  return JSON.stringify(canonical(left))===JSON.stringify(canonical(right));
}

export function buildQuantSignalCohort(events: EvidenceRow[], orders: EvidenceRow[], entries: Entry[],
  window: {from: number; to: number; outcomesUntil: number}, limit=100) {
  if (![window.from,window.to,window.outcomesUntil].every(Number.isSafeInteger) || window.from>=window.to || window.outcomesUntil<window.to)
    throw new Error('Invalid quant cohort window');
  const selected = events.filter(event => String(event.id).startsWith('signal:') &&
    (evidenceTime(event.created_at) ?? -Infinity)>=window.from && (evidenceTime(event.created_at) ?? Infinity)<window.to);
  const grouped = new Map<string,EvidenceRow[]>();
  for (const event of selected) grouped.set(String(event.id), [...(grouped.get(String(event.id))||[]),event]);
  const items = [...grouped].map(([signalId, rows]) => {
    const event=rows[0], signal=object(object(event.payload).signal);
    const identityValid=signalIdentity(signal,event.execution)===signalId;
    const matchedOrders=orders.filter(order => order.action==='open' &&
      (evidenceTime(order.created_at) ?? Infinity)<window.outcomesUntil &&
      signalIdentity(object(object(order.context_json).signal),order.execution)===signalId);
    const environments=new Set(matchedOrders.map(order=>String(order.environment||'')));
    const conflictingRows=rows.some(row=>row.status!==event.status || row.execution!==event.execution || row.created_at!==event.created_at ||
      !sameSignal(signal,object(object(row.payload).signal)));
    let ambiguous=!identityValid || conflictingRows || environments.size>1 || environments.has('') ||
      matchedOrders.some(order=>!sameSignal(signal,object(object(order.context_json).signal)));
    const filledOrders=new Set<string>(), zeroFillOrders=new Set<string>();
    for(const order of matchedOrders) {
      const entry=entries.find(item=>item.environment===order.environment && item.symbol===signal.symbol &&
        item.owner==='quant' && item.status!=='incomplete' && item.openingOrderIds.includes(String(order.order_id)) &&
        item.openedAt<window.outcomesUntil);
      const statusKnown=(evidenceTime(order.updated_at) ?? Infinity)<window.outcomesUntil;
      if(entry) filledOrders.add(String(order.client_order_id));
      if(statusKnown && order.status==='unfilled') {
        if(entry) ambiguous=true;
        else zeroFillOrders.add(String(order.client_order_id));
      }
    }
    const outcome=ambiguous ? 'ambiguous' : filledOrders.size ? 'entry_recorded' :
      matchedOrders.length && zeroFillOrders.size===matchedOrders.length ? 'terminal_zero_fill' :
      matchedOrders.length ? 'execution_unresolved' : 'no_linked_order';
    return {signalId,symbol:String(event.symbol),execution:String(event.execution),createdAt:evidenceTime(event.created_at),
      latestRecordedSignalStatus:String(event.status), outcome, environment:environments.size===1?[...environments][0]:null,
      orderIntentIds:matchedOrders.map(order=>String(order.client_order_id)),
      filledOrderCount:ambiguous?0:filledOrders.size, terminalZeroFillOrderCount:ambiguous?0:zeroFillOrders.size};
  }).sort((a,b)=>(b.createdAt??0)-(a.createdAt??0)||a.signalId.localeCompare(b.signalId));
  const count=(outcome:string)=>items.filter(item=>item.outcome===outcome).length;
  const snapshotStatuses:Record<string,number>={};
  for(const item of items) snapshotStatuses[item.latestRecordedSignalStatus]=(snapshotStatuses[item.latestRecordedSignalStatus]||0)+1;
  return {population:'quant_signal_claims_created_in_window' as const,window,signalCount:items.length,
    signalsWithRecordedEntry:count('entry_recorded'), terminalZeroFill:count('terminal_zero_fill'),
    executionUnresolved:count('execution_unresolved'), noLinkedOrder:count('no_linked_order'),ambiguous:count('ambiguous'),
    latestSnapshotSignalStatuses:snapshotStatuses,
    limitations:['信号状态会原地更新且没有状态变更时间；状态分布仅代表读取快照，不能重建历史截止时刻的拦截或错误状态',
      '订单按冻结信号身份及参数关联；多账户冲突保留歧义，未关联订单不等于从未提交',
      '开仓依赖独立账本证据；终态零成交只使用观察截止前已更新的订单意图，不把未成交记成亏损或仓位'],
    items:items.slice(0,Math.max(1,Math.min(500,limit)))};
}
