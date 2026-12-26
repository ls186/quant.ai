import { quantEnvironment } from "../../src/quant/environment";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import vm from "node:vm";
import { createClient } from "@libsql/client";

type MockNode = {
	id: string;
	tagName: string;
	hidden: boolean;
	title: string;
	_textContent: string;
	_innerHTML: string;
	children: Array<MockNode | string>;
	attrs: Record<string, string>;
	style: Record<string, string> & {
		setProperty: (name: string, value: string) => void;
		getPropertyValue: (name: string) => string;
	};
	setAttribute: (name: string, value: string) => void;
	replaceChildren: (...items: Array<MockNode | string>) => void;
	textContent: string;
	innerHTML: string;
	className: string;
};

function createMockNode(id: string, tagName: string, initialText = "", hidden = false): MockNode {
	const cssVars: Record<string, string> = {};
	const styleBase: Record<string, string> = {};
	const style = Object.assign(styleBase, {
		setProperty(name: string, value: string) {
			cssVars[name] = String(value);
		},
		getPropertyValue(name: string) {
			return cssVars[name] ?? "";
		},
	});
	const node: MockNode = {
		id,
		tagName: tagName.toUpperCase(),
		hidden,
		title: "",
		className: "",
		_textContent: initialText,
		_innerHTML: initialText,
		children: [],
		attrs: {},
		style,
		setAttribute(name: string, value: string) {
			this.attrs[name] = String(value);
		},
		replaceChildren(...items: Array<MockNode | string>) {
			this.children = items;
			this._textContent = items
				.map((item) => (typeof item === "string" ? item : item.textContent))
				.join("");
			this._innerHTML = this._textContent;
		},
		get textContent() {
			return this._textContent;
		},
		set textContent(value: string) {
			const text = String(value ?? "");
			this._textContent = text;
			this._innerHTML = text;
			this.children = [];
		},
		get innerHTML() {
			return this._innerHTML;
		},
		set innerHTML(value: string) {
			const html = String(value ?? "");
			this._innerHTML = html;
			this._textContent = html.replace(/<[^>]+>/g, "");
			this.children = [];
		},
	};
	return node;
}

function parseElementsFromRealHtml(html: string): Map<string, MockNode> {
	const elements = new Map<string, MockNode>();
	const tagRegex = /<([a-zA-Z0-9-]+)([^>]*\bid="([^"]+)"[^>]*)>([^<]*)/g;
	for (const match of html.matchAll(tagRegex)) {
		const [, tagName, attrs, id, rawText] = match;
		const hidden = /\bhidden\b/.test(attrs);
		const text = rawText.replace(/\s+/g, " ").trim();
		elements.set(id, createMockNode(id, tagName, text, hidden));
	}
	return elements;
}

