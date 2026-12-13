import { closedRegimeCandles } from "../utils/closedRegimeCandles";
import { quantMinRewardRisk } from "./entryPlan";
import { MINUTE_SCALP, minuteScalpCostProfile } from "./minuteScalp";
import type { QuantStrategyHealth } from "./strategyHealth";
import type { QuantConfig } from "./strategies";

/** Selection is slow-moving so the 15-second entry budget never pays for universe discovery. */
export const MINUTE_SCALP_UNIVERSE = Object.freeze({ refreshMs: 15 * 60_000, maxProbe: 12, probeConcurrency: 3,
  atrPeriod: 14, windowBars: 60, minEligibleShare: 0.1 });

export type MinuteScalpUniversePick = { symbol: string; eligibleShare: number; atrPct: number; spreadBps: number; depthUsdt: number };
export type MinuteScalpUniverseState = {
  mode: QuantConfig["minuteScalpUniverse"]; anchors: string[]; missingAnchors: string[]; dynamic: MinuteScalpUniversePick[];
  rejected: { symbol: string; reason: string }[]; minAtrPctForCost: number | null;
  costFeasible: boolean; costReason: string; refreshedAt: number; refreshing: boolean; error: string;
};
export type MinuteScalpUniverseDeps = {
  candles: (symbol: string) => Promise<any[]>;
  book: (symbol: string) => Promise<{ spreadBps: number; depthUsdt: number }>;
  health: (symbol: string) => Promise<QuantStrategyHealth>;
  now?: () => number;
};

const normalize = (symbol: string) => symbol.toUpperCase().replace(/_USDT$/i, "");
let selection: { key: string; refreshedAt: number; picks: MinuteScalpUniversePick[]; rejected: MinuteScalpUniverseState["rejected"]; error: string } | undefined;
let flight: Promise<void> | undefined;

export function resetMinuteScalpUniverse() { selection = undefined; flight = undefined; }
export const pendingMinuteScalpUniverseRefresh = () => flight;

function selectionKey(c: QuantConfig, anchors: string[]) {
  return JSON.stringify([anchors, c.execution, c.maxSpreadBps, c.minDepthUsdt, c.feeBpsPerSide, c.slippageBpsPerSide, c.minEdgeBps, quantMinRewardRisk(c)]);
}

/** Share of recent closed bars whose ATR14 was both inside the research range and above the cost floor. */
export function minuteScalpEligibleShare(raw: any[], now: number, minAtrForCost: number) {
  const { atrPeriod, windowBars } = MINUTE_SCALP_UNIVERSE;
  const bars = closedRegimeCandles(raw, 60_000, now, windowBars + atrPeriod + 1);
  const tr = bars.slice(1).map((b, i) => Math.max(Number(b.h) - Number(b.l),
    Math.abs(Number(b.h) - Number(bars[i].c)), Math.abs(Number(b.l) - Number(bars[i].c))));
  const floor = Math.max(MINUTE_SCALP.minAtrFraction, minAtrForCost);
  let eligible = 0, atr = 0;
  for (let end = tr.length - windowBars; end < tr.length; end++) {
    atr = tr.slice(end - atrPeriod + 1, end + 1).reduce((s, n) => s + n, 0) / atrPeriod / Number(bars[end + 1].c);
    if (atr >= floor && atr <= MINUTE_SCALP.maxAtrFraction) eligible++;
  }
  return { eligibleShare: eligible / windowBars, atrPct: atr * 100 };
}

async function probe(symbol: string, c: QuantConfig, minAtrForCost: number, deps: MinuteScalpUniverseDeps, now: number):
  Promise<{ pick?: MinuteScalpUniversePick; reason?: string }> {
  const health = await deps.health(symbol);
  // Only shrinks the universe; thin samples are not evidence either way.
  if (health.scale < 1) return { reason: `逐币健康度：${health.reason}` };
  const volatility = minuteScalpEligibleShare(await deps.candles(symbol), now, minAtrForCost);
  if (volatility.eligibleShare < MINUTE_SCALP_UNIVERSE.minEligibleShare)
    return { reason: `近 ${MINUTE_SCALP_UNIVERSE.windowBars} 分钟仅 ${(volatility.eligibleShare * 100).toFixed(0)}% 时间满足扣费波动下限` };
  const book = await deps.book(symbol);
  if (!(book.spreadBps <= c.maxSpreadBps)) return { reason: `价差 ${book.spreadBps.toFixed(2)} bps 超过 ${c.maxSpreadBps} bps` };
  if (!(book.depthUsdt >= c.minDepthUsdt)) return { reason: `10 bps 深度 ${Math.round(book.depthUsdt)} USDT 低于 ${c.minDepthUsdt}` };
  return { pick: { symbol, ...volatility, spreadBps: book.spreadBps, depthUsdt: book.depthUsdt } };
}

