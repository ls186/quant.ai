import { fixtureMarkPrice } from "./helpers/markPrice";
import { bindRuntimeOwner } from "../../src/quant/environment";
import assert from "node:assert/strict";
import { stopDetails } from "./helpers/protectiveStops";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient } from "@libsql/client";
import { CREATE_TABLES_SQL } from "../../src/database/schema";
import { DEFAULT_QUANT_CONFIG, type QuantSignal } from "../../src/quant/strategies";
import { createQuantExitPolicy, freezeQuantExitRisk, quantExitAtPrice, quantExitInBar, readQuantExitPolicy } from "../../src/quant/exitPolicy";

Object.assign(process.env, { DATABASE_URL: `file:${join(mkdtempSync(join(tmpdir(), "quant-exit-policy-")), "test.db").replaceAll("\\", "/")}`,
  TRADING_ACCOUNT_ID: "quant-exit-policy-fixture",
  EXCHANGE: "binance", BINANCE_USE_TESTNET: "true", BINANCE_USE_WEBSOCKET: "false", TRADING_STRATEGY: "balanced",
  EXTREME_STOP_LOSS_PERCENT: "-30", RISK_COORDINATOR_MODE: "true" });
const now = Date.now();
const signal: QuantSignal = { strategy: "trend_pullback", version: 2, ruleProfile: "standard", symbol: "BTC", side: "long", barClose: now,
  expiresAt: now+60000, entry: 100, stopPct: 0.008, targetPct: 0.025, maxHoldingHours: 4, regime: "trend_up", edgeBps: 230, reason: "offline" };
const policy = createQuantExitPolicy(signal, { ...DEFAULT_QUANT_CONFIG, leverage: 20 }, 100);
assert(Math.abs(policy.stopPrice-99.85)<1e-10);
assert.equal(policy.strategyStopPrice, 99.2);
assert.equal(quantExitAtPrice(policy, 99.84, now, now+3600000)?.reason, "risk_stop");
assert.equal(quantExitAtPrice(policy, 102.5, now, now+3600000)?.reason, "take_profit");
assert.equal(quantExitAtPrice(policy, 102.5, now, now)?.reason, "max_holding");
const bar = { timestamp: now, open: 100, high: 104, low: 99 };
assert.equal(quantExitInBar(policy, bar, now+3600000)?.reason, "risk_stop", "OHLC ambiguity remains conservative");
assert.equal(quantExitInBar(policy, { ...bar, open: 98 }, now+3600000)?.price, 98, "Stops cannot fill at a better price through a gap");
assert.deepEqual(quantExitInBar(policy, bar, now), { price: 100, reason: "max_holding" }, "Expiry cannot read later extrema");
const short = createQuantExitPolicy({ ...signal, side: "short" }, { ...DEFAULT_QUANT_CONFIG, leverage: 50 }, 100);
assert(Math.abs(short.stopPrice-100.06)<1e-10);
assert.equal(quantExitAtPrice(short, 100.07, now, now+3600000)?.reason, "risk_stop");
assert.equal(quantExitAtPrice(short, 97.5, now, now+3600000)?.reason, "take_profit");
const frozen = freezeQuantExitRisk(signal);
process.env.EXTREME_STOP_LOSS_PERCENT = "-1";
assert.deepEqual(createQuantExitPolicy(signal, DEFAULT_QUANT_CONFIG, 100, 20, frozen), policy, "Saved risk context survives runtime edits");
process.env.EXTREME_STOP_LOSS_PERCENT = "-30";
assert.throws(() => readQuantExitPolicy(JSON.stringify({ multiQuant: { exitPolicy: { ...policy, protocol: 999 } } })), /版本/);
assert.equal(readQuantExitPolicy("中长周期候选复核：1h 趋势向上"),undefined);
assert.equal(readQuantExitPolicy(null),undefined);
assert.throws(()=>readQuantExitPolicy('{"multiQuant":'),/损坏/);
assert.throws(()=>readQuantExitPolicy('multiQuant corrupted'),/损坏/);

