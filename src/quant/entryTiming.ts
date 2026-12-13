import {randomUUID} from 'node:crypto';

export type EntryTimingStage = {
  stage:string; startedAt:number; endedAt:number; durationMs:number; elapsedMs:number;
  quoteAgeMs:number|null; quoteMaxAgeMs:number|null;
};

/** Diagnostic only. Wall time correlates logs; monotonic time measures elapsed work. */
export function createEntryTiming(emit:(record:EntryTimingStage & {traceId:string})=>void,
  quote:()=>{receivedAt:number;maxAgeMs:number}|undefined,
  clock={wall:()=>Date.now(),monotonic:()=>performance.now()}) {
  const traceId=randomUUID(),startedAt=clock.wall(),started=clock.monotonic();
  let stage='entry_preflight',stageAt=startedAt,stageStart=started,finished=false;
  const stages:EntryTimingStage[]=[];
  const record=()=>{
    const endedAt=clock.wall(),now=clock.monotonic(),reference=quote();
    const item={stage,startedAt:stageAt,endedAt,durationMs:Math.max(0,now-stageStart),elapsedMs:Math.max(0,now-started),
      quoteAgeMs:reference?endedAt-reference.receivedAt:null,quoteMaxAgeMs:reference?.maxAgeMs??null};
    stages.push(item);
    // Telemetry must never affect order execution or cleanup.
    try {emit({...item,traceId});} catch {}
    return {endedAt,now};
  };
  return {
    begin(next:string) {
      if(finished)return;
      const {endedAt,now}=record();stage=next;stageAt=endedAt;stageStart=now;
    },
    finish() {if(!finished){record();finished=true;}},
    snapshot() {return {version:1 as const,traceId,startedAt,stages:stages.map(item=>({...item}))};},
  };
}
export type EntryTimingSnapshot=ReturnType<ReturnType<typeof createEntryTiming>['snapshot']>;
