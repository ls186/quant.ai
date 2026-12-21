import "./helpers/offlineTrading.mjs";
import check from "node:assert/strict";
import { tmpdir } from "node:os";
process.env.TOKENIZED_STOCK_MODULE_ENABLED = "true";
function assert(condition: boolean, message: string) {
	if (!condition) throw new Error(message);
}

async function main() {
	process.env.DATABASE_URL = `file:${tmpdir().replace(/\\/g, "/")}/nof1-tokenized-stock-contract-${Date.now()}-${Math.random().toString(16).slice(2)}.db`;
	const { createClient } = await import("../../src/database/runtimeClient");
	const db = createClient({ url: process.env.DATABASE_URL });
	await db.execute("CREATE TABLE IF NOT EXISTS system_config (key TEXT PRIMARY KEY, value TEXT, updated_at INTEGER)");
	db.close();
	process.env.TOKENIZED_STOCK_CONTRACT_ENABLED = "true";
	process.env.TOKENIZED_STOCK_CONTRACT_WATCHLIST = "SPAXUSDT,NVDX_USDT";
	process.env.TOKENIZED_STOCK_CONTRACT_MAX_LEVERAGE = "2";
	process.env.TOKENIZED_STOCK_CONTRACT_BUDGET_USDT = "500";
	process.env.TOKENIZED_STOCK_CONTRACT_EXECUTION_MODE = "testnet";
	process.env.EXCHANGE = "okx";
	process.env.OKX_API_KEY = "test-key";
	process.env.OKX_API_SECRET = "test-secret";
	process.env.OKX_API_PASSPHRASE = "test-passphrase";

	const {
		getTokenizedStockContractSettings,
		registerDynamicTokenizedStockBaseSymbols,
		isTokenizedStockContractBaseSymbol,
		isTokenizedStockContractSymbol,
		normalizeTokenizedStockContract,
	} = await import("../../src/services/tokenizedStockContractConfig");
	const { setRuntimeConfigOverrides, clearRuntimeConfigOverrides } = await import("../../src/utils/runtimeConfig");
	setRuntimeConfigOverrides({ TOKENIZED_STOCK_MODULE_ENABLED: "true", TOKENIZED_STOCK_CONTRACT_ENABLED: "true" });
	delete process.env.TOKENIZED_STOCK_MODULE_ENABLED;
	assert(!(await getTokenizedStockContractSettings()).enabled, "模块默认关闭，即使交易子开关为 true");
	process.env.TOKENIZED_STOCK_MODULE_ENABLED = "false";
	assert(!(await getTokenizedStockContractSettings()).enabled, "环境变量关闭模块");
	process.env.TOKENIZED_STOCK_MODULE_ENABLED = "true";
	assert((await getTokenizedStockContractSettings()).enabled, "显式启用后使用原交易配置");
	clearRuntimeConfigOverrides(["TOKENIZED_STOCK_MODULE_ENABLED", "TOKENIZED_STOCK_CONTRACT_ENABLED"]);
	const {
		classifyTokenizedStockSession,
		getSessionRiskProfile,
	} = await import("../../src/services/tokenizedStockContractSession");
	const { createExchangeClientForExecutionMode } = await import(
		"../../src/services/exchangeClient"
	);
	const {
		filterTokenizedStockContracts,
		resolveTokenizedStockContractRawContracts,
		resolveTokenizedStockContractUniverse,
	} = await import("../../src/services/tokenizedStockContractUniverse");

	const normalized = normalizeTokenizedStockContract("spaxusdt");
	assert(normalized.symbol === "SPAXUSDT", "应保留面向用户的 SPAXUSDT 符号");
	assert(normalized.contract === "SPAX_USDT", "应转换为交易所统一合约 SPAX_USDT");
	assert(normalizeTokenizedStockContract("NVDX_USDT").symbol === "NVDXUSDT", "应兼容下划线合约格式");
	assert(isTokenizedStockContractSymbol("SPAXUSDT"), "SPAXUSDT 应识别为美股代币合约");
	assert(isTokenizedStockContractSymbol("SPAX_USDT"), "SPAX_USDT 应识别为美股代币合约");
	assert(isTokenizedStockContractBaseSymbol("SPAX"), "SPAX base 应识别为美股代币合约");
	assert(!isTokenizedStockContractSymbol("BTCUSDT"), "BTCUSDT 不应识别为美股代币合约");
	assert(!isTokenizedStockContractBaseSymbol("ETH"), "ETH base 不应识别为美股代币合约");

	const originalNow = Date.now;
	const originalBase = process.env.TOKENIZED_STOCK_CONTRACT_BASE_SYMBOLS;
	const initialTime = originalNow();
	try {
		Date.now = () => initialTime;
		process.env.TOKENIZED_STOCK_CONTRACT_BASE_SYMBOLS = "EXAMPLEA-USDT-SWAP";
		check(isTokenizedStockContractSymbol("EXAMPLEA_USDT"));
		process.env.TOKENIZED_STOCK_CONTRACT_BASE_SYMBOLS = "EXAMPLEB";
		check(!isTokenizedStockContractBaseSymbol("EXAMPLEA"));
		check(isTokenizedStockContractBaseSymbol("EXAMPLEB"));
		process.env.TOKENIZED_STOCK_CONTRACT_WATCHLIST = "OTHERX_USDT";
		check(isTokenizedStockContractBaseSymbol("SPAX"));
		check(isTokenizedStockContractBaseSymbol("OTHERX"));
		registerDynamicTokenizedStockBaseSymbols(["DYNA"]);
		check(isTokenizedStockContractBaseSymbol("DYNA"));
		process.env.EXCHANGE = "gate";
		check(!isTokenizedStockContractBaseSymbol("DYNA"));
		process.env.EXCHANGE = "okx";
		registerDynamicTokenizedStockBaseSymbols(["DYNB"]);
		check(!isTokenizedStockContractBaseSymbol("DYNA"));
		check(isTokenizedStockContractBaseSymbol("DYNB"));
		Date.now = () => initialTime + 60000;
		check(!isTokenizedStockContractBaseSymbol("DYNB"));
		check(isTokenizedStockContractBaseSymbol("OTHERX"));
	} finally {
		Date.now = originalNow;
		process.env.EXCHANGE = "okx";
		registerDynamicTokenizedStockBaseSymbols([]);
		if (originalBase == null) delete process.env.TOKENIZED_STOCK_CONTRACT_BASE_SYMBOLS;
		else process.env.TOKENIZED_STOCK_CONTRACT_BASE_SYMBOLS = originalBase;
		process.env.TOKENIZED_STOCK_CONTRACT_WATCHLIST = "SPAXUSDT,NVDX_USDT";
	}
	check(isTokenizedStockContractBaseSymbol("SPAX"));
	check(!isTokenizedStockContractBaseSymbol("OTHERX"));
	const settings = await getTokenizedStockContractSettings();
	assert(settings.enabled, "应读取启用开关");
	assert(settings.watchlist.length === 2, "应读取 watchlist");
	assert(settings.watchlist[0]?.contract === "SPAX_USDT", "watchlist 应保存规范合约名");
	assert(settings.maxLeverage === 2, "应读取低杠杆上限");
	assert(settings.executionMode === "testnet", "应读取测试网执行模式");
	const testnetClient = createExchangeClientForExecutionMode("testnet") as any;
	const liveClient = createExchangeClientForExecutionMode("live") as any;
	assert(testnetClient.isTestnet === true, "testnet 模式必须创建测试网客户端");
	assert(liveClient.isTestnet === false, "live 模式必须创建主网客户端");

	const cachedRawContracts = resolveTokenizedStockContractRawContracts({
		tradableUniverseEntries: [
			{ raw: { name: "SPAX_USDT", status: "TRADING" } },
		],
		exchangeContracts: [{ name: "BTC_USDT", status: "TRADING" }],
	});
	assert(cachedRawContracts.length === 1, "应优先使用全局 universe 缓存");
	assert(cachedRawContracts[0]?.name === "SPAX_USDT", "缓存 raw contract 应保持原始交易所对象");
	const fallbackRawContracts = resolveTokenizedStockContractRawContracts({
		tradableUniverseEntries: [],
		exchangeContracts: [{ name: "NVDX_USDT", status: "TRADING" }],
	});
	assert(fallbackRawContracts[0]?.name === "NVDX_USDT", "缓存为空时应回退交易所全量列表");

	const regular = classifyTokenizedStockSession(
		new Date("2026-06-26T15:00:00Z"),
	);
	assert(regular.session === "regular", "美东 11:00 应归为常规盘");
	const overnight = classifyTokenizedStockSession(
		new Date("2026-06-26T02:00:00Z"),
	);
	assert(overnight.session === "overnight", "美东 22:00 应归为夜盘");
	const weekend = classifyTokenizedStockSession(
		new Date("2026-06-27T15:00:00Z"),
	);
	assert(weekend.session === "closed", "周六应归为休市");

	const regularRisk = getSessionRiskProfile(regular);
	const overnightRisk = getSessionRiskProfile(overnight);
	assert(regularRisk.allowNewEntries, "常规盘应允许新开仓");
	assert(overnightRisk.allowNewEntries, "夜盘第一版应允许高门槛开仓");
	assert(
		overnightRisk.sizeMultiplier < regularRisk.sizeMultiplier,
		"夜盘仓位系数应低于常规盘",
	);
	assert(
		overnightRisk.minConfidence > regularRisk.minConfidence,
		"夜盘 LLM 置信门槛应高于常规盘",
	);
	assert(
		regularRisk.referencePolicy === "hard_block" &&
			overnightRisk.referencePolicy === "warn_and_tighten",
		"参考价策略应为盘中硬拦、夜盘降级",
	);

	const universe = filterTokenizedStockContracts({
		watchlist: settings.watchlist,
		exchange: "binance",
		contracts: [
			{ name: "SPAX_USDT", symbol: "SPAXUSDT", contractType: "TRADIFI_PERPETUAL", underlyingType: "EQUITY", quoteAsset: "USDT", marginAsset: "USDT", status: "TRADING", orderSizeMin: 0.001, lotSize: 0.001 },
			{ name: "BTC_USDT", status: "TRADING", orderSizeMin: 0.001, lotSize: 0.001 },
			{ name: "NVDX_USDT", status: "BREAK", orderSizeMin: 0.001, lotSize: 0.001 },
		],
	});
	assert(universe.tradable.length === 1, "只应允许白名单且交易所可交易的合约");
	assert(universe.tradable[0]?.contract === "SPAX_USDT", "SPAX_USDT 应通过 universe 校验");
	assert(
		universe.blocked.some((item) => item.contract === "NVDX_USDT" && item.reasonCode === "exchange_not_trading"),
		"白名单内但交易所不可交易的合约应被阻断",
	);

	const recoveredUniverse = await resolveTokenizedStockContractUniverse({
		watchlist: settings.watchlist.slice(0, 1),
		exchange: "binance",
		contracts: [],
		getContractInfo: async (contract: string) => ({
			name: contract,
			orderSizeMin: 1,
			orderSizeMax: 20_000,
			lotSize: 1,
		}),
	});
	assert(
		recoveredUniverse.tradable.length === 0,
		"详情缺少产品类型及状态时禁止恢复交易",
	);

	console.log("美股代币合约核心配置与时段测试通过");
}

main().catch((error) => {
	console.error("美股代币合约核心配置与时段测试失败", error);
	process.exit(1);
});
