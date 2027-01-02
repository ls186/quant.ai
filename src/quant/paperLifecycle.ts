import { capturePaperDynamicObservation } from "./paperDynamicObservation";
import { startPaperAccountMonitor,stopPaperAccountMonitor } from "./paperAccountMonitor";
import { readPaperAccountHalt } from "./paperAccountStore";
import type { DynamicReduceObservation } from "./dynamicReduceEvent";
import { assertMarkPriceObservation,type MarkPriceObservation } from "../services/markPriceObservation";
import { startPaperFundingMonitor, stopPaperFundingMonitor } from "./paperFundingMonitor";
import { stopPaperReplay } from "./paperReplay";
import { capturePaperSoftObservation } from "./paperSoftObservation";
import type { SoftExitObservation } from "./exitEventState";
import { applyPaperExitEvent } from "./paperExitStateStore";
import { initQuantStorage, quantDb as db } from "./storage";
import { scannerMarketDataCache } from "../services/scannerMarketDataCache";
import { createSerialTaskScheduler, type SerialTaskScheduler } from "../utils/serialScheduler";
import { createLogger } from "../utils/loggerUtils";
import { quantExitAtPrice, readQuantExitPolicy } from "./exitPolicy";
import { quantSimulationSource } from "./simulationExecution";

const logger = createLogger({ name: "quant-paper", level: "info" });
let inflight: Promise<{ unrealizedLoss: number; errors: string[] }> | undefined;
let scheduler: SerialTaskScheduler | undefined;

