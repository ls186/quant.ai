import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient } from "@libsql/client";
import { CREATE_TABLES_SQL } from "../../src/database/schema";

const directory = mkdtempSync(join(tmpdir(), "binance-funding-overlap-"));
const url = `file:${join(directory, "fixture.db").replaceAll("\\", "/")}`;
Object.assign(process.env, {
  DATABASE_URL: url,
  EXCHANGE: "binance",
  BINANCE_USE_TESTNET: "true",
  BINANCE_API_KEY: "fixture",
});

const { bindQuantEnvironment, quantEnvironment } = await import("../../src/quant/environment");
const { initQuantStorage } = await import("../../src/quant/storage");
const { positionFundingStatus, reconcilePositionFunding, syncPositionFunding } = await import("../../src/quant/positionFunding");

const db = createClient({ url });
try {
  await db.executeMultiple(CREATE_TABLES_SQL);
  await initQuantStorage(db);
  await bindQuantEnvironment(db, "testnet");
  const environment = quantEnvironment().id;

  const oldNow = Date.now() - 30 * 60_000;
  const from = oldNow - 310_000;
  const through = oldNow - 1_000;
  const uid = "ENA-long-scalp-overlap-fixture";
  const fills = [
    { id: "1", orderId: "11", contract: "ENA_USDT", positionSide: "long" as const, side: "buy" as const, quantity: 100, price: 0.1, fee: 0.002, feeCurrency: "USDT" as const, realizedPnl: 0, timestamp: from },
    { id: "2", orderId: "12", contract: "ENA_USDT", positionSide: "long" as const, side: "sell" as const, quantity: 100, price: 0.102, fee: 0.005, feeCurrency: "USDT" as const, realizedPnl: 0.2, timestamp: through },
  ];
  for (const f of fills) {
    await db.execute({
      sql: `INSERT INTO quant_exchange_fills
        (environment,contract,fill_id,position_uid,order_id,payload,timestamp,risk_profile,type,pnl)
        VALUES(?,?,?,?,?,?,?,?,?,?)`,
      args: [environment, f.contract, f.id, uid, f.orderId, JSON.stringify(f), f.timestamp, "scalp", f.side === "buy" ? "open" : "close", f.realizedPnl],
    });
  }

  const priorFunding = { t: from - 28_800_000, r: 0.0001, rateType: "Regular" as const };
  const overlappingSettlement = { t: from + 2_000, r: 0.0001, rateType: "Regular" as const };
  let fillReads = 0;
  const client = {
    getPositionStatements: async () => [],
    getExecutionFills: async () => { fillReads++; return fills; },
    getFundingPayments: async () => [],
    getFundingRateHistory: async () => [priorFunding, overlappingSettlement],
  };

  await syncPositionFunding(db, client);
  assert.equal(fillReads, 1, "首次后台核验应记录确定性跨资金费结算状态");
  const status = await positionFundingStatus(db, environment);
  assert.equal(status.supported, true);
  assert.equal(status.positions[0]?.status, "pending");

  // 模拟超过 15 分钟冷却期后再次调度（checked_at >= 最后成交时间），不应重复调用交易所接口
  await db.execute({ sql: "UPDATE quant_position_funding_checks SET checked_at=?", args: [Date.now() - 20 * 60_000] });
  await syncPositionFunding(db, client);
  assert.equal(fillReads, 1, "确定性不可自动归属的 Binance 跨结算仓位不应每 15 分钟重复拉取");

  // 显式调用 reconcilePositionFunding 仍应按需重新核验
  await assert.rejects(reconcilePositionFunding(db, client, uid));
  assert.equal(fillReads, 2, "显式 reconcilePositionFunding 调用仍应触发核验");

  // Old pending results must get one new attempt when independent flat evidence exists.
  const settlement = { ...overlappingSettlement, t: from + 150_000, markPrice: 0.1 };
  const bill = { id:"bill", contract:"ENA_USDT", currency:"USDT" as const, timestamp:settlement.t, amount:-0.001 };
  const complete = {
    ...client,
    getPositions: async (_:number,options:{forceRefresh:true}) => {assert.equal(options.forceRefresh,true);return [];},
    getExecutionFills: async (_:string,range:{startTime:number}) => range.startTime>through ? [] : fills,
    getFundingRateHistory: async () => [priorFunding, settlement],
    getFundingPayments: async () => [bill],
  };
  await db.execute("UPDATE quant_position_funding_checks SET checked_at=checked_at-1200000");
  await syncPositionFunding(db,complete);
  assert.equal((await positionFundingStatus(db,environment)).positions[0]?.status,"verified");
  for (const bad of [
    {getFundingPayments:async()=>[bill,bill]},
    {getFundingPayments:async()=>[{...bill,amount:0.001}]},
    {getFundingPayments:async()=>[{...bill,amount:-0.002}]},
    {getPositions:async()=>[{contract:"ENA_USDT"}]},
    {getExecutionFills:async()=>fills},
    {getFundingRateHistory:async()=>[priorFunding,{...settlement,markPrice:undefined}]},
  ]) await assert.rejects(reconcilePositionFunding(db,{...complete,...bad},uid));
  const proven=await reconcilePositionFunding(db,complete,uid);
  assert.equal(proven.fundingFee,bill.amount);
  assert.ok(Math.abs(proven.netPnlAfterFunding-0.192)<1e-9);
  // Two settlements, a partial close between them, opposite payment signs.
  const {matchBinancePositionFunding} = await import("../../src/quant/positionFundingMatch");
  const split = [
    {...fills[0], side:"sell" as const, positionSide:"short" as const, timestamp:from-8*3600000},
    {...fills[1], side:"buy" as const, positionSide:"short" as const, quantity:30, timestamp:from-3600000},
    {...fills[1], side:"buy" as const, positionSide:"short" as const, quantity:70, id:"3", orderId:"13"},
  ];
  const rows = split.map((f,i)=>({environment,position_uid:uid,contract:f.contract,fill_id:f.id,order_id:f.orderId,
    timestamp:f.timestamp,type:i?"close":"open",payload:JSON.stringify(f)}));
  const second = {...settlement,r:-0.0001};
  const first = {...settlement,t:second.t-8*3600000};
  const receipt = {...bill,id:"first",timestamp:first.t,amount:0.001};
  const window = {contract:bill.contract,from:split[0].timestamp,through,observedAt:Date.now(),
    rates:[{...priorFunding,t:first.t-8*3600000},first,second],payments:[receipt,{...bill,amount:-0.0007}],
    flat:{contract:bill.contract,checkedAt:oldNow+200000,through:oldNow+200000,positions:[],subsequent:[]}};
  const match = (w:typeof window)=>matchBinancePositionFunding(environment,uid,w,split,rows);
  assert.ok(Math.abs(match(window).fundingFee-0.0003)<1e-10);
  assert.throws(()=>match({...window,payments:[receipt,{...bill,amount:-0.001}]}));
  assert.throws(()=>match({...window,payments:[receipt,{...bill,amount:-0.0007,timestamp:first.t}]}));
  assert.throws(()=>match({...window,rates:[...window.rates,first]}));
  console.log("PASS binancePositionFundingOverlap: deterministic overlap avoids 15m infinite retry loop");
} finally {
  db.close();
}
