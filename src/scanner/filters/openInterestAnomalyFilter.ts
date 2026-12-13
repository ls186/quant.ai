import { IFilter, FilterConfig, FilterResult, MarketData, ParamSchema } from "../types";
import { getWindowMetrics } from "../utils/marketWindow";

interface OiPoint { ts: number; oi: number }
const oiBuffers: Map<string, OiPoint[]> = new Map();

function pushOi(symbol: string, value: number, maxLen: number): void {
  const arr = oiBuffers.get(symbol) || [];
  arr.push({ ts: Date.now(), oi: Number.isFinite(value) ? value : 0 });
  while (arr.length > maxLen) arr.shift();
  oiBuffers.set(symbol, arr);
}

function avgOi(arr: OiPoint[]): number {
  if (!arr.length) return 0;
  return arr.reduce((a, b) => a + b.oi, 0) / arr.length;
}

export class OpenInterestAnomalyFilter implements IFilter {
  config: FilterConfig = {
    id: "open_interest_anomaly",
    name: "持仓量异动",
    description: "检测未平仓量快速上升并结合价格/量能确认",
    enabled: true,
    weight: 1.1,  // [2025-12-14 优化] 1.0 → 1.1，持仓量是合约特有关键信号
    params: {
      timeWindow: "15m",
      oiIncreasePctThreshold: 5,
      minVolumeRatio: 1.2,
      priceConfirmPct: 0.5,
      fundingBiasEnabled: true,
      requireVolume: true,
      bufferLength: 50,
    },
  };

  async filter(data: MarketData): Promise<FilterResult> {
    if (data.assetClass && data.assetClass !== "crypto_perp") {
      return {
        matched: false,
        score: 0,
        reason: "非永续合约资产跳过 OI 过滤器",
        metadata: { assetClass: data.assetClass },
        filterId: this.config.id,
        filterWeight: this.config.weight,
        occurredAt: data.timestamp ?? Date.now(),
      };
    }
    const p = this.config.params;
    const { priceChange, currentVolume, avgVolume } = getWindowMetrics(data, p.timeWindow);
    // 中文注释：将价格变化统一为 number（不可用时置为 NaN），避免后续类型不匹配
    const safePriceChange: number = (typeof priceChange === "number" && Number.isFinite(priceChange)) ? priceChange : NaN;
    const volumeRatio = currentVolume !== undefined && avgVolume ? currentVolume / avgVolume : NaN;

    if (!Number.isFinite(data.open_interest)) {
      return { matched: false, score: 0, reason: "持仓量数据缺失", metadata: { openInterest: data.open_interest }, filterId: this.config.id, filterWeight: this.config.weight, occurredAt: data.timestamp ?? Date.now() };
    }

    pushOi(data.symbol, Number(data.open_interest), p.bufferLength);
    const buf = oiBuffers.get(data.symbol) || [];
    if (buf.length < Math.min(5, p.bufferLength)) {
      return { matched: false, score: 0, reason: "历史不足", metadata: { bufferSize: buf.length }, filterId: this.config.id, filterWeight: this.config.weight, occurredAt: data.timestamp ?? Date.now() };
    }

    const recentLen = Math.min(Math.floor(p.bufferLength / 3), buf.length);
    const recentAvg = avgOi(buf.slice(-recentLen));
    const baseLen = Math.min(Math.floor(p.bufferLength / 3), buf.length - recentLen);
    const baseAvg = baseLen > 0 ? avgOi(buf.slice(-(recentLen + baseLen), -recentLen)) : avgOi(buf);

    const oiDeltaPct = baseAvg > 0 ? ((recentAvg - baseAvg) / baseAvg) * 100 : 0;
    const priceCond = Number.isFinite(safePriceChange) ? Math.abs(safePriceChange) >= p.priceConfirmPct : false;
    const dir = Number.isFinite(safePriceChange) ? (safePriceChange >= 0 ? "long" : "short") : "neutral";
    const volCond = p.requireVolume ? (Number.isFinite(volumeRatio) && volumeRatio >= p.minVolumeRatio) : true;

    const matched =
      oiDeltaPct >= p.oiIncreasePctThreshold &&
      volCond &&
      priceCond &&
      dir !== "neutral";

    let score = 0;
    if (matched) {
      const oiScore = Math.min((oiDeltaPct / Math.max(p.oiIncreasePctThreshold, 0.1)) * 50, 50);
      const priceScore = priceCond ? Math.min((Math.abs(safePriceChange) / Math.max(p.priceConfirmPct, 0.1)) * 30, 30) : 0;
      const volScore = (p.requireVolume && Number.isFinite(volumeRatio)) ? Math.min((volumeRatio / Math.max(p.minVolumeRatio, 1)) * 20, 20) : 0;
      score = oiScore + priceScore + volScore;
      if (p.fundingBiasEnabled && Number.isFinite(data.funding_rate)) {
        if (dir === "long" && (data.funding_rate || 0) > 0) score = Math.min(score + 5, 100);
        if (dir === "short" && (data.funding_rate || 0) < 0) score = Math.min(score + 5, 100);
      }
    }

    return {
      matched,
      score: Math.min(score, 100),
      reason: matched ? `OI快速上升${priceCond ? `，价格${dir === "short" ? "下跌" : "上涨"}` : ""}${p.requireVolume && Number.isFinite(volumeRatio) ? `，量比${volumeRatio.toFixed(2)}x` : ""}` : "不满足持仓量异动条件",
      metadata: {
        oiDeltaPct,
        priceChange: safePriceChange,
        volumeRatio,
        fundingRate: data.funding_rate,
        timeWindow: p.timeWindow,
        dir,
        priceCond,
        volCond,
      },
      filterId: this.config.id,
      filterWeight: this.config.weight,
      occurredAt: data.timestamp ?? Date.now(),
    };
  }

