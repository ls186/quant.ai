import { z } from "zod";
import type { IExchangeClient } from "../services/exchangeClient";
import { VolumeRatioFilter } from "./filters/volumeRatioFilter";
import { attachClosedMinuteMetrics } from "./utils/closedCandleMetrics";

export const signalBatch = z.strictObject({
    closedAt: z.number().int().positive().multipleOf(60000),
    signals: z.array(z.strictObject({
        symbol: z.string().regex(/^[A-Z0-9]{1,24}$/),
        changePct: z.number().finite(),
        volumeRatio: z.number().positive(),
        score: z.number().min(0).max(100),
    })).min(1).max(5),
});
export type SignalBatch = z.infer<typeof signalBatch>;
export const signalLifetime = 90_000;
export function freshSignals(batch: SignalBatch, now: number) {
    return batch.closedAt <= now && now - batch.closedAt < signalLifetime;
}

// A read-only scanner path. Never publish to the legacy order bridge or run quant twice.
export async function scanPortfolioSignals(
    client: Pick<IExchangeClient, "getFuturesCandles">,
    allowed: string[], now = Date.now(),
): Promise<SignalBatch | undefined> {
    const closedAt = Math.floor(now / 60000) * 60000;
    const symbols = [...new Set(allowed.filter(s=>/^[A-Z0-9]{1,24}$/.test(s)))].sort();
    // Rotate the bounded REST workload across large allowlists.
    const offset = (closedAt / 60000 * 32) % Math.max(1, symbols.length);
    const selected = [...symbols.slice(offset), ...symbols.slice(0,offset)].slice(0,32);
    const rows = await attachClosedMinuteMetrics(
        selected.map(symbol=>({symbol,timestamp:closedAt,price:0})),
        symbol=>client.getFuturesCandles(symbol+"_USDT","1m",12),now,AbortSignal.timeout(20000),
    );
    const filter = new VolumeRatioFilter();
    const signals: SignalBatch["signals"] = [];
    for (const row of rows) {
        if (row.volumeClosedAtMs !== closedAt || !Number.isFinite(row.priceChange5m)) continue;
        const result = await filter.filter(row);
        if (!result.matched) continue;
        signals.push({symbol:row.symbol, changePct:row.priceChange5m!,
            volumeRatio:row.volume5m! / row.volumeAvg5m!,score:result.score});
    }
    signals.sort((a,b)=>b.score-a.score || a.symbol.localeCompare(b.symbol));
    return signals.length ? signalBatch.parse({closedAt,signals:signals.slice(0,5)}) : undefined;
}
