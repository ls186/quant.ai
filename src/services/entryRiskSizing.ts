import type { Client } from "@libsql/client";

export const ENTRY_SIZING_KEY = "ENTRY_RISK_SIZING";
export const DEFAULT_ENTRY_SIZING = {
  enabled: false, riskPercent: 0.2, scannerMarginCapPercent: 10, costBps: 24,
};
export type EntrySizingConfig = typeof DEFAULT_ENTRY_SIZING;
export type SizingLimit = { reason: string; value: number };
export type SizingStep = { reason: string; beforeMargin: number; afterMargin: number; beforeLeverage: number; afterLeverage: number };
export type EntrySizing = {
  version: 1; equity: number; riskPercent: number; budgetUsdt: number; approvedRiskUsdt: number;
  entryPrice: number; stopPrice: number; side: "long" | "short"; costBps: number;
  targetMargin: number; margin: number; leverage: number; notional: number; estimatedLoss: number;
  steps: SizingStep[];
};

export function validateEntrySizingConfig(value: unknown): EntrySizingConfig {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("风险定仓配置必须为对象");
  const v = value as Record<string, unknown>;
  if (Object.keys(v).some(key => !Object.hasOwn(DEFAULT_ENTRY_SIZING,key))) throw new Error("未知风险定仓参数");
  const c = { ...DEFAULT_ENTRY_SIZING, ...v } as EntrySizingConfig;
  if (typeof c.enabled !== "boolean") throw new Error("enabled 必须为布尔值");
  for (const [key, min, max] of [["riskPercent", 0.01, 2], ["scannerMarginCapPercent", 0.1, 30], ["costBps", 1, 200]] as const) {
    if (typeof c[key] !== "number" || !Number.isFinite(c[key]) || c[key] < min || c[key] > max)
      throw new Error(`${key} 必须在 ${min}–${max} 范围内`);
  }
  return c;
}

export async function loadEntrySizingConfig(db?: Pick<Client, "execute">): Promise<EntrySizingConfig> {
  const {getRuntimeStringUncached}=await import("../utils/runtimeConfig");
  const raw = await getRuntimeStringUncached(ENTRY_SIZING_KEY, JSON.stringify(DEFAULT_ENTRY_SIZING), db);
  return validateEntrySizingConfig(JSON.parse(raw)); // Invalid saved budgets fail closed.
}

export async function saveEntrySizingConfig(db: Client, value: unknown) {
  const {invalidateRuntimeConfigCache}=await import("../utils/runtimeConfig");
  const config = validateEntrySizingConfig(value), now = new Date().toISOString();
  await db.batch([
    {sql: "INSERT INTO system_config(key,value,updated_at) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at",
      args: [`runtime:${ENTRY_SIZING_KEY}`, JSON.stringify(config), now]},
    {sql: "INSERT INTO system_config(key,value,updated_at) VALUES(?,?,?)", args: [`audit:entry-sizing-config:${crypto.randomUUID()}`, JSON.stringify(config), now]},
  ], "write");
  invalidateRuntimeConfigCache([ENTRY_SIZING_KEY]);
  return config;
}

/** Percentage points: 0.2 means 0.2%, not 20%. Amounts below are USDT margin, not notional. */
export function calculateEntrySizing(input: {
  equity: number; riskPercent: number; entryPrice: number; stopPrice: number; side: "long" | "short";
  leverage: number; costBps: number; marginCaps?: SizingLimit[]; riskCaps?: SizingLimit[];
}): EntrySizing {
  const { equity, riskPercent, entryPrice, stopPrice, side, leverage, costBps } = input;
  if (![equity, riskPercent, entryPrice, stopPrice, leverage].every(n => Number.isFinite(n) && n > 0) ||
    leverage < 1 || !Number.isFinite(costBps) || costBps < 0 || !["long", "short"].includes(side) ||
    (entryPrice - stopPrice) * (side === "long" ? 1 : -1) <= 0) throw new Error("风险定仓缺少有效净值、杠杆或方向正确的止损价");
  const lossRate = Math.abs(entryPrice - stopPrice) / entryPrice + costBps / 10000;
  const budgetUsdt = equity * riskPercent / 100;
  const targetMargin = budgetUsdt / (leverage * lossRate);
  const report: EntrySizing = { version: 1, equity, riskPercent, budgetUsdt, approvedRiskUsdt: budgetUsdt,
    entryPrice, stopPrice, side, costBps, targetMargin, margin: targetMargin, leverage,
    notional: targetMargin * leverage, estimatedLoss: budgetUsdt, steps: [] };
  for (const cap of input.riskCaps || []) {
    if (!Number.isFinite(cap.value) || cap.value < 0) throw new Error("风险上限不可核验");
    report.approvedRiskUsdt = Math.min(report.approvedRiskUsdt, cap.value);
    updateEntrySizing(report, Math.min(report.margin, cap.value / (leverage * lossRate)), leverage, cap.reason);
  }
  for (const cap of input.marginCaps || []) {
    if (!Number.isFinite(cap.value) || cap.value < 0) throw new Error("保证金上限不可核验");
    updateEntrySizing(report, Math.min(report.margin, cap.value), leverage, cap.reason);
  }
  return report;
}

