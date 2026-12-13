import type { IExchangeClient } from "../services/exchangeClient";
import { sharedMarketDataCache } from "../services/SharedMarketDataCache";
import { closedRegimeCandles } from "../utils/closedRegimeCandles";
import {
  computeHtfRangePosition,
  computeWilderAdx14,
  readQuantRegimeGuardConfig,
  summarizeBtcLeader,
  type QuantLeaderSnapshot,
} from "./regimeQuality";
import { readRangeAdaptiveExitConfig } from "./rangeAdaptiveExit";

export interface AiRegimeContextSnapshot {
  symbol: string;
  side?: "long" | "short";
  hourlyAdx14: number | null;
  htfRangePos: number | null;
  htfAboveSmaLong: boolean | null;
  btcLeader: QuantLeaderSnapshot | null;
  btcOpposed: boolean;
  trendMinAdx: number;
  rangeMaxAdx: number;
  rangeAdaptiveEnabled: boolean;
  rangeAdaptiveMaxAdx: number;
  rangeAdaptiveTriggerScale: number;
  postTp1BreakevenEnabled: boolean;
}

function normalizeBaseSymbol(raw: string | undefined): string {
  return String(raw || "")
    .trim()
    .toUpperCase()
    .replace(/[-_]?USDT(?:[-_]?SWAP)?$/i, "")
    .replace(/[-_]?SWAP$/i, "");
}

function normalizeCandlesToOhlc(rawCandles: any[], nowMs: number): Array<{ t: number; h: number; l: number; c: number }> {
  if (!Array.isArray(rawCandles) || rawCandles.length < 50) return [];
  let closed: any[];
  try {
    closed = closedRegimeCandles(rawCandles, 3600_000, nowMs, 50);
  } catch {
    return [];
  }
  const bars: Array<{ t: number; h: number; l: number; c: number }> = [];
  for (let i = 0; i < closed.length; i++) {
    const row: any = closed[i];
    if (!row) continue;
    const t = Number(row.t ?? row.time ?? row.timestamp ?? i);
    const h = Number(row.h ?? row.high);
    const l = Number(row.l ?? row.low);
    const c = Number(row.c ?? row.close);
    if (![h, l, c].every(v => Number.isFinite(v) && v > 0)) continue;
    bars.push({ t: Number.isFinite(t) ? t : i, h, l, c });
  }
  bars.sort((a, b) => a.t - b.t);
  return bars;
}

export function evaluateAiRegimeContext(input: {
  symbol: string;
  side?: "long" | "short";
  symbolHourlyRaw: any[];
  btcHourlyRaw?: any[];
  nowMs?: number;
  trendMinAdx?: number;
  rangeMaxAdx?: number;
  btcLeaderMin1hReturnPct?: number;
  rangeAdaptiveEnabled?: boolean;
  rangeAdaptiveMaxAdx?: number;
  rangeAdaptiveTriggerScale?: number;
  postTp1BreakevenEnabled?: boolean;
}): AiRegimeContextSnapshot | null {
  const symbol = normalizeBaseSymbol(input.symbol);
  if (!symbol) return null;

  const nowMs = Number.isFinite(input.nowMs) ? Number(input.nowMs) : Date.now();
  const symbolBars = normalizeCandlesToOhlc(input.symbolHourlyRaw, nowMs);
  const hourlyAdx14 = symbolBars.length >= 29 ? computeWilderAdx14(symbolBars) : null;
  const htf = symbolBars.length >= 20 ? computeHtfRangePosition(symbolBars, 72) : null;
  const htfRangePos = htf ? htf.rangePos : null;
  const htfAboveSmaLong = htf ? htf.aboveSmaLong : null;

  const btcRaw = symbol === "BTC" ? input.symbolHourlyRaw : (input.btcHourlyRaw || []);
  const btcLeader = btcRaw.length >= 50 ? (summarizeBtcLeader(btcRaw, nowMs) ?? null) : null;

  if (hourlyAdx14 === null && htfRangePos === null && !btcLeader) {
    return null;
  }

  const trendMinAdx = input.trendMinAdx ?? 25;
  const rangeMaxAdx = input.rangeMaxAdx ?? 22;
  const minRet = input.btcLeaderMin1hReturnPct ?? 0.6;

  let btcOpposed = false;
  if (symbol !== "BTC" && btcLeader && input.side) {
    if (input.side === "long") {
      btcOpposed =
        btcLeader.regime === "trend_down" ||
        (!btcLeader.aboveLongSma && btcLeader.return1hPct <= -minRet);
    } else {
      btcOpposed =
        btcLeader.regime === "trend_up" ||
        (btcLeader.aboveLongSma && btcLeader.return1hPct >= minRet);
    }
  }

  return {
    symbol,
    side: input.side,
    hourlyAdx14,
    htfRangePos,
    htfAboveSmaLong,
    btcLeader,
    btcOpposed,
    trendMinAdx,
    rangeMaxAdx,
    rangeAdaptiveEnabled: Boolean(input.rangeAdaptiveEnabled),
    rangeAdaptiveMaxAdx: input.rangeAdaptiveMaxAdx ?? 22,
    rangeAdaptiveTriggerScale: input.rangeAdaptiveTriggerScale ?? 0.7,
    postTp1BreakevenEnabled: Boolean(input.postTp1BreakevenEnabled),
  };
}

