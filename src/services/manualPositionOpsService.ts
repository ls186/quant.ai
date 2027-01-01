import { assertConditionalRiskClear, ConditionalRiskError } from "./conditionalRisk";
import { fetchCryptoRiskAccount, readCryptoRiskAccount, CryptoRiskReadError } from "./cryptoRiskReads";
import {linkManualReceipt} from "../api/manualReceipts";
import { OrderNotSubmittedError } from "./orderSubmissionError";
import { parseFilledOrder } from "../utils/orderUtils";
import { isMultiQuantPosition } from "../quant/executionContext";
import { assertEntryAuthorized } from "./instrumentEntryGuard";
import type { Client } from "@libsql/client";
import { createClient } from "../database/runtimeClient";
import { createExchangeClient, type IExchangeClient } from "./exchangeClient";
import { ensureNativeProtection } from "./nativeProtection";
import {
  assertCryptoCrossEngineRiskBudget,
  submitManagedCryptoOrder,
} from "./cryptoOrderGateway";
import { createHash } from "node:crypto";
import { prepareQuantOrder, submitQuantOrder, updateQuantOrder, pendingQuantOrders } from "../quant/orderJournal";
import { confirmQuantOrder } from "../quant/orderConfirmation";
import { freezePositionPoolSnapshot, poolPositions } from "../quant/positionPoolProof";
import { settlePositionAddition, finalizePositionAddition } from "../quant/positionAddition";
import { acquireAdmission } from "../portfolio/admission";
import { initQuantStorage } from "../quant/storage";
import { nativeProtectionPrefix } from "./nativeProtectionJournal";
import { syncNativeTakeProfitForContract } from "./nativeTakeProfit";
import { inspectAndApplyAccountSafety, latchAccountHalt, readEntryEvidence, assertAccountRiskIncreaseAllowed, effectiveAccountSafetyMode, getAccountHalt } from "./accountSafety";
import { tryAcquireTradeExecution } from "../utils/tradeExecutionLock";
import { exchangeOrderSymbol } from "../utils/exchangeIdentifier";
import {
  cancelRestingOrderByAdmin,
  getActiveLlmRestingOrders,
  modifyRestingOrderByAdmin,
  placeLlmRestingLimitOrder,
} from "./restingLimitOrderService";
import { closePositionTool, preTradeRiskCheck } from "../tools/trading/tradeExecution";
import { tradeExitContext } from "../quant/exitContext";
import { writeTightenedSoftStopNote } from "../quant/softStop";
import { nativeProtectionView } from "./nativeProtectionView";
import { protectiveStopMatches } from "./protectiveStopDetails";
import { quantEnvironment } from "../quant/environment";
import {
  tryAcquireSymbolActionLock,
  releaseSymbolActionLock,
  clearMonitoringCache,
} from "../utils/monitoring";
import {
  buildPositionProfileActionKey,
  getPositionMaxHoldingHours,
  normalizePositionRiskProfile,
  resolvePositionProfile,
} from "../utils/positionProfiles";
import {
  addOrderQuantities,
  alignOrderPrice,
  floorOrderQuantity,
  meetsMinimumNotional,
  readContractQuantityRules,
} from "../utils/orderUtils";
import { RISK_PARAMS } from "../config/riskParams";
import { getRuntimeString } from "../utils/runtimeConfig";
import { createLogger } from "../utils/loggerUtils";
import { getChinaTimeISO } from "../utils/timeUtils";

const logger = createLogger({ name: "manual-position-ops", level: "info" });
const defaultDb = createClient({ url: process.env.DATABASE_URL || "file:./.voltagent/trading.db" });

// 15 秒幂等去重表，防前端连点/网络重试造成重复加仓或减仓
const idempotencyCache = new Map<string, { ts: number; result: any }>();
const IDEMPOTENCY_TTL_MS = 15_000;

function readIdempotency<T>(key?: string): T | null {
  const k = String(key || "").trim();
  if (!k) return null;
  const now = Date.now();
  for (const [ck, entry] of idempotencyCache.entries()) {
    if (now - entry.ts > IDEMPOTENCY_TTL_MS) idempotencyCache.delete(ck);
  }
  const hit = idempotencyCache.get(k);
  return hit ? (hit.result as T) : null;
}

function writeIdempotency(key: string | undefined, result: any): void {
  const k = String(key || "").trim();
  if (!k) return;
  idempotencyCache.set(k, { ts: Date.now(), result });
}

function normalizeSymbol(raw: string): string {
  return String(raw || "").trim().toUpperCase().replace(/[_-]?USDT$/i, "");
}

export function parseIntentNoteObject(raw: unknown): Record<string, any> {
  if (!raw) return {};
  if (typeof raw === "object" && !Array.isArray(raw)) return { ...(raw as Record<string, any>) };
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
    } catch {
      return { rawSummary: raw };
    }
  }
  return {};
}

export interface ManualTimeoutResolution {
  disableAutoTimeout: boolean;
  effectiveExpiresAtMs: number | null;
  effectiveMaxHoldingHours: number;
  hasManualOverride: boolean;
  pauseAutoManage: boolean;
}

/**
 * 统一解析单笔仓位的人工超时覆盖与托管开关，供 stopLossMonitor / tradingLoop / midTermTrendEngine / API 共享。
 * 默认保持后台自动管理（pauseAutoManage = false）。
 */
export function resolveManualTimeoutOverride(
  rawIntentNote: unknown,
  defaultMaxHoldingHours: number,
  openedAtMs: number,
): ManualTimeoutResolution {
  const note = parseIntentNoteObject(rawIntentNote);
  const to = note.manualTimeoutOverride && typeof note.manualTimeoutOverride === "object"
    ? note.manualTimeoutOverride
    : null;
  const mp = note.manualProtection && typeof note.manualProtection === "object"
    ? note.manualProtection
    : null;
  const pauseAutoManage = Boolean(to?.pauseAutoManage === true || mp?.pauseAutoManage === true);

  if (to?.disableAutoTimeout === true) {
    return {
      disableAutoTimeout: true,
      effectiveExpiresAtMs: null,
      effectiveMaxHoldingHours: Infinity,
      hasManualOverride: true,
      pauseAutoManage,
    };
  }
  const manualExp = Number(to?.expiresAtMs);
  if (Number.isFinite(manualExp) && manualExp > 0) {
    const hrs = openedAtMs > 0
      ? Math.max(0.05, (manualExp - openedAtMs) / 3_600_000)
      : defaultMaxHoldingHours;
    return {
      disableAutoTimeout: false,
      effectiveExpiresAtMs: manualExp,
      effectiveMaxHoldingHours: hrs,
      hasManualOverride: true,
      pauseAutoManage,
    };
  }
  const fallbackExp =
    openedAtMs > 0 && Number.isFinite(defaultMaxHoldingHours) && defaultMaxHoldingHours > 0
      ? openedAtMs + defaultMaxHoldingHours * 3_600_000
      : null;
  return {
    disableAutoTimeout: false,
    effectiveExpiresAtMs: fallbackExp,
    effectiveMaxHoldingHours: defaultMaxHoldingHours,
    hasManualOverride: false,
    pauseAutoManage,
  };
}

/**
 * 严格判定交易所挂单是否为原生保护止损单（禁止作为普通挂单手工一键撤销）
 */
export function isProtectiveExchangeOrder(order: any): boolean {
  if (!order || typeof order !== "object") return false;
  const type = String(order.type || order.order_type || order.orderType || order.origType || "").toUpperCase();
  if (
    type.includes("TAKE_PROFIT") ||
    type.includes("STOP_MARKET") ||
    type.includes("STOP_LOSS") ||
    type === "STOP" ||
    type.includes("TRAILING_STOP")
  ) {
    return true;
  }
  if (order.closePosition === true || String(order.closePosition).toLowerCase() === "true") {
    return true;
  }
  return false;
}

