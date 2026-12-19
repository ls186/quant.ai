import { getExchangeType } from "./exchangeClient";
import {
  startBinanceUserDataStream,
  stopBinanceUserDataStream,
  getBinanceUserDataStreamStatus,
} from "./binanceUserDataStream";
import {
  startOkxUserDataStream,
  stopOkxUserDataStream,
  getOkxUserDataStreamStatus,
} from "./okxUserDataStream";
import {
  startGateUserDataStream,
  stopGateUserDataStream,
  getGateUserDataStreamStatus,
} from "./gateUserDataStream";

export function startExchangeUserDataStream(opts?: { onPositionsRefreshed?: (positions: any[]) => void }): void {
  const exchange = getExchangeType();
  if (exchange === "binance") { startBinanceUserDataStream(opts); return; }
  if (exchange === "okx") { startOkxUserDataStream(opts); return; }
  if (exchange === "gate") { startGateUserDataStream(opts); return; }
}

export function stopExchangeUserDataStream(): void {
  stopBinanceUserDataStream();
  stopOkxUserDataStream();
  stopGateUserDataStream();
}

export function getExchangeUserDataStreamStatus() {
  const exchange = getExchangeType();
  if (exchange === "okx") return { exchange, ...getOkxUserDataStreamStatus() };
  if (exchange === "gate") return { exchange, ...getGateUserDataStreamStatus() };
  return { exchange, ...getBinanceUserDataStreamStatus() };
}
