import type { Client } from "@libsql/client";
import { createClient } from "../database/runtimeClient";
import { getRuntimeString, getRuntimeStringUncached, invalidateRuntimeConfigCache } from "../utils/runtimeConfig";
import { syncRuntimeBackedAdvancedSettings } from "../services/advancedSettingsService";
import {
  getQuantLabRun,
  markQuantLabRunApplied,
  type QuantLabBacktestResult,
  type QuantLabStrategyId,
} from "./quantLabBacktester";
import { DEFAULT_MIDTERM_4H_SYMBOLS } from "../services/midTermTrendEngine";

const defaultDb = createClient({ url: process.env.DATABASE_URL || "file:./.voltagent/trading.db" });

export interface QuantLabApplyDiffItem {
  key: string;
  label: string;
  currentValue: string;
  nextValue: string;
  changed: boolean;
  note?: string;
}

export interface QuantLabApplyPreview {
  runId: string;
  strategy: QuantLabStrategyId;
  strategyLabel: string;
  label: string;
  passedQualityGate: boolean;
  warnings: string[];
  protectedNotes: string[];
  diffs: QuantLabApplyDiffItem[];
  changedCount: number;
  summary: QuantLabBacktestResult["summary"];
  appliedAt: string | null;
}

function clampNum(v: unknown, min: number, max: number, fallback: number, digits = 2): string {
  const n = Number(v);
  const safe = Number.isFinite(n) ? Math.max(min, Math.min(max, n)) : fallback;
  return String(Number(safe.toFixed(digits)));
}

function normalizeDisplayValue(raw: string, kind: "number" | "csv" | "lower"): string {
  const trimmed = String(raw ?? "").trim();
  if (!trimmed) return "";
  if (kind === "number") {
    const n = Number(trimmed);
    return Number.isFinite(n) ? String(Number(n.toFixed(6))) : trimmed;
  }
  if (kind === "lower") {
    return trimmed.toLowerCase();
  }
  return trimmed
    .split(",")
    .map((s) => s.trim().toUpperCase())
    .filter(Boolean)
    .join(",");
}

function valuesEqual(currentRaw: string, nextRaw: string, kind: "number" | "csv" | "lower"): boolean {
  if (kind === "number") {
    const a = Number(String(currentRaw ?? "").trim());
    const b = Number(String(nextRaw ?? "").trim());
    if (Number.isFinite(a) && Number.isFinite(b)) {
      return Math.abs(a - b) < 1e-9;
    }
  }
  return normalizeDisplayValue(currentRaw, kind) === normalizeDisplayValue(nextRaw, kind);
}

async function readLiveVal(db: Client, key: string, fallback: string): Promise<string> {
  if (db === defaultDb) {
    try {
      return await getRuntimeStringUncached(key, fallback, db);
    } catch {
      // Fallback to DB/env lookup below
    }
  }
  try {
    const r = await db.execute({
      sql: "SELECT value FROM system_config WHERE key IN (?, ?) ORDER BY CASE WHEN key=? THEN 0 ELSE 1 END LIMIT 1",
      args: [`runtime:${key}`, key, `runtime:${key}`],
    });
    if (r.rows[0]?.value !== undefined && r.rows[0]?.value !== null) {
      return String(r.rows[0].value);
    }
  } catch {
    // Fallback to runtimeConfig/env
  }
  return getRuntimeString(key, process.env[key] || fallback);
}

