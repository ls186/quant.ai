import { candleOpenTimeMs } from "../utils/candleTiming";
import { exchangeDecimal } from "../utils/exchangeDecimal";
import { closedRegimeCandles } from "../utils/closedRegimeCandles";

export type AiForecastTarget = { protocol: 1; kind: "hourly_close_above_reference"; symbol: string; source: string; referenceClose: number; referencePrice: number; targetClose: number };
/** Pure target construction: importing market context must not open a database client. */
export function makeAiForecastTarget(symbol: string, source: string, hourly: any[], observedAt: number): AiForecastTarget {
  const last = closedRegimeCandles(hourly, 3600000, observedAt, 1).at(-1)!;
  const referenceClose = candleOpenTimeMs(last)! + 3600000, referencePrice = exchangeDecimal(last.c, "预测参考收盘价");
  if (!(referencePrice > 0) || !/^[A-Z0-9]+$/.test(symbol) || !/^(binance|okx|gate):(testnet|live)$/.test(source)) throw new Error("预测参考数据无效");
  return { protocol: 1, kind: "hourly_close_above_reference", symbol, source, referenceClose, referencePrice, targetClose: referenceClose + 2 * 3600000 };
}
