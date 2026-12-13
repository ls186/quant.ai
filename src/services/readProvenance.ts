import {AsyncLocalStorage} from 'node:async_hooks';
export type ReadReceipt = {
  exchange:'okx'|'binance';transport:'rest';host:string;path:string;method:'GET';
  requestStartedAt:number;responseReceivedAt:number;simulatedHeader:boolean;
  access:'public'|'account';dataNetwork:'shared_public'|'testnet'|'live';
  status:number;code:string;instrument:string|null;
};
type Context={receipts:ReadReceipt[];dropped:number;parent?:Context};
const context=new AsyncLocalStorage<Context>();
export function replayReadProvenance(receipts: readonly ReadReceipt[], dropped: number): void {
  let current = context.getStore();
  while (current) {
    const available = 64 - current.receipts.length;
    current.receipts.push(...receipts.slice(0, available).map(receipt => ({ ...receipt })));
    current.dropped += dropped + Math.max(0, receipts.length - available);
    current = current.parent;
  }
}
/** Public Binance reads only; never receives or stores a signed URL, query or headers. */
export function recordBinancePublicRead(input:{host:string;path:string;testnet:boolean;startedAt:number;receivedAt:number;status:number;instrument?:unknown}){
 try {
  let current=context.getStore();if(!current)return;
  const host=new URL(input.host).host,allowed=input.testnet?['testnet.binancefuture.com','demo-fapi.binance.com']:['fapi.binance.com'];
  if(!allowed.includes(host)||!/^\/fapi\/v1\/[A-Za-z]+$/.test(input.path))return;
  const receipt:ReadReceipt={exchange:'binance',transport:'rest',host,path:input.path,method:'GET',
   requestStartedAt:input.startedAt,responseReceivedAt:input.receivedAt,simulatedHeader:false,access:'public',
   dataNetwork:input.testnet?'testnet':'live',status:input.status,code:input.status>=200&&input.status<300?'0':'http_error',
   instrument:typeof input.instrument==='string'?input.instrument:null};
  while(current){if(current.receipts.length<64)current.receipts.push(receipt);else current.dropped++;current=current.parent;}
 }catch{ /* Passive sidecar only. */ }
}
/** No headers, query strings, identities, payloads or credentials enter this sidecar. */
export function recordOkxRead(input:{url:string;path:string;publicEndpoint:boolean;testnet:boolean;startedAt:number;receivedAt:number;status:number;code:string;instrument?:unknown}) {
  try {
    let current=context.getStore();if(!current)return;
    const receipt:ReadReceipt={exchange:'okx',transport:'rest',host:new URL(input.url).host,path:input.path,method:'GET',
      requestStartedAt:input.startedAt,responseReceivedAt:input.receivedAt,
      simulatedHeader:!input.publicEndpoint&&input.testnet,access:input.publicEndpoint?'public':'account',
      dataNetwork:input.publicEndpoint?'shared_public':input.testnet?'testnet':'live',
      status:input.status,code:input.code,instrument:typeof input.instrument==='string'?input.instrument:null};
    while(current){if(current.receipts.length<64)current.receipts.push(receipt);else current.dropped++;current=current.parent;}
  } catch { /* Audit collection must not change exchange behavior. */ }
}
export async function captureReadProvenance<T>(call:()=>Promise<T>, isolated = false){
  const state:Context={receipts:[],dropped:0,parent:isolated ? undefined : context.getStore()};
  return context.run(state,async()=>{
    const value=await call();
    return {value,provenance:{protocol:1 as const,receipts:state.receipts,dropped:state.dropped,
      status:state.dropped?'truncated':state.receipts.some(r=>r.code==='0')?'observed':'unknown_cache_ws_or_fallback'}};
  });
}
