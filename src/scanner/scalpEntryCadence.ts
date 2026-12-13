import type { SignalCandidate } from "./types";
import { buildScalpFifteenMinuteExitContext } from "./scalpQuantLiveRisk";

export const SCALP_BAR_MS = 15 * 60_000;

export function hasFreshScalpEntryBar(candidate: SignalCandidate, now: number): boolean {
  const closedAt = Number(candidate.marketData?.scalpBarClosedAtMs);
  return Number.isFinite(closedAt) && closedAt > 0 && closedAt % SCALP_BAR_MS === 0 &&
    closedAt <= now && now - closedAt < SCALP_BAR_MS &&
    Number.isFinite(candidate.marketData?.scalpBarPriceChangePct);
}

/** 按交易所实际收盘数据补齐；失败不使用滚动窗口替代。最多同时补拉四个币种。 */
export async function attachScalpEntryBars(
  candidates: SignalCandidate[],
  load: (symbol: string) => Promise<unknown[]>,
  now = Date.now(),
): Promise<void> {
  const symbols = [...new Set(candidates.map(candidate => candidate.symbol))];
  for (const candidate of candidates) {
    delete candidate.marketData.scalpBarClosedAtMs;
    delete candidate.marketData.scalpBarPriceChangePct;
  }
  for (let offset = 0; offset < symbols.length; offset += 4) {
    await Promise.allSettled(symbols.slice(offset, offset + 4).map(async symbol => {
      const context = buildScalpFifteenMinuteExitContext(await load(symbol), now);
      if (!context || context.closedAtMs % SCALP_BAR_MS !== 0) return;
      for (const candidate of candidates.filter(item => item.symbol === symbol)) {
        candidate.marketData.scalpBarClosedAtMs = context.closedAtMs;
        candidate.marketData.scalpBarPriceChangePct = context.priceChangePct;
      }
    }));
  }
}
