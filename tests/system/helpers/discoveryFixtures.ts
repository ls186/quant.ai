export function captureBatch(route:"scanner"|"standalone"|"portfolio") {
  const batch = {scope:"binance:testnet:fixture", batchId:1, route,
    markets:[] as {symbol:string}[], budgetMs:0,calls:0};
  const invoke=async (markets:{symbol:string}[], options?:{marketReadBudgetMs?:number})=>{
    batch.calls++;
    batch.budgetMs=options?.marketReadBudgetMs??0;
    batch.markets=structuredClone(markets);
    return true;
  };
  return {batch,invoke};
}
