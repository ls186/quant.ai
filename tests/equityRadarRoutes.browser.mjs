import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

const origin = "http://quant.test";
const browser = await chromium.launch(
	existsSync(chromium.executablePath()) ? {} : { channel: "chrome" },
);
// Use the production routes in-process. The only database is the offline fixture.
await import("./system/helpers/offlineTrading.mjs");
Object.assign(process.env, {
	EXCHANGE: "binance", BINANCE_USE_TESTNET: "true", TRADING_ACCOUNT_ID: "demo",
	TOKENIZED_STOCK_CONTRACT_WATCHLIST: "NVDA", CLOSE_POSITION_PASSWORD: "valid", NODE_ENV: "production",
});
const { quantDb: db } = await import("../src/quant/storage");
await db.execute("CREATE TABLE system_config(key TEXT PRIMARY KEY,value TEXT,updated_at TEXT)");
const setLegacy = value => db.execute({
	sql: "INSERT OR REPLACE INTO system_config(key,value) VALUES('runtime:TOKENIZED_STOCK_CONTRACT_WATCHLIST',?)",
	args: [value],
});
await import("./system/helpers/verifiedBinance");
const { BinanceClient } = await import("../src/services/binanceClient");
BinanceClient.prototype.getWhitelistRankingTickers = async () => [];
const metadata = BinanceClient.prototype.getTradFiEquityContracts;
let changeDuringVerification = false;
BinanceClient.prototype.getTradFiEquityContracts = async () => {
	const rows = await metadata();
	if (changeDuringVerification) {
		changeDuringVerification = false;
		await setLegacy("NVDA,SPY-PERP"); // same bases, different raw CSV after compare read
	}
	return [...rows, { ...rows[0], symbol: "AMDUSDTUSDT", name: "AMDUSDT_USDT" }];
};
const { bindLegacyPolicyScopes, readPolicy } = await import("../src/system/instrumentPolicy");
await bindLegacyPolicyScopes();
const { createApiRoutes } = await import("../src/api/routes");
const app = createApiRoutes();
const asset = "tokenized_equity_derivative";
const path = "/api/market-discovery/policy";
const rp = "/api/tokenized-stock-contracts/radar";
const errors = [];
let token, lastPreview, lastApply;
try {
	const page = await browser.newPage({
		locale: "zh-CN",
		serviceWorkers: "block",
	});
	page.setDefaultTimeout(5000);
	page.on("pageerror", (error) => errors.push(error.message));
	await page.routeWebSocket("**/*", (socket) => socket.close());
	await page.route("**/*", async (route) => {
		const request = route.request();
		const url = new URL(request.url());
		if (url.origin !== origin) return route.abort();
		if (!url.pathname.startsWith("/api/")) {
			const path = fileURLToPath(
				new URL(
					"../public" + (url.pathname === "/" ? "/index.html" : url.pathname),
					import.meta.url,
				),
			);
			return existsSync(path)
				? route.fulfill({ path })
				: route.fulfill({ status: 404 });
		}
		if (url.pathname === "/api/login" || url.pathname.startsWith(path) || url.pathname === rp) {
			const response = await app.request(url.pathname + url.search, {
				method: request.method(), headers: request.headers(), body: request.postData() ?? undefined,
			});
			const json = await response.json();
			if (json.token) token = json.token;
			if (url.pathname.endsWith("/preview")) lastPreview = response.status;
			if (url.pathname.endsWith("/apply")) lastApply = response.status;
			return route.fulfill({ json, status: response.status });
		}
		if (url.pathname === "/api/features") return route.fulfill({ json: { tokenizedStockModule: true } });
		return route.fulfill({ json: { success: true, positions: [], data: [], items: [] } });
	});
	const radar = () => page.click("#tokenized-equities-tab");
	const field = "#symbol-whitelist";
	const confirm = ".policy-confirm footer button:last-child";
	const save = () => page.click("#scanner-symbol-filter-save");
	const settled = () => page.waitForFunction(() => !window.scannerManager._savingSymbolFilter);
	const reload = async () => {
		await page.click("#policy-reload");
		assert.equal(await page.textContent(confirm), "合并草稿");
		await page.click(confirm);
		await page.waitForFunction(() => !document.querySelector("#global-symbol-filter-panel").inert);
	};
	await page.goto(origin);
	await page.fill("#password-input", "valid");
	await page.click("#btn-confirm");
	await page.locator("#dashboard-workspace").waitFor();
	await radar();
	await page.waitForSelector("[data-radar-select=AMDUSDT]");
	const headers = { Authorization: "Bearer " + token, "Content-Type": "application/json" };
	const post = (action, body, auth = headers) => app.request(path + "/" + action, {
		method: "POST", headers: auth, body: JSON.stringify(body),
	});
	const listed = async () => {
		const report = await (await app.request(rp, { headers })).json();
		return report.marketMatrix.filter(row => row.inWatchlist).map(row => row.symbol).sort();
	};
	for (const action of ["preview", "apply"]) assert.equal((await post(action, {}, {})).status, 403);
	assert.equal((await app.request(path + "?assetClass=" + asset)).status, 403);
	assert(!(await (await app.request(rp)).json()).policyScope);
	const initial = await readPolicy(asset);
	assert.equal((await post("preview", { ...initial, legacyWatchlistVersion: undefined })).status, 409);
	const denyShort = await (await post("preview", {
		...initial, allowedSymbols: ["NVDA", "AMD"], deniedSymbols: ["AMD_USDT"],
	})).json();
	assert.deepEqual(denyShort.conflicts, ["AMD"]);
	assert.deepEqual(denyShort.added, []);
	assert.equal((await post("preview", { ...initial, deniedSymbols: ["AMDUSDTUSDT"] })).status, 400);
	for (const symbol of ["AMDUSDTUSDT", "AMDUSDT_USDT", "AMDUSDT"]) {
		const response = await post("preview", { ...initial, allowedSymbols: ["NVDA", symbol] });
		assert.equal(response.status, 400, symbol);
	}
	assert.equal((await post("preview", { ...initial, allowedSymbols: Array(2001).fill("AMD") })).status, 400);
	await page.click("[data-radar-allow-base=AMDUSDT]");
	await page.waitForFunction(() => document.querySelector("#equity-radar-batch").textContent.includes("失败 1"));
	await page.click("[data-radar-select=AMDUSDT]");
	await page.click("[data-radar-select=NVDX]");
	await page.click("#radar-add");
	await page.waitForSelector(field);
	assert.equal(await page.inputValue(field), "NVDA\nNVDX");
	assert.match(await page.textContent("#equity-radar-batch"), /新增 1 · 重复跳过 0 · 失败 1 · 合约标识有歧义 AMDUSDTUSDT/);
	await page.click("#policy-edit");
	await save();
	await page.click(".policy-confirm footer button:first-child");
	await settled();
	assert.equal(lastPreview, 200);
	assert.equal(lastApply, undefined);

	// No runtime cache invalidation. Radar and policy must both reflect this write.
	await setLegacy("NVDA,SPY_PERP");
	assert.deepEqual(await listed(), ["NVDAUSDT", "SPYUSDT"]);
	await save();
	await settled();
	assert.equal(lastPreview, 409);
	assert.equal(await page.inputValue(field), "NVDA\nNVDX");
	await reload();
	assert.equal(await page.inputValue(field), "NVDA\nSPY\nNVDX");
	await save();
	await page.waitForSelector(confirm);
	changeDuringVerification = true;
	await page.click(confirm);
	await settled();
	assert.equal(lastApply, 409);
	assert.equal((await readPolicy(asset)).revision, 0);
	assert.equal(await page.inputValue(field), "NVDA\nSPY\nNVDX");
	await reload();
	await save();
	await page.click(confirm);
	await settled();
	assert.equal(lastApply, 200);
	await page.waitForFunction(() => !document.querySelector("[data-radar-select=NVDX]"));
	assert.deepEqual(await listed(), ["NVDAUSDT", "NVDXUSDT", "SPYUSDT"]);
	assert.deepEqual((await readPolicy(asset)).allowedSymbols, ["NVDA", "SPY", "NVDX"]);
	assert(await page.locator("[data-radar-select=AMD]").count());
	assert(await page.locator("[data-radar-select=AMDUSDT]").count());

	// The ordinary contract can still be added individually and never grants the long one.
	await radar();
	await page.click("[data-radar-allow-base=AMD]");
	await page.waitForSelector(field);
	await save();
	await page.click(confirm);
	await settled();
	const saved = await readPolicy(asset);
	assert.equal(saved.revision, 2);
	assert(!Object.hasOwn(saved, "legacyWatchlistVersion"));
	const stored = await db.execute("SELECT value FROM system_config WHERE key LIKE 'instrument-policy:v1:tokenized_equity_derivative:%'");
	assert.equal(stored.rows.length, 1);
	assert.deepEqual(JSON.parse(String(stored.rows[0].value)), saved);
	assert.deepEqual(saved.allowedSymbols, ["NVDA", "SPY", "NVDX", "AMD"]);
	assert.deepEqual(await listed(), ["AMDUSDT", "NVDAUSDT", "NVDXUSDT", "SPYUSDT"]);
	assert.equal(await page.evaluate(() => window.scannerManager.saveSymbolFilter()), false);
	assert.equal((await readPolicy(asset)).revision, 2);
	const limits = await page.evaluate(async scope => {
		document.querySelector("#symbol-whitelist").value = Array.from({ length: 1999 }, (_, i) => "X" + i).join(",");
		return window.scannerManager.appendRadarDraft(scope, ["QQQ", "QQQ", "COIN", "AMDUSDT"], () => true);
	}, saved.scope);
	assert.deepEqual(limits.added, ["QQQ"]);
	assert.equal(limits.skipped, 1);
	assert.deepEqual(limits.overLimit, ["COIN"]);
	assert.deepEqual(limits.ambiguous, ["AMDUSDT"]);
	assert.deepEqual(errors, []);
	console.log("PASS equity radar production routes, browser and temporary SQLite");
} finally {
	await browser.close();
}
