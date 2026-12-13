/**
 * 风控配置工具（AI可调用）
 */
import { createTool } from "@voltagent/core";
import { z } from "zod";
import { createLogger } from "../../utils/loggerUtils";
import { setRiskOverrides, clearRiskOverrides } from "../../services/riskConfigService";
import { getTechnicalIndicatorsTool, getMicrostructureTool, getRegimeTool } from "./marketData";
import { RISK_PARAMS } from "../../config/riskParams";
import { getRuntimeNumber, getRuntimeString } from "../../utils/runtimeConfig";
import { createClient } from "../../database/runtimeClient";
import { getDecisionExecutionState } from "../../utils/decisionExecutionContext";
import { isQuantManagedPosition, getQuantPositionOwnerTag } from "../../quant/quantPositionOwnership";

const riskToolDb = createClient({ url: process.env.DATABASE_URL || "file:./.voltagent/trading.db" });

async function assertAiNotModifyingQuantPosition(symbol: string): Promise<string | null> {
  if (!getDecisionExecutionState()) return null;
  try {
    const res = await riskToolDb.execute(
      "SELECT symbol, opened_strategy, intent_note, source FROM positions WHERE ABS(CAST(quantity AS REAL)) > 0",
    );
    const quantRows = (res.rows as any[]).filter((r) => isQuantManagedPosition(r));
    if (!quantRows.length) return null;
    if (symbol === "ALL") {
      const syms = [...new Set(quantRows.map((r) => String(r.symbol)))].join(",");
      return `当前存在量化托管持仓（${syms}），禁止 AI 使用 symbol=ALL 覆盖全局风控参数，请仅对 AI 自管的具体单币设置`;
    }
    const matched = quantRows.find((r) => normalizeSymbol(String(r.symbol)) === symbol);
    if (matched) {
      return `${symbol} 当前由【${getQuantPositionOwnerTag(matched)}】独立托管，禁止 AI 修改其止损/止盈或监控覆盖规则`;
    }
  } catch {
    // ignore read failure and fall back to existing guards
  }
  return null;
}

const logger = createLogger({ name: "risk-config-tool", level: "info" });

// 中文注释：统一规范化符号（移除USDT等后缀，保留基础币种或ALL）
function normalizeSymbol(input: string): string {
  let s = String(input || "").trim().toUpperCase();
  if (s === "ALL") return "ALL";
  s = s.replace(/[_-]?USDT$/i, "");
  s = s.replace(/USDT$/i, "");
  s = s.replace(/[-_]?PERP$/i, "");
  s = s.replace(/[^A-Z0-9]/g, "");
  return s;
}

// 中文注释：运行时符号校验（支持动态新币种风控配置）
const symbolEnum = z.string().transform((s) => normalizeSymbol(s)).refine(async (sym) => {
  if (sym === "ALL") return true; // 全局配置
  const { isSymbolAllowed } = await import('../../system/symbolRegistry');
  return await isSymbolAllowed(sym);
}, { message: '符号不在允许列表（非ALL或非白名单币种）' });

async function getCurrentStrategyParams() {
  const { getStrategyParams, getTradingStrategy } = await import("../../agents/tradingAgent.js");
  return getStrategyParams(getTradingStrategy());
}

async function guardStopLossOverride(values: { low?: number; mid?: number; high?: number }) {
  const enabled = ((await getRuntimeString(
    "AI_RISK_TOOL_GUARD_ENABLED",
    String(process.env.AI_RISK_TOOL_GUARD_ENABLED ?? "true"),
  )) || "true") !== "false";
  if (!enabled) return;
  const params = await getCurrentStrategyParams();
  const maxWiden = await getRuntimeNumber("AI_RISK_TOOL_MAX_STOP_LOSS_WIDEN_PERCENT", 2);
  for (const key of ["low", "mid", "high"] as const) {
    const next = values[key];
    if (next === undefined) continue;
    const base = Number(params.stopLoss[key]);
    if (Number.isFinite(base) && next < base - maxWiden) {
      throw new Error(`${key}止损线 ${next}% 比策略默认 ${base}% 放宽超过 ${maxWiden}%，已拒绝`);
    }
  }
}

