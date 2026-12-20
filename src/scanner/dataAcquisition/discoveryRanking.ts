/** Local ranking over an already fetched, admission-filtered ticker batch. */
export type DiscoverySource = "new_listing" | "volume" | "gainers" | "losers";

export interface RankedCandidate {
  snapshot: { symbol: string };
  metrics: { volume24h: number; priceChange24h: number; spreadPct?: number };
}

const STABLECOIN_BASES = new Set(["USDC", "FDUSD", "TUSD", "USDE", "DAI", "USDP", "BUSD", "PYUSD", "EUR"]);

export const isDiscoveryStable = (base: string) => STABLECOIN_BASES.has(base);

export function discoveryInteger(value: string | undefined, fallback: number, max: number): number {
  const parsed = value?.trim() ? Number(value) : NaN;
  return Number.isFinite(parsed) && parsed >= 0 ? Math.min(max, Math.floor(parsed)) : fallback;
}

/**
 * Liquidity-first weighted discovery schedule:
 * - First 4 slots cover all 4 lists (volume, gainers, losers, new_listing) so small pools stay diverse.
 * - Full 10-slot cycle yields 50% volume, 20% gainers, 20% losers, 10% new_listing so high-liquidity
 *   majors aren't crowded out by thin new listings or extreme movers; unused slots roll into volume.
 */
const WEIGHTED_SOURCE_CYCLE: readonly DiscoverySource[] = [
  "volume",
  "gainers",
  "losers",
  "new_listing",
  "volume",
  "volume",
  "gainers",
  "volume",
  "losers",
  "volume",
];

export function selectDiscoveryCandidates<T extends RankedCandidate>(
  candidates: T[],
  listedAt: ReadonlyMap<string, number>,
  options: {
    limit: number;
    topN: number;
    volumeTopN?: number;
    gainersTopN?: number;
    losersTopN?: number;
    newTopN: number;
    newDays: number;
    now: number;
    stickySymbols?: ReadonlySet<string>;
    excludeStablecoins?: boolean;
  },
): Array<T & { discoverySources: DiscoverySource[] }> {
  if (options.limit <= 0) return [];
  const base = (item: T) => item.snapshot.symbol.replace(/[-_]?USDT$/i, "").toUpperCase();
  const tie = (a: T, b: T) => a.snapshot.symbol.localeCompare(b.snapshot.symbol);
  const stickyBonus = (item: T) => (options.stickySymbols?.has(base(item)) ? 1 : 0);
  const excludeStable = options.excludeStablecoins !== false;

  const valid = candidates.filter(c => {
    if (!Number.isFinite(c.metrics.volume24h) || c.metrics.volume24h <= 0 || !Number.isFinite(c.metrics.priceChange24h)) {
      return false;
    }
    if (excludeStable && isDiscoveryStable(base(c))) return false;
    return true;
  });

  // Mild 5% hysteresis score boost for already-pooled symbols on borderline cutoffs to prevent WS subscription thrashing.
  const effVolume = (item: T) => item.metrics.volume24h * (stickyBonus(item) ? 1.05 : 1);
  const effAbsMove = (item: T) => Math.abs(item.metrics.priceChange24h) * (stickyBonus(item) ? 1.05 : 1);

  const listsBySource: Record<DiscoverySource, T[]> = {
    // New listings sorted by 24h liquidity first (then recency) so thin micro-caps don't displace active listings.
    new_listing: valid
      .filter(c => {
        const ts = listedAt.get(base(c));
        return ts !== undefined && ts > 0 && ts <= options.now && options.now - ts <= options.newDays * 86400000;
      })
      .sort((a, b) => effVolume(b) - effVolume(a) || listedAt.get(base(b))! - listedAt.get(base(a))! || tie(a, b))
      .slice(0, options.newTopN),
    volume: [...valid]
      .sort((a, b) => effVolume(b) - effVolume(a) || tie(a, b))
      .slice(0, options.volumeTopN ?? options.topN),
    gainers: valid
      .filter(c => c.metrics.priceChange24h > 0)
      .sort((a, b) => effAbsMove(b) - effAbsMove(a) || effVolume(b) - effVolume(a) || tie(a, b))
      .slice(0, options.gainersTopN ?? options.topN),
    losers: valid
      .filter(c => c.metrics.priceChange24h < 0)
      .sort((a, b) => effAbsMove(b) - effAbsMove(a) || effVolume(b) - effVolume(a) || tie(a, b))
      .slice(0, options.losersTopN ?? options.topN),
  };

  const sources = new Map<string, DiscoverySource[]>();
  for (const source of ["volume", "gainers", "losers", "new_listing"] as const) {
    for (const item of listsBySource[source]) {
      const key = base(item);
      sources.set(key, [...(sources.get(key) || []), source]);
    }
  }

  const cursors: Record<DiscoverySource, number> = { volume: 0, gainers: 0, losers: 0, new_listing: 0 };
  const selected = new Map<string, T & { discoverySources: DiscoverySource[] }>();

  const takeNext = (source: DiscoverySource): boolean => {
    const items = listsBySource[source];
    while (cursors[source] < items.length) {
      const item = items[cursors[source]++];
      const key = base(item);
      if (selected.has(key)) continue;
      selected.set(key, { ...item, discoverySources: sources.get(key)! });
      return true;
    }
    return false;
  };

  let progressed = true;
  while (selected.size < options.limit && progressed) {
    progressed = false;
    for (const source of WEIGHTED_SOURCE_CYCLE) {
      if (selected.size >= options.limit) break;
      if (takeNext(source)) progressed = true;
    }
  }
  return [...selected.values()];
}
