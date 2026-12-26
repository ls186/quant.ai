import type { Client } from "@libsql/client";
import type { QuantConfig, QuantSignal } from "./strategies";
import { quantEntryPlan, quantRiskMargin } from "./entryPlan";
import { readQuantExitPolicy } from "./exitPolicy";
import { quantCorrelation, type QuantCorrelation } from "./correlation";
import { loadQuantStrategyHealth } from "./strategyHealth";
import { quantEnvironment } from "./environment";
import { calculateEntrySizing, loadEntrySizingConfig, type EntrySizing, type EntrySizingConfig } from "../services/entryRiskSizing";

export type QuantExposure = { symbol: string; side: "long" | "short"; notional: number; risk: number; strategy?: string };
export type QuantAllocation = { margin: number; notional: number; risk: number; riskBudget: number; usedRisk: number; usedSideNotional: number; reason: string;
  sizing?: EntrySizing;
  pendingOrders?: import("../services/pendingOrderRisk").PendingOrderEvidence; correlation?: QuantCorrelation };

/** Compare cost-adjusted return per unit of stop risk, then edge and stable identifiers. */
export function rankQuantCandidates(signals: QuantSignal[], config: QuantConfig) {
  return signals.map(signal => ({ signal, rewardRisk: quantEntryPlan(signal, config, signal.entry).rewardRisk }))
    .sort((a,b) => b.rewardRisk-a.rewardRisk || b.signal.edgeBps-a.signal.edgeBps ||
      a.signal.symbol.localeCompare(b.signal.symbol,"en") || a.signal.strategy.localeCompare(b.signal.strategy,"en"));
}

export const DIRECTION_CONFLICT_DOMINANCE = 1.5;
/** Same-symbol opposite signals: keep one side only when its best reward/risk clearly dominates; otherwise block both. */
export function resolveQuantDirectionConflict(signals: QuantSignal[], config: QuantConfig) {
  if (new Set(signals.map(s=>s.side)).size < 2) return { conflict: false as const, kept: signals, dropped: [] as QuantSignal[] };
  const best = { long: 0, short: 0 };
  try {
    for (const signal of signals) best[signal.side] = Math.max(best[signal.side], quantEntryPlan(signal, config, signal.entry).rewardRisk);
  } catch { return { conflict: true as const, resolved: false, kept: [] as QuantSignal[], dropped: signals, best }; }
  const winner = best.long >= best.short*DIRECTION_CONFLICT_DOMINANCE ? "long" : best.short >= best.long*DIRECTION_CONFLICT_DOMINANCE ? "short" : null;
  if (!winner || !(best[winner] > 0)) return { conflict: true as const, resolved: false, kept: [] as QuantSignal[], dropped: signals, best };
  return { conflict: true as const, resolved: true, kept: signals.filter(s=>s.side===winner), dropped: signals.filter(s=>s.side!==winner), best };
}

/** Strategy family recorded on a position, e.g. "multi_quant:trend_pullback:v2" or a paper row's strategy column. */
export function quantExposureStrategy(value: unknown): string | undefined {
  const text = String(value ?? "");
  const match = /^multi_quant:([a-z_]+)(?::|$)/.exec(text);
  return match ? match[1] : /^[a-z_]+$/.test(text) ? text : undefined;
}

