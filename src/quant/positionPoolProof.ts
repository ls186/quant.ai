import { readExitContractPositions } from "../services/reductionPositions";
import {checkedPoolFills} from "./fillFieldsProof";
export {checkedPoolFills} from "./fillFieldsProof";
import { createHash } from "node:crypto";
import type { Client, Row } from "@libsql/client";
import type { ExecutionFill, ExecutionFillRange } from "../services/executionFills";
import { validateExchangePositions } from "../utils/positionStateUtils";
import { assertQuantEnvironment, quantEnvironment, type QuantEnvironment } from "./environment";
import { proveOpeningFills } from "./openFillProof";
import { initQuantStorage } from "./storage";
import { provePositionFillLedger } from "./positionFillLedger";
import { poolMemberEntryFee, poolMemberFills } from "./poolMemberLedger";
import {allocatePoolExits} from "./poolExitAllocation";
import {assertPoolExitCheckpoint} from "./poolExitCheckpoint";

export interface PoolMember {
  positionUid: string;
  entryOrderId: string;
  riskProfile: string;
  timeHorizon: string;
  quantity: number;
  entryQuantity: number;
  entryPrice: number;
  leverage: number;
  openFee: number;
  /** Present after multiple known entries; keeps historic closes out of future entry-fee allocation. */
  entryLedger?: {
    openings: Array<{orderId:string;quantity:number}>;
    orderIds: string[];
    remainingOpenFee: number;
    logicalRealizedPnl: number;
    allocatedFills?: Array<{id:string;quantity:number;fee:number;realizedPnl:number}>;
  };
}

/** Frozen before submission. Exchange cost and logical entry cost have distinct meanings. */
export interface PositionPoolSnapshot {
  version: 1;
  environment: QuantEnvironment;
  symbol: string;
  side: "long" | "short";
  observedAt: number;
  startTime: number;
  multiplier: number;
  exchangeQuantity: number;
  exchangeEntryPrice: number;
  members: PoolMember[];
  baselineFills: Array<{ id: string; hash: string }>;
}

export interface PositionPoolClosePlan extends PositionPoolSnapshot {
  targetPositionUid: string;
}

export type PoolClient = {
  getExecutionFills?: (contract: string, range: ExecutionFillRange) => Promise<ExecutionFill[]>;
  getPositions: (retries?: number, options?: { forceRefresh?: boolean }) => Promise<any[]>;
  getContractInfo: (contract: string) => Promise<any>;
};
export const poolNear = (a: number, b: number) => Number.isFinite(a) && Number.isFinite(b) && Math.abs(a-b) <= Math.max(1e-10, Math.abs(b)*1e-8);
/** Gate omits per-fill realised PnL; only a proven frozen exchange cost can supply it. */
export function poolFillGross(fill: ExecutionFill, plan: PositionPoolSnapshot): number {
  const expected = (plan.side === "long" ? fill.price-plan.exchangeEntryPrice : plan.exchangeEntryPrice-fill.price)*fill.quantity*plan.multiplier;
  if (!Number.isFinite(expected)) throw new Error("合并仓位盈亏无法核算");
  if (fill.realizedPnl === undefined && plan.environment.exchange === "gate") return expected;
  if (!Number.isFinite(fill.realizedPnl) || Math.abs(fill.realizedPnl!-expected) > Math.max(1e-6, Math.abs(expected)*1e-4))
    throw new Error("合并仓位实际盈亏与冻结交易所成本不一致");
  return fill.realizedPnl!;
}
export const poolFillDigest = (fill: ExecutionFill) => createHash("sha256").update(JSON.stringify(fill)).digest("hex");
const direction = (position: any) => String(position.positionSide || position.posSide || "").toLowerCase() === "short" || Number(position.size) < 0 ? "short" : "long";

export function poolExchangeState(positions: any[], symbol: string, side: string) {
  validateExchangePositions(positions);
  const matching = positions.filter(position => position.contract === `${symbol}_USDT` && Number(position.size) !== 0 && direction(position) === side);
  if (matching.length > 1) throw new Error("同侧合并仓位不唯一");
  const position = matching[0];
  return { quantity: position ? Math.abs(Number(position.size)) : 0,
    price: position ? Number(position.entryPrice ?? position.entry_price) : 0, leverage: position ? Number(position.leverage) : 0 };
}

