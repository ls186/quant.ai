import "./helpers/offlineTrading.mjs";
import assert from "node:assert/strict";
Object.assign(process.env, { EXCHANGE: "binance", BINANCE_USE_TESTNET: "true", SYMBOL_FILTER_MODE: "blacklist", MARKET_GATE_PROFILE_MODE: "off" });
const { createClient } = await import("../../src/database/runtimeClient");
const db = createClient({ url: process.env.DATABASE_URL! });
await db.execute("CREATE TABLE IF NOT EXISTS system_config (key TEXT PRIMARY KEY, value TEXT, updated_at INTEGER)");
const { BinanceClient } = await import("../../src/services/binanceClient");
const original = BinanceClient.prototype.getAllContracts;
let calls = 0;
BinanceClient.prototype.getAllContracts = async () => {
  calls++;
  return ["AAA", "BBB", "CCC", "DDD"].map(symbol => ({ name: `${symbol}_USDT`, status: "TRADING", contractType: "PERPETUAL", quoteAsset: "USDT", marginAsset: "USDT", listedAt: Date.now() - 86400000 }));
};
const { CandidatePoolManager } = await import("../../src/scanner/dataAcquisition/candidatePoolManager");
const { setBlacklist, setWhitelist, setSymbolFilterMode } = await import("./helpers/legacyPolicyFixture");
const { getCachedListingTimes } = await import("../../src/system/tradableUniverse");
const manager = new CandidatePoolManager({ maxPoolSize: 2, minPoolSize: 2, autoAdjustPoolSize: false, minVolume24h: 1, minAbsPriceChange: 0 });
const snapshot = (symbol: string) => ({ symbol: `${symbol}_USDT`, price: 100, volume24h: 20000000, priceChange24h: 5, high24h: 105, low24h: 95, timestamp: Date.now() });
try {
  const [first, merged] = await Promise.all([manager.coarseScan([snapshot("AAA"), snapshot("BBB")]), manager.coarseScan([snapshot("CCC")])]);
  assert.strictEqual(first, merged, "Overlapping scans share one result");
  assert.equal(first.candidates.length, 2);
  assert(first.candidates.every(c => c.discoverySources?.includes("new_listing")));
  await manager.coarseScan([snapshot("CCC"), snapshot("DDD")]);
  assert.deepEqual(manager.getCandidateSymbols().sort(), ["CCC_USDT", "DDD_USDT"], "Old TTL entries cannot overflow pool");
  assert.equal(calls, 1, "Rankings reuse instrument cache");
  assert.equal(getCachedListingTimes().size, 4);
  await setBlacklist(["AAA", "BBB", "CCC", "DDD"]);
  const blocked = await manager.coarseScan([snapshot("CCC"), snapshot("DDD")]);
  assert.equal(blocked.candidates.length, 0, "Empty allowed set never admits excluded symbols");
  assert.deepEqual(manager.filterByPool([snapshot("AAA")] as any), []);
  await setSymbolFilterMode("whitelist");
  await setWhitelist(["AAA"]);
  const conflict = await manager.coarseScan([snapshot("AAA"), snapshot("BBB")]);
  assert.deepEqual(conflict.candidates, [], "Explicit deny also applies to the whitelist");
  await setBlacklist([]);
  const whitelisted = await manager.coarseScan([snapshot("AAA"), snapshot("BBB")]);
  assert.deepEqual(whitelisted.candidates.map(c => c.symbol), ["AAA_USDT"]);

  // 核心锚点保底测试：黑名单模式下，横盘日（|change| < minAbsPriceChange）白名单锚点不被淘汰，普通币被过滤
  await setSymbolFilterMode("blacklist");
  await setBlacklist([]);
  await setWhitelist(["AAA"]);
  const quietManager = new CandidatePoolManager({
    maxPoolSize: 2,
    minPoolSize: 1,
    autoAdjustPoolSize: false,
    minVolume24h: 1,
    minAbsPriceChange: 2,
  });
  const quietResult = await quietManager.coarseScan([
    { ...snapshot("AAA"), priceChange24h: 0.1, volume24h: 50_000_000 },
    { ...snapshot("BBB"), priceChange24h: 0.1, volume24h: 60_000_000 },
    { ...snapshot("CCC"), priceChange24h: 4.5, volume24h: 25_000_000 },
  ]);
  assert.deepEqual(
    quietResult.candidates.map(c => c.symbol).sort(),
    ["AAA_USDT", "CCC_USDT"],
    "Blacklist mode retains un-blacklisted whitelist anchors on quiet sideways days while still filtering non-anchor flat symbols",
  );

  process.env.BINANCE_USE_TESTNET = "false";
  assert.equal(getCachedListingTimes().size, 0, "Listing cache does not leak across environments");
  console.log("PASS discovery pool: coalescing, capacity, exclusion, empty pool, cached metadata, whitelist and blacklist core-anchor retention");
} finally {
  BinanceClient.prototype.getAllContracts = original;
  db.close();
}
