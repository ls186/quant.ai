import {traceHash,type TraceRecord,type TraceEvent} from './paperPriceTrace';

export function verifyPaperTrace(records:TraceRecord[]){
  if(!records.length)throw new Error('empty_trace');
  let previous:string|null=null;
  records.forEach((record,i)=>{
    const {hash,...body}=record;
    if(record.protocol!==1||record.seq!==i+1||record.session!==records[0].session||record.previous!==previous||
       record.tainted||traceHash(body)!==hash)throw new Error('invalid_trace_chain');
    previous=hash;
  });
  return records.map(r=>r.event);
}

/** Monitor-tick replay, not exchange execution simulation or continuous intrabar prices. */
export function replayPaperTrace(records:TraceRecord[],maxGapMs=60000){
  const events=verifyPaperTrace(records);
  const opens=events.filter((e):e is Extract<TraceEvent,{kind:'open'}>=>e.kind==='open');
  if(new Set(opens.map(o=>o.id)).size!==opens.length)throw new Error('duplicate_lifecycle');
  return opens.map(open=>{
    const invalid=(reason:string)=>({id:open.id,signalId:open.signalId,account:open.account,status:reason,variants:[] as any[]});
    const frames=events.filter((e):e is Extract<TraceEvent,{kind:'frame'}>=>e.kind==='frame'&&e.ids.includes(open.id));
    if(!frames.length||frames.at(-1)!.at<open.until)return invalid('incomplete_horizon');
    if(!['long','short'].includes(open.side)||!Number.isSafeInteger(open.at)||!Number.isSafeInteger(open.until)||open.until<=open.at||open.until-open.at>4*3600000||
      ![open.entry,open.margin,open.leverage,open.takeProfitRoi,open.stopLossRoi].every(x=>Number.isFinite(x)&&x>0)||
      !Number.isFinite(open.feeRate)||open.feeRate<0)return invalid('invalid_open');
    let last=open.at,source:string|undefined;
    for(const frame of frames){
      if(!Number.isSafeInteger(frame.at)||frame.at<last||frame.at-last>maxGapMs)return invalid('monitor_gap');last=frame.at;
      if(!(Number.isFinite(frame.prices[open.symbol])&&frame.prices[open.symbol]>0))return invalid('missing_quote');
      const provenance=frame.provenance[open.symbol] as any;
      const receipt=provenance?.receipts?.filter((r:any)=>r.method==='GET'&&r.access==='public'&&r.code==='0'&&
        r.exchange==='okx'&&r.instrument===`${open.symbol}-USDT-SWAP`&&r.path==='/api/v5/market/ticker'&&
        r.status>=200&&r.status<300&&r.requestStartedAt<=r.responseReceivedAt&&r.responseReceivedAt<=frame.at&&
        frame.at-r.requestStartedAt<=maxGapMs);
      if(provenance?.status!=='observed'||provenance?.dropped||receipt?.length!==1||frame.source!=='exchange_ticker')return invalid('unverified_source');
      const identity=JSON.stringify([receipt[0].exchange,receipt[0].host,receipt[0].path,receipt[0].dataNetwork]);
      if(source&&source!==identity)return invalid('source_changed');source=identity;
      const policy=frame.policies[open.id];
      if(frame.feeRate!==open.feeRate)return invalid('fee_changed');
      if(policy&&(policy.takeProfitRoi!==open.takeProfitRoi||policy.stopLossRoi!==open.stopLossRoi||policy.feeRate!==open.feeRate))return invalid('policy_changed');
    }
    const settings=[{name:'baseline',leverage:open.leverage,target:open.takeProfitRoi,stop:open.stopLossRoi}];
    for(const leverage of [1,3,5].filter(l=>l<open.leverage)){
      settings.push({name:`${leverage}x_same_roi`,leverage,target:open.takeProfitRoi,stop:open.stopLossRoi});
      settings.push({name:`${leverage}x_same_price`,leverage,target:open.takeProfitRoi*leverage/open.leverage,stop:open.stopLossRoi*leverage/open.leverage});
    }
    settings.push({name:'target_plus_entry_fee_budget',leverage:open.leverage,
      target:open.takeProfitRoi+2*open.feeRate*open.leverage,stop:open.stopLossRoi});
    const variants=settings.map(s=>{
      const notional=open.margin*s.leverage,sign=open.side==='long'?1:-1;
      for(const frame of frames){
        if(frame.at>open.until)break;
        const price=frame.prices[open.symbol],grossFraction=sign*(price/open.entry-1),roi=grossFraction*s.leverage;
        // Same observed price used by the service; no interpolation at an unobserved threshold.
        if(roi>=s.target||roi<=-s.stop){
          const fees=notional*open.feeRate*(1+price/open.entry),gross=notional*grossFraction;
          return {...s,status:'settled_monitor_proxy' as const,at:frame.at,price,reason:roi>=s.target?'paper_take_profit':'paper_stop_loss',
            notional,margin:open.margin,grossPnl:gross,fees,netPnl:gross-fees,netBps:(gross-fees)/notional*10000,
            doubleFeeNetBps:(gross-2*fees)/notional*10000};
        }
      }
      return {...s,status:'unresolved_at_horizon' as const,netPnl:null,netBps:null};
    });
    const actual=events.filter((e):e is Extract<TraceEvent,{kind:'close'}>=>e.kind==='close'&&e.id===open.id);
    const baseline=variants[0];
    if(actual.length!==1||baseline.status!=='settled_monitor_proxy'||actual[0].reason!==baseline.reason||
      actual[0].price!==baseline.price||Math.abs(actual[0].netPnl-baseline.netPnl!)>1e-7||
      actual[0].at<baseline.at!||actual[0].at-baseline.at!>maxGapMs)return invalid('baseline_not_reconciled');
    return {id:open.id,signalId:open.signalId,account:open.account,status:'monitor_replay_verified',variants,
      baselineReconciled:true,fullExecutionVerified:false,fundingVerified:false,source,
      opening:{at:open.at,entry:open.entry,side:open.side,symbol:open.symbol,margin:open.margin,leverage:open.leverage}};
  });
}