export async function poolPositions(db: Pick<Client, "execute">, symbol: string, side: string) {
  return (await db.execute({ sql: "SELECT * FROM positions WHERE symbol=? AND side=? AND ABS(CAST(quantity AS REAL))>0 ORDER BY position_uid", args: [symbol, side] })).rows;
}

/** Remove only the pre-entry query margin. Earlier members' frozen evidence still belongs to this pool. */
export function selectPoolLifetimeFills(rows: Row[], history: PositionPoolSnapshot[], fills: ExecutionFill[]) {
  for (const plan of history) {
    validatePositionPoolSnapshot(plan);
    newPoolFills(plan, fills);
  }
  const entryOrders = new Set(rows.map(row => String(row.entry_order_id)));
  const historicalIds = new Set(history.flatMap(plan => plan.baselineFills.map(fill => fill.id)));
  const required = fills.filter(fill => entryOrders.has(fill.orderId) || historicalIds.has(fill.id));
  if (!required.length) throw new Error("合并仓缺少原始入场成交");
  const startTime = Math.min(...required.map(fill => fill.timestamp));
  return { startTime, fills: fills.filter(fill => fill.timestamp >= startTime) };
}

export function validatePositionPoolSnapshot(plan: PositionPoolSnapshot) {
  const env = assertQuantEnvironment(plan.environment.network, plan.environment.id);
  if (plan.version !== 1 || plan.environment.exchange !== env.exchange || plan.environment.account !== env.account ||
      !plan.symbol || !["long", "short"].includes(plan.side) || !Number.isSafeInteger(plan.observedAt) || !Number.isSafeInteger(plan.startTime) || plan.startTime > plan.observedAt ||
      ![plan.multiplier, plan.exchangeQuantity, plan.exchangeEntryPrice].every(value => Number.isFinite(value) && value > 0) ||
      !Array.isArray(plan.members) || !plan.members.length || new Set(plan.members.map(member => member.positionUid)).size !== plan.members.length ||
      new Set(plan.members.map(member => member.entryOrderId)).size !== plan.members.length ||
      plan.members.some(member => !member.positionUid || !member.entryOrderId || !member.riskProfile || !member.timeHorizon ||
        ![member.quantity, member.entryQuantity, member.entryPrice, member.leverage].every(value => Number.isFinite(value) && value > 0) ||
        member.quantity > member.entryQuantity+1e-10 || !Number.isFinite(member.openFee)) ||
      !poolNear(plan.members.reduce((sum, member) => sum+member.quantity, 0), plan.exchangeQuantity) ||
      !Array.isArray(plan.baselineFills) || !plan.baselineFills.length || new Set(plan.baselineFills.map(fill => fill.id)).size !== plan.baselineFills.length ||
      plan.baselineFills.some(fill => !fill.id || !/^[a-f0-9]{64}$/.test(fill.hash)))
    throw new Error("同侧仓位冻结计划无效");
  for (const member of plan.members) if (member.entryLedger) {
    const ledger=member.entryLedger;
    if(ledger.allocatedFills && (!Array.isArray(ledger.allocatedFills)||
      new Set(ledger.allocatedFills.map(f=>f.id)).size!==ledger.allocatedFills.length||
      ledger.allocatedFills.some(f=>!plan.baselineFills.some(b=>b.id===f.id)||!Number.isFinite(f.quantity)||f.quantity<=0||
        !Number.isFinite(f.fee)||!Number.isFinite(f.realizedPnl)))) throw new Error("多目标历史份额冻结无效");
    if (!Array.isArray(ledger.openings) || ledger.openings.length<2 || !Array.isArray(ledger.orderIds) ||
        !ledger.openings.some(order=>order.orderId===member.entryOrderId) ||
        new Set(ledger.openings.map(order=>order.orderId)).size!==ledger.openings.length ||
        new Set(ledger.orderIds).size!==ledger.orderIds.length || ledger.orderIds.some(id=>typeof id!=="string" || !id) ||
        ledger.openings.some(order=>!order.orderId || !Number.isFinite(order.quantity) || order.quantity<=0 || !ledger.orderIds.includes(order.orderId)) ||
        !poolNear(ledger.openings.reduce((sum,order)=>sum+order.quantity,0),member.entryQuantity) ||
        !Number.isFinite(ledger.remainingOpenFee) || !Number.isFinite(ledger.logicalRealizedPnl)) throw new Error("合并仓位多笔入场凭据无效");
  }
}

export function validatePositionPoolPlan(plan: PositionPoolClosePlan) {
  validatePositionPoolSnapshot(plan);
  if (plan.members.filter(member => member.positionUid === plan.targetPositionUid).length !== 1) throw new Error("合并仓位目标不唯一");
}

