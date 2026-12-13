import type { Transaction } from "@libsql/client";
import type { ShadowState } from "./ruleShadowEngine";

export const RULE_SHADOW_POLICY = Object.freeze({ minimumDays: 7, minimumTrades: 20, maximumDays: 30, maximumGapMs: 30000 });

type Metrics={trades:number;pnl:number};
export function buildRuleShadowReport(versionProtocol:number,startedAt:number,now:number,state:Pick<ShadowState,"protocol"|"errors"|"gaps"|"precisionErrors"|"exitCoverage"|"accountCoverage"|"accountSummary"|"accounts">,
  observations:number,candidate:Metrics,baseline:Metrics){
  const checks = { duration: now - startedAt >= RULE_SHADOW_POLICY.minimumDays * 86400000,
    samples: candidate.trades >= RULE_SHADOW_POLICY.minimumTrades && baseline.trades >= RULE_SHADOW_POLICY.minimumTrades,
    continuity: observations > 0 && state.errors === 0 && state.gaps === 0, positive: candidate.pnl > 0, beatsBaseline: candidate.pnl > baseline.pnl,
    ...(state.protocol!==undefined&&state.protocol>=3?{quantityConstraints:state.precisionErrors===0}:{}),
    ...(state.protocol===5?{accountCoverage:!!state.accountCoverage&&state.accountCoverage.observations>0&&state.accountCoverage.missing===0}:{} )};
  return { protocol:state.protocol===5?5:state.protocol===4?4:state.protocol===3?3:state.protocol===2?2:1, versionProtocol, portfolioAllocationProtocol:versionProtocol===2?1:null,
    ...(state.protocol===4||state.protocol===5?{exitCoverage:state.exitCoverage,exitPromotionReady:false}:{}),
    ...(state.protocol===5?{accountCoverage:state.accountCoverage,accounts:state.accountSummary,
      accountHalts:{candidate:state.accounts?.candidate.halt,baseline:state.accounts?.baseline.halt},accountPromotionReady:false}:{}),
    policy:RULE_SHADOW_POLICY,checks,observations,candidate,baseline,eligibleForExecution:false,
    conclusion:Object.values(checks).every(Boolean)?"needs_execution_validation":"shadow_rejected",
    limitations:[state.protocol===5?"使用同批在线行情独立建模，不下单；保存标记价触发与盘口结算，缺失时保留固定退出，不能复现两个采样间的路径":"使用同批在线行情独立建模，不下单；以成交价检查退出，不能复现标记价偏离或两个采样间的路径",
      state.protocol===5?"包含两组独立账户、持续熔断和运行期间资金费输入；历史资金费不是实际账单，交易所保证金分档、真实网络与完整仲裁仍待验收，不可晋升":state.protocol===4?"已重放逐次退出状态及成交腿；价格源、动态退出和分段资金费完整性尚未验收，不可晋升":state.protocol===3?"包含合约数量约束、盘口价差、深度门槛、手续费和模拟滑点；资金费另行复核，尚未模拟部分成交、组合竞争和附加保护":"包含盘口价差、深度门槛、手续费和模拟滑点；尚未模拟资金费、合约精度、部分成交、组合竞争和附加保护"] };
}

/** Call inside the transaction that claims the last observation or requests a flat trial's stop. */
export async function completeRuleShadow(tx: Transaction, run: { id: any; version_id: any; started_at: any },
  state: ShadowState, now: number) {
  const totals = (await tx.execute({ sql: "SELECT arm,COUNT(*) AS trades,SUM(pnl) AS pnl FROM quant_rule_shadow_trades WHERE run_id=? GROUP BY arm", args: [run.id] })).rows;
  const metrics = (arm: string) => ({ trades: Number(totals.find(r => r.arm === arm)?.trades || 0), pnl: Number(totals.find(r => r.arm === arm)?.pnl || 0) });
  const candidate = metrics("candidate"), baseline = metrics("baseline");
  if(state.protocol===2||state.protocol===3||state.protocol===4||state.protocol===5){
    // SQLite SUM may use a different floating-point accumulator. Protocol 2 uses
    // the same chronological JS accumulation as the deterministic replay.
    candidate.pnl=0;baseline.pnl=0;
    const rows=(await tx.execute({sql:"SELECT arm,pnl FROM quant_rule_shadow_trades WHERE run_id=? ORDER BY entry_bar",args:[run.id]})).rows;
    for(const row of rows)(row.arm==="candidate"?candidate:baseline).pnl+=Number(row.pnl);
  }
  const observations = Number((await tx.execute({ sql: "SELECT COUNT(*) AS n FROM quant_rule_shadow_ticks WHERE run_id=?", args: [run.id] })).rows[0].n);
  const version=JSON.parse(String((await tx.execute({sql:"SELECT payload FROM quant_rule_versions WHERE id=?",args:[run.version_id]})).rows[0].payload));
  const report=buildRuleShadowReport(version.protocol,Number(run.started_at),now,state,observations,candidate,baseline);
  await tx.execute({ sql: "UPDATE quant_rule_shadow_runs SET status='completed',ended_at=?,report_json=? WHERE id=?", args: [now, JSON.stringify(report), run.id] });
  await tx.execute({ sql: "INSERT INTO quant_rule_audit VALUES(?,?,'shadow_completed',?,?)", args: [`shadow:${run.id}`, run.version_id, JSON.stringify({ runId: run.id, report }), now] });
}