export function formatAiRegimeContextSection(snapshot: AiRegimeContextSnapshot | null): string {
  if (!snapshot) return "";

  const lines: string[] = ["【大周期结构与龙头共振参考（已收盘 1H 量化特征）】"];

  if (snapshot.hourlyAdx14 !== null) {
    const adx = snapshot.hourlyAdx14;
    const regimeTag =
      adx >= snapshot.trendMinAdx
        ? `强趋势（>=${snapshot.trendMinAdx}，允许趋势延续持仓）`
        : adx <= snapshot.rangeMaxAdx
          ? `震荡/无趋势（<=${snapshot.rangeMaxAdx}，警惕假突破，见好就收）`
          : `过渡区（${snapshot.rangeMaxAdx}-${snapshot.trendMinAdx}，谨慎追单）`;
    lines.push(`- ${snapshot.symbol} Wilder平滑 1H ADX(14): ${adx.toFixed(1)}（以已收盘K线平滑计算，比工具瞬时DX更稳健）-> ${regimeTag}`);
  }

  if (snapshot.htfRangePos !== null) {
    const pct = snapshot.htfRangePos * 100;
    const smaDesc = snapshot.htfAboveSmaLong === null ? "" : snapshot.htfAboveSmaLong ? "，位于 1H 长均线上方" : "，位于 1H 长均线下方";
    const isTrending = snapshot.hourlyAdx14 !== null && snapshot.hourlyAdx14 >= snapshot.trendMinAdx;
    let zoneNote = "区间中段";
    if (pct >= 85) {
      zoneNote = isTrending
        ? "72H 上沿极值带（强趋势高位，避免偏离均线追多，宜等回踩）"
        : "72H 上沿极值带（非强趋势反弹高位，追多风险高；左侧逆势摸空仅限 0.5R 轻头仓试探）";
    } else if (pct <= 15) {
      zoneNote = isTrending
        ? "72H 下沿极值带（强下跌低位，避免偏离均线追空，宜等反弹）"
        : "72H 下沿极值带（非强趋势下沿，追空风险高；左侧抄底仅限 0.5R 轻头仓试探）";
    }
    lines.push(`- ${snapshot.symbol} 72H 区间分位: ${pct.toFixed(1)}%（${zoneNote}${smaDesc}）`);
  }

  if (snapshot.btcLeader) {
    const b = snapshot.btcLeader;
    const regimeZh = b.regime === "trend_up" ? "上升趋势" : b.regime === "trend_down" ? "下降趋势" : "震荡";
    const retStr = `${b.return1hPct >= 0 ? "+" : ""}${b.return1hPct.toFixed(2)}%`;
    const smaStr = b.aboveLongSma ? "长均线上方" : "长均线下方";
    const alignStr =
      snapshot.symbol === "BTC"
        ? ""
        : snapshot.btcOpposed
          ? `；⚠️ 与当前 ${snapshot.side === "short" ? "空头" : "多头"} 方向背离，建议减半头仓或等待 BTC 企稳共振`
          : snapshot.side
            ? "；与候选方向无显著背离"
            : "";
    lines.push(`- BTC 1H 龙头状态: ${regimeZh}（ADX=${b.adx14.toFixed(1)}, 1H=${retStr}, ${smaStr}）${alignStr}`);
  }

  if (
    snapshot.rangeAdaptiveEnabled &&
    snapshot.hourlyAdx14 !== null &&
    snapshot.hourlyAdx14 <= snapshot.rangeAdaptiveMaxAdx
  ) {
    const beText = snapshot.postTp1BreakevenEnabled ? " + TP1 后自动含费保本止损" : "";
    lines.push(
      `- 震荡态退出协同: 当前 1H ADX <= ${snapshot.rangeAdaptiveMaxAdx}，中长周期开仓应以短波段落袋为主；系统已自动启用 ${snapshot.rangeAdaptiveTriggerScale.toFixed(2)}x 收紧分批/移动止盈${beText}。`,
    );
  }

  return lines.length > 1 ? `${lines.join("\n")}\n\n` : "";
}

export async function buildAiRegimeContextSection(input: {
  exchangeClient: IExchangeClient;
  symbol?: string;
  side?: "long" | "short";
}): Promise<string> {
  const symbol = normalizeBaseSymbol(input.symbol);
  if (!symbol) return "";

  try {
    const guardCfg = readQuantRegimeGuardConfig();
    const rangeExitCfg = await readRangeAdaptiveExitConfig();

    const symbolContract = `${symbol}_USDT`;
    const [symbolHourlyRaw, btcHourlyRaw] = await Promise.all([
      sharedMarketDataCache.getCandles(symbolContract, "1h", 120, input.exchangeClient).catch(() => []),
      symbol === "BTC"
        ? Promise.resolve([])
        : sharedMarketDataCache.getCandles("BTC_USDT", "1h", 120, input.exchangeClient).catch(() => []),
    ]);

    const snapshot = evaluateAiRegimeContext({
      symbol,
      side: input.side,
      symbolHourlyRaw,
      btcHourlyRaw,
      trendMinAdx: guardCfg.trendMinAdx,
      rangeMaxAdx: guardCfg.rangeMaxAdx,
      btcLeaderMin1hReturnPct: guardCfg.btcLeaderMin1hReturnPct,
      rangeAdaptiveEnabled: rangeExitCfg.enabled,
      rangeAdaptiveMaxAdx: rangeExitCfg.maxAdx,
      rangeAdaptiveTriggerScale: rangeExitCfg.triggerScale,
      postTp1BreakevenEnabled: rangeExitCfg.postTp1BreakevenEnabled,
    });

    return formatAiRegimeContextSection(snapshot);
  } catch {
    return "";
  }
}
