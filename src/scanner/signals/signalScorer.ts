import { directionalEvidence } from "../utils/signalEvidence";
/**
 * quant.ai - 信号评分器
 * 计算信号的综合评分和等级
 *
 * [2025-12-11 优化] 新增市值因子，小币种需要更高的基础分才能达到同等等级
 */
import { createLogger } from "../../utils/loggerUtils";
import { SignalCandidate } from "../types";
import { getMarketCapFactor } from "../utils/symbolTier";

const logger = createLogger({ name: "signal-scorer", level: "info" });

/**
 * 信号评分器
 */
export class SignalScorer {
  /**
   * [2025-12-11新增] 获取市值因子
   * - 主流币种：因子=1.0（无惩罚）
   * - 中等市值：因子=0.90（轻微惩罚）
   * - 小市值：因子=0.75（较重惩罚）
   *
   * @param symbol 币种符号
   * @returns 市值因子 (0.75-1.0)
   */
  getMarketCapFactor(symbol: string): number {
    return getMarketCapFactor(symbol);
  }
  /**
   * 计算综合评分（加权平均）
   * @param candidate 信号候选
   * @returns 综合评分 (0-100)
   */
  calculateScore(candidate: SignalCandidate): number {
    const evidence = directionalEvidence(candidate.filterResults);
    if (evidence.conflict) return 0;
    let totalWeight = 0;
    let weightedScore = 0;

    for (const result of evidence.usable) {
      const weight = result.filterWeight ?? 1;
      totalWeight += weight;
      weightedScore += result.score * weight;
    }

    return totalWeight > 0 ? weightedScore / totalWeight : 0;
  }

  /**
   * 计算最终评分（带覆盖度保护 + 市值因子）
   * @param candidate 信号候选
   * @returns 最终评分 (0-100)
   *
   * 覆盖度保护机制（优化后）：
   * - 不足两个有效过滤器或没有明确方向：不产生可交易评分
   * - 2+过滤器且方向无冲突：按证据强度加权，最终限制在0–100
   *
   * [2025-12-11新增] 市值因子：
   * - 主流币种：因子=1.0（无惩罚）
   * - 中等市值：因子=0.90（轻微惩罚）
   * - 小市值：因子=0.75（较重惩罚）
   *
   * 这确保了高质量信号必须有多个维度的确认，且小币种需要更强的信号。
   */
  calculateFinalScore(candidate: SignalCandidate): number {
    const evidence = directionalEvidence(candidate.filterResults);
    if (!evidence.eligible) return 0;
    candidate = { ...candidate, filterResults: evidence.usable };
    const raw = this.calculateScore(candidate);
    const matchedCount = candidate.filterResults.length;
    // 中文注释：单过滤器上限保护
    let base = matchedCount < 2 ? Math.min(raw, 65) : raw;

    // [2025-12-11新增] 应用市值因子
    const marketCapFactor = this.getMarketCapFactor(candidate.symbol);
    if (marketCapFactor < 1.0) {
      // 中文注释：小币种惩罚应用于基础分（在共振加成之前）
      base = base * marketCapFactor;
      logger.warn(`市值因子惩罚: ${candidate.symbol} 因子=${marketCapFactor.toFixed(2)}, 调整后基础分=${base.toFixed(1)}`);
    }

    // 中文注释：多维共振加成（趋势+形态/动量的方向一致时提升 15%）
    try {
      const ids = new Set(candidate.filterResults.map(r => String(r.filterId || "")));
      const hasTrend = ids.has("trend_channel") || ids.has("ma_alignment") || ids.has("bollinger_squeeze_breakout");
      const hasMomentum = ids.has("macd_cross") || ids.has("momentum_surge") || ids.has("divergence");
      const hasPattern = ids.has("candle_pattern") || ids.has("breakout");
      const directionConsistent = evidence.direction !== undefined;
      if (hasTrend && (hasMomentum || hasPattern) && directionConsistent) {
        base = base * 1.15;
      }
    } catch {}
    return Math.min(100, base);
  }

  /**
   * 信号分级
   * @param score 评分
   * @returns 信号等级
   *
   * 分级标准（优化后）：
   * - S级 (≥90): 多过滤器强共振，极高质量
   * - A级 (≥80): 多过滤器同向证据
   * - B级 (≥70): 中等质量信号
   * - C级 (<70): 弱信号
   */
  gradeSignal(score: number): "S" | "A" | "B" | "C" {
    if (score >= 90) return "S";
    if (score >= 80) return "A";  // 优化：75 → 80，防止单过滤器达到A级
    if (score >= 70) return "B";  // 中文注释：提高B级门槛至70，增强多维确认要求
    return "C";
  }

  /**
   * 批量评分
   * @param candidates 候选数组
   * @returns 评分结果数组
   */
  scoreAll(
    candidates: SignalCandidate[]
  ): Array<{ candidate: SignalCandidate; score: number; grade: "S" | "A" | "B" | "C" }> {
    return candidates.map((candidate) => {
      const score = this.calculateFinalScore(candidate);
      const grade = this.gradeSignal(score);

      return { candidate, score, grade };
    });
  }
}
