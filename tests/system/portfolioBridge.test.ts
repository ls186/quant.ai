import assert from "node:assert/strict";
import "./helpers/safetyPreload.mjs";
import type { Signal } from "../../src/scanner/types";
import type { ScannerBridgeTerminalEvent } from "../../src/scanner/types/decision";

Object.assign(process.env, {
	TRADING_LOOPS_ENABLED: "true",
	SCANNER_BRIDGE_MIN_GRADE: "S",
	SCANNER_LLM_TRIGGER_MAX_PER_MINUTE: "1",
	SCANNER_LLM_TRIGGER_MIN_GRADE: "S",
});
const { bootstrapSchema } = await import("../../src/database/bootstrapSchema");
const { quantDb: db } = await import("../../src/quant/storage");
await bootstrapSchema(db);
await (await import("../../src/system/operationMode")).setOperationMode("trading_loop");
const { scannerEventBus: bus } = await import("../../src/scanner/utils/eventBus");
const { withPortfolioQuota, installScannerSignalBridge, uninstallScannerSignalBridge, getScannerSignalBridgeStatus: status,
	__signalBridgeTesting: bridge } = await import("../../src/scanner/signalBridge");
const { bridgeOrderContext } = await import("../../src/scanner/utils/bridgeOrderRecovery");
const { buildScannerBridgeHealth } = await import("../../src/scanner/bridgeHealth");
const { createPortfolioBatcher } = await import("../../src/scanner/portfolioSignals");

const timestamp = Date.now();
const {periodicScanBlock} = await import("../../src/scanner/portfolioSignals");
const checkSchedule = (ms: number, running = false, interval = 3600000) =>
	periodicScanBlock({running, nextRunAt: new Date(timestamp + ms).toISOString()}, interval, 10, timestamp);
assert.equal(checkSchedule(480000), undefined);
assert.deepEqual(checkSchedule(468000),
	{reasonCode:"portfolio_periodic_reserved", remainingMs:468000, reserveMs:480000});
assert.equal(checkSchedule(480000, true)?.reasonCode, "portfolio_periodic_running");
assert.equal(periodicScanBlock(undefined, 3600000, 10, timestamp)?.reasonCode, "portfolio_schedule_unavailable");
assert.equal(checkSchedule(240000, false, 600000), undefined);
assert.equal(checkSchedule(239999, false, 600000)?.reserveMs, 240000);
const original: Signal = {
	symbol: "TRX", id: "fixture-1", grade: "S", score: 95, filters: ["trend"],
	direction: "short", timestamp, metadata: {},
	marketData: { assetClass: "crypto_perp", symbol: "TRX", timestamp, price: 1 },
};
// Production may disable global forward scoring. The additional route still needs fresh evidence.
const {SignalAggregator} = await import("../../src/scanner/signals/signalAggregator");
const {SignalScorer} = await import("../../src/scanner/signals/signalScorer");
const {SignalDeduplicator} = await import("../../src/scanner/signals/signalDeduplicator");
const dedup = new SignalDeduplicator();
dedup.stop();
const aggregator = new SignalAggregator(new SignalScorer(), dedup, {enableForwardEvaluation:false});
const candidate = {symbol:original.symbol, timestamp, marketData:original.marketData, filterResults:[]};
const forward = (required:boolean) => (aggregator as any).applyForwardEvaluation(candidate,87,"short",{},required);
assert.equal(await forward(false),undefined);
const evaluated = await forward(true);
assert(Number.isFinite(evaluated.winProbability) && Number.isFinite(evaluated.riskReward) && Number.isFinite(evaluated.uncertainty));
assert.equal(await forward(false),undefined);
let calls = 0;
const batcher = createPortfolioBatcher(batch => withPortfolioQuota(batch, async () => {
	calls++;
	assert.equal(bridgeOrderContext.getStore(), undefined);
	assert.deepEqual(batch.signals.map(e => [e.signalId, e.side, e.readOnly, e.winProbability]),
		[["fixture-1", "short", false, 0.8], ["fixture-2", "short", true, 0.8]]);
	return {started: true, completed: true, openedPosition: true, openedSignalId: original.id,
		message: "fixture", reasonCode: "settled"};
}), 10);
try {
	await installScannerSignalBridge(() => true, batcher.submit);
	const installed = status();
	assert(installed.portfolio && installed.signalListener && installed.highQualityListener);
	assert(!installed.scalpQuantListener);
	assert(buildScannerBridgeHealth({mode:"trading_loop", tradingLoopsEnabled:true,
		scannerRunning:true, signalBridge:installed}).healthy);
	await installScannerSignalBridge();
	assert.deepEqual(status(), installed);
	assert(!bridge.portfolioEquitySignal(original));
	assert(bridge.portfolioEquitySignal({...original, marketData:{...original.marketData, assetClass:"tokenized_equity_spot"}}));
	for (const topic of ["scanner:high_quality_signal","scanner:signal"] as const) {
		const terminal = new Promise<ScannerBridgeTerminalEvent>(resolve => bus.once("scanner:bridge_terminal", resolve));
		bus.emit(topic, {...original, id: topic, grade:"C", score:15});
		assert.equal((await terminal).reasonCode, "below_bridge_min_grade");
	}
	assert.equal(calls, 0);
	const stale = await batcher.submit({symbol:"BTC",signalId:"old",timestamp:timestamp-90000,
		side:"short",originalGrade:"S",grade:"S",score:90,filters:["trend"],triggerPrice:1,readOnly:false});
	assert.equal(stale.reasonCode, "portfolio_signal_expired");
	assert.equal(calls, 0);
	const outcomes = await Promise.all([original, {...original,id:"fixture-2",symbol:"SOL"}].map((s,i) =>
		bridge.forwardToDecision(s.symbol, "scanner:high_quality_signal", {
			...s, signalId:s.id, timestamp:new Date(timestamp).toISOString(), forwardEvaluation:{winProbability:0.8},
		}, {
			side:s.direction, rrReadOnly:i===1,
			portfolio:{submit:batcher.submit, original:s, effectiveGrade:s.grade},
		}, async () => {throw Error("legacy decision called");})));
	assert.equal(calls, 1);
	const throttled = await bridge.forwardToDecision("TRX", "scanner:high_quality_signal", {
		...original, signalId:original.id, timestamp:new Date(timestamp).toISOString(),
	}, {side:"short", portfolio:{submit:batcher.submit,original,effectiveGrade:"S"}});
	assert.equal(throttled.forwarded, false);
	assert.equal(throttled.outcome?.reasonCode, "llm_rate_limited");
	assert.equal(calls, 1);
	assert(outcomes.every(r => r.forwarded));
	assert.deepEqual(outcomes.map(r=>r.outcome?.openedPosition), [true, false]);
	uninstallScannerSignalBridge();
	assert(!status().installed && !status().portfolio);
	await installScannerSignalBridge();
	assert(status().installed && !status().portfolio);
	console.log("PASS portfolio scanner ownership, bridge gates, batching and fill attribution");
} finally {
	batcher.stop();
	uninstallScannerSignalBridge();
	db.close();
}
