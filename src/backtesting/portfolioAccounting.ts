/** Percentages are measured against initial trade margin / initial account equity. */
export interface PositionEquityPoint {
  timestamp: number;
  phase: 'entry' | 'close';
  realizedReturnPct: number;
  equityReturnPct: number;
  marginWeight: number;
}

export interface AccountEquityPoint {
  timestamp: number;
  phase: 'entry' | 'close';
  equity: number; // Initial account equity = 100.
  realizedEquity: number;
  reservedMarginPct: number;
}

interface EquityTrade {
  entryTimeMs: number;
  exitTimeMs: number;
  accountReturnPct: number;
  positionPercent: number;
  outcome: { equityPath?: PositionEquityPoint[]; reservedMarginWeight?: number };
}

export function positionEquityAt(points: PositionEquityPoint[], timestamp: number): PositionEquityPoint | undefined {
  let left = 0;
  let right = points.length - 1;
  let found = -1;
  while (left <= right) {
    const middle = Math.floor((left + right) / 2);
    if (points[middle].timestamp <= timestamp) { found = middle; left = middle + 1; }
    else right = middle - 1;
  }
  return found >= 0 ? points[found] : undefined;
}

/** Apply all closes before new entries at a shared boundary, without artificial intermediate peaks. */
export function buildPortfolioEquity(trades: EquityTrade[]): { points: AccountEquityPoint[]; maxDrawdownPct: number; realizedMaxDrawdownPct: number } {
  const events: Array<{ trade: number; point: PositionEquityPoint }> = [];
  trades.forEach((trade, index) => {
    const path = trade.outcome.equityPath?.length ? trade.outcome.equityPath : [
      { timestamp: trade.entryTimeMs, phase: 'entry' as const, equityReturnPct: 0, realizedReturnPct: 0, marginWeight: 1 },
      { timestamp: trade.exitTimeMs, phase: 'close' as const, equityReturnPct: trade.accountReturnPct / trade.positionPercent, realizedReturnPct: trade.accountReturnPct / trade.positionPercent, marginWeight: 0 },
    ];
    for (const point of path) events.push({ trade: index, point });
  });
  events.sort((a, b) => a.point.timestamp - b.point.timestamp || Number(a.point.phase === 'entry') - Number(b.point.phase === 'entry'));
  const states = new Map<number, { equity: number; realized: number; reserved: number }>();
  const points: AccountEquityPoint[] = [];
  let equity = 100;
  let realizedEquity = 100;
  let reservedMarginPct = 0;
  let peak = 100;
  let realizedPeak = 100;
  let maxDrawdownPct = 0;
  let realizedMaxDrawdownPct = 0;
  for (let i = 0; i < events.length;) {
    const { timestamp, phase } = events[i].point;
    do {
      const event = events[i++];
      const trade = trades[event.trade];
      const previous = states.get(event.trade) || { equity: 0, realized: 0, reserved: 0 };
      const current = {
        equity: event.point.equityReturnPct * trade.positionPercent,
        realized: event.point.realizedReturnPct * trade.positionPercent,
        reserved: event.point.marginWeight > 0 ? (trade.outcome.reservedMarginWeight ?? 1) * trade.positionPercent * 100 : 0,
      };
      equity += current.equity - previous.equity;
      realizedEquity += current.realized - previous.realized;
      reservedMarginPct += current.reserved - previous.reserved;
      states.set(event.trade, current);
    } while (i < events.length && events[i].point.timestamp === timestamp && events[i].point.phase === phase);
    peak = Math.max(peak, equity);
    realizedPeak = Math.max(realizedPeak, realizedEquity);
    maxDrawdownPct = Math.max(maxDrawdownPct, (peak - equity) / peak * 100);
    realizedMaxDrawdownPct = Math.max(realizedMaxDrawdownPct, (realizedPeak - realizedEquity) / realizedPeak * 100);
    points.push({ timestamp, phase, equity, realizedEquity, reservedMarginPct: Math.max(0, reservedMarginPct) });
  }
  return { points, maxDrawdownPct, realizedMaxDrawdownPct };
}
