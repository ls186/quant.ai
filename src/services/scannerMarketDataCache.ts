import {attributed} from "../marketDiscovery/cost";
import { SharedMarketDataCache } from "./SharedMarketDataCache";
import { createScannerMarketClient } from "./scannerMarketClient";
import { observeScannerCandleRead } from "../scanner/research/scannerReplayCapture";

class ScannerMarketDataCache extends SharedMarketDataCache {
  override getCandles(...args: Parameters<SharedMarketDataCache['getCandles']>) {
    const [contract, timeframe, limit, client] = args;
    return observeScannerCandleRead(contract, timeframe, limit, () => attributed("scanner",()=>super.getCandles(...args)),
      client ? 'explicit_client_cache' : 'scanner_cache');
  }
}

export const scannerMarketDataCache = new ScannerMarketDataCache({ clientFactory: createScannerMarketClient, scannerCache: true });
