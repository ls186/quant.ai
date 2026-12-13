/** Independent GET-only verification; never repairs or alters positions. */
import assert from 'node:assert/strict';
import {readFileSync,writeFileSync,realpathSync} from 'node:fs';
import {join,basename} from 'node:path';
import {smokeOptions,smokeTransportGuard} from '../tests/system/helpers/binanceSmokeGuard';
const runtime=realpathSync(process.argv[2]),output=process.argv[3];
assert(basename(runtime).startsWith('binance-quant-smoke-'),'Requires isolated smoke ledger');
assert(output,'Output report path required');
const previous=JSON.parse(readFileSync(join(runtime,'report.json'),'utf8'));
assert.equal(realpathSync(previous.runtime),runtime);assert.notEqual(previous.status,'running');
Object.assign(process.env,{DATABASE_URL:`file:${join(runtime,'trading.db').replaceAll('\\','/')}`,BINANCE_USE_WEBSOCKET:'false',
  TRADING_LOOPS_ENABLED:'false',NOTIFICATION_ENABLED:'false',ENABLE_TELEGRAM_COMMANDS:'false',SCANNER_MARKET_DATA_SOURCE:'execution'});
const transport=smokeTransportGuard(smokeOptions(process.env,false,false,false,undefined,true),globalThis.fetch);globalThis.fetch=transport.fetch;
const {createClient}=await import('@libsql/client');
const {createExchangeClient}=await import('../src/services/exchangeClient');
const {quantEnvironment}=await import('../src/quant/environment');
const {pendingQuantOrders}=await import('../src/quant/orderJournal');
const {pendingNativeProtections}=await import('../src/services/nativeProtectionJournal');
const {pendingPositionCycleExecutions}=await import('../src/scanner/utils/positionCycleRecovery');
const db=createClient({url:process.env.DATABASE_URL!});
try {
  assert.equal(quantEnvironment().id,previous.environment,'Account/network differs from smoke ledger');
  const client=createExchangeClient(),positions=await client.getPositions(2,{forceRefresh:true}),orders=await client.getPendingOrderRisk();
  assert(positions.every(p=>p.size!==null&&p.size!==undefined&&p.size!==''&&Number.isFinite(Number(p.size))));
  const settings=await client.getTradingConfiguration!(previous.options.symbol+'_USDT');
  const counts={exchangePositions:positions.filter(p=>Number(p.size)!==0).length,exchangeOrders:orders.length,
    localPositions:Number((await db.execute('SELECT COUNT(*) AS n FROM positions WHERE ABS(CAST(quantity AS REAL))>0')).rows[0].n),
    pendingQuant:(await pendingQuantOrders(db)).length,pendingNative:(await pendingNativeProtections(db)).length,
    pendingCycle:(await pendingPositionCycleExecutions(db)).length,
    nativePointers:Number((await db.execute("SELECT COUNT(*) AS n FROM system_config WHERE key LIKE 'safety:native_stop:%'")).rows[0].n)};
  assert(Object.values(counts).every(n=>n===0),JSON.stringify(counts));
  for(const key of ['leverage','hedgeMode','marginType'])assert.equal((settings as any)[key],previous.settingsBefore[key]);
  const report={checkedAt:new Date().toISOString(),passed:true,runtime,counts,settings,transport:transport.calls};
  writeFileSync(output,JSON.stringify(report,null,2));console.log(JSON.stringify(report));
}finally{db.close();}