export function allocateQuantRisk(signal: QuantSignal, config: QuantConfig, exposures: QuantExposure[],
  entry = signal.entry, leverage = config.leverage, dailyLoss = 0, correlation?: QuantCorrelation,
  riskSizing?: {equity: number; config: EntrySizingConfig}, strategyHealthScale = 1): QuantAllocation {
  const plan = quantEntryPlan(signal, config, entry);
  const cost = (2*(config.feeBpsPerSide+config.slippageBpsPerSide)+config.maxSpreadBps)/10000;
  const lossRate = Math.abs(entry-plan.stopPrice)/entry+cost;
  const strategyShare = config.maxStrategyLossShare ?? 1, signalScale = signal.riskScale ?? 1;
  if (![config.maxPortfolioLossUsdt,config.maxSideNotionalUsdt,config.maxDailyLossUsdt,leverage].every(n=>Number.isFinite(n)&&n>0) || !Number.isFinite(dailyLoss)||dailyLoss<0||
      !(strategyShare>0&&strategyShare<=1) || ![signalScale,strategyHealthScale].every(n=>Number.isFinite(n)&&n>=0&&n<=1) ||
      exposures.some(p=>![p.notional,p.risk].every(n=>Number.isFinite(n)&&n>=0)||!["long","short"].includes(p.side)))
    throw new Error("组合风险配置或持仓敞口不可核验");
  // Volatility regime and strategy health may only shrink the per-trade loss budget.
  const scale = signalScale*strategyHealthScale, tradeCap = config.maxTradeLossUsdt*scale;
  const usedRisk = exposures.reduce((sum,p)=>sum+p.risk,0);
  const usedSideNotional = exposures.filter(p=>p.side===signal.side).reduce((sum,p)=>sum+p.notional,0);
  const usedStrategyRisk = exposures.filter(p=>p.strategy===signal.strategy).reduce((sum,p)=>sum+p.risk,0);
  const dailyRoom=Math.max(0,config.maxDailyLossUsdt-dailyLoss-usedRisk);
  if(correlation&&(!Number.isFinite(config.maxCorrelatedLossUsdt)||config.maxCorrelatedLossUsdt<=0||!Number.isFinite(correlation.usedRisk)||correlation.usedRisk<0))throw new Error("相关组合风险不可核验");
  const correlatedRoom=correlation?Math.max(0,config.maxCorrelatedLossUsdt-correlation.usedRisk):Infinity;
  const strategyRoom=Math.max(0,config.maxPortfolioLossUsdt*strategyShare-usedStrategyRisk);
  const riskRoom = Math.max(0,Math.min(config.maxPortfolioLossUsdt-usedRisk,dailyRoom,correlatedRoom,strategyRoom));
  const notionalRoom = Math.max(0,config.maxSideNotionalUsdt-usedSideNotional);
  const sizing = riskSizing?.config.enabled ? calculateEntrySizing({equity:riskSizing.equity,riskPercent:riskSizing.config.riskPercent,
    entryPrice:entry,stopPrice:plan.stopPrice,side:signal.side,leverage,costBps:Math.max(cost*10000,riskSizing.config.costBps),
    riskCaps:[{reason:"量化单笔损失上限",value:tradeCap},{reason:"组合剩余损失预算",value:Math.max(0,config.maxPortfolioLossUsdt-usedRisk)},
      {reason:"日内剩余损失预算",value:dailyRoom},...(correlation?[{reason:"相关组合剩余损失预算",value:correlatedRoom}]:[]),
      ...(strategyShare<1?[{reason:"单策略剩余损失预算",value:strategyRoom}]:[])],
    marginCaps:[{reason:"量化单笔保证金上限",value:config.marginUsdt},{reason:"同方向剩余名义敞口",value:notionalRoom/leverage}]}) : undefined;
  const margin = sizing?.margin ?? Math.max(0,Math.min(quantRiskMargin(signal,config,entry,leverage)*scale,riskRoom/(leverage*lossRate),notionalRoom/leverage));
  // Estimated consumption is not the approved ceiling: leverage/lot rounding must not silently rewrite it.
  const riskBudget = Math.min(tradeCap, riskRoom, sizing?.approvedRiskUsdt ?? Infinity);
  return { margin,notional:margin*leverage,risk:sizing?.estimatedLoss ?? margin*leverage*lossRate,riskBudget,usedRisk,usedSideNotional,
    ...(sizing?{sizing}:{}),
    ...(correlation?{correlation}:{}),
    reason: strategyHealthScale<=1e-8 ? "策略近期表现不佳，暂停该策略新仓" : dailyRoom<=1e-8 ? "日内已实现亏损与持仓风险已用尽剩余预算" : correlatedRoom<=1e-8 ? "相关组合止损预算已用尽" :
      strategyRoom<=1e-8 ? "单策略止损预算已用尽" : riskRoom<=1e-8 ? "组合止损预算已用尽" : notionalRoom<=1e-8 ? "单方向名义金额上限" :
      scale<1 ? `按剩余组合止损预算与方向敞口分配（${signal.riskScaleReason || (signalScale<1?"高波动":"策略健康度")}降仓至 ${Math.round(scale*100)}%）` : "按剩余组合止损预算与方向敞口分配" };
}

