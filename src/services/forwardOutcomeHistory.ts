import { noteExchangeRateLimit,publicWeight,scheduleExchangeRequest } from './exchangeRateLimiter';
import { okxFetch } from './okxHttpFetch';
import { openingTrades, freezeForwardOutcome, type ForwardOutcomeProtocol, type ForwardOutcomeCandle } from '../scanner/utils/forwardOutcomeProtocol';
import { loadSettledFundingRates } from './fundingRateHistory';
import { binancePrivateRestBaseUrl } from './binanceEndpointConfig';

/** Public reads selected by frozen provenance, independent of account credentials/configuration. */
export async function loadForwardOutcomeHistory(protocol: ForwardOutcomeProtocol): Promise<ForwardOutcomeCandle[]> {
  const verified = freezeForwardOutcome(protocol);
  if (verified.inputHash !== protocol.inputHash || verified.targetAt !== protocol.targetAt) throw new Error('invalid_protocol');
  return loadHistory(protocol, '1m', 60000, protocol.fullBarsStartAt, protocol.targetAt);
}

/** One bounded public read per mature observation. Saturated pages are incomplete. */
export async function loadOpeningTrades(protocol:ForwardOutcomeProtocol) {
  const frozen=freezeForwardOutcome(protocol);
  if(frozen.inputHash!==protocol.inputHash || frozen.source.exchange!=="binance" ||
    frozen.observedAt===frozen.fullBarsStartAt || frozen.fullBarsStartAt!==protocol.fullBarsStartAt)return;
  const symbol=frozen.symbol.replace(/[-_]?USDT$/i,"").toUpperCase()+"USDT";
  if(!/^[A-Z0-9]+USDT$/.test(symbol))return;
  const origin=binancePrivateRestBaseUrl(frozen.source.environment==="testnet");
  const query=new URLSearchParams({symbol,startTime:String(frozen.observedAt),endTime:String(frozen.fullBarsStartAt-1),limit:"1000"});
  const response=await scheduleExchangeRequest("candles",()=>fetch(origin+"/fapi/v1/aggTrades?"+query,
    {signal:AbortSignal.timeout(4000),redirect:"error"}),"binance",20);
  if([418,429].includes(response.status))noteExchangeRateLimit("candles","HTTP "+response.status,"binance",response.headers);
  if(!response.ok)return;
  return openingTrades(frozen,await response.json());
}

/** Geometry uses only bars closed before the frozen signal, including on delayed settlement. */
export async function loadForwardStructureHistory(protocol: ForwardOutcomeProtocol) {
  const verified = freezeForwardOutcome(protocol);
  if (verified.inputHash !== protocol.inputHash) throw new Error('invalid_protocol');
  const load = async (interval: '15m' | '1h', duration: number, count: number) => {
    const end = Math.floor(protocol.observedAt / duration) * duration;
    const rows = await loadHistory(protocol, interval, duration, end - count * duration, end);
    // The channel and ATR calculations use OHLC only.
    return rows.map(row => ({ t: row.openAt, o: row.open, h: row.high, l: row.low, c: row.close, v: 0 }));
  };
  const raw15m = await load('15m', 900000, 15);
  const raw1h = await load('1h', 3600000, 80);
  return { raw15m, raw1h };
}

/** Only detect published settlements in the simulated holding interval. */
export async function loadForwardRetestFunding(protocol: ForwardOutcomeProtocol, startTime: number, endTime: number) {
  const { exchange, environment } = protocol.source;
  const base = protocol.symbol.replace(/[-_]?USDT$/i, '').toUpperCase();
  if (freezeForwardOutcome(protocol).inputHash !== protocol.inputHash || !/^[A-Z0-9]+$/.test(base) ||
      startTime < protocol.fullBarsStartAt || endTime > protocol.targetAt ||
      (exchange !== 'binance' && !(exchange === 'okx' && environment === 'live'))) throw new Error('invalid_retest_funding_range');
  const origin = exchange === 'okx' ? 'https://www.okx.com'
    : binancePrivateRestBaseUrl(environment === 'testnet');
  const path = exchange === 'okx' ? '/api/v5/public/funding-rate-history' : '/fapi/v1/fundingRate';
  return loadSettledFundingRates(exchange, exchange === 'okx' ? `${base}-USDT-SWAP` : `${base}USDT`, { startTime, endTime }, async params => {
    const query = new URLSearchParams(Object.entries(params).map(([key, value]) => [key, String(value)]));
    const options = { signal: AbortSignal.timeout(10000), redirect: 'error' as const };
    const url = `${origin}${path}?${query}`;
    const response = await scheduleExchangeRequest('funding', () => exchange === 'okx' ? okxFetch(url, options) : fetch(url, options), exchange);
    if([418,429].includes(response.status))noteExchangeRateLimit("funding","HTTP "+response.status,exchange,response.headers);
    if (!response.ok) throw new Error(`funding_history_http_${response.status}`);
    const payload = await response.json();
    if (exchange === 'binance') return payload;
    if(String(payload?.code)==="50011")noteExchangeRateLimit("funding","50011","okx",response.headers);
    if (payload?.code !== '0') throw new Error('invalid_funding_history_response');
    return payload.data;
  });
}

