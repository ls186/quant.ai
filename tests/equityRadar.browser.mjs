import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

const origin = "http://quant.test";
const browser = await chromium.launch(
	existsSync(chromium.executablePath()) ? {} : { channel: "chrome" },
);
const errors = [];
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
		if (url.pathname === "/api/login")
			return route.fulfill({ json: { success: true, token: "mock-session" } });
		const api = url.pathname;
		if (api === "/api/features")
			return route.fulfill({ json: { tokenizedStockModule: true } });
		if (api.endsWith("/radar")) {
			return route.fulfill({ json: {
				success: true, policyScope: scope, directoryStatus: "available",
				marketMatrix: bases.map(baseSymbol => ({
					baseSymbol, symbol: baseSymbol + "USDT",
					sectorLabel: baseSymbol === "SPY" ? "ETF" : "TECH",
					inWatchlist: policy.allowedSymbols.includes(baseSymbol),
				})),
			} });
		}
		if (api.endsWith("/market-discovery/policy")) {
			if (failRead) return route.fulfill({ status: 403, json: { message: "fixture denied" } });
			return route.fulfill({ json: {
				success: true, policy, catalogState: "available",
				verifiedSymbols: bases, effective: policy.allowedSymbols, sources: [],
			} });
		}
		if (api.endsWith("/policy/preview")) {
			draft = request.postDataJSON();
			assert.equal(draft.scope, scope);
			assert.deepEqual(draft.allowedSymbols, ["NVDA", "SPY", "AMD", "AAPL"]);
			assert.deepEqual(draft.observedSymbols, ["QQQ"]);
			return route.fulfill({ json: {
				success: true, policy: draft, catalogState: "available", previewId: "test",
				added: draft.allowedSymbols.slice(1), removed: [], requiresConfirmation: true,
			} });
		}
		if (api.endsWith("/policy/apply")) {
			assert.deepEqual(request.postDataJSON(), {
				previewId: "test", expectedRevision: 3, confirmExpansion: true,
			});
			if (!attempts++) return route.fulfill({ status: 409, json: { message: "fixture conflict" } });
			policy = { ...draft, revision: 4 };
			return route.fulfill({ json: { success: true, policy } });
		}
		if (request.method() !== "GET") errors.push(api);
		return route.fulfill({ json: { success: true, positions: [], data: [], items: [] } });
	});

	const scope = "binance:testnet:demo:dry_run";
	const bases = ["NVDA", "SPY", "AMD", "AAPL", "TSLA"];
	let policy = {
		assetClass: "tokenized_equity_derivative", scope, revision: 3,
		entryMode: "normal", rangeMode: "whitelist", allowedSymbols: ["NVDA"],
		deniedSymbols: ["TSLA"], observedSymbols: [], anchorSymbols: [],
	};
	let failRead = true, draft, attempts = 0;
	const radar = () => page.click("#tokenized-equities-tab");
	const select = "#radar-select-all";
	const status = text => page.waitForFunction(value =>
		document.querySelector("#equity-radar-batch")?.textContent.includes(value), text);
	await page.goto(origin);
	await page.fill("#password-input", "valid");
	await page.click("#btn-confirm");
	await page.locator("#dashboard-workspace").waitFor();
	await radar();
	await page.waitForSelector(select);
	assert.equal(await page.locator("[data-radar-select=NVDA]").count(), 0);
	await page.click("[data-radar-select=SPY]");
	await status("已选 1");
	await page.click("#radar-clear");
	await status("已选 0");
	await page.click("[data-radar-select=SPY]");
	await page.fill("#equity-radar-search", "TECH");
	await status("已选 0");
	await page.click(select);
	await status("已选 3");
	await page.click(select);
	await status("已选 0");
	await page.click("#equity-radar-watchlist-only");
	assert(await page.isDisabled(select));
	await page.click("#equity-radar-watchlist-only");
	await page.fill("#equity-radar-search", "");
	await page.click("[data-radar-allow-base=SPY]");
	await status("fixture denied");
	failRead = false;
	await page.click("[data-radar-allow-base=SPY]");
	const field = "#symbol-whitelist";
	await page.waitForSelector(field);
	assert.equal(await page.inputValue(field), "NVDA\nSPY");
	assert.equal(attempts, 0);
	await page.click("#policy-edit");
	await page.fill(field, " NVDA, spy_usdt, amd-USDT-SWAP, AMD ");
	await page.evaluate(() => { document.getElementById("symbol-observed").value = "QQQ"; });
	await radar();
	await page.fill("#equity-radar-search", "TECH");
	await page.click(select);
	policy.scope = "binance:testnet:other:dry_run";
	await page.click("#radar-add");
	await status("账户或执行环境已变化");
	policy.scope = scope;
	policy.revision++;
	await page.click("#radar-add");
	await status("旧版本的草稿");
	assert.equal(await page.inputValue(field), " NVDA, spy_usdt, amd-USDT-SWAP, AMD ");
	policy.revision--;
	await page.click("#radar-add");
	await status("新增 1 · 重复跳过 1 · 失败 1 · 禁止开仓 TSLA");
	assert.equal(await page.inputValue(field), "NVDA\nSPY\nAMD\nAAPL");
	await radar();
	await page.fill("#equity-radar-search", "AAPL");
	await page.click(select);
	await page.click("#radar-add");
	await status("新增 0 · 重复跳过 1 · 失败 0");
	assert.equal(attempts, 0);
	const open = () => page.evaluate(() => window.TradingAuditUI.openConfigPanel("tab-account-risk", "global-symbol-filter-panel"));
	await open();
	const save = "#scanner-symbol-filter-save";
	await page.click(save);
	await page.click(".policy-confirm footer button:first-child");
	assert.equal(attempts, 0);
	for (let i = 0; i < 2; i++) {
		await page.click(save);
		await page.click(".policy-confirm footer button:last-child");
		await page.waitForFunction(() => !window.scannerManager._savingSymbolFilter);
		assert.equal(attempts, i + 1);
	}
	await radar();
	await page.fill("#equity-radar-search", "");
	await page.click("#equity-radar-refresh");
	await page.waitForFunction(() => document.querySelectorAll("[data-radar-select]").length === 1);
	assert.equal(await page.getAttribute("[data-radar-select]", "data-radar-select"), "TSLA");
	assert.deepEqual(await page.evaluate(() => window.scannerManager.equityAllowlist(
		[" aapl_usdt ", "AAPL-USDT-SWAP", "spy", "SPY_PERP"])), ["AAPL", "SPY"]);
	const duplicates = await page.evaluate(scope => window.scannerManager.appendRadarDraft(
		scope, ["AAPL", "AAPL", "SPY", "NOTVERIFIED"], () => true), scope);
	assert.equal(duplicates.skipped, 3);
	assert.deepEqual(duplicates.unverified, ["NOTVERIFIED"]);
	assert.deepEqual(duplicates.added, []);
	assert.deepEqual(errors, []);
	console.log("PASS equity radar batch browser");
} finally {
	await browser.close();
}
