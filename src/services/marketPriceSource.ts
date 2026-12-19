import type { ForwardPriceSource } from '../scanner/utils/forwardOutcomeProtocol';

/** Classify the actual public endpoint. Unknown overrides remain unverified. */
export function publicPriceSource(endpoint: string): ForwardPriceSource | undefined {
  try {
    const url = new URL(endpoint);
    if (url.username || url.password) return undefined;
    const origin = url.origin;
    let exchange: ForwardPriceSource['exchange'];
    let environment: ForwardPriceSource['environment'];
    if (['https://fapi.binance.com', 'wss://fstream.binance.com'].includes(origin)) {
      exchange = 'binance'; environment = 'live';
    } else if (['https://testnet.binancefuture.com', 'https://demo-fapi.binance.com', 'wss://stream.binancefuture.com'].includes(origin)) {
      exchange = 'binance'; environment = 'testnet';
    } else if (['https://www.okx.com', 'https://okx.com', 'wss://ws.okx.com:8443'].includes(origin)) {
      exchange = 'okx'; environment = 'live';
    } else if (origin === 'wss://wspap.okx.com:8443') {
      exchange = 'okx'; environment = 'testnet';
    } else if (['https://api.gateio.ws', 'wss://fx-ws.gateio.ws'].includes(origin)) {
      exchange = 'gate'; environment = 'live';
    } else if (['https://api-testnet.gateapi.io', 'https://fx-api-testnet.gateio.ws', 'wss://fx-ws-testnet.gateio.ws', 'wss://ws-testnet.gate.com'].includes(origin)) {
      exchange = 'gate'; environment = 'testnet';
    } else return undefined;
    // Spot/index/coin-margined endpoints must not be labelled as linear futures.
    const path = url.pathname;
    if (exchange === 'binance' && url.protocol === 'https:' && !path.startsWith('/fapi/')) return undefined;
    if (exchange === 'okx' && url.protocol === 'https:' && !path.startsWith('/api/v5/market/')) return undefined;
    if (exchange === 'gate' && url.protocol === 'https:' && !path.startsWith('/api/v4/futures/usdt/')) return undefined;
    if (url.protocol === 'wss:') {
      // Binance USDⓈ-M mainnet routes public streams through /public or /market.
      const publicStream = exchange === 'binance' && environment === 'live'
        ? /^\/(?:(?:public|market)\/)?(?:ws|stream)(?:\/|$)/.test(path)
        : exchange === 'gate'
          ? /^\/v4\/ws\/(?:futures\/)?usdt(?:\/|$)/.test(path)
          : path.startsWith('/ws');
      if (!publicStream) return undefined;
    }
    return { exchange, environment, market: 'linear_perpetual' };
  } catch { return undefined; }
}
