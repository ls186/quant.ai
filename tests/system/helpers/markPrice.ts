import type { MarkPriceObservation } from "../../../src/services/markPriceObservation";
/** Explicit synthetic mark, separate from each test's ticker/bid/ask fixtures. */
export function fixtureMarkPrice(contract:string,price:number,source:string,at=Date.now()):MarkPriceObservation {
  const gate=source.startsWith("gate:");
  return {protocol:1,contract,source,price,priceSource:"mark",requestedAt:at,receivedAt:at,
    exchangeTime:gate?null:at,freshness:gate?"request_window_only":"exchange_time"};
}
