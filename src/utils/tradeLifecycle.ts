export interface TradeLifecycleRow {
  id?: number | string | null;
  order_id?: string | null;
  orderId?: string | null;
  position_uid?: string | null;
  positionUid?: string | null;
  symbol?: string | null;
  contract?: string | null;
  side?: string | null;
  type?: string | null;
  price?: number | string | null;
  quantity?: number | string | null;
  leverage?: number | string | null;
  pnl?: number | string | null;
  pnl_percent?: number | string | null;
  fee?: number | string | null;
  timestamp?: string | null;
  status?: string | null;
  time_horizon?: string | null;
  timeHorizon?: string | null;
  risk_profile?: string | null;
  riskProfile?: string | null;
}

export interface AggregatedTradeLifecycle extends TradeLifecycleRow {
  lifecycleId: string;
  position_uid: string | null;
  positionUid: string | null;
  type: 'close';
  pnl: number;
  fee: number;
  quantity: number;
  price: number;
  closeLegs: number;
  openedAt: string | null;
  closedAt: string;
}

function toFiniteNumber(value: unknown): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function normalizePositionUid(row: TradeLifecycleRow): string | null {
  const value = String(row.position_uid || row.positionUid || '').trim();
  return value || null;
}

function legacyLifecycleId(row: TradeLifecycleRow, index: number): string {
  const stableId = row.id ?? row.order_id ?? row.orderId ?? index;
  return `legacy-close:${stableId}`;
}

/**
 * 中文注释：将同一 position_uid 的多个平仓腿合并为一个完整交易生命周期。
 * 没有 position_uid 的历史数据保持逐行口径，避免把同币种不同交易错误合并。
 */
export function aggregateTradeHistoryByLifecycle(rows: TradeLifecycleRow[]): TradeLifecycleRow[] {
  if (!Array.isArray(rows) || rows.length === 0) return [];

  const opensByPositionUid = new Map<string, TradeLifecycleRow[]>();
  const closeGroups = new Map<string, TradeLifecycleRow[]>();
  const passthrough: TradeLifecycleRow[] = [];

  rows.forEach((row, index) => {
    const type = String(row.type || '').toLowerCase();
    const positionUid = normalizePositionUid(row);
    if (type === 'open') {
      passthrough.push(row);
      if (positionUid) {
        const list = opensByPositionUid.get(positionUid) || [];
        list.push(row);
        opensByPositionUid.set(positionUid, list);
      }
      return;
    }
    if (type !== 'close' || row.pnl === null || row.pnl === undefined) {
      passthrough.push(row);
      return;
    }

    const lifecycleId = positionUid || legacyLifecycleId(row, index);
    const list = closeGroups.get(lifecycleId) || [];
    list.push(row);
    closeGroups.set(lifecycleId, list);
  });

  const lifecycles: AggregatedTradeLifecycle[] = [];
  for (const [lifecycleId, closeRows] of closeGroups) {
    const sortedCloses = [...closeRows].sort((a, b) => new Date(String(a.timestamp || 0)).getTime() - new Date(String(b.timestamp || 0)).getTime());
    const lastClose = sortedCloses[sortedCloses.length - 1];
    const positionUid = normalizePositionUid(lastClose);
    const opens = positionUid ? opensByPositionUid.get(positionUid) || [] : [];
    const openedAt = opens.length ? String([...opens].sort((a, b) => new Date(String(a.timestamp || 0)).getTime() - new Date(String(b.timestamp || 0)).getTime())[0].timestamp || '') || null : null;
    const closeQuantity = sortedCloses.reduce((sum, row) => sum + Math.abs(toFiniteNumber(row.quantity)), 0);
    const weightedExitValue = sortedCloses.reduce((sum, row) => sum + toFiniteNumber(row.price) * Math.abs(toFiniteNumber(row.quantity)), 0);

    lifecycles.push({
      ...lastClose,
      lifecycleId,
      position_uid: positionUid,
      positionUid,
      type: 'close',
      pnl: sortedCloses.reduce((sum, row) => sum + toFiniteNumber(row.pnl), 0),
      fee: sortedCloses.reduce((sum, row) => sum + toFiniteNumber(row.fee), 0),
      quantity: closeQuantity,
      price: closeQuantity > 0 ? weightedExitValue / closeQuantity : toFiniteNumber(lastClose.price),
      closeLegs: sortedCloses.length,
      openedAt,
      closedAt: String(lastClose.timestamp || ''),
    });
  }

  return [...passthrough, ...lifecycles].sort((a, b) => new Date(String(a.timestamp || 0)).getTime() - new Date(String(b.timestamp || 0)).getTime());
}

export function getLifecycleSqlGroupExpression(alias = '', hasPositionUid = true): string {
  const prefix = alias ? `${alias}.` : '';
  if (!hasPositionUid) return `'legacy-close:' || ${prefix}id`;
  return `CASE WHEN NULLIF(TRIM(COALESCE(${prefix}position_uid, '')), '') IS NOT NULL THEN ${prefix}position_uid ELSE 'legacy-close:' || ${prefix}id END`;
}
