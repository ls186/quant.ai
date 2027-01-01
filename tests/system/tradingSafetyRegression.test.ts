import { seedConfiguredAccountHistory } from "../../src/database/accountHistorySeed";
import assert from "node:assert/strict";
import { mockNativeStops, stopDetails } from "./helpers/protectiveStops";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient } from "@libsql/client";
import { CREATE_TABLES_SQL } from "../../src/database/schema";
import { floorOrderQuantity, parseFilledOrder } from "../../src/utils/orderUtils";
import { tryAcquireTradeExecution } from "../../src/utils/tradeExecutionLock";
import { checkAccountSafety, ACCOUNT_HALT_KEY } from "../../src/services/accountSafety";
import { intrabarStopPrice } from "../../src/backtesting/intrabarStop";

async function main() {
  assert.equal(floorOrderQuantity(0.123, 0.01, 1), 0.12, "不得向上取整放大预算");
  assert.equal(floorOrderQuantity(0.009, 0.01, 1), 0, "预算不足一手时拒单");
  assert.equal(floorOrderQuantity(0.2, 0.01, 0.125), 0.12, "最大量也按步长向下取整");
  assert.equal(floorOrderQuantity(0.000000039, 1e-8, 1), 3e-8, "科学计数步长不得截断为整数");
  assert.equal(floorOrderQuantity(Number.NaN, 0.01, 1), 0);
  const folder = mkdtempSync(join(tmpdir(), "quant-safety-"));
  process.env.DATABASE_URL = `file:${join(folder, "test.db").replaceAll("\\", "/")}`;
  process.env.EXCHANGE = "binance";
  process.env.BINANCE_API_KEY = "offline-test";
  process.env.BINANCE_API_SECRET = "offline-test";
  process.env.BINANCE_USE_WEBSOCKET = "false";
  process.env.BINANCE_USE_TESTNET = "true";
  process.env.TRADING_STRATEGY = "balanced";
  process.env.RISK_COORDINATOR_MODE = "true";
  // 捕获意外联网；本测试的交易所客户端全部为模拟回报。
  globalThis.fetch = async () => { throw new Error("Offline test forbids network"); };
  const db = createClient({ url: process.env.DATABASE_URL });
  await db.executeMultiple(CREATE_TABLES_SQL);

  const { getInconsistentTradeReconciliations } = await import("../../src/utils/tradeReconciliation");
  const now = 10000;
  for (const [id, details] of [[1, { nextRepairAt: now + 1 }], [2, { nextRepairAt: now - 1 }], [3, { duplicateLogicalPositionDetected: true }], [4, {}]] as const) {
    await db.execute({
      sql: "INSERT INTO trade_reconciliations (id, order_id, symbol, side, type, internal_order_status, db_trade_status, exchange_position_status, local_position_status, consistent, details, created_at) VALUES (?,?,'BTC','long','close','unknown','unknown','open','open',0,?,?)",
      args: [id, "reconcile-" + id, JSON.stringify(details), new Date().toISOString()],
    });
  }
  assert.deepEqual((await getInconsistentTradeReconciliations(db, { repairDueAt: now })).map(row => row.id), [4, 2]);
  assert.deepEqual((await getInconsistentTradeReconciliations(db)).map(row => row.id), [1, 2, 3, 4]);
  await db.execute("DELETE FROM trade_reconciliations");
  assert.equal(parseFilledOrder({ status: "NEW", origQty: 10, executedQty: 0 }).filledSize, 0);
  assert.equal(parseFilledOrder({ status: "open", size: 10 }).filledSize, 0);
  const expiredPartial = parseFilledOrder({ status: "EXPIRED", origQty: 10, executedQty: 6 });
  assert.equal(expiredPartial.filledSize, 6);
  assert.equal(expiredPartial.isTerminal, true);
  assert.equal(parseFilledOrder({ status: "PARTIALLY_FILLED", executedQty: 6 }).isTerminal, false);

  const unlock = tryAcquireTradeExecution("BTC", true)!;
  assert.equal(tryAcquireTradeExecution("BTC_USDT", false), null);
  assert.equal(tryAcquireTradeExecution("ETH", true), null);
  const closeOther = tryAcquireTradeExecution("ETH", false)!;
  closeOther(); unlock();
  const unlockAgain = tryAcquireTradeExecution("BTC", false)!; unlockAgain();

  await seedConfiguredAccountHistory(db, 1000);
  const halted = await checkAccountSafety(db, { total: 1000, unrealisedPnl: -250 });
  assert.equal(halted?.closeRequired, true);
  assert.equal((await checkAccountSafety(db, { total: 1100, unrealisedPnl: 0 }))?.reason, halted?.reason, "反弹不能解除熔断");
  await db.execute({ sql: "DELETE FROM system_config WHERE key=?", args: [ACCOUNT_HALT_KEY] });
  await assert.rejects(() => checkAccountSafety(db, { total: "bad" }));

  assert.equal(intrabarStopPrice({ open: 100, high: 110, low: 90 }, 95, "long"), 95);
  assert.equal(intrabarStopPrice({ open: 90, high: 100, low: 85 }, 95, "long"), 90);
  assert.equal(intrabarStopPrice({ open: 110, high: 115, low: 100 }, 105, "short"), 110);

  const { BinanceClient } = await import("../../src/services/binanceClient");
  const mainnet: any = new BinanceClient("offline", "offline", false, false);
  let sent: any;
  mainnet.ensureModes = async () => {};
  mainnet.normalizeQuantity = async (_: string, qty: number) => qty;
  mainnet.limitedCcxt = async (_: string, callback: () => unknown) => callback();
  mainnet.signedFetch = async (path: string, params: any, method: string) => { assert.equal(path, "/fapi/v1/order"); assert.equal(method, "POST"); sent = params; return { orderId: "close-1" }; };
  await mainnet.placeOrder({ contract: "BTC_USDT", size: -0.0017, reduceOnly: true });
  assert.equal(sent.positionSide, "LONG");
  assert.equal(sent.reduceOnly, undefined);
  assert.equal(sent.quantity, 0.0017);
  mainnet.signedFetch = async (_: string, params: any) => { sent = params; return { algoId: "sl-1" }; };
  await mainnet.placeProtectiveStop("BTC_USDT", "short", 110);
  assert.equal(sent.side, "BUY");
  assert.equal(sent.positionSide, "SHORT");
  assert.equal(sent.closePosition, "true");
  assert.equal(sent.reduceOnly, undefined);

  const rawMarketClose = { symbol: "BTCUSDT", orderId: "7", side: "BUY", positionSide: "SHORT", type: "MARKET", origQty: "2", executedQty: "0" };
  const testnet = new BinanceClient("offline", "offline", true, false);
  (testnet as any).signedFetch = async () => [rawMarketClose, { ...rawMarketClose, orderId: "8", positionSide: "LONG" }];
  const testnetOrders = await testnet.getOpenOrders();
  assert.deepEqual(testnetOrders.map(row => [row.order_type, row.is_reduce_only]), [["market", true], ["market", false]]);
  mainnet.signedFetch = async (path: string) => { assert.equal(path, "/fapi/v1/openOrders"); return [rawMarketClose]; };
  const [mainnetOrder] = await mainnet.getOpenOrders();
  assert.equal(mainnetOrder.order_type, "market");
  assert.equal(mainnetOrder.is_reduce_only, true);
  const { GateClient } = await import("../../src/services/gateClient");
  const cachedGate: any = new GateClient("fixture", "fixture", true);
  let resolveOldGateRead!: (result: { body: unknown[] }) => void;
  let startOldGateRead!: () => void;
  const oldGateStarted = new Promise<void>(resolve => { startOldGateRead = resolve; });
  const oldGateResult = new Promise<{ body: unknown[] }>(resolve => { resolveOldGateRead = resolve; });
  const gatePosition = { contract: "BTC_USDT", size: "0.001" };
  cachedGate.futuresApi.listPositions = () => {
    startOldGateRead();
    return oldGateResult;
  };
  const oldGateRead = cachedGate.getPositions();
  await oldGateStarted;
  cachedGate.invalidatePositionsCache();
  cachedGate.futuresApi.listPositions = async () => ({ body: [gatePosition] });
  const refreshedGate = await cachedGate.getPositions(0, { forceRefresh: true });
  assert.deepEqual(refreshedGate.map(({ contract, size }: any) => ({ contract, size })), [gatePosition]);
  assert.equal(refreshedGate[0].exposure.quantityUnit, "contracts");
  resolveOldGateRead({ body: [] });
  await oldGateRead;
  assert.deepEqual(await cachedGate.getPositions(0), refreshedGate, "晚到的旧 Gate 查询不得覆盖交易后的快照");
  const gate: any = Object.create(GateClient.prototype);
  gate.settle = "usdt";
  gate.getContractInfo = async () => ({ orderSizeMin: 1, orderSizeMax: 1000, marketOrderSizeMax:1000, lotSize:1 });
  gate.getFuturesAccount = async () => ({ inDualMode: true });
  let gateAttempts = 0;
  gate.futuresApi = {
    createFuturesOrder: async (_: string, body: any) => {
      gateAttempts++; assert.equal(body.reduceOnly, true);
      throw { message: "insufficient", response: { body: { label: "INSUFFICIENT_AVAILABLE" } } };
    },
    createPriceTriggeredOrder: async (_: string, body: any) => { sent = body; return { body: { id: "g-sl" } }; },
  };
  await assert.rejects(() => gate.placeOrder({ contract: "BTC_USDT", size: -10, price: 0, reduceOnly: true }));
  assert.equal(gateAttempts, 1, "Gate 平仓失败不得重试普通反向开仓");
  await gate.placeProtectiveStop("BTC_USDT", "long", 95);
  assert.equal(sent.initial.autoSize, "close_long");
  assert.equal(sent.initial.reduceOnly, true);
  assert.equal(sent.trigger.rule, 2);
  const { OkxClient } = await import("../../src/services/okxClient");
  const okx: any = Object.create(OkxClient.prototype);
  okx.request = async (_method: string, _url: string, query: any, body: any) => { assert.equal(query, undefined); sent = body; return [{ algoId: "ok-sl", sCode: "0" }]; };
  await okx.placeProtectiveStop("BTC_USDT", "short", 105);
  assert.equal(sent.posSide, "short");
  assert.equal(sent.side, "buy");
  assert.equal(sent.closeFraction, "1");
  assert.equal(sent.slOrdPx, "-1");

  const { createExchangeClient } = await import("../../src/services/exchangeClient");
  const client: any = createExchangeClient();
  let exchangeQty = 10;
  let fill = 6;
  let failQuery = false;
  let orderSequence = 0;
  const submittedOrders = new Map<string, {contract:string;size:number;filled:number}>();
  let feeReads = 0;
  let feeUnavailable = true;
  const exchangePositions = () => exchangeQty > 0 ? [{ contract: "BTC_USDT", size: String(exchangeQty), entryPrice: "100", markPrice: "100", leverage: "5", positionSide: "LONG" }] : [];
  Object.assign(client, {
    getPositions: async () => exchangePositions(),
    getFuturesAccount: async () => ({ total: "1000", available: "900", unrealisedPnl: "0" }),
    getContractInfo: async () => ({ quantoMultiplier: 1, orderSizeMin: 0.001, orderSizeMax: 1000, lotSize: 0.001, marketOrderSizeMax:1000, priceTick: 0.01 }),
    getFeeRates: async () => { feeReads++; if (feeUnavailable) throw new Error("fee service unavailable"); return { maker: 0.0002, taker: 0.0005 }; },
    placeOrder: async (params: any) => { assert.equal(params.reduceOnly, true); exchangeQty -= fill;
      const id = `o${++orderSequence}`; submittedOrders.set(id, {contract:params.contract,size:Number(params.size),filled:fill});
      return { id, status: "open" }; },
    getOrder: async (id:string) => { if (failQuery) throw new Error("simulated timeout");
      const order=submittedOrders.get(id); assert(order);
      return {id,contract:order.contract,status:"cancelled",size:String(order.size),filled:order.filled,
        left:String(Math.sign(order.size)*(Math.abs(order.size)-order.filled)),fill_price:100}; },
    getOpenOrders: async () => [],
    getOpenConditionalOrders: async () => [],
  });
  await db.execute({
    sql: "INSERT INTO positions(position_uid,symbol,side,quantity,entry_price,current_price,liquidation_price,unrealized_pnl,leverage,entry_order_id,opened_at,risk_profile,time_horizon) VALUES('p1','BTC','long',10,100,100,50,0,5,'entry',?,'medium_term','medium_term')",
    args: [new Date().toISOString()],
  });
  const { closePositionTool } = await import("../../src/tools/trading/tradeExecution");
  client.getPositions = async () => [...exchangePositions(), {
    contract: "BTC_USDT", size: "1", entryPrice: "100", markPrice: "100", leverage: "5", positionSide: "SHORT",
  }];
  const ambiguous: any = await closePositionTool.execute!({ symbol: "BTC", percentage: 100, force: true });
  assert.equal(ambiguous.reasonCode, "ambiguous_position", "仅凭 symbol 无法确认双向仓位的目标");
  assert.equal(orderSequence, 0, "目标有歧义时不得提交订单");
  client.getPositions = async () => exchangePositions();
  const partial: any = await closePositionTool.execute!({ symbol: "BTC", positionUid: "p1", percentage: 100, force: true });
  assert.equal(partial.success, true, JSON.stringify(partial));
  assert.equal(feeReads, 1, "手续费服务失败不应阻止平仓，且每笔只查询一次费率");
  assert.equal(Number(partial.pnl), -0.6);
  assert.equal((await db.execute("SELECT status FROM trades WHERE order_id='o1'")).rows[0].status, "filled", "IOC撤余量后已成交腿应记为filled");
  feeUnavailable = false;
  assert.equal(Number((await db.execute("SELECT quantity FROM positions WHERE position_uid='p1'")).rows[0].quantity), 4, "全平只成交6张必须保留4张");
  fill = 0;
  const zero: any = await closePositionTool.execute!({ positionUid: "p1", percentage: 100, force: true });
  assert.equal(zero.success, false);
  assert.equal(Number((await db.execute("SELECT quantity FROM positions WHERE position_uid='p1'")).rows[0].quantity), 4);
  failQuery = true;
  const unknown: any = await closePositionTool.execute!({ positionUid: "p1", percentage: 100, force: true });
  assert.equal(unknown.success, false);
  assert.equal(Number((await db.execute("SELECT quantity FROM positions WHERE position_uid='p1'")).rows[0].quantity), 4);
  assert.equal((await checkAccountSafety(db, { total: 1000, unrealisedPnl: 0 }))?.closeRequired, false);
  assert.ok(unknown.quantOrderIntentId, "旧路径响应不确定也必须保留可恢复订单 ID");
  const { pendingQuantOrders } = await import("../../src/quant/orderJournal");
  assert.ok((await pendingQuantOrders(db, "BTC")).some(row => row.client_order_id === unknown.quantOrderIntentId));
  failQuery = false;
  const { recoverQuantOrders } = await import("../../src/quant/orderRecovery");
  const recovered = await recoverQuantOrders(db, client);
  assert.ok(recovered.some(row => row.id === unknown.quantOrderIntentId && row.status === "unfilled"),
    "恢复使用原订单的终态凭据，零成交保留原仓");


  await db.execute({ sql: "DELETE FROM system_config WHERE key=?", args: [ACCOUNT_HALT_KEY] });
  failQuery = false;
  fill = 4;
  await db.execute("UPDATE positions SET stop_loss=101 WHERE position_uid='p1'");
  const { startStopLossMonitor, runStopLossCheck, stopStopLossMonitor } = await import("../../src/scheduler/stopLossMonitor");
  startStopLossMonitor();
  const intents = await runStopLossCheck(exchangePositions());
  stopStopLossMonitor();
  assert(intents.some(intent => intent.reasonCode === "hard_stop"), "balanced 新仓也必须即时触发固定止损");
  assert.equal((await db.execute("SELECT * FROM positions WHERE position_uid='p1'")).rows.length, 0);

  await db.execute({ sql: "INSERT INTO positions(position_uid,symbol,side,quantity,entry_price,current_price,liquidation_price,unrealized_pnl,leverage,entry_order_id,opened_at,risk_profile,time_horizon,profit_target) VALUES('scalp-tp','BTC','long',1,99,100,50,0,2,'entry',?,'scalp','scalp',99.5)", args: [new Date().toISOString()] });
  exchangeQty = 1; fill = 1;
  startStopLossMonitor();
  const scalpIntents = await runStopLossCheck(exchangePositions());
  stopStopLossMonitor();
  assert(scalpIntents.some(intent => intent.reasonCode === "scalp_take_profit_price"), "新开 scalp 仓止盈不能被软止损开关或最低持仓时间阻挡");
  assert.equal((await db.execute("SELECT * FROM positions WHERE position_uid='scalp-tp'")).rows.length, 0);

  const { quantEnvironment } = await import("../../src/quant/environment");
  const environment = quantEnvironment();
  await db.execute({ sql: "INSERT OR REPLACE INTO system_config(key,value,updated_at) VALUES('quant:execution_environment',?,?)", args: [JSON.stringify(environment),new Date().toISOString()] });
  const quantNote = JSON.stringify({multiQuant:{signalId:"signal:quant-audit",environment,execution:"testnet",strategy:"range_reversion",version:2,ruleProfile:"selective",maxHoldingHours:1}});
  await db.execute({sql:"INSERT INTO positions(position_uid,symbol,side,quantity,entry_price,current_price,liquidation_price,unrealized_pnl,leverage,entry_order_id,opened_at,risk_profile,time_horizon,intent_note,opened_strategy) VALUES('quant-audit','BTC','long',2,100,100,50,0,2,'quant-entry',?,'scalp','scalp',?,'multi_quant:range_reversion:v2')",args:[new Date().toISOString(),quantNote]});
  await db.execute("UPDATE positions SET exchange='binance' WHERE position_uid='quant-audit'");
  await db.execute({ sql: "INSERT INTO trades(order_id,symbol,position_uid,side,type,price,quantity,leverage,fee,timestamp,status,risk_profile,time_horizon) VALUES('quant-entry','BTC','quant-audit','long','open',100,2,2,0.1,?,'filled','scalp','scalp')", args: [new Date().toISOString()] });
  const actualFills: any[] = [{ id:"quant-fill-entry",orderId:"quant-entry",contract:"BTC_USDT",positionSide:"long",side:"buy",quantity:2,price:100,fee:0.1,feeCurrency:"USDT",timestamp:Date.now() }];
  const originalPlace = client.placeOrder;
  client.placeOrder = async (params: any) => { const order = await originalPlace(params);
    actualFills.push({ ...actualFills[0],id:`quant-fill-${order.id}`,orderId:order.id,side:"sell",quantity:fill,fee:0.05,realizedPnl:0,timestamp:Date.now() }); return order; };
  client.getExecutionFills = async () => actualFills;
  Object.assign(client, mockNativeStops("quant-stop"));
  const { addPositionTool } = await import("../../src/tools/trading/tradeExecution");
  const ordersBeforeQuantAdd = orderSequence;
  const quantAdd = await addPositionTool({symbol:"BTC",side:"long",qty:1,positionUid:"quant-audit"});
  assert.equal(quantAdd.reasonCode,"quant_pyramiding_disabled");
  assert.equal(orderSequence,ordersBeforeQuantAdd,"量化仓不能经通用加仓扩大预算");
  exchangeQty=2;fill=1;
  assert.equal((await closePositionTool.execute!({positionUid:"quant-audit",percentage:100,force:true}) as any).success,true);
  const reduced = await db.execute("SELECT * FROM quant_events WHERE status='reduced'");
  assert.equal(reduced.rows.length,1);
  assert.equal(JSON.parse(String(reduced.rows[0].payload)).remaining,1);
  assert.equal((await closePositionTool.execute!({positionUid:"quant-audit",percentage:100,force:true}) as any).success,true);
  const quantClosed = await db.execute("SELECT * FROM quant_events WHERE status='closed'");
  assert.equal(quantClosed.rows.length,1);
  assert.equal(JSON.parse(String(quantClosed.rows[0].payload)).signalId,"signal:quant-audit");
  assert.equal((await db.execute("SELECT * FROM positions WHERE position_uid='quant-audit'")).rows.length,0);
  client.placeOrder = originalPlace;

  const { setRiskOverrides, getEffectiveRiskParams } = await import("../../src/services/riskConfigService");
  const { applyPositionProfileToParams, getPositionStopLossThreshold } = await import("../../src/utils/positionProfiles");
  const { getStrategyParams, getTradingStrategy } = await import("../../src/agents/tradingAgent");
  setRiskOverrides("BTC", { stopLoss: { low: -1, mid: -1, high: -1 }, monitoringConfig: { minHoldMs: { stopLoss: 0 } } });
  const effective = await getEffectiveRiskParams(applyPositionProfileToParams(getStrategyParams(getTradingStrategy()), "medium_term"), "BTC");
  assert.equal(getPositionStopLossThreshold("medium_term", 5, effective.stopLoss).threshold, -1);
  assert.equal(effective.monitoringConfig?.minHoldMs?.stopLoss, 0);

  await db.execute({ sql: "INSERT INTO positions(position_uid,symbol,side,quantity,entry_price,current_price,liquidation_price,unrealized_pnl,leverage,entry_order_id,opened_at,risk_profile,time_horizon,exchange,opened_strategy) VALUES('p2','BTC','long',5,100,100,50,0,5,'entry',?,'medium_term','medium_term','binance','llm_resting_limit')", args: [new Date().toISOString()] });
  exchangeQty = 5; fill = 2;
  const { closeAllPositions } = await import("../../src/scheduler/tradingLoop");
  assert.equal(await closeAllPositions("test_account_exit"), false, "账户清仓必须等待残仓清零");
  assert.equal(exchangeQty, 3);
  fill = 3;
  assert.equal(await closeAllPositions("test_account_exit"), true);
  assert.equal(exchangeQty, 0);
  assert.equal((await checkAccountSafety(db, { total: 1000, unrealisedPnl: 0 }))?.closeRequired, true, "清仓完成仍保持熔断");

  await db.execute({ sql: "DELETE FROM system_config WHERE key=?", args: [ACCOUNT_HALT_KEY] });
  await db.execute({ sql: "INSERT INTO positions(position_uid,symbol,side,quantity,entry_price,current_price,liquidation_price,unrealized_pnl,leverage,entry_order_id,opened_at,risk_profile,time_horizon) VALUES('accounting-close','BTC','long',5,100,100,50,0,5,'entry',?,'medium_term','medium_term')", args: [new Date().toISOString()] });
  exchangeQty = 5; fill = 2;
  const originalAccount = client.getFuturesAccount;
  client.getFuturesAccount = async () => { throw new Error("account read failed after fill"); };
  const failedAccounting: any = await closePositionTool.execute!({ positionUid: "accounting-close", percentage: 100, force: true });
  assert.equal(failedAccounting.success, false);
  const haltAfterFill = JSON.parse(String((await db.execute({ sql: "SELECT value FROM system_config WHERE key=?", args: [ACCOUNT_HALT_KEY] })).rows[0].value));
  assert(haltAfterFill.reason.startsWith("close_accounting_failed:"), "成交确认后的记账失败必须熔断等待核对");
  client.getFuturesAccount = originalAccount;
  const ordersBeforeRetry = orderSequence;
  const blockedRetry: any = await closePositionTool.execute!({ positionUid: "accounting-close", percentage: 100, force: true });
  assert.equal(blockedRetry.reasonCode, "close_reconciliation_required");
  assert.equal(orderSequence, ordersBeforeRetry, "未核对记账失败不得重复平仓");
  await db.execute({sql:"INSERT INTO positions(position_uid,symbol,side,quantity,entry_price,current_price,liquidation_price,unrealized_pnl,leverage,entry_order_id,opened_at,risk_profile,time_horizon) VALUES('unrelated-close','ETH','long',1,100,100,50,0,5,'eth-entry',?,'medium_term','medium_term')",args:[new Date().toISOString()]});
  const btcRemaining = exchangeQty;
  const btcPositions = client.getPositions;
  exchangeQty = 1;
  fill = 1;
  client.getPositions = async () => exchangePositions().map(position => ({ ...position, contract: "ETH_USDT" }));
  const unrelated: any = await closePositionTool.execute!({ positionUid: "unrelated-close", percentage: 100, force: true });
  assert.equal(unrelated.success, true, "BTC 待记账期间 ETH 仍允许独立减仓");
  assert.match((await checkAccountSafety(db, { total: 1000, unrealisedPnl: 0 }))?.reason || "", /^close_accounting_failed:BTC:/);
  exchangeQty = btcRemaining;
  client.getPositions = btcPositions;
  const settledLegacy = await recoverQuantOrders(db, client);
  assert.ok(settledLegacy.some(row => row.id === failedAccounting.quantOrderIntentId && row.status === "completed"), JSON.stringify(settledLegacy));
  assert.equal(Number((await db.execute("SELECT quantity FROM positions WHERE position_uid='accounting-close'")).rows[0]?.quantity), 3);
  assert.equal((await recoverQuantOrders(db, client)).some(row => row.id === failedAccounting.quantOrderIntentId), false);
  await db.execute("DELETE FROM positions WHERE position_uid='accounting-close'");
  await db.execute({ sql: "DELETE FROM system_config WHERE key=?", args: [ACCOUNT_HALT_KEY] });
  // 无本地记录的部分成交也只能执行一笔经确认的订单。
  exchangeQty = 5; fill = 2;
  const ordersBeforeOrphan = orderSequence;
  const orphanClose: any = await closePositionTool.execute!({ symbol: "BTC", side: "long", percentage: 100, force: true });
  assert.equal(orphanClose.success, true);
  assert.equal(orderSequence, ordersBeforeOrphan + 1, "残仓不得在同一流程中偷偷补发未核对订单");
  assert.equal(exchangeQty, 3);
  await db.execute("DELETE FROM positions");
  exchangeQty = 0;
  const { ensureNativeProtection } = await import("../../src/services/nativeProtection");
  await ensureNativeProtection(db, client);

  const { calculateAccumulatedFunding } = await import("../../src/scheduler/fundingRateMonitor");
  const history = [{ t: 2000000000, r: 0.005 }, { t: 2000000000, r: 0.005 }];
  const long = calculateAccumulatedFunding("BTC", "long", 1999999999000, history, "fund-long", 2000000001000);
  const short = calculateAccumulatedFunding("BTC", "short", 1999999999000, history, "fund-short", 2000000001000);
  assert.equal(long.accumulatedPercent, 0.5);
  assert.equal(short.accumulatedPercent, -0.5);
  assert.equal(long.settlementCount, 1, "结算去重且不等待开仓后8小时");

  exchangeQty = 4;
  let created = 0;
  let stopOpen = true;
  let stopPrice = 0;
  client.placeProtectiveStop = async (_c:string,_s:string,price:number) => { created++; stopOpen = true; stopPrice=price; return "native-1"; };
  client.isProtectiveStopOpen = async () => stopOpen;
  client.getProtectiveStop = async (contract:string,id:string) => stopDetails(contract,id,"long",stopPrice,stopOpen);
  client.cancelProtectiveStop = async () => { stopOpen = false; };
  await ensureNativeProtection(db, client);
  await ensureNativeProtection(db, client);
  assert.equal(created, 1, "已生效相同止损不能重复创建");
  exchangeQty = 0;
  await ensureNativeProtection(db, client);
  assert.equal(stopOpen, false, "真实仓位归零后撤掉旧保护单");
  exchangeQty = 4;
  const openStops = new Set<string>();
  const prices = new Map<string,number>();
  let cancelFailed = false;
  client.placeProtectiveStop = async (_c:string,_s:string,price:number) => { const id = `replace-${++created}`; openStops.add(id); prices.set(id,price); return id; };
  client.isProtectiveStopOpen = async (_contract:string, id:string) => openStops.has(id);
  client.getProtectiveStop = async (contract:string,id:string) => stopDetails(contract,id,"long",prices.get(id)!,openStops.has(id));
  client.cancelProtectiveStop = async (_contract:string, id:string) => {
    if (!cancelFailed) { cancelFailed = true; throw new Error("cancel timeout"); }
    openStops.delete(id);
  };
  await ensureNativeProtection(db, client);
  process.env.EXTREME_STOP_LOSS_PERCENT = "-20";
  await assert.rejects(ensureNativeProtection(db, client), /保留旧止损/);
  assert.equal(openStops.size, 1);
  assert.equal(cancelFailed, false);
  // Resume legacy cleanup after a replacement was already verified before restart.
  openStops.add("legacy-new");
  prices.set("legacy-new", 96);
  await db.execute(`UPDATE system_config SET value=json_set(value,'$.retiredIds',json_array(json_extract(value,'$.id')),
    '$.id','legacy-new','$.price',96) WHERE key='safety:native_stop:BTC_USDT:long'`);
  await assert.rejects(ensureNativeProtection(db, client), /cancel timeout/);
  assert.equal(openStops.size, 2, "撤旧失败仍保留新保护并跟踪旧单");
  await ensureNativeProtection(db, client);
  assert.equal(openStops.size, 1, "下轮重试清除旧保护");
  const tracked = await db.execute("SELECT value FROM system_config WHERE key LIKE 'safety:native_stop:%'");
  assert.deepEqual(JSON.parse(String(tracked.rows[0].value)).retiredIds, []);

  // Cross-channel resting order isolation for Multi-Quant pending-order recheck (pre-check & submission recheck)
  const { loadAllowedIsolatedRestingOrderIds } = await import("../../src/tools/trading/tradeExecution");
  const { assertPendingOrdersReduceOnly, binancePendingOrderRisk, ManagedRestingOrders } = await import("../../src/services/pendingOrderRisk");
  await db.execute(`CREATE TABLE IF NOT EXISTS llm_resting_orders (
    id TEXT PRIMARY KEY, environment TEXT NOT NULL, symbol TEXT NOT NULL, contract TEXT NOT NULL,
    side TEXT NOT NULL, order_id TEXT, limit_price REAL, quantity REAL, filled_quantity REAL DEFAULT 0,
    stop_loss REAL, owner TEXT, intent_note TEXT, status TEXT NOT NULL, expires_at TEXT
  )`);
  await db.execute(`CREATE TABLE IF NOT EXISTS tokenized_stock_resting_orders (
    id TEXT PRIMARY KEY, environment TEXT NOT NULL, execution_mode TEXT NOT NULL, symbol TEXT NOT NULL,
    contract TEXT NOT NULL, side TEXT NOT NULL, order_id TEXT, limit_price REAL NOT NULL, quantity REAL NOT NULL,
    leverage REAL NOT NULL, margin_usdt REAL NOT NULL, notional_usdt REAL NOT NULL, stop_loss REAL NOT NULL,
    invalidation_price REAL NOT NULL, runaway_price REAL NOT NULL, ttl_minutes INTEGER NOT NULL,
    expires_at TEXT NOT NULL, source TEXT NOT NULL, status TEXT NOT NULL
  )`);
  const envId = environment.id;
  await db.execute({
    sql: `INSERT INTO llm_resting_orders (id, environment, symbol, contract, side, order_id, limit_price, quantity, stop_loss, owner, status, expires_at) VALUES
      ('r-doge-4h', ?, 'DOGE', 'DOGE_USDT', 'short', '107630430262', 0.04653, 944, 0.04908, 'midterm_4h_trend', 'open', '2026-12-16T08:00:00Z'),
      ('r-hype-4h', ?, 'HYPE', 'HYPE_USDT', 'short', 'hype-same-4h', 65, 1, 68, 'midterm_4h_trend', 'open', '2026-12-16T08:00:00Z'),
      ('r-nostop',  ?, 'XRP',  'XRP_USDT',  'short', 'xrp-nostop',   0.76, 10, 0, 'midterm_4h_trend', 'open', '2026-12-16T08:00:00Z'),
      ('r-llm',     ?, 'ADA',  'ADA_USDT',  'long',  'ada-llm-1',    0.12, 10, 0.11, 'llm', 'open', '2026-12-16T08:00:00Z'),
      ('r-other',   'binance:live:other', 'BNB', 'BNB_USDT', 'short', 'bnb-other-env', 440, 0.1, 460, 'midterm_4h_trend', 'open', '2026-12-16T08:00:00Z')`,
    args: [envId, envId, envId, envId],
  });
  await db.execute({
    sql: `INSERT INTO tokenized_stock_resting_orders (id, environment, execution_mode, symbol, contract, side, order_id, limit_price, quantity, leverage, margin_usdt, notional_usdt, stop_loss, invalidation_price, runaway_price, ttl_minutes, expires_at, source, status) VALUES
      ('eq-nvda-1', ?, 'testnet', 'NVDAUSDT', 'NVDA_USDT', 'short', 'eq-rest-1', 120, 0.5, 2, 30, 60, 123, 123, 117, 120, '2026-12-16T08:00:00Z', 'us_equity', 'open'),
      ('eq-dry-1',  ?, 'dry_run', 'MSFTUSDT', 'MSFT_USDT', 'short', 'eq-dry-id', 430, 0.1, 2, 21.5, 43, 440, 440, 420, 120, '2026-12-16T08:00:00Z', 'us_equity', 'open')`,
    args: [envId, envId],
  });
  const allowedForHype = await loadAllowedIsolatedRestingOrderIds("HYPE", db);
  assert.equal(allowedForHype.has("107630430262"), true, "异币种 4H 中长线受控挂单应放行");
  assert.equal(allowedForHype.has("eq-rest-1"), true, "异币种美股永续受控挂单应放行");
  assert.equal(allowedForHype.has("hype-same-4h"), false, "同币种 4H 挂单禁止放行");
  assert.equal(allowedForHype.has("xrp-nostop"), false, "无止损挂单禁止放行");
  assert.equal(allowedForHype.has("ada-llm-1"), false, "非 4H 引擎普通 LLM 挂单禁止放行");
  assert.equal(allowedForHype.has("bnb-other-env"), false, "异环境挂单禁止放行");
  assert.equal(allowedForHype.has("eq-dry-id"), false, "dry_run 美股挂单禁止放行");
  await assertPendingOrdersReduceOnly({
    getPendingOrderRisk: async () => [
      { id: "107630430262", contract: "DOGEUSDT", kind: "regular", reduceOnly: false },
      { id: "eq-rest-1", contract: "NVDAUSDT", kind: "regular", reduceOnly: false },
      { id: "stop-sol", contract: "SOLUSDT", kind: "conditional", reduceOnly: true },
    ],
  }, allowedForHype);
  await assert.rejects(() => assertPendingOrdersReduceOnly({
    getPendingOrderRisk: async () => [
      { id: "hype-same-4h", contract: "HYPEUSDT", kind: "regular", reduceOnly: false },
    ],
  }, allowedForHype), /不能确认为只减仓/);
  await assert.rejects(() => assertPendingOrdersReduceOnly({
    getPendingOrderRisk: async () => [
      { id: "unknown-ext-999", contract: "ETHUSDT", kind: "regular", reduceOnly: false },
    ],
  }, allowedForHype), /不能确认为只减仓/);

  // Binance regular order IDs are per symbol. Both orders must be known individually.
  const sharedId = "9223372036854775801";
  const registered = new ManagedRestingOrders();
  registered.add(sharedId, "DOGE_USDT");
  registered.add(sharedId, "NVDA_USDT");
  const readPending = (...symbols: string[]) => binancePendingOrderRisk(async path =>
    path.endsWith("/openOrders") ? symbols.map(symbol => ({
      symbol, orderId: sharedId, side: "BUY", positionSide: "LONG",
    })) : []);
  const evidence = await assertPendingOrdersReduceOnly({
    getPendingOrderRisk: () => readPending("DOGEUSDT", "NVDAUSDT"),
  }, registered);
  assert.equal(evidence.count, 2);
  assert.equal((await assertPendingOrdersReduceOnly({
    getPendingOrderRisk: () => readPending("NVDAUSDT", "DOGEUSDT"),
  }, registered)).fingerprint, evidence.fingerprint);
  await assert.rejects(() => assertPendingOrdersReduceOnly({
    getPendingOrderRisk: () => readPending("DOGEUSDT", "ETHUSDT"),
  }, registered), /不能确认为只减仓/);
  await assert.rejects(() => readPending("DOGEUSDT", "DOGEUSDT"), /重复编号/);

  // An exchange order number alone is not evidence of ownership.
  for (const [contract, kind] of [["ETHUSDT", "regular"], ["NVDAUSDT", "conditional"]]) {
    await assert.rejects(() => assertPendingOrdersReduceOnly({
      getPendingOrderRisk: async () => [{ id: "eq-rest-1", contract, kind, reduceOnly: false }],
    }, allowedForHype), /不能确认为只减仓/);
  }
  for (const contract of ["DOGE_USDT", "DOGE-USDT-SWAP"]) {
    await assertPendingOrdersReduceOnly({
      getPendingOrderRisk: async () => [{ id: "107630430262", contract, kind: "regular", reduceOnly: false }],
    }, allowedForHype);
  }

  db.close();
  console.log("交易安全离线回归通过：主网参数、残仓、零/未知成交、熔断、互斥、资金费率、盘中止损、原生保护");
}

main().then(() => process.exit(0)).catch(error => { console.error(error); process.exit(1); });
