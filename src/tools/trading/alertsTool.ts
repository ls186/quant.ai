/**
 * quant.ai - AI 加密货币自动交易系统
 */
import { createTool } from "@voltagent/core";
import { z } from "zod";
import { createClient } from "../../database/runtimeClient";
import { createLogger } from "../../utils/loggerUtils";
import { getChinaTimeISO, formatChinaTime } from "../../utils/timeUtils";
import { RISK_PARAMS } from "../../config/riskParams";
import { getOperationMode } from "../../system/operationMode";
import {getDecisionExecutionState} from "../../utils/decisionExecutionContext";
import {buildScannerEntryAlert, scannerEntryConditionSchema} from "../../scanner/utils/scannerEntryAlert";

const logger = createLogger({ name: "alerts-tool", level: "info" });
const dbClient = createClient({ url: process.env.DATABASE_URL || "file:./.voltagent/trading.db" });

// 中文注释：统一规范化符号（移除USDT/PERP等后缀，保留基础币种）
function normalizeSymbol(input: string): string {
  let s = String(input || "").trim().toUpperCase();
  s = s.replace(/[_-]?USDT$/i, "");
  s = s.replace(/USDT$/i, "");
  s = s.replace(/[-_]?PERP$/i, "");
  s = s.replace(/[^A-Z0-9]/g, "");
  return s;
}

// 价格预警重复写入的抑制参数（与交易循环保持一致）
const ALERT_REWRITE_DELTA_RATIO = () => Number.parseFloat(process.env.ALERT_REWRITE_DELTA_RATIO || "0.002");
const ALERT_REWRITE_COOLDOWN_MINUTES = () => Number.parseInt(process.env.ALERT_REWRITE_COOLDOWN_MINUTES || "10");

/**
 * 写入系统KV（system_config）
 */
async function setKV(key: string, value: any) {
  try {
    await dbClient.execute({
      sql: `INSERT INTO system_config (key, value, updated_at) VALUES (?, ?, ?)
        ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at
        WHERE CASE WHEN system_config.key LIKE 'alert:%' AND json_valid(system_config.value)
          THEN json_extract(system_config.value,'$.scannerEntry.id') IS NULL OR
            julianday(json_extract(system_config.value,'$.expiresAt'))<=julianday(excluded.updated_at) ELSE 1 END`,
      args: [key, JSON.stringify(value), getChinaTimeISO()],
    });
  } catch (e: any) {
    logger.warn(`写入KV失败: ${key} -> ${String(e)}`);
  }
}

/**
 * 删除系统KV
 */
async function delKV(key: string) {
  try {
    await dbClient.execute({ sql: `DELETE FROM system_config WHERE key = ?`, args: [key] });
  } catch (e: any) {
    logger.warn(`删除KV失败: ${key} -> ${String(e)}`);
  }
}

/**
 * 读取系统KV（包含最近一次更新的时间戳）
 */
async function getKVWithMeta(key: string): Promise<{ payload: any; updatedAt: string } | null> {
  try {
    const res = await dbClient.execute({
      sql: `SELECT value, updated_at FROM system_config WHERE key = ?`,
      args: [key],
    });
    if (res.rows.length > 0) {
      const valueStr = (res.rows[0] as any).value as string;
      let payload: any = null;
      try { payload = JSON.parse(valueStr); } catch { payload = valueStr; }
      return { payload, updatedAt: (res.rows[0] as any).updated_at as string };
    }
  } catch (e: any) {
    logger.warn(`读取KV失败: ${key} -> ${String(e)}`);
  }
  return null;
}

// 中文注释：读取扫描模式预警限流窗口（分钟），沿用旧TTL配置作为兼容默认值
async function getScannerAlertLimitWindowMinutes(): Promise<number> {
  try {
    const row = await getKVWithMeta("runtime:SCANNER_ALERT_BATCH_TTL_MINUTES");
    const val = Number.parseInt(String(row?.payload || 120));
    return Number.isFinite(val) ? val : 120;
  } catch { return 120; }
}

