import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import assert from "node:assert/strict";

const exchange = process.argv[2];
if (exchange !== "gate" && exchange !== "okx")
	throw Error("expected gate or okx");
const tmp = mkdtempSync(join(tmpdir(), "universe-smoke-"));
for (const k of Object.keys(process.env))
	if (
		/^(BINANCE|OKX|GATE|SCANNER|QUANT|MARKET_DISCOVERY|TRADING_|TELEGRAM)/.test(
			k,
		)
	)
		delete process.env[k];
Object.assign(process.env, {
	EXCHANGE: exchange,
	TRADING_ACCOUNT_ID: "readonly-batch",
	GATE_USE_TESTNET: "true",
	OKX_USE_TESTNET: "true",
	GATE_API_KEY: "demo",
	GATE_API_SECRET: "demo",
	OKX_API_KEY: "demo",
	OKX_API_SECRET: "demo",
	OKX_API_PASSPHRASE: "demo",
	MARKET_DISCOVERY_MODE: "shared",
	SYMBOL_FILTER_MODE: "blacklist",
	TELEGRAM_ENABLED: "false",
	DATABASE_URL: pathToFileURL(join(tmp, "read.db")).href,
});
const request = globalThis.fetch;
const paths: string[] = [];
const start = Date.now();
const deadline = AbortSignal.timeout(18000);
setTimeout(() => process.exit(1), 20000).unref();
globalThis.fetch = async (input, opts) => {
	const url = new URL(input instanceof Request ? input.url : input.toString());
	if (
		url.protocol !== "https:" ||
		!["api-testnet.gateapi.io", "www.okx.com", "api.gateio.ws"].includes(
			url.hostname,
		) ||
		![
			"/api/v4/futures/usdt/contracts",
			"/api/v4/futures/usdt/tickers",
			"/api/v5/public/instruments",
			"/api/v5/market/tickers",
			"/api/v5/market/candles",
			"/api/v4/futures/usdt/candlesticks",
		].includes(url.pathname) ||
		(opts?.method || "GET") !== "GET" ||
		paths.length >= 4
	)
		throw Error("unexpected probe request");
	paths.push(url.pathname);
	return request(url, {
		...opts,
		method: "GET",
		redirect: "error",
		signal: deadline,
	});
};
const { quantDb } = await import("../src/quant/storage");
await quantDb.execute(
	"CREATE TABLE system_config(key TEXT PRIMARY KEY,value TEXT,updated_at TEXT)",
);
const { universe } = await import("../src/marketDiscovery/universeService");
const { batchMetrics } = await import("../src/marketDiscovery/marketBatch");
const config = {
	execution: "testnet",
	strategies: ["range_reversion"],
} as const;
const [short, ai] = await Promise.all([
	universe("15m", { ...config, strategies: [...config.strategies] }),
	universe("ai"),
]);
const hit = await universe("15m", {
	...config,
	strategies: [...config.strategies],
});
console.log(
	JSON.stringify({
		exchange,
		ms: Date.now() - start,
		paths,
		batchMetrics,
		eligible: short.eligible,
		examined: short.examined,
		selected: short.symbols.length,
		ai: ai.symbols.length,
		excluded: short.excluded,
	}),
);
assert.equal(hit.snapshotId, short.snapshotId);
assert.equal(batchMetrics.fetched, 1);
assert.ok(short.symbols.length > 0 && short.symbols.length <= 30);
assert.ok(ai.symbols.length > 0 && ai.symbols.length <= 20);
const { createExchangeClient } = await import("../src/services/exchangeClient");
const { scoreTrend } = await import("../src/marketDiscovery/trendUniverse");
const trend = await universe("4h");
assert.ok(trend.symbols.length <= 30 && trend.symbols.includes("ETH"));
const rows = await createExchangeClient().getFuturesCandles(
	"ETH_USDT",
	"4h",
	210,
);
const sample = scoreTrend("ETH", rows, Date.now());
console.log(
	JSON.stringify({
		exchange,
		shortlist: trend.symbols.length,
		rows: rows.length,
		valid: Number.isFinite(sample.score),
		paths,
		ms: Date.now() - start,
	}),
);
assert.equal(batchMetrics.fetched, 1);
quantDb.close();
process.exit(0);