const db = createClient({ url: process.env.DATABASE_URL! });
await db.executeMultiple(CREATE_TABLES_SQL);
await bindRuntimeOwner(db);
// A legacy malformed adjustment setting must not disable frozen quant exits or trailing protection.
await db.batch([
  {sql:"INSERT INTO system_config(key,value,updated_at) VALUES('runtime:DYNREDUCE_BASE_PCT','broken',datetime('now'))",args:[]},
  {sql:"INSERT INTO system_config(key,value,updated_at) VALUES('runtime:PYRAMID_ENABLE_BREAKEVEN','broken',datetime('now'))",args:[]},
],"write");
const { createExchangeClient } = await import("../../src/services/exchangeClient");
const client: any = createExchangeClient();
const { closePositionTool } = await import("../../src/tools/trading/tradeExecution");
const { tradeExitContext } = await import("../../src/quant/exitContext");
const { runStopLossCheck, startStopLossMonitor, stopStopLossMonitor } = await import("../../src/scheduler/stopLossMonitor");
const originalClose = closePositionTool.execute;
let closes = 0, context: any;
(closePositionTool as any).execute = async (args: any) => { closes++; assert.equal(args.positionUid, "owned");
  context = tradeExitContext.getStore(); return { success: true, closedSize: 1, exitPrice: 99.84, pnl: -0.16 }; };
client.getPositions = async () => [{ contract: "BTC_USDT", size: "1", entryPrice: "100", markPrice: "99.84", leverage: "20", positionSide: "LONG" }];
await db.execute({ sql: `INSERT INTO positions(position_uid,symbol,quantity,entry_price,current_price,liquidation_price,unrealized_pnl,leverage,side,
  entry_order_id,opened_at,risk_profile,time_horizon,opened_strategy,intent_note,stop_loss,profit_target)
  VALUES('owned','BTC',1,100,99.84,50,-0.16,20,'long','entry',?,'scalp','scalp','multi_quant:trend_pullback:v2',?,?,?)`,
  args: [new Date(now).toISOString(), JSON.stringify({ multiQuant: { strategy: signal.strategy, exitPolicy: policy } }), policy.stopPrice, policy.targetPrice] });
