import type {Client} from "@libsql/client";
import { getMarketScanner } from "./marketScanner";
import { withPortfolioQuota, installScannerSignalBridge, uninstallScannerSignalBridge, getScannerSignalBridgeStatus } from "./signalBridge";
import { createPortfolioBatcher, freshSignals, skipped } from "./portfolioSignals";
import { configuration } from "../portfolio/store";
import { loadDispatchConfig, portfolioScanReady } from "../services/decisionDispatch";
import { dispatchDecision } from "../scheduler/unifiedDecisionScheduler";
import { quantEnvironment } from "../quant/environment";
import { getOperationMode } from "../system/operationMode";
import { isTradingLoopsEnabled } from "../system/tradingLoopsSwitch";
import { getRuntimeString } from "../utils/runtimeConfig";

export async function signalPipelineEnabled() {
    return (await getRuntimeString("SCANNER_SIGNAL_PIPELINE_ENABLED",
        process.env.SCANNER_SIGNAL_PIPELINE_ENABLED || "false")).trim().toLowerCase() === "true";
}

// The full scanner has its own polling cadence. This controller only reconciles ownership and settings.
export function portfolioBridge(db: Client, current: () => boolean, periodicDue: (minutes: number) => boolean) {
    const scanner = getMarketScanner();
    let active: {epoch:string; environment:string; stop:()=>void} | undefined;
    function stop() {
        if (!active) return;
        active.stop();
        active = undefined;
        if (getScannerSignalBridgeStatus().portfolio) uninstallScannerSignalBridge();
        scanner.releasePortfolioSource();
    }
    async function sync() {
        const {policy,epoch} = await configuration(db);
        const environment = quantEnvironment().id;
        const enabled = policy.mode !== "legacy" && (policy.trigger === "hybrid" || policy.trigger === "event") &&
            await isTradingLoopsEnabled() && await getOperationMode() === "trading_loop" &&
            (await loadDispatchConfig(db)).enabled && await signalPipelineEnabled();
        if (!current()) return;
        if (!enabled) return stop();
        if (active?.epoch === epoch && active.environment === environment && scanner.getStats().portfolioSource &&
            getScannerSignalBridgeStatus().portfolio) return;
        stop();
        if (scanner.isPrimaryScanner()) return;
        const valid = () => current() && active === owner;
        const batcher = createPortfolioBatcher(async batch => {
            const cfg = await loadDispatchConfig(db);
            if (!valid() || !freshSignals(batch, Date.now()) ||
                (policy.trigger === "hybrid" && periodicDue(cfg.minIntervalMinutes)) ||
                !await portfolioScanReady(db, environment, cfg) || !await signalPipelineEnabled() ||
                await getOperationMode() !== "trading_loop" || (await configuration(db)).epoch !== epoch ||
                quantEnvironment().id !== environment || !valid())
                return skipped("portfolio_event_suppressed");
            return withPortfolioQuota(batch, () => dispatchDecision({dispatchKind:"portfolio", epoch, cycle:"event-"+batch.closedAt, signalBatch:batch},
                "scanner",async()=>skipped("dispatch_required")));
        });
        const owner = {epoch,environment,stop:batcher.stop};
        active = owner;
        try {
            await installScannerSignalBridge(valid, Object.assign(batcher.submit, {controlledA: policy.controlledA === true}));
            if (!valid()) return;
            if (!getScannerSignalBridgeStatus().portfolio) throw Error("portfolio_bridge_conflict");
            await scanner.start(true, policy.controlledA === true,valid);
        } catch (error) {
            if (valid()) stop();
            throw error;
        }
    }
    return { sync, stop };
}