async function createRealFrontendHarness() {
	const [html, mainJs] = await Promise.all([
		readFile(resolve("public/index.html"), "utf8"),
		readFile(resolve("public/js/main.js"), "utf8"),
	]);
	const elements = parseElementsFromRealHtml(html);
	for (const requiredId of [
		"account-value",
		"account-equity-unit",
		"account-equity-label",
		"account-wallet-metric",
		"account-wallet-usdt",
		"available-balance",
		"unrealised-pnl",
		"value-change",
		"asset-margin-used",
		"asset-margin-usage",
		"asset-cash-ratio",
		"asset-margin-ratio",
		"asset-cash-fill",
		"asset-margin-fill",
		"asset-change-24h",
		"asset-change-24h-caption",
		"asset-change-7d",
		"asset-drawdown",
		"asset-drawdown-caption",
		"asset-risk-meter",
		"asset-risk-stop",
		"asset-risk-current",
		"asset-risk-take",
		"asset-risk-distance",
		"dashboard-account-status",
	]) {
		assert.ok(elements.has(requiredId), `public/index.html 缺少预期账户节点 #${requiredId}`);
	}

	const documentMock = {
		visibilityState: "visible",
		documentElement: { lang: "zh-CN" },
		getElementById: (id: string) => elements.get(id) ?? null,
		createElement: (tag: string) => createMockNode("", tag),
		addEventListener: () => {},
		querySelector: () => null,
		querySelectorAll: () => [],
	};
	const windowMock: Record<string, unknown> = {
		addEventListener: () => {},
		location: { origin: "http://quant.test", protocol: "http:", host: "quant.test" },
	};
	const quantI18nMock = {
		t: (text: string) => String(text ?? ""),
		bind(el: MockNode | null, spec: string | ((t: (s: string) => string) => string)) {
			if (!el) return;
			const rendered = typeof spec === "function" ? spec((s) => String(s ?? "")) : String(spec ?? "");
			el.textContent = rendered;
		},
	};

	const sandbox: Record<string, unknown> = {
		console,
		Math,
		Number,
		String,
		Boolean,
		Date,
		Array,
		Object,
		Map,
		Set,
		Promise,
		Error,
		RegExp,
		JSON,
		URL,
		URLSearchParams,
		parseInt,
		parseFloat,
		isNaN,
		isFinite,
		setTimeout,
		clearTimeout,
		setInterval,
		clearInterval,
		document: documentMock,
		window: windowMock,
		QuantI18n: quantI18nMock,
		localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
		sessionStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
	};
	sandbox.globalThis = sandbox;
	vm.runInNewContext(`${mainJs}\nglobalThis.__TradingMonitor = TradingMonitor;`, sandbox, {
		filename: "public/js/main.js",
	});
	const TradingMonitor = sandbox.__TradingMonitor as new () => any;
	assert.equal(typeof TradingMonitor, "function", "必须从 public/js/main.js 加载真实 TradingMonitor 类");

	const monitor = Object.create(TradingMonitor.prototype);
	monitor._requestCache = new Map();
	monitor._requestInflight = new Map();
	let nextPayload: unknown = null;
	monitor.fetchJsonOnce = async (_key: string, url: string) => {
		assert.equal(url, "/api/account");
		return nextPayload;
	};

	const render = async (payload: unknown) => {
		nextPayload = payload;
		await monitor.loadAccountData();
		const text = (id: string) => elements.get(id)?.textContent ?? null;
		const node = (id: string) => elements.get(id)!;
		return {
			accountValue: text("account-value"),
			accountEquityUnit: text("account-equity-unit"),
			walletHidden: node("account-wallet-metric").hidden,
			walletUsdt: text("account-wallet-usdt"),
			walletTitle: node("account-wallet-usdt").title,
			availableBalance: text("available-balance"),
			unrealisedPnl: text("unrealised-pnl"),
			unrealisedPnlColor: node("unrealised-pnl").style.color ?? "",
			valueChange: text("value-change"),
			valueChangeHtml: node("value-change").innerHTML,
			marginUsed: text("asset-margin-used"),
			marginUsage: text("asset-margin-usage"),
			cashRatio: text("asset-cash-ratio"),
			marginRatio: text("asset-margin-ratio"),
			cashFillWidth: node("asset-cash-fill").style.width ?? "",
			marginFillWidth: node("asset-margin-fill").style.width ?? "",
			change24h: text("asset-change-24h"),
			change24hColor: node("asset-change-24h").style.color ?? "",
			change24hCaption: text("asset-change-24h-caption"),
			change7d: text("asset-change-7d"),
			change7dColor: node("asset-change-7d").style.color ?? "",
			drawdown: text("asset-drawdown"),
			drawdownColor: node("asset-drawdown").style.color ?? "",
			riskPos: node("asset-risk-meter").style.getPropertyValue("--risk-pos"),
			riskCurrent: text("asset-risk-current"),
			riskDistance: text("asset-risk-distance"),
			riskDistanceColor: node("asset-risk-distance").style.color ?? "",
			status: text("dashboard-account-status"),
		};
	};

	return { render };
}