export async function previewQuantLabApply(
  runId: string,
  db: Client = defaultDb,
): Promise<QuantLabApplyPreview> {
  if (String(runId || "").trim().startsWith("brr_")) {
    throw new Error("研究任务结果仅限只读验证，禁止进入实盘应用流程");
  }
  const record = await getQuantLabRun(runId, db);
  if (!record) throw new Error("未找到对应的回测记录");

  const { result, appliedAt } = record;
  const cfg = result.config;
  const s = result.summary;
  const warnings: string[] = [];
  const protectedNotes: string[] = [
    "应用仅更新后续新开仓/挂单参数，不会强行平仓或篡改已有持仓的冻结止损/止盈。",
    "账户级硬风控（最大回撤熔断、单笔风险上限 1.5%、BTC 1h 瀑布保护与原生硬止损）保持锁定不被放宽。",
  ];

  if (s.trades < 20) warnings.push(`样本量不足（仅 ${s.trades} 笔，建议 ≥ 20 笔）`);
  if (s.netPnlUsdt <= 0) warnings.push(`净收益为负（${s.netPnlUsdt.toFixed(2)} U）`);
  if (s.profitFactor < 1.15) warnings.push(`利润因子偏低（PF ${s.profitFactor.toFixed(2)} < 1.15）`);
  if (s.totalFolds > 0 && s.positiveFolds / s.totalFolds < 0.5) {
    warnings.push(`多折牛熊一致性不足（仅 ${s.positiveFolds}/${s.totalFolds} 折为正）`);
  }
  if (s.maxDrawdownPct > 25) warnings.push(`最大回撤偏高（-${s.maxDrawdownPct.toFixed(1)}% > 25%）`);

  const passedQualityGate = warnings.length === 0;
  const diffs: QuantLabApplyDiffItem[] = [];

  if (cfg.strategy === "midterm_4h_ema20_gtx" || cfg.strategy === "midterm_4h_dual_trend") {
    const isDual = cfg.strategy === "midterm_4h_dual_trend";
    const specs: Array<{ key: string; label: string; nextValue: string; fallback: string; kind: "number" | "csv" | "lower"; note?: string }> = [
      ...(isDual
        ? [
            {
              key: "MIDTERM_4H_KELTNER_ENABLED",
              label: "4H Keltner 突破子引擎",
              nextValue: "true",
              fallback: "true",
              kind: "lower" as const,
            },
          ]
        : []),
      {
        key: "MIDTERM_4H_EMA20_ENABLED",
        label: "4H EMA20 回踩子引擎",
        nextValue: "true",
        fallback: "true",
        kind: "lower",
      },
      {
        key: "MIDTERM_4H_POOL_MODE",label:"4H 选币模式",nextValue:"fixed",fallback:"inherit",kind:"lower",
      },
      {
        key: "MIDTERM_4H_TREND_SYMBOLS",
        label: "4H 监控币种池",
        nextValue: cfg.symbols.join(","),
        fallback: DEFAULT_MIDTERM_4H_SYMBOLS,
        kind: "csv",
      },
      {
        key: "MIDTERM_4H_TREND_RISK_PERCENT",
        label: "4H 单笔风险占比（%）",
        nextValue: clampNum(cfg.riskPercent, 0.2, 1.5, 1.0, 2),
        fallback: "1",
        kind: "number",
        note: "实盘硬顶 1.5%",
      },
      {
        key: "MIDTERM_4H_TREND_MAX_CONCURRENT",
        label: "4H 最大并发持仓/挂单",
        nextValue: clampNum(cfg.maxConcurrent, 1, 5, isDual ? 4 : 3, 0),
        fallback: isDual ? "4" : "3",
        kind: "number",
        note: "实盘硬顶 5",
      },
      ...(isDual
        ? [
            {
              key: "MIDTERM_4H_TREND_MAX_SAME_SIDE",
              label: "4H 单向最大并发数",
              nextValue: clampNum(cfg.maxSameSide, 1, 5, 3, 0),
              fallback: "3",
              kind: "number" as const,
            },
            {
              key: "MIDTERM_4H_KELTNER_MIN_ER",
              label: "4H Keltner 最低效率比",
              nextValue: clampNum(cfg.keltnerMinEr, 0.05, 0.6, 0.20, 2),
              fallback: "0.2",
              kind: "number" as const,
            },
            {
              key: "MIDTERM_4H_KELTNER_MULT",
              label: "4H Keltner 通道倍数（ATR）",
              nextValue: clampNum(cfg.keltnerMult, 1.5, 3.5, 2.2, 2),
              fallback: "2.2",
              kind: "number" as const,
            },
            {
              key: "MIDTERM_4H_KELTNER_TRAIL_ATR",
              label: "4H Chandelier 追踪止损倍数（ATR）",
              nextValue: clampNum(cfg.keltnerTrailAtr, 1.8, 4.5, 2.8, 2),
              fallback: "2.8",
              kind: "number" as const,
            },
            {
              key: "MIDTERM_4H_KELTNER_MAX_EXT_ATR",
              label: "4H Keltner 防追高上限（ATR）",
              nextValue: clampNum(cfg.keltnerMaxExtAtr, 0.3, 3.0, 0.6, 2),
              fallback: "0.6",
              kind: "number" as const,
            },
            {
              key: "MIDTERM_4H_KELTNER_MAX_48H_MOVE_PCT",
              label: "4H Keltner 48h 累计涨跌幅上限（%）",
              nextValue: clampNum(cfg.keltnerMax48hMovePct, 0, 50, 10, 1),
              fallback: "10",
              kind: "number" as const,
            },
            {
              key: "MIDTERM_4H_FUNDING_FILTER_MODE",
              label: "4H 资金费率拥挤度滤网",
              nextValue: String(cfg.fundingFilterMode || "z_block").trim().toLowerCase(),
              fallback: "z_block",
              kind: "lower" as const,
            },
          ]
        : []),
      {
        key: "MIDTERM_4H_TREND_MIN_ADX",
        label: "4H 最低 ADX(14)",
        nextValue: clampNum(cfg.minAdx, 12, 40, 22, 1),
        fallback: "22",
        kind: "number",
      },
      {
        key: "MIDTERM_4H_TREND_MIN_ER",
        label: "4H 最低效率比 ER(20)",
        nextValue: clampNum(cfg.minEr, 0.05, 0.6, 0.25, 2),
        fallback: "0.25",
        kind: "number",
      },
      {
        key: "MIDTERM_4H_TREND_SL_ATR_MULT",
        label: "4H 止损倍数（×ATR）",
        nextValue: clampNum(cfg.slAtrMult, 1.2, 5.0, 2.5, 2),
        fallback: "2.5",
        kind: "number",
      },
      {
        key: "MIDTERM_4H_TREND_TP_R_MULTIPLE",
        label: "4H 目标止盈（R）",
        nextValue: clampNum(cfg.tpRMultiple, 1.5, 6.0, 4.0, 2),
        fallback: "4",
        kind: "number",
      },
      ...(cfg.postTp1StopMode
        ? [
            {
              key: "MIDTERM_4H_POST_TP1_STOP_MODE",
              label: "4H 平半后余仓止损模式",
              nextValue: cfg.postTp1StopMode,
              fallback: "breakeven",
              kind: "lower" as const,
            },
          ]
        : []),
      {
        key: "MIDTERM_4H_TREND_TTL_HOURS",
        label: "4H 被动挂单 TTL（小时）",
        nextValue: clampNum(cfg.ttlHours, 4, 24, 12, 0),
        fallback: "12",
        kind: "number",
      },
    ];
    for (const sp of specs) {
      const rawCurrent = (await readLiveVal(db, sp.key, sp.fallback)).trim();
      const currentValue = normalizeDisplayValue(rawCurrent, sp.kind);
      const nextValue = normalizeDisplayValue(sp.nextValue, sp.kind);
      diffs.push({
        key: sp.key,
        label: sp.label,
        currentValue,
        nextValue,
        changed: !valuesEqual(rawCurrent, sp.nextValue, sp.kind),
        note: sp.note,
      });
    }
  } else {
    const specs: Array<{ key: string; label: string; nextValue: string; fallback: string; kind: "number" | "csv"; note?: string }> = [
      {
        key: "QUANT_RANGE_MAX_ADX",
        label: "15m 均值回归最高小时 ADX",
        nextValue: clampNum(cfg.maxHourAdx, 12, 25, 22, 1),
        fallback: "22",
        kind: "number",
        note: "实盘安全上限 25",
      },
      {
        key: "QUANT_RANGE_RSI_OVERSOLD",
        label: "15m RSI(14) 超卖阈值",
        nextValue: clampNum(cfg.rsi14Oversold, 15, 35, 26, 1),
        fallback: "26",
        kind: "number",
      },
      {
        key: "QUANT_RANGE_RSI7_OVERSOLD",
        label: "15m 快周期 RSI(7) 超卖阈值",
        nextValue: clampNum(cfg.rsi7Oversold, 0, 28, 14, 1),
        fallback: "14",
        kind: "number",
      },
      {
        key: "QUANT_RANGE_MIN_2H_RETURN_PCT",
        label: "前 2h 最小过冲幅度（%）",
        nextValue: clampNum(cfg.min2hReturnPct, 0, 5.0, 1.5, 2),
        fallback: "1.5",
        kind: "number",
      },
      {
        key: "QUANT_RANGE_TARGET_ATR",
        label: "15m 目标止盈（×ATR）",
        nextValue: clampNum(cfg.rangeTargetAtr, 1.5, 3.5, 2.6, 2),
        fallback: "2.6",
        kind: "number",
      },
      {
        key: "QUANT_POST_SL_COOLDOWN_MINUTES",
        label: "同币同向止损后冷却（分钟）",
        nextValue: clampNum(cfg.postSlCooldownMinutes, 0, 240, 60, 0),
        fallback: "60",
        kind: "number",
      },
    ];
    for (const sp of specs) {
      const rawCurrent = (await readLiveVal(db, sp.key, sp.fallback)).trim();
      const currentValue = normalizeDisplayValue(rawCurrent, sp.kind);
      const nextValue = normalizeDisplayValue(sp.nextValue, sp.kind);
      diffs.push({
        key: sp.key,
        label: sp.label,
        currentValue,
        nextValue,
        changed: !valuesEqual(rawCurrent, sp.nextValue, sp.kind),
        note: sp.note,
      });
    }
  }

  return {
    runId,
    strategy: cfg.strategy,
    strategyLabel:
      cfg.strategy === "midterm_4h_dual_trend"
        ? "4H 双引擎趋势协同（Keltner 突破 + EMA20 GTX + 费率滤网）"
        : cfg.strategy === "midterm_4h_ema20_gtx"
          ? "4H 中长线趋势回踩（EMA20 GTX）"
          : "15m 短线区间均值回归（GTX + Pure Exit）",
    label: cfg.label || runId,
    passedQualityGate,
    warnings,
    protectedNotes,
    diffs,
    changedCount: diffs.filter((d) => d.changed).length,
    summary: s,
    appliedAt,
  };
}

