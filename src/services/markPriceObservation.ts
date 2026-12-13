export type MarkPriceObservation={protocol:1;contract:string;source:string;price:number;priceSource:"mark";
  requestedAt:number;receivedAt:number;exchangeTime:number|null;freshness:"exchange_time"|"request_window_only"};

/** Also used during recorded-event replay; use the event's clock, never the wall clock. */
export function assertMarkPriceObservation(value:MarkPriceObservation,contract:string,source:string,now:number) {
  if(!value||value.protocol!==1||value.contract!==contract||value.source!==source||value.priceSource!=="mark"||
    !Number.isSafeInteger(now)||value.receivedAt>now||now-value.requestedAt>5000||!Number.isFinite(value.price)||value.price<=0||
    !/^(binance|okx|gate):(live|testnet)$/.test(source))throw new Error("标记价证据身份、时效或来源不一致");
  const [exchange,network]=source.split(":") as ["binance"|"okx"|"gate","live"|"testnet"];
  const row=exchange==="binance"?{symbol:contract.replace("_USDT","USDT"),markPrice:value.price,time:value.exchangeTime}:
    exchange==="okx"?{instId:contract.replace("_USDT","-USDT-SWAP"),markPx:value.price,ts:value.exchangeTime}:{contract,mark_price:value.price};
  const verified=parseMarkPrice(exchange,network,contract,row,value.requestedAt,value.receivedAt);
  if(value.freshness!==verified.freshness||value.exchangeTime!==verified.exchangeTime||
    (value.exchangeTime!==null&&now-value.exchangeTime>5000))throw new Error("标记价时间证据不一致或过期");
}

/** Dedicated public responses only; never infer a mark from last/index/ticker aliases. */
export function parseMarkPrice(exchange:"binance"|"okx"|"gate",network:"live"|"testnet",contract:string,
  row:any,requestedAt:number,receivedAt=Date.now()):MarkPriceObservation {
  if(!["binance","okx","gate"].includes(exchange)||!["live","testnet"].includes(network)||!/^[A-Z0-9]+_USDT$/.test(contract)||!row||typeof row!=="object"||Array.isArray(row)||
    ![requestedAt,receivedAt].every(n=>Number.isSafeInteger(n)&&n>0)||receivedAt<requestedAt||receivedAt-requestedAt>5000)
    throw new Error("标记价响应或请求时间无效/过期");
  const expected=exchange==="binance"?contract.replace("_USDT","USDT"):exchange==="okx"?contract.replace("_USDT","-USDT-SWAP"):contract;
  const identity=exchange==="binance"?row.symbol:exchange==="okx"?row.instId:row.contract;
  const raw=exchange==="binance"?row.markPrice:exchange==="okx"?row.markPx:row.mark_price??row.markPrice;
  const price=(typeof raw==="string"&&/^\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(raw)||typeof raw==="number")?Number(raw):NaN;
  if(identity!==expected||!Number.isFinite(price)||price<=0)throw new Error("标记价合约或价格不可核验");
  const rawTime=exchange==="binance"?row.time:row.ts;
  const exchangeTime=exchange==="gate"?null:(typeof rawTime==="number"||typeof rawTime==="string"&&/^\d+$/.test(rawTime)?Number(rawTime):NaN);
  if(exchangeTime!==null&&(!Number.isSafeInteger(exchangeTime)||exchangeTime<=0||exchangeTime>receivedAt+2000||receivedAt-exchangeTime>5000))
    throw new Error("标记价交易所时间缺失或过期");
  return {protocol:1,contract,source:`${exchange}:${network}`,price,priceSource:"mark",requestedAt,receivedAt,exchangeTime,
    freshness:exchangeTime===null?"request_window_only":"exchange_time"};
}
