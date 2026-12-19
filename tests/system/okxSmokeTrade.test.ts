/**
 * OKX 模拟盘端到端全链路交易冒烟验收（手动执行，仅限模拟盘）
 * 覆盖：杠杆写后核验、Post-Only(GTX) 穿盘拒单与挂撤单、withOrderPreparation + 受保护 IOC 开仓、
 * 原生止损挂载/查单/clientId 查单/原子改价、原生止盈挂载/查单/与止损共存隔离、条件单撤单历史回查、
 * 只减仓平仓、成交对账与最终零残仓零挂单恢复。
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { buildCrossExchangeClientOrderId } from "../../src/services/exchangeCapabilities";
import { OrderNotSubmittedError } from "../../src/services/orderSubmissionError";
import { alignOrderPrice } from "../../src/utils/orderUtils";

function cid(prefix: string): string {
  return `${prefix}${randomBytes(10).toString("hex")}`;
}

async function sleep(ms: number) {
  await new Promise((r) => setTimeout(r, ms));
}

async function main() {
  process.setMaxListeners(50);
  if (process.env.EXCHANGE !== "okx" || process.env.OKX_USE_TESTNET !== "true") {
    throw new Error("OKX 交易冒烟测试要求 EXCHANGE=okx 且 OKX_USE_TESTNET=true");
  }
  process.env.OKX_USE_WEBSOCKET = "false";

  const symbol = process.env.OKX_SMOKE_SYMBOL || "XRP";
  const contract = `${symbol}_USDT`;
  const { createExchangeClient } = await import("../../src/services/exchangeClient");
  const client = createExchangeClient();

  const initialCfg = await client.getTradingConfiguration!(contract);
  const originalLeverage = initialCfg.leverage;
  const targetLeverage = originalLeverage === 5 ? 3 : 5;
  const info = await client.getContractInfo(contract);
  const tick = Number(info.priceTick);
  const qty = Math.max(Number(info.orderSizeMin) * 10, Number(info.lotSize) * 10); // e.g., 0.1 contract = 10 XRP (~8 USDT)

  console.log(`[PREFLIGHT] contract=${contract} originalLeverage=${originalLeverage}x targetLeverage=${targetLeverage}x qty=${qty} tick=${tick}`);
  const prePositions = (await client.getPositions(1, { forceRefresh: true })).filter((p: any) => p.contract === contract);
  const preOrders = await client.getOpenOrders(contract);
  const preConds = await client.getOpenConditionalOrders!(contract);
  assert.equal(prePositions.length, 0, `开始前 ${contract} 必须无持仓`);
  assert.equal(preOrders.length, 0, `开始前 ${contract} 必须无活跃挂单`);
  assert.equal(preConds.length, 0, `开始前 ${contract} 必须无活跃条件单`);

  const startedAt = Date.now();
  try {
    // 1. 杠杆设置 + 写后核验
    const levRes = await client.setLeverage(contract, targetLeverage);
    assert.equal(Number(levRes.leverage), targetLeverage);
    const verifiedCfg = await client.getTradingConfiguration!(contract);
    assert.equal(verifiedCfg.hedgeMode, true);
    assert.equal(verifiedCfg.marginType, "CROSSED");
    assert.equal(verifiedCfg.leverage, targetLeverage);
    console.log(`[PASS 1] setLeverage & getTradingConfiguration: ${targetLeverage}x (CROSSED / HEDGE)`);

    // 2. Post-Only (GTX) 穿盘保护检验 + 远端挂单/查单/撤单
    const book = await client.getOrderBook(contract, 5);
    const bestAsk = Number(book.asks[0].p);
    const bestBid = Number(book.bids[0].p);
    assert(bestAsk > 0 && bestBid > 0, "盘口最优买卖价必须为正");

    // +0.3% 处于 OKX 价格限价带内但明显高于卖一价，精准触发 Post-Only 穿盘拒绝/自动撤单
    const crossingBuyPrice = alignOrderPrice(bestAsk * 1.003, tick, "up");
    const crossCid = cid("qx");
    let crossRejectedAsNotSubmitted = false;
    let crossOrderId: string | null = null;
    try {
      const res = await client.placeOrder({
        contract,
        size: qty,
        price: crossingBuyPrice,
        tif: "gtx",
        expectedLeverage: targetLeverage,
        clientOrderId: crossCid,
      });
      crossOrderId = String(res.id);
    } catch (err) {
      if (err instanceof OrderNotSubmittedError) {
        crossRejectedAsNotSubmitted = true;
      } else {
        throw err;
      }
    }
    if (!crossRejectedAsNotSubmitted && crossOrderId) {
      await sleep(500);
      const checked = await client.getOrderByClientId(crossCid, contract);
      console.log(`[INFO 2a] OKX 穿盘 post_only 异步回执: status=${checked.status} filled=${checked.filled}`);
      assert.equal(checked.status, "cancelled", `穿盘 Post-Only 订单必须被自动撤销，实际 status=${checked.status}`);
      assert.equal(Number(checked.filled), 0, "穿盘 Post-Only 订单必须 0 成交");
    } else {
      console.log("[INFO 2a] OKX 穿盘 post_only 同步拒绝并转为 OrderNotSubmittedError");
    }
    assert.equal((await client.getPositions(1, { forceRefresh: true })).filter((p: any) => p.contract === contract).length, 0, "Post-Only 穿盘绝不可吃单建仓");

    // 低于买一价 -0.6%（处于 OKX 价格限价带内但不会立刻成交）
    const restingPrice = alignOrderPrice(bestBid * 0.994, tick, "down");
    const restCid = cid("qr");
    const restOrd = await client.placeOrder({
      contract,
      size: qty,
      price: restingPrice,
      tif: "gtx",
      expectedLeverage: targetLeverage,
      clientOrderId: restCid,
    });
    await sleep(400);
    const openOrders = await client.getOpenOrders(contract);
    assert(openOrders.some((o: any) => o.id === restOrd.id && o.clientOrderId === restCid), "getOpenOrders 必须查到 Post-Only 挂单");
    const fetchedRest = await client.getOrderByClientId(restCid, contract);
    assert.equal(fetchedRest.status, "open");
    await client.cancelOrder(restOrd.id, contract);
    await sleep(400);
    const cancelledRest = await client.getOrderByClientId(restCid, contract);
    assert.equal(cancelledRest.status, "cancelled");
    console.log(`[PASS 2] Post-Only(GTX) 穿盘零吃单 + 远端挂单(${restingPrice})/查单/撤单终态闭环`);

    // 3. withOrderPreparation + 受保护 IOC 开仓
    const freshBook = await client.getOrderBook(contract, 5);
    const iocBuyPrice = alignOrderPrice(Number(freshBook.asks[0].p) * 1.005, tick, "up");
    const openCid = cid("qo");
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
    assert.equal(confirmedOpen.status, "finished", `受保护 IOC 开仓应已全部成交，实际 status=${confirmedOpen.status}`);
    assert.equal(Number(confirmedOpen.filled), qty);
    assert(Number(confirmedOpen.fill_price) > 0 && Number(confirmedOpen.fill_price) <= iocBuyPrice + tick);
    const posAfterOpen = (await client.getPositions(1, { forceRefresh: true })).filter((p: any) => p.contract === contract);
    assert.equal(posAfterOpen.length, 1);
    assert.equal(Number(posAfterOpen[0].size), qty);
    console.log(`[PASS 3] withOrderPreparation + 受保护 IOC 开仓成功: orderId=${openOrd.id} fillPrice=${confirmedOpen.fill_price} posSize=${posAfterOpen[0].size}`);

    // 4. 原生止损（挂单 -> 找回 -> clientId 查单 -> 原子改价） + 原生止盈（挂单 -> 找回 -> 与止损共存隔离）
    const mark = await client.getFuturesMarkPrice(contract);
    const slPrice1 = alignOrderPrice(mark.price * 0.92, tick, "down");
    const slPrice2 = alignOrderPrice(mark.price * 0.94, tick, "down");
    const tpPrice = alignOrderPrice(mark.price * 1.08, tick, "up");
    const slCid = cid("ps");
    const tpCid = buildCrossExchangeClientOrderId("tp", contract, 5);

    const slId = await client.placeProtectiveStop!(contract, "long", slPrice1, slCid);
    await sleep(500);
    const foundSl = await client.findProtectiveStop!(contract, "long");
    assert.equal(foundSl?.id, slId);
    assert.equal(foundSl?.active, true);
    const foundSlByCid = await client.getProtectiveStopByClientId!(contract, slCid);
    assert.equal(foundSlByCid?.id, slId);

    const amendReqId = cid("pa");
    await client.amendProtectiveStop!(contract, slId, "long", slPrice2, amendReqId);
    await sleep(500);
    const amendedSl = await client.getProtectiveStop!(contract, slId);
    assert.equal(amendedSl?.active, true);
    assert(Math.abs((amendedSl?.triggerPrice ?? 0) - slPrice2) <= tick, `原子改价后触发价应为 ${slPrice2}，实际 ${amendedSl?.triggerPrice}`);

    const tpId = await client.placeNativeTakeProfit!(contract, "long", tpPrice, tpCid);
    await sleep(500);
    const foundTp = await client.findNativeTakeProfit!(contract, "long");
    assert.equal(foundTp?.id, tpId);
    assert(Math.abs((foundTp?.triggerPrice ?? 0) - tpPrice) <= tick);

    // 关键不变式：原生止损与原生止盈共存时，findProtectiveStop 绝不冲突且仍唯一返回止损单！
    const slWhileTpExists = await client.findProtectiveStop!(contract, "long");
    assert.equal(slWhileTpExists?.id, slId, "止盈单共存时 findProtectiveStop 必须仍唯一返回止损单");
    const condOrders = await client.getOpenConditionalOrders!(contract);
    assert(condOrders.length >= 2, `期望至少 2 条活跃条件单（SL+TP），实际 ${condOrders.length}`);

    // 撤销止盈与止损，并验证历史终态回查
    await client.cancelNativeTakeProfit!(contract, tpId);
    await client.cancelProtectiveStop!(contract, slId);
    await sleep(600);
    const slAfterCancel = await client.getProtectiveStop!(contract, slId);
    assert.equal(slAfterCancel?.active, false, "止损撤销后 getProtectiveStop 必须返回 active=false 终态");
    const slByCidAfterCancel = await client.getProtectiveStopByClientId!(contract, slCid);
    assert.equal(slByCidAfterCancel?.active, false, "止损撤销后 getProtectiveStopByClientId 必须通过历史回查返回 active=false");
    console.log(`[PASS 4] 原生止损(挂/查/原子改价/撤后历史回查) + 原生止盈(挂/查/共存隔离/撤) 全生命周期通过`);

    // 5. 只减仓平仓 + 成交记录查询
    const closeCid = cid("qc");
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
    console.log(`[PASS 5] 只减仓平仓成功: orderId=${closeOrd.id} fillPrice=${confirmedClose.fill_price} 实时成交笔数=${fills.length}`);
  } finally {
    // 强制清场与杠杆恢复
    console.log("[CLEANUP] 开始清场并恢复原始杠杆...");
    try {
      const openConds = await client.getOpenConditionalOrders!(contract).catch(() => []);
      for (const c of openConds) {
        if (c?.algoId) await client.cancelProtectiveStop!(contract, String(c.algoId)).catch(() => {});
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

  console.log("PASS okxSmokeTrade.test.ts: OKX 模拟盘端到端全链路交易冒烟验收全部通过！");
}

main().then(() => process.exit(0)).catch((err) => {
  console.error("OKX 模拟盘交易冒烟失败:", err);
  process.exit(1);
});