export async function applyQuantLabRunToLive(
  runId: string,
  opts: { acknowledged?: boolean; forceUnsafe?: boolean } = {},
  db: Client = defaultDb,
): Promise<{
  appliedKeys: string[];
  appliedAt: string;
  preview: QuantLabApplyPreview;
  message: string;
}> {
  if (!opts.acknowledged) {
    throw new Error("请先勾选确认已核对参数差异");
  }
  const preview = await previewQuantLabApply(runId, db);
  if (!preview.passedQualityGate && !opts.forceUnsafe) {
    throw new Error(`该回测未满足稳健门槛（${preview.warnings.join("；")}），若坚持应用请勾选「忽略风控门槛提醒强制应用」`);
  }

  const changed = preview.diffs.filter((d) => d.changed);
  const appliedKeys: string[] = [];

  if (changed.length > 0) {
    await db.execute(`
      CREATE TABLE IF NOT EXISTS system_config (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        key TEXT NOT NULL UNIQUE,
        value TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )
    `);
    const updates: Record<string, string> = {};
    for (const item of changed) {
      updates[item.key] = item.nextValue;
      appliedKeys.push(item.key);
    }
    await syncRuntimeBackedAdvancedSettings(db, updates);
  } else {
    invalidateRuntimeConfigCache();
  }

  const appliedAt = await markQuantLabRunApplied(runId, appliedKeys, db);
  const message = appliedKeys.length
    ? `已应用 ${appliedKeys.length} 项参数到实盘运行配置，下一轮扫描生效。`
    : "当前实盘参数已与该回测方案一致，无需写入变更。";

  return { appliedKeys, appliedAt, preview: { ...preview, appliedAt }, message };
}
