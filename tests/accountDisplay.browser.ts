import { quantEnvironment } from "../src/quant/environment";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createClient } from "@libsql/client";
import { chromium } from "playwright";

async function collectRealBackendAccountPayloads() {
	const temporary = await mkdtemp(join(tmpdir(), "quant-browser-account-display-"));
	const url = `file:${join(temporary, "test.db").replaceAll("\\", "/")}`;
	const password = "browser-account-display-test-password";
	const envKeys = [
		"DATABASE_URL",
		"CLOSE_POSITION_PASSWORD",
		"NODE_ENV",
		"INITIAL_BALANCE",
		"EXCHANGE",
		"OKX_USE_TESTNET",
		"OKX_USE_WEBSOCKET",
		"OKX_API_KEY",
		"OKX_API_SECRET",
		"OKX_API_PASSPHRASE",
	] as const;
	const prevEnv = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]));
	delete process.env.INITIAL_BALANCE;
	Object.assign(process.env, {
		DATABASE_URL: url,
		CLOSE_POSITION_PASSWORD: password,
		NODE_ENV: "production",
		EXCHANGE: "okx",
		OKX_USE_TESTNET: "true",
		OKX_USE_WEBSOCKET: "false",
		OKX_API_KEY: "offline-key",
		OKX_API_SECRET: "offline-secret",
		OKX_API_PASSPHRASE: "offline-pass",
	});
	const db = createClient({ url });
	const { OkxClient } = await import("../src/services/okxClient");
	const { resetExchangeClient } = await import("../src/services/exchangeClient");
	const prevOkxReq = OkxClient.prototype.request;
	try {
		await db.execute("CREATE TABLE system_config (key TEXT PRIMARY KEY, value TEXT, updated_at TEXT)");
		await db.execute(`CREATE TABLE account_history (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			timestamp TEXT NOT NULL,
			total_value REAL NOT NULL,
			available_cash REAL NOT NULL,
			wallet_balance_usdt REAL,
			unrealized_pnl REAL,
			realized_pnl REAL NOT NULL,
			return_percent REAL NOT NULL,
			environment TEXT DEFAULT '${quantEnvironment().id}'
		)`);
		const { createApiRoutes } = await import("../src/api/routes");
		let mockedSnap: any = null;
		const app = createApiRoutes({ getAccountSnapshot: () => mockedSnap });
		const login = await app.request("/api/login", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ password }),
		});
		assert.equal(login.status, 200);
		const { token } = (await login.json()) as { token: string };
		const headers = { Authorization: `Bearer ${token}` };

		const fetchOkxAccount = async (payload: Record<string, unknown>) => {
			resetExchangeClient();
			OkxClient.prototype.request = (async (_m: string, ep: string) =>
				ep === "/api/v5/account/balance" ? [payload] : []) as any;
			const res = await app.request("/api/account?refresh=1", { headers });
			assert.equal(res.status, 200);
			return (await res.json()) as Record<string, any>;
		};

		const noHistory = (await (await app.request("/api/account", { headers })).json()) as Record<string, any>;

		const makeCommonOkx = (uplSpec: "omit" | "" | null | "0") => {
			const usdt: Record<string, unknown> = {
				ccy: "USDT",
				eq: "1000",
				eqUsd: "1000",
				cashBal: "1000",
				availBal: "100",
			};
			if (uplSpec !== "omit") usdt.upl = uplSpec;
			return { totalEq: "600", details: [usdt, { ccy: "BTC", eq: "-0.01", eqUsd: "-400" }] };
		};
		const emptyDbNoBaselineOmitUpl = await fetchOkxAccount(makeCommonOkx("omit"));
		const emptyDbNoBaselineEmptyUpl = await fetchOkxAccount(makeCommonOkx(""));
		const emptyDbNoBaselineNullUpl = await fetchOkxAccount(makeCommonOkx(null));
		const emptyDbNoBaselineZeroUpl = await fetchOkxAccount(makeCommonOkx("0"));

		process.env.INITIAL_BALANCE = "500";
		const emptyDbExplicitConfigBase = await fetchOkxAccount(makeCommonOkx("omit"));
		delete process.env.INITIAL_BALANCE;

		mockedSnap = {
			totalBalance: 600,
			availableBalance: 100,
			unrealisedPnl: 0,
			uplMissing: true,
			returnPercent: 0,
			timestamp: new Date().toISOString(),
			dashboardBalance: { walletBalanceUsdt: 1000, availableBalanceUsdt: 100, equityCurrency: "USDT" },
		};
		const snapshotUplMissing = (await (await app.request("/api/account", { headers })).json()) as Record<string, any>;
		resetExchangeClient();
		OkxClient.prototype.request = (async () => { throw new Error("simulated refresh timeout"); }) as any;
		const refreshFailFallbackSnapshot = (await (await app.request("/api/account?refresh=1", { headers })).json()) as Record<string, any>;
		mockedSnap = null;

		const verifiedZeroFresh = await fetchOkxAccount({
			totalEq: "0",
			details: [{ ccy: "USDT", eq: "0", eqUsd: "0", cashBal: "0", upl: "0", availBal: "0" }],
		});

		const now = Date.now();
		const ts7d = new Date(now - 7 * 24 * 60 * 60 * 1000).toISOString();
		const ts24h = new Date(now - 24 * 60 * 60 * 1000).toISOString();
		await db.execute({
			sql: "INSERT INTO account_history (timestamp, total_value, available_cash, wallet_balance_usdt, unrealized_pnl, realized_pnl, return_percent) VALUES (?, 600, 175, 100, 500, 0, 0)",
			args: [ts7d],
		});
		await db.execute({
			sql: "INSERT INTO account_history (timestamp, total_value, available_cash, wallet_balance_usdt, unrealized_pnl, realized_pnl, return_percent) VALUES (?, 1200, 300, 1000, 200, 0, 100)",
			args: [ts24h],
		});

		const staleHistory = (await (await app.request("/api/account", { headers })).json()) as Record<string, any>;
		const verifiedNormal = await fetchOkxAccount({
			totalEq: "1000",
			details: [{ ccy: "USDT", eq: "1000", eqUsd: "1000", cashBal: "1000", upl: "0", availBal: "175", imr: "250" }],
		});
		const missingTotalEqUpl900 = await fetchOkxAccount({
			details: [{ ccy: "USDT", eq: "1000", eqUsd: "1000", cashBal: "100", upl: "900", availBal: "175" }],
		});
		const missingEqUsdWallet1000 = await fetchOkxAccount({
			totalEq: "1000",
			details: [{ ccy: "USDT", eq: "1000", cashBal: "1000", upl: "0", availBal: "175" }],
		});

		await db.execute("DELETE FROM account_history");
		await db.execute({
			sql: "INSERT INTO account_history (timestamp, total_value, available_cash, wallet_balance_usdt, unrealized_pnl, realized_pnl, return_percent) VALUES (?, 600, 0, 600, 0, 0, 0)",
			args: [ts24h],
		});
		const verifiedZeroReturnAndDrawdown = await fetchOkxAccount({
			totalEq: "600",
			details: [{ ccy: "USDT", eq: "600", eqUsd: "600", cashBal: "600", upl: "0", availBal: "0", imr: "0" }],
		});

		// Equity=600, Initial=600, uPnL=900: history & refresh must both be 0%
		await db.execute("DELETE FROM account_history");
		await db.execute({
			sql: "INSERT INTO account_history (timestamp, total_value, available_cash, wallet_balance_usdt, unrealized_pnl, realized_pnl, return_percent) VALUES (?, 600, 175, 100, 900, 0, 0)",
			args: [ts24h],
		});
		const equity600Upl900History = (await (await app.request("/api/account", { headers })).json()) as Record<string, any>;
		const equity600Upl900Refresh = await fetchOkxAccount({
			totalEq: "600",
			details: [{ ccy: "USDT", eq: "1000", eqUsd: "1000", cashBal: "100", upl: "900", availBal: "175" }],
		});

		// Missing upl (uplMissing: true with placeholder "0" and undefined)
		const prevGetFuturesAccount = OkxClient.prototype.getFuturesAccount;
		let uplMissingPlaceholderZero: Record<string, any>;
		let uplMissingUndefined: Record<string, any>;
		try {
			resetExchangeClient();
			OkxClient.prototype.getFuturesAccount = (async () => ({
				currency: "USDT",
				total: "1000",
				available: "175",
				positionMargin: "0",
				orderMargin: "0",
				unrealisedPnl: "0",
				uplMissing: true,
				dashboardBalance: { walletBalanceUsdt: 1000, availableBalanceUsdt: 175, equityCurrency: "USDT" },
			})) as any;
			uplMissingPlaceholderZero = (await (await app.request("/api/account?refresh=1", { headers })).json()) as Record<string, any>;

			resetExchangeClient();
			OkxClient.prototype.getFuturesAccount = (async () => ({
				currency: "USDT",
				total: "1000",
				available: "175",
				positionMargin: "0",
				orderMargin: "0",
				unrealisedPnl: undefined,
				uplMissing: true,
				dashboardBalance: { walletBalanceUsdt: 1000, availableBalanceUsdt: 175, equityCurrency: "USDT" },
			})) as any;
			uplMissingUndefined = (await (await app.request("/api/account?refresh=1", { headers })).json()) as Record<string, any>;
		} finally {
			OkxClient.prototype.getFuturesAccount = prevGetFuturesAccount;
		}

		await db.execute("DELETE FROM account_history");
		await db.execute({
			sql: "INSERT INTO account_history (timestamp, total_value, available_cash, wallet_balance_usdt, unrealized_pnl, realized_pnl, return_percent) VALUES (?, 600, 100, 1000, NULL, 0, 0)",
			args: [ts24h],
		});
		const historyNullUpl = (await (await app.request("/api/account", { headers })).json()) as Record<string, any>;
		resetExchangeClient();
		OkxClient.prototype.request = (async () => { throw new Error("simulated refresh timeout"); }) as any;
		const refreshFailFallbackHistoryNullUpl = (await (await app.request("/api/account?refresh=1", { headers })).json()) as Record<string, any>;
		const liveWithHistoryBaseline660 = await fetchOkxAccount({
			totalEq: "660",
			details: [{ ccy: "USDT", eq: "1000", eqUsd: "1000", cashBal: "1000", availBal: "100" }, { ccy: "BTC", eq: "-0.01", eqUsd: "-340" }],
		});

		return {
			noHistory,
			emptyDbNoBaselineOmitUpl,
			emptyDbNoBaselineEmptyUpl,
			emptyDbNoBaselineNullUpl,
			emptyDbNoBaselineZeroUpl,
			emptyDbExplicitConfigBase,
			snapshotUplMissing,
			refreshFailFallbackSnapshot,
			verifiedZeroFresh,
			staleHistory,
			verifiedNormal,
			missingTotalEqUpl900,
			missingEqUsdWallet1000,
			verifiedZeroReturnAndDrawdown,
			equity600Upl900History,
			equity600Upl900Refresh,
			uplMissingPlaceholderZero,
			uplMissingUndefined,
			historyNullUpl,
			refreshFailFallbackHistoryNullUpl,
			liveWithHistoryBaseline660,
		};
	} finally {
		OkxClient.prototype.request = prevOkxReq;
		resetExchangeClient();
		db.close();
		await rm(temporary, { recursive: true, force: true }).catch(() => {});
		for (const key of envKeys) {
			if (prevEnv[key] === undefined) delete process.env[key];
			else process.env[key] = prevEnv[key];
		}
	}
}

