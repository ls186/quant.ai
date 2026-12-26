import './helpers/offlineTrading.mjs';
import assert from 'node:assert/strict';
import { readRiskDecisionObservation } from '../../src/quant/riskObservation';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createClient } from '@libsql/client';
import { buildScalpLiveExitPolicy, persistScalpLiveExitPolicy, SCALP_EXIT_PROFILES } from '../../src/quant/scalpLiveRisk';

Object.assign(process.env, {
  DATABASE_URL: `file:${join(mkdtempSync(join(tmpdir(), 'exit-protection-')), 'test.db').replaceAll('\\', '/')}`,
  EXCHANGE: 'binance', BINANCE_USE_TESTNET: 'true', BINANCE_USE_WEBSOCKET: 'false',
  RISK_COORDINATOR_MODE: 'true', TRADING_STRATEGY: 'balanced', EXTREME_STOP_LOSS_PERCENT: '-30',
});
const { CREATE_TABLES_SQL } = await import('../../src/database/schema');
const db = createClient({ url: process.env.DATABASE_URL! });
await db.executeMultiple(CREATE_TABLES_SQL);
const { initQuantStorage } = await import('../../src/quant/storage');
await initQuantStorage(db);
const { getStrategyParams, getTradingStrategy } = await import('../../src/agents/tradingAgent');
const { applyPositionProfileToParams } = await import('../../src/utils/positionProfiles');
const trailing = await import('../../src/scheduler/trailingStopMonitor');
const params = applyPositionProfileToParams(getStrategyParams(getTradingStrategy()), 'scalp');
const check = (peak: number, current: number, factor = 1, floor = 3) => trailing.checkTrailingStop(params, peak, current, factor, 0, floor);
for (const [peak, stop, level] of [[3.21, 1, 'level1'], [6, 2.5, 'level2'], [9, 5, 'level3']] as const) {
  assert.equal(check(peak, stop + 0.001).shouldClose, false);
  assert.equal(check(peak, stop).shouldClose, true);
  assert.equal(check(peak, stop).level, level);
  assert.equal(check(peak, -1).shouldClose, true, 'a gap below the floor does not cancel activated protection');
}
assert.equal(check(2.99, -1).shouldClose, false, 'unarmed positions do not trail');
assert.equal(check(3.21, 0.5, 1, 4).shouldClose, false, 'higher activation floor remains enforced');
assert.equal(check(4, 0.5, 1, 4).shouldClose, true);
assert.equal(check(3.21, 0.5, 1.2).shouldClose, false, 'volatility-adjusted activation remains enforced');
assert.equal(check(3.7, 0.87, 1.2).shouldClose, true);
assert.equal(check(3.7, 0.89, 1.2).shouldClose, false);