async function getRuntimeBool(key: string, fallback: boolean): Promise<boolean> {
  const row = await getKVWithMeta(`runtime:${key}`);
  if (!row) return fallback;
  const text = String(row.payload).trim().toLowerCase();
  return text !== "false" && text !== "0" && text !== "off";
}

async function getRuntimeInt(key: string, fallback: number): Promise<number> {
  const row = await getKVWithMeta(`runtime:${key}`);
  const val = Number.parseInt(String(row?.payload ?? fallback));
  return Number.isFinite(val) ? val : fallback;
}

async function getRuntimeString(key: string, fallback: string): Promise<string> {
  const row = await getKVWithMeta(`runtime:${key}`);
  const text = String(row?.payload ?? fallback).trim();
  return text || fallback;
}

type ScannerAlertKind = "price" | "indicator";

type ScannerAlertLimitEvent = {
  createdAt: number;
  type: ScannerAlertKind;
  direction?: "up" | "down";
};

type ScannerAlertLimitDecision = {
  allowed: boolean;
  reason?: string;
  events: ScannerAlertLimitEvent[];
};

function scannerAlertLimitKey(symbol: string): string {
  return `scanner_alert_limit:${symbol}`;
}

function buildScannerAlertScope(
  scope: string,
  type: ScannerAlertKind,
  direction?: "up" | "down",
): string {
  if (scope === "symbol") return "symbol";
  if (scope === "type") return type;
  return type === "price" ? `price:${direction || "none"}` : "indicator";
}

async function getScannerAlertLimitDecision(
  symbol: string,
  type: ScannerAlertKind,
  direction?: "up" | "down",
): Promise<ScannerAlertLimitDecision> {
  const enabled = await getRuntimeBool("SCANNER_ALERT_LIMIT_ENABLED", true);
  if (!enabled) return { allowed: true, events: [] };

  const windowMinutes = Math.max(1, await getScannerAlertLimitWindowMinutes());
  const maxPerScope = Math.max(
    1,
    await getRuntimeInt("SCANNER_ALERT_MAX_PER_SCOPE", 2),
  );
  const scope = await getRuntimeString(
    "SCANNER_ALERT_LIMIT_SCOPE",
    "type_direction",
  );
  const cutoff = Date.now() - windowMinutes * 60 * 1000;
  const key = scannerAlertLimitKey(symbol);
  const row = await getKVWithMeta(key);
  const rawEvents = Array.isArray(row?.payload?.events) ? row.payload.events : [];
  const events = rawEvents
    .map((e: any) => ({
      createdAt: Number(e?.createdAt || 0),
      type: e?.type === "indicator" ? "indicator" : "price",
      direction: e?.direction === "down" ? "down" : e?.direction === "up" ? "up" : undefined,
    }))
    .filter((e: ScannerAlertLimitEvent) => e.createdAt >= cutoff);

  const targetScope = buildScannerAlertScope(scope, type, direction);
  const matched = events.filter(
    (e: ScannerAlertLimitEvent) => buildScannerAlertScope(scope, e.type, e.direction) === targetScope,
  );
  if (matched.length >= maxPerScope) {
    return {
      allowed: false,
      events,
      reason: `扫描模式预警限流：${symbol} ${targetScope} 在 ${windowMinutes} 分钟内已创建 ${matched.length}/${maxPerScope} 次`,
    };
  }
  return { allowed: true, events };
}

async function recordScannerAlertLimitEvent(
  symbol: string,
  decision: ScannerAlertLimitDecision,
  type: ScannerAlertKind,
  direction?: "up" | "down",
): Promise<void> {
  const enabled = await getRuntimeBool("SCANNER_ALERT_LIMIT_ENABLED", true);
  if (!enabled) return;
  const windowMinutes = Math.max(1, await getScannerAlertLimitWindowMinutes());
  const cutoff = Date.now() - windowMinutes * 60 * 1000;
  const events = decision.events
    .filter((e) => e.createdAt >= cutoff)
    .concat({ createdAt: Date.now(), type, direction });
  await setKV(scannerAlertLimitKey(symbol), { events });
}

/**
 * 创建价格预警任务（按方向独立键）
 */