async function main() {
	const payloads = await collectRealBackendAccountPayloads();
	const browser = await chromium.launch(existsSync(chromium.executablePath()) ? {} : { channel: "chrome" });
	const origin = "http://quant.test";
	const pageErrors: string[] = [];
	const consoleErrors: string[] = [];
	let currentAccountPayload = payloads.noHistory;
	try {
		const page = await browser.newPage({ locale: "zh-CN", serviceWorkers: "block" });
		page.setDefaultTimeout(5000);
		page.on("pageerror", (error) => pageErrors.push(error.message));
		page.on("console", (msg) => {
			if (msg.type() === "error") consoleErrors.push(msg.text());
		});
		await page.routeWebSocket("**/*", (socket) => socket.close());
		await page.route("**/*", async (route) => {
			const request = route.request();
			const url = new URL(request.url());
			if (url.origin !== origin) return route.abort();
			if (!url.pathname.startsWith("/api/")) {
				const filePath = resolve("public", url.pathname === "/" ? "index.html" : url.pathname.slice(1));
				return existsSync(filePath) ? route.fulfill({ path: filePath }) : route.fulfill({ status: 404 });
			}
			if (url.pathname === "/api/login") return route.fulfill({ json: { success: true, token: "mock-session" } });
			if (url.pathname === "/api/features") return route.fulfill({ json: { tokenizedStockModule: false } });
			if (url.pathname === "/api/auth/google/status") return route.fulfill({ json: { enabled: false, bound: false } });
			if (url.pathname === "/api/account") return route.fulfill({ json: currentAccountPayload });
			return route.fulfill({ json: { success: true, positions: [], data: [], history: [] } });
		});

		await page.goto(origin);
		await page.locator("#password-input").fill("valid");
		await page.click("#btn-confirm");
		await page.locator("#dashboard-workspace").waitFor();

		const refreshAndRead = async (payload: Record<string, any>) => {
			currentAccountPayload = payload;
			return (await page.evaluate(`(async () => {
				window.monitor._requestCache.delete("account");
				await window.monitor.loadAccountData();
				const get = (id) => document.getElementById(id)?.textContent?.trim() ?? null;
				const walletMetric = document.getElementById("account-wallet-metric");
				return {
					accountValue: get("account-value"),
					accountEquityUnit: get("account-equity-unit"),
					walletHidden: walletMetric ? walletMetric.hidden : null,
					walletUsdt: get("account-wallet-usdt"),
					availableBalance: get("available-balance"),
					unrealisedPnl: get("unrealised-pnl"),
					valueChange: get("value-change"),
					marginUsed: get("asset-margin-used"),
					marginUsage: get("asset-margin-usage"),
					cashRatio: get("asset-cash-ratio"),
					marginRatio: get("asset-margin-ratio"),
					change24h: get("asset-change-24h"),
					change24hCaption: get("asset-change-24h-caption"),
					change7d: get("asset-change-7d"),
					drawdown: get("asset-drawdown"),
					riskCurrent: get("asset-risk-current"),
					riskDistance: get("asset-risk-distance"),
					status: get("dashboard-account-status"),
				};
			})()`)) as Record<string, any>;
		};

		// 1. Cold start without history (must NOT claim historical snapshot)
		const s1 = await refreshAndRead(payloads.noHistory);
		assert.equal(payloads.noHistory.stale, false);
		assert.equal(s1.accountValue, "--");
		assert.equal(s1.availableBalance, "--");
		assert.equal(s1.unrealisedPnl, "--");
		assert.equal(s1.valueChange, "--");
		assert.equal(s1.marginUsed, "--");
		assert.equal(s1.marginUsage, "--");
		assert.equal(s1.drawdown, "--");
		assert.equal(s1.riskCurrent, "当前 --");
		assert.equal(s1.riskDistance, "--");
		assert.doesNotMatch(s1.change24hCaption, /历史快照/);
		assert.doesNotMatch(s1.status, /历史快照/);
		assert.equal(s1.status, "账户数据无效");

		// 2. Normal verified state
		const s2 = await refreshAndRead(payloads.verifiedNormal);
		assert.equal(s2.accountValue, "$1000.00");
		assert.equal(s2.walletUsdt, "1000.00");
		assert.equal(s2.availableBalance, "$175.00");
		assert.equal(s2.valueChange, "+66.67%");
		assert.equal(s2.marginUsed, "$250.00");
		assert.equal(s2.marginUsage, "资金使用率 25.0%");
		assert.equal(s2.drawdown, "16.67%");
		assert.equal(s2.status, "");

		// 3. Refresh -> OKX missing totalEq (wallet 100, upl 900, avail 175)
		const s3 = await refreshAndRead(payloads.missingTotalEqUpl900);
		assert.equal(s3.accountValue, "--");
		assert.equal(s3.walletHidden, false);
		assert.equal(s3.walletUsdt, "100.00");
		assert.equal(s3.availableBalance, "$175.00");
		assert.equal(s3.unrealisedPnl, "+$900.00");
		assert.equal(s3.valueChange, "--");
		assert.equal(s3.marginUsed, "--");
		assert.equal(s3.marginUsage, "--");
		assert.equal(s3.change24h, "--");
		assert.equal(s3.change7d, "--");
		assert.equal(s3.drawdown, "--");
		assert.equal(s3.riskCurrent, "当前 --");
		assert.equal(s3.riskDistance, "--");

		// 4. Refresh -> OKX missing eqUsd (wallet 1000, upl 0, avail 175)
		const s4 = await refreshAndRead(payloads.missingEqUsdWallet1000);
		assert.equal(s4.accountValue, "--");
		assert.equal(s4.walletHidden, false);
		assert.equal(s4.walletUsdt, "1000.00");
		assert.equal(s4.availableBalance, "$175.00");
		assert.equal(s4.valueChange, "--");
		assert.equal(s4.marginUsed, "--");
		assert.equal(s4.marginUsage, "--");
		assert.equal(s4.drawdown, "--");
		assert.equal(s4.riskCurrent, "当前 --");
		assert.equal(s4.riskDistance, "--");

		// 5. Continuous refresh -> noHistory (must not leak prior frame or claim historical snapshot)
		const s5 = await refreshAndRead(payloads.noHistory);
		assert.equal(s5.accountValue, "--");
		assert.equal(s5.walletHidden, true);
		assert.equal(s5.walletUsdt, "--");
		assert.equal(s5.availableBalance, "--");
		assert.equal(s5.unrealisedPnl, "--");
		assert.equal(s5.valueChange, "--");
		assert.doesNotMatch(s5.change24hCaption, /历史快照/);
		assert.doesNotMatch(s5.status, /历史快照/);
		assert.equal(s5.status, "账户数据无效");

		// 6. Stale history snapshot
		const s6 = await refreshAndRead(payloads.staleHistory);
		assert.equal(s6.accountValue, "$1200.00");
		assert.equal(s6.availableBalance, "$300.00");
		assert.match(s6.change24hCaption, /历史快照/);
		assert.equal(s6.status, "正在展示历史账户快照，实时数据待核验。");

		// 7. Recover to verified normal
		const s7 = await refreshAndRead(payloads.verifiedNormal);
		assert.equal(s7.accountValue, "$1000.00");
		assert.equal(s7.walletUsdt, "1000.00");
		assert.equal(s7.availableBalance, "$175.00");
		assert.equal(s7.valueChange, "+66.67%");
		assert.equal(s7.drawdown, "16.67%");
		assert.doesNotMatch(s7.change24hCaption, /历史快照/);
		assert.equal(s7.status, "");

		// 8. Genuine verified zero values
		const s8a = await refreshAndRead(payloads.verifiedZeroFresh);
		assert.equal(s8a.accountValue, "$0.00");
		assert.equal(s8a.walletUsdt, "0.00");
		assert.equal(s8a.availableBalance, "$0.00");
		assert.equal(s8a.unrealisedPnl, "+$0.00");
		assert.equal(s8a.marginUsed, "$0.00");
		assert.equal(s8a.marginUsage, "资金使用率 0.0%");
		assert.equal(s8a.drawdown, "0.00%");
		assert.equal(s8a.riskCurrent, "当前 0");

		const s8b = await refreshAndRead(payloads.verifiedZeroReturnAndDrawdown);
		assert.equal(s8b.accountValue, "$600.00");
		assert.equal(s8b.availableBalance, "$0.00");
		assert.equal(s8b.unrealisedPnl, "+$0.00");
		assert.equal(s8b.valueChange, "+0.00%");
		assert.equal(s8b.drawdown, "0.00%");

		// 9. Equity=600, Initial=600, uPnL=900: history API, refresh API, and browser UI all match at 0%
		assert.equal(payloads.equity600Upl900History.returnPercent, 0);
		assert.equal(payloads.equity600Upl900Refresh.returnPercent, 0);
		const s9Hist = await refreshAndRead(payloads.equity600Upl900History);
		assert.equal(s9Hist.accountValue, "$600.00");
		assert.equal(s9Hist.unrealisedPnl, "+$900.00");
		assert.equal(s9Hist.valueChange, "+0.00%");
		assert.match(s9Hist.change24hCaption, /历史快照/);
		assert.equal(s9Hist.status, "正在展示历史账户快照，实时数据待核验。");

		const s9Refresh = await refreshAndRead(payloads.equity600Upl900Refresh);
		assert.equal(s9Refresh.accountValue, "$600.00");
		assert.equal(s9Refresh.unrealisedPnl, "+$900.00");
		assert.equal(s9Refresh.valueChange, "+0.00%");
		assert.doesNotMatch(s9Refresh.change24hCaption, /历史快照/);
		assert.equal(s9Refresh.status, "");

		// 10. Missing upl (uplMissing: true with placeholder "0" or undefined) must render "--" in browser, no fake zero
		for (const payload of [payloads.uplMissingPlaceholderZero, payloads.uplMissingUndefined]) {
			assert.equal(payload.unrealisedPnl, null);
			assert.equal(payload.uplMissing, true);
			const dom = await refreshAndRead(payload);
			assert.equal(dom.accountValue, "$1000.00");
			assert.equal(dom.availableBalance, "$175.00");
			assert.equal(dom.unrealisedPnl, "--");
		}

		// 11. R7 continuous browser refresh: empty DB without baseline (no fake +500%) -> 4 upl variants -> explicit config -> snapshot -> history fallback -> valid history baseline
		for (const [payload, expectUplMissing] of [
			[payloads.emptyDbNoBaselineOmitUpl, true],
			[payloads.emptyDbNoBaselineEmptyUpl, true],
			[payloads.emptyDbNoBaselineNullUpl, true],
			[payloads.emptyDbNoBaselineZeroUpl, false],
			[payloads.snapshotUplMissing, true],
			[payloads.refreshFailFallbackSnapshot, true],
		] as const) {
			assert.equal(payload.returnPercent, null);
			const dom = await refreshAndRead(payload);
			assert.equal(dom.accountValue, "$600.00");
			assert.equal(dom.walletUsdt, "1000.00");
			assert.equal(dom.availableBalance, "$100.00");
			assert.equal(dom.unrealisedPnl, expectUplMissing ? "--" : "+$0.00");
			assert.equal(dom.valueChange, "--");
		}

		const sConfig = await refreshAndRead(payloads.emptyDbExplicitConfigBase);
		assert.equal(sConfig.accountValue, "$600.00");
		assert.equal(sConfig.valueChange, "+20.00%");
		assert.equal(sConfig.unrealisedPnl, "--");

		const sHistNull = await refreshAndRead(payloads.historyNullUpl);
		assert.equal(sHistNull.accountValue, "$600.00");
		assert.equal(sHistNull.walletUsdt, "1000.00");
		assert.equal(sHistNull.availableBalance, "$100.00");
		assert.equal(sHistNull.unrealisedPnl, "--");
		assert.equal(sHistNull.valueChange, "+0.00%");
		assert.match(sHistNull.change24hCaption, /历史快照/);

		const sHistFallback = await refreshAndRead(payloads.refreshFailFallbackHistoryNullUpl);
		assert.equal(sHistFallback.accountValue, "$600.00");
		assert.equal(sHistFallback.walletUsdt, "1000.00");
		assert.equal(sHistFallback.availableBalance, "$100.00");
		assert.equal(sHistFallback.unrealisedPnl, "--");
		assert.equal(sHistFallback.valueChange, "+0.00%");

		const sLiveHistBase = await refreshAndRead(payloads.liveWithHistoryBaseline660);
		assert.equal(sLiveHistBase.accountValue, "$660.00");
		assert.equal(sLiveHistBase.valueChange, "+10.00%");
		assert.equal(sLiveHistBase.unrealisedPnl, "--");

		// Recover back to verified normal with explicit 0 uPnL
		const s12 = await refreshAndRead(payloads.verifiedNormal);
		assert.equal(s12.accountValue, "$1000.00");
		assert.equal(s12.unrealisedPnl, "+$0.00");
		assert.equal(s12.status, "");

		assert.deepEqual(pageErrors, [], `unexpected pageerror: ${pageErrors.join("; ")}`);
		assert.deepEqual(consoleErrors, [], `unexpected console.error: ${consoleErrors.join("; ")}`);
		console.log("✅ accountDisplay.browser: Chromium offline DOM & continuous refresh assertions passed (0 pageerror, 0 console.error)");
	} finally {
		await browser.close();
	}
}

main().then(
	() => process.exit(0),
	(error) => {
		console.error(error);
		process.exit(1);
	},
);
