import type { MarketData, SignalCandidate } from "./types";
import { attachScalpEntryBars, hasFreshScalpEntryBar } from "./scalpEntryCadence";

interface ScalpBook {
  bidTop: number;
  askTop: number;
  depthNotional10Bps: number;
}

/** Every allowed scan symbol gets a 15m evaluation, even without a general primary signal. */
export async function buildScalpCandidates(
  markets: MarketData[],
  generalCandidates: SignalCandidate[],
  loadBars: (symbol: string) => Promise<unknown[]>,
  loadBook: (symbol: string) => Promise<ScalpBook>,
  nowMs = Date.now(),
): Promise<SignalCandidate[]> {
  const existing = new Map(generalCandidates.map(candidate => [candidate.symbol, candidate]));
  const candidates = markets.map(market => ({
    symbol: market.symbol, timestamp: nowMs, marketData: { ...market },
    filterResults: [...(existing.get(market.symbol)?.filterResults || [])],
  }));
  await attachScalpEntryBars(candidates, loadBars, nowMs);
  for (let offset = 0; offset < candidates.length; offset += 4) {
    await Promise.allSettled(candidates.slice(offset, offset + 4).map(async candidate => {
      // This is one structural observation, not a fabricated second timing confirmation.
      const change = candidate.marketData.scalpBarPriceChangePct;
      if (!existing.has(candidate.symbol) && hasFreshScalpEntryBar(candidate, nowMs) && change !== 0) {
        candidate.filterResults.push({
          filterId: "scalp_15m_structure", filterWeight: 1, matched: true,
          score: 60 + Math.min(20, Math.abs(change!) * 20),
          reason: "已收盘15m价格结构，等待独立短周期或盘口确认",
          occurredAt: candidate.marketData.scalpBarClosedAtMs,
          metadata: { direction: change! > 0 ? "long" : "short", timeframe: "15m",
            priceChangePct: change, closedAtMs: candidate.marketData.scalpBarClosedAtMs },
        });
      }
      // Do not derive execution spread from only the matched general quality filters.
      // A failed/invalid refresh must not retain an older book from the candidate.
      delete candidate.marketData.bid;
      delete candidate.marketData.ask;
      candidate.filterResults = candidate.filterResults.map(result => {
        const metadata = { ...result.metadata };
        for (const key of ["spreadBps", "spreadPct", "depthNotional10Bps", "depthNotional"]) delete metadata[key];
        return { ...result, metadata };
      });
      const book = await loadBook(candidate.symbol);
      if (!Number.isFinite(book.bidTop) || !Number.isFinite(book.askTop) ||
          book.bidTop <= 0 || book.askTop <= book.bidTop ||
          !Number.isFinite(book.depthNotional10Bps) || book.depthNotional10Bps < 0) return;
      candidate.marketData.bid = book.bidTop;
      candidate.marketData.ask = book.askTop;
      candidate.filterResults.push({
        filterId: "scalp_book_snapshot", matched: false, score: 0, reason: "实时执行盘口快照",
        metadata: { depthNotional10Bps: book.depthNotional10Bps,
          spreadBps: (book.askTop - book.bidTop) / ((book.askTop + book.bidTop) / 2) * 10_000 },
      });
    }));
  }
  return candidates;
}