async function guardTrailingStopOverride(levels: {
  level1?: { trigger?: number; stopAt?: number };
  level2?: { trigger?: number; stopAt?: number };
  level3?: { trigger?: number; stopAt?: number };
}) {
  const enabled = ((await getRuntimeString(
    "AI_RISK_TOOL_GUARD_ENABLED",
    String(process.env.AI_RISK_TOOL_GUARD_ENABLED ?? "true"),
  )) || "true") !== "false";
  if (!enabled) return;
  const params = await getCurrentStrategyParams();
  const maxLoosen = await getRuntimeNumber("AI_RISK_TOOL_MAX_TRAILING_STOP_LOOSEN_PERCENT", 1);
  for (const key of ["level1", "level2", "level3"] as const) {
    const next = levels[key]?.stopAt;
    if (next === undefined) continue;
    const base = Number(params.trailingStop[key].stopAt);
    if (Number.isFinite(base) && next < base - maxLoosen) {
      throw new Error(`${key}.stopAt ${next}% 比策略默认 ${base}% 放宽超过 ${maxLoosen}%，已拒绝`);
    }
  }
}

async function guardPartialTakeProfitOverride(stages: {
  stage1?: { trigger?: number; closePercent?: number };
  stage2?: { trigger?: number; closePercent?: number };
  stage3?: { trigger?: number; closePercent?: number };
}) {
  const enabled = ((await getRuntimeString(
    "AI_RISK_TOOL_GUARD_ENABLED",
    String(process.env.AI_RISK_TOOL_GUARD_ENABLED ?? "true"),
  )) || "true") !== "false";
  if (!enabled) return;
  const minClosePercent = await getRuntimeNumber("AI_RISK_TOOL_MIN_PARTIAL_CLOSE_PERCENT", 10);
  for (const key of ["stage1", "stage2", "stage3"] as const) {
    const closePercent = stages[key]?.closePercent;
    if (closePercent !== undefined && closePercent < minClosePercent) {
      throw new Error(`${key}.closePercent ${closePercent}% 低于最小允许 ${minClosePercent}%，已拒绝`);
    }
  }
}

export const setStopLossRulesTool = createTool({
  name: "setStopLossRules",
  description: "设置止损阈值（支持按symbol或全局ALL）",
  parameters: z.object({
    symbol: symbolEnum.describe("币种或ALL"),
    low: z.number().optional().describe("低杠杆止损线（负值%）"),
    mid: z.number().optional().describe("中杠杆止损线（负值%）"),
    high: z.number().optional().describe("高杠杆止损线（负值%）"),
  }),
  execute: async ({ symbol, low, mid, high }) => {
    const quantBlock = await assertAiNotModifyingQuantPosition(symbol);
    if (quantBlock) return { success: false, reasonCode: "quant_position_protected", message: quantBlock };
    const invalid = [low, mid, high].some(v => v !== undefined && (!Number.isFinite(v!) || (v as number) >= 0 || (v as number) < -100));
    if (invalid) {
      return { success: false, message: "止损线必须是[-100,0)的负百分比" };
    }
    try {
      await guardStopLossOverride({ low, mid, high });
    } catch (e: any) {
      return { success: false, message: e.message || String(e) };
    }
    setRiskOverrides(symbol, { stopLoss: { low, mid, high } });
    logger.info(`设置止损覆盖: ${symbol} → ${JSON.stringify({ low, mid, high })}`);
    return { success: true };
  }
});

export const setTrailingStopRulesTool = createTool({
  name: "setTrailingStopRules",
  description: "设置移动止盈的三级触发与止损线（支持symbol或ALL）",
  parameters: z.object({
    symbol: symbolEnum.describe("币种或ALL"),
    level1: z.object({ trigger: z.number(), stopAt: z.number() }).partial().optional(),
    level2: z.object({ trigger: z.number(), stopAt: z.number() }).partial().optional(),
    level3: z.object({ trigger: z.number(), stopAt: z.number() }).partial().optional(),
  }),
  execute: async ({ symbol, level1, level2, level3 }) => {
    const quantBlock = await assertAiNotModifyingQuantPosition(symbol);
    if (quantBlock) return { success: false, reasonCode: "quant_position_protected", message: quantBlock };
    const chk = (lv?: { trigger?: number; stopAt?: number }) => {
      if (!lv) return true;
      const { trigger, stopAt } = lv;
      if (trigger !== undefined && (!Number.isFinite(trigger) || trigger < 0 || trigger > 100)) return false;
      if (stopAt !== undefined && (!Number.isFinite(stopAt) || stopAt < 0 || stopAt > 100)) return false;
      if (trigger !== undefined && stopAt !== undefined && stopAt > trigger) return false;
      return true;
    };
    if (!chk(level1) || !chk(level2) || !chk(level3)) {
      return { success: false, message: "参数非法：trigger/stopAt需在[0,100]且stopAt≤trigger" };
    }
    try {
      await guardTrailingStopOverride({ level1, level2, level3 });
    } catch (e: any) {
      return { success: false, message: e.message || String(e) };
    }
    setRiskOverrides(symbol, { trailingStop: { level1, level2, level3 } });
    logger.info(`设置移动止盈覆盖: ${symbol} → ${JSON.stringify({ level1, level2, level3 })}`);
    return { success: true };
  }
});