/** A single untouched position stays on the existing settlement path. */
export async function freezePositionPoolClose(db: Client, client: PoolClient, target: Row): Promise<PositionPoolClosePlan | undefined> {
  const symbol = String(target.symbol), side = String(target.side) as "long" | "short", uid = String(target.position_uid);
  const rows = await poolPositions(db, symbol, side);
  if (!rows.some(row => row.position_uid === uid)) throw new Error("合并仓位目标已变化");
  await initQuantStorage(db);
  const previous = await positionPoolHistory(db, symbol, [uid]);
  let hasMultiEntry = false;
  if (rows.length === 1 && !previous.length) {
    const added = (await db.execute({
      sql: `SELECT 1 FROM quant_order_intents WHERE environment=? AND symbol=? AND action='open' AND status='completed'
        AND json_extract(context_json,'$.position.position_uid')=? AND json_type(context_json,'$.positionAddition')='object' LIMIT 1`,
      args: [quantEnvironment().id, symbol, uid],
    })).rows.length > 0;
    const openCount = added ? 2 : Number((await db.execute({
      sql: "SELECT COUNT(*) AS n FROM trades WHERE position_uid=? AND symbol=? AND side=? AND type='open' AND status='filled'",
      args: [uid, symbol, side],
    })).rows[0]?.n ?? 0);
    hasMultiEntry = added || openCount > 1;
  }
  if (rows.length === 1 && !previous.length && !hasMultiEntry) return undefined;
  return { ...await freezePositionPoolSnapshot(db, client, rows, "close"), targetPositionUid: uid };
}

/** Shared entry/exit proof; caller holds the symbol lock. */
export async function freezePositionPoolSnapshot(db: Client, client: PoolClient, rows: Row[], purpose: "open" | "close" = "open"): Promise<PositionPoolSnapshot> {
  if (!rows.length) throw new Error("合并仓位快照缺少原始成员");
  const symbol = String(rows[0].symbol), side = String(rows[0].side) as "long" | "short";
  const previous = await positionPoolHistory(db, symbol, rows.map(row => String(row.position_uid)));
  const environment = quantEnvironment(); assertQuantEnvironment(environment.network, environment.id);
  previous.forEach(validatePositionPoolPlan);
  if (!client.getExecutionFills) throw new Error("合并仓位缺少逐笔成交接口");
  const queryStart = Math.min(...rows.map(row => Date.parse(String(row.opened_at))-60000), ...previous.map(plan => plan.startTime));
  const observedAt = Date.now();
  if (!Number.isFinite(queryStart)) throw new Error("合并仓位缺少有效开仓时间");
  const queried = checkedPoolFills(await client.getExecutionFills(`${symbol}_USDT`, { startTime: queryStart, endTime: observedAt }), symbol, side, queryStart, observedAt);
  const trades = (await db.execute({ sql: "SELECT * FROM trades WHERE symbol=? AND side=? AND status='filled'", args: [symbol, side] })).rows;
  const positions = purpose === "close"
    ? await readExitContractPositions(client, `${symbol}_USDT`)
    : await client.getPositions(2, { forceRefresh: true });
  const state = poolExchangeState(positions, symbol, side);
  const info = await client.getContractInfo(`${symbol}_USDT`), multiplier = Number(info.quantoMultiplier ?? info.quanto_multiplier);
  return provePoolSnapshotEvidence(db, { rows, previous, trades, environment, state, multiplier }, queried, observedAt);
}

export interface PoolSnapshotEvidence {
  rows: Row[];
  previous: PositionPoolClosePlan[];
  trades: Row[];
  environment: QuantEnvironment;
  state: ReturnType<typeof poolExchangeState>;
  multiplier: number;
}

