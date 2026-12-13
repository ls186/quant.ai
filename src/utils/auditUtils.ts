/**
 * quant.ai - AI 加密货币自动交易系统
 * Copyright (C) 2025 sixi
 * 
 * 本模块提供审计日志写入功能，用于在“拒绝开仓/拒绝平仓”时
 * 将关键对比数据写入独立日志文件，便于事后审查与回溯。
 */

import * as fs from "fs";
import * as path from "path";
import { getChinaTimeISO } from "./timeUtils"; // 中文注释：统一使用中国时区时间

/**
 * 写入拒绝审计日志（JSON Lines），每条一行
 * 中文注释：
 * - target: 审计类型（如 "regime_gate"、"microstructure"、"liquidity"、"entry_window"）
 * - data: 关键对比数据对象，内部将附加时间戳与环境信息
 */
export function writeRejectionAudit(target: string, data: Record<string, any>) {
  try {
    // 中文注释：日志目录与文件路径（项目根目录下 logs/rejections.log）
    const logDir = path.join(process.cwd(), "logs");
    const logFile = path.join(logDir, "rejections.log");
    // 中文注释：确保目录存在
    if (!fs.existsSync(logDir)) {
      fs.mkdirSync(logDir, { recursive: true });
    }

    // 中文注释：类别与方向映射，统一中文描述
    const targetMap: Record<string, string> = {
      regime_gate: "市场状态门槛",
      microstructure: "微结构检查",
      liquidity: "流动性检查",
      entry_window: "入场窗口检查",
    };
    const sideMap: Record<string, string> = {
      long: "做多",
      short: "做空",
    };

    // 中文注释：原因代码到中文描述的简单映射
    const reasonCode = String(data.reason || "");
    let reasonZh = reasonCode;
    if (reasonCode === "depth_insufficient") reasonZh = "订单簿深度不足";
    else if (reasonCode.includes("imbalance") && reasonCode.includes("spread")) reasonZh = "买卖盘不平衡不足且价差过大";
    else if (reasonCode.includes("imbalance")) reasonZh = "买卖盘不平衡不足";
    else if (reasonCode.includes("spread")) reasonZh = "价差过大";
    else if (reasonCode === "large_opposite_bar") reasonZh = "出现反向大实体";
    else if (reasonCode === "checks_failed") reasonZh = "入场窗口确认不足";
    else if (reasonCode === "data_unavailable") reasonZh = "入场窗口数据不可核验";
    else if (reasonCode.includes("regime=chop")) reasonZh = "横盘/压缩期";
    else if (reasonCode.includes("score=")) reasonZh = "Regime评分不足";

    // 中文注释：环境快照（中文键）
    const envSnapshot = {
      执行周期分钟: Number.parseInt(process.env.TRADING_INTERVAL_MINUTES || "5"),
      最大杠杆: Number.parseInt(process.env.MAX_LEVERAGE || process.env.RISK_MAX_LEVERAGE || "25"),
      启用Regime门槛: (process.env.ENABLE_REGIME_GATE || "true") !== "false",
      Regime评分阈值: Number.parseFloat(process.env.REGIME_SCORE_THRESHOLD || "40"),
      开仓最大价差: Number.parseFloat(process.env.OPEN_MAX_SPREAD || "2"),
    };

    // 中文注释：阈值对比（中文键）
    const thresholdsZh: Record<string, any> = {};
    if (data.thresholds && typeof data.thresholds === "object") {
      const th = data.thresholds as any;
      if (th.regimeThreshold !== undefined) thresholdsZh["Regime评分阈值"] = th.regimeThreshold;
      if (th.maxSpread !== undefined) thresholdsZh["最大允许价差"] = th.maxSpread;
    }

    // 中文注释：指标数据（根据不同场景挑选）
    const indicatorsZh: Record<string, any> = {};
    if (data.score !== undefined) indicatorsZh["Regime评分"] = data.score;
    if (data.regime !== undefined) indicatorsZh["状态"] = data.regime;
    if (data.microstructure && typeof data.microstructure === "object") {
      const ms = data.microstructure as any;
      if (ms.imbalance !== undefined) indicatorsZh["买卖盘不平衡度"] = ms.imbalance;
    }
    if (data.spread !== undefined) indicatorsZh["价差"] = data.spread;
    if (data.candleBasis !== undefined) indicatorsZh["K线口径"] = data.candleBasis;
    if (data.context && typeof data.context === "object") {
      const ctx = data.context as any;
      if (ctx.bidDepth !== undefined) indicatorsZh["订单簿深度"] = ctx.bidDepth;
      if (ctx.requiredDepth !== undefined) indicatorsZh["所需深度"] = ctx.requiredDepth;
      if (ctx.entryWindowOk !== undefined) indicatorsZh["入场窗口OK"] = ctx.entryWindowOk;
      if (ctx.rsiOk !== undefined) indicatorsZh["RSI确认"] = ctx.rsiOk;
      if (ctx.bandCheckOk !== undefined) indicatorsZh["布林中轨一致性"] = ctx.bandCheckOk;
      if (ctx.checksMet !== undefined) indicatorsZh["检查命中数"] = ctx.checksMet;
      if (ctx.requiredEntryChecks !== undefined) indicatorsZh["所需确认数"] = ctx.requiredEntryChecks;
      if (ctx.rsi14Cur !== undefined) indicatorsZh["当前RSI14"] = ctx.rsi14Cur;
      if (ctx.rsi14Prev !== undefined) indicatorsZh["前根RSI14"] = ctx.rsi14Prev;
      if (ctx.error !== undefined) indicatorsZh["数据错误"] = ctx.error;
      if (ctx.barChangePercent !== undefined) indicatorsZh["反向大实体幅度%"] = ctx.barChangePercent;
    }

    // 中文注释：价格与时间上下文（尽可能从传入数据中提取，缺失时安全回退）
    const priceZh: Record<string, any> = {};
    // 显式传入的价格对象（last/mark/index 等）
    if (data.price && typeof data.price === "object") {
      const p = data.price as any;
      if (p.last !== undefined) priceZh["最新价"] = p.last;
      if (p.mark !== undefined) priceZh["标记价"] = p.mark;
      if (p.index !== undefined) priceZh["指数价"] = p.index;
      if (p.bid !== undefined) priceZh["买一价"] = p.bid;
      if (p.ask !== undefined) priceZh["卖一价"] = p.ask;
      if (p.mid !== undefined) priceZh["中间价"] = p.mid;
      if (p.close15m !== undefined) priceZh["15m收盘价"] = p.close15m;
      if (p.ema20_15m !== undefined) priceZh["15mEMA20"] = p.ema20_15m;
    }
    // 从微结构中推断买一/卖一
    if ((!priceZh["买一价"] || !priceZh["卖一价"]) && data.microstructure && typeof data.microstructure === "object") {
      const ms = data.microstructure as any;
      const bid = Array.isArray(ms.bids) && ms.bids[0]?.price ? ms.bids[0].price : undefined;
      const ask = Array.isArray(ms.asks) && ms.asks[0]?.price ? ms.asks[0].price : undefined;
      if (bid !== undefined) priceZh["买一价"] = bid;
      if (ask !== undefined) priceZh["卖一价"] = ask;
      const mid = (typeof bid === "number" && typeof ask === "number" && bid > 0 && ask > 0) ? (bid + ask) / 2 : undefined;
      if (mid !== undefined) priceZh["中间价"] = mid;
    }

    // K线/交易所数据时间戳（如有）
    const tsZh: Record<string, any> = {};
    if (data.klineTs !== undefined) tsZh["K线时间戳"] = data.klineTs;
    if (data.exchangeTs !== undefined) tsZh["交易所时间戳"] = data.exchangeTs;

    // 中文注释：最终中文审计负载（JSON Lines）
    const payloadZh = {
      时间: getChinaTimeISO(),
      类别: targetMap[target] || target,
      币种: String(data.symbol || ""),
      方向: sideMap[String(data.side || "")] || String(data.side || ""),
      原因: reasonZh,
      ...(data.action !== undefined ? { 动作: data.action } : {}),
      ...(data.reasonCode !== undefined ? { 原因码: data.reasonCode } : {}),
      ...(data.eligibleAt !== undefined ? { 可重试时间: data.eligibleAt, 等待毫秒: data.retryAfterMs } : {}),
      指标: indicatorsZh,
      阈值: thresholdsZh,
      环境: envSnapshot,
      价格: priceZh,
      时间戳: tsZh,
    };

    // 中文注释：以 JSON Lines 方式追加（便于后续用工具检索与统计）
    fs.appendFileSync(logFile, JSON.stringify(payloadZh) + "\n", { encoding: "utf-8" });
  } catch {
    // 静默失败：审计日志不影响主流程
  }
}
