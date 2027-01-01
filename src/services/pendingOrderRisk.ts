import { quoteExpiresAt, withQuoteDeadline } from "../marketDiscovery/cost";
import { createHash } from "node:crypto";
import { exchangeIdentifier } from "../utils/exchangeIdentifier";

export type PendingOrderRisk = { id: string; contract: string; kind: string; reduceOnly: boolean;
  algo?: { side: string; positionSide: string; type: string; price: number; closePosition: boolean; status: string };
};
export type PendingOrderEvidence = { checkedAt: number; count: number; fingerprint: string };
const yes = (v: unknown) => v === true || v === "true";
const hedgeClose = (side: unknown, positionSide: unknown) =>
  (side === "sell" && positionSide === "long") || (side === "buy" && positionSide === "short");

export function binanceOrderReducesExposure(side: unknown, positionSide: unknown, reduceOnly: unknown): boolean {
  const action = String(side ?? "").toLowerCase();
  const leg = String(positionSide ?? "").toLowerCase();
  return hedgeClose(action, leg) || (leg === "both" && yes(reduceOnly));
}
function order(id: unknown, contract: unknown, kind: string, reduceOnly: boolean): PendingOrderRisk {
  if (typeof contract !== "string" || !contract.trim() || typeof kind !== "string" || !kind.trim()) throw new Error("挂单缺少合约或类型信息");
  return { id: exchangeIdentifier(id), contract, kind, reduceOnly };
}
function array(rows: unknown): any[] {
  if (!Array.isArray(rows)) throw new Error("挂单列表格式无效，不能确认风险占用");
  return rows;
}
function unique(rows: PendingOrderRisk[], scopeRegularByContract = false) {
  const ids = new Set<string>();
  for (const r of rows) {
    // Binance numbers regular orders per contract. Keep strict paging checks for other adapters.
    const key = scopeRegularByContract && r.kind === "regular"
      ? JSON.stringify([r.kind, restingContract(r.contract) ?? r.contract, r.id])
      : `${r.kind}:${r.id}`;
    if (ids.has(key)) throw new Error("挂单分页出现重复编号，不能确认完整性");
    ids.add(key);
  }
  return rows;
}

/** Read all symbols, including both regular and conditional orders. No cached empty result. */
export async function binancePendingOrderRisk(request: (path: string) => Promise<unknown>) {
  const result: PendingOrderRisk[] = [];
  // A triggered algo may disappear from its list and become a regular order between reads.
  for (const [path,kind] of [["/fapi/v1/openAlgoOrders","conditional"],["/fapi/v1/openOrders","regular"]]) {
    for (const r of array(await request(path))) {
      const side = String(r.side || "").toLowerCase(), pos = String(r.positionSide || "").toLowerCase();
      if (!["buy","sell"].includes(side) || !["both","long","short"].includes(pos)) throw new Error("Binance 挂单方向不可核验");
      const record = order(kind === "regular" ? r.orderId : r.algoId, r.symbol, kind,
        binanceOrderReducesExposure(side, pos, r.reduceOnly) ||
        (kind === "conditional" && yes(r.closePosition) && (pos === "both" || hedgeClose(side,pos))));
      if (kind === "conditional") record.algo = {
        side, positionSide: pos, type: String(r.orderType), price: Number(r.triggerPrice),
        closePosition: yes(r.closePosition), status: String(r.algoStatus),
      };
      result.push(record);
    }
  }
  return unique(result, true);
}

// OKX algo lists require ordType and have separate cursor namespaces.
export const OKX_PENDING_ALGO_TYPES = ["conditional","oco","trigger","move_order_stop","chase","twap","iceberg","smart_iceberg"] as const;
/** Entry only. Never carry a pending-order deadline into a reduction or a write. */
export async function boundedPendingRead<T>(read: () => Promise<T>): Promise<T> {
  const deadline = Math.min(quoteExpiresAt() ?? Infinity, Date.now() + 5000);
  if (Date.now() >= deadline) throw Error("quote_budget_expired");
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const value = await Promise.race([
      withQuoteDeadline(deadline, read),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(Error("quote_budget_expired")), deadline - Date.now());
      }),
    ]);
    if (Date.now() >= deadline) throw Error("quote_budget_expired");
    return value;
  } finally { clearTimeout(timer); }
}

