import { contractNumber } from "../utils/orderUtils";

/** Same exchange filters for execution and public-market simulations. */
export function binanceContractInfo(info: any, contract: string) {
  const s = info?.symbols?.find((row: any) => row.symbol === contract.replace("_USDT", "USDT"));
  if (!s) throw new Error("Contract not found");
  const filter = (type: string) => (s.filters || []).find((row: any) => row.filterType === type) || {};
  const lot = filter("LOT_SIZE"), market = filter("MARKET_LOT_SIZE"), price = filter("PRICE_FILTER");
  return {
    name: contract, orderSizeMin: contractNumber(lot.minQty), orderSizeMax: contractNumber(lot.maxQty), lotSize: contractNumber(lot.stepSize),
    marketOrderSizeMin: contractNumber(market.minQty), marketOrderSizeMax: contractNumber(market.maxQty), marketLotSize: contractNumber(market.stepSize),
    minNotional: contractNumber(filter("MIN_NOTIONAL").notional), quantoMultiplier: 1,
    priceTick: contractNumber(price.tickSize), priceTickZeroAllowed: true,
    priceMin: contractNumber(price.minPrice), priceMax: contractNumber(price.maxPrice),
  };
}