/** Shared proof for a normal pre-submit snapshot and deferred emergency accounting. */
export async function provePoolSnapshotEvidence(db: Client, evidence: PoolSnapshotEvidence, queried: ExecutionFill[], observedAt: number): Promise<PositionPoolSnapshot> {
  const { rows, previous, trades, environment, state, multiplier } = evidence;
  const symbol = String(rows[0].symbol), side = String(rows[0].side) as 'long' | 'short';
  const { fills, startTime } = selectPoolLifetimeFills(rows, previous, queried);
  const openingSide = side === "long" ? "buy" : "sell";
  const allocated=new Map<string,Map<string,ExecutionFill>>();
  for(const orderId of new Set(fills.filter(f=>f.side!==openingSide).map(f=>f.orderId))) {
    if(trades.filter(t=>t.order_id===orderId&&t.type==="close").length<=1) continue;
    const journal=(await db.execute({sql:"SELECT * FROM quant_order_intents WHERE environment=? AND symbol=? AND order_id=? AND action='close' AND status='completed'",
      args:[environment.id,symbol,orderId]})).rows;
    if(journal.length!==1) throw new Error("多目标历史退出缺少唯一终态检查点");
    const intent=journal[0] as any,context=JSON.parse(String(intent.context_json)),request=JSON.parse(String(intent.request_json));
    const {validateMultiTargetExit}=await import("./multiTargetPoolExit");
    const multi=validateMultiTargetExit(context,request,environment.id,symbol);
    const orderTrades=trades.filter(t=>t.order_id===orderId&&t.type==="close");
    if(orderTrades.length!==multi.targets.length||multi.targets.some(t=>orderTrades.filter(r=>r.position_uid===t.positionUid).length!==1))
      throw new Error("多目标历史交易归属不完整");
    if(!context.poolExitCheckpoint) throw new Error("多目标历史退出缺少归属摘要");
    assertPoolExitCheckpoint(intent,context);
    const exits=fills.filter(f=>f.orderId===orderId);
    const quantity=exits.reduce((n,f)=>n+f.quantity,0);
    if(quantity>Math.abs(request.size)+1e-10) throw new Error("多目标历史成交超额");
    exits.forEach(f=>poolFillGross(f,multi.pool));
    const expected=allocatePoolExits(multi.pool.members.map(m=>({positionUid:m.positionUid,quantity:m.quantity,
      remainingOpenFee:poolMemberEntryFee(m,m.quantity)})),exits,[{orderId,members:multi.targets.map(t=>({
        positionUid:t.positionUid,quantity:t.quantity*quantity/Math.abs(request.size)}))}]).rows;
    const stored=(await db.execute({sql:"SELECT * FROM quant_exchange_fills WHERE environment=? AND contract=? AND order_id=?",
      args:[environment.id,`${symbol}_USDT`,orderId]})).rows;
    if(stored.length!==exits.length||exits.some(f=>!stored.some(r=>r.fill_id===f.id&&r.payload===JSON.stringify(f)&&
      r.position_uid===`pool:${intent.client_order_id}`&&r.type==="close"&&r.timestamp===f.timestamp&&r.risk_profile==="pool"&&
      poolNear(Number(r.pnl),expected.filter(a=>a.fill.id===f.id).reduce((n,a)=>n+a.pnl,0)))))
      throw new Error("多目标历史原始成交不一致");
    const actual=(await db.execute({sql:`SELECT a.* FROM quant_pool_fill_allocations a JOIN quant_exchange_fills f
      ON f.environment=a.environment AND f.contract=a.contract AND f.fill_id=a.fill_id WHERE f.environment=? AND f.contract=? AND f.order_id=?`,
      args:[environment.id,`${symbol}_USDT`,orderId]})).rows;
    if(actual.length!==expected.length||expected.some(a=>!actual.some(r=>r.fill_id===a.fill.id&&r.position_uid===a.positionUid&&
      r.risk_profile===multi.pool.members.find(m=>m.positionUid===a.positionUid)!.riskProfile&&
      poolNear(Number(r.quantity),a.quantity)&&poolNear(Number(r.fee),a.fee)&&poolNear(Number(r.gross_pnl),a.gross)&&poolNear(Number(r.pnl),a.pnl))))
      throw new Error("多目标历史分配凭据不一致");
    for(const a of expected) {
      if(!allocated.has(a.positionUid)) allocated.set(a.positionUid,new Map());
      allocated.get(a.positionUid)!.set(a.fill.id,{...a.fill,quantity:a.quantity,fee:a.fee,realizedPnl:a.gross});
    }
  }
  for (const fill of fills) {
    const matching = trades.filter(trade => trade.order_id === fill.orderId && trade.type === (fill.side === openingSide ? "open" : "close"));
    if ((matching.length !== 1 && !matching.every(t=>allocated.get(String(t.position_uid))?.has(fill.id))) || !matching.length || !matching[0].position_uid)
      throw new Error("合并仓位存在未归属或重复归属成交");
  }
  const members: PoolMember[] = [];
  for (const row of rows) {
    const own = trades.filter(trade => trade.position_uid === row.position_uid), opens = own.filter(trade => trade.type === "open"), closes = own.filter(trade => trade.type === "close");
    if (opens.length > 1) {
      if (row.exchange!==environment.exchange || String(row.opened_strategy||"").startsWith("multi_quant:") ||
          own.some(trade=>trade.symbol!==symbol || trade.side!==side || trade.risk_profile!==row.risk_profile || trade.time_horizon!==row.time_horizon ||
            !poolNear(Number(trade.leverage),Number(row.leverage)))) throw new Error("共享仓增仓账本与逻辑仓归属不一致");
      const orderIds=own.map(trade=>String(trade.order_id)), ownFills=fills.filter(fill=>orderIds.includes(fill.orderId))
        .map(fill=>allocated.get(String(row.position_uid))?.get(fill.id)??fill);
      const historicalGross=new Map<string,number>();
      for (const fill of ownFills.filter(fill=>fill.side!==openingSide)) {
        if (Number.isFinite(fill.realizedPnl)) { historicalGross.set(fill.id,fill.realizedPnl!);continue; }
        const journals=(await db.execute({sql:"SELECT context_json FROM quant_order_intents WHERE environment=? AND symbol=? AND order_id=? AND action='close' AND status='completed'",
          args:[environment.id,symbol,fill.orderId]})).rows;
        const prior=journals.length===1?JSON.parse(String(journals[0].context_json)).positionPool as PositionPoolClosePlan:undefined;
        if (!prior) throw new Error("历史增减仓缺少冻结交易所成本");
        validatePositionPoolPlan(prior);
        if(prior.targetPositionUid!==row.position_uid || prior.symbol!==symbol || prior.side!==side) throw new Error("历史增减仓成本归属不一致");
        historicalGross.set(fill.id,poolFillGross(fill,prior));
      }
      const openings=opens.map(trade=>({orderId:String(trade.order_id),quantity:Number(trade.quantity)}));
      const ledger=provePositionFillLedger({fills:ownFills,contract:`${symbol}_USDT`,side,entryOrderId:String(row.entry_order_id),
        openings,startTime,endTime:observedAt,multiplier,grossPnl:fill=>historicalGross.get(fill.id)??NaN});
      if (!poolNear(ledger.quantity,Number(row.quantity)) || !poolNear(ledger.entryPrice,Number(row.entry_price)) ||
          new Set(orderIds).size!==orderIds.length || opens.some(trade=>!poolNear(ledger.entries.get(String(trade.order_id))!.price,Number(trade.price))) ||
          closes.some(trade=>{const close=ledger.closeOrders.get(String(trade.order_id));return !close || !poolNear(close.quantity,Number(trade.quantity)) ||
            !poolNear(close.price,Number(trade.price)) || !poolNear(close.fee,Number(trade.fee)) || !poolNear(close.pnl,Number(trade.pnl));}))
        throw new Error("共享仓多笔入场与历史退出账本不一致");
      members.push({positionUid:String(row.position_uid),entryOrderId:String(row.entry_order_id),riskProfile:String(row.risk_profile),timeHorizon:String(row.time_horizon),
        quantity:ledger.quantity,entryQuantity:ledger.openedQuantity,entryPrice:ledger.entryPrice,leverage:Number(row.leverage),
        openFee:[...ledger.entries.values()].reduce((sum,entry)=>sum+entry.fee,0),
        entryLedger:{openings,orderIds,remainingOpenFee:ledger.remainingOpenFee,logicalRealizedPnl:[...ledger.accounted.values()].reduce((sum,item)=>sum+item.logicalPnl,0),
          ...(allocated.has(String(row.position_uid))?{allocatedFills:[...allocated.get(String(row.position_uid))!.values()].map(f=>({
            id:f.id,quantity:f.quantity,fee:f.fee,realizedPnl:f.realizedPnl!}))}:{})}});
      continue;
    }
    if (row.exchange !== environment.exchange || opens.length !== 1 || opens[0].order_id !== row.entry_order_id)
      throw new Error("合并仓位包含未核验账户或多次增仓，需先恢复入场归属");
    const entry = proveOpeningFills(fills, { orderId: String(row.entry_order_id), contract: `${symbol}_USDT`, side, startTime, endTime: observedAt, filledSize: Number(opens[0].quantity) });
    if (!poolNear(entry.price, Number(row.entry_price)) || !poolNear(entry.price, Number(opens[0].price))) throw new Error("逻辑入场成本与合并仓位成交不一致");
    for (const close of closes) {
      const executions = fills.filter(fill => fill.orderId === close.order_id && fill.side !== openingSide)
        .map(fill=>allocated.get(String(row.position_uid))?.get(fill.id)??fill);
      if (!executions.length || !poolNear(executions.reduce((sum, fill) => sum+fill.quantity, 0), Number(close.quantity)))
        throw new Error("合并仓位历史减仓缺少实际成交归属");
      let gross: number;
      if (executions.every(fill => Number.isFinite(fill.realizedPnl))) gross = executions.reduce((sum, fill) => sum+fill.realizedPnl!, 0);
      else {
        const journals = (await db.execute({ sql: "SELECT context_json FROM quant_order_intents WHERE environment=? AND symbol=? AND order_id=? AND action='close' AND status='completed'",
          args: [environment.id, symbol, String(close.order_id)] })).rows;
        const prior = journals.length === 1 ? JSON.parse(String(journals[0].context_json)).positionPool as PositionPoolClosePlan : undefined;
        if (!prior) throw new Error("历史减仓缺少冻结交易所成本，禁止按当前均价补算");
        validatePositionPoolPlan(prior);
        if (prior.targetPositionUid !== row.position_uid || prior.symbol !== symbol || prior.side !== side) throw new Error("历史减仓冻结成本归属不一致");
        gross = executions.reduce((sum, fill) => sum+poolFillGross(fill, prior), 0);
      }
      const actualPnl = gross-executions.reduce((sum, fill) => sum+fill.fee, 0)-entry.fee*Number(close.quantity)/entry.quantity;
      const closeFee=executions.reduce((sum,fill)=>sum+fill.fee,0)+entry.fee*Number(close.quantity)/entry.quantity;
      const closePrice=executions.reduce((sum,fill)=>sum+fill.quantity*fill.price,0)/Number(close.quantity);
      if (!poolNear(actualPnl, Number(close.pnl)) || !poolNear(closeFee,Number(close.fee)) || !poolNear(closePrice,Number(close.price)))
        throw new Error("合并仓位历史盈亏尚未按实际成交核验");
    }
    if (!poolNear(entry.quantity-closes.reduce((sum, trade) => sum+Number(trade.quantity), 0), Number(row.quantity))) throw new Error("合并仓位逻辑剩余数量与成交不一致");
    members.push({ positionUid: String(row.position_uid), entryOrderId: String(row.entry_order_id), riskProfile: String(row.risk_profile), timeHorizon: String(row.time_horizon),
      quantity: Number(row.quantity), entryQuantity: entry.quantity, entryPrice: entry.price, leverage: Number(row.leverage), openFee: entry.fee });
  }
  if (!poolNear(state.quantity, members.reduce((sum, member) => sum+member.quantity, 0)) || members.some(member => !poolNear(member.leverage, state.leverage)))
    throw new Error("同侧逻辑仓数量或共享杠杆与交易所不一致");
  const plan: PositionPoolSnapshot = { version: 1, environment, symbol, side, observedAt, startTime, multiplier,
    exchangeQuantity: state.quantity, exchangeEntryPrice: state.price, members, baselineFills: fills.map(fill => ({ id: fill.id, hash: poolFillDigest(fill) })) };
  validatePositionPoolSnapshot(plan); return plan;
}

