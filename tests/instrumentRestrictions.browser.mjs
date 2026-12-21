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
		if (url.pathname === "/api/config/advanced")
			return route.fulfill({ json: advanced });
		assert.equal(request.method(), "GET");
		if (url.pathname === "/api/auth/google/status")
			return route.fulfill({ json: { enabled: true, bound: false } });
		return route.fulfill({ json: { success: true, positions: [], data: [] } });
	});

	const password = page.locator("#password-input");
	const advanced = { success: true, settings: [], groups: {} };
	const at = Date.UTC(2026, 11, 20, 4);
	const data = {
		success: true,
		catalogState: "available",
		effective: ["ETH"],
		policy: {
			assetClass: "crypto_perp",
			scope: "binance:testnet:demo:testnet",
			revision: 3,
			rangeMode: "blacklist",
			entryMode: "normal",
			allowedSymbols: ["ETH"],
			deniedSymbols: ["BTC"],
			anchorSymbols: ["ETH"],
			observedSymbols: [],
		},
		temporary: [
			{
				symbol: "SOL",
				source: "funding",
				reason: "CONTRACT_NOT_FOUND",
				detectedAt: at,
				retryAt: at + 300000,
			},
			{
				symbol: "ADA",
				source: "candles",
				reason: "51001",
				detectedAt: at + 60000,
				retryAt: at + 360000,
			},
		],
	};
	await page.route("**/api/market-discovery/policy?**", (route) =>
		route.fulfill({ json: data }),
	);
	await page.goto(origin);
	await password.fill("valid");
	await page.click("#btn-confirm");
	await page.locator("#dashboard-workspace").waitFor();
	await page.locator('[data-tab="tab-scan"]').first().click();
	await page.waitForFunction(() => !!window.scannerManager);
	await page.evaluate(async () => {
		document.querySelector(".main-tab-btn[data-tab=tab-config]").click();
		window.TradingAuditUI.openConfigPanel(
			"tab-account-risk",
			"global-symbol-filter-panel",
		);
		await window.scannerManager.loadSymbolFilter("crypto_perp", true);
	});
	const box = page.locator("#policy-temporary");
	await box.waitFor();
	await page.waitForTimeout(6500); // allow configuration toasts to settle
	for (const width of [1366, 390]) {
		await page.setViewportSize({ width, height: 920 });
		await box.evaluate((el) => el.scrollIntoView({ block: "center" }));
		await page.waitForTimeout(400);
		assert.match(await box.innerText(), /SOL/);
		assert.match(await box.innerText(), /51001/);
		assert.doesNotMatch(await box.innerText(), /BTC/);
		assert(
			await box.evaluate(
				(el) =>
					el.scrollWidth <= el.clientWidth &&
					el.lastElementChild.scrollHeight <= el.lastElementChild.clientHeight,
			),
		);
		const rect = await box.boundingBox();
		assert(rect && rect.x >= 0 && rect.x + rect.width <= width);
		await page.screenshot({
			path: "reports/restrictions-" + width + ".png",
			clip: {
				x: width === 390 ? 0 : Math.max(0, rect.x - 12),
				y: rect.y - 105,
				width: width === 390 ? width : rect.width + 24,
				height: rect.height + 160,
			},
		});
	}
	data.temporary = [];
	await page.evaluate(() =>
		window.scannerManager.loadSymbolFilter("crypto_perp", true),
	);
	assert.equal(await box.count(), 0);
	assert.deepEqual(errors, []);
	console.log("PASS temporary restrictions UI");
} finally {
	await browser.close();
}