try {
  startStopLossMonitor();
  const intents = await runStopLossCheck(await client.getPositions());
  assert.equal(closes, 1); assert(intents.some(i => i.reasonCode === "quant_risk_stop"));
  assert.equal(context.source, "stop_loss_monitor"); assert.equal(context.reason, "risk_stop");
  // Frozen multi_quant positions are isolated from generic ROI% trailing stops (single-owner exitPolicy),
  // while standard general positions retain generic trailing stop exits and provenance.
  const trailing = await import("../../src/scheduler/trailingStopMonitor");
  const { setRuntimeConfigOverrides } = await import("../../src/utils/runtimeConfig");
  const { actionCooldownTimestamps } = await import("../../src/utils/monitoring");
  setRuntimeConfigOverrides({MIN_HOLD_MS_TRAILING:"0",TRAILING_CONFIRMATION_CHECKS:"1"});
  await db.execute({sql:"UPDATE positions SET peak_pnl_percent=80,peak_pnl_at=?",args:[now-300000]});
  client.getFuturesCandles = async () => [];
  client.getFuturesTicker = async () => ({last:"100.2"});
  actionCooldownTimestamps.clear();
  trailing.startTrailingStopMonitor();
  try {
    const frozenResult = await trailing.runTrailingStopCheck(true, [{...(await client.getPositions())[0],markPrice:"100.2"}]);
    assert.equal(closes, 1, "Frozen multi_quant position must be isolated from generic trailingStopMonitor");
    assert.equal(frozenResult.some(i=>i.reasonCode==='trailing_stop'), false);

    // Temporarily verify a standard non-quant position still triggers generic trailing stop with full provenance
    await db.execute({
      sql: "UPDATE positions SET opened_strategy='ai-autonomous', intent_note='manual_swing', peak_pnl_percent=80, peak_pnl_at=? WHERE position_uid='owned'",
      args: [now - 300000],
    });
    actionCooldownTimestamps.clear();
    const result = await trailing.runTrailingStopCheck(true, [{...(await client.getPositions())[0],markPrice:"100.2"}]);
    assert.equal(closes,2); assert(result.some(i=>i.reasonCode==='trailing_stop'));
    assert.equal(context.source,'trailing_stop_monitor'); assert.equal(context.reason,'trailing_stop');
    assert.equal(context.metadata.peakPnlPercent,80);
    assert.equal((await db.execute("SELECT peak_pnl_at FROM positions")).rows[0].peak_pnl_at,now-300000);
  } finally {
    trailing.stopTrailingStopMonitor();
    await db.execute({
      sql: "UPDATE positions SET opened_strategy='multi_quant:trend_pullback:v2', intent_note=? WHERE position_uid='owned'",
      args: [JSON.stringify({ multiQuant: { strategy: signal.strategy, exitPolicy: policy } })],
    });
  }

  const { initQuantStorage } = await import("../../src/quant/storage");
  const { quantEnvironment } = await import("../../src/quant/environment");
  await initQuantStorage(db);
  const environment = quantEnvironment();
  const validationPolicy = createQuantExitPolicy({ ...signal, validation: "testnet_cadence", maxHoldingHours: 0.5 }, DEFAULT_QUANT_CONFIG, 100, 2);
  const validationNote = JSON.stringify({multiQuant:{strategy:signal.strategy,validation:"testnet_cadence",execution:"testnet",environment,exitPolicy:validationPolicy}});
  const opened = Date.now() - 120_000;
  await db.execute({sql:"UPDATE positions SET leverage=2,opened_at=?,intent_note=?,stop_loss=?,profit_target=? WHERE position_uid='owned'",
    args:[new Date(opened + 12_000).toISOString(),validationNote,validationPolicy.stopPrice,validationPolicy.targetPrice]});
  await db.execute({sql:`INSERT INTO trades(order_id,symbol,position_uid,side,type,price,quantity,leverage,fee,timestamp,status)
    VALUES('entry','BTC','owned','long','open',100,1,2,0.05,?,'filled')`,args:[new Date(opened + 11_000).toISOString()]});
  await db.execute({sql:`INSERT INTO quant_exchange_fills(environment,contract,fill_id,position_uid,order_id,payload,timestamp,risk_profile,type)
    VALUES(?,'BTC_USDT','fixture-fill','owned','entry',?,?,'scalp','open')`,args:[environment.id,JSON.stringify({id:"fixture-fill",orderId:"entry",
      contract:"BTC_USDT",quantity:1,price:100,fee:0.05,feeCurrency:"USDT",timestamp:opened,side:"buy",positionSide:"long",realizedPnl:0}),opened]});
  client.getContractInfo=async()=>({quantoMultiplier:1,priceTick:0.01});
  client.getFeeRates=async()=>({taker:0.0005,maker:0});
  client.getFundingPayments=async()=>[];
  const originalBook=client.getOrderBook;
  let bookCalls=0;
  client.getOrderBook=async () => {
    bookCalls++;
    return {exchangeTimestamp:Date.now(),bids:[{p:"100.5",s:"2"}],asks:[{p:"100.6",s:"2"}]};
  };
  try {
    const live = { ...(await client.getPositions())[0], leverage:"2", markPrice:"100.5" };
    const netExit=await runStopLossCheck([live]);
    assert(netExit.some(intent=>intent.reasonCode==="validation_net_profit"));
    assert.equal(context.reason,"validation_net_profit");
    assert.equal(context.positionBasis.positionUid,"owned");
    assert(context.metadata.validationProfit.netProfit>0.39);
    assert.equal(context.validationLimitPrice,100.16);
    assert(context.submitBefore > Date.now());
    assert.equal(bookCalls,1);
    await db.execute({sql:"UPDATE positions SET opened_at=? WHERE position_uid='owned'",args:[new Date(Date.now()-31*60_000).toISOString()]});
    const expiry=await runStopLossCheck([live]);
    assert(expiry.some(intent=>intent.reasonCode==="quant_max_holding"));
    assert.equal(context.reason,"max_holding");
    assert.equal(bookCalls,1,"Deadline exits must not wait for a profit quote");
  } finally {
    client.getOrderBook=originalBook;
    await db.execute({sql:"UPDATE positions SET leverage=20,opened_at=?,intent_note=?,stop_loss=?,profit_target=? WHERE position_uid='owned'",
      args:[new Date(now).toISOString(),JSON.stringify({multiQuant:{strategy:signal.strategy,exitPolicy:policy}}),policy.stopPrice,policy.targetPrice]});
  }
} finally { stopStopLossMonitor(); (closePositionTool as any).execute = originalClose; }
// A corrupted scalp deadline on one position must halt the account without skipping stops on the others.
{
  const closed: string[] = [];
  (closePositionTool as any).execute = async (args: any) => { closed.push(args.positionUid);
    return { success: true, closedSize: 1, exitPrice: 99.84, pnl: -0.16 }; };
  await db.execute({ sql: `INSERT INTO positions(position_uid,symbol,quantity,entry_price,current_price,liquidation_price,unrealized_pnl,leverage,side,
    entry_order_id,opened_at,risk_profile,time_horizon,opened_strategy,intent_note)
    VALUES('broken','ETH',1,100,100,50,0,20,'long','entry-broken',?,'scalp','scalp','scanner:scalp',?)`,
    args: [new Date(now).toISOString(), JSON.stringify({ scalpExit: { protocol: 1, maxHoldingHours: 0 } })] });
  const { actionCooldownTimestamps } = await import("../../src/utils/monitoring");
  actionCooldownTimestamps.clear();
  try {
    startStopLossMonitor();
    const intents = await runStopLossCheck([
      { contract: "ETH_USDT", size: "1", entryPrice: "100", markPrice: "100", leverage: "20", positionSide: "LONG" },
      ...(await client.getPositions()),
    ] as any);
    assert.deepEqual(closed, ["owned"], "Later positions are still stop-checked");
    assert(intents.some(i => i.reasonCode === "quant_risk_stop"));
    const { getAccountHalt } = await import("../../src/services/accountSafety");
    assert.match(String((await getAccountHalt(db))?.reason), /scalp_exit_policy:ETH/);
  } finally { stopStopLossMonitor(); (closePositionTool as any).execute = originalClose; }
}
const { initQuantStorage } = await import("../../src/quant/storage");
await initQuantStorage(db);
await db.execute({ sql: "INSERT INTO quant_paper_positions(id,symbol,strategy,side,entry,stop,target,quantity,margin,opened_at,expires_at,fee_bps,slippage_bps,status) VALUES('paper','BTC','trend_pullback','long',100,?,102.5,1,5,?,?,5,2,'open')",
  args: [policy.stopPrice, now, now+14400000] });