export async function positionPoolHistory(db: Client, symbol: string, positionUids: string[]): Promise<PositionPoolClosePlan[]> {
  if (!(await db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='quant_order_intents'")).rows.length) return [];
  const history = (await db.execute({ sql: "SELECT context_json FROM quant_order_intents WHERE symbol=? AND action='close' AND json_extract(context_json,'$.positionPool') IS NOT NULL", args: [symbol] })).rows;
  const emergency = (await db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='quant_emergency_pool_plans'")).rows.length
    ? (await db.execute({sql:"SELECT p.payload FROM quant_emergency_pool_plans p JOIN quant_order_intents i ON i.client_order_id=p.client_order_id WHERE i.symbol=? AND i.action='close'",args:[symbol]})).rows : [];
  return [...history.map(row => JSON.parse(String(row.context_json)).positionPool as PositionPoolClosePlan),
    ...emergency.map(row => JSON.parse(String(row.payload)).plan as PositionPoolClosePlan)]
    .filter(plan => plan.members.some(member => positionUids.includes(member.positionUid)));
}

/** A settled pooled order may unblock reductions of its original members, while entries remain paused. */
export async function reconciledPositionPoolCloseHalt(db: Client, reason: string, position: Record<string, any>) {
  const match = /^(?:unknown_close_order|close_accounting_failed):.+:(q[a-f0-9]{24})$/.exec(reason);
  if (!match) return false;
  const row = (await db.execute({ sql: "SELECT * FROM quant_order_intents WHERE client_order_id=?", args: [match[1]] })).rows[0];
  if (!row || row.action !== "close" || row.symbol !== position.symbol || !["completed", "unfilled", "aborted"].includes(String(row.status))) return false;
  const plan = JSON.parse(String(row.context_json)).positionPool as PositionPoolClosePlan | undefined;
  if (!plan) return false;
  validatePositionPoolPlan(plan);
  if (row.environment !== plan.environment.id || row.execution !== plan.environment.network || plan.side !== position.side || plan.symbol !== position.symbol ||
      (await db.execute({ sql: "SELECT 1 FROM quant_order_intents WHERE symbol=? AND status NOT IN ('completed','unfilled','aborted') LIMIT 1", args: [position.symbol] })).rows.length) return false;
  return plan.members.some(member => member.positionUid === position.position_uid && member.entryOrderId === position.entry_order_id &&
    member.riskProfile === position.risk_profile && member.timeHorizon === position.time_horizon && position.exchange === plan.environment.exchange &&
    poolNear(member.entryPrice, Number(position.entry_price)) && poolNear(member.leverage, Number(position.leverage)) &&
    Number(position.quantity) > 0 && Number(position.quantity) <= member.quantity+1e-10);
}

export async function provePositionPoolClose(client: PoolClient, plan: PositionPoolClosePlan, orderId: string, quantity: number,
  committedFills?: ExecutionFill[]) {
  validatePositionPoolPlan(plan);
  if (!client.getExecutionFills) throw new Error("合并仓位缺少逐笔成交接口");
  const endTime = Date.now(), fills = checkedPoolFills(await client.getExecutionFills(`${plan.symbol}_USDT`, { startTime: plan.startTime, endTime }), plan.symbol, plan.side, plan.startTime, endTime);
  const unknown = newPoolFills(plan, fills), target = plan.members.find(member => member.positionUid === plan.targetPositionUid)!;
  const added = committedFills ? unknown.filter(fill => fill.orderId === orderId) : unknown;
  if (committedFills) {
    // A committed transaction is historical evidence. Later exchange changes belong to
    // a subsequent reconciliation, but cannot replace or extend the recorded executions.
    const boundary = Math.max(...committedFills.map(fill => fill.timestamp));
    if (!committedFills.length || committedFills.length !== added.length ||
        committedFills.some(fill => !added.some(actual => actual.id === fill.id && poolFillDigest(actual) === poolFillDigest(fill))) ||
        unknown.some(fill => fill.orderId !== orderId && fill.timestamp <= boundary))
      throw new Error("合并仓位已结算成交发生变化或后续变动边界不明确");
  }
  if (!added.length || !Number.isFinite(quantity) || quantity <= 0 || quantity > target.quantity+1e-10 ||
      added.some(fill => fill.orderId !== orderId || fill.side !== (plan.side === "long" ? "sell" : "buy")) ||
      !poolNear(added.reduce((sum, fill) => sum+fill.quantity, 0), quantity))
    throw new Error("合并仓位出现未归属变动或目标订单成交尚未齐全");
  if (!committedFills) {
    const state = poolExchangeState(await readExitContractPositions(client, `${plan.symbol}_USDT`), plan.symbol, plan.side);
    if (!poolNear(state.quantity, plan.exchangeQuantity-quantity) || (state.quantity > 0 &&
        (!poolNear(state.price, plan.exchangeEntryPrice) || !poolNear(state.leverage, target.leverage)))) throw new Error("合并仓位在委托期间出现其他变动");
  }
  const info = await client.getContractInfo(`${plan.symbol}_USDT`);
  if (!poolNear(Number(info.quantoMultiplier ?? info.quanto_multiplier), plan.multiplier)) throw new Error("合并仓位合约乘数发生变化");
  return poolCloseAccounting(plan, poolMemberFills(target,fills), added, quantity);
}

/** Accounting from already verified executions; batch callers separately prove complete exchange exposure. */
export function poolCloseAccounting(plan: PositionPoolClosePlan, baselineFills: ExecutionFill[], added: ExecutionFill[], quantity: number) {
  const target = plan.members.find(member => member.positionUid === plan.targetPositionUid)!;
  const entries=provePoolMemberEntries(plan,target,baselineFills);
  const entryFills=entries.flatMap(entry=>entry.fills);
  if (!added.length||quantity<=0||quantity>target.quantity+1e-10||
      !poolNear(added.reduce((sum,fill)=>sum+fill.quantity,0),quantity)) throw new Error('共享仓结算数量或原始成本不一致');
  const gross = added.reduce((sum,fill)=>sum+poolFillGross(fill,plan),0);
  const price = added.reduce((sum, fill) => sum+fill.quantity*fill.price, 0)/quantity;
  const fee = added.reduce((sum, fill) => sum+fill.fee, 0)+poolMemberEntryFee(target,quantity);
  const pnl = gross-fee;
  const logicalPnl = (plan.side === "long" ? price-target.entryPrice : target.entryPrice-price)*quantity*plan.multiplier-fee;
  return { fills: added, entryFills, entries, target, price, quantity, fee, pnl, logicalPnl,
    remaining: Math.max(0, target.quantity-quantity), timestamp: new Date(Math.max(...added.map(fill => fill.timestamp))).toISOString() };
}

/** Reprove every known entry and the remaining fee basis from the immutable pre-submit executions. */
export function provePoolMemberEntries(plan: PositionPoolSnapshot, member: PoolMember, fills: ExecutionFill[]) {
  if (!member.entryLedger) {
    const entry=proveOpeningFills(fills,{orderId:member.entryOrderId,contract:`${plan.symbol}_USDT`,side:plan.side,
      startTime:plan.startTime,endTime:Date.now(),filledSize:member.entryQuantity});
    if (!poolNear(entry.price,member.entryPrice) || !poolNear(entry.fee,member.openFee)) throw new Error("共享仓原始入场成本不一致");
    return [{orderId:member.entryOrderId,...entry}];
  }
  const own=poolMemberFills(member,fills);
  const observedOrders=new Set(own.map(fill=>fill.orderId));
  if (observedOrders.size!==member.entryLedger.orderIds.length || member.entryLedger.orderIds.some(id=>!observedOrders.has(id)))
    throw new Error("共享仓多笔入场历史订单凭据不完整");
  const ledger=provePositionFillLedger({fills:own,contract:`${plan.symbol}_USDT`,side:plan.side,entryOrderId:member.entryOrderId,
    openings:member.entryLedger.openings,startTime:plan.startTime,endTime:Date.now(),multiplier:plan.multiplier,
    grossPnl:(fill,expected)=>fill.realizedPnl??expected});
  if (own.length!==fills.length || !poolNear(ledger.quantity,member.quantity) || !poolNear(ledger.entryPrice,member.entryPrice) ||
      !poolNear(ledger.remainingOpenFee,member.entryLedger.remainingOpenFee) ||
      !poolNear([...ledger.entries.values()].reduce((sum,entry)=>sum+entry.fee,0),member.openFee) ||
      !poolNear([...ledger.accounted.values()].reduce((sum,item)=>sum+item.logicalPnl,0),member.entryLedger.logicalRealizedPnl))
    throw new Error("共享仓多笔入场成本或剩余手续费与冻结凭据不一致");
  return [...ledger.entries].map(([orderId,entry])=>({orderId,...entry}));
}

export function newPoolFills(plan: PositionPoolSnapshot, fills: ExecutionFill[]) {
  const baseline = new Map(plan.baselineFills.map(fill => [fill.id, fill.hash]));
  for (const [id, hash] of baseline) if (!fills.some(fill => fill.id === id && poolFillDigest(fill) === hash)) throw new Error("合并仓位原始成交凭据不完整或已变化");
  return fills.filter(fill => !baseline.has(fill.id));
}

export function assertPoolMembersUnchanged(plan: PositionPoolSnapshot, rows: Row[]) {
  if (rows.length !== plan.members.length || plan.members.some(member => {
    const row = rows.find(row => row.position_uid === member.positionUid);
    return !row || row.symbol !== plan.symbol || row.side !== plan.side || row.exchange !== plan.environment.exchange ||
      row.entry_order_id !== member.entryOrderId || row.risk_profile !== member.riskProfile || row.time_horizon !== member.timeHorizon ||
      !poolNear(Number(row.quantity), member.quantity) || !poolNear(Number(row.entry_price), member.entryPrice) || !poolNear(Number(row.leverage), member.leverage);
  })) throw new Error("原同侧逻辑仓位身份或数量发生变化");
}