export const setPartialTakeProfitRulesTool = createTool({
  name: "setPartialTakeProfitRules",
  description: "设置分批止盈各阶段触发与累计平仓百分比（支持symbol或ALL）",
  parameters: z.object({
    symbol: symbolEnum.describe("币种或ALL"),
    stage1: z.object({ trigger: z.number(), closePercent: z.number() }).partial().optional(),
    stage2: z.object({ trigger: z.number(), closePercent: z.number() }).partial().optional(),
    stage3: z.object({ trigger: z.number(), closePercent: z.number() }).partial().optional(),
  }),
  execute: async ({ symbol, stage1, stage2, stage3 }) => {
    const quantBlock = await assertAiNotModifyingQuantPosition(symbol);
    if (quantBlock) return { success: false, reasonCode: "quant_position_protected", message: quantBlock };
    const chk = (st?: { trigger?: number; closePercent?: number }) => {
      if (!st) return true;
      const { trigger, closePercent } = st;
      if (trigger !== undefined && (!Number.isFinite(trigger) || trigger < 0 || trigger > 100)) return false;
      if (closePercent !== undefined && (!Number.isFinite(closePercent) || closePercent < 0 || closePercent > 100)) return false;
      return true;
    };
    if (!chk(stage1) || !chk(stage2) || !chk(stage3)) {
      return { success: false, message: "参数非法：trigger/closePercent需在[0,100]" };
    }
    try {
      await guardPartialTakeProfitOverride({ stage1, stage2, stage3 });
    } catch (e: any) {
      return { success: false, message: e.message || String(e) };
    }
    setRiskOverrides(symbol, { partialTakeProfit: { stage1, stage2, stage3 } });
    logger.info(`设置分批止盈覆盖: ${symbol} → ${JSON.stringify({ stage1, stage2, stage3 })}`);
    return { success: true };
  }
});

export const setMonitoringConfigTool = createTool({
  name: "setMonitoringConfig",
  description: "设置监控冷却、最小持仓时长、ATR因子等（支持symbol或ALL）",
  parameters: z.object({
    symbol: symbolEnum.describe("币种或ALL"),
    cooldownMs: z.number().int().positive().optional(),
    stopLossPriorityBuffer: z.number().optional(),
    minHoldMs: z.object({ partialProfit: z.number().int().positive().optional(), trailingStop: z.number().int().positive().optional(), stopLoss: z.number().int().positive().optional() }).optional(),
    atr: z.object({
      highThresholdPercent: z.number().optional(),
      lowThresholdPercent: z.number().optional(),
      partialProfitFactorHigh: z.number().optional(),
      partialProfitFactorLow: z.number().optional(),
      trailingStopFactorHigh: z.number().optional(),
      trailingStopFactorLow: z.number().optional(),
      stopLossFactorHigh: z.number().optional(),
      stopLossFactorLow: z.number().optional(),
    }).partial().optional(),
  }),
  execute: async ({ symbol, cooldownMs, stopLossPriorityBuffer, minHoldMs, atr }) => {
    const quantBlock = await assertAiNotModifyingQuantPosition(symbol);
    if (quantBlock) return { success: false, reasonCode: "quant_position_protected", message: quantBlock };
    setRiskOverrides(symbol, { monitoringConfig: { cooldownMs, stopLossPriorityBuffer, minHoldMs, atr: atr as any } });
    logger.info(`设置监控配置覆盖: ${symbol} → ${JSON.stringify({ cooldownMs, stopLossPriorityBuffer, minHoldMs, atr })}`);
    return { success: true };
  }
});