await db.execute({ sql: "INSERT INTO quant_events(id,symbol,strategy,bar_close,execution,status,payload,created_at) VALUES('paper','BTC','trend_pullback',?,'paper','opened',?,?)",
  args: [now, JSON.stringify({ exitPolicy: policy }),new Date(now).toISOString()] });
const { scannerMarketDataCache } = await import("../../src/services/scannerMarketDataCache");
const {quantSimulationSource}=await import("../../src/quant/simulationExecution");
scannerMarketDataCache.getMarkPrice=async(contract)=>fixtureMarkPrice(contract,99.84,quantSimulationSource());
scannerMarketDataCache.getTicker = async () => ({ price:99.84,bid:99.83,ask:99.85 } as any);
const { refreshQuantPaperPositions } = await import("../../src/quant/paperLifecycle");
assert.deepEqual((await refreshQuantPaperPositions()).errors, []);
assert.equal((await db.execute("SELECT reason FROM quant_events WHERE id='exit:paper'")).rows[0].reason, "risk_stop");
const { researchExit } = await import("../../src/quant/researchReplay");
assert.equal(researchExit({ ...bar, high:100.1,low:99.84,close:99.9,volume:1 },
  { side:"long",stop:policy.stopPrice,target:policy.targetPrice,expiresAt:now+14400000,exitPolicy:policy })?.reason, "risk_stop");
const { ensureNativeProtection } = await import("../../src/services/nativeProtection");
let nativePrice = 0;
client.getContractInfo = async () => ({ priceTick:0.01 });
client.findProtectiveStop = async () => null;
client.placeProtectiveStop = async (_c:string,_s:string,price:number) => { nativePrice=price;return "stop"; };
client.isProtectiveStopOpen = async () => true; client.cancelProtectiveStop = async () => {};
client.getProtectiveStop = async (contract:string,id:string) => stopDetails(contract,id,"long",nativePrice);
await ensureNativeProtection(db,client);
assert(nativePrice+1e-10 >= policy.stopPrice && nativePrice < policy.stopPrice+0.011, "Native protection cannot be looser than the frozen quant stop");
db.close();
console.log("PASS frozen high-leverage exits, long/short parity, gap/expiry precedence and actual monitor provenance");
process.exit(0);