export async function okxPendingOrderRisk(request: (path: string, params: Record<string,string>) => Promise<unknown>) {
  const result: PendingOrderRisk[] = [];
  // Read trigger parents before chase children, and every algo before the regular-order list.
  for (const kind of [...OKX_PENDING_ALGO_TYPES, "regular"]) {
    let after = "", complete = false;
    const seen = new Set<string>();
    for (let page=0;page<100;page++) {
      const rows=array(await request(kind==="regular"?"/api/v5/trade/orders-pending":"/api/v5/trade/orders-algo-pending",
        {instType:"SWAP",limit:"100",...(kind==="regular"?{}:{ordType:kind}),...(after?{after}:{})}));
      if(rows.length>100)throw new Error("OKX 挂单分页超过请求上限");
      for(const r of rows){
        const id=exchangeIdentifier(kind==="regular"?r.ordId:r.algoId);
        if(seen.has(id))throw new Error("OKX 挂单分页未前进或出现重复编号");
        seen.add(id);
        if(!["buy","sell"].includes(r.side)||!["net","long","short"].includes(r.posSide))throw new Error("OKX 挂单方向不可核验");
        result.push(order(id,r.instId,kind,
          hedgeClose(r.side,r.posSide) ||
          (r.posSide==="net"&&(yes(r.reduceOnly)||(kind!=="regular"&&Number(r.closeFraction)===1)))));
      }
      if(rows.length<100){complete=true;break;}
      after=exchangeIdentifier(kind==="regular"?rows.at(-1).ordId:rows.at(-1).algoId);
    }
    if(!complete)throw new Error("OKX 挂单分页超过自动核验上限");
  }
  return result;
}

export async function gatePendingOrderRisk(request: (conditional: boolean, params: {limit:number;offset:number}) => Promise<unknown>) {
  // Offset lists can shift when another order fills. Require two identical complete passes.
  const read=async()=>{
    const result:PendingOrderRisk[]=[];
    for(const conditional of [true,false]){
      let complete=false;
      for(let offset=0;offset<10000;offset+=100){
        const rows=array(await request(conditional,{limit:100,offset}));
        if(rows.length>100)throw new Error("Gate 挂单分页超过请求上限");
        for(const r of rows){
          const initial=conditional?r.initial:r;
          if(!initial||typeof initial!=="object")throw new Error("Gate 条件单缺少委托内容");
          const size=initial.size, auto=initial.autoSize??initial.auto_size;
          const zero=size!==null&&size!==undefined&&size!==""&&Number(size)===0;
          result.push(order(r.id,initial.contract,conditional?"conditional":"regular",
            yes(initial.isReduceOnly??initial.is_reduce_only)||yes(initial.reduceOnly??initial.reduce_only)||
            (zero&&(yes(initial.close)||yes(initial.isClose??initial.is_close)||["close_long","close_short"].includes(auto)))));
        }
        unique(result);
        if(rows.length<100){complete=true;break;}
      }
      if(!complete)throw new Error("Gate 挂单分页超过自动核验上限");
    }
    return result.sort((a,b)=>`${a.kind}:${a.id}`.localeCompare(`${b.kind}:${b.id}`));
  };
  const first=await read(),second=await read();
  if(JSON.stringify(first)!==JSON.stringify(second))throw new Error("Gate 挂单在核验期间变化，请等待下一轮");
  return second;
}

// A regular order ID does not identify a contract or a conditional order.
// Recognize the three USDT perpetual formats without stripping other product suffixes.
function restingContract(value: string) {
  const match = /^([A-Z0-9]+)(?:_?USDT|-USDT-SWAP)$/.exec(value.trim().toUpperCase());
  return match?.[1];
}

export class ManagedRestingOrders {
  private readonly contracts = new Map<string, Set<string>>();

  add(id: string, contract: string) {
    const base = restingContract(contract);
    if (!id || !base) return;
    const known = this.contracts.get(id) ?? new Set<string>();
    known.add(base);
    this.contracts.set(id, known);
  }

  has(id: string) { return this.contracts.has(id); }

  matches(order: PendingOrderRisk) {
    return order.kind === "regular" &&
      this.contracts.get(order.id)?.has(restingContract(order.contract) ?? "") === true;
  }
}

/** External opening orders have no verified strategy stop budget. Never guess it or cancel them. */
export async function assertPendingOrdersReduceOnly(
  client: {getPendingOrderRisk?:(options?: { entry?: boolean })=>Promise<PendingOrderRisk[]>},
  allowedOrders?: ManagedRestingOrders,
):Promise<PendingOrderEvidence>{
  if(!client.getPendingOrderRisk)throw new Error("交易所缺少完整挂单风险核验，暂停量化开仓");
  const rows=unique(array(await client.getPendingOrderRisk({ entry: true })), true);
  for(const r of rows){
    order(r.id,r.contract,r.kind,r.reduceOnly);
    if(r.reduceOnly!==true && !allowedOrders?.matches(r))throw new Error(`未成交委托 ${r.contract} ${r.kind}:${r.id} 不能确认为只减仓，暂停量化开仓`);
  }
  const sorted = rows.slice().sort((a,b) =>
    `${a.kind}:${a.id}`.localeCompare(`${b.kind}:${b.id}`) || a.contract.localeCompare(b.contract));
  return {checkedAt:Date.now(),count:rows.length,fingerprint:createHash("sha256").update(JSON.stringify(sorted)).digest("hex")};
}
