import { getReportGateRetentionStats } from "../database/dataRetention";
import { peekScannerResourceStats } from "../scanner/marketScanner";
import { getBlockedDecisionDedupeStats } from "../scanner/signals/signalAggregator";
import { sharedMarketDataCache } from "./SharedMarketDataCache";
import { scannerMarketDataCache } from "./scannerMarketDataCache";
import { registerResourceSources } from "./resourceMonitor";

export function registerRuntimeResourceSources() {
	registerResourceSources({
		cleanupBacklog: () => getReportGateRetentionStats(),
		windows: peekScannerResourceStats,
		sharedCache: () => sharedMarketDataCache.getResourceStats(),
		scannerCache: () => scannerMarketDataCache.getResourceStats(),
		blockedDecisionKeys: () => getBlockedDecisionDedupeStats().entries,
	});
}
