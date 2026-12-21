import type { Client } from "@libsql/client";
import { assertExitPosition, type PositionExitRequest } from "../quant/exitRequests";
import { assertQuantEnvironment } from "../quant/environment";

export interface PositionExitProgress {
  state: "queued" | "closing" | "reconciling" | "blocked";
  fullExit: boolean;
  positionUid: string;
  remainingQuantity?: number;
  requestedQuantity?: number;
  closedQuantity?: number;
  requestedAt?: string;
  message: string;
}

/** Settlement can remove the local row before the order journal reaches completed. */
export async function pendingExitProgress(db: Client, intentId: unknown,
  target: { positionUid?: string; symbol?: string; side?: string }): Promise<PositionExitProgress | undefined> {
  if (typeof intentId !== "string" || !intentId) return;
  const intent = (await db.execute({sql:"SELECT * FROM quant_order_intents WHERE client_order_id=? AND action='close' AND status NOT IN ('completed','unfilled','aborted')",
    args:[intentId]})).rows[0];
  if (!intent) return;
  try {
    const context = JSON.parse(String(intent.context_json)), position = context.position;
    if (!position?.position_uid || position.symbol !== intent.symbol ||
        (target.positionUid && target.positionUid !== position.position_uid) ||
        (target.symbol && target.symbol !== position.symbol) || (target.side && target.side !== position.side))
      throw new Error("退出委托归属不一致");
    assertQuantEnvironment(intent.execution as "testnet" | "live", String(intent.environment));
    return {state:"reconciling",fullExit:context.fullExitPositionUid===position.position_uid,
      positionUid:position.position_uid,message:"退出委托仍待核对，暂不重复下单"};
  } catch {
    return {state:"blocked",fullExit:false,positionUid:target.positionUid || "",
      message:"退出委托与请求或账户不一致，需核对后继续"};
  }
}

/** Read durable intent independently of exchange snapshot freshness or browser session state. */
export async function positionExitProgress(db: Client, positions: Record<string, any>[]): Promise<Map<string, PositionExitProgress>> {
  if (!positions.length) return new Map();
  const tables = new Set((await db.execute("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('quant_exit_requests','quant_order_intents')")).rows.map(row => String(row.name)));
  const requests = tables.has("quant_exit_requests") ? (await db.execute({sql:`SELECT * FROM quant_exit_requests WHERE position_uid IN (${positions.map(()=>"?").join(",")})`,args:positions.map(position=>String(position.position_uid))})).rows : [];
  const orders = tables.has("quant_order_intents") ? (await db.execute("SELECT * FROM quant_order_intents WHERE status NOT IN ('completed','unfilled','aborted')")).rows : [];
  const result = new Map<string, PositionExitProgress>();
  for (const position of positions) {
    const uid = String(position.position_uid), request = requests.find(row => row.position_uid === uid) as unknown as PositionExitRequest | undefined;
    const symbolOrders = orders.filter(row => row.symbol === position.symbol);
    let corrupt = false;
    const ownOrders = symbolOrders.filter(row => {
      try { return row.action === "close" && JSON.parse(String(row.context_json)).position?.position_uid === uid; }
      catch { corrupt = true; return false; }
    });
    if (!request && !ownOrders.length && !corrupt) continue;
    const progress: PositionExitProgress = { state: "queued", fullExit: !!request, positionUid: uid,
      remainingQuantity: Number(position.quantity), message: "全平请求已受理，等待执行" };
    try {
      if (corrupt) throw new Error("退出委托凭据损坏");
      if (request) {
        await assertExitPosition(db, request, position);
        progress.requestedQuantity = request.quantity;
        progress.closedQuantity = request.quantity-Number(position.quantity);
        progress.requestedAt = request.created_at;
        if (progress.closedQuantity > 0) { progress.state = "closing"; progress.message = "已部分平仓，剩余仓位继续退出"; }
      }
      for (const order of ownOrders) assertQuantEnvironment(order.execution as "testnet" | "live", String(order.environment));
      if (symbolOrders.length) {
        const uncertain = symbolOrders.some(row => ["uncertain", "accounting"].includes(String(row.status))) || !ownOrders.length;
        progress.state = uncertain ? "reconciling" : "closing";
        progress.message = uncertain ? "等待成交核对，暂不重复下单" : "平仓订单处理中，等待成交确认";
      }
    } catch {
      progress.state = "blocked"; progress.message = "退出请求与当前仓位或账户不一致，需核对后继续";
    }
    result.set(uid, progress);
  }
  return result;
}

export function parseClosePercentage(body: Record<string, unknown>): number {
  const raw = body.percentage !== undefined ? body.percentage : body.closePercent !== undefined ? body.closePercent : 100;
  const value = typeof raw === "number" || (typeof raw === "string" && raw.trim()) ? Number(raw) : NaN;
  if (!Number.isFinite(value) || value <= 0 || value > 100) throw new Error("平仓比例必须大于 0 且不超过 100");
  return value;
}

/** Request acceptance is distinct from exchange execution and final position closure. */
export function closeResponse(result: any, progress?: PositionExitProgress) {
  if (result?.success && result.positionStatus === "closed") return { status: 200 as const,
    body: { success: true, accepted: true, state: "closed", message: "持仓已全部关闭", data: result } };
  if(result?.state==="reconciling")return {status:202 as const,body:{success:false,accepted:true,state:"reconciling",message:"成交待核验，请勿重复提交",data:{...result,exitProgress:progress}}};
  if (progress?.state !== "blocked" && (progress || result?.fullExitPending === true)) return { status: 202 as const,
    body: { success: true, accepted: true, state: progress?.state || "queued", message: progress?.message || "全平请求已受理，等待执行",
      data: { ...result, exitProgress: progress } } };
  if (result?.success) return { status: 200 as const, body: { success: true, accepted: true,
    state: result.positionStatus === "open" ? "reduced" : "executed", message: "本次减仓已成交，请查看剩余仓位", data: result } };
  const conflict = progress?.state === "blocked" || ["ambiguous_position", "execution_busy", "quant_order_pending", "close_reconciliation_required"].includes(result?.reasonCode);
  return { status: conflict ? 409 as const : String(result?.message || "").includes("没有找到") ? 404 as const : 500 as const,
    body: { success: false, accepted: false, state: progress?.state || "failed", message: progress?.message || result?.message || result?.error || "平仓失败",
      reasonCode: result?.reasonCode, candidates: result?.candidates, data: { ...result, exitProgress: progress } } };
}