/** Independent of entry scans and engine selection. Quotes represent the side consumed on exit. */
export function refreshQuantPaperPositions() {
	if (inflight) return inflight;
	inflight = (async () => {
		await initQuantStorage();
		const positions = await db.execute("SELECT p.*,e.payload AS entry_payload FROM quant_paper_positions p LEFT JOIN quant_events e ON e.id=p.id WHERE p.status='open'");
		if (positions.rows.length === 0) {
			scheduler?.updateInterval(60_000);
			return { unrealizedLoss: 0, errors: [] };
		}
		scheduler?.updateInterval(5_000);
		let unrealizedLoss = 0;
		const errors: string[] = [];
		const accountSource=quantSimulationSource();
		let accountExit=false;
		try{accountExit=Boolean(await readPaperAccountHalt(db,accountSource));}
		catch(error){const message=`纸面账户熔断读取失败: ${String(error)}`;errors.push(message);logger.warn(message);}
		for (const p of positions.rows) {
			try {
				const payload = JSON.parse(String(p.entry_payload || "{}"));
				const source = quantSimulationSource();
				if (payload.simulation && payload.simulation.source !== source) throw new Error("影子仓行情来源与开仓记录不一致，保留仓位等待原行情源恢复");
				const forceAccountExit=accountExit&&source===accountSource&&payload.simulation?.source===source;
				let quoteRequestedAt = Date.now();
				let ticker = await scannerMarketDataCache.getTicker(`${p.symbol}_USDT`, undefined, { maxAgeMs: 5000, includeTimestamp: true, requireBidAsk: true });
				let quoteObservedAt = ticker.observedAt ?? quoteRequestedAt;
				if (source !== quantSimulationSource()) throw new Error("影子仓退出读取期间行情来源发生变化");
				const long = p.side === "long";
				let raw = Number(ticker.price), bid = Number(ticker.bid), ask = Number(ticker.ask);
				if (![raw, bid, ask].every(n => Number.isFinite(n) && n > 0) || ask < bid) throw new Error("退出报价缺失或无效");
				let exit = (long ? bid : ask) * (1 + (long ? -1 : 1) * Number(p.slippage_bps) / 10000);
				const entry = Number(p.entry), quantity = Number(p.quantity);
				let fee = (entry + exit) * quantity * Number(p.fee_bps) / 10000;
				let pnl = (long ? exit - entry : entry - exit) * quantity - fee;
				const assertQuoteCurrent = () => {
					const at = Date.now();
					if (!Number.isSafeInteger(quoteObservedAt) || at < quoteObservedAt || at - quoteObservedAt >= 5000)
						throw new Error("纸面退出报价已过期，等待新行情后结算");
					if (source !== quantSimulationSource()) throw new Error("纸面退出结算期间行情来源变化");
				};
				if (![exit, pnl, fee].every(Number.isFinite)) throw new Error("影子仓结算数据无效");
				let now = Date.now();
				const policy = readQuantExitPolicy(JSON.stringify({ multiQuant: { exitPolicy: payload.exitPolicy } }));
                if(policy) {
                  const leverage=Number(payload.config?.leverage) || entry*quantity/Number(p.margin);
                  let dynamic:DynamicReduceObservation|undefined;
                  let soft:SoftExitObservation|undefined,mark:MarkPriceObservation|undefined;
                  let markTimer:ReturnType<typeof setTimeout>|undefined;
                  try {
                    mark=await Promise.race([scannerMarketDataCache.getMarkPrice(`${p.symbol}_USDT`),
                      new Promise<never>((_,reject)=>{markTimer=setTimeout(()=>reject(new Error("标记价读取超时")),2000);})]);
                    now=Date.now();assertMarkPriceObservation(mark,`${p.symbol}_USDT`,source,now);
                  }catch(error){mark=undefined;now=Date.now();const message=`${p.symbol}: 标记价不可用，保留固定退出: ${String(error)}`;errors.push(message);logger.warn(message);}
                  finally{clearTimeout(markTimer);}
                  let triggerPrice=mark?.price??raw;
                  // Existing fixed/pending full exits do not wait on optional market/config reads.
                  const stored=(await db.execute({sql:"SELECT state_json FROM quant_paper_exit_state WHERE position_id=?",args:[p.id]})).rows[0];
                  let state:any;
                  try{state=stored?JSON.parse(String(stored.state_json)):undefined;}catch{}
                  if(mark && !forceAccountExit && !quantExitAtPrice(policy,triggerPrice,now,Number(p.expires_at)) && !state?.pendingFullExitReason) {
                    try {soft=await capturePaperSoftObservation({symbol:String(p.symbol),side:long?"long":"short",entry,price:triggerPrice,
                      leverage,closedPercent:Number(state?.closedPercent??0),extremeStop:policy.extremeRoiPercent,source});}
                    catch(error){const message=`${p.symbol}: 软退出观察不可用: ${String(error)}`;errors.push(message);logger.warn(message);}
                    try {dynamic=await capturePaperDynamicObservation({symbol:String(p.symbol),side:long?"long":"short",entry,price:triggerPrice,leverage,source});}
                    catch(error){const message=`${p.symbol}: 动态退出观察不可用: ${String(error)}`;errors.push(message);logger.warn(message);}
                  }
                  now=Date.now();
                  // Optional market reads may outlive both the mark and the cached exit book.
                  // Refresh once, outside the write transaction; failed/slow refreshes never settle.
                  if (!Number.isSafeInteger(quoteObservedAt) || now < quoteObservedAt || now - quoteObservedAt >= 5000) {
                    quoteRequestedAt=Date.now();
                    ticker=await scannerMarketDataCache.getTicker(`${p.symbol}_USDT`,undefined,{maxAgeMs:0,includeTimestamp:true,requireBidAsk:true});
                    quoteObservedAt=ticker.observedAt??quoteRequestedAt;
                    raw=Number(ticker.price);bid=Number(ticker.bid);ask=Number(ticker.ask);
                    if(![raw,bid,ask].every(n=>Number.isFinite(n)&&n>0)||ask<bid)throw new Error("退出报价缺失或无效");
                    exit=(long?bid:ask)*(1+(long?-1:1)*Number(p.slippage_bps)/10000);
                    fee=(entry+exit)*quantity*Number(p.fee_bps)/10000;
                    pnl=(long?exit-entry:entry-exit)*quantity-fee;
                    if(![exit,pnl,fee].every(Number.isFinite))throw new Error("影子仓结算数据无效");
                  }
                  assertQuoteCurrent();
                  now=Date.now();
                  if(mark)try{assertMarkPriceObservation(mark,`${p.symbol}_USDT`,source,now);}
                  catch(error){mark=undefined;soft=undefined;dynamic=undefined;triggerPrice=raw;const message=`${p.symbol}: 标记价在软观察期间过期: ${String(error)}`;errors.push(message);logger.warn(message);}
                  if(source!==quantSimulationSource())throw new Error("纸面退出观察期间行情来源变化");
                  triggerPrice=mark?.price??raw;
                  const applied=await applyPaperExitEvent(db,{positionId:String(p.id),openedAt:Number(p.opened_at),observedAt:now,
                    entry,leverage,quantity,side:long?"long":"short",triggerPrice,priceSource:mark?"mark":"last",policy,expiresAt:Number(p.expires_at),soft,dynamic,accountExit:forceAccountExit,
                    priceEvidence:{protocol:1,contract:`${p.symbol}_USDT`,source,...(mark?{mark}:{fallback:"mark_unavailable" as const})}},
                    {exit,feeBps:Number(p.fee_bps),rules:payload.simulation?.rules},()=>{
                      assertQuoteCurrent();
                      if(mark)assertMarkPriceObservation(mark,`${p.symbol}_USDT`,source,Date.now());
                    });
                  if(!applied.applied || !applied.settlement)unrealizedLoss+=Math.max(0,-pnl);
                  else if(applied.settlement.remaining>0)unrealizedLoss+=Math.max(0,-pnl)*applied.settlement.remaining/quantity;
                  continue;
                }
				assertQuoteCurrent();
				const reason = forceAccountExit ? "account_exit" : policy ? quantExitAtPrice(policy, raw, now, Number(p.expires_at))?.reason
					: (long ? raw <= Number(p.stop) : raw >= Number(p.stop)) ? "stop_loss"
					: (long ? raw >= Number(p.target) : raw <= Number(p.target)) ? "take_profit"
					: now >= Number(p.expires_at) ? "max_holding" : undefined;
				if (!reason) { unrealizedLoss += Math.max(0, -pnl); continue; }
				await db.batch([
					{ sql: "UPDATE quant_paper_positions SET status='closed',pnl=?,closed_at=? WHERE id=? AND status='open'", args: [pnl, now, p.id] },
					{ sql: "INSERT INTO quant_events(id,symbol,strategy,bar_close,execution,status,reason,payload,created_at) SELECT ?,?,?,0,'paper','closed',?,?,? WHERE changes()=1",
						args: [`exit:${p.id}`, p.symbol, p.strategy, reason, JSON.stringify({ positionId: p.id, entry, exit, quantity, fee, pnl, stop: p.stop, target: p.target, exitPolicy: policy }), new Date(now).toISOString()] },
				], "write");
			} catch (error) {
				const message = `${p.symbol}: ${String(error)}`;
				errors.push(message);
				logger.warn(message);
			}
		}
		return { unrealizedLoss, errors };
	})().finally(() => { inflight = undefined; });
	return inflight;
}

export function startQuantPaperMonitor() {
    startPaperFundingMonitor();
    startPaperAccountMonitor();
	if (scheduler) return;
	scheduler = createSerialTaskScheduler({
		name: "quant-paper-exits", intervalMs: 5000,
		task: async () => { await refreshQuantPaperPositions(); },
		onError: error => logger.error("量化影子仓退出检查失败", error),
	});
	scheduler.start({ runImmediately: true });
}

export function stopQuantPaperMonitor() {
    stopPaperFundingMonitor();
    stopPaperAccountMonitor();
    stopPaperReplay();
	scheduler?.stop();
	scheduler = undefined;
}
