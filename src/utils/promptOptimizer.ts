/**
 * 提示词优化工具
 * 用于压缩市场数据格式,减少Token消耗
 */
import { candleOpenTimeMs } from "./candleTiming";
import { aggregateTradeHistoryByLifecycle } from "./tradeLifecycle";

function finite(value: unknown): number | undefined {
  if (typeof value !== "number" && (typeof value !== "string" || !value.trim())) return undefined;
  const n = Number(value);
  return Number.isFinite(n) ? n : undefined;
}

function display(value: unknown): string {
  const n = finite(value);
  return n === undefined ? "unknown" : String(n);
}

export function describePromptCandles(timeframe: string, candles: any[], duration: number, observedAt: number) {
  const bars = candles.slice(-3).map(bar => {
    const openTime = candleOpenTimeMs(bar);
    const closeTime = openTime === undefined ? undefined : openTime + duration;
    const status = closeTime === undefined ? "unknown"
      : closeTime > observedAt || bar.x === false || [false, 0, "0"].includes(bar.confirm) ? "open" : "closed";
    return {openTime, close: finite(bar.c ?? bar[2]), status};
  });
  const latest = bars.at(-1)?.openTime;
  const expected = Math.floor(observedAt / duration) * duration - duration;
  const freshness = latest === undefined || latest > observedAt ? "unknown" : latest < expected ? "stale" : "current";
  return {timeframe, freshness, bars};
}

export function formatMarketDataCompact(marketData: any): string {
  if (!marketData) return "无市场数据";

  let output = "币种 | 价格 | EMA20 | MACD | RSI | 资金费率 | 1H趋势 | 快照采集时间\n";
  output += "--- | --- | --- | --- | --- | --- | --- | ---\n";

  for (const [symbol, dataRaw] of Object.entries(marketData)) {
    const data = dataRaw as any;

    const price = display(data?.price);
    const hasIndicators = data?.candleCount?.["5m"] !== 0 && data?.currentPrice !== 0;
    const ema20 = display(hasIndicators ? data?.ema20 : undefined);
    const macd = display(hasIndicators ? data?.macd : undefined);
    const rsi = display(hasIndicators ? data?.rsi7 : undefined);
    const rate = finite(data?.fundingRate);
    const fr = rate === undefined ? "unknown" : `${Number((rate * 100).toPrecision(12))}%`;
    const hourly = data?.closedHourlyIndicators;
    const fast = finite(hourly?.ema20);
    const slow = finite(hourly?.ema50);
    const momentum = finite(hourly?.macd);
    let trend = "unknown";
    if (fast !== undefined && slow !== undefined && momentum !== undefined) {
      trend = fast > slow && momentum > 0 ? "↑多" : fast < slow && momentum < 0 ? "↓空" : "震荡";
    }

    output += `${symbol} | ${price} | ${ema20} | ${macd} | ${rsi} | ${fr} | ${trend} | ${data?.observedAt ?? "unknown"}\n`;
  }

  // 添加多时间框架K线数据(只保留最近3根)
  output += "\n【多时间框架K线】(最近3根,旧→新)\n";

  for (const [symbol, dataRaw] of Object.entries(marketData)) {
    const data = dataRaw as any;

    if (Array.isArray(data?.candleEvidence)) {
      for (const {timeframe, freshness, bars} of data.candleEvidence) {
        output += `${symbol} ${timeframe} ${freshness} [openTime,close,status]: ${JSON.stringify(bars.map((bar: any) => [bar.openTime, bar.close, bar.status]))}\n`;
      }
    }
    if (data?.multiTimeframe) {
      output += `\n${symbol}:\n`;

      // 只输出1h和15m(最重要的两个时间框架)
      for (const tf of ['1h', '15m']) {
        const tfData = data.multiTimeframe[tf];
        if (!tfData) continue;

        const prices = (tfData.prices ?? []).slice(-3).map(display).join(',');
        const macd = (tfData.macd ?? []).slice(-3).map(display).join(',');
        const rsi = (tfData.rsi ?? []).slice(-3).map(display).join(',');

        output += `  ${tf}: P[${prices}] M[${macd}] R[${rsi}]\n`;
      }
    }
  }

  return output;
}

/**
 * 格式化交易历史为紧凑格式
 *
 * Token节省: 约50%
 */