export const createPriceAlertTaskTool = createTool({
  name: "createPriceAlertTask",
  description: "创建价格预警任务（命中后触发一次交易决策）",
  parameters: z.object({
    alerts: z.array(z.object({
      symbol: z.string()
        .transform((s) => normalizeSymbol(s))
        .refine((sym) => /^[A-Z0-9]{2,20}$/.test(sym), { message: 'symbol格式不合法' }),
      price: z.number().positive(),
      direction: z.enum(["up", "down"]),
      timeframe: z.string().default("5m"),
      expires_minutes: z.number().int().positive().prefault(() => parseInt(process.env.ALERT_DEFAULT_EXPIRES_MINUTES || "60")),
      wait_for_entry: scannerEntryConditionSchema.optional().describe("仅用于保留原扫描方向的等待入场。填写可成交价区间 minPrice/maxPrice 和原方向失效价 invalidationPrice。普通观察提醒省略。"),
    })),
    source: z.enum(["agent", "auto"]).default("agent"),
  }),
  execute: async ({ alerts, source }) => {
    const mode = await getOperationMode();
    const state = getDecisionExecutionState();
    const taskIds: string[] = [];
    const skipped: string[] = [];
    let created = 0;
    for (const a of alerts) {
      let limitDecision: ScannerAlertLimitDecision | null = null;
      if (mode === "market_scanner") {
        limitDecision = await getScannerAlertLimitDecision(a.symbol, "price", a.direction);
        if (!limitDecision.allowed) {
          const reason = limitDecision.reason || `扫描模式预警限流，跳过写入: ${a.symbol} ${a.direction}`;
          logger.info(reason);
          skipped.push(reason);
          continue;
        }
      }

      let expiresAt = new Date(Date.now() + a.expires_minutes * 60 * 1000).toISOString();
      const key = `alert:${a.symbol}:${a.direction}`;
      const context = state?.scannerAlertOrigin;
      let scannerEntry;
      let effectiveSource = source;
      if (a.wait_for_entry) {
        // LLM calls sometimes pass source:"auto" during an initial scanner review; authorization is bound to the
        // live scannerAlertOrigin context rather than the caller's optional source label.
        if (!context || mode !== "market_scanner" || state?.scannerEntryRecheck ||
          state?.deferredScannerAlertId || state?.openedPosition)
          return {success:false, created, taskIds, message:"仅首次扫描复核可设置一条等待原信号入场的提醒"};
        effectiveSource = "agent";
        if (context.candidateId) {
          const candidate = (await dbClient.execute({sql:`SELECT expires_at FROM position_cycle_candidates
            WHERE id=? AND source_signal_id=? AND side=? AND symbol=? AND target_profile=? AND status='promoted_to_llm'
              AND json_extract(feedback_json,'$.review.state')='running'`,
            args:[context.candidateId,context.signal.signalId,context.side,context.symbol,context.targetProfile ?? null]})).rows[0];
          const candidateExpiry = Date.parse(String(candidate?.expires_at ?? ""));
          if (!(candidateExpiry > Date.now())) return {success:false, created, taskIds, message:"原扫描候选已失效或身份不一致"};
          expiresAt = new Date(Math.min(Date.parse(expiresAt),candidateExpiry)).toISOString();
        }
        try { scannerEntry = buildScannerEntryAlert(context, a.symbol, a.wait_for_entry, a.direction, a.price, Date.parse(expiresAt)); }
        catch (error) { return {success:false, created, taskIds, message:String(error)}; }
      }
      const payload = { price: a.price, direction: a.direction, timeframe: a.timeframe, expiresAt, source: effectiveSource,
        ...(scannerEntry ? {scannerEntry} : context || state?.scannerEntryRecheck || state?.scannerAlertReadOnly ? {scannerObservation:true} : {}) };

      // 去重与冷却抑制：避免在预警未过期且价位变化很小时重复写入
      let shouldWrite = true;
      let advancingScannerEntryId: string | null = null;
      const existing = await getKVWithMeta(key);
      if (existing && existing.payload) {
        const cur = existing.payload;
        const notExpired = cur.expiresAt ? (Date.now() <= new Date(cur.expiresAt).getTime()) : true;
        if (notExpired && cur.scannerEntry) {
          const curPrice = Number(cur.price);
          const curSide = cur.scannerEntry?.origin?.side;
          const curSignalId = cur.scannerEntry?.origin?.signal?.signalId;
          const nextSide = scannerEntry?.origin?.side;
          const nextSignalId = scannerEntry?.origin?.signal?.signalId;
          const trendAdvanced =
            Boolean(scannerEntry && cur.scannerEntry?.id && curSide && curSide === nextSide &&
              curSignalId && nextSignalId && curSignalId !== nextSignalId &&
              cur.direction === a.direction && Number.isFinite(curPrice) && curPrice > 0) &&
            ((a.direction === "down" && nextSide === "long" && a.price >= curPrice * 1.005) ||
              (a.direction === "up" && nextSide === "short" && a.price <= curPrice * 0.995));
          if (trendAdvanced) {
            advancingScannerEntryId = String(cur.scannerEntry.id);
          } else {
            skipped.push(
              `已存在未过期的原信号等待入场预警 ${key} @ ${cur.price}（至 ${formatChinaTime(cur.expiresAt)}），禁止覆盖，无需重试`,
            );
            continue;
          }
        }
        const priceClose = (Number.isFinite(cur.price) && Number.isFinite(a.price))
          ? (Math.abs(cur.price - a.price) / Math.max(1, Math.abs(a.price))) <= ALERT_REWRITE_DELTA_RATIO()
          : false;
        // 冷却时间内不重写（以系统配置表的 updated_at 为准）
        let withinCooldown = false;
        try {
          const updatedTs = new Date(existing.updatedAt).getTime();
          withinCooldown = (Date.now() - updatedTs) < ALERT_REWRITE_COOLDOWN_MINUTES() * 60 * 1000;
        } catch {}
        if (!scannerEntry && notExpired && priceClose && withinCooldown) {
          shouldWrite = false;
        }
      }

      if (shouldWrite) {
        if (scannerEntry) {
          const result = advancingScannerEntryId
            ? await dbClient.execute({
                sql: `INSERT INTO system_config(key,value,updated_at) VALUES(?,?,?)
                  ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at
                  WHERE json_extract(system_config.value,'$.scannerEntry.id')=? OR
                    json_extract(system_config.value,'$.scannerEntry.id') IS NULL OR
                    julianday(json_extract(system_config.value,'$.expiresAt'))<=julianday(excluded.updated_at)`,
                args: [key, JSON.stringify(payload), getChinaTimeISO(), advancingScannerEntryId],
              })
            : await dbClient.execute({
                sql: `INSERT INTO system_config(key,value,updated_at) VALUES(?,?,?)
                  ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at
                  WHERE json_extract(system_config.value,'$.scannerEntry.id') IS NULL OR
                    julianday(json_extract(system_config.value,'$.expiresAt'))<=julianday(excluded.updated_at)`,
                args: [key, JSON.stringify(payload), getChinaTimeISO()],
              });
          if (!result.rowsAffected) {
            skipped.push(`预警 ${key} 已有未过期的原信号等待入场任务，未覆盖，无需重试`);
            continue;
          }
          if (state) state.deferredScannerAlertId = scannerEntry.id;
        } else await setKV(key, payload);
        if (mode === "market_scanner" && limitDecision) {
          await recordScannerAlertLimitEvent(a.symbol, limitDecision, "price", a.direction);
        }
        created++;
        logger.warn(`【预警任务】${a.symbol} ${a.direction} @ ${a.price} (${a.timeframe}) 有效至 ${formatChinaTime(expiresAt)}`);
      } else {
        const msg = `跳过重复预警(${a.symbol} ${a.direction})：价位变化小于 ${(ALERT_REWRITE_DELTA_RATIO() * 100).toFixed(2)}%，且处于${ALERT_REWRITE_COOLDOWN_MINUTES()}分钟写入冷却内`;
        logger.info(msg);
        skipped.push(msg);
      }
      taskIds.push(key);
    }
    return {
      success: true,
      created,
      taskIds,
      ...(skipped.length ? { skipped, message: skipped.join("；") } : {}),
    };
  }
});

