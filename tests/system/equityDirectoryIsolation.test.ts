import "./helpers/offlineTrading.mjs";
import assert from "node:assert/strict";

Object.assign(process.env, {
	EXCHANGE: "binance", BINANCE_USE_TESTNET: "true",
	SCANNER_EXCLUDE_TOKENIZED_STOCK_CONTRACTS: "false",
});
const { BinanceClient } = await import("../../src/services/binanceClient");
const { getVerifiedBinanceEquityDirectory: directory } = await import("../../src/services/tokenizedStockContractUniverse");
const { isTokenizedStockContractSymbol } = await import("../../src/services/tokenizedStockContractConfig");
const { getTradableUniverse, shouldIncludeInScannerUniverse, isCachedBinanceCryptoContract } = await import("../../src/system/tradableUniverse");
const original = BinanceClient.prototype.getTradFiEquityContracts;
const all = BinanceClient.prototype.getAllContracts;
const clock = Date.now;
const valid = {
	symbol: "FIXTUREUSDT", contractType: "TRADIFI_PERPETUAL", underlyingType: "EQUITY",
	quoteAsset: "USDT", marginAsset: "USDT", status: "TRADING", network: "testnet",
};
const crypto = { ...valid, contractType: "PERPETUAL", underlyingType: "COIN", symbol: "BTCUSDT" };
let calls = 0;
try {
	BinanceClient.prototype.getAllContracts = async () => {
		calls++;
		return [valid, crypto, { ...crypto, symbol: "NOUSDT", status: undefined },
			{ ...crypto, symbol: "BADUSDT", contractType: undefined }, { ...crypto, symbol: "OTHERUSDT", network: "live" }];
	};
	const unavailable = { status: "unavailable", symbols: [] };
	Reflect.deleteProperty(BinanceClient.prototype, "getTradFiEquityContracts");
	assert.deepEqual(await directory("testnet"), unavailable);
	BinanceClient.prototype.getTradFiEquityContracts = async () => { throw Error("timeout"); };
	assert.deepEqual(await directory("testnet"), unavailable);
	BinanceClient.prototype.getTradFiEquityContracts = async () => [];
	assert.deepEqual(await directory("testnet"), { status: "empty", symbols: [] });
	for (const row of [crypto, { ...valid, name: "OTHER_USDT" }, { ...valid, status: undefined },
		{ ...valid, network: undefined }, { ...valid, underlyingType: undefined }, { ...valid, quoteAsset: "USD" },
		{ ...valid, marginAsset: "BTC" }, { ...valid, contractType: undefined }]) {
		BinanceClient.prototype.getTradFiEquityContracts = async () => [row];
		assert.deepEqual(await directory("testnet"), unavailable);
	}
	BinanceClient.prototype.getTradFiEquityContracts = async () => [crypto, valid];
	assert.deepEqual(await directory("live"), unavailable);
	assert.deepEqual(await directory("testnet"), { status: "available", symbols: [valid.symbol] });
	assert.equal(calls, 0, "Equity lookup never consults crypto");
	assert.equal(shouldIncludeInScannerUniverse(valid.symbol), false);
	process.env.BINANCE_USE_TESTNET = "false";
	assert.equal(isTokenizedStockContractSymbol(valid.symbol), false);
	process.env.BINANCE_USE_TESTNET = "true";
	assert.deepEqual((await getTradableUniverse()).map(x => x.symbol), ["BTC"]);
	assert.equal(isCachedBinanceCryptoContract("BTC_USDT"), true);
	assert.equal(isCachedBinanceCryptoContract("FIXTURE_USDT"), false);
	Date.now = () => clock() + 61000;
	assert.equal(isTokenizedStockContractSymbol(valid.symbol), false);
	console.log("PASS equity directory isolation");
} finally {
	Date.now = clock;
	BinanceClient.prototype.getTradFiEquityContracts = original;
	BinanceClient.prototype.getAllContracts = all;
}