  validateParams(params: Record<string, any>): boolean {
    return (
      typeof params.timeWindow === "string" && ["1m","5m","15m","1h","24h"].includes(params.timeWindow) &&
      typeof params.oiIncreasePctThreshold === "number" && params.oiIncreasePctThreshold > 0 && params.oiIncreasePctThreshold <= 100 &&
      (params.minVolumeRatio === undefined || (typeof params.minVolumeRatio === "number" && params.minVolumeRatio >= 1)) &&
      (params.priceConfirmPct === undefined || (typeof params.priceConfirmPct === "number" && params.priceConfirmPct >= 0 && params.priceConfirmPct <= 20)) &&
      (params.fundingBiasEnabled === undefined || typeof params.fundingBiasEnabled === "boolean") &&
      (params.requireVolume === undefined || typeof params.requireVolume === "boolean") &&
      (params.bufferLength === undefined || (typeof params.bufferLength === "number" && params.bufferLength >= 10 && params.bufferLength <= 500))
    );
  }

  updateConfig(newConfig: Partial<FilterConfig>): void {
    this.config = { ...this.config, ...newConfig, params: { ...this.config.params, ...newConfig.params } };
  }

  getParamsSchema(): ParamSchema[] {
    return [
      { key: "timeWindow", label: "时间窗口", type: "select", default: "15m", options: [
        { label: "1分钟", value: "1m" },
        { label: "5分钟", value: "5m" },
        { label: "15分钟", value: "15m" },
        { label: "1小时", value: "1h" },
        { label: "24小时", value: "24h" },
      ], description: "用于价格/成交量确认的时间窗口" },
      { key: "oiIncreasePctThreshold", label: "OI增幅阈值(%)", type: "number", default: 5, min: 1, max: 100, step: 0.5, description: "未平仓量相对基准的最小增幅百分比" },
      { key: "minVolumeRatio", label: "量比阈值", type: "number", default: 1.2, min: 1, max: 10, step: 0.1, description: "当前成交量相对平均成交量的最小倍数" },
      { key: "priceConfirmPct", label: "价格确认阈值(%)", type: "number", default: 0.5, min: 0, max: 20, step: 0.1, description: "价格变化的最小百分比用于方向性确认" },
      { key: "fundingBiasEnabled", label: "资金费率加权", type: "boolean", default: true, description: "是否根据资金费率方向对评分做微调" },
      { key: "requireVolume", label: "量能必需", type: "boolean", default: true, description: "是否要求量比满足阈值" },
      { key: "bufferLength", label: "历史缓冲长度", type: "number", default: 50, min: 10, max: 500, step: 10, description: "每symbol的OI历史保留长度" },
    ];
  }
}
