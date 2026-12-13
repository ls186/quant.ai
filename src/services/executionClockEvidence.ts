/** Passive measured clock evidence. Signing offsets/fallbacks are never used as measurements. */
export type ExecutionClockEvidence={protocol:1;exchange:'binance';network:'testnet'|'live';host:string;path:'/fapi/v1/time';
 requestedAt:number;receivedAt:number;serverTime:number;offsetLowerMs:number;offsetUpperMs:number};
const measurements=new WeakMap<object,ExecutionClockEvidence>();
export function recordExecutionClock(client:object,input:{host:string;testnet:boolean;requestedAt:number;receivedAt:number;serverTime:number}|null){
 try {
  measurements.delete(client);if(!input)return;
  const {requestedAt,receivedAt,serverTime}=input,host=new URL(input.host).host;
  const allowed=input.testnet?['testnet.binancefuture.com','demo-fapi.binance.com']:['fapi.binance.com'];
  if(!allowed.includes(host)||![requestedAt,receivedAt,serverTime].every(n=>Number.isSafeInteger(n)&&n>0)||requestedAt>receivedAt)return;
  measurements.set(client,{protocol:1,exchange:'binance',network:input.testnet?'testnet':'live',host,path:'/fapi/v1/time',
   requestedAt,receivedAt,serverTime,offsetLowerMs:serverTime-receivedAt,offsetUpperMs:serverTime-requestedAt});
 }catch{ /* Diagnostics cannot change an existing request result. */ }
}
export function executionClockEvidence(client:object):ExecutionClockEvidence|null{
 const value=measurements.get(client);return value?{...value}:null;
}
