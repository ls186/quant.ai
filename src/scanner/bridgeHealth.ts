export interface ScannerSignalBridgeRuntimeStatus {
	installed: boolean;
	portfolio?: boolean;
	signalListener: boolean;
	highQualityListener: boolean;
	scalpQuantListener: boolean;
	configListener: boolean;
	listenerCounts: {
		signal: number;
		highQualitySignal: number;
		scalpQuantSignal: number;
		configUpdated: number;
	};
}

export interface ScannerBridgeHealthInput {
	mode: string;
	tradingLoopsEnabled: boolean;
	scannerRunning: boolean;
	signalBridge: ScannerSignalBridgeRuntimeStatus;
}

export function buildScannerBridgeHealth(input: ScannerBridgeHealthInput) {
	const expected =
		input.tradingLoopsEnabled &&
		(input.mode === "market_scanner" || input.scannerRunning);
	const missingServices: string[] = [];
	if (
		expected &&
		(!input.signalBridge.installed ||
			!input.signalBridge.signalListener ||
			!input.signalBridge.highQualityListener ||
			(!input.signalBridge.portfolio && !input.signalBridge.scalpQuantListener) ||
			!input.signalBridge.configListener)
	) {
		missingServices.push("scanner_signal_bridge");
	}
	return {
		expected,
		healthy: !expected || missingServices.length === 0,
		missingServices,
		signalBridge: input.signalBridge,
	};
}
