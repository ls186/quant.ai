import './helpers/offlineTrading.mjs';
import assert from 'node:assert/strict';
Object.assign(process.env,{EXCHANGE:'binance',BINANCE_USE_TESTNET:'true',TRADING_ACCOUNT_ID:'fixture-a',
  TRADABLE_UNIVERSE_TTL_MS:'60000',TRADABLE_UNIVERSE_EMPTY_TTL_MS:'10000'});
const {BinanceClient}=await import('../../src/services/binanceClient');
const {getTradableUniverse,getCachedTradableBaseSymbols,getCryptoDirectoryStatus}=await import('../../src/system/tradableUniverse');
const original=BinanceClient.prototype.getAllContracts,clock=Date.now;
let now=clock(),calls=0,rows:any=[{symbol:'BTCUSDT',status:'TRADING',contractType:'PERPETUAL',quoteAsset:'USDT',marginAsset:'USDT'}],fail=false;
Date.now=()=>now;
BinanceClient.prototype.getAllContracts=async()=>{calls++;if(fail)throw new Error('fixture temporary 503');return rows;};
try {
  assert.deepEqual((await getTradableUniverse()).map(x=>x.symbol),['BTC']);
  await getTradableUniverse();assert.equal(calls,1);
  process.env.BINANCE_USE_TESTNET='false';
  assert.deepEqual(getCachedTradableBaseSymbols(),[],'No testnet cache exposed on live');
  rows=[{symbol:'ETHUSDT',status:'TRADING',contractType:'PERPETUAL',quoteAsset:'USDT',marginAsset:'USDT'}];
  assert.deepEqual((await getTradableUniverse()).map(x=>x.symbol),['ETH']);assert.equal(calls,2);
  process.env.TRADING_ACCOUNT_ID='fixture-b';
  fail=true;
  assert.deepEqual(await getTradableUniverse(),[],'No other-account stale fallback on outage');
  assert.deepEqual(getCachedTradableBaseSymbols(),[]);
  fail=false;rows=[{symbol:'SOLUSDT',status:'TRADING',contractType:'PERPETUAL',quoteAsset:'USDT',marginAsset:'USDT'}];
  assert.deepEqual((await getTradableUniverse()).map(x=>x.symbol),['SOL']);
  now+=60000;assert.deepEqual(getCachedTradableBaseSymbols(),[],'Expired synchronous cache is unavailable');
  fail=true;assert.deepEqual(await getTradableUniverse(),[],'Expired data never served indefinitely');
  fail=false;rows=[];
  await getTradableUniverse();const emptyCalls=calls;
  assert.equal(getCryptoDirectoryStatus(),"empty");
  now+=9999;await getTradableUniverse();assert.equal(calls,emptyCalls);
  now++;rows=[{symbol:'ADAUSDT',status:'TRADING',contractType:'PERPETUAL',quoteAsset:'USDT',marginAsset:'USDT'}];
  assert.deepEqual((await getTradableUniverse()).map(x=>x.symbol),['ADA'],'Empty result recovers after finite TTL');
  rows={bad:'shape'};
  assert.deepEqual(await getTradableUniverse({forceRefresh:true}),[]);
  assert.equal(getCryptoDirectoryStatus(),"unavailable");
  assert.deepEqual(getCachedTradableBaseSymbols(),[],'Malformed response is not a valid empty cache');
  rows=[{symbol:'XRPUSDT',status:'TRADING',contractType:'PERPETUAL',quoteAsset:'USDT',marginAsset:'USDT'}];
  assert.deepEqual((await getTradableUniverse()).map(x=>x.symbol),['XRP'],'Transient failure can recover immediately');

  let releaseOld!:(rows:any[])=>void,releaseNew!:(rows:any[])=>void;
  let pendingCalls=0;
  BinanceClient.prototype.getAllContracts=()=>{
    pendingCalls++;
    return new Promise(resolve=>{if(pendingCalls===1)releaseOld=resolve;else releaseNew=resolve;});
  };
  const old=getTradableUniverse({forceRefresh:true});
  process.env.TRADING_ACCOUNT_ID='fixture-c';
  const current=getTradableUniverse(),coalesced=getTradableUniverse({forceRefresh:true});
  assert.equal(pendingCalls,2,'New identity never joins old inflight; same identity refresh coalesces');
  releaseOld([{symbol:'OLDUSDT',status:'TRADING',contractType:'PERPETUAL',quoteAsset:'USDT',marginAsset:'USDT'}]);
  assert.deepEqual(await old,[],'Old completion cannot return a mixed-environment list');
  const stillCoalesced=getTradableUniverse();assert.equal(pendingCalls,2,'Old completion cannot clear the new inflight');
  releaseNew([{symbol:'NEWUSDT',status:'TRADING',contractType:'PERPETUAL',quoteAsset:'USDT',marginAsset:'USDT'}]);
  for(const result of await Promise.all([current,coalesced,stillCoalesced]))assert.deepEqual(result.map(x=>x.symbol),['NEW']);
  assert.deepEqual(getCachedTradableBaseSymbols(),['NEW']);
  now-=1;assert.deepEqual(getCachedTradableBaseSymbols(),[],'Clock rollback does not prolong evidence validity');
  const {OkxClient}=await import('../../src/services/okxClient');
  const oldOkx=OkxClient.prototype.getAllContracts;
  try{
    Object.assign(process.env,{EXCHANGE:'okx',OKX_USE_TESTNET:'true'});
    OkxClient.prototype.getAllContracts=async()=>[
      {name:'BTC_USDT',instId:'BTC-USDT-SWAP',instType:'SWAP',status:'live'},
      {name:'ETH_USDT',instId:'SOL-USDT-SWAP',instType:'SWAP',status:'live'},
      {name:'ADA_USDT',instId:'ADA-USDT-SWAP',instType:'FUTURES',status:'live'}];
    assert.deepEqual((await getTradableUniverse({forceRefresh:true})).map(x=>x.symbol),['BTC']);
  }finally{OkxClient.prototype.getAllContracts=oldOkx;}
  console.log('PASS universe isolation: account/network, finite positive/empty TTL, outage/malformed recovery, concurrent switch, coalescing, late completion and clock rollback');
} finally {Date.now=clock;BinanceClient.prototype.getAllContracts=original;}