async function loadCryptoPositionRow(db: Client, positionUid: string): Promise<any | null> {
  const res = await db.execute({
    sql: "SELECT * FROM positions WHERE position_uid = ? AND ABS(CAST(quantity AS REAL)) > 0 LIMIT 1",
    args: [positionUid],
  });
  return res.rows[0] || null;
}

async function resolveMarketAndTick(
  client: IExchangeClient,
  contract: string,
  fallbackPrice: number,
): Promise<{ markPrice: number; bid: number; ask: number; tickSize: number; info: any }> {
  let markPrice = fallbackPrice;
  let bid = fallbackPrice;
  let ask = fallbackPrice;
  try {
    const ticker: any = await client.getFuturesTicker(contract);
    const live = Number(ticker?.markPrice ?? ticker?.mark_price ?? ticker?.last ?? ticker?.close ?? 0);
    if (Number.isFinite(live) && live > 0) markPrice = live;
    const b = Number(ticker?.bid ?? ticker?.bestBid ?? live);
    const a = Number(ticker?.ask ?? ticker?.bestAsk ?? live);
    if (Number.isFinite(b) && b > 0) bid = b;
    if (Number.isFinite(a) && a > 0) ask = a;
  } catch {}
  let info: any = null;
  let tickSize = 0;
  try {
    info = await client.getContractInfo(contract);
    tickSize = Number(info?.priceTick ?? info?.tickSize ?? info?.price_tick ?? 0);
  } catch {}
  return { markPrice, bid, ask, tickSize, info };
}

/**
 * 1. 修改加密仓位止盈/止损线，分别报告本地保存与交易所止损核验结果。
 */