async function loadHistory(protocol: ForwardOutcomeProtocol, interval: '1m' | '15m' | '1h',
  duration: number, start: number, end: number): Promise<ForwardOutcomeCandle[]> {
  const base = protocol.symbol.replace(/[-_]?USDT$/i, '').toUpperCase();
  if (!/^[A-Z0-9]+$/.test(base)) throw new Error('unsupported_symbol');
  const { exchange, environment } = protocol.source;
  if (exchange !== 'binance' && !(exchange === 'okx' && environment === 'live')) throw new Error('unsupported_history_source');
  const candles: ForwardOutcomeCandle[] = [];
  if (exchange === 'binance') {
    const origin = binancePrivateRestBaseUrl(environment === 'testnet');
    // Both bounds are closed-bar boundaries. Charge the weight for the same
    // page size we actually send, including long-horizon and structure reads.
    const limit = (end - start) / duration;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1500) throw new Error('invalid_history_range');
    const query = new URLSearchParams({ symbol: `${base}USDT`, interval, limit: String(limit),
      startTime: String(start), endTime: String(end - 1) });
    const response = await scheduleExchangeRequest('candles', () => fetch(`${origin}/fapi/v1/klines?${query}`,
      { signal: AbortSignal.timeout(10000), redirect: 'error' }), 'binance',publicWeight('/fapi/v1/klines',{limit}));
    if([418,429].includes(response.status))noteExchangeRateLimit("candles","HTTP "+response.status,exchange,response.headers);
    if (!response.ok) throw new Error(`history_http_${response.status}`);
    const rows = await response.json();
    if (!Array.isArray(rows)) throw new Error('invalid_history_response');
    for (const row of rows) {
      if (!Array.isArray(row) || row.length < 7) throw new Error('invalid_history_candle');
      if (Number(row[6]) !== Number(row[0]) + duration - 1) throw new Error('invalid_history_close_time');
      if (Number(row[0]) < start || Number(row[0]) >= end) continue;
      candles.push({ openAt: Number(row[0]), open: Number(row[1]), high: Number(row[2]), low: Number(row[3]), close: Number(row[4]) });
    }
  } else {
    let cursor = end;
    for (let page = 0; page < 6 && cursor > start; page++) {
      const query = new URLSearchParams({ instId: `${base}-USDT-SWAP`, bar: interval === '1h' ? '1H' : interval, limit: '300', after: String(cursor) });
      const response = await scheduleExchangeRequest('candles', () => okxFetch(`https://www.okx.com/api/v5/market/history-candles?${query}`,
        { signal: AbortSignal.timeout(10000), redirect: 'error' }), 'okx');
      if([418,429].includes(response.status))noteExchangeRateLimit("candles","HTTP "+response.status,exchange,response.headers);
    if (!response.ok) throw new Error(`history_http_${response.status}`);
      const json = await response.json();
      if(String(json?.code)==="50011")noteExchangeRateLimit("candles","50011","okx",response.headers);
      if (json?.code !== '0' || !Array.isArray(json.data)) throw new Error('invalid_history_response');
      if (!json.data.length) break;
      let oldest = cursor;
      for (const row of json.data) {
        if (!Array.isArray(row) || row.length < 9 || !Number.isSafeInteger(Number(row[0]))) throw new Error('invalid_history_candle');
        const openAt = Number(row[0]);
        oldest = Math.min(oldest, openAt);
        if (openAt < start || openAt >= end || String(row[8]) !== '1') continue;
        candles.push({ openAt, open: Number(row[1]), high: Number(row[2]), low: Number(row[3]), close: Number(row[4]) });
      }
      if (oldest >= cursor) break;
      cursor = oldest;
    }
  }
  return candles;
}
