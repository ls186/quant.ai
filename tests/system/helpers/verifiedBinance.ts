// Explicit offline exchange metadata for order-path fixtures. No implicit catalog fallback.
import { BinanceClient } from "../../../src/services/binanceClient";
const metadata = (base: string) => ({
  symbol: base + "USDT", name: base + "_USDT", status:"TRADING", quoteAsset:"USDT", marginAsset:"USDT",
  network: process.env.BINANCE_USE_TESTNET === "true" ? "testnet" : "live",
});
BinanceClient.prototype.getAllContracts = async () => ["BTC","ETH","SOL","DOGE","XRP","BCH","ZEC"].map(base =>
  ({...metadata(base), contractType:"PERPETUAL"}));
BinanceClient.prototype.getTradFiEquityContracts = async () => ["NVDA","TSLA","AAPL","SPY","QQQ","SPAX","NVDX","AMD","COIN"].map(base =>
  ({...metadata(base), contractType:"TRADIFI_PERPETUAL",underlyingType:"EQUITY"}));