async function refresh(pool: string[], c: QuantConfig, key: string, deps: MinuteScalpUniverseDeps) {
  const now = (deps.now ?? Date.now)();
  const minAtrForCost = minuteScalpCostProfile(c).minAtrFraction;
  if (minAtrForCost === null) return;
  const picks: MinuteScalpUniversePick[] = [], rejected: MinuteScalpUniverseState["rejected"] = [];
  for (let offset = 0; offset < pool.length; offset += MINUTE_SCALP_UNIVERSE.probeConcurrency) {
    await Promise.all(pool.slice(offset, offset + MINUTE_SCALP_UNIVERSE.probeConcurrency).map(async symbol => {
      try {
        const result = await probe(symbol, c, minAtrForCost, deps, now);
        if (result.pick) picks.push(result.pick); else rejected.push({ symbol, reason: result.reason! });
      } catch (error) { rejected.push({ symbol, reason: `数据不可核验：${error instanceof Error ? error.message : String(error)}` }); }
    }));
  }
  picks.sort((a, b) => b.eligibleShare - a.eligibleShare || a.spreadBps - b.spreadBps || a.symbol.localeCompare(b.symbol));
  selection = { key, refreshedAt: now, picks, rejected, error: "" };
}

/**
 * Anchors are always scanned. Dynamic picks come only from the scanner's already-allowed markets and are refreshed in
 * the background; until a refresh for the current settings finishes, only anchors are used.
 */
export function resolveMinuteScalpUniverse(markets: { symbol: string; bid?: number; ask?: number }[], c: QuantConfig,
  deps: MinuteScalpUniverseDeps): { symbols: string[]; state: MinuteScalpUniverseState } {
  const now = (deps.now ?? Date.now)();
  const available = new Map(markets.map(m => [normalize(m.symbol), m]));
  const anchors = c.minuteScalpSymbols.filter(s => available.has(s));
  const missingAnchors = c.minuteScalpSymbols.filter(s => !available.has(s));
  const cost = minuteScalpCostProfile(c);
  const base = { mode: c.minuteScalpUniverse, anchors, missingAnchors,
    minAtrPctForCost: cost.minAtrFraction === null ? null : cost.minAtrFraction * 100,
    costFeasible: cost.feasible, costReason: cost.reason };
  if (!cost.feasible || c.minuteScalpUniverse !== "dynamic" || c.execution === "live")
    return { symbols: anchors, state: { ...base, dynamic: [], rejected: [], refreshedAt: 0, refreshing: false, error: "" } };
  const key = selectionKey(c, c.minuteScalpSymbols);
  const current = selection?.key === key ? selection : undefined;
  if (!flight && (!current || now - current.refreshedAt >= MINUTE_SCALP_UNIVERSE.refreshMs)) {
    const pool = [...available.entries()].filter(([symbol, m]) => {
      if (c.minuteScalpSymbols.includes(symbol)) return false;
      const bid = Number(m.bid), ask = Number(m.ask);
      return !(bid > 0 && ask > bid) || (ask - bid) / ((ask + bid) / 2) * 10_000 <= c.maxSpreadBps;
    }).slice(0, MINUTE_SCALP_UNIVERSE.maxProbe).map(([symbol]) => symbol);
    const task = refresh(pool, c, key, deps).catch(error => {
      selection = { key, refreshedAt: now, picks: [], rejected: [], error: String(error) };
    }).finally(() => { if (flight === task) flight = undefined; });
    flight = task;
  }
  const picks = (current?.picks ?? []).filter(p => available.has(p.symbol)).slice(0, c.minuteScalpDynamicSlots);
  return { symbols: [...anchors, ...picks.map(p => p.symbol)],
    state: { ...base, dynamic: picks, rejected: current?.rejected ?? [], refreshedAt: current?.refreshedAt ?? 0, refreshing: !!flight, error: current?.error ?? "" } };
}