async function collectRealBackendAccountPayloads() {
	const temporary = await mkdtemp(join(tmpdir(), "quant-frontend-account-display-"));
	const url = `file:${join(temporary, "test.db").replaceAll("\\", "/")}`;
	const password = "frontend-account-display-test-password";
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
	const { OkxClient } = await import("../../src/services/okxClient");
	const { resetExchangeClient } = await import("../../src/services/exchangeClient");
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
		const { createApiRoutes } = await import("../../src/api/routes");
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

		// 1. Cold start with no account_history and no memory snapshot
		const noHistory = (await (await app.request("/api/account", { headers })).json()) as Record<string, any>;

		// 1b. R7 common OKX scenario on empty DB without INITIAL_BALANCE (equity=600, wallet=1000, avail=100, BTC eqUsd=-400)
		//     4 upl variants: omit / "" / null / "0" -> returnPercent must be null (no fake +500%)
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

		// 1c. Empty DB with explicit INITIAL_BALANCE=500 -> equity 600 yields +20%
		process.env.INITIAL_BALANCE = "500";
		const emptyDbExplicitConfigBase = await fetchOkxAccount(makeCommonOkx("omit"));
		delete process.env.INITIAL_BALANCE;

		// 1d. Snapshot cache path with uplMissing=true & refresh-failure fallback to snapshot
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

		// 2. Verified genuine zero account with no prior peak (equity=0, avail=0, upl=0, drawdown=0)
		const verifiedZeroFresh = await fetchOkxAccount({
			totalEq: "0",
			details: [{ ccy: "USDT", eq: "0", eqUsd: "0", cashBal: "0", upl: "0", availBal: "0" }],
		});

		// Seed realistic 7d + 24h history so initialBalance=600, peakEquity=1200, dayChange & weekChange are populated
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

		// 3. Stale history snapshot (source="history", stale=true, equityStatus="verified")
		const staleHistory = (await (await app.request("/api/account", { headers })).json()) as Record<string, any>;

		// 4. Verified normal account with active drawdown (1000 vs peak 1200 -> 16.67%), dayChange (-200), weekChange (+400), margin 250
		const verifiedNormal = await fetchOkxAccount({
			totalEq: "1000",
			details: [{ ccy: "USDT", eq: "1000", eqUsd: "1000", cashBal: "1000", upl: "0", availBal: "175", imr: "250" }],
		});

		// 5. Unverified missing totalEq with eq=1000, cashBal=100, upl=900, availBal=175 (must NOT render 900 or +50%)
		const missingTotalEqUpl900 = await fetchOkxAccount({
			details: [{ ccy: "USDT", eq: "1000", eqUsd: "1000", cashBal: "100", upl: "900", availBal: "175" }],
		});

		// 6. Unverified missing eqUsd with eq=1000, cashBal=1000, upl=0, availBal=175 (must keep wallet=1000, avail=175, no fake 0 or -100%)
		const missingEqUsdWallet1000 = await fetchOkxAccount({
			totalEq: "1000",
			details: [{ ccy: "USDT", eq: "1000", cashBal: "1000", upl: "0", availBal: "175" }],
		});

		// 7. Unverified missing totalEq with wallet=1000, upl=0, avail=175
		const missingTotalEqWallet1000 = await fetchOkxAccount({
			details: [{ ccy: "USDT", eq: "1000", eqUsd: "1000", cashBal: "1000", upl: "0", availBal: "175" }],
		});

		// 8. Verified genuine zero return/drawdown/available/upl (initial=600, peak=600 -> reset history to single 600 row)
		await db.execute("DELETE FROM account_history");
		await db.execute({
			sql: "INSERT INTO account_history (timestamp, total_value, available_cash, wallet_balance_usdt, unrealized_pnl, realized_pnl, return_percent) VALUES (?, 600, 0, 600, 0, 0, 0)",
			args: [ts24h],
		});
		const verifiedZeroReturnAndDrawdown = await fetchOkxAccount({
			totalEq: "600",
			details: [{ ccy: "USDT", eq: "600", eqUsd: "600", cashBal: "600", upl: "0", availBal: "0", imr: "0" }],
		});

		// 9. Equity=600, Initial=600, uPnL=900: both history fallback & refresh API must agree on returnPercent=0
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

		// 10. Missing upl (uplMissing: true with placeholder "0" or undefined, and history NULL unrealized_pnl)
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
		const uplMissingHistory = (await (await app.request("/api/account", { headers })).json()) as Record<string, any>;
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
			missingTotalEqWallet1000,
			verifiedZeroReturnAndDrawdown,
			equity600Upl900History,
			equity600Upl900Refresh,
			uplMissingPlaceholderZero,
			uplMissingUndefined,
			uplMissingHistory,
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
	const { render } = await createRealFrontendHarness();

	// State 1: Cold start without history (null fields must NOT throw TypeError, render fake $0.00, or claim historical snapshot)
	const s1 = await render(payloads.noHistory);
	assert.equal(payloads.noHistory.equityStatus, "unknown");
	assert.equal(payloads.noHistory.source, "unavailable");
	assert.equal(payloads.noHistory.stale, false);
	assert.equal(s1.accountValue, "--");
	assert.equal(s1.accountEquityUnit, "--");
	assert.equal(s1.walletHidden, true);
	assert.equal(s1.walletUsdt, "--");
	assert.equal(s1.availableBalance, "--");
	assert.equal(s1.unrealisedPnl, "--");
	assert.equal(s1.valueChange, "--");
	assert.equal(s1.marginUsed, "--");
	assert.equal(s1.marginUsage, "--");
	assert.equal(s1.cashRatio, "--");
	assert.equal(s1.marginRatio, "--");
	assert.equal(s1.cashFillWidth, "0%");
	assert.equal(s1.marginFillWidth, "0%");
	assert.equal(s1.change24h, "--");
	assert.equal(s1.change7d, "--");
	assert.doesNotMatch(s1.change24hCaption ?? "", /历史快照/);
	assert.equal(s1.drawdown, "--");
	assert.equal(s1.riskCurrent, "当前 --");
	assert.equal(s1.riskDistance, "--");
	assert.doesNotMatch(s1.status ?? "", /历史快照/);
	assert.equal(s1.status, "账户数据无效");

	// State 2: Verified normal with non-zero drawdown/dayChange/weekChange/margin (populates colored DOM)
	const s2 = await render(payloads.verifiedNormal);
	assert.equal(s2.accountValue, "$1000.00");
	assert.equal(s2.accountEquityUnit, "USDT");
	assert.equal(s2.walletHidden, false);
	assert.equal(s2.walletUsdt, "1000.00");
	assert.equal(s2.availableBalance, "$175.00");
	assert.equal(s2.unrealisedPnl, "+$0.00");
	assert.equal(s2.valueChange, "+66.67%");
	assert.equal(s2.marginUsed, "$250.00");
	assert.equal(s2.marginUsage, "资金使用率 25.0%");
	assert.equal(s2.cashRatio, "41%");
	assert.equal(s2.marginRatio, "59%");
	assert.match(s2.change24h ?? "", /-\$200\.00/);
	assert.match(s2.change7d ?? "", /\+\$400\.00/);
	assert.equal(s2.drawdown, "16.67%");
	assert.equal(s2.drawdownColor, "var(--neon-red)");
	assert.equal(s2.riskCurrent, "当前 1000");
	assert.equal(s2.riskDistance, "距止损 950.00");
	assert.equal(s2.status, "");

	// State 3: Continuous refresh -> OKX missing totalEq (eq=1000, cashBal=100, upl=900, avail=175)
	// Must NOT leak previous frame's 1000 / 16.67% / -200 / +400, must NOT render uPnL-only 900 or fake +50%
	const s3 = await render(payloads.missingTotalEqUpl900);
	assert.equal(s3.accountValue, "--");
	assert.equal(s3.accountEquityUnit, "--");
	assert.equal(s3.walletHidden, false);
	assert.equal(s3.walletUsdt, "100.00");
	assert.equal(s3.availableBalance, "$175.00");
	assert.equal(s3.unrealisedPnl, "+$900.00");
	assert.equal(s3.valueChange, "--");
	assert.notEqual(s3.valueChange, "+50.00%");
	assert.equal(s3.marginUsed, "--");
	assert.equal(s3.marginUsage, "--");
	assert.equal(s3.cashRatio, "--");
	assert.equal(s3.marginRatio, "--");
	assert.equal(s3.cashFillWidth, "0%");
	assert.equal(s3.marginFillWidth, "0%");
	assert.equal(s3.change24h, "--");
	assert.equal(s3.change24hColor, "");
	assert.equal(s3.change7d, "--");
	assert.equal(s3.change7dColor, "");
	assert.equal(s3.drawdown, "--");
	assert.equal(s3.drawdownColor, "var(--text-main)");
	assert.equal(s3.riskPos, "0%");
	assert.equal(s3.riskCurrent, "当前 --");
	assert.equal(s3.riskDistance, "--");
	assert.equal(s3.riskDistanceColor, "");
	assert.equal(s3.status, "账户数据无效");

	// State 4: Continuous refresh -> OKX missing eqUsd & missing totalEq (wallet=1000, avail=175, upl=0)
	// Must preserve verified wallet 1000.00 & available $175.00; no fake 0 equity or fake -100%
	for (const [label, payload] of [
		["missing eqUsd", payloads.missingEqUsdWallet1000],
		["missing totalEq", payloads.missingTotalEqWallet1000],
	] as const) {
		const dom = await render(payload);
		assert.equal(dom.accountValue, "--", `${label}: accountValue`);
		assert.equal(dom.accountEquityUnit, "--", `${label}: accountEquityUnit`);
		assert.equal(dom.walletHidden, false, `${label}: wallet visible`);
		assert.equal(dom.walletUsdt, "1000.00", `${label}: verified wallet 1000`);
		assert.equal(dom.availableBalance, "$175.00", `${label}: verified available 175`);
		assert.equal(dom.valueChange, "--", `${label}: no fake -100%`);
		assert.equal(dom.marginUsed, "--", `${label}: no fake $0.00 margin`);
		assert.equal(dom.marginUsage, "--", `${label}: margin usage --`);
		assert.equal(dom.cashRatio, "--", `${label}: cash ratio --`);
		assert.equal(dom.marginRatio, "--", `${label}: margin ratio --`);
		assert.equal(dom.change24h, "--", `${label}: 24h --`);
		assert.equal(dom.change7d, "--", `${label}: 7d --`);
		assert.equal(dom.drawdown, "--", `${label}: drawdown --`);
		assert.equal(dom.riskCurrent, "当前 --", `${label}: no fake 0 current equity`);
		assert.equal(dom.riskDistance, "--", `${label}: no fake 0 stop distance`);
		assert.equal(dom.status, "账户数据无效", `${label}: status`);
	}

	// State 5: Continuous refresh -> unavailable / noHistory after unknown with verified balances
	// Must clear $175.00 and 1000.00 completely with zero TypeError and must NOT claim historical snapshot
	const s5 = await render(payloads.noHistory);
	assert.equal(s5.accountValue, "--");
	assert.equal(s5.walletHidden, true);
	assert.equal(s5.walletUsdt, "--");
	assert.equal(s5.availableBalance, "--");
	assert.equal(s5.unrealisedPnl, "--");
	assert.equal(s5.unrealisedPnlColor, "");
	assert.equal(s5.valueChange, "--");
	assert.equal(s5.drawdown, "--");
	assert.equal(s5.riskCurrent, "当前 --");
	assert.equal(s5.riskDistance, "--");
	assert.doesNotMatch(s5.change24hCaption ?? "", /历史快照/);
	assert.doesNotMatch(s5.status ?? "", /历史快照/);
	assert.equal(s5.status, "账户数据无效");

	// State 6: Stale history snapshot (preserves historical values + stale badge)
	const s6 = await render(payloads.staleHistory);
	assert.equal(payloads.staleHistory.stale, true);
	assert.equal(s6.accountValue, "$1200.00");
	assert.equal(s6.accountEquityUnit, "USDT");
	assert.equal(s6.availableBalance, "$300.00");
	assert.equal(s6.unrealisedPnl, "+$200.00");
	assert.match(s6.change24hCaption ?? "", /历史快照/);
	assert.equal(s6.status, "正在展示历史账户快照，实时数据待核验。");

	// State 7: Recover to verifiedNormal (clears all -- placeholders, stale badge & error status)
	const s7 = await render(payloads.verifiedNormal);
	assert.equal(s7.accountValue, "$1000.00");
	assert.equal(s7.accountEquityUnit, "USDT");
	assert.equal(s7.walletHidden, false);
	assert.equal(s7.walletUsdt, "1000.00");
	assert.equal(s7.availableBalance, "$175.00");
	assert.equal(s7.valueChange, "+66.67%");
	assert.equal(s7.marginUsed, "$250.00");
	assert.equal(s7.marginUsage, "资金使用率 25.0%");
	assert.match(s7.change24h ?? "", /-\$200\.00/);
	assert.doesNotMatch(s7.change24hCaption ?? "", /历史快照/);
	assert.match(s7.change7d ?? "", /\+\$400\.00/);
	assert.equal(s7.drawdown, "16.67%");
	assert.equal(s7.riskCurrent, "当前 1000");
	assert.equal(s7.riskDistance, "距止损 950.00");
	assert.equal(s7.status, "");

	// State 8a: Genuine verified zero account (equity=0, wallet=0, avail=0, upl=0, margin=0, drawdown=0)
	const s8a = await render(payloads.verifiedZeroFresh);
	assert.equal(s8a.accountValue, "$0.00");
	assert.equal(s8a.accountEquityUnit, "USDT");
	assert.equal(s8a.walletHidden, false);
	assert.equal(s8a.walletUsdt, "0.00");
	assert.equal(s8a.availableBalance, "$0.00");
	assert.equal(s8a.unrealisedPnl, "+$0.00");
	assert.equal(s8a.marginUsed, "$0.00");
	assert.equal(s8a.marginUsage, "资金使用率 0.0%");
	assert.equal(s8a.drawdown, "0.00%");
	assert.equal(s8a.riskCurrent, "当前 0");
	assert.equal(s8a.riskDistance, "距止损 -50.00");
	assert.equal(s8a.status, "");

	// State 8b: Genuine verified 0% return, 0% drawdown, $0 available, +$0 uPnL, +$0.00 24h change
	const s8b = await render(payloads.verifiedZeroReturnAndDrawdown);
	assert.equal(s8b.accountValue, "$600.00");
	assert.equal(s8b.availableBalance, "$0.00");
	assert.equal(s8b.unrealisedPnl, "+$0.00");
	assert.equal(s8b.valueChange, "+0.00%");
	assert.equal(s8b.marginUsed, "$0.00");
	assert.equal(s8b.marginUsage, "资金使用率 0.0%");
	assert.equal(s8b.drawdown, "0.00%");
	assert.match(s8b.change24h ?? "", /\+\$0\.00/);
	assert.match(s8b.change24h ?? "", /\+0\.00%/);
	assert.equal(s8b.status, "");

	// State 9: Equity=600, Initial=600, uPnL=900 -> history API, refresh API, and UI all agree on 0%
	assert.equal(payloads.equity600Upl900History.returnPercent, 0);
	assert.equal(payloads.equity600Upl900Refresh.returnPercent, 0);
	const s9Hist = await render(payloads.equity600Upl900History);
	assert.equal(s9Hist.accountValue, "$600.00");
	assert.equal(s9Hist.unrealisedPnl, "+$900.00");
	assert.equal(s9Hist.valueChange, "+0.00%");
	assert.match(s9Hist.change24hCaption ?? "", /历史快照/);
	assert.equal(s9Hist.status, "正在展示历史账户快照，实时数据待核验。");

	const s9Refresh = await render(payloads.equity600Upl900Refresh);
	assert.equal(s9Refresh.accountValue, "$600.00");
	assert.equal(s9Refresh.unrealisedPnl, "+$900.00");
	assert.equal(s9Refresh.valueChange, "+0.00%");
	assert.doesNotMatch(s9Refresh.change24hCaption ?? "", /历史快照/);
	assert.equal(s9Refresh.status, "");

	// State 10: Missing upl (uplMissing: true with "0"/undefined, or history NULL) -> UI renders "--" (no fake $0.00)
	for (const [label, payload] of [
		["uplMissing true + placeholder '0'", payloads.uplMissingPlaceholderZero],
		["uplMissing true + undefined", payloads.uplMissingUndefined],
		["history NULL unrealized_pnl", payloads.uplMissingHistory],
		["refresh-failure fallback to history NULL uPnL", payloads.refreshFailFallbackHistoryNullUpl],
	] as const) {
		assert.equal(payload.unrealisedPnl, null, `${label}: API unrealisedPnl must be null`);
		assert.equal(payload.uplMissing, true, `${label}: API uplMissing must be true`);
		const dom = await render(payload);
		assert.equal(dom.unrealisedPnl, "--", `${label}: UI must render '--' rather than fake +$0.00`);
		assert.equal(dom.unrealisedPnlColor, "", `${label}: color cleared`);
	}

	// State 11: R7 empty DB without INITIAL_BALANCE (4 upl variants) + explicit INITIAL_BALANCE + snapshot + history baseline recovery
	for (const [label, payload, expectUplMissing] of [
		["empty DB omit upl", payloads.emptyDbNoBaselineOmitUpl, true],
		["empty DB empty-string upl", payloads.emptyDbNoBaselineEmptyUpl, true],
		["empty DB null upl", payloads.emptyDbNoBaselineNullUpl, true],
		["empty DB explicit 0 upl", payloads.emptyDbNoBaselineZeroUpl, false],
		["snapshot uplMissing=true", payloads.snapshotUplMissing, true],
		["refresh-failure fallback snapshot", payloads.refreshFailFallbackSnapshot, true],
	] as const) {
		assert.equal(payload.initialBalance, null, `${label}: initialBalance must be null`);
		assert.equal(payload.returnPercent, null, `${label}: returnPercent must be null (no +500%)`);
		assert.equal(payload.uplMissing, expectUplMissing, `${label}: uplMissing`);
		const dom = await render(payload);
		assert.equal(dom.accountValue, "$600.00", `${label}: verified equity 600 preserved`);
		assert.equal(dom.walletHidden, false, `${label}: wallet visible`);
		assert.equal(dom.walletUsdt, "1000.00", `${label}: verified wallet 1000 preserved`);
		assert.equal(dom.availableBalance, "$100.00", `${label}: verified avail 100 preserved`);
		assert.equal(dom.unrealisedPnl, expectUplMissing ? "--" : "+$0.00", `${label}: uPnL display`);
		assert.equal(dom.valueChange, "--", `${label}: no fake +500.00%`);
	}

	const s11Config = await render(payloads.emptyDbExplicitConfigBase);
	assert.equal(payloads.emptyDbExplicitConfigBase.initialBalance, 500);
	assert.equal(payloads.emptyDbExplicitConfigBase.returnPercent, 20);
	assert.equal(s11Config.accountValue, "$600.00");
	assert.equal(s11Config.valueChange, "+20.00%");
	assert.equal(s11Config.unrealisedPnl, "--");

	const s11HistBase = await render(payloads.liveWithHistoryBaseline660);
	assert.equal(payloads.liveWithHistoryBaseline660.initialBalance, 600);
	assert.equal(payloads.liveWithHistoryBaseline660.returnPercent, 10);
	assert.equal(s11HistBase.accountValue, "$660.00");
	assert.equal(s11HistBase.valueChange, "+10.00%");
	assert.equal(s11HistBase.unrealisedPnl, "--");

	const s11HistFallback = await render(payloads.refreshFailFallbackHistoryNullUpl);
	assert.equal(s11HistFallback.accountValue, "$600.00");
	assert.equal(s11HistFallback.walletUsdt, "1000.00");
	assert.equal(s11HistFallback.availableBalance, "$100.00");
	assert.equal(s11HistFallback.unrealisedPnl, "--");
	assert.equal(s11HistFallback.valueChange, "+0.00%");
	assert.match(s11HistFallback.change24hCaption ?? "", /历史快照/);

	console.log("✅ frontendAccountDisplay: all 11 states & continuous refresh DOM assertions passed");
}

main().then(
	() => process.exit(0),
	(error) => {
		console.error(error);
		process.exit(1);
	},
);