export function updateEntrySizing(report: EntrySizing, margin: number, leverage: number, reason: string, entryPrice = report.entryPrice) {
  if (![margin, leverage, entryPrice].every(Number.isFinite) || margin < 0 || leverage < 1 || entryPrice <= 0)
    throw new Error("最终定仓数据无效");
  if (Math.abs(report.margin - margin) > 1e-9 || report.leverage !== leverage)
    report.steps.push({reason, beforeMargin: report.margin, afterMargin: margin, beforeLeverage: report.leverage, afterLeverage: leverage});
  report.margin = margin; report.leverage = leverage; report.entryPrice = entryPrice;
  report.notional = margin * leverage;
  report.estimatedLoss = report.notional * (Math.abs(entryPrice - report.stopPrice) / entryPrice + report.costBps / 10000);
}

export function sizingFillRisk(report: EntrySizing, baseQuantity: number, price: number) {
  if (report.version !== 1 || ![report.stopPrice,report.approvedRiskUsdt,baseQuantity, price].every(n => Number.isFinite(n) && n > 0) ||
    !["long","short"].includes(report.side) || !Number.isFinite(report.costBps) || report.costBps < 0 ||
    (price - report.stopPrice) * (report.side === "long" ? 1 : -1) <= 0) return "成交已越过预算止损价或数量无效";
  const loss = baseQuantity * (Math.abs(price - report.stopPrice) + price * report.costBps / 10000);
  return loss > report.approvedRiskUsdt + 1e-8 ? "成交超过百分比止损风险预算" : "";
}

export const ENTRY_SIZING_AUDIT_RETENTION = 200;
export type EntrySizingAudit = {
  id: string; symbol: string; route: "scanner" | "quant" | "midterm_4h"; execution: string;
  status: "planned" | "submitting" | "filled" | "blocked" | "uncertain";
  sizing: EntrySizing; advisoryMargin?: number; orderId?: string; positionUid?: string; message?: string; updatedAt?: string;
};
/** Existing audit store, no trading/position schema migration and no inference for historical orders. */
export async function writeEntrySizingAudit(db: Pick<Client, "execute">, audit: EntrySizingAudit) {
  const updatedAt = new Date().toISOString();
  await db.execute({sql: "INSERT INTO system_config(key,value,updated_at) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at",
    args: [`audit:entry-sizing:${audit.id}`, JSON.stringify({...audit, updatedAt}), updatedAt]});
  // Keep system_config bounded by retaining only the latest ENTRY_SIZING_AUDIT_RETENTION records.
  try {
    await db.execute({
      sql: `DELETE FROM system_config
        WHERE key LIKE 'audit:entry-sizing:%'
          AND key NOT IN (
            SELECT key FROM system_config
            WHERE key LIKE 'audit:entry-sizing:%'
            ORDER BY updated_at DESC, key DESC
            LIMIT ?
          )`,
      args: [ENTRY_SIZING_AUDIT_RETENTION],
    });
  } catch {
    // Best-effort rolling cleanup; never fail the audit write on minimal mock DBs.
  }
}

export async function recoverEntrySizingAudit(db: Pick<Client,"execute">, id: string | undefined, report: EntrySizing | undefined,
  fill: {quantity:number;price:number;leverage:number;orderId:string;positionUid:string;message?:string}) {
  if(!id || !report) return;
  const row=(await db.execute({sql:"SELECT value FROM system_config WHERE key=?",args:[`audit:entry-sizing:${id}`]})).rows[0];
  if(!row)throw new Error("恢复成交缺少原风险定仓审计");
  const audit=JSON.parse(String(row.value)) as EntrySizingAudit;
  const sizing=structuredClone(report);
  updateEntrySizing(sizing,fill.quantity*fill.price/fill.leverage,fill.leverage,"成交凭据恢复确认",fill.price);
  await writeEntrySizingAudit(db,{...audit,sizing,status:"filled",orderId:fill.orderId,positionUid:fill.positionUid,message:fill.message||"通过交易所成交凭据恢复确认"});
}
