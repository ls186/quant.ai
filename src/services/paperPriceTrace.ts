import {createHash,randomUUID} from 'node:crypto';
import {appendFile,mkdir} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {createLogger} from '../utils/loggerUtils';

const logger=createLogger({name:'paper-price-trace',level:'info'});
export type TraceOpen={id:string;signalId:string;account:string;symbol:string;side:'long'|'short';
  at:number;entry:number;margin:number;leverage:number;feeRate:number;takeProfitRoi:number;stopLossRoi:number};
export type TraceEvent=
  | ({kind:'open';until:number}&TraceOpen)
  | {kind:'frame';at:number;ids:string[];prices:Record<string,number>;source:string;provenance:Record<string,unknown>;feeRate:number;
      policies:Record<string,{takeProfitRoi:number;stopLossRoi:number;feeRate:number}>}
  | {kind:'close';id:string;at:number;price:number;reason:string;netPnl:number}
  | {kind:'end';id:string;at:number;reason:'horizon'};
export type TraceRecord={protocol:1;session:string;seq:number;previous:string|null;tainted:boolean;event:TraceEvent;hash:string};
export const traceHash=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
export const paperTraceId=(signalId:string,account:string,openedAt:string)=>traceHash([signalId,account,openedAt]);

/** One bounded session, no restart stitching. Missing tails remain incomplete evidence. */
export class PaperPriceTrace {
  private watches=new Map<string,TraceOpen&{until:number}>();
  private sequence=0;private previous:string|null=null;private queue=Promise.resolve();private pending=0;private tainted=false;private bytes=0;
  readonly session=randomUUID();
  constructor(private sink:(record:TraceRecord)=>Promise<void>,readonly horizonMs=4*3600000){}
  private emit(event:TraceEvent){
    if(this.pending>=64){this.tainted=true;return;}
    const body={protocol:1 as const,session:this.session,seq:++this.sequence,previous:this.previous,tainted:this.tainted,event};
    const record={...body,hash:traceHash(body)};
    const bytes=Buffer.byteLength(JSON.stringify(record));
    if(bytes>65536||this.bytes+bytes>64*1024*1024){this.tainted=true;return;}
    this.bytes+=bytes;this.previous=record.hash;this.pending++;
    this.queue=this.queue.then(()=>this.sink(record)).catch(()=>{
      this.tainted=true;logger.warn('影子价格轨迹写入失败；该采集会话不得用作完整收益证据');
    }).finally(()=>{this.pending--;});
  }
  open(input:TraceOpen){
    if(this.watches.has(input.id))return;
    if(this.watches.size>=128){this.tainted=true;return;}
    const watch={...input,until:input.at+this.horizonMs};this.watches.set(input.id,watch);
    this.emit({kind:'open',...watch});
  }
  symbols(at:number){
    // Leave up to one minute for the first observation at/after the horizon.
    for(const [id,w] of this.watches)if(at>w.until+60000){this.emit({kind:'end',id,at,reason:'horizon'});this.watches.delete(id);}
    return [...new Set([...this.watches.values()].map(w=>w.symbol))];
  }
  frame(input:Omit<Extract<TraceEvent,{kind:'frame'}>,'kind'|'ids'>){
    const ids=[...this.watches.keys()];if(!ids.length)return;
    const symbols=new Set([...this.watches.values()].map(w=>w.symbol));
    this.emit({kind:'frame',...input,ids,prices:Object.fromEntries(Object.entries(input.prices).filter(([s])=>symbols.has(s))),
      provenance:Object.fromEntries(Object.entries(input.provenance).filter(([s])=>symbols.has(s)))});
    for(const [id,w] of this.watches)if(input.at>=w.until){this.emit({kind:'end',id,at:input.at,reason:'horizon'});this.watches.delete(id);}
  }
  close(event:Omit<Extract<TraceEvent,{kind:'close'}>,'kind'>){this.emit({kind:'close',...event});}
  flush(){return this.queue;}
}

let singleton:PaperPriceTrace|undefined;
export function paperPriceTrace(){
  if(process.env.PAPER_PRICE_TRACE_ENABLED!=='true')return undefined;
  if(!singleton){
    const directory=resolve(process.env.PAPER_PRICE_TRACE_DIR||'logs/paper-price-traces');
    const file=join(directory,`${Date.now()}-${randomUUID()}.jsonl`);
    singleton=new PaperPriceTrace(async record=>{await mkdir(directory,{recursive:true});await appendFile(file,JSON.stringify(record)+'\n',{mode:0o600});});
  }
  return singleton;
}
