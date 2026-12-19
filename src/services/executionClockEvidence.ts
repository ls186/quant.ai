/** Passive measured clock evidence. Signing offsets/fallbacks are never used as measurements. */
export type ExecutionClockEvidence={protocol:1;exchange:'binance'|'okx'|'gate';network:'testnet'|'live';host:string;path:'/fapi/v1/time'|'/api/v5/public/time'|'/api/v4/spot/time';
 requestedAt:number;receivedAt:number;serverTime:number;offsetLowerMs:number;offsetUpperMs:number};
const measurements=new WeakMap<object,ExecutionClockEvidence>();
export function recordExecutionClock(client:object,input:{exchange?:'binance'|'okx'|'gate';host:string;testnet:boolean;requestedAt:number;receivedAt:number;serverTime:number}|null){
 try {
  measurements.delete(client);if(!input)return;
  const exchange=input.exchange??'binance';
  const {requestedAt,receivedAt,serverTime}=input,host=new URL(input.host).host;
  const allowed=exchange==='okx'
    ?['www.okx.com','okx.com','aws.okx.com','my.okx.com','app.okx.com']
    :exchange==='gate'
      ?(input.testnet?['api-testnet.gateapi.io','fx-api-testnet.gateio.ws']:['api.gateio.ws'])
      :(input.testnet?['testnet.binancefuture.com','demo-fapi.binance.com']:['fapi.binance.com']);
  const path=exchange==='okx'?'/api/v5/public/time':exchange==='gate'?'/api/v4/spot/time':'/fapi/v1/time';
  if(!allowed.includes(host)||![requestedAt,receivedAt,serverTime].every(n=>Number.isSafeInteger(n)&&n>0)||requestedAt>receivedAt)return;
  measurements.set(client,{protocol:1,exchange,network:input.testnet?'testnet':'live',host,path,
   requestedAt,receivedAt,serverTime,offsetLowerMs:serverTime-receivedAt,offsetUpperMs:serverTime-requestedAt});
 }catch{ /* Diagnostics cannot change an existing request result. */ }
}
export function executionClockEvidence(client:object):ExecutionClockEvidence|null{
 const value=measurements.get(client);return value?{...value}:null;
}
