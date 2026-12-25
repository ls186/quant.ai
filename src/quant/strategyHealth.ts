import type { Client } from "@libsql/client";
import type { QuantConfig } from "./strategies";

export const STRATEGY_HEALTH_POLICY = { lookbackTrades: 50, minimumTrades: 20, pauseTrades: 30, pauseProfitFactor: 0.7, reducedScale: 0.5 } as const;
export type QuantStrategyHealth = { strategy: string; trades: number; expectancyUsdt: number | null; profitFactor: number | null; scale: number; reason: string };

/** Health can only shrink new risk: thin samples keep scale 1, poor evidence halves or pauses the strategy. */
export function quantStrategyHealth(strategy: string, pnls: number[], policy = STRATEGY_HEALTH_POLICY): QuantStrategyHealth {
  if (pnls.some(n => !Number.isFinite(n))) throw new Error("策略历史盈亏不可核验");
  const recent = pnls.slice(-policy.lookbackTrades), trades = recent.length;
  if (trades < policy.minimumTrades)
    return { strategy, trades, expectancyUsdt: null, profitFactor: null, scale: 1, reason: `样本 ${trades} 笔不足 ${policy.minimumTrades} 笔，不调整` };
  const gain = recent.filter(n => n > 0).reduce((s, n) => s + n, 0), loss = -recent.filter(n => n < 0).reduce((s, n) => s + n, 0);
  const expectancyUsdt = recent.reduce((s, n) => s + n, 0) / trades;
  const profitFactor = loss > 0 ? gain / loss : gain > 0 ? Infinity : 0;
  if (trades >= policy.pauseTrades && profitFactor < policy.pauseProfitFactor)
    return { strategy, trades, expectancyUsdt, profitFactor, scale: 0, reason: `近 ${trades} 笔盈亏比 ${profitFactor.toFixed(2)} 低于 ${policy.pauseProfitFactor}，暂停新仓` };
  if (expectancyUsdt < 0)
    return { strategy, trades, expectancyUsdt, profitFactor, scale: policy.reducedScale, reason: `近 ${trades} 笔期望为负，新仓风险减半` };
  return { strategy, trades, expectancyUsdt, profitFactor, scale: 1, reason: `近 ${trades} 笔期望非负，不调整` };
}

/** Keep bounded paper observations available for recovery; exchange execution remains paused. */
export function quantStrategyHealthRiskScale(health: QuantStrategyHealth, execution: QuantConfig["execution"]): number {
  return execution === "paper" && health.scale === 0 ? STRATEGY_HEALTH_POLICY.reducedScale : health.scale;
}

/**
 * Evidence comes from closed real/testnet trades when execution is live/testnet (once sufficient real
 * samples accumulate), falling back to closed paper positions so real consecutive losses can never
 * evade strategy health throttling even when paper shadow tracking is idle.
 */
export async function loadQuantStrategyHealth(
  db: Client,
  strategy: string,
  symbol?: string,
  execution: QuantConfig["execution"] = "paper",
) {
  if (execution === "testnet" || execution === "live") {
    try {
      const hasTrades = (await db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='trades' LIMIT 1")).rows.length > 0;
      if (hasTrades) {
        const stratPrefix = `multi_quant:${strategy}%`;
        const liveRows = (await db.execute({
          sql: `SELECT c.pnl FROM trades c
            WHERE c.type='close' AND c.status='filled' AND c.pnl IS NOT NULL
              ${symbol === undefined ? "" : "AND c.symbol=?"}
              AND (
                c.opened_strategy LIKE ?
                OR EXISTS (
                  SELECT 1 FROM trades o
                  WHERE o.position_uid = c.position_uid AND o.type='open' AND o.opened_strategy LIKE ?
                )
              )
            ORDER BY c.id DESC LIMIT ?`,
          args: symbol === undefined
            ? [stratPrefix, stratPrefix, STRATEGY_HEALTH_POLICY.lookbackTrades]
            : [symbol, stratPrefix, stratPrefix, STRATEGY_HEALTH_POLICY.lookbackTrades],
        })).rows;
        const livePnls = liveRows
          .map(r => Number(r.pnl))
          .filter(n => Number.isFinite(n))
          .reverse();
        if (livePnls.length >= STRATEGY_HEALTH_POLICY.minimumTrades) {
          return quantStrategyHealth(strategy, livePnls);
        }
      }
    } catch {
      // Fall back to paper evidence below if real trades table schema differs in isolated tests.
    }
  }
  const rows = (await db.execute({ sql: `WITH recent AS (
    SELECT id,pnl,closed_at FROM quant_paper_positions WHERE strategy=? AND status='closed' AND closed_at IS NOT NULL
    ${symbol === undefined ? "" : "AND symbol=?"}
    ORDER BY closed_at DESC,id DESC LIMIT ?)
    SELECT p.pnl, COALESCE((SELECT SUM(f.amount) FROM quant_paper_funding_cash f WHERE f.position_id=p.id),0) AS funding
    FROM recent p ORDER BY p.closed_at DESC,p.id DESC`,
    args: symbol === undefined ? [strategy, STRATEGY_HEALTH_POLICY.lookbackTrades] : [strategy, symbol, STRATEGY_HEALTH_POLICY.lookbackTrades] })).rows;
  return quantStrategyHealth(strategy, rows.map(r => {
    if (r.pnl === null || !Number.isFinite(Number(r.pnl)) || !Number.isFinite(Number(r.funding)))
      throw new Error("策略历史盈亏或资金费不可核验");
    return Number(r.pnl) + Number(r.funding);
  }).reverse());
}