export function formatTradeHistoryCompact(tradeHistory: any[], maxRecords: number = 10): string {
  if (!tradeHistory || tradeHistory.length === 0) {
    return "无交易记录";
  }

  // 中文注释：AI 复盘按完整仓位生命周期计数，避免把同一仓位的多次减仓误判为连续多笔交易。
  const sorted = aggregateTradeHistoryByLifecycle(tradeHistory)
    .sort((a, b) => new Date(String(b.timestamp || "")).getTime() - new Date(String(a.timestamp || "")).getTime())
    .slice(0, maxRecords);

  const closes = sorted.filter(
    (t): t is typeof t & { type: "close"; pnl: number; timestamp: string } =>
      t.type === "close" && typeof t.pnl === "number" && typeof t.timestamp === "string",
  );

  if (closes.length === 0) {
    return "无平仓记录";
  }

  let output = "时间 | 币种 | 方向 | 盈亏% | 盈亏$ | 持仓时长\n";
  output += "--- | --- | --- | --- | --- | ---\n";

  for (const trade of closes) {
    const time = new Date(trade.timestamp).toLocaleString('zh-CN', {
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      timeZone: 'Asia/Shanghai'
    });

    const symbol = (trade.contract || "").replace("USDT", "");
    const side = trade.side === 'long' ? '多' : '空';
    const pnlPercent = Number(trade.pnl_percent ?? 0).toFixed(1);
    const pnl = trade.pnl.toFixed(1);

    // 计算持仓时长
    const openTrade = sorted.find(t =>
      t.type === 'open' &&
      t.contract === trade.contract &&
      t.side === trade.side &&
      new Date(String(t.timestamp || "")) < new Date(trade.timestamp)
    );

    let duration = "N/A";
    if (openTrade) {
      const minutes = Math.floor(
        (new Date(trade.timestamp).getTime() - new Date(String(openTrade.timestamp || "")).getTime()) / 60000
      );
      if (minutes < 60) {
        duration = `${minutes}m`;
      } else {
        duration = `${Math.floor(minutes / 60)}h${minutes % 60}m`;
      }
    }

    const pnlSign = trade.pnl >= 0 ? '+' : '';

    output += `${time} | ${symbol} | ${side} | ${pnlSign}${pnlPercent} | ${pnlSign}${pnl} | ${duration}\n`;
  }

  // 统计信息
  const profit = closes.filter(t => t.pnl > 0).length;
  const loss = closes.filter(t => t.pnl < 0).length;
  const winRate = profit + loss > 0 ? ((profit / (profit + loss)) * 100).toFixed(0) : "N/A";

  output += `\n胜率: ${winRate}% (${profit}胜${loss}负)`;

  return output;
}

import { decisionOwnerLabel as getQuantPositionOwnerTag } from "../quant/quantPositionOwnership";

/**
 * 格式化持仓信息为紧凑格式
 */
export function formatPositionsCompact(positions: any[]): string {
  if (!positions || positions.length === 0) {
    return "无持仓";
  }

  let output = "UID | 币种 | 归属 | 档案 | 周期 | 方向 | 确认数量 | 账本数量 | 数量核验 | 杠杆 | 入场价 | 当前价 | 盈亏% ROI | 盈亏$ | 持仓时长\n";
  for (const pos of positions) {
    const symbol = pos.contract || pos.symbol;
    const side = String(pos.side || "").toLowerCase();
    const entry = finite(pos.entry_price ?? pos.entryPrice);
    const current = finite(pos.current_price ?? pos.currentPrice ?? pos.markPrice);
    const leverage = finite(pos.leverage);
    const roi = entry !== undefined && entry > 0 && current !== undefined && current > 0 && leverage !== undefined && leverage > 0 && ["long", "short"].includes(side)
      ? ((current - entry) / entry * leverage * (side === "long" ? 100 : -100)).toFixed(2)
      : "unknown";
    const pnl = display(pos.unrealized_pnl ?? pos.unrealizedPnl);
    // 持仓时长
    const openedAt = pos.opened_at || pos.openedAt;
    const openedMs = new Date(openedAt).getTime();
    const holdingMinutes = Number.isFinite(openedMs)
      ? Math.max(0, Math.floor((new Date().getTime() - openedMs) / 60000))
      : NaN;
    const duration = Number.isFinite(holdingMinutes)
      ? holdingMinutes < 60
        ? `${holdingMinutes}m`
        : `${Math.floor(holdingMinutes / 60)}h${holdingMinutes % 60}m`
      : "N/A";

    output += [
      pos.positionUid || pos.position_uid || "null", symbol, pos.ownerLabel || getQuantPositionOwnerTag(pos), pos.riskProfile || pos.risk_profile || "unknown",
      pos.timeHorizon || pos.time_horizon || "unknown", side || "unknown", display(pos.quantity), display(pos.ledgerQuantity), pos.inventoryState ?? "unknown", display(leverage),
      display(entry), display(current), roi, pnl, duration,
    ].join(" | ") + "\n";
  }

  return output;
}

const PROMPT_METADATA_OMIT_KEYS = new Set([
  "gateShadow",
  "candidateEvidence",
  "aggregationEvidence",
]);

/**
 * 精简注入 AI 提示词的扫描信号附加元数据：
 * 移除仅供离线门控校准与审计追踪的影子大字段（gateShadow / candidateEvidence / aggregationEvidence），
 * 保留前瞻评估、中长周期档案、均线/指标/流动性与方向等交易决策证据，并使用紧凑 JSON 降低 Token 消耗。
 */
export function formatSignalMetadataForPrompt(
  metadata: unknown,
  maxChars = 6000,
): string {
  if (!metadata || typeof metadata !== "object") {
    return metadata === undefined || metadata === null ? "{}" : String(metadata);
  }
  const source = metadata as Record<string, unknown>;
  const cleaned: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(source)) {
    if (PROMPT_METADATA_OMIT_KEYS.has(key)) continue;
    cleaned[key] = value;
  }
  try {
    const serialized = JSON.stringify(cleaned);
    if (serialized.length <= maxChars) return serialized;
    return `${serialized.slice(0, Math.max(200, maxChars - 16))}...[truncated]`;
  } catch {
    return String(metadata).slice(0, maxChars);
  }
}
