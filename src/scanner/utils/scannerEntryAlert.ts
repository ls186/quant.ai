import {randomUUID} from "node:crypto";
import type {Client} from "@libsql/client";
import {z} from "zod";
import {alignOrderPrice} from "../../utils/orderUtils";
import {ensurePositionCycleCandidateTable} from "./positionCycleCandidateSchema";

const positive = z.number().finite().positive();
export const scannerEntryConditionSchema = z.object({minPrice: positive, maxPrice: positive, invalidationPrice: positive}).strict();
const originSchema = z.object({
  symbol: z.string().regex(/^[A-Z0-9]+$/),
  side: z.enum(["long", "short"]),
  signal: z.object({signalId: z.string().min(1), sourceSignalHash: z.string().regex(/^[a-f0-9]{64}$/).optional(),
    grade: z.string().optional(), score: z.number().optional(),
    filters: z.array(z.unknown()).optional(), metadata: z.unknown().optional(), timestamp: z.string().optional()}).passthrough(),
  environment: z.string().min(1),
  candidateId: z.string().min(1).optional(),
  targetProfile: z.enum(["medium_term","long_term"]).optional(),
});
const alertSchema = z.object({id: z.string().uuid(), origin: originSchema, condition: scannerEntryConditionSchema,
  direction: z.enum(["up","down"]), trigger: positive, expiresAt: z.number().int().positive()});
export type ScannerEntryAlert = z.infer<typeof alertSchema>;
export type ScannerAlertOrigin = ScannerEntryAlert["origin"];
export type ScannerEntryReminderSnapshot = {key: string; snapshot: string};

export function buildScannerEntryAlert(origin: ScannerAlertOrigin, symbol: string, condition: ScannerEntryAlert["condition"],
  direction: ScannerEntryAlert["direction"], trigger: number, expiresAt: number) {
  if (origin.symbol !== symbol) throw new Error("等待入场提醒必须沿用原信号币种");
  if (Boolean(origin.candidateId) !== Boolean(origin.targetProfile)) throw new Error("等待入场提醒缺少原候选档案");
  if (condition.minPrice > condition.maxPrice ||
    (direction === "up" ? trigger > condition.maxPrice : trigger < condition.minPrice))
    throw new Error("提醒触发价与入场区间无交集");
  if (origin.side === "long" ? condition.invalidationPrice >= condition.minPrice : condition.invalidationPrice <= condition.maxPrice)
    throw new Error("失效价必须位于原方向的入场区间外");
  return alertSchema.parse({id: randomUUID(), origin, condition, direction, trigger, expiresAt});
}