const { createExchangeClient, resetExchangeClient } = await import('../../src/services/exchangeClient');
let client: any = createExchangeClient();
client.getFuturesCandles = async () => [];
client.getFuturesTicker = async () => ({ last: '100' });
const { closePositionTool } = await import('../../src/tools/trading/tradeExecution');
const { tradeExitContext } = await import('../../src/quant/exitContext');
const { setRuntimeConfigOverrides } = await import('../../src/utils/runtimeConfig');
const { actionCooldownTimestamps, clearMonitoringCache } = await import('../../src/utils/monitoring');
const stop = await import('../../src/scheduler/stopLossMonitor');
let calls = 0;
let context: any;
let expectedCloseSide: 'long' | 'short';
const originalClose = closePositionTool.execute;
(closePositionTool as any).execute = async (args: any) => {
  calls++; assert.equal(args.positionUid, 'fixture'); assert.equal(args.force, true);
  assert.equal(args.side, expectedCloseSide, '自动退出必须把仓位方向传给执行工具');
  context = tradeExitContext.getStore();
  assert.ok(readRiskDecisionObservation(context?.riskObservation), 'real protective monitor carries a verifiable decision snapshot');
  assert.equal(context.riskObservation.position.positionUid, 'fixture');
  return { success: true, closedSize: 1, exitPrice: 100, pnl: -0.1 };
};
async function fixture(side: 'long' | 'short', profile: 'scalp' | 'medium_term' | 'long_term', current: number, peak = 0, stopPrice: number | null = null) {
  await db.execute('DELETE FROM positions');
  await db.execute('DELETE FROM agent_decisions');
  actionCooldownTimestamps.clear(); clearMonitoringCache();
  calls = 0; context = undefined; expectedCloseSide = side;
  await db.execute({ sql: `INSERT INTO positions(position_uid,exchange,symbol,side,quantity,entry_price,current_price,liquidation_price,
    unrealized_pnl,leverage,entry_order_id,opened_at,risk_profile,time_horizon,peak_pnl_percent,peak_pnl_at,stop_loss)
    VALUES('fixture','binance','BTC',?,1,100,?,0,0,?,'entry',?,?,?,?,?,?)`,
    args: [side,current,profile === 'scalp' ? 10 : 2,new Date(Date.now()-3600000).toISOString(),profile,profile,peak,Date.now()-300000,stopPrice] });
  const { quantEnvironment } = await import('../../src/quant/environment');
  await db.execute({ sql: "UPDATE positions SET intent_note=? WHERE position_uid='fixture'",
    args: [JSON.stringify({ multiQuant: { environment: quantEnvironment(), strategy: "trend" } })] });
  return [{ contract:'BTC_USDT', size:'1', positionSide:side.toUpperCase(), entryPrice:'100', markPrice:String(current), leverage:profile === 'scalp' ? '10' : '2' }];
}
setRuntimeConfigOverrides({ MIN_PROFIT_FLOOR_PERCENT:'3', TRAILING_CONFIRMATION_CHECKS:'2', TRAILING_PEAK_HOLD_MS:'120000' });
trailing.startTrailingStopMonitor(); stop.startStopLossMonitor();
try {
  for (const side of ['long', 'short'] as const) for (const peak of [3.21, 6]) {
    await trailing.runTrailingStopCheck(true, []);
    const snapshot = await fixture(side, 'scalp', side === 'long' ? 100.05 : 99.95, peak);
    assert.equal((await trailing.runTrailingStopCheck(true, snapshot)).length, 0);
    assert.equal(calls, 0, 'first breach still waits for confirmation');
    assert.equal((await trailing.runTrailingStopCheck(true, snapshot)).length, 1);
    assert.equal(calls, 1);
    assert.equal(context.reason, 'trailing_stop');
    assert.equal(context.metadata.peakPnlPercent, peak);
    assert.equal(context.riskObservation.state.confirmationCount, 2);
    assert.equal(context.riskObservation.confirmationMode, 'hysteresis_reset');
  }
  // Near hard-stop territory the original risk priority remains in force.
  await trailing.runTrailingStopCheck(true, []);
  const riskSnapshot = await fixture('long', 'scalp', 99, 3.21);
  await trailing.runTrailingStopCheck(true, riskSnapshot);
  await trailing.runTrailingStopCheck(true, riskSnapshot);
  assert.equal(calls, 0);
  await stop.runStopLossCheck(riskSnapshot);
  assert.equal(calls, 1); assert.equal(context.reason, 'risk_stop');

  const localShort = await fixture("short", "medium_term", 100, 0, 101);
  await stop.runStopLossCheck([...localShort, { ...localShort[0], positionSide: "LONG" }]);
  assert.equal(calls, 0, "交易所孤立多仓不得套用本地空仓的止损价格");
  // The real monitor must use the persisted family deadline after reloading the position.
  for (const side of ['long', 'short'] as const) {
    const snapshot = await fixture(side, 'scalp', 100);
    await db.execute({sql:"UPDATE positions SET intent_note=?,opened_at=? WHERE position_uid='fixture'",
      args:['family deadline fixture',new Date(Date.now()-16*60000).toISOString()]});
    const policy = buildScalpLiveExitPolicy({positionUid:'fixture',side,entryPrice:100,leverage:10,
      stopLossPct:0.006,takeProfitPct:0.009,maxHoldingHours:4,familyProfile:SCALP_EXIT_PROFILES.scalp_lob_fast});
    await persistScalpLiveExitPolicy(async statement => {
      const result=await db.execute({sql:statement.sql,args:statement.args as any[]});
      return {rowsAffected:result.rowsAffected};
    },policy);
    const intents=await stop.runStopLossCheck(snapshot);
    assert.equal(calls,1); assert.equal(context.reason,'max_holding');
    assert.equal(intents[0].metadata?.maxHoldingHours,0.25);
  }

  for (const side of ['long', 'short'] as const) for (const priceStop of [true, false]) {
    const boundary = side === 'long' ? 99.9 : 100.1;
    const current = priceStop ? (side === 'long' ? 99.89 : 100.11) : (side === 'long' ? 93 : 107);
    const snapshot = await fixture(side, 'medium_term', current, 0, priceStop ? boundary : null);
    const intents = await stop.runStopLossCheck(snapshot);
    assert.equal(calls, 1); assert.equal(intents[0].reasonCode, 'hard_stop');
    const row = (await db.execute('SELECT * FROM agent_decisions ORDER BY id DESC LIMIT 1')).rows[0];
    const audit = JSON.parse(String(row.market_analysis));
    assert.equal(audit.triggerType, priceStop ? 'price' : 'percent');
    assert.equal(context.metadata.triggerType, audit.triggerType);
    assert.equal(context.metadata.currentPrice, current);
    if (priceStop) {
      assert.equal(audit.triggerPrice, boundary);
      assert.equal(audit.triggerSource, 'positions.stop_loss');
      assert(Math.abs(audit.stopLossThreshold - (-0.2)) < 1e-8);
      assert.match(String(row.decision), /固定止损价/);
      assert.doesNotMatch(String(row.decision), /-12\.00/);
    } else {
      assert.equal(audit.trigger, 'risk_stop'); assert.equal(audit.stopLossThreshold, -12);
      assert.match(String(row.decision), /-12\.00/);
    }
  }

  // Exercise the actual journal writer and receipt verifier, including signed short quantities.
  await (await import('../../src/portfolio/store')).initPortfolio(db);
  const { mockNativeStops } = await import('./helpers/protectiveStops');
  const { ensureNativeProtection, verifiedNativeStopPrice } = await import('../../src/services/nativeProtection');
  const { nativeProtectionPrefix } = await import('../../src/services/nativeProtectionJournal');
  const { quantEnvironment } = await import('../../src/quant/environment');
  const { PROTECTION_MAX_GAP_MS } = await import('../../src/quant/protectionEvidence');
  Object.assign(process.env, { GATE_API_KEY: 'offline', GATE_API_SECRET: 'offline', GATE_USE_TESTNET: 'true', OKX_USE_TESTNET: 'true' });
  for (const exchange of ['binance', 'gate', 'okx']) for (const side of ['long', 'short'] as const) {
    process.env.EXCHANGE = exchange;
    resetExchangeClient();
    client = Object.assign(createExchangeClient(), { getFuturesCandles: client.getFuturesCandles, getFuturesTicker: client.getFuturesTicker });
    const long = side === 'long';
    const hard = long ? 99.9 : 100.1;
    const boundary = long ? 99.75015 : 100.25015;
    const near = long ? 99.85 : 100.15;
    const soft = long ? 99.93 : 100.07;
    const snapshot = await fixture(side, 'medium_term', long ? 101 : 99, 0, hard);
    snapshot[0].size = long ? '1' : '-1';
    await db.execute({ sql: "UPDATE positions SET exchange=?", args: [exchange] });
    const id = exchange + '-' + side;
    const api: any = { ...mockNativeStops(id), getPositions: async () => snapshot,
      getContractInfo: async () => ({ priceTick: 0.01, lotSize: 1, quantoMultiplier: 1 }),
      getFundingRateHistory: async () => [], getPendingOrderRisk: async () => [] };
    const key = nativeProtectionPrefix + 'BTC_USDT:' + side;
    await ensureNativeProtection(db, api, { stopOnly: true });
    const raw = (await db.execute({ sql: "SELECT value FROM system_config WHERE key=?", args: [key] })).rows[0].value;
    const state = JSON.parse(String(raw));
    assert.equal(state.id, id);
    assert.equal(state.price, hard);
    const leg = { environment: quantEnvironment().id, symbol: 'BTC', side, positionUid: 'fixture', entryId: 'entry', quantity: 1 };
    assert.equal(await verifiedNativeStopPrice(db, key, leg), hard);
    for (const change of [{ positionUid: 'new' }, { entryId: 'new' }, { quantity: 2 }, { environment: 'other' }])
      assert.equal(await verifiedNativeStopPrice(db, key, { ...leg, ...change }), undefined);
    const checkPrice = async (mark: number, expected: number, softStopLoss?: number) => {
      calls = 0;
      await db.execute({ sql: "UPDATE positions SET intent_note=?", args: [JSON.stringify({ softStopLoss })] });
      const intents = await stop.runStopLossCheck([{ ...snapshot[0], markPrice: String(mark) }]);
      assert.equal(calls, expected, [exchange, side, mark, softStopLoss].join(' '));
      assert.equal(intents.length, expected);
      if (expected) assert.equal(context.metadata.triggerSource, softStopLoss ? 'intent_note.softStopLoss' : 'positions.stop_loss');
    };
    await checkPrice(near, 0);
    await checkPrice(near, 0);
    assert.equal(stop.computeEffectiveHardStopTriggerPrice(side, soft, hard, 15).buffered, false);
    await checkPrice(boundary + (long ? 0.00001 : -0.00001), 0);
    await checkPrice(boundary, 1);
    await checkPrice(long ? 99.74 : 100.26, 1);
    await checkPrice(long ? 99.92 : 100.08, 1, soft);
    await checkPrice(soft, 1, soft);
    await checkPrice(hard, 1, hard);
    await checkPrice(boundary, 1, soft);
    calls = 0;
    const duplicate = { ...snapshot[0], markPrice: String(boundary) };
    assert.equal((await stop.runStopLossCheck([duplicate, duplicate])).length, 1);
    assert.equal(calls, 1, 'one exit for overlapping soft and hard breaches in a duplicated snapshot');
    for (const change of [{ id: undefined, orderId: id }, { environment: undefined }, { pending: {} },
      { cleanupPending: true }, { retiredIds: [id] }, { id: 'replaced' }, { contract: 'ETH_USDT' }, { price: hard + 0.01 }]) {
      await db.execute({ sql: "UPDATE system_config SET value=? WHERE key=?", args: [JSON.stringify({ ...state, ...change }), key] });
      await checkPrice(near, 1);
    }
    await db.execute({ sql: "UPDATE system_config SET value=? WHERE key=?", args: [raw, key] });
    const clock = Date.now;
    try {
      Date.now = () => clock() + PROTECTION_MAX_GAP_MS + 1;
      assert.equal(await verifiedNativeStopPrice(db, key, leg), undefined);
    } finally { Date.now = clock; }
    const stream = exchange === 'binance' ? (await import('../../src/services/binanceUserDataStream')).binanceUserDataStream
      : exchange === 'gate' ? (await import('../../src/services/gateUserDataStream')).gateUserDataStream
      : (await import('../../src/services/okxUserDataStream')).okxUserDataStream;
    const notify = (orderId = "799", direction?: string) => {
      const signal = 'handleParsedMessage' in stream
        ? stream.handleParsedMessage({ e: 'ALGO_UPDATE', o: { s: 'BTCUSDT', o: 'STOP_MARKET', X: 'CANCELED', aid: orderId, ps: direction?.toUpperCase() } })
        : stream.handleParsedPayload(exchange === 'gate'
          ? { event: 'update', channel: 'futures.autoorders', result: [{ initial: { contract: 'BTC_USDT', auto_size: direction && 'close_' + direction }, id: orderId, finish_as: 'cancelled' }] }
          : { arg: { channel: 'orders-algo' }, data: [{ instId: 'BTC-USDT-SWAP', algoId: orderId, posSide: direction, state: 'canceled' }] });
      assert.ok(signal.relevant);
      stream.stop(); // Cancel the debounce timer without running reconciliation.
    };
    notify();
    await checkPrice(near, 1);
    const refresh = () => ensureNativeProtection(db, api, { stopOnly: true });
    await refresh();
    await checkPrice(near, 0);
    const readStop = api.getProtectiveStop;
    api.getProtectiveStop = async (...args: any[]) => {
      const old = await readStop(...args);
      notify();
      return old;
    };
    await refresh();
    await checkPrice(near, 1); // A response from before the notification cannot restore the buffer.
    api.getProtectiveStop = readStop;
    await refresh();
    await checkPrice(near, 0);
    if (exchange === 'binance' && long) {
      const { execFileSync } = await import('node:child_process');
      execFileSync(process.execPath, ['--import', 'tsx', 'tests/system/helpers/stopRestart.ts',
        process.env.DATABASE_URL!, key, JSON.stringify(leg)], { timeout: 60000 });
      await checkPrice(near, 1);
      await refresh();
      await checkPrice(near, 0);
    }
    const { readBook } = await import('../../src/portfolio/capture');
    const { defaults } = await import('../../src/portfolio/policy');
    const active = await readStop('BTC_USDT', id);
    await api.cancelProtectiveStop('BTC_USDT', id);
    await checkPrice(near, 0); // Remote-only change is still unobserved.
    const book = await readBook(db, api, leg.environment, defaults, Date.now());
    assert.equal(book.holdings[0].protected, false);
    await checkPrice(near, 1);
    api.getProtectiveStop = async () => active;
    await assert.rejects(refresh(), /终态/);
    await checkPrice(near, 1); // A late active receipt cannot reopen the terminal ID.
    // A new verified order recovers coverage. A matching cancellation persists through a stale refresh.
    const nextId = id + '-new';
    Object.assign(api, mockNativeStops(nextId));
    await db.execute({ sql: "DELETE FROM system_config WHERE key=?", args: [key] });
    await refresh();
    await checkPrice(near, 0);
    notify(id, side); // A delayed cancellation for the previous ID must not invalidate its replacement.
    await checkPrice(near, 0);
    notify(nextId, side);
    await checkPrice(near, 1);
    await assert.rejects(refresh(), /终态/);
    await checkPrice(near, 1);
    assert.equal((await db.execute({ sql: "SELECT status FROM native_protection_intents WHERE order_id=?", args: [nextId] })).rows[0].status, 'closed');
    // The exchange ID does not exist in the pointer or journal when the notification arrives.
    const { snapshotStopRevisions, terminalKey } = await import('../../src/services/nativeStopRevision');
    await db.execute({ sql: "DELETE FROM system_config WHERE key=?", args: [key] });
    const gap = mockNativeStops("801");
    Object.assign(api, gap);
    api.placeProtectiveStop = async (contract: string, direction: typeof side, price: number) => {
      const placed = await gap.placeProtectiveStop(contract, direction, price);
      const ptr = JSON.parse(String((await db.execute({ sql: "SELECT value FROM system_config WHERE key=?", args: [key] })).rows[0].value));
      assert.ok(ptr.pending.clientOrderId && !ptr.pending.id);
      if (exchange === 'binance' && long) {
        const { execFileSync } = await import('node:child_process');
        execFileSync(process.execPath, ['--import', 'tsx', 'tests/system/helpers/stopRestart.ts',
          process.env.DATABASE_URL!, key, JSON.stringify(leg), placed], { timeout: 90000 });
      } else {
        notify(placed, side);
        await snapshotStopRevisions(db, leg.environment);
      }
      notify("800", side);
      await snapshotStopRevisions(db, leg.environment);
      return placed;
    };
    await assert.rejects(refresh(), /终态/);
    for (const canceled of ['801', '800']) {
      const marker = terminalKey(leg.environment, 'BTC_USDT', side, canceled);
      assert.equal((await db.execute({ sql: "SELECT value FROM system_config WHERE key=?", args: [marker] })).rows[0].value, canceled);
    }
    assert.equal((await db.execute({ sql: "SELECT status FROM native_protection_intents WHERE environment=? AND side=? AND order_id='801'",
      args: [leg.environment, side] })).rows[0].status, 'closed');
    await checkPrice(near, 1);
    Object.assign(api, mockNativeStops('802'));
    await refresh();
    notify('801', side);
    await checkPrice(near, 0);
    await checkPrice(boundary, 1, soft);
    if (exchange === 'okx' && side === 'short') {
      api.getPositions = async () => { throw new Error('offline snapshot unavailable'); };
      await assert.rejects(ensureNativeProtection(db, api, { stopOnly: true }));
      assert.equal(await verifiedNativeStopPrice(db, key, leg), undefined, 'failed check invalidates recent evidence');
    }
    await db.execute({ sql: "DELETE FROM system_config WHERE key=?", args: [key] });
  }
  process.env.EXCHANGE = 'binance';
  resetExchangeClient();
  client = Object.assign(createExchangeClient(), { getFuturesCandles: client.getFuturesCandles, getFuturesTicker: client.getFuturesTicker });
  process.env.TRADING_STRATEGY = 'ai-autonomous';
  setRuntimeConfigOverrides({ STOPLOSS_CONFIRMATION_CHECKS: '2', MIN_HOLD_MS_STOPLOSS: '0', MIN_PROFIT_FLOOR_PERCENT: '3' });
  const soft = await fixture('long', 'scalp', 99.82);
  await stop.runStopLossCheck(soft);
  assert.equal(calls, 0, 'soft stop still requires two observations');
  await stop.runStopLossCheck([{ ...soft[0], markPrice: '100' }]);
  await stop.runStopLossCheck(soft);
  assert.equal(calls, 0, 'recovery resets the confirmation sequence');
  await new Promise(resolve => setTimeout(resolve, 2));
  await stop.runStopLossCheck(soft);
  assert.equal(calls, 1, 'two consecutive observations trigger');
  assert.equal(context.riskObservation.confirmationMode, 'consecutive_with_ttl');
  assert.equal(context.riskObservation.state.confirmationCount, 2);
  assert.equal(context.riskObservation.state.lastRecoveryAt, null);
  assert.ok(context.riskObservation.state.firstConfirmationAt <= context.riskObservation.state.lastConfirmationAt);
  const realNow = Date.now;
  let clock = realNow();
  Date.now = () => clock;
  try {
    await stop.runStopLossCheck([]);
    const timed = await fixture('long', 'scalp', 99.82);
    await stop.runStopLossCheck(timed);
    clock += 60001;
    await stop.runStopLossCheck(timed);
    assert.equal(calls, 0, 'expired confirmation cannot close');
    clock += 10000;
    await stop.runStopLossCheck(timed);
    assert.equal(calls, 1, 'fresh consecutive confirmation closes');
    assert.equal(context.riskObservation.state.confirmationWindowMs, 60000);
    for (const side of ['long', 'short'] as const) for (const profile of ['medium_term', 'long_term'] as const)
      for (const peak of [3, 20]) {
      await stop.runStopLossCheck([]);
      const swing = await fixture(side, profile, side === 'long' ? 99.5 : 100.5, peak);
      clock += 24 * 3600000;
      for (const atrAvailable of [false, true, false, true]) {
        client.getFuturesCandles = async () => atrAvailable
          ? Array.from({length: 40}, (_, i) => ({t: i, o: 100, h: 100.1, l: 99.9, c: 100, v: 1000})) : [];
        clearMonitoringCache();
        for (let i = 0; i < 2; i++) {
          clock += 10000;
          await stop.runStopLossCheck(swing);
          assert.equal(calls, 0, `${profile}/${side}: low ATR and recovery must not close -1% ROI, peak=${peak}`);
        }
      }
      if (peak === 20) {
        const buffer = profile === 'long_term' ? 4 : 3;
        const breach = [{ ...swing[0], markPrice: String(100 * (1 + (side === 'long' ? -1 : 1) * (buffer + 0.1) / 200)) }];
        clock += 10000;
        await stop.runStopLossCheck(breach);
        assert.equal(calls, 0, 'actual buffer breach still needs confirmation');
        clock += 10000;
        await stop.runStopLossCheck(breach);
        assert.equal(calls, 1, 'profit protection remains active beyond the horizon buffer');
        assert.equal(context.riskObservation.state.profitBufferRoiPercent, buffer);
        assert.equal(context.riskObservation.state.profitAwareActive, 1);
      }
    }
    client.getFuturesCandles = async () => [];
    for (const profile of ['medium_term', 'long_term'] as const) {
      const key = profile === 'medium_term' ? 'STOPLOSS_MEDIUM_PROFIT_MIN_AGE_MS' : 'STOPLOSS_LONG_PROFIT_MIN_AGE_MS';
      const buffer = profile === 'medium_term' ? 3 : 4;
      await stop.runStopLossCheck([]);
      const young = await fixture('short', profile, 100 * (1 + (buffer + 0.1) / 200), 20);
      await db.execute({sql:"UPDATE positions SET opened_at=? WHERE position_uid='fixture'",args:[new Date(clock-600000).toISOString()]});
      setRuntimeConfigOverrides({[key]: profile === 'medium_term' ? 3600000 : 14400000});
      clock += 10000; await stop.runStopLossCheck(young);
      clock += 10000; await stop.runStopLossCheck(young);
      assert.equal(calls,0,'positive profit maturity still blocks young position protection');
      setRuntimeConfigOverrides({[key]:0});
      clock += 10000; await stop.runStopLossCheck(young);
      assert.equal(calls,0,'zero maturity does not skip confirmation');
      clock += 10000; await stop.runStopLossCheck(young);
      assert.equal(calls,1,'zero maturity takes effect in actual monitor for both swing horizons');
      assert.equal(context.riskObservation.state.profitAwareActive,1);
    }
  } finally { Date.now = realNow; }
  const deadline = Date.now() + 3000;
  let monitors = new Set<string>();
  do {
    const saved = (await db.execute("SELECT payload FROM quant_events WHERE status='risk_config_observed'")).rows;
    monitors = new Set(saved.map(row => JSON.parse(String(row.payload)).riskObservation.monitor));
    if (monitors.has("stop_loss") && monitors.has("trailing_stop")) break;
    await new Promise(resolve => setTimeout(resolve, 10));
  } while (Date.now() < deadline);
  assert.ok(monitors.has("stop_loss") && monitors.has("trailing_stop"), "real monitor hooks append effective parameter samples independently of exit orders");
} finally {
  trailing.stopTrailingStopMonitor(); stop.stopStopLossMonitor();
  (closePositionTool as any).execute = originalClose;
  db.close();
}
console.log('PASS scalp trailing levels/boundaries/gaps, long/short monitor confirmations, hard-stop priority and price/ROI audit');
process.exit(0);
