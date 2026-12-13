import {binancePrivateRestBaseUrl} from './binanceEndpointConfig';
import {getOkxRestBaseUrl} from './okxEndpointConfig';

let active = 0;
/** Independent, unsigned, bounded GET. No adapter retries or trading/account rate-limit queues. */
export async function probeExecutionQuote(identity: {exchange: 'binance'|'okx'|'gate'; testnet: boolean}, contract: string, executionMarket=false, timeoutMs=300) {
  if (active >= 2 || !/^[A-Z0-9]+_USDT$/.test(contract)) return null;
  const {exchange,testnet}=identity;
  const url=exchange==='binance' ? `${binancePrivateRestBaseUrl(testnet)}/fapi/v1/depth?symbol=${contract.replace('_','')}&limit=5`
    : exchange==='okx' ? `${getOkxRestBaseUrl()}/api/v5/market/books?instId=${contract.replace('_USDT','-USDT-SWAP')}&sz=5`
    : `https://${testnet?'api-testnet.gateapi.io':'api.gateio.ws'}/api/v4/futures/usdt/order_book?contract=${contract}&limit=5`;
  active++;
  try {
    const requestedAt=Date.now();
    const simulated=exchange==='okx'&&testnet&&executionMarket;
    const response=await fetch(url,{signal:AbortSignal.timeout(timeoutMs),redirect:'error',...(simulated?{headers:{'x-simulated-trading':'1'}}:{})});
    if (!response.ok) return null;
    const body:any=await response.json();
    if (exchange==='okx' && String(body?.code)!=='0') return null;
    const b=exchange==='okx'?body?.data?.[0]:body;
    const bid=Number(exchange==='gate'?b?.bids?.[0]?.p:b?.bids?.[0]?.[0]);
    const ask=Number(exchange==='gate'?b?.asks?.[0]?.p:b?.asks?.[0]?.[0]);
    const raw=Number(exchange==='okx'?b?.ts:exchange==='binance'?b?.T:b?.update);
    const timestamp=exchange==='gate' && raw>=946684800 && raw<4102444800 ? Math.round(raw*1000):raw;
    if (!(Number.isFinite(bid)&&bid>0&&Number.isFinite(ask)&&ask>=bid&&Number.isSafeInteger(timestamp)&&timestamp>0)) return null;
    const levels=(rows:any[])=>rows.slice(0,5).map(r=>({p:Number(exchange==='gate'?r.p:r[0]),s:Number(exchange==='gate'?r.s:r[1])}));
    return {bid,ask,exchangeTimestamp:timestamp,exchangeTimestampRaw:raw,source:`${exchange}.isolated_public_orderbook`,
      depth:{bids:levels(b.bids),asks:levels(b.asks),limit:5,quantityUnit:exchange==='okx'?'contracts':'exchange_native'},
      requestReceipt:{host:new URL(url).host,path:new URL(url).pathname,method:'GET',requestedAt,receivedAt:Date.now(),simulatedHeader:simulated,contract},
      marketNetwork:exchange==='okx'&&!simulated?'shared_public':testnet?'testnet':'live',timestampBasis:'exchange_and_local'};
  } finally {active--;}
}