export function exposure(symbol: unknown, side: unknown, quantity: number, entry: number, mark: number, stop: number,
  strategyStop: number, feeBps: number, slippageBps: number, spreadBps: number, strategy?: string): QuantExposure {
  if(![quantity,entry,mark,stop,strategyStop].every(n=>Number.isFinite(n)&&n>0)||!["long","short"].includes(String(side))||
    ![feeBps,slippageBps,spreadBps].every(n=>Number.isFinite(n)&&n>=0))throw new Error(`持仓 ${symbol} 的数量、价格或止损不可核验`);
  const direction=side==="long"?1:-1;
  if(direction*(mark-stop)<=0)throw new Error(`持仓 ${symbol} 已触及止损，等待退出核对`);
  // Reserve the wider original strategy stop: high leverage's tighter ROI stop must not free extra allocation.
  const riskStop=direction===1?Math.min(stop,strategyStop):Math.max(stop,strategyStop);
  const distance=Math.max(0,direction*(entry-riskStop),direction*(mark-riskStop));
  return {symbol:String(symbol).replace(/_USDT$/i,""),side:side as "long"|"short",notional:quantity*mark,
    risk:quantity*(distance+Math.max(entry,mark)*(2*(feeBps+slippageBps)+spreadBps)/10000),...(strategy?{strategy}:{})};
}

async function loadVerifiedNativeProtectionStop(db: Client, contract: string, side: string): Promise<number | undefined> {
  if (side !== "long" && side !== "short") return undefined;
  try {
    const exists = await db.execute(
      "SELECT 1 FROM sqlite_master WHERE type='table' AND name='native_protection_intents' LIMIT 1",
    );
    if (!exists.rows.length) return undefined;
    const row = (await db.execute({
      sql: `SELECT price FROM native_protection_intents
            WHERE environment=? AND contract=? AND side=? AND status='verified'
            ORDER BY updated_at DESC LIMIT 1`,
      args: [quantEnvironment().id, contract, side],
    })).rows[0] as Record<string, unknown> | undefined;
    const price = Number(row?.price);
    return Number.isFinite(price) && price > 0 ? price : undefined;
  } catch {
    return undefined;
  }
}

/** Actual positions use contract multipliers and current exchange prices; unknown protection blocks new risk. */
export async function loadQuantLiveExposure(db: Client, client: any, config: QuantConfig): Promise<QuantExposure[]> {
  const rows=(await db.execute("SELECT * FROM positions WHERE ABS(CAST(quantity AS REAL))>0")).rows;
  const result:QuantExposure[]=[];
  for(const p of rows) {
    const contract=`${String(p.symbol).replace(/_USDT$/i,"")}_USDT`;
    const [info,ticker]=await Promise.all([client.getContractInfo(contract),client.getFuturesTicker(contract)]);
    const multiplier=Number(info.quantoMultiplier??info.quanto_multiplier);
    if(!(Number.isFinite(multiplier)&&multiplier>0))throw new Error(`持仓 ${p.symbol} 合约乘数不可核验`);
    const policy=readQuantExitPolicy(p.intent_note);
    if (String(p.opened_strategy || "").startsWith("multi_quant:") && !policy)
      throw new Error(`量化持仓 ${p.symbol} 缺少冻结退出规则，无法核验`);
    const localStop=Number(p.stop_loss);
    const verifiedNativeStop=(!policy && !(Number.isFinite(localStop)&&localStop>0))
      ? await loadVerifiedNativeProtectionStop(db, contract, String(p.side||"").toLowerCase())
      : undefined;
    const stop=policy?.stopPrice??(Number.isFinite(localStop)&&localStop>0 ? localStop : (verifiedNativeStop ?? localStop));
    result.push(exposure(p.symbol,p.side,Math.abs(Number(p.quantity))*multiplier,Number(p.entry_price),Number(ticker.markPrice??ticker.last),
      stop,policy?.strategyStopPrice??stop,config.feeBpsPerSide,config.slippageBpsPerSide,config.maxSpreadBps,quantExposureStrategy(p.opened_strategy)));
  }
  return result;
}

export async function loadQuantPaperExposure(db: Client, config: QuantConfig, quote: (symbol:string)=>Promise<{price:number}>): Promise<QuantExposure[]> {
  const rows=(await db.execute("SELECT p.*,e.payload FROM quant_paper_positions p LEFT JOIN quant_events e ON e.id=p.id WHERE p.status='open'")).rows;
  const result:QuantExposure[]=[];
  for(const p of rows){
    const payload=JSON.parse(String(p.payload||"{}"));
    const policy=readQuantExitPolicy(JSON.stringify({multiQuant:{exitPolicy:payload.exitPolicy}}));
    result.push(exposure(p.symbol,p.side,Number(p.quantity),Number(p.entry),Number((await quote(String(p.symbol))).price),
      Number(p.stop),policy?.strategyStopPrice??Number(p.stop),Number(p.fee_bps),Number(p.slippage_bps),config.maxSpreadBps,quantExposureStrategy(p.strategy)));
  }
  return result;
}

