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
		if (api === "/api/market-discovery/equity")
			return route.fulfill({ json: config });
		if (api.endsWith("/watchlist/recommend")) {
			probes++;
			const { minVolume24hUsdt } = request.postDataJSON();
			const empty = minVolume24hUsdt > 100000000;
			const items = empty
				? []
				: [
						{
							symbol: "NVDAUSDT",
							baseSymbol: "NVDA",
							sector: "半导体",
							sectorId: "semiconductors",
							access: "listed",
							quoteVolume24h: 84500000,
							spreadBps: 3.2,
						},
						{
							symbol: "SPYUSDT",
							baseSymbol: "SPY",
							sector: "宽基 ETF",
							sectorId: "broad_etf",
							access: "outside_allowlist",
							quoteVolume24h: 41000000,
							spreadBps: 4.7,
						},
					];
			const rows = [
				...items,
				{
					symbol: "TSLAUSDT",
					excluded: "explicit_deny",
					access: "explicit_deny",
					quoteVolume24h: 65000000,
					spreadBps: null,
				},
			];
			const result = {
				...config,
				items,
				rows,
				directoryStatus: "available",
				source: "testnet",
				executionMode: "dry_run",
				generatedAt: new Date().toISOString(),
				expiresAt: Date.now() + 30000,
				excluded: empty
					? { explicit_deny: 1, insufficient_turnover: 5 }
					: {
							explicit_deny: 1,
							spread_exceeded: 1,
							sector_limit: 1,
							leveraged_inverse: 1,
						},
				coverage: {
					catalog: 6,
					observed: 6,
					verified: empty ? 0 : 4,
					probed: empty ? 0 : 4,
					probeLimit: 18,
				},
				criteriaSummary: "24h ≥ " + minVolume24hUsdt + " USDT · ≤ 15 bps",
			};
			return route.fulfill({ json: { success: true, result } });
		}
		if (api.endsWith("/policy/preview")) {
			draft = request.postDataJSON();
			assert(!("allowedSymbols" in draft));
			return route.fulfill({
				json: {
					success: true,
					previewId: "fixture",
					added: [],
					removed: [],
					requiresConfirmation: false,
				},
			});
		}
		if (api.endsWith("/policy/apply")) {
			assert.equal(request.postDataJSON().previewId, "fixture");
			Object.assign(config, draft, { revision: 4 });
			return route.fulfill({ json: { success: true } });
		}
		if (api.endsWith("/market-discovery/policy")) {
			const policy = {
				...config,
				entryMode: "normal",
				rangeMode: "whitelist",
				allowedSymbols: ["NVDA"],
				deniedSymbols: ["TSLA"],
				observedSymbols: [],
				anchorSymbols: [],
			};
			return route.fulfill({
				json: {
					success: true,
					policy,
					effective: ["NVDA"],
					catalogState: "available",
					sources: [],
				},
			});
		}
		if (request.method() !== "GET") errors.push(api);
		return route.fulfill({
			json: { success: true, positions: [], data: [], items: [] },
		});
	});
	let probes = 0,
		draft;
	const config = {
		success: true,
		active: true,
		scope: "binance:testnet:demo:dry_run",
		revision: 3,
		assetClass: "tokenized_equity_derivative",
		limits: {
			concurrent: 3,
			sector: 1,
			xsecConcurrent: 6,
			xsecEnabled: true,
			proxyEnabled: true,
		},
		equityDiscoveryMode: "observe",
		equityObserveScope: "catalog",
		result: null,
		recommendation: {
			profile: "balanced",
			limit: 6,
			minVolume24hUsdt: 10000000,
			maxSpreadBps: 15,
			maxPerSector: 2,
			excludeLeveragedInverse: true,
			refresh: "manual",
		},
	};
	await page.goto(origin);
	await page.fill("#password-input", "valid");
	await page.click("#btn-confirm");
	await page.locator("#dashboard-workspace").waitFor();
	await page.locator("#tokenized-equities-tab").click();
	await page.locator('[data-equity-tab-target="config"]').click();
	await page.waitForFunction(() =>
		document.querySelector("#eo-scope")?.textContent.includes("v3"),
	);
	await page.waitForTimeout(4300);
	assert.equal(probes, 0);
	const card = page.locator("#equity-observation");
	const shot = async (name, width) => {
		await page.setViewportSize({ width, height: 1400 });
		await card.evaluate((el) => el.scrollIntoView({ block: "center" }));
		await page.waitForTimeout(500);
		assert(
			await card.evaluate(
				(el) =>
					el.scrollWidth <= el.clientWidth + 1 &&
					el.getBoundingClientRect().right <= innerWidth + 1,
			),
		);
		await card.screenshot({ path: "reports/equity-observe-" + name + ".png" });
	};
	await page.click("#eo-probe");
	await page.locator(".eo-pick").first().waitFor();
	await shot("desktop", 1440);
	await shot("mobile", 390);
	await page.fill("#eo-minVolume24hUsdt", "999999999");
	await page.selectOption("#eo-profile", "momentum");
	await page.evaluate(() => document.dispatchEvent(new Event("quant:locale")));
	assert.equal(await page.inputValue("#eo-minVolume24hUsdt"), "999999999");
	await page.selectOption("#eo-profile", "balanced");
	await page.click("#eo-probe");
	await page.locator("#eo-results p").waitFor();
	assert.equal(await page.locator(".eo-pick").count(), 0);
	await shot("empty", 1280);
	await page.fill("#eo-minVolume24hUsdt", "10000000");
	await page.fill("#eo-limit", "5");
	await page.selectOption("#eo-equityDiscoveryMode", "authorized");
	await page.click("#eo-save");
	await page.waitForFunction(() =>
		document.querySelector("#eo-message").textContent.includes("v3"),
	);
	await shot("preview", 1280);
	await page.click("#eo-save");
	await page.waitForFunction(() =>
		document.querySelector("#eo-scope").textContent.includes("v4"),
	);
	assert.equal(draft.recommendation.limit, 5);
	assert.equal(draft.equityDiscoveryMode, "authorized");
	const sample = ["NVDA", "AMD", "AAPL", "MSFT", "COIN", "SPY", "QQQ", "META"];
	config.strategy = {
		at: Date.now(),
		directory: "available",
		eligible: sample,
		evaluated: sample,
		missing: [],
		xsec: "ranked",
		proxy: "aligned",
		reads: { reused: 3 },
	};
	await page.click("#eo-reset");
	await page.waitForFunction(() =>
		document.querySelector("#eo-supply").innerText.includes("8 / 8"),
	);
	await shot("authorized", 1440);
	config.strategy = {
		...config.strategy,
		evaluated: sample.slice(1),
		missing: ["NVDA"],
		xsec: "incomplete",
		proxy: "misaligned",
	};
	await page.click("#eo-reset");
	await page.waitForFunction(() =>
		document.querySelector("#eo-supply").innerText.includes("暂停再平衡"),
	);
	await shot("authorized-mobile", 390);
	await page.setViewportSize({ width: 1280, height: 1400 });
	await page.click("#eo-probe");
	await page.click('[data-eo-action="observe"][data-base="SPY"]');
	await page.waitForFunction(() =>
		document.querySelector("#symbol-observed")?.value.includes("SPY"),
	);
	assert.equal(await page.locator("#symbol-whitelist").inputValue(), "NVDA");
	assert.equal(probes, 3);
	assert.deepEqual(errors, []);
	console.log("PASS equity observation browser");
} finally {
	await browser.close();
}
