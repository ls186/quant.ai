import type { Client } from "@libsql/client";
import { initQuantStorage, loadQuantConfig } from "./storage";
import { captureQuantShadowControl } from "./shadowControl";
import { quantSimulationSource } from "./simulationExecution";
import { readPaperAccountHalt } from "./paperAccountStore";
import { readPaperAccountConfig } from "./paperAccountMonitor";
import { minuteScalpCostProfile } from "./minuteScalp";

/** Database snapshot only: never refresh prices, run a strategy or submit an order from a GET. */
export async function getQuantShadowStatus(db: Client, now = Date.now()) {
  await initQuantStorage(db);
  const tx = await db.transaction("read");
  try {
    const config = await loadQuantConfig(tx), control = await captureQuantShadowControl(tx);
    const source = quantSimulationSource(), account = await readPaperAccountConfig(tx);
    const halt = await readPaperAccountHalt(tx, source);
    const saved = (await tx.execute("SELECT value FROM system_config WHERE key='quant:shadow_scan'")).rows[0];
    const scan = saved ? JSON.parse(String(saved.value)) : null;
    const applicable = scan?.source === source && JSON.stringify(scan.config) === JSON.stringify(config);
    const observedAt = applicable && Number.isSafeInteger(scan.at) ? scan.at : null;
    const stale = observedAt !== null && (now < observedAt || now - observedAt > 120000);
    const totals = (await tx.execute(`SELECT COUNT(*) AS opened,
      COALESCE(SUM(CASE WHEN status='open' THEN 1 ELSE 0 END),0) AS open,
      COALESCE(SUM(CASE WHEN status='closed' THEN 1 ELSE 0 END),0) AS closed,
      COALESCE(SUM(pnl),0) AS realizedPnl FROM quant_paper_positions`)).rows[0];
    const fundingCash = Number((await tx.execute("SELECT COALESCE(SUM(amount),0) AS amount FROM quant_paper_funding_cash")).rows[0].amount);
    const rows = (await tx.execute(`SELECT p.*,e.payload FROM quant_paper_positions p
      LEFT JOIN quant_events e ON e.id=p.id ORDER BY (p.status='open') DESC,p.opened_at DESC LIMIT 50`)).rows;
    const positions = rows.map(row => {
      const payload = JSON.parse(String(row.payload || "{}"));
      return {id:String(row.id),symbol:String(row.symbol),strategy:String(row.strategy),side:String(row.side),status:String(row.status),
        entry:Number(row.entry),stop:Number(row.stop),target:Number(row.target),quantity:Number(row.quantity),margin:Number(row.margin),
        realizedPnl:Number(row.pnl || 0),openedAt:Number(row.opened_at),closedAt:row.closed_at == null ? null : Number(row.closed_at),
        source:payload.simulation?.source || "未知",originExecution:payload.portfolio?.ranking?.shadow?.originExecution || "paper"};
    });
    const evaluations = (await tx.execute({sql:`SELECT reason,payload FROM quant_events
      WHERE id LIKE 'evaluation:%' AND execution=? ORDER BY created_at DESC,rowid DESC LIMIT 50`, args:[config.execution]})).rows;
    const evaluation = evaluations.find(row => {
      const payload = JSON.parse(String(row.payload));
      return payload.selectionMarketSource === source && JSON.stringify(payload.config) === JSON.stringify(config);
    });
    const recent = (await tx.execute(`SELECT symbol,status,reason,created_at FROM quant_events
      WHERE execution='paper' AND id LIKE 'signal:%' ORDER BY created_at DESC,rowid DESC LIMIT 10`)).rows
      .map(row => ({symbol:String(row.symbol),status:String(row.status),reason:String(row.reason),at:String(row.created_at)}));
    let status = "waiting", reason = "等待扫描器完成下一批评估；请确认扫描器正在运行。";
    const cost = config.strategies.includes("minute_scalp") ? minuteScalpCostProfile(config) : null;
    if (config.mode !== "multi") { status = "inactive"; reason = "当前使用原超短线引擎；历史多策略影子持仓仍继续退出管理。"; }
    else if (config.execution !== "paper" && !control.enabled) { status = "disabled"; reason = "伴随影子验证已关闭；启用影子账户后接收下一批候选，已有模拟持仓继续管理。"; }
    else if (halt) { status = "blocked"; reason = `量化模拟账户已熔断：${halt.reason}；停止新开仓，保留退出管理。`; }
    else if (cost && !cost.feasible) { status = "blocked"; reason = cost.reason; }
    else if (applicable && scan.error) { status = "error"; reason = String(scan.error); }
    else if (stale) { status = "stale"; reason = "超过 2 分钟未完成影子扫描，当前状态已过期；检查扫描器状态和运行日志。"; }
    else if (observedAt) {
      status = scan.candidates > 0 ? "evaluated" : "no_signal";
      reason = scan.candidates > 0 ? `最近一批 ${scan.candidates} 个候选已完成模拟入场检查；成交及拒绝原因见下方。`
        : String(evaluation?.reason || "最近一批没有新的可执行候选；同一周期已评估的信号不会重复入场。");
    }
    return {status,reason,observedAt,source,mode:config.execution === "paper" ? "standalone" : "companion",execution:config.execution,
      initialEquity:account.initialEquity,totals:{opened:Number(totals.opened),open:Number(totals.open),closed:Number(totals.closed),
        realizedPnl:Number(totals.realizedPnl),fundingCash},positions,recent};
  } finally { await tx.rollback(); tx.close(); }
}