export async function allocateQuantLiveRisk(db:Client,client:any,signal:QuantSignal,config:QuantConfig,entry=signal.entry,leverage=config.leverage,
  readAccount?: () => Promise<{total?: unknown; unrealisedPnl?: unknown}>) {
  const {loadScalpLiveDailyLossUsdt}=await import("./scalpLiveRisk");
  const exposures=await loadQuantLiveExposure(db,client,config);
  const correlation=await quantCorrelation(signal,exposures,symbol=>client.getFuturesCandles(`${symbol}_USDT`,"1h",80));
  const sizingConfig=await loadEntrySizingConfig(db);
  let equity = 0;
  if (sizingConfig.enabled) {
    if (readAccount) {
      // The execution gate already inspected this memoized snapshot.
      const account = await readAccount();
      equity = Number(account.total) + Number(account.unrealisedPnl);
    } else {
      const { inspectEntryAccount } = await import("../services/accountSafety");
      const snapshot = await inspectEntryAccount(db, () => client.getFuturesAccount());
      if (snapshot.halt) throw Error("账户已熔断: " + snapshot.halt.reason);
      equity = snapshot.equity;
    }
  }
  const health=await loadQuantStrategyHealth(db,signal.strategy,undefined,config.execution);
  return allocateQuantRisk(signal,config,exposures,entry,leverage,await loadScalpLiveDailyLossUsdt(),correlation,
    sizingConfig.enabled?{equity,config:sizingConfig}:undefined,health.scale);
}

/** Opening fees consume their own cash-flow day; closing loss excludes the already charged entry fee. */
export async function quantPaperDailyLoss(db:Client,now=Date.now()){
  const start=Math.floor((now+28800000)/86400000)*86400000-28800000;
  const tx=await db.transaction("read");
  try {
    const hasFills=(await tx.execute("SELECT name FROM sqlite_master WHERE type='table' AND name='quant_paper_exit_fills'")).rows.length>0;
    const rows=(await tx.execute({sql:hasFills?
      "SELECT p.*,f.original_quantity,f.fill_count FROM quant_paper_positions p LEFT JOIN (SELECT position_id,MAX(original_quantity) AS original_quantity,COUNT(*) AS fill_count FROM quant_paper_exit_fills GROUP BY position_id) f ON f.position_id=p.id WHERE p.opened_at>=? OR p.closed_at>=?":
      "SELECT * FROM quant_paper_positions WHERE opened_at>=? OR closed_at>=?",args:[start,start]})).rows;
    let loss=0;
    for(const p of rows){
      const entry=Number(p.entry),qty=Number(p.original_quantity??p.quantity),feeBps=Number(p.fee_bps);
      if(![entry,qty].every(n=>Number.isFinite(n)&&n>0)||!Number.isFinite(feeBps)||feeBps<0)throw new Error("影子手续费账目不可核验");
      const entryFee=entry*qty*feeBps/10000;
      if(Number(p.opened_at)>=start)loss+=entryFee;
      if(!Number(p.fill_count??0) && p.closed_at!==null&&Number(p.closed_at)>=start){
        if(p.pnl===null||!Number.isFinite(Number(p.pnl)))throw new Error("影子平仓盈亏不可核验");
        loss+=Math.max(0,-(Number(p.pnl)+entryFee));
      }
    }
    if(hasFills) {
      const fills=(await tx.execute({sql:"SELECT gross_pnl,exit_fee FROM quant_paper_exit_fills WHERE observed_at>=?",args:[start]})).rows;
      for(const f of fills) {
        const gross=Number(f.gross_pnl),fee=Number(f.exit_fee);
        if(!Number.isFinite(gross)||!Number.isFinite(fee)||fee<0)throw new Error("影子分批成交账目不可核验");
        loss+=Math.max(0,fee-gross);
      }
    }
    const hasFunding=(await tx.execute("SELECT name FROM sqlite_master WHERE type='table' AND name='quant_paper_funding_cash'")).rows.length>0;
    if(hasFunding) {
      const cash=(await tx.execute({sql:"SELECT amount FROM quant_paper_funding_cash WHERE timestamp>=? AND timestamp<=?",args:[start,now]})).rows;
      for(const row of cash) {
        const amount=Number(row.amount);
        if(!Number.isFinite(amount))throw new Error("纸面资金费现金流不可核验");
        loss+=Math.max(0,-amount);
      }
    }
    if(!Number.isFinite(loss))throw new Error("纸面日内亏损汇总溢出");
    await tx.commit();return loss;
  } catch(error){await tx.rollback();throw error;} finally{tx.close();}
}
