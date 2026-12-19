/**
 * Gate.io 测试网端到端全链路交易冒烟验收（手动执行，仅限测试网）
 * 覆盖：双仓全仓模式切换与杠杆写后核验(leverage=0 + cross_leverage_limit)、
 * Post-Only(tif: gtx -> poc) 穿盘拒单与远端挂/查/撤(t- 前缀自动编解码)、
 * withOrderPreparation + 受保护 IOC 开仓、原生止损(挂/查/clientId查) + 原生止盈(挂/查/共存隔离) +
 * getOpenConditionalOrders 核验与撤单终态验证、只减仓平仓、实时成交对账与最终清场恢复。
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { buildCrossExchangeClientOrderId } from "../../src/services/exchangeCapabilities";
import { OrderNotSubmittedError } from "../../src/services/orderSubmissionError";
import { alignOrderPrice } from "../../src/utils/orderUtils";

function cid(prefix: string): string {
  // 总长 2 + 20 = 22 <= 26，加 t- 前缀为 24 <= 28 字节
  return `${prefix}${randomBytes(10).toString("hex")}`;
}

async function sleep(ms: number) {
  await new Promise((r) => setTimeout(r, ms));
}

async function main() {
  process.setMaxListeners(50);
  if (process.env.EXCHANGE !== "gate" || process.env.GATE_USE_TESTNET !== "true") {
    throw new Error("Gate 交易冒烟测试要求 EXCHANGE=gate 且 GATE_USE_TESTNET=true");
  }
  process.env.GATE_USE_WEBSOCKET = "false";

  const symbol = process.env.GATE_SMOKE_SYMBOL || "ETH";
  const contract = `${symbol}_USDT`;
  const { createExchangeClient } = await import("../../src/services/exchangeClient");
  const client = createExchangeClient();

  const initialCfg = await client.getTradingConfiguration!(contract);
  const originalLeverage = initialCfg.leverage > 0 ? initialCfg.leverage : 5;
  const targetLeverage = originalLeverage === 5 ? 3 : 5;
  const info = await client.getContractInfo(contract);
  const tick = Number(info.priceTick);
  const qty = Math.max(1, Number(info.orderSizeMin)); // ETH_USDT 1 contract = 0.01 ETH (~15.7 USDT)

  console.log(`[PREFLIGHT] contract=${contract} initialDual=${initialCfg.hedgeMode} initialLev=${initialCfg.leverage}x targetLev=${targetLeverage}x qty=${qty} tick=${tick}`);
  const prePositions = (await client.getPositions(1, { forceRefresh: true })).filter((p: any) => p.contract === contract);
  const preOrders = await client.getOpenOrders(contract);
  const preConds = await client.getOpenConditionalOrders!(contract);
  assert.equal(prePositions.length, 0, `开始前 ${contract} 必须无持仓`);
  assert.equal(preOrders.length, 0, `开始前 ${contract} 必须无活跃挂单`);
  assert.equal(preConds.length, 0, `开始前 ${contract} 必须无活跃条件单`);

  const startedAt = Date.now();
  try {
    // 1. 自动确保双仓 + 全仓杠杆设置与写后回读核验
    const levRes = await client.setLeverage(contract, targetLeverage);
    assert.equal(Number(levRes.leverage), targetLeverage);
    const verifiedCfg = await client.getTradingConfiguration!(contract);
    assert.equal(verifiedCfg.hedgeMode, true, "必须已处于双向持仓模式");
    assert.equal(verifiedCfg.marginType, "CROSSED", "全仓模式绝不可被误切为逐仓");
    assert.equal(verifiedCfg.leverage, targetLeverage);
    console.log(`[PASS 1] setLeverage & getTradingConfiguration: ${targetLeverage}x (CROSSED / HEDGE)`);

    // 2. Post-Only (tif: "gtx" -> "poc") 穿盘拒单 + 远端挂单/查单/撤单
    const book = await client.getOrderBook(contract, 5);
    const bestAsk = Number(book.asks[0].p);
    const bestBid = Number(book.bids[0].p);
    assert(bestAsk > 0 && bestBid > 0, "盘口最优买卖价必须为正");

    const crossingBuyPrice = alignOrderPrice(bestAsk * 1.005, tick, "up");
    const crossCid = cid("gx");
    let crossRejectedSync = false;
    let crossOrd: any = null;
    try {
      crossOrd = await client.placeOrder({
        contract,
        size: qty,
        price: crossingBuyPrice,
        tif: "gtx",
        expectedLeverage: targetLeverage,
        clientOrderId: crossCid,
      });
    } catch (err) {
      if (err instanceof OrderNotSubmittedError) {
        crossRejectedSync = true;
      } else {
        throw err;
      }
    }
    if (!crossRejectedSync && crossOrd) {
      await sleep(500);
      const checked = await client.getOrderByClientId(crossCid, contract);
      console.log(`[INFO 2a] Gate 穿盘 poc 回执: status=${checked.status} finish_as=${checked.finish_as} filled=${checked.filled}`);
      assert.equal(checked.status, "cancelled", `穿盘 poc 必须被自动撤销，实际 status=${checked.status}`);
      assert.equal(Number(checked.filled), 0, "穿盘 poc 必须 0 成交");
    } else {
      console.log("[INFO 2a] Gate 穿盘 poc 同步拒绝并转为 OrderNotSubmittedError");
    }
    assert.equal((await client.getPositions(1, { forceRefresh: true })).filter((p: any) => p.contract === contract).length, 0, "Post-Only 穿盘绝不可吃单建仓");

    const restingPrice = alignOrderPrice(bestBid * 0.95, tick, "down");
    const restCid = cid("gr");
    const restOrd = await client.placeOrder({
      contract,
      size: qty,
      price: restingPrice,
      tif: "gtx",
      expectedLeverage: targetLeverage,
      clientOrderId: restCid,
    });
    assert.equal(restOrd.clientOrderId, restCid, "返回订单 clientOrderId 必须已自动剥离 t- 前缀");
    await sleep(400);
    const openOrders = await client.getOpenOrders(contract);
    assert(openOrders.some((o: any) => o.id === restOrd.id && o.clientOrderId === restCid), "getOpenOrders 必须查到挂单且 clientOrderId 剥离 t-");
    const fetchedRest = await client.getOrderByClientId(restCid, contract);
    assert.equal(fetchedRest.status, "open");
    await client.cancelOrder(restOrd.id, contract);
    await sleep(400);
    const cancelledRest = await client.getOrderByClientId(restCid, contract);
    assert.equal(cancelledRest.status, "cancelled");
    console.log(`[PASS 2] Post-Only(gtx->poc) 穿盘零吃单 + 远端挂单(${restingPrice})/查单/撤单 + t- 前缀编解码闭环`);

    // 3. withOrderPreparation + 受保护 IOC 开仓
    const freshBook = await client.getOrderBook(contract, 5);
    const iocBuyPrice = alignOrderPrice(Number(freshBook.asks[0].p) * 1.005, tick, "up");
    const openCid = cid("go");
    const openOrd = await client.withOrderPreparation!(
      { contract, size: qty, price: iocBuyPrice, tif: "ioc", expectedLeverage: targetLeverage },
      () =>
        client.placeOrder({
          contract,
          size: qty,
          price: iocBuyPrice,
          tif: "ioc",
          expectedLeverage: targetLeverage,
          clientOrderId: openCid,
        }),
    );
    await sleep(500);
    const confirmedOpen = await client.getOrderByClientId(openCid, contract);
    assert.equal(confirmedOpen.status, "finished", `受保护 IOC 开仓应已成交，实际 status=${confirmedOpen.status}`);
    assert.equal(Number(confirmedOpen.filled), qty);
    assert(Number(confirmedOpen.fill_price) > 0 && Number(confirmedOpen.fill_price) <= iocBuyPrice + tick);
    const posAfterOpen = (await client.getPositions(1, { forceRefresh: true })).filter((p: any) => p.contract === contract);
    assert.equal(posAfterOpen.length, 1);
    assert.equal(Number(posAfterOpen[0].size), qty);
    assert.equal(posAfterOpen[0].positionSide, "LONG");
    assert.equal(Number(posAfterOpen[0].leverage), targetLeverage, "全仓持仓 leverage 必须正确映射为 cross_leverage_limit 而非 0");
    console.log(`[PASS 3] withOrderPreparation + 受保护 IOC 开仓成功: orderId=${openOrd.id} fillPrice=${confirmedOpen.fill_price} posSide=${posAfterOpen[0].positionSide} lev=${posAfterOpen[0].leverage}x`);

    // 4. 原生止损 + 原生止盈共存隔离 + getOpenConditionalOrders + 撤单终态验证
    const mark = await client.getFuturesMarkPrice(contract);
    const slPrice = alignOrderPrice(mark.price * 0.92, tick, "down");
    const tpPrice = alignOrderPrice(mark.price * 1.08, tick, "up");
    const slCid = cid("ps");
    const tpCid = buildCrossExchangeClientOrderId("tp", contract, 5);

    const slId = await client.placeProtectiveStop!(contract, "long", slPrice, slCid);
    await sleep(500);
    const foundSl = await client.findProtectiveStop!(contract, "long");
    assert.equal(foundSl?.id, slId);
    assert.equal(foundSl?.active, true);
    const foundSlByCid = await client.getProtectiveStopByClientId!(contract, slCid);
    assert.equal(foundSlByCid?.id, slId);

    const tpId = await client.placeNativeTakeProfit!(contract, "long", tpPrice, tpCid);
    await sleep(500);
    const foundTp = await client.findNativeTakeProfit!(contract, "long");
    assert.equal(foundTp?.id, tpId);
    assert(Math.abs((foundTp?.triggerPrice ?? 0) - tpPrice) <= tick);

    // 止盈与止损共存时 findProtectiveStop 必须仍唯一返回止损单
    const slWhileTpExists = await client.findProtectiveStop!(contract, "long");
    assert.equal(slWhileTpExists?.id, slId, "止盈单共存时 findProtectiveStop 必须仍唯一返回止损单");
    const condOrders = await client.getOpenConditionalOrders!(contract);
    assert(condOrders.length >= 2, `期望至少 2 条活跃条件单（SL+TP），实际 ${condOrders.length}`);

    await client.cancelNativeTakeProfit!(contract, tpId);
    await client.cancelProtectiveStop!(contract, slId);
    await sleep(500);
    const slAfterCancel = await client.getProtectiveStop!(contract, slId);
    assert.equal(slAfterCancel?.active, false, "止损撤销后 getProtectiveStop 必须返回 active=false");
    const slByCidAfterCancel = await client.getProtectiveStopByClientId!(contract, slCid);
    assert.equal(slByCidAfterCancel?.active, false, "止损撤销后 getProtectiveStopByClientId 必须返回 active=false");
    console.log(`[PASS 4] 原生止损(挂/查/clientId查/撤后终态) + 原生止盈(挂/查/共存隔离/撤) + getOpenConditionalOrders 闭环通过`);

    // 5. 只减仓平仓 + 成交记录与平仓历史查询
    const closeCid = cid("gc");
    const closeOrd = await client.placeOrder({
      contract,
      size: -qty,
      reduceOnly: true,
      clientOrderId: closeCid,
    });
    await sleep(600);
    const confirmedClose = await client.getOrderByClientId(closeCid, contract);
    assert.equal(confirmedClose.status, "finished");
    assert.equal(Number(confirmedClose.filled), qty);
    const posAfterClose = (await client.getPositions(1, { forceRefresh: true })).filter((p: any) => p.contract === contract);
    assert.equal(posAfterClose.length, 0, "平仓后必须零残仓");

    const fills = await client.getExecutionFills(contract, { startTime: startedAt - 5000, endTime: Date.now() + 5000 });
    const posHist = await client.getPositionHistory(contract, 5);
    assert(fills.length >= 2, `期望至少 2 笔开平仓成交，实际 ${fills.length}`);
    console.log(`[PASS 5] 只减仓平仓成功: orderId=${closeOrd.id} fillPrice=${confirmedClose.fill_price} 实时成交笔数=${fills.length} 平仓历史=${posHist.length}`);
  } finally {
    console.log("[CLEANUP] 开始清场并恢复杠杆...");
    try {
      const openConds = await client.getOpenConditionalOrders!(contract).catch(() => []);
      for (const c of openConds) {
        const id = String(c?.id_string ?? c?.id ?? "");
        if (id) await client.cancelProtectiveStop!(contract, id).catch(() => {});
      }
      const openOrds = await client.getOpenOrders(contract).catch(() => []);
      for (const o of openOrds) {
        if (o?.id) await client.cancelOrder(String(o.id), contract).catch(() => {});
      }
      const remPos = (await client.getPositions(1, { forceRefresh: true }).catch(() => [])).filter((p: any) => p.contract === contract);
      for (const p of remPos) {
        const sz = Number(p.size);
        if (sz !== 0) {
          await client.placeOrder({ contract, size: -sz, reduceOnly: true }).catch(() => {});
        }
      }
      await sleep(500);
      await client.setLeverage(contract, originalLeverage).catch((e) => console.warn("恢复杠杆警告:", e));
      const finalPos = (await client.getPositions(1, { forceRefresh: true })).filter((p: any) => p.contract === contract);
      const finalOrds = await client.getOpenOrders(contract);
      const finalConds = await client.getOpenConditionalOrders!(contract);
      console.log(`[CLEANUP DONE] remainingPos=${finalPos.length} remainingOrders=${finalOrds.length} remainingConds=${finalConds.length} restoredLeverage=${originalLeverage}x`);
    } catch (cleanErr) {
      console.error("[CLEANUP ERROR]", cleanErr);
    }
  }

  console.log("PASS gateSmokeTrade.test.ts: Gate.io 测试网端到端全链路交易冒烟验收全部通过！");
}

main().then(() => process.exit(0)).catch((err) => {
  console.error("Gate 测试网交易冒烟失败:", err);
  process.exit(1);
});