export const resetRiskConfigToStrategyDefaultsTool = createTool({
  name: "resetRiskConfigToStrategyDefaults",
  description: "清除指定symbol或ALL的动态风控覆盖，回到策略默认值",
  parameters: z.object({ symbol: symbolEnum.describe("币种或ALL") }),
  execute: async ({ symbol }) => {
    const quantBlock = await assertAiNotModifyingQuantPosition(symbol);
    if (quantBlock) return { success: false, reasonCode: "quant_position_protected", message: quantBlock };
    clearRiskOverrides(symbol);
    logger.info(`清除风控覆盖: ${symbol}`);
    return { success: true };
  }
});

export const emergencyStopLossTool = createTool({
  name: "emergencyStopLoss",
  description: "紧急止损：立即按指定比例或全平当前持仓，绕过最小持仓时间保护",
  parameters: z.object({
    symbol: symbolEnum.describe("币种代码"),
    closePercent: z.number().min(1).max(100).default(100).describe("平仓百分比"),
    reason: z.string().optional().describe("触发原因备注"),
  }),
  execute: async ({ symbol, closePercent, reason }) => {
    try {
      // 直接调用平仓工具，启用force绕过最小持仓保护
      const { closePositionTool } = await import("./tradeExecution");
      const res = await (closePositionTool as any).execute({ symbol, percentage: closePercent, force: true });
      if ((res as any).success) {
        logger.error(`【AI紧急止损】${symbol} 平仓${closePercent}%：${reason || "无备注"}`);
      }
      return res as any;
    } catch (e: any) {
      return { success: false, message: `紧急止损失败: ${e.message}` };
    }
  }
});