export async function updateCryptoPositionProtection(
  params: {
    positionUid: string;
    stopLoss?: number;
    takeProfit?: number | null;
    moveToBreakeven?: boolean;
    pauseAutoManage?: boolean;
    confirmHighRisk?: boolean;
    idempotencyKey?: string;
  },
  deps: { db?: Client; client?: IExchangeClient } = {},
) {
  const cached = readIdempotency<any>(params.idempotencyKey);
  if (cached) return cached;

  const db = deps.db ?? defaultDb;
  const row = await loadCryptoPositionRow(db, params.positionUid);
  if (!row) return { success: false, message: "未找到对应的在持加密仓位" };

  const symbol = normalizeSymbol(String(row.symbol || ""));
  const side: "long" | "short" = String(row.side || "").toLowerCase() === "short" ? "short" : "long";
  const contract = `${symbol}_USDT`;
  const entryPrice = Number(row.entry_price || 0);
  const qty = Math.abs(Number(row.quantity || 0));
  const curStop = Number(row.stop_loss || 0) > 0 ? Number(row.stop_loss) : null;
  const curTp = Number(row.profit_target || 0) > 0 ? Number(row.profit_target) : null;

  const client = deps.client ?? createExchangeClient();
  const { markPrice, tickSize } = await resolveMarketAndTick(client, contract, Number(row.current_price || entryPrice));
  if (!(markPrice > 0)) return { success: false, message: `无法获取 ${symbol} 实时行情价` };

  // 计算目标止损价（严禁清空止损）
  let rawStop: number;
  if (params.moveToBreakeven) {
    const feeBuf = entryPrice * 0.0012;
    rawStop = side === "long" ? entryPrice + feeBuf : entryPrice - feeBuf;
  } else if (params.stopLoss !== undefined) {
    rawStop = Number(params.stopLoss);
  } else if (curStop !== null) {
    rawStop = curStop;
  } else {
    return { success: false, message: "必须指定有效的止损价格，禁止无止损裸奔" };
  }
  if (!Number.isFinite(rawStop) || rawStop <= 0) {
    return { success: false, message: "止损价格无效，必须为正数（禁止清空止损）" };
  }
  const alignedStop = tickSize > 0
    ? alignOrderPrice(rawStop, tickSize, side === "long" ? "down" : "up")
    : Number(rawStop.toFixed(6));

  // 严格校验止损位于当前价的保护侧（留 0.05% 安全缓冲防止立刻市价触发）
  if (side === "long" && alignedStop >= markPrice * 0.9995) {
    return { success: false, message: `做多止损价 (${alignedStop}) 必须低于当前价 (${markPrice.toFixed(4)})` };
  }
  if (side === "short" && alignedStop <= markPrice * 1.0005) {
    return { success: false, message: `做空止损价 (${alignedStop}) 必须高于当前价 (${markPrice.toFixed(4)})` };
  }

  // 计算目标止盈价（允许 null 清空止盈改为追踪）
  let alignedTp: number | null = curTp;
  if (params.takeProfit === null || params.takeProfit === 0) {
    alignedTp = null;
  } else if (params.takeProfit !== undefined) {
    const rawTp = Number(params.takeProfit);
    if (!Number.isFinite(rawTp) || rawTp <= 0) {
      return { success: false, message: "止盈价格无效" };
    }
    alignedTp = tickSize > 0
      ? alignOrderPrice(rawTp, tickSize, side === "long" ? "up" : "down")
      : Number(rawTp.toFixed(6));
    if (side === "long" && alignedTp <= markPrice * 1.0005) {
      return { success: false, message: `做多止盈价 (${alignedTp}) 必须高于当前价 (${markPrice.toFixed(4)})` };
    }
    if (side === "short" && alignedTp >= markPrice * 0.9995) {
      return { success: false, message: `做空止盈价 (${alignedTp}) 必须低于当前价 (${markPrice.toFixed(4)})` };
    }
  }

  // 高危检测：放宽止损（比原止损离入场更远，扩大最大亏损）
  const isWideningStop =
    curStop !== null &&
    (side === "long" ? alignedStop < curStop - (tickSize || 1e-8) : alignedStop > curStop + (tickSize || 1e-8));
  const oldRiskUsdt = curStop !== null ? Math.abs(entryPrice - curStop) * qty : 0;
  const newRiskUsdt = Math.abs(entryPrice - alignedStop) * qty;
  const riskDeltaUsdt = Number((newRiskUsdt - oldRiskUsdt).toFixed(2));
  if (isWideningStop && !params.confirmHighRisk) {
    return {
      success: false,
      requiresHighRiskConfirm: true,
      riskType: "widen_stop_loss",
      riskDeltaUsdt,
      newRiskUsdt: Number(newRiskUsdt.toFixed(2)),
      alignedStop,
      alignedTp,
      message: `放宽止损（${curStop} → ${alignedStop}）将把预计最大止损风险扩大 ${riskDeltaUsdt >= 0 ? "+" : ""}$${riskDeltaUsdt.toFixed(2)}（新风险 $${newRiskUsdt.toFixed(2)}），请在高危确认弹窗中确认后提交。`,
    };
  }

  const actionKey = buildPositionProfileActionKey({
    symbol,
    side,
    riskProfile: normalizePositionRiskProfile(row.risk_profile || "medium_term"),
    positionUid: params.positionUid,
  });
  const execRelease = tryAcquireTradeExecution(symbol, false);
  if (!execRelease) return { success: false, message: `${symbol} 当前有并发风控/交易操作进行中，请稍后重试` };
  const lock = tryAcquireSymbolActionLock(actionKey, "manual-update-protection");
  if (!lock) {
    execRelease();
    return { success: false, message: `${symbol} 当前有并发风控/交易操作进行中，请稍后重试` };
  }

  try {
    const note = parseIntentNoteObject(row.intent_note);
    const nowIso = new Date().toISOString();
    const existingPause = Boolean(
      note.manualProtection?.pauseAutoManage === true || note.manualTimeoutOverride?.pauseAutoManage === true,
    );
    const pauseAutoManage =
      typeof params.pauseAutoManage === "boolean" ? params.pauseAutoManage : existingPause;

    // 针对不支持原子改价的交易所（Binance / Gate.io），当用户手动收紧止损或一键保本且交易所已有活跃全仓原生止损时，
    // 采用「软硬分层」：保留交易所原灾备硬止损避免触发非原子改价熔断，同时写入本地高频 softStop 立即生效。
    const supportsAtomicAmend = typeof client.amendProtectiveStop === "function";
    const stopTol = Math.max(tickSize * 0.49, alignedStop * Number.EPSILON * 4);
    let activeNativeStop: { id: string; triggerPrice: number } | null = null;
    if (!supportsAtomicAmend && typeof client.getProtectiveStop === "function") {
      try {
        const npKey = `${nativeProtectionPrefix}${contract}:${side}`;
        const npRow = await db.execute({ sql: "SELECT value FROM system_config WHERE key=?", args: [npKey] }).catch(() => ({ rows: [] as any[] }));
        const npState = nativeProtectionView(npKey, npRow.rows[0]?.value, quantEnvironment().id);
        if (npState) {
          let readFailed = false;
          const actual = await client.getProtectiveStop(contract, npState.id).catch(() => {
            readFailed = true;
            return null;
          });
          if (
            actual &&
            actual.active &&
            actual.id === npState.id &&
            Number.isFinite(Number(actual.triggerPrice)) &&
            Number(actual.triggerPrice) > 0 &&
            protectiveStopMatches(actual, { contract, side, price: Number(actual.triggerPrice) })
          ) {
            activeNativeStop = { id: actual.id, triggerPrice: Number(actual.triggerPrice) };
          } else if (readFailed && Number.isFinite(Number(npState.price)) && Number(npState.price) > 0) {
            // 瞬时查询失败时保守按已追踪原生止损价走软硬分层，绝不贸然覆写硬止损引发非原子改价熔断
            activeNativeStop = { id: npState.id, triggerPrice: Number(npState.price) };
          }
        }
      } catch {}
    }
    const isTighteningAgainstNative =
      activeNativeStop !== null &&
      (side === "long"
        ? alignedStop > activeNativeStop.triggerPrice + stopTol
        : alignedStop < activeNativeStop.triggerPrice - stopTol);
    const useLayeredSoftStop = !supportsAtomicAmend && activeNativeStop !== null && isTighteningAgainstNative;
    const persistedHardStop = useLayeredSoftStop ? activeNativeStop!.triggerPrice : alignedStop;

    const nextNote: Record<string, any> = {
      ...note,
      ...(note.externalManual || String(row.source || "").trim().toLowerCase() === "exchange_manual"
        ? {
            externalManual: {
              ...(note.externalManual && typeof note.externalManual === "object" ? note.externalManual : {}),
              observeOnly: false,
              takenOverAt: note.externalManual?.takenOverAt || nowIso,
              updatedAt: nowIso,
            },
          }
        : {}),
      manualProtection: {
        ...(note.manualProtection || {}),
        stopLoss: persistedHardStop,
        ...(useLayeredSoftStop ? { softStopLoss: alignedStop } : {}),
        takeProfit: alignedTp,
        pauseAutoManage,
        source: "dashboard_manual",
        updatedAt: nowIso,
      },
      ...(note.manualTimeoutOverride && typeof note.manualTimeoutOverride === "object"
        ? {
            manualTimeoutOverride: {
              ...note.manualTimeoutOverride,
              pauseAutoManage,
              updatedAt: nowIso,
            },
          }
        : {}),
    };
    // 若属于 4H 仓位且人工移至保本，同步标记 breakevenMoved，仍保持后台单向收紧追踪
    if (nextNote.midTermTrend4h && typeof nextNote.midTermTrend4h === "object") {
      if (params.moveToBreakeven) nextNote.midTermTrend4h.breakevenMoved = true;
      if (isWideningStop) nextNote.midTermTrend4h.manualWidenedAt = nowIso;
    }

    const finalNoteStr = useLayeredSoftStop
      ? writeTightenedSoftStopNote(
          JSON.stringify(nextNote),
          side,
          alignedStop,
          params.moveToBreakeven ? "dashboard_manual_breakeven" : "dashboard_manual_tighten",
        )
      : JSON.stringify(nextNote);

    const updated = await db.execute({
      sql: "UPDATE positions SET stop_loss = ?, profit_target = ?, breakeven_reanchor_flag = ?, intent_note = ? WHERE position_uid = ? AND ABS(CAST(quantity AS REAL)) > 0",
      args: [
        persistedHardStop,
        alignedTp,
        params.moveToBreakeven ? 0 : Number(row.breakeven_reanchor_flag || 0),
        finalNoteStr,
        params.positionUid,
      ],
    });

    if (updated.rowsAffected !== 1) return { success: false, nativeSynced: false, message: "仓位已变化，保护线未更新" };
    // Prioritize the stop. Skip automatic TP reverse sync so a cleared TP cannot be resurrected.
    let nativeSynced = false;
    let nativeStopOrderId: string | null = null;
    let exchangeStopPrice: number | null = null;
    let nativeWarning: string | undefined;
    try {
      await ensureNativeProtection(db, client, { stopOnly: true });
    } catch (err: any) {
      nativeWarning = String(err?.message || err);
      logger.warn(`人工改止损后原生保护同步警告 (${symbol}): ${nativeWarning}`);
    }
    try {
      const npKey = `${nativeProtectionPrefix}${contract}:${side}`;
      const npRow = await db.execute({ sql: "SELECT value FROM system_config WHERE key=?", args: [npKey] }).catch(() => ({ rows: [] as any[] }));
      const npState = nativeProtectionView(npKey, npRow.rows[0]?.value, quantEnvironment().id);
      const actual = npState && await client.getProtectiveStop?.(contract, npState.id);
      if (actual && actual.id === npState?.id && protectiveStopMatches(actual, { contract, side, price: Number(actual.triggerPrice) })) {
        nativeStopOrderId = actual.id;
        exchangeStopPrice = actual.triggerPrice;
      }
      const expectedNativeStop = persistedHardStop;
      const tol = Math.max(tickSize * 0.49, expectedNativeStop * Number.EPSILON * 4);
      if (exchangeStopPrice === null) {
        nativeSynced = false;
        nativeWarning ??= `未能确认交易所已生效原生止损单（目标价 ${expectedNativeStop}），请立即核查`;
      } else if (Math.abs(exchangeStopPrice - expectedNativeStop) > tol) {
        nativeSynced = false;
        nativeWarning = `交易所实际止损价 (${exchangeStopPrice}) 与目标止损价 (${expectedNativeStop}) 不一致，请立即核查`;
      } else {
        nativeSynced = true;
      }
    } catch (err: any) {
      nativeWarning = String(err?.message || err);
      logger.warn(`人工改止损后原生保护同步警告 (${symbol}): ${nativeWarning}`);
    }
    const tpSync = await syncNativeTakeProfitForContract(db, client, {
      contract,
      side,
      takeProfitPrice: alignedTp,
    });
    const nativeTpSynced = tpSync.synced;
    const nativeTpOrderId = tpSync.orderId;
    const exchangeTpPrice = tpSync.triggerPrice;
    const nativeTpWarning = tpSync.warning;
    clearMonitoringCache(contract);

    const tpDesc = alignedTp
      ? ` · 止盈 ${alignedTp}${nativeTpSynced && nativeTpOrderId ? ` (交易所#${nativeTpOrderId})` : nativeTpWarning ? ` (交易所止盈警告: ${nativeTpWarning})` : ""}`
      : ` · 已清空止盈${nativeTpSynced ? " (已同步撤交易所止盈单)" : ""}`;
    const result = {
      success: nativeSynced,
      localSaved: true,
      layeredSoftStop: useLayeredSoftStop,
      positionUid: params.positionUid,
      symbol,
      side,
      stopLoss: alignedStop,
      ...(useLayeredSoftStop ? { nativeStopPrice: persistedHardStop, softStopPrice: alignedStop } : {}),
      takeProfit: alignedTp,
      pauseAutoManage,
      nativeSynced,
      nativeStopOrderId,
      exchangeStopPrice,
      nativeTpSynced,
      nativeTpOrderId,
      exchangeTpPrice,
      ...(nativeWarning ? { nativeWarning } : {}),
      ...(nativeTpWarning ? { nativeTpWarning } : {}),
      message: nativeSynced
        ? useLayeredSoftStop
          ? `已更新 ${symbol} 软硬分层保护线（交易所保留原原生止损 ${persistedHardStop}${nativeStopOrderId ? ` #${nativeStopOrderId}` : ""}，本地高频软止损已收紧至 ${alignedStop}${tpDesc}）`
          : `已更新 ${symbol} 保护线（止损 ${alignedStop}${nativeStopOrderId ? ` #${nativeStopOrderId}` : ""}${tpDesc}）`
        : `已更新 ${symbol} 本地保护线（止损 ${alignedStop}${tpDesc}），但交易所原生止损同步警告：${nativeWarning}`,
    };
    writeIdempotency(params.idempotencyKey, result);
    return result;
  } finally {
    releaseSymbolActionLock(lock);
    execRelease();
  }
}

/**
 * 2. 加密仓位分批减仓 / 限价止盈平仓
 */
export async function reduceCryptoPosition(
  params: {
    positionUid: string;
    percentage?: number;
    quantity?: number;
    executionType?: "market" | "limit";
    limitPrice?: number;
    idempotencyKey?: string;
  },
  deps: { db?: Client; client?: IExchangeClient } = {},
) {
  const reduceKey=params.idempotencyKey && JSON.stringify(["reduce",quantEnvironment().id,params.positionUid,params.idempotencyKey]);
  const cached = readIdempotency<any>(reduceKey);
  if (cached) return cached;

  const db = deps.db ?? defaultDb;
  const row = await loadCryptoPositionRow(db, params.positionUid);
  if (!row) return { success: false, message: "未找到对应的在持加密仓位" };

  const symbol = normalizeSymbol(String(row.symbol || ""));
  const side: "long" | "short" = String(row.side || "").toLowerCase() === "short" ? "short" : "long";
  const contract = `${symbol}_USDT`;
  const totalQty = Math.abs(Number(row.quantity || 0));
  if (!(totalQty > 0)) return { success: false, message: "当前持仓数量为 0" };

  let pct = Number(params.percentage);
  if (Number.isFinite(Number(params.quantity)) && Number(params.quantity) > 0) {
    pct = Math.min(100, Math.max(1, (Number(params.quantity) / totalQty) * 100));
  }
  if (!Number.isFinite(pct) || pct <= 0) return { success: false, message: "请提供有效的减仓比例 (1–100%) 或数量" };
  pct = Math.min(100, Math.max(1, Number(pct.toFixed(2))));

  const execType = params.executionType === "limit" ? "limit" : "market";
  if (execType === "market") {
    const res: any = await tradeExitContext.run(
      {
        source: "dashboard_manual_reduce",
        reason: pct >= 99.5 ? "manual_full_close" : `manual_partial_reduce_${pct}pct`,
        metadata: { positionUid: params.positionUid, percentage: pct },
      },
      () => closePositionTool.execute!({ symbol, side, positionUid: params.positionUid, percentage: pct, force: false }),
    );
    const out = {
      success: Boolean(res?.success),
      state:res?.state || (res?.success ? "filled" : res?.reasonCode==="close_unfilled"?"unfilled":"rejected"),
      intentId:res?.quantOrderIntentId,
      executionType: "market",
      symbol,
      side,
      percentage: pct,
      data: res,
      message: res?.message || (res?.success ? `已提交 ${symbol} ${pct}% 减仓请求` : "减仓失败"),
    };
    if (out.success || out.state==="reconciling") writeIdempotency(reduceKey, out);
    return out;
  }

  // 限价 Post-Only (GTX) reduceOnly 平仓挂单
  const rawLimit = Number(params.limitPrice);
  if (!Number.isFinite(rawLimit) || rawLimit <= 0) {
    return { success: false, message: "限价平仓必须填写有效的目标限价" };
  }
  const client = deps.client ?? createExchangeClient();
  const { markPrice, tickSize, info } = await resolveMarketAndTick(client, contract, Number(row.current_price || row.entry_price));
  const alignedLimit = tickSize > 0
    ? alignOrderPrice(rawLimit, tickSize, side === "long" ? "up" : "down")
    : Number(rawLimit.toFixed(6));
  if (side === "long" && alignedLimit <= markPrice) {
    return { success: false, message: `做多限价止盈 (${alignedLimit}) 必须高于当前价 (${markPrice.toFixed(4)})` };
  }
  if (side === "short" && alignedLimit >= markPrice) {
    return { success: false, message: `做空限价止盈 (${alignedLimit}) 必须低于当前价 (${markPrice.toFixed(4)})` };
  }

  const rules = readContractQuantityRules(info || {}, "limit");
  const targetQty = Number.isFinite(Number(params.quantity)) && Number(params.quantity) > 0
    ? Math.min(totalQty, Number(params.quantity))
    : totalQty * (pct / 100);
  const qty = pct >= 99.5 ? totalQty : floorOrderQuantity(targetQty, rules.step, rules.max);
  if (!(qty > 0) || qty < rules.min) {
    return { success: false, message: `减仓数量 (${qty}) 低于合约最小下单量 (${rules.min})` };
  }
  const minNotional = Math.max(5, Number((info as any)?.minNotional ?? (info as any)?.min_notional ?? 5) || 5);
  if (!meetsMinimumNotional(qty * (rules.multiplier || 1), alignedLimit, minNotional)) {
    return { success: false, message: `限价平仓名义金额低于交易所最低要求 ($${minNotional})` };
  }

  const actionKey = buildPositionProfileActionKey({
    symbol,
    side,
    riskProfile: normalizePositionRiskProfile(row.risk_profile || "medium_term"),
    positionUid: params.positionUid,
  });
  const execRelease = tryAcquireTradeExecution(symbol, false);
  if (!execRelease) return { success: false, message: `${symbol} 当前有并发操作进行中，请稍后重试` };
  const lock = tryAcquireSymbolActionLock(actionKey, "manual-limit-reduce");
  if (!lock) {
    execRelease();
    return { success: false, message: `${symbol} 当前有并发操作进行中，请稍后重试` };
  }
  try {
    const signedSize = side === "long" ? -qty : qty;
    const clientOrderId="r"+createHash("sha256").update(reduceKey || crypto.randomUUID()).digest("hex").slice(0,24);
    let receipt;
    try {
      await linkManualReceipt(clientOrderId,{contract,clientOrderId,executionType:"limit"});
      const placed=await client.placeOrder({contract,size:signedSize,price:alignedLimit,tif:"gtx",reduceOnly:true,clientOrderId});
      receipt=await verifyManualOrder(client,contract,String(placed?.id || ""),clientOrderId);
    } catch(error){
      if(error instanceof OrderNotSubmittedError) return {success:false,state:"rejected",message:error.message};
      receipt=await verifyManualOrder(client,contract,"",clientOrderId);
    }
    const result={...receipt,executionType:"limit",clientOrderId,contract,symbol,side,quantity:qty,limitPrice:alignedLimit};
    writeIdempotency(reduceKey,result);
    return result;
  } finally {
    releaseSymbolActionLock(lock);
    execRelease();
  }
}

/**
 * 3a. 加密仓位主动加仓实时推演（新均价、预估强平价、新总风险、浮亏加仓预警）
 */
export async function previewCryptoPositionAdd(
  params: {
    positionUid: string;
    marginUsdt?: number;
    addPercent?: number;
    executionType?: "market" | "limit";
    limitPrice?: number;
  },
  deps: { db?: Client; client?: IExchangeClient } = {},
) {
  const db = deps.db ?? defaultDb;
  const row = await loadCryptoPositionRow(db, params.positionUid);
  if (!row) return { success: false, message: "未找到对应的在持加密仓位" };

  const symbol = normalizeSymbol(String(row.symbol || ""));
  const side: "long" | "short" = String(row.side || "").toLowerCase() === "short" ? "short" : "long";
  const contract = `${symbol}_USDT`;
  const curQty = Math.abs(Number(row.quantity || 0));
  const curEntry = Number(row.entry_price || 0);
  const leverage = Math.max(1, Number(row.leverage || 1));
  const curStop = Number(row.stop_loss || 0) > 0 ? Number(row.stop_loss) : null;

  const client = deps.client ?? createExchangeClient();
  const { markPrice, tickSize, info } = await resolveMarketAndTick(client, contract, Number(row.current_price || curEntry));
  const execType = params.executionType === "limit" ? "limit" : "market";
  const refPrice = execType === "limit" && Number(params.limitPrice) > 0
    ? (tickSize > 0 ? alignOrderPrice(Number(params.limitPrice), tickSize, side === "long" ? "down" : "up") : Number(params.limitPrice))
    : markPrice;
  if (!(refPrice > 0)) return { success: false, message: "无法获取有效的加仓参考价格" };

  const rules = readContractQuantityRules(info || {}, execType);
  const multiplier = rules.multiplier > 0 ? rules.multiplier : 1;
  const curMargin = (curQty * curEntry * multiplier) / leverage;

  let requestedQty = 0;
  if (Number.isFinite(Number(params.marginUsdt)) && Number(params.marginUsdt) > 0) {
    requestedQty = (Number(params.marginUsdt) * leverage) / (refPrice * multiplier);
  } else if (Number.isFinite(Number(params.addPercent)) && Number(params.addPercent) > 0) {
    requestedQty = curQty * (Number(params.addPercent) / 100);
  } else {
    return { success: false, message: "请输入有效的追加保证金 (USDT) 或加仓比例" };
  }

  const addQty = floorOrderQuantity(requestedQty, rules.step, rules.max);
  if (!(addQty > 0) || addQty < rules.min) {
    return { success: false, message: `加仓数量 (${addQty}) 低于合约最小下单量 (${rules.min})` };
  }
  const minNotional = Math.max(5, Number((info as any)?.minNotional ?? (info as any)?.min_notional ?? 5) || 5);
  if (!meetsMinimumNotional(addQty * multiplier, refPrice, minNotional)) {
    return { success: false, message: `加仓名义金额低于交易所最低要求 ($${minNotional})` };
  }

  const addNotional = addQty * refPrice * multiplier;
  const addMargin = addNotional / leverage;
  const mergedQty = addOrderQuantities([curQty, addQty]);
  const mergedEntry = mergedQty > 0 ? (curQty * curEntry + addQty * refPrice) / mergedQty : curEntry;
  const dir = side === "long" ? 1 : -1;
  const curUnrealizedPnl = (markPrice - curEntry) * curQty * multiplier * dir;
  const isLosingAdd = curUnrealizedPnl < -0.01;
  // 简化强平价预估（保守 0.9 / leverage 保证金缓冲）
  const estLiqPrice = side === "long"
    ? Math.max(0, mergedEntry * (1 - 0.9 / leverage))
    : mergedEntry * (1 + 0.9 / leverage);
  const estRiskUsdt = curStop !== null ? Math.abs(mergedEntry - curStop) * mergedQty * multiplier : 0;

  let availableBalance = 0;
  let equity = 0;
  try {
    const snapshot = await readEntryEvidence(db, () => readCryptoRiskAccount(() => client.getFuturesAccount()));
    await inspectAndApplyAccountSafety(db, snapshot.account);
    ({ available: availableBalance, equity } = snapshot);
  } catch (error) {
    if (error instanceof CryptoRiskReadError) return { success: false, allowed: false, reasonCode: error.reasonCode, message: error.message };
    throw error;
  }

  const configuredSafety = await getRuntimeString("OPERATION_SAFETY_MODE", process.env.OPERATION_SAFETY_MODE || "normal");
  const halt = await getAccountHalt(db);
  const safetyMode = effectiveAccountSafetyMode(configuredSafety, halt);
  const warnings: string[] = [];
  let blockedReason: string | null = null;
  if (isMultiQuantPosition(row.intent_note) || String(row.opened_strategy||"").startsWith("multi_quant:"))
    blockedReason = execType === "market"
      ? "15m 量化仓位采用固定预算，不支持手动市价加仓"
      : "15m 量化仓位采用固定预算，不支持手动限价加仓";
  else if (halt) blockedReason = "账户处于熔断保护状态，禁止加仓";
  else if (safetyMode !== "normal") blockedReason = `当前安全模式 (${safetyMode}) 禁止开新仓与加仓`;
  else if (addMargin > availableBalance * 0.95) blockedReason = `可用余额不足（需 $${addMargin.toFixed(2)}，可用 $${availableBalance.toFixed(2)}）`;

  if (isLosingAdd) warnings.push(`当前仓位浮亏 $${curUnrealizedPnl.toFixed(2)}，浮亏加仓将放大单边回撤风险`);
  if (curStop !== null && equity > 0 && (estRiskUsdt / equity) * 100 > 3) {
    warnings.push(`加仓后按当前止损 (${curStop}) 计算的单笔风险为 $${estRiskUsdt.toFixed(2)}（占权益 ${((estRiskUsdt / equity) * 100).toFixed(2)}%）`);
  }

  return {
    success: true,
    allowed: !blockedReason,
    blockedReason,
    requiresHighRiskConfirm: isLosingAdd || warnings.length > 0,
    isLosingAdd,
    warnings,
    preview: {
      symbol,
      side,
      leverage,
      executionType: execType,
      refPrice: Number(refPrice.toFixed(6)),
      markPrice: Number(markPrice.toFixed(6)),
      currentQty: curQty,
      addQty,
      mergedQty,
      currentEntry: Number(curEntry.toFixed(6)),
      mergedEntry: Number(mergedEntry.toFixed(6)),
      currentMargin: Number(curMargin.toFixed(2)),
      addMargin: Number(addMargin.toFixed(2)),
      requestedMargin: requestedQty * refPrice * multiplier / leverage,
      exactMargin: addMargin,
      mergedMargin: Number((curMargin + addMargin).toFixed(2)),
      stopLoss: curStop,
      estimatedRiskUsdt: Number(estRiskUsdt.toFixed(2)),
      estimatedRiskPct: equity > 0 ? Number(((estRiskUsdt / equity) * 100).toFixed(2)) : 0,
      estimatedLiqPrice: Number(estLiqPrice.toFixed(6)),
      currentUnrealizedPnl: Number(curUnrealizedPnl.toFixed(2)),
      availableBalance: Number(availableBalance.toFixed(2)),
    },
  };
}

/**
 * 3b. 执行加密仓位主动加仓（支持市价立即加仓 & GTX 限价加仓；成交后原子更新均价并同步放大原生止损）
 */
export async function executeCryptoPositionAdd(
  params: {
    positionUid: string;
    marginUsdt?: number;
    addPercent?: number;
    executionType?: "market" | "limit";
    limitPrice?: number;
    ttlMinutes?: number;
    confirmHighRisk?: boolean;
    idempotencyKey?: string;
  },
  deps: { db?: Client; client?: IExchangeClient } = {},
) {
  const db = deps.db ?? defaultDb;
  const client = deps.client ?? createExchangeClient();
  const key = params.idempotencyKey?.trim();
  const manualRequestKey = key && createHash("sha256").update(JSON.stringify([quantEnvironment().id, params.positionUid, key])).digest("hex");
  const pending = (intentId:string) => ({success:false,accepted:true,state:"reconciling",intentId,
    message:"加仓待核验，请勿重复提交"});
  if (params.executionType === "limit") {
    const cached = readIdempotency<any>(key);
    if (cached) return cached;
  } else if (manualRequestKey) {
    await initQuantStorage(db);
    const prior = (await db.execute({sql:`SELECT client_order_id,status,order_id,symbol FROM quant_order_intents
      WHERE environment=? AND action='open' AND json_extract(context_json,'$.positionAddition.manualRequestKey')=? LIMIT 1`,
      args:[quantEnvironment().id,manualRequestKey]})).rows[0];
    if (prior) {
      if (prior.status==="unfilled" || prior.status==="aborted") return {success:false,state:prior.status,message:"原加仓请求未成交"};
      if (prior.status==="completed") {
        const trade=(await db.execute({sql:"SELECT quantity,price FROM trades WHERE order_id=? AND symbol=? AND position_uid=? AND type='open' AND status='filled'",
          args:[prior.order_id,prior.symbol,params.positionUid]})).rows[0];
        if (trade) return {success:true,state:"filled",orderId:prior.order_id,addedQty:trade.quantity,fillPrice:trade.price,message:"原加仓请求已成交"};
      }
      return pending(String(prior.client_order_id));
    }
  }
  const prev = await previewCryptoPositionAdd(params, { db, client });
  if (!prev.success || !prev.preview) return prev;
  if (!prev.allowed) return { success: false, message: prev.blockedReason || "当前风控状态禁止加仓" };
  if (prev.requiresHighRiskConfirm && !params.confirmHighRisk) {
    return {
      success: false,
      requiresHighRiskConfirm: true,
      riskType: prev.isLosingAdd ? "losing_add_position" : "high_risk_add_position",
      warnings: prev.warnings,
      preview: prev.preview,
      message: prev.warnings.join("；") || "高危加仓操作需要弹窗确认",
    };
  }

  const row = await loadCryptoPositionRow(db, params.positionUid);
  if (!row) return { success: false, message: "加仓目标仓位已不存在" };
  const p = prev.preview;
  const contract = `${p.symbol}_USDT`;
  const profile = resolvePositionProfile({ riskProfile: row.risk_profile, timeHorizon: row.time_horizon });

  // Keep the user budget separate from the rounded display amount.
  const riskCheck = await preTradeRiskCheck({
    symbol: p.symbol,
    side: p.side,
    leverage: p.leverage,
    amountUsdt: p.executionType==="market" ? p.requestedMargin : p.addMargin,
    client,
    checkAllowedSymbol: true,
    riskProfile: profile.riskProfile,
    timeHorizon: profile.timeHorizon,
    intentNote: "dashboard_manual_add",
    allowManualExistingPositionAdd: true,
  });
  if (!riskCheck.allowed) {
    return { success: false, reasonCode: riskCheck.reasonCode, message: `加仓风控拦截：${riskCheck.message}` };
  }

  // 限价 GTX 加仓：复用 restingLimitOrderService 挂单闭环
  if (p.executionType === "limit") {
    if (!p.stopLoss) return { success: false, message: "当前仓位缺少有效止损价，无法提交限价加仓挂单" };
    const placed = await placeLlmRestingLimitOrder(
      {
        symbol: p.symbol,
        side: p.side,
        limitPrice: p.refPrice,
        stopLoss: p.stopLoss,
        takeProfit: Number(row.profit_target) > 0 ? Number(row.profit_target) : undefined,
        leverage: p.leverage,
        amountUsdt: p.addMargin,
        ttlMinutes: Math.max(10, Math.min(24 * 60, Math.round(Number(params.ttlMinutes) || 240))),
        riskProfile: profile.riskProfile === "long_term" ? "long_term" : "medium_term",
        timeHorizon: profile.timeHorizon === "long_term" ? "long_term" : "medium_term",
        intentNote: JSON.stringify({
          addToPositionUid: params.positionUid,
          summary: "dashboard_manual_limit_add",
        }),
        bypassFeatureGate: true,
        allowExistingPositionAdd: true,
        maxTtlMinutesOverride: 24 * 60,
        maxDistancePctOverride: 10,
      },
      { db, client },
    );
    const out = {
      state:placed.state, clientOrderId:placed.clientOrderId, success: placed.success,
      executionType: "limit",
      orderId: placed.orderId || placed.clientOrderId,
      preview: p,
      message: placed.message,
    };
    if (out.success) writeIdempotency(params.idempotencyKey, out);
    return out;
  }

  // 市价立即加仓（带符号互斥锁 + 真实成交确认 + 原子加权均价落库 + 立即同步放大原生止损）
  const actionKey = buildPositionProfileActionKey({
    symbol: p.symbol,
    side: p.side,
    riskProfile: profile.riskProfile,
    positionUid: params.positionUid,
  });
  const execRelease = tryAcquireTradeExecution(p.symbol, true);
  if (!execRelease) return { success: false, message: `${p.symbol} 当前有并发交易执行中，请稍后重试` };
  const lock = tryAcquireSymbolActionLock(actionKey, "manual-market-add");
  if (!lock) {
    execRelease();
    return { success: false, message: `${p.symbol} 当前有并发交易执行中，请稍后重试` };
  }

  let intentId: string | undefined;
  let admission: Awaited<ReturnType<typeof acquireAdmission>> | undefined;
  try {
    admission = await acquireAdmission(db,"manual");
    const verify = async () => {
      await admission!.check();
      const account = await assertAccountRiskIncreaseAllowed(db, () => fetchCryptoRiskAccount(client), p.exactMargin);
      await assertEntryAuthorized(p.symbol);
      return account;
    };
    const accountSnapshot = await verify();
    const pool = await freezePositionPoolSnapshot(db,client,await poolPositions(db,p.symbol,p.side));
    await assertConditionalRiskClear(db, client);
    const member=pool.members.find(m=>m.positionUid===params.positionUid);
    if (!member || member.quantity!==p.currentQty || member.leverage!==p.leverage)
      return {success:false,message:"仓位已变化，请重新预览"};
    const maxMargin = Math.min(p.requestedMargin,riskCheck.adjusted.amountUsdt,riskCheck.context.availableBalance);
    if (!(maxMargin>0) || p.exactMargin>maxMargin+1e-8 || p.leverage>riskCheck.adjusted.leverage)
      return {success:false,message:"加仓超过风控允许的保证金或杠杆"};
    const crossBudget = await assertCryptoCrossEngineRiskBudget({
      db,
      client,
      symbol: p.symbol,
      side: p.side,
      accountSnapshot,
      requiredMarginUsdt: p.exactMargin,
      notionalUsdt: p.exactMargin * p.leverage,
      channel: "manual_add",
    });
    if (!crossBudget.allowed) {
      return { success: false, reasonCode: crossBudget.reasonCode, message: crossBudget.message || "跨引擎账户总风险预算不足，拦截加仓" };
    }
    const managed = await submitManagedCryptoOrder({
      db,
      client,
      symbol: p.symbol,
      action: "open",
      execution: pool.environment.network,
      environmentId: pool.environment.id,
      request: { contract, size: p.side === "long" ? p.addQty : -p.addQty, price: 0, expectedLeverage: p.leverage },
      context: {
        position: row,
        positionAddition: {
          version: 1,
          pool,
          expiresAt: Date.now() + 60000,
          maxMargin,
          persistLayer: true,
          reason: "dashboard_manual_add",
          manualRequestKey,
        },
      },
      onPrepared: (id) => { intentId = id; },
      admission,
      beforeTransport: async () => { await verify(); await admission!.check(); },
    });
    const orderId = managed.orderId;
    if (managed.unfilled) {
      return {success:false,state:"unfilled",orderId,message:"加仓订单已终结，零成交"};
    }
    const intent=(await pendingQuantOrders(db,p.symbol)).find(r=>r.client_order_id===managed.intentId)!;
    const fill=await settlePositionAddition(db,client,intent,orderId,managed.filledSize);
    const nativeSynced=await finalizePositionAddition(db,client,intent,fill);
    clearMonitoringCache(contract);
    const partial=fill.quantity+1e-10<p.addQty;
    return {success:true,executionType:"market",state:partial?"partially_filled":"filled",orderId,
      symbol:p.symbol,side:p.side,addedQty:fill.quantity,fillPrice:fill.price,fee:fill.fee,
      mergedQty:fill.followingFullExit?undefined:fill.nextQuantity,mergedEntry:fill.nextEntry,nativeSynced,
      message:`${partial?"部分成交":"已加仓"} ${p.symbol} ${fill.quantity} @ ${fill.price}${nativeSynced?"":"（请检查原生止损）"}`};
  } catch (error) {
    if (error instanceof CryptoRiskReadError || error instanceof ConditionalRiskError) return { success: false, reasonCode: error.reasonCode, message: error.message };
    if (!intentId) throw error;
    const intent=(await pendingQuantOrders(db,p.symbol)).find(r=>r.client_order_id===intentId);
    if (!intent) throw error;
    await latchAccountHalt(db,`unknown_add_order:${p.symbol}:${intentId}`);
    return pending(intentId);
  } finally {
    await admission?.release().catch(()=>{});
    releaseSymbolActionLock(lock);
    execRelease();
  }
}

/**
 * 4. 调整加密仓位平仓过期时间与托管开关
 */
export async function updateCryptoPositionTimeout(
  params: {
    positionUid: string;
    deltaHours?: number;
    expiresAtMs?: number | null;
    disableAutoTimeout?: boolean;
    pauseAutoManage?: boolean;
    confirmHighRisk?: boolean;
  },
  deps: { db?: Client } = {},
) {
  const db = deps.db ?? defaultDb;
  const row = await loadCryptoPositionRow(db, params.positionUid);
  if (!row) return { success: false, message: "未找到对应的在持加密仓位" };

  const riskProfile = normalizePositionRiskProfile(row.risk_profile || "medium_term");
  const defaultHours = getPositionMaxHoldingHours(riskProfile, RISK_PARAMS.MAX_HOLDING_HOURS);
  const openedAtMs = row.opened_at ? Date.parse(String(row.opened_at)) : Date.now();
  const current = resolveManualTimeoutOverride(row.intent_note, defaultHours, openedAtMs);
  const nowMs = Date.now();

  if (params.disableAutoTimeout === true && !current.disableAutoTimeout && !params.confirmHighRisk) {
    return {
      success: false,
      requiresHighRiskConfirm: true,
      riskType: "disable_auto_timeout",
      message: "解除自动超时平仓后，仓位将不再按时间上限自动离场（仅依赖止损/止盈），请在高危确认弹窗中确认。",
    };
  }

  let nextExpiresAtMs: number | null = current.effectiveExpiresAtMs;
  let disableAutoTimeout = current.disableAutoTimeout;
  if (params.disableAutoTimeout === true) {
    disableAutoTimeout = true;
    nextExpiresAtMs = null;
  } else if (params.expiresAtMs !== undefined && params.expiresAtMs !== null) {
    const targetMs = Number(params.expiresAtMs);
    if (!Number.isFinite(targetMs) || targetMs <= nowMs + 5 * 60_000) {
      return { success: false, message: "新的到期时间必须晚于当前时间至少 5 分钟" };
    }
    disableAutoTimeout = false;
    nextExpiresAtMs = Math.round(targetMs);
  } else if (Number.isFinite(Number(params.deltaHours)) && Number(params.deltaHours) !== 0) {
    const baseMs = current.effectiveExpiresAtMs && current.effectiveExpiresAtMs > nowMs
      ? current.effectiveExpiresAtMs
      : nowMs;
    const candidate = baseMs + Number(params.deltaHours) * 3_600_000;
    if (candidate <= nowMs + 5 * 60_000) {
      return { success: false, message: "调整后的到期时间不能早于当前时间 5 分钟内" };
    }
    disableAutoTimeout = false;
    nextExpiresAtMs = Math.round(candidate);
  } else if (params.disableAutoTimeout === false && current.disableAutoTimeout) {
    disableAutoTimeout = false;
    nextExpiresAtMs = Math.max(nowMs + 24 * 3_600_000, openedAtMs + defaultHours * 3_600_000);
  }

  const pauseAutoManage = params.pauseAutoManage !== undefined ? Boolean(params.pauseAutoManage) : current.pauseAutoManage;
  const symbol = normalizeSymbol(String(row.symbol || ""));
  const execRelease = tryAcquireTradeExecution(symbol, false);
  if (!execRelease) {
    return { success: false, message: `${symbol} 正在执行其他交易操作，请稍后再调整托管设置` };
  }
  try {
    const freshRow = (await loadCryptoPositionRow(db, params.positionUid)) || row;
    const note = parseIntentNoteObject(freshRow.intent_note);
    const nowIso = new Date(nowMs).toISOString();
    note.manualTimeoutOverride = {
      expiresAtMs: nextExpiresAtMs,
      disableAutoTimeout,
      pauseAutoManage,
      updatedAt: nowIso,
    };
    if (note.manualProtection && typeof note.manualProtection === "object") {
      note.manualProtection.pauseAutoManage = pauseAutoManage;
    }

    await db.execute({
      sql: "UPDATE positions SET intent_note = ? WHERE position_uid = ? AND ABS(CAST(quantity AS REAL)) > 0",
      args: [JSON.stringify(note), params.positionUid],
    });

    return {
      success: true,
      positionUid: params.positionUid,
      symbol,
      disableAutoTimeout,
      expiresAtMs: nextExpiresAtMs,
      pauseAutoManage,
      message: disableAutoTimeout
        ? `已解除 ${symbol} 自动超时限制（仍保留原生止损保护）`
        : nextExpiresAtMs
          ? `已更新 ${symbol} 平仓过期时间至 ${new Date(nextExpiresAtMs).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai", hour12: false })}`
          : `已更新 ${symbol} 持仓托管设置`,
    };
  } finally {
    execRelease();
  }
}

/**
 * 5. 单仓一键核验/补挂原生止损
 */
export async function verifyCryptoPositionProtection(
  positionUid: string,
  deps: { db?: Client; client?: IExchangeClient } = {},
) {
  const db = deps.db ?? defaultDb;
  const row = await loadCryptoPositionRow(db, positionUid);
  if (!row) return { success: false, message: "未找到对应的在持加密仓位" };

  const client = deps.client ?? createExchangeClient();
  const symbol = normalizeSymbol(String(row.symbol || ""));
  const side: "long" | "short" = String(row.side || "").toLowerCase() === "short" ? "short" : "long";
  const contract = `${symbol}_USDT`;
  await ensureNativeProtection(db, client);

  const after = await loadCryptoPositionRow(db, positionUid);
  const localTp = Number(after?.profit_target ?? row.profit_target ?? 0) > 0 ? Number(after?.profit_target ?? row.profit_target) : null;
  const tpSync = await syncNativeTakeProfitForContract(db, client, {
    contract,
    side,
    takeProfitPrice: localTp,
  });

  const npKey = `${nativeProtectionPrefix}${contract}:${side}`;
  const npRow = await db.execute({ sql: "SELECT value FROM system_config WHERE key=?", args: [npKey] }).catch(() => ({ rows: [] as any[] }));
  const npState = nativeProtectionView(npKey, npRow.rows[0]?.value, quantEnvironment().id);
  const nativeStopOrderId = npState?.id ? String(npState.id) : null;
  const exchangeStopPrice = npState?.price ?? null;

  return {
    success: true,
    positionUid,
    symbol,
    stopLoss: Number(after?.stop_loss || row.stop_loss || 0) || null,
    takeProfit: localTp,
    nativeStopOrderId,
    exchangeStopPrice,
    slOrderId: nativeStopOrderId,
    nativeTpSynced: tpSync.synced,
    nativeTpOrderId: tpSync.orderId,
    exchangeTpPrice: tpSync.triggerPrice,
    checkedAt: new Date().toISOString(),
    message: `已完成 ${symbol} 交易所原生止损${nativeStopOrderId ? ` (#${nativeStopOrderId} @ ${exchangeStopPrice ?? "--"})` : ""} 与原生止盈${tpSync.orderId ? ` (#${tpSync.orderId} @ ${tpSync.triggerPrice})` : localTp ? "（同步告警）" : "（未设止盈）"}核验`,
  };
}

/**
 * 6. 统一撤销单个活动挂单（4H-GTX / LLM-GTX / 交易所普通限价单；严禁撤销原生止损保护单！）
 */
export async function verifyManualOrder(client:IExchangeClient,contract:string,orderId:string,clientOrderId?:string,cancelling=false) {
  const pending={success:false,state:"reconciling",orderId,message:"委托状态待核验，请勿重复提交"};
  try {
    const raw=orderId ? await client.getOrder(orderId,contract) : await client.getOrderByClientId(clientOrderId!,contract);
    if(!raw?.id || (orderId && String(raw.id)!==orderId) || raw.contract!==contract ||
       (clientOrderId && raw.clientOrderId!==clientOrderId)) return pending;
    orderId=String(raw.id);
    const p=parseFilledOrder(raw);
    const status=p.status.toLowerCase();
    const quantity=Math.abs(Number(raw.size ?? raw.origQty ?? raw.amount));
    if(!p.isTerminal && (cancelling || !["open","new","live","partially_filled","partial"].includes(status))) return pending;
    if(p.filledSize>0){
      const full=quantity>0 && p.filledSize>=quantity;
      if (full || p.isTerminal) {
        return {success:true,state:full?"filled":"partially_filled",orderId,filledQuantity:p.filledSize,message:full?"已成交":"部分成交"};
      }
      return {success:true,state:"open",orderId,filledQuantity:p.filledSize,message:"挂单中"};
    }
    if(!p.isTerminal) return {success:true,state:"open",orderId,message:"挂单中"};
    const zero=raw.filled ?? raw.filledSize ?? raw.executedQty ?? raw.accFillSz;
    if(!(zero!=null && String(zero).trim() && Number(zero)===0) && !(quantity>0 && Math.abs(Number(raw.left ?? raw.remaining))===quantity)) return pending;
    if(["filled","success"].includes(status)) return pending;
    if(["failed","rejected","error"].includes(status))return {success:false,state:"rejected",orderId,message:"已拒绝"};
    return {success:cancelling,state:cancelling?"cancelled":"unfilled",orderId,message:cancelling?"已撤单":"未成交"};
  } catch {return pending;}
}

async function cancelVerified(client:IExchangeClient,id:string,contract:string){
  try {await client.cancelOrder(id,contract);} catch { /* a fill can race cancellation */ }
  return verifyManualOrder(client,contract,id,undefined,true);
}

export async function cancelUnifiedManualOrder(
  params: { orderId: string; symbol?: string; contract?: string; reason?: string },
  deps: { db?: Client; client?: IExchangeClient } = {},
) {
  const db = deps.db ?? defaultDb;
  const client = deps.client ?? createExchangeClient();
  const orderId = String(params.orderId || "").trim();
  if (!orderId) return { success: false, message: "缺少挂单 ID" };

  // A. 先尝试本地 llm_resting_orders（含 4H-GTX / AI-GTX / Portfolio-GTX）
  const target = params.contract || params.symbol;
  const symbol = target ? exchangeOrderSymbol(target) : "";
  if ((target && !symbol) || (params.symbol && exchangeOrderSymbol(params.symbol) !== symbol))
    return { success: false, state: "reconciling", message: "活动委托待核验" };
  const localRes = await cancelRestingOrderByAdmin({ orderId, contract: target, reason: params.reason || "dashboard_manual_cancel" }, { db, client });
  if (localRes.found) return localRes;

  // B. 检查交易所活动挂单，严禁撤销原生止损保护单
  const openOrders = await client.getOpenOrders().catch(()=>null);
  if(!Array.isArray(openOrders)) return {success:false,state:"reconciling",message:"活动委托待核验"};
  const matches = openOrders.filter((o: any) =>
    (!symbol || exchangeOrderSymbol(String(o?.contract ?? o?.symbol ?? "")) === symbol) &&
    (String(o?.id ?? o?.orderId ?? "") === orderId || String(o?.clientOrderId ?? "") === orderId));
  if (matches.length !== 1) return { success: false, state: "reconciling", message: "活动委托待核验" };
  const matched = matches[0];
  if (matched && isProtectiveExchangeOrder(matched)) {
    return {
      success: false,
      forbidden: true,
      message: "原生止损保护单禁止手动撤销；如需调整请使用「止盈止损」功能安全替换",
    };
  }
  const contract = String(
    matched?.contract ??
    params.contract ??
    (params.symbol ? `${normalizeSymbol(params.symbol)}_USDT` : ""),
  );
  if(!matched || !contract) return {success:false,state:"reconciling",message:"未找到活动委托，请核对成交记录"};
  return cancelVerified(client,String(matched.id ?? matched.orderId),contract);
}

/**
 * 7. 一键撤销所有非保护普通活动挂单（4H-GTX / LLM-GTX / 交易所普通限价单，严禁触碰原生止损单！）
 */
export async function cancelAllUnifiedManualOrders(
  deps: { db?: Client; client?: IExchangeClient } = {},
) {
  const db = deps.db ?? defaultDb;
  const client = deps.client ?? createExchangeClient();
  const cancelled: string[] = [];
  const skippedProtected: string[] = [];
  const errors: string[] = [];

  const filled:string[]=[],partial:string[]=[],pending:string[]=[];
  const handled=new Set<string>();
  const record=(id:string,state?:string)=>{
    if(state==="cancelled" || state==="expired") cancelled.push(id);
    else if(state==="filled") filled.push(id);
    else if(state==="partially_filled") partial.push(id);
    else if(state==="reconciling") pending.push(id);
    else errors.push(id);
  };
  // Freeze the open set before the first cancellation. Never fall back to raw cancellation for a managed order.
  const local=await getActiveLlmRestingOrders(db).catch(()=>null);
  const open=await client.getOpenOrders().catch(()=>null);
  if(!local || !Array.isArray(open)) pending.push("order_list");
  else {
    for(const o of local){
      const id=o.symbol+":"+(o.order_id || o.id);
      handled.add(o.id);
      if(o.order_id) handled.add(o.contract+":"+o.order_id);
      const r=await cancelRestingOrderByAdmin({orderId:o.id,reason:"dashboard_manual_cancel_all"},{db,client}).catch(()=>null);
      record(id,r ? r.state : "reconciling");
    }
    for(const o of open){
      const oid=String(o.id ?? o.orderId ?? ""),contract=String(o.contract ?? o.symbol ?? ""),id=contract+":"+oid;
      if(handled.has(id) || handled.has(o.clientOrderId)) continue;
      if(isProtectiveExchangeOrder(o)){skippedProtected.push(oid);continue;}
      if(!oid || !contract){pending.push(id);continue;}
      handled.add(id);
      record(id,(await cancelVerified(client,oid,contract)).state);
    }
  }
  return {success:!pending.length && !errors.length,state:pending.length?"reconciling":errors.length?"failed":"completed",
    cancelledCount:cancelled.length,cancelled,filled,partial,pending,skippedProtectedCount:skippedProtected.length,errors,
    message:`已撤单 ${cancelled.length} · 已成交 ${filled.length} · 部分成交 ${partial.length} · 待核验 ${pending.length} · 失败 ${errors.length}`};
}

export { modifyRestingOrderByAdmin };
