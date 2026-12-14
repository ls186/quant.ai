import { z } from "zod";
import type { Signal } from "./types";
import type { DispatchOutcome } from "../services/decisionDispatch";

export const signalLifetime = 90_000;
const grade = z.enum(["S", "A", "B", "C"]);
export const bridgeEvidence = z.strictObject({
    symbol: z.string().regex(/^[A-Z0-9]{1,24}$/),
    signalId: z.string().min(1).max(192),
    timestamp: z.number().int().positive(),
    side: z.enum(["long", "short"]),
    originalGrade: grade,
    grade,
    score: z.number().min(0).max(100),
    filters: z.array(z.string().min(1).max(100)).max(64),
    triggerPrice: z.number().positive(),
    changePct: z.number().optional(),
    volumeRatio: z.number().nonnegative().optional(),
    winProbability: z.number().optional(),
    riskReward: z.number().optional(),
    uncertainty: z.number().optional(),
    forwardDecision: z.enum(["pass","wait","degrade"]).optional(),
    profile: z.string().max(64).optional(),
    readOnly: z.boolean(),
});
export type BridgeEvidence = z.infer<typeof bridgeEvidence>;
export type PortfolioSink = (event: BridgeEvidence) => Promise<DispatchOutcome>;

// closedAt is the earliest observation in this batch. Never renew an older signal's TTL.
export const signalBatch = z.strictObject({
    closedAt: z.number().int().positive(),
    signals: z.array(bridgeEvidence).min(1).max(5),
}).refine(b => Math.min(...b.signals.map(s => s.timestamp)) === b.closedAt &&
    new Set(b.signals.map(s => s.signalId)).size === b.signals.length &&
    new Set(b.signals.map(s => s.symbol)).size === b.signals.length);
export type SignalBatch = z.infer<typeof signalBatch>;
export function freshSignals(batch: SignalBatch, now: number) {
    return batch.signals.every(s => s.timestamp <= now && s.timestamp >= batch.closedAt) &&
        now >= batch.closedAt && now - batch.closedAt < signalLifetime;
}

export function scannerEvidence(signal: Signal, symbol: string, side: string, effectiveGrade: string,
    forward: Record<string, unknown> | undefined, readOnly: boolean, profile?: string | null) {
    const m = signal.marketData;
    const ratio = m.volumeAvg5m && m.volumeAvg5m > 0 && m.volume5m != null ? m.volume5m / m.volumeAvg5m : undefined;
    const number = (v: unknown) => typeof v === "number" && Number.isFinite(v) ? v : undefined;
    const decision = String(forward?.decision ?? "").toLowerCase();
    return bridgeEvidence.safeParse({
        signalId: signal.id, timestamp: signal.timestamp, symbol, side, originalGrade: signal.grade,
        grade: effectiveGrade, score: signal.score, filters: signal.filters,
        triggerPrice: signal.triggerPrice || m.price,
        changePct: number(m.priceChange5m), volumeRatio: number(ratio),
        winProbability: number(forward?.winProbability), riskReward: number(forward?.riskReward),
        uncertainty: number(forward?.uncertainty), profile: profile ?? undefined,
        forwardDecision: ["pass","wait","degrade"].includes(decision) ? decision : undefined, readOnly,
    });
}

export function skipped(reasonCode: string): DispatchOutcome {
    return { started: false, completed: false, reasonCode, message: "本次扫描未转交组合决策" };
}

// Share a model call across simultaneous bridge events. Never report a dropped signal as forwarded.
export function createPortfolioBatcher(send: (batch: SignalBatch) => Promise<DispatchOutcome>, delay = 500) {
    type Item = { event: BridgeEvidence; resolve: (result: DispatchOutcome) => void };
    let pending: Item[] = [];
    let timer: ReturnType<typeof setTimeout> | undefined;
    let closed = false;
    async function flush() {
        timer = undefined;
        const items = pending;
        pending = [];
        const selected: Item[] = [];
        const seen = new Set<string>();
        const rank = (e: BridgeEvidence) => ["S","A","B","C"].indexOf(e.grade);
        for (const item of items.sort((a,b) => rank(a.event)-rank(b.event) || b.event.score-a.event.score)) {
            const e = item.event;
            if (seen.has(e.symbol) || selected.length >= 5 || e.timestamp > Date.now() || Date.now()-e.timestamp >= signalLifetime) {
                item.resolve(skipped("portfolio_signal_skipped"));
                continue;
            }
            selected.push(item);
            seen.add(e.symbol);
        }
        if (!selected.length) return;
        let outcome: DispatchOutcome;
        try {
            const signals = selected.map(x => x.event);
            outcome = await send(signalBatch.parse({ closedAt: Math.min(...signals.map(s => s.timestamp)), signals }));
        } catch {
            outcome = skipped("portfolio_dispatch_error");
        }
        for (const item of selected) {
            if (outcome.openedPosition && outcome.openedSignalId !== item.event.signalId)
                item.resolve({...outcome, openedPosition: false, openedSignalId: undefined});
            else item.resolve(outcome);
        }
    }
    const submit: PortfolioSink = event => new Promise(resolve => {
        if (closed || pending.length >= 100) return resolve(skipped("portfolio_bridge_inactive"));
        pending.push({event,resolve});
        timer ??= setTimeout(flush, delay);
    });
    return { submit, stop() {
        closed = true;
        clearTimeout(timer);
        for (const item of pending) item.resolve(skipped("portfolio_bridge_inactive"));
        pending = [];
    }};
}