// 中文注释：自动计算并设置风控规则（止损/分批止盈/移动止盈），基于当前市场指标
export const autoSetDynamicRiskRulesTool = createTool({
  name: "autoSetDynamicRiskRules",
  description: "自动计算并设置止损/分批止盈/移动止盈规则（依据ATR/Regime/RSI/订单簿），无需手动给定参数",
  parameters: z.object({
    symbol: symbolEnum.describe("币种代码"),
    indicators15m: z.any().optional(),
    indicators1h: z.any().optional(),
    microstructure: z.any().optional(),
    regime: z.any().optional(),
  }),
  execute: async ({ symbol, indicators15m, indicators1h, microstructure, regime }) => {
    const quantBlock = await assertAiNotModifyingQuantPosition(symbol);
    if (quantBlock) return { success: false, reasonCode: "quant_position_protected", message: quantBlock };
    try {
      // 中文注释：优先使用调用方传入的快照，避免重复取数增加API压力；否则使用工具（通常命中缓存）
      const ind15 = (indicators15m ?? await getTechnicalIndicatorsTool.execute!({ symbol, interval: "15m", limit: 120 })) as { currentPrice?: number; atrPct14?: number; rsi7?: number; rsi14?: number };
      const ind1h = (indicators1h ?? await getTechnicalIndicatorsTool.execute!({ symbol, interval: "1h", limit: 120 })) as { ema20?: number; ema50?: number };
      const micro = (microstructure ?? await getMicrostructureTool.execute!({ symbol, depth: 20 })) as { spread?: number; imbalance?: number };
      const regimeInfo = (regime ?? await getRegimeTool.execute!({ symbol })) as { regime: string; score: number };

      const price = Number(ind15.currentPrice || 0);
      const atrPct = Number(ind15.atrPct14 || 0) * 100; // 转换为百分比
      const rsi7 = Number(ind15.rsi7 || 50);
      const rsi14 = Number(ind15.rsi14 || 50);
      const ema20_1h = Number(ind1h.ema20 || 0);
      const ema50_1h = Number(ind1h.ema50 || 0);
      const upTrend1h = ema20_1h >= ema50_1h;
      const spread = Number(micro.spread || 0);
      const spreadPct = price > 0 ? (spread / price) * 100 : 0;
      const imbalance = Number(micro.imbalance || 0.5); // 买盘占比
      const isTrend = String(regimeInfo.regime) === "trend";
      const isChop = String(regimeInfo.regime) === "chop";
      const isVolatile = String(regimeInfo.regime) === "volatile";

      // 中文注释：基础档位（单位：百分比）
      let stopLoss = isTrend && atrPct < 2 ? { low: -10, mid: -8, high: -6 } : { low: -15, mid: -12, high: -10 };
      // RSI 极值收紧
      if (rsi7 > 80 || rsi14 > 75) {
        stopLoss = { low: stopLoss.low - 2, mid: stopLoss.mid - 2, high: stopLoss.high - 1 };
      }
      // 价差偏大收紧
      if (spreadPct > 0.05 || (imbalance < 0.53 && imbalance > 0.47)) {
        stopLoss = { low: stopLoss.low - 1, mid: stopLoss.mid - 1, high: stopLoss.high - 1 };
      }

      // 中文注释：分批止盈基础设置（触发%与平仓累计比例%）
      let ptp = isTrend && atrPct < 2 && upTrend1h
        ? {
            stage1: { trigger: 10, closePercent: 25 },
            stage2: { trigger: 18, closePercent: 30 },
            stage3: { trigger: 28, closePercent: 45 },
          }
        : {
            stage1: { trigger: 6, closePercent: 35 },
            stage2: { trigger: 12, closePercent: 35 },
            stage3: { trigger: 18, closePercent: 30 },
          };
      // RSI 极度高位：提前锁定部分利润
      if (rsi7 > 85) {
        ptp.stage1.trigger = Math.max(4, ptp.stage1.trigger - 1);
        ptp.stage1.closePercent = Math.min(60, ptp.stage1.closePercent + 5);
      }

      // 中文注释：移动止盈基础设置（峰值触发→止损线%）
      let ts = isTrend && atrPct < 2
        ? {
            level1: { trigger: 5, stopAt: 1.5 },
            level2: { trigger: 10, stopAt: 4 },
            level3: { trigger: 15, stopAt: 7 },
          }
        : {
            level1: { trigger: 4, stopAt: 3 },
            level2: { trigger: 8, stopAt: 6 },
            level3: { trigger: 12, stopAt: 9 },
          };
      // 价差与不平衡弱化：提高stopAt以更保守
      if (spreadPct > 0.05 || (isChop && (Number(regimeInfo.score) || 0) < 60)) {
        ts.level1.stopAt = Math.min(ts.level1.trigger - 0.5, ts.level1.stopAt + 0.5);
        ts.level2.stopAt = Math.min(ts.level2.trigger - 1, ts.level2.stopAt + 1);
        ts.level3.stopAt = Math.min(ts.level3.trigger - 1.5, ts.level3.stopAt + 1);
      }

      // 中文注释：设置覆盖并输出审计日志
      setRiskOverrides(symbol, {
        stopLoss,
        partialTakeProfit: ptp as any,
        trailingStop: ts as any,
        monitoringConfig: {
          atr: {
            // 中文注释：联动监控层的ATR因子，便于代码级风控按波动率自适应
            highThresholdPercent: 5,
            lowThresholdPercent: 2,
            stopLossFactorHigh: 1.2,
            stopLossFactorLow: 0.9,
            partialProfitFactorHigh: 0.9,
            partialProfitFactorLow: 1.1,
            trailingStopFactorHigh: 1.15,
            trailingStopFactorLow: 0.95,
          },
        },
      });
      logger.info(
        `已自动设置风控(${symbol}): stopLoss=${JSON.stringify(stopLoss)} ptp=${JSON.stringify(ptp)} ts=${JSON.stringify(ts)} 指标: atrPct=${atrPct.toFixed(2)}% rsi7=${rsi7.toFixed(1)} rsi14=${rsi14.toFixed(1)} spreadPct=${spreadPct.toFixed(3)}% imbalance=${imbalance.toFixed(3)} regime=${regimeInfo.regime}/${(Number(regimeInfo.score)||0).toFixed(1)} upTrend1h=${upTrend1h}`
      );
      return { success: true, stopLoss, partialTakeProfit: ptp, trailingStop: ts, metrics: { atrPct, rsi7, rsi14, spreadPct, imbalance, regime: regimeInfo.regime, regimeScore: Number(regimeInfo.score)||0, upTrend1h } };
    } catch (e: any) {
      logger.error(`自动设置风控失败: ${e?.message || e}`);
      return { success: false, message: `自动设置风控失败: ${e?.message || e}` };
    }
  }
});
