import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient } from "@libsql/client";
import { CREATE_TABLES_SQL } from "../../src/database/schema";
import { reconcileLogicalPositionsWithExchange } from "../../src/utils/tradeReconciliation";
import { ensureNativeProtection } from "../../src/services/nativeProtection";
import { nativeProtectionPrefix } from "../../src/services/nativeProtectionJournal";
import { syncAllCryptoNativeTakeProfits, nativeTakeProfitPrefix } from "../../src/services/nativeTakeProfit";
import { getAccountHalt } from "../../src/services/accountSafety";
import { isExternalObserveOnlyPosition } from "../../src/services/externalPositionPolicy";
import { parseBinanceUserDataPayload } from "../../src/services/binanceUserDataStream";
import { quantEnvironment } from "../../src/quant/environment";
import { stopDetails } from "./helpers/protectiveStops";
import { claimRestingFill, distinctFills, duplicateOpenOrder } from "../../src/services/fillOwnership";

async function main() {
  const folder = mkdtempSync(join(tmpdir(), "exchange-bidir-sync-"));
  const dbPath = join(folder, "test.db").replaceAll("\\", "/");
  Object.assign(process.env, {
    DATABASE_URL: `file:${dbPath}`,
    EXCHANGE: "binance",
    BINANCE_API_KEY: "fixture-key",
    BINANCE_API_SECRET: "fixture-secret",
    BINANCE_USE_TESTNET: "true",
    TOKENIZED_STOCK_CONTRACT_ENABLED: "true",
    TOKENIZED_STOCK_CONTRACT_EXECUTION_MODE: "testnet",
  });

  const db = createClient({ url: `file:${dbPath}` });
  await db.executeMultiple(CREATE_TABLES_SQL);

  // =========================================================================
  // 1. 加密外部新开仓（仅观测不干预）+ 补录开仓成交 + 不强挂止损/不熔断 + 同步外部止损止盈
  // =========================================================================
  let solExchangeStop: any = null;
  let solExchangeTp: any = null;
  let placedStopCount = 0;
  let placedTpCount = 0;
  const now = Date.now();
  const cryptoClient: any = {
    getPositions: async () => [
      { contract: "SOL_USDT", size: -2, positionSide: "short", entryPrice: 60.0, markPrice: 59.2, liqPrice: 95, unrealisedPnl: 1.6, leverage: 2 },
      // 同时模拟交易所存在一个美股永续外部新开仓 -> 加密对账与加密保护必须跳过不串表
      { contract: "NVDA_USDT", size: -0.5, positionSide: "short", entryPrice: 120.0, markPrice: 119.5, liqPrice: 180, unrealisedPnl: 0.25, leverage: 2 },
    ],
    getContractInfo: async () => ({ priceTick: 0.01, quantoMultiplier: 1 }),
    getExecutionFills: async (contract: string) => {
      if (contract === "SOL_USDT") {
        return [{ id: "f-sol-open-1", orderId: "ord-sol-ext-1", side: "sell", positionSide: "short", price: 60.0, quantity: 2, fee: 0.04, timestamp: now - 30_000 }];
      }
      return [];
    },
    findProtectiveStop: async (contract: string) => (contract === "SOL_USDT" ? solExchangeStop : null),
    getProtectiveStop: async (contract: string, id: string) => (contract === "SOL_USDT" && solExchangeStop?.id === id ? solExchangeStop : null),
    placeProtectiveStop: async () => { placedStopCount++; return "should-not-place"; },
    cancelProtectiveStop: async () => {},
    findNativeTakeProfit: async (contract: string) => (contract === "SOL_USDT" ? solExchangeTp : null),
    placeNativeTakeProfit: async () => { placedTpCount++; return "should-not-place-tp"; },
    cancelNativeTakeProfit: async () => {},
  };

  const fill = {id:"1",orderId:"test",quantity:1,price:2};
  assert.equal(distinctFills([fill,fill,{...fill,id:"2"}]).length,2);
  assert.throws(()=>distinctFills([fill,{...fill,quantity:2}]));
  await db.execute("CREATE TABLE IF NOT EXISTS llm_resting_orders(environment TEXT,symbol TEXT,status TEXT)");
  await db.execute({sql:"INSERT INTO llm_resting_orders(environment,symbol,status) VALUES(?,'SOL','open')",args:[quantEnvironment().id]});
  for (const state of ["open","preparing","uncertain"]) {
    await db.execute({sql:"UPDATE llm_resting_orders SET status=?",args:[state]});
    await reconcileLogicalPositionsWithExchange({dbClient: db,exchangeClient: cryptoClient});
    assert.equal((await db.execute("SELECT * FROM positions WHERE symbol='SOL'")).rows.length,0);
  }
  await db.execute("DROP TABLE llm_resting_orders");
  const recon1 = await reconcileLogicalPositionsWithExchange({ dbClient: db, exchangeClient: cryptoClient });
  assert.equal(recon1.length, 1, "Only crypto SOL should be reconciled into crypto positions (NVDA must stay isolated)");
  assert.equal(recon1[0].symbol, "SOL");

  const solRow = (await db.execute("SELECT * FROM positions WHERE symbol='SOL'")).rows[0] as any;
  assert.equal(solRow.source, "exchange_manual");
  assert.equal(solRow.opened_strategy, "exchange_manual");
  assert.equal(isExternalObserveOnlyPosition(solRow), true, "External open position must default to observe-only");

  const solOpenTrades = (await db.execute("SELECT * FROM trades WHERE symbol='SOL' AND type='open'")).rows;
  assert.equal(solOpenTrades.length, 1, "External open fill must be backfilled into trades");
  assert.equal(String((solOpenTrades[0] as any).order_id), "ord-sol-ext-1");
  const tx = await db.transaction("write");
  try {
    const claim = (qty:number)=>claimRestingFill(tx,solRow.exchange_position_key,"SOL","short","ord-sol-ext-1","owned",qty,60);
    await assert.rejects(claim(1),/ambiguous_resting_fill_owner/);
    await claim(2);
    assert.equal((await tx.execute("SELECT * FROM positions WHERE symbol='SOL'")).rows.length,0);
    assert.equal((await tx.execute("SELECT * FROM trades WHERE symbol='SOL'")).rows.length,0);
  } finally { await tx.rollback(); tx.close(); }
  await db.execute(`INSERT INTO positions(position_uid,symbol,quantity,entry_price,current_price,liquidation_price,unrealized_pnl,leverage,side,entry_order_id,opened_at,profit_target,source)
    VALUES ('owned','SOL',2,60,60,0,0,2,'short','ord-sol-ext-1','now',54,'llm')`);
  await db.execute(`INSERT INTO trades(position_uid,symbol,order_id,side,type,quantity,price,leverage,timestamp,status)
    VALUES ('owned','SOL','ord-sol-ext-1','short','open',2,60,2,'now','filled')`);
  assert.equal(await duplicateOpenOrder(db),"SOL");
  let canceled = false;
  await syncAllCryptoNativeTakeProfits(db,{...cryptoClient,findNativeTakeProfit:async()=>({id:"tp",active:true,triggerPrice:54}),cancelNativeTakeProfit:async()=>{canceled=true;}});
  assert.equal(canceled,false);
  await db.execute("DELETE FROM trades WHERE position_uid='owned'");
  await db.execute("DELETE FROM positions WHERE position_uid='owned'");
  assert.equal(await duplicateOpenOrder(db),undefined);

  // NVDA 不得串入加密表
  const nvdaInCrypto = (await db.execute("SELECT * FROM positions WHERE symbol='NVDA'")).rows;
  assert.equal(nvdaInCrypto.length, 0, "US equity contract must not leak into crypto positions table");

  // 跑原生保护与原生止盈 -> 仅观测仓无止损时不得强挂止损/止盈、不得熔断
  await ensureNativeProtection(db, cryptoClient);
  await syncAllCryptoNativeTakeProfits(db, cryptoClient);
  assert.equal(placedStopCount, 0, "Observe-only external position must NOT force-place native stop");
  assert.equal(placedTpCount, 0, "Observe-only external position must NOT force-place native TP");
  assert.equal(await getAccountHalt(db), null, "Observe-only external position without stop must NOT halt account");

  // 用户在币安 App 给该外部仓顺手挂了止损与止盈 -> 系统只读反向同步到本地展示
  solExchangeStop = stopDetails("SOL_USDT", "ext-sl-101", "short", 63.5);
  solExchangeTp = { id: "ext-tp-202", contract: "SOL_USDT", side: "short", triggerPrice: 54.0, active: true };
  await ensureNativeProtection(db, cryptoClient);
  await syncAllCryptoNativeTakeProfits(db, cryptoClient);
  const solAfterProt = (await db.execute("SELECT stop_loss, profit_target FROM positions WHERE symbol='SOL'")).rows[0] as any;
  assert.equal(Number(solAfterProt.stop_loss), 63.5, "External observe-only stop must sync from exchange");
  assert.equal(Number(solAfterProt.profit_target), 54.0, "External observe-only TP must sync from exchange");
  assert.equal(placedStopCount, 0);

  // =========================================================================
  // 2. 已有托管仓在币安 App 手动改止损/止盈 -> 反向同步认领，不触发熔断、不覆盖
  // =========================================================================
  await db.execute("DELETE FROM positions");
  await db.execute("DELETE FROM system_config");
  const envId = quantEnvironment().id;
  await db.execute({
    sql: `INSERT INTO positions (position_uid, exchange, exchange_position_key, symbol, side, quantity, entry_price, current_price,
            liquidation_price, unrealized_pnl, leverage, entry_order_id, opened_at, risk_profile, time_horizon,
            stop_loss, profit_target, source, opened_strategy)
          VALUES ('uid-eth-1', 'binance', 'binance:ETH:long', 'ETH', 'long', 1, 3000, 3050, 2000, 50, 2, 'ord-eth-1', ?, 'medium_term', 'medium_term', 2900, 3400, 'midterm_4h', 'midterm_4h_ema20_gtx')`,
    args: [new Date(now - 3600_000).toISOString()],
  });
  await db.execute({
    sql: "INSERT INTO system_config (key, value, updated_at) VALUES (?, ?, ?)",
    args: [`${nativeProtectionPrefix}ETH_USDT:long`, JSON.stringify({ id: "sl-old-1", price: 2900, contract: "ETH_USDT", side: "long", environment: envId, retiredIds: [] }), new Date().toISOString()],
  });
  await db.execute({
    sql: "INSERT INTO system_config (key, value, updated_at) VALUES (?, ?, ?)",
    args: [`${nativeTakeProfitPrefix}ETH_USDT:long`, JSON.stringify({ id: "tp-old-1", price: 3400, contract: "ETH_USDT", side: "long", environment: envId }), new Date().toISOString()],
  });

  // Pin the pre-edit protection target to 2900 independently of the current
  // disaster-stop profile. The user's replacement at 2850 is genuinely wider.
  await db.execute({
    sql: "UPDATE positions SET intent_note=? WHERE position_uid='uid-eth-1'",
    args: [JSON.stringify({ manualProtection: { source: "dashboard_manual", stopLoss: 2900 } })],
  });
  // 用户在币安 App 删旧重建为更宽止损 2850 与新止盈 3550
  let ethExStop: any = stopDetails("ETH_USDT", "sl-user-new-99", "long", 2850);
  let ethExTp: any = { id: "tp-user-new-88", contract: "ETH_USDT", side: "long", triggerPrice: 3550, active: true };
  let ethReplacedStop = 0;
  let ethReplacedTp = 0;
  const ethClient: any = {
    getPositions: async () => [{ contract: "ETH_USDT", size: 1, positionSide: "long", entryPrice: 3000, markPrice: 3050, liqPrice: 2000, unrealisedPnl: 50, leverage: 2 }],
    getContractInfo: async () => ({ priceTick: 0.01, quantoMultiplier: 1 }),
    // A replacement requires explicit terminal evidence for the old order.
    // A missing lookup alone must keep the previous protection under review.
    getProtectiveStop: async (_c: string, id: string) => id === "sl-old-1"
      ? stopDetails("ETH_USDT", id, "long", 2900, false)
      : (ethExStop?.id === id ? ethExStop : null),
    findProtectiveStop: async () => ethExStop,
    placeProtectiveStop: async () => { ethReplacedStop++; return "unexpected"; },
    cancelProtectiveStop: async () => {},
    findNativeTakeProfit: async () => ethExTp,
    placeNativeTakeProfit: async () => { ethReplacedTp++; return "unexpected"; },
    cancelNativeTakeProfit: async () => {},
  };

  await ensureNativeProtection(db, ethClient);
  await syncAllCryptoNativeTakeProfits(db, ethClient);
  assert.equal(await getAccountHalt(db), null, "User editing native SL on exchange must NOT halt account");
  assert.equal(ethReplacedStop, 0, "System must adopt user's new valid SL instead of overwriting");
  assert.equal(ethReplacedTp, 0, "System must adopt user's new TP instead of overwriting");
  const ethUpdated = (await db.execute("SELECT stop_loss, profit_target FROM positions WHERE position_uid='uid-eth-1'")).rows[0] as any;
  assert.equal(Number(ethUpdated.stop_loss), 2850, "Local stop_loss must reverse-sync to user's exchange SL 2850");
  assert.equal(Number(ethUpdated.profit_target), 3550, "Local profit_target must reverse-sync to user's exchange TP 3550");

  // 用户在币安 App 撤掉止盈单 -> 下一轮同步反向清空本地 profit_target
  await syncAllCryptoNativeTakeProfits(db, {...ethClient, findNativeTakeProfit:async()=>{throw Error("timeout");}});
  assert.equal(Number((await db.execute("SELECT profit_target FROM positions WHERE position_uid='uid-eth-1'")).rows[0].profit_target),3550);
  ethExTp = null;
  await syncAllCryptoNativeTakeProfits(db, ethClient);
  const ethTpCleared = (await db.execute("SELECT profit_target FROM positions WHERE position_uid='uid-eth-1'")).rows[0] as any;
  assert.equal(ethTpCleared.profit_target, null, "Cancelling TP on exchange must reverse-clear local profit_target");

  // =========================================================================
  // 3. 已有托管仓外部加仓 & 部分减仓 -> 同步数量 + 真实加权均价 + 补录流水
  // =========================================================================
  let ethQty = 1.5;
  let ethEntry = 3020;
  let ethFills: any[] = [
    { id: "f-add-1", orderId: "ord-eth-ext-add", side: "buy", positionSide: "long", price: 3060, quantity: 0.5, fee: 0.3, timestamp: now - 10_000 },
  ];
  const ethDeltaClient: any = {
    getPositions: async () => [{ contract: "ETH_USDT", size: ethQty, positionSide: "long", entryPrice: ethEntry, markPrice: 3050, liqPrice: 2100, unrealisedPnl: 45, leverage: 2 }],
    getContractInfo: async () => ({ priceTick: 0.01, quantoMultiplier: 1 }),
    getExecutionFills: async () => ethFills,
  };
  await reconcileLogicalPositionsWithExchange({ dbClient: db, exchangeClient: ethDeltaClient });
  const ethAfterAdd = (await db.execute("SELECT quantity, entry_price FROM positions WHERE position_uid='uid-eth-1'")).rows[0] as any;
  assert.equal(Number(ethAfterAdd.quantity), 1.5);
  assert.equal(Number(ethAfterAdd.entry_price), 3020, "External add must sync exchange weighted average entry price");
  const addTrade = (await db.execute("SELECT * FROM trades WHERE order_id='ord-eth-ext-add' AND type='open'")).rows;
  assert.equal(addTrade.length, 1, "External add fill must be backfilled into trades");

  // 再在交易所部分减仓 1.5 -> 1.0
  ethQty = 1.0;
  ethFills = [
    ...ethFills,
    { id: "f-red-1", orderId: "ord-eth-ext-red", side: "sell", positionSide: "long", price: 3100, quantity: 0.5, fee: 0.31, realizedPnl: 40, timestamp: now - 5_000 },
  ];
  await reconcileLogicalPositionsWithExchange({ dbClient: db, exchangeClient: ethDeltaClient });
  const ethAfterReduce = (await db.execute("SELECT quantity FROM positions WHERE position_uid='uid-eth-1'")).rows[0] as any;
  assert.equal(Number(ethAfterReduce.quantity), 1.0);
  const redTrade = (await db.execute("SELECT * FROM trades WHERE order_id='ord-eth-ext-red' AND type='close'")).rows[0] as any;
  assert(redTrade, "External partial close fill must be backfilled into trades");
  assert(Math.abs(Number(redTrade.pnl) - (40 - 0.31)) < 1e-4, "Partial close net PnL must equal realizedPnl - fee");

  // =========================================================================
  // 4. 美股永续外部新开仓 + 外部加仓 + 外部止损/止盈反向同步（仅观测不干预）
  // =========================================================================
  const { syncTokenizedStockPositionProtections, getTokenizedStockContractState } = await import(
    "../../src/services/tokenizedStockContractTradingService"
  );
  let nvdaSize = -0.5;
  let nvdaEntry = 120.0;
  let nvdaSl: any = null;
  let nvdaTp: any = null;
  let nvdaPlacedSl = 0;
  let nvdaFills: any[] = [
    { id: "eq-f-1", orderId: "eq-ext-open-1", side: "sell", positionSide: "short", price: 120.0, quantity: 0.5, fee: 0.02, timestamp: now - 20_000 },
  ];
  const eqClient: any = {
    getPositions: async () => [{ contract: "NVDA_USDT", size: nvdaSize, positionSide: "short", entryPrice: nvdaEntry, markPrice: 119.2, leverage: 2, unrealisedPnl: 0.4 }],
    getFuturesTicker: async () => ({ markPrice: 119.2, last: 119.2 }),
    getContractInfo: async () => ({ priceTick: 0.01, quantoMultiplier: 1 }),
    getExecutionFills: async () => nvdaFills,
    findProtectiveStop: async () => nvdaSl,
    getProtectiveStop: async (_c: string, id: string) => (nvdaSl?.id === id ? nvdaSl : null),
    placeProtectiveStop: async () => { nvdaPlacedSl++; return "should-not-place"; },
    findNativeTakeProfit: async () => nvdaTp,
  };

  const eqAct1 = await syncTokenizedStockPositionProtections({ client: eqClient, nowMs: now });
  assert(eqAct1.some((a) => a.action === "external_open_reconciled"), "External US equity open must be reconciled into US equity ledger");
  assert.equal(nvdaPlacedSl, 0, "External US equity position must be observe-only and never force-place SL");

  // 模拟外部加仓 + 在交易所挂止损/止盈
  nvdaSize = -0.8;
  nvdaEntry = 120.3;
  nvdaSl = stopDetails("NVDA_USDT", "eq-sl-501", "short", 123.5);
  nvdaTp = { id: "eq-tp-601", contract: "NVDA_USDT", side: "short", triggerPrice: 114.0, active: true };
  nvdaFills = [
    ...nvdaFills,
    { id: "eq-f-2", orderId: "eq-ext-add-2", side: "sell", positionSide: "short", price: 120.8, quantity: 0.3, fee: 0.015, timestamp: now - 5_000 },
  ];
  const eqAct2 = await syncTokenizedStockPositionProtections({ client: eqClient, nowMs: now + 5000 });
  assert(eqAct2.some((a) => a.action === "external_size_reconciled"), "External US equity add must reconcile size & entry");
  assert(eqAct2.some((a) => a.action === "external_protection_synced"), "External US equity SL/TP must reverse-sync");
  const eqState = await getTokenizedStockContractState({ refreshMarket: false });
  const nvdaPos = eqState.positions.find((p) => p.symbol === "NVDAUSDT");
  assert(nvdaPos, "NVDAUSDT position must exist in US equity state");
  assert.equal(Number(nvdaPos.quantity), 0.8);
  assert.equal(Number(nvdaPos.entryPrice), 120.3);
  assert.equal(Number(nvdaPos.stopLoss), 123.5);
  assert.equal(Number(nvdaPos.takeProfit), 114.0);
  assert.equal(nvdaPos.source, "exchange_manual");
  const timeout = async () => { throw Error("timeout"); };
  await syncTokenizedStockPositionProtections({
    client: {...eqClient, findProtectiveStop:timeout, findNativeTakeProfit:timeout}, nowMs: now+6000,
  });
  const retained = (await getTokenizedStockContractState({refreshMarket:false})).positions.find(p=>p.symbol==="NVDAUSDT");
  assert.equal(retained?.nativeStopOrderId,"eq-sl-501");
  assert.equal(retained?.metadata?.nativeTpOrderId,"eq-tp-601");
  assert.equal(retained?.takeProfit,114);
  assert.equal(nvdaPlacedSl, 0);

  // =========================================================================
  // 5. Binance User Data Stream 私有推送事件解析测试
  // =========================================================================
  const sigOrder = parseBinanceUserDataPayload({
    e: "ORDER_TRADE_UPDATE",
    o: { s: "SOLUSDT", X: "NEW", ot: "STOP_MARKET" },
  });
  assert.equal(sigOrder.relevant, true);
  assert.deepEqual(sigOrder.symbols, ["SOLUSDT"]);

  const sigPos = parseBinanceUserDataPayload({
    e: "ACCOUNT_UPDATE",
    a: { m: "ORDER", P: [{ s: "NVDAUSDT", pa: "-0.5" }] },
  });
  assert.equal(sigPos.relevant, true);
  assert.deepEqual(sigPos.symbols, ["NVDAUSDT"]);

  const sigFundingNoise = parseBinanceUserDataPayload({
    e: "ACCOUNT_UPDATE",
    a: { m: "FUNDING_FEE", P: [] },
  });
  assert.equal(sigFundingNoise.relevant, false, "Pure funding fee without position change must be ignored");

  const sigExpired = parseBinanceUserDataPayload({ e: "listenKeyExpired" });
  assert.equal(sigExpired.listenKeyExpired, true);

  const sigAlgo = parseBinanceUserDataPayload({
    e: "ALGO_UPDATE",
    o: { s: "XRPUSDT", X: "CANCELED", o: "STOP_MARKET" },
  });
  assert.equal(sigAlgo.relevant, true);
  assert.deepEqual(sigAlgo.symbols, ["XRPUSDT"]);

  // =========================================================================
  // 6. 币安 Algo 撤单最终一致性短轮询（首次回查仍 active=true，重试后变 false -> 不误熔断）
  // =========================================================================
  await db.execute("DELETE FROM positions");
  await db.execute("DELETE FROM system_config");
  await db.execute({
    sql: `INSERT INTO positions (position_uid, exchange, exchange_position_key, symbol, side, quantity, entry_price, current_price,
            liquidation_price, unrealized_pnl, leverage, entry_order_id, opened_at, risk_profile, time_horizon,
            stop_loss, profit_target, source, opened_strategy, intent_note)
          VALUES ('uid-xrp-1', 'binance', 'binance:XRP:short', 'XRP', 'short', 111.7, 0.7528, 0.7648, 1.1, -1.34, 2, 'ord-xrp-1', ?, 'medium_term', 'medium_term', 0.8269, 0.6529, 'midterm_4h', 'midterm_4h_ema20_gtx', ?)`,
    args: [new Date(now - 3600_000).toISOString(), JSON.stringify({ manualProtection: { stopLoss: 0.8269, source: "dashboard_manual", updatedAt: new Date(now).toISOString() } })],
  });
  await db.execute({
    sql: "INSERT INTO system_config (key, value, updated_at) VALUES (?, ?, ?)",
    args: [`${nativeProtectionPrefix}XRP_USDT:short`, JSON.stringify({ id: "algo-old-xrp", price: 0.7879, contract: "XRP_USDT", side: "short", environment: envId, retiredIds: [] }), new Date().toISOString()],
  });
  let oldReadsAfterCancel = 0;
  let oldCancelled = false;
  let xrpNewStop: any = null;
  const xrpClient: any = {
    getPositions: async () => [{ contract: "XRP_USDT", size: -111.7, positionSide: "short", entryPrice: 0.7528, markPrice: 0.7648, liqPrice: 1.1, unrealisedPnl: -1.34, leverage: 2 }],
    getContractInfo: async () => ({ priceTick: 0.0001, quantoMultiplier: 1 }),
    getProtectiveStop: async (_c: string, id: string) => {
      if (id === "algo-old-xrp") {
        if (!oldCancelled) return stopDetails("XRP_USDT", "algo-old-xrp", "short", 0.7879);
        oldReadsAfterCancel++;
        // 首次回查模拟币安 Algo 撤单延迟，仍返回 active=true；第 2 次变 false
        return { ...stopDetails("XRP_USDT", "algo-old-xrp", "short", 0.7879), active: oldReadsAfterCancel < 2 };
      }
      return xrpNewStop?.id === id ? xrpNewStop : null;
    },
    findProtectiveStop: async () => (!oldCancelled ? stopDetails("XRP_USDT", "algo-old-xrp", "short", 0.7879) : xrpNewStop),
    cancelProtectiveStop: async (_c: string, id: string) => {
      if (id === "algo-old-xrp") oldCancelled = true;
    },
    placeProtectiveStop: async (contract: string, side: "long" | "short", price: number) => {
      xrpNewStop = stopDetails(contract, "algo-new-xrp-08269", side, price);
      return xrpNewStop.id;
    },
  };
  await ensureNativeProtection(db, xrpClient);
  assert.equal(oldCancelled, false, "Non-atomic widening must retain the tighter live stop");
  assert.equal(xrpNewStop, null);
  xrpClient.getPositions = async () => [];
  await db.execute("DELETE FROM positions WHERE symbol='XRP'");
  await ensureNativeProtection(db, xrpClient);
  assert.equal(oldReadsAfterCancel, 2, "Cancel verification must retry transient active=true and succeed");
  assert.equal(xrpNewStop, null);
  assert.equal(await getAccountHalt(db), null, "Transient algo cancel lag must NOT trigger account halt");

  db.close();
  console.log("exchangeBidirectionalSync tests passed (6/6 suites).");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