/**
 * 创建指标预警任务（命中规则触发一次交易决策）
 */
export const createIndicatorAlertTaskTool = createTool({
  name: "createIndicatorAlertTask",
  description: "创建指标预警任务（MACD/RSI/成交量/ATR）",
  parameters: z.object({
    symbol: z.string()
      .transform((s) => normalizeSymbol(s))
      .refine((sym) => /^[A-Z0-9]{2,20}$/.test(sym), { message: 'symbol格式不合法' }),
    rules: z.array(z.object({
      type: z.enum(["macd_cross", "rsi", "volume_spike", "atr_breakout"]),
      params: z.record(z.string(), z.any()),
    })),
    timeframe: z.string().default("3m"),
    expires_minutes: z.number().int().positive().prefault(() => parseInt(process.env.INDICATOR_DEFAULT_EXPIRES_MINUTES || "120")),
    source: z.enum(["agent", "auto"]).default("agent"),
    logic: z.enum(["and", "or"]).prefault(() => (process.env.INDICATOR_DEFAULT_LOGIC || "and") as "and" | "or"),
    require_count: z.number().int().min(1).max(10).prefault(() => parseInt(process.env.INDICATOR_REQUIRE_COUNT || "2")),
    cooldown_seconds: z.number().int().min(0).prefault(() => parseInt(process.env.INDICATOR_COOLDOWN_SECONDS || process.env.SIGNAL_COOLDOWN_SECONDS || "180")),
    min_candles_cooldown: z.number().int().min(0).prefault(() => parseInt(process.env.INDICATOR_MIN_CANDLES_COOLDOWN || "1")),
  }),
  execute: async ({ symbol, rules, timeframe, expires_minutes, source, logic, require_count, cooldown_seconds, min_candles_cooldown }) => {
    const mode = await getOperationMode();
    let limitDecision: ScannerAlertLimitDecision | null = null;
    if (mode === "market_scanner") {
      limitDecision = await getScannerAlertLimitDecision(symbol, "indicator");
      if (!limitDecision.allowed) {
        logger.info(limitDecision.reason || `扫描模式预警限流，跳过指标预警写入: ${symbol}`);
        return { success: true, taskId: null } as any;
      }
    }
    const expiresAt = new Date(Date.now() + expires_minutes * 60 * 1000).toISOString();
    const key = `indicator_task:${symbol}`;
    const payload = { rules, timeframe, expiresAt, source, logic, require_count, cooldown_seconds, min_candles_cooldown };
    await setKV(key, payload);
    if (mode === "market_scanner" && limitDecision) {
      await recordScannerAlertLimitEvent(symbol, limitDecision, "indicator");
    }
    logger.warn(`【指标任务】${symbol} (${timeframe}) 规则数=${rules.length} 组合逻辑=${logic}/阈值=${require_count} 冷却=${cooldown_seconds}s 有效至 ${formatChinaTime(expiresAt)}`);
    return { success: true, taskId: key };
  }
});

/** 取消价格预警任务 */
export const cancelPriceAlertTaskTool = createTool({
  name: "cancelPriceAlertTask",
  description: "取消价格预警任务",
  parameters: z.object({
    symbol: z.string()
      .transform((s) => normalizeSymbol(s))
      .refine((sym) => /^[A-Z0-9]{2,20}$/.test(sym), { message: 'symbol格式不合法' }),
    direction: z.enum(["up", "down"]) }),
  execute: async ({ symbol, direction }) => {
    const key = `alert:${symbol}:${direction}`;
    await delKV(key);
    return { success: true, deleted: key };
  }
});

/** 取消指标预警任务 */
export const cancelIndicatorAlertTaskTool = createTool({
  name: "cancelIndicatorAlertTask",
  description: "取消指标预警任务",
  parameters: z.object({
    symbol: z.string()
      .transform((s) => normalizeSymbol(s))
      .refine((sym) => /^[A-Z0-9]{2,20}$/.test(sym), { message: 'symbol格式不合法' })
  }),
  execute: async ({ symbol }) => {
    const key = `indicator_task:${symbol}`;
    await delKV(key);
    return { success: true, deleted: key };
  }
});