export function readScannerEntryAlert(raw: unknown) {
  const parsed = alertSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

export function assessScannerEntryAlert(
  alert: ScannerEntryAlert,
  environment: string,
  price: number,
  now = Date.now(),
  options: { requireTrigger?: boolean } = {},
) {
  if (alert.origin.environment !== environment) return "environment_changed";
  if (now >= alert.expiresAt) return "expired";
  if (!Number.isFinite(price) || price <= 0) return "waiting";
  const {invalidationPrice, minPrice, maxPrice} = alert.condition;
  if (alert.origin.side === "long" ? price <= invalidationPrice : price >= invalidationPrice) return "invalidated";
  const requireTrigger = options.requireTrigger ?? true;
  const triggerSatisfied = !requireTrigger || (alert.direction === "up" ? price >= alert.trigger : price <= alert.trigger);
  return price >= minPrice && price <= maxPrice && triggerSatisfied
    ? "ready" : "waiting";
}

type Request = {symbol: string; side: string; positionCycleCandidateId?: string; riskProfile: string; timeHorizon: string};
export function scannerEntryOrderBlock(alert: ScannerEntryAlert, request: Request, environment: string, now = Date.now()) {
  const {origin} = alert;
  if (origin.environment !== environment || now >= alert.expiresAt) return "scanner_alert_expired";
  if (request.symbol !== origin.symbol || request.side !== origin.side || request.positionCycleCandidateId !== origin.candidateId ||
    (origin.targetProfile && (request.riskProfile !== origin.targetProfile || request.timeHorizon !== origin.targetProfile)))
    return "scanner_alert_order_mismatch";
  return null;
}

export async function consumeScannerEntryAlert(db: Pick<Client,"execute">, key: string, snapshot: string) {
  const result = await db.execute({sql: "DELETE FROM system_config WHERE key=? AND value=?", args: [key,snapshot]});
  return result.rowsAffected === 1;
}

export async function retireScannerEntryAlert(db: Client, key: string, snapshot: string, alert: ScannerEntryAlert,
  terminal: "expired" | "invalidated" | "environment_changed", now = Date.now()) {
  const {origin} = alert;
  if (key !== `alert:${origin.symbol}:${alert.direction}` || !origin.candidateId || !origin.targetProfile)
    return consumeScannerEntryAlert(db, key, snapshot);
  await ensurePositionCycleCandidateTable(db);
  const at = new Date(now).toISOString();
  const reason = {
    expired: "等待入场提醒已过期",
    invalidated: "价格触及原入场失效线",
    environment_changed: "原提醒的交易环境已变化",
  }[terminal];
  const tx = await db.transaction("write");
  try {
    const consumed = await consumeScannerEntryAlert(tx, key, snapshot);
    if (consumed) await tx.execute({
      sql: `UPDATE position_cycle_candidates SET status=?,updated_at=?,
        feedback_json=json_set(feedback_json,'$.reason',?,'$.reasonCode',?,
          '$.review.state','alert_terminated','$.review.alertEndedAt',?,'$.review.alertTerminal',?)
        WHERE id=? AND symbol=? AND side=? AND target_profile=? AND source_signal_id=?
          AND status='promoted_to_llm' AND coalesce(claim_token,'')='' AND linked_position_uid IS NULL
          AND json_extract(feedback_json,'$.review.state')='waiting_alert'
          AND json_extract(feedback_json,'$.review.scannerAlertId')=?`,
      args: [terminal === "expired" ? "expired" : "rejected", at, reason, `scanner_entry_alert_${terminal}`, at, terminal,
        origin.candidateId, origin.symbol, origin.side, origin.targetProfile, origin.signal.signalId, alert.id],
    });
    await tx.commit();
    return consumed;
  } finally { tx.close(); }
}

export async function clearStartupAlertTasks(db: Client, deleteAll: boolean, now = Date.now()) {
  const {rows} = await db.execute(
    "SELECT key, value FROM system_config WHERE key LIKE 'alert:%' OR key LIKE 'indicator_task:%' " +
    "OR key LIKE 'pos_breakout:%' OR key LIKE 'indicator_task_cooldown:%' OR key LIKE 'indicator_task_last_candle:%' " +
    "OR key LIKE 'pos_breakout_cooldown:%' OR key LIKE 'scanner_alert_limit:%' OR key LIKE 'scanner_alert_batch_created:%'",
  );
  let removed = 0, preservedEntries = 0;
  const auxiliary = ["indicator_task_cooldown:", "indicator_task_last_candle:", "pos_breakout_cooldown:",
    "scanner_alert_limit:", "scanner_alert_batch_created:"];
  for (const row of rows) {
    const key = String(row.key), snapshot = String(row.value);
    let payload: { expiresAt?: string; scannerEntry?: unknown } | null = null;
    try { payload = JSON.parse(snapshot); } catch { /* Clear malformed values only on a full cleanup. */ }
    const expiresAt = Date.parse(payload?.expiresAt ?? "");
    if (key.startsWith("alert:") && payload?.scannerEntry) {
      const reminder = readScannerEntryAlert(payload.scannerEntry);
      if (reminder && key === `alert:${reminder.origin.symbol}:${reminder.direction}`) {
        if (reminder.expiresAt <= now) {
          if (await retireScannerEntryAlert(db, key, snapshot, reminder, "expired", now)) removed++;
          continue;
        }
        if (expiresAt > now) {
          preservedEntries++;
          continue;
        }
      }
    }
    if ((deleteAll || (now > expiresAt && !auxiliary.some(prefix => key.startsWith(prefix))))
      && await consumeScannerEntryAlert(db, key, snapshot)) removed++;
  }
  return { removed, preservedEntries };
}

export async function readScannerAlertExecutionPrice(client: {
  getOrderBook(contract: string, limit?: number): Promise<{bids?: {p: string | number}[]; asks?: {p: string | number}[]}>;
}, alert: ScannerEntryAlert) {
  const book = await client.getOrderBook(`${alert.origin.symbol}_USDT`, 5);
  const bid = Number(book.bids?.[0]?.p), ask = Number(book.asks?.[0]?.p);
  return Number.isFinite(bid) && Number.isFinite(ask) && bid > 0 && ask >= bid
    ? alert.origin.side === "long" ? ask : bid : NaN;
}

export async function prepareScannerEntryRecheck(
  client: Parameters<typeof readScannerAlertExecutionPrice>[0], alert: ScannerEntryAlert,
  environment: () => string) {
  const price = await readScannerAlertExecutionPrice(client,alert).catch(() => NaN);
  if (assessScannerEntryAlert(alert,environment(),price) !== "ready") return null;
  const {origin} = alert;
  return {symbol:origin.symbol,details:`原扫描信号入场提醒 ${alert.id}`,signal:origin.signal,scannerEntryRecheck:alert,
    positionCycleCandidateId:origin.candidateId,positionCycleTargetProfile:origin.targetProfile};
}

/** Tighten the existing exchange price protection to the original adverse entry boundary. */
export function scannerAlertIocLimit(alert: ScannerEntryAlert, protectionPrice: number, reference: number, tick: number) {
  const long = alert.origin.side === "long";
  const {minPrice,maxPrice} = alert.condition;
  const bounded = long ? Math.min(protectionPrice,maxPrice) : Math.max(protectionPrice,minPrice);
  const price = alignOrderPrice(bounded,tick,long ? "down" : "up");
  return price >= minPrice && price <= maxPrice && (long ? price >= reference : price <= reference) ? price : null;
}
