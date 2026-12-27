import { quantEnvironment } from "../../src/quant/environment";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient } from "@libsql/client";

async function main() {
	const temporary = await mkdtemp(join(tmpdir(), "quant-dashboard-security-"));
	const url = `file:${join(temporary, "test.db").replaceAll("\\", "/")}`;
	const password = "test-dashboard-security-password";
	Object.assign(process.env, { DATABASE_URL: url, CLOSE_POSITION_PASSWORD: password, NODE_ENV: "production" });
	const db = createClient({ url });
	try {
		await db.execute("CREATE TABLE system_config (key TEXT PRIMARY KEY, value TEXT, updated_at TEXT)");
		const { createApiRoutes } = await import("../../src/api/routes");
		const app = createApiRoutes();

		const health = await app.request("/api/healthz");
		assert.equal(health.status, 200);
		assert.deepEqual(await health.json(), { ok: true });
		assert.equal((await app.request("/api/features")).status, 200);
		for (const path of ["/api/account", "/api/positions", "/api/runtime-config", "/api/healthz/details", "/api/history", "/api/trades", "/api/scanner/signals/stream"]) {
			assert.equal((await app.request(path)).status, 403, path);
			assert.equal((await app.request(path, { method: "HEAD" })).status, 403, `HEAD ${path}`);
		}

		const login = await app.request("/api/login", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ password }),
		});
		assert.equal(login.status, 200);
		const setCookie = login.headers.get("Set-Cookie") ?? "";
		for (const attribute of ["HttpOnly", "Secure", "SameSite=Strict"]) assert.ok(setCookie.includes(attribute), attribute);
		const cookie = setCookie.split(";")[0];
		const { token } = await login.json() as { token: string };
		const { MarketScanner, getMarketScanner, resetMarketScanner, peekScannerResourceStats } =
			await import("../../src/scanner/marketScanner");
		const loadConfig = MarketScanner.prototype["loadPersistedConfig"];
		let configLoads = 0;
		MarketScanner.prototype["loadPersistedConfig"] = function () {
			configLoads++;
			return loadConfig.call(this);
		};
		try {
			assert.equal(peekScannerResourceStats(), undefined);
			for (const method of ["GET", "HEAD"]) {
				for (const path of ["/api/healthz/details", "/api/healthz/details?history=1"]) {
					assert.equal((await app.request(path, { method })).status, 403);
					const result = await app.request(path, { method, headers: { Cookie: cookie } });
					assert.equal(result.status, 200);
					assert.equal(result.headers.get("Cache-Control"), "no-store");
					if (method === "GET") assert.equal((await result.json() as {mode: string}).mode, "idle");
					assert.equal(peekScannerResourceStats(), undefined);
					assert.equal(configLoads, 0);
				}
			}
		} finally {
			MarketScanner.prototype["loadPersistedConfig"] = loadConfig;
		}
		await import("./helpers/verifiedBinance");
		const policyUrl = "/api/market-discovery/policy";
		const headers = { Authorization: "Bearer " + token, "Content-Type":"application/json" };
		for(const op of ["candidates","explain?instrumentId=BTC"]){
            const url="/api/market-discovery/"+op;
            assert.equal((await app.request(url)).status,403);
            const response=await app.request(url,{headers});
            assert.equal(response.status,200);
            assert.equal(response.headers.get("cache-control"),"no-store");
        }
        assert.equal((await app.request("/api/market-discovery/explain",{headers})).status,400);
        assert.equal((await app.request("/api/market-discovery/candidates?batchId=expired",{headers})).status,409);
        const observationUrl="/api/market-discovery/equity";
		assert.equal((await app.request(observationUrl)).status,403);
		assert.equal((await app.request(observationUrl,{headers})).status,200);
		const probeUrl="/api/tokenized-stock-contracts/watchlist/recommend";
		assert.equal((await app.request(probeUrl,{method:"POST",body:"{}"})).status,403);
		assert.equal((await app.request(probeUrl,{method:"POST",headers,body:'{"client":{}}'})).status,400);
		const assetUrl = policyUrl + "?assetClass=crypto_perp";
		assert.equal((await app.request(assetUrl)).status,403);
		const first = await app.request(assetUrl,{headers});
		assert.equal(first.status,200);
		const {policy} = await first.json() as any;
		assert.equal(policy.revision,0);
		const post = (suffix:string,body:object)=>app.request(policyUrl+suffix,{headers,method:"POST",body:JSON.stringify(body)});
		const preview = await post("/preview",{...policy,deniedSymbols:["BTC"]});
		assert.equal(preview.status,200);
		const {previewId,removed} = await preview.json() as any;
		assert.ok(removed.includes("BTC"));
		const request = {previewId,expectedRevision:0};
		assert.equal((await post("/apply",request)).status,200);
		assert.equal((await post("/apply",request)).status,409);
		const after = await (await app.request(assetUrl,{headers})).json() as any;
		assert.equal(after.policy.revision,1);
        const explanation=await (await app.request("/api/market-discovery/explain?instrumentId=BTC",{headers})).json() as any;
        assert.equal(explanation.revision,1);
        assert.equal(explanation.rows[0].access,"explicit_deny");
		assert.ok(!after.effective.includes("BTC"));
		assert.equal((await app.request("/api/scanner/symbol-filter",{headers,method:"PATCH",body:JSON.stringify({blacklist:[]})})).status,409);
		const resume = await app.request("/api/session", { method: "POST", headers: { Authorization: `Bearer ${token}` } });
		assert.equal(resume.status, 204);
		assert.equal(resume.headers.get("Set-Cookie")?.split(";")[0], cookie);
		assert.equal((await app.request("/api/session", { method: "POST", headers: { Cookie: cookie } })).status, 403);
		assert.equal((await app.request("/api/runtime-config", { headers: { Cookie: cookie } })).status, 200);
		assert.equal((await app.request("/api/runtime-config", { headers: { Authorization: `Bearer ${token}` } })).status, 200);
		const details = await app.request("/api/healthz/details", { headers: { Cookie: cookie } });
		assert.equal(details.status, 200);
		assert.equal(details.headers.get("Cache-Control"), "no-store");
		const detailBody = await details.json() as { resources: { latest: unknown; history?: unknown } };
		assert.ok("build" in detailBody);
		assert.equal(detailBody.resources.latest, null);
		assert.equal(detailBody.resources.history, undefined);
		const trendPath = "/api/healthz/details?history=1";
		assert.equal((await app.request(trendPath)).status, 403);
		const trend = await app.request(trendPath, { headers: { Cookie: cookie } });
		assert.equal(trend.headers.get("Cache-Control"), "no-store");
		assert.deepEqual((await trend.json() as { resources: { history: unknown } }).resources.history, []);

		const { registerRuntimeResourceSources } = await import("../../src/services/resourceSources");
		const { resourceMonitor } = await import("../../src/services/resourceMonitor");
		const { sharedMarketDataCache } = await import("../../src/services/SharedMarketDataCache");
		const { scannerMarketDataCache } = await import("../../src/services/scannerMarketDataCache");
		const { prepareRetentionIndexes, trimGateDiagnostics } = await import("../../src/database/dataRetention");
		await db.executeMultiple(`
			CREATE TABLE scanner_report_gates(id INTEGER PRIMARY KEY, created_at TEXT, gate_id TEXT,
				action TEXT, reason_code TEXT, signal_id TEXT);
			CREATE TABLE scanner_gate_shadow_outcomes(gate_event_id INTEGER PRIMARY KEY, resolved_at TEXT, outcome_status TEXT);
			INSERT INTO scanner_gate_shadow_outcomes VALUES(1,NULL,'pending');
			INSERT INTO scanner_report_gates VALUES(1,'2001-01-01','g','a','r',NULL);`);
		await prepareRetentionIndexes(db);
		await trimGateDiagnostics(db, 1);
		registerRuntimeResourceSources();
		const scanner = getMarketScanner();
		await scanner["configReadyPromise"];
		const window = scanner.getDataAggregator()["getSeries"]("OFFLINE_USDT");
		const at = Date.now();
		window.updateFromTick(10, undefined, at - 60_000);
		window.updateFromTick(11, undefined, at);
		sharedMarketDataCache.seedTicker("SIM1", 10);
		scannerMarketDataCache.seedTicker("SIM2", 12);
		scannerMarketDataCache.seedTicker("SIM3", 13);
		const reading = { diskUsedPct: 40, diskFreeGB: 5, availableMiB: 2048, swapIn: 0, swapOut: 0,
			rssMB: 1100, heapUsedMiB: 130, externalMiB: 10, loopP99Ms: 21, loopMaxMs: 30 };
		const alerts: string[] = [];
		const notify = async (event: {type: string}) => { alerts.push(event.type); throw Error("offline"); };
		resourceMonitor.record(reading, at, notify);
		const response = await app.request(trendPath, { headers });
		assert.equal(response.status, 200);
		const { resources } = await response.json() as { resources: ReturnType<typeof resourceMonitor.snapshot> };
		const sample = resources.latest!;
		assert.equal(sample.cachePoints, 2);
		assert.equal(sample.seriesKeys, 1);
		assert.equal(sample.sharedTickerKeys, 1);
		assert.equal(sample.scannerTickerKeys, 2);
		assert.equal(sample.blockedDecisionKeys, 0);
		assert.equal(sample.cleanupCandidates, 1);
		assert.equal(sample.cleanupBacklog, 0);
		assert.equal(sample.cleanupTruncated, false);
		assert.deepEqual(resources.history, [sample]);
		assert.deepEqual(await (await app.request("/api/healthz")).json(), { ok: true });
		assert.equal((await app.request(trendPath)).status, 403);
		const { sharedFeeds } = await import("../../src/marketDiscovery/runtime");
		const { MarketDataAggregator } = await import("../../src/scanner/dataAcquisition/marketDataAggregator");
		const shared = new MarketDataAggregator({});
		const original = Object.getOwnPropertyDescriptor(sharedFeeds, "aggregator")!;
		const mode = process.env.MARKET_DISCOVERY_MODE;
		const consumers = sharedFeeds.consumers();
		try {
			process.env.MARKET_DISCOVERY_MODE = "shared";
			Object.defineProperty(sharedFeeds, "aggregator", { get: () => shared });
			shared["getSeries"]("SHARED").updateFromTick(20, undefined, at);
			resourceMonitor.record(reading, at + 1, notify);
			const hot = await app.request(trendPath, { headers });
			assert.equal((await hot.json() as { resources: typeof resources }).resources.latest?.cachePoints, 1);
			assert.deepEqual(sharedFeeds.consumers(), consumers);
		} finally {
			Object.defineProperty(sharedFeeds, "aggregator", original);
			if (mode === undefined) delete process.env.MARKET_DISCOVERY_MODE;
			else process.env.MARKET_DISCOVERY_MODE = mode;
			shared.dispose();
		}
		assert.equal(peekScannerResourceStats()?.seriesPoints, 2);
		resetMarketScanner();
		await app.request(trendPath, { headers });
		resourceMonitor.record(reading, at + 2, notify);
		assert.equal(resourceMonitor.snapshot().latest?.cachePoints, null);
		await new Promise(resolve => setImmediate(resolve));
		assert.deepEqual(alerts, ["system.resource"]);

		// Exercise the real retention preflight, registered source, sampler and authorized response together.
		const { cleanupRetainedData, readRetentionConfig } = await import("../../src/database/dataRetention");
		await db.executeMultiple(`
			CREATE TABLE IF NOT EXISTS report_gate_budget(bucket INTEGER PRIMARY KEY,n INTEGER NOT NULL);
			INSERT OR REPLACE INTO report_gate_budget VALUES(CAST(strftime('%s','now') AS INTEGER)/60,10000);
			INSERT INTO scanner_report_gates VALUES(2,'2001-01-02','g','a','r',NULL);`);
		const realNow = Date.now;
		const step = 300_000;
		let clock = at + step;
		const incidents: string[] = [];
		const run = () => cleanupRetainedData(db, readRetentionConfig({}), { dry: false, now: clock });
		const tick = () => resourceMonitor.record(reading, clock, async event => {
			incidents.push(String(event.data?.severity));
			throw Error("offline");
		});
		const view = async () => {
			const result = await app.request(trendPath, { headers });
			assert.equal(result.status, 200);
			return (await result.json() as { resources: typeof resources }).resources;
		};
		const fail = async () => {
			await db.execute("DROP INDEX idx_retention_scanner_report_gates");
			assert.ok((await run()).errors.some(e => e.table === "scanner_report_gates"));
		};
		try {
			Date.now = () => clock;
			for (let i = 0; i <= 72; i++, clock += step) {
				if (i % 12 === 0) assert.deepEqual((await run()).errors, []);
				tick();
			}
			assert.equal((await view()).latest?.backlogHours, 6);
			await fail();
			tick();
			const failed = await view();
			assert.equal(failed.latest?.cleanupBacklog, null);
			assert.equal(failed.latest?.backlogHours, null);
			assert.equal(failed.alerts.backlogHours, "red");
			clock += step;
			await prepareRetentionIndexes(db);
			assert.deepEqual((await run()).errors, []);
			tick();
			assert.equal((await view()).latest?.backlogHours, 0);
			clock += step;
			assert.deepEqual((await run()).errors, []);
			tick();
			assert.equal((await view()).latest?.backlogHours, 1 / 12);
			clock += 1000;
			await fail();
			clock += step - 1000;
			await prepareRetentionIndexes(db);
			assert.deepEqual((await run()).errors, []);
			tick();
			const retried = await view();
			assert.equal(retried.latest?.backlogHours, 0);
			assert.equal(retried.latest?.cleanupBacklog, 1);
			assert.equal(retried.alerts.backlogHours, "red");
			assert.deepEqual(incidents, ["yellow", "red"]);
			clock += step;
			await db.execute("DELETE FROM report_gate_budget");
			assert.deepEqual((await run()).errors, []);
			tick();
			assert.equal((await view()).latest?.cleanupBacklog, 0);
			assert.deepEqual(incidents, ["yellow", "red", "recovered"]);
		} finally {
			Date.now = realNow;
		}

		// Verified vs unverified OKX account display regression (/api/account?refresh=1):
		// When totalEq or eqUsd is missing, verified wallet (1000) and available (175) render accurately,
		// unverified total equity / return / drawdown are explicitly null ("unknown"), never fake 0, uPnL-only 900, -100%, or upperBound.
		await db.execute(`CREATE TABLE IF NOT EXISTS account_history (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			timestamp TEXT NOT NULL,
			total_value REAL NOT NULL,
			available_cash REAL NOT NULL,
			wallet_balance_usdt REAL,
			unrealized_pnl REAL,
			realized_pnl REAL NOT NULL,
			return_percent REAL NOT NULL
		)`);
		const { OkxClient } = await import("../../src/services/okxClient");
		const { resetExchangeClient } = await import("../../src/services/exchangeClient");
		const prevExchange = process.env.EXCHANGE;
		const prevOkxTestnet = process.env.OKX_USE_TESTNET;
		const prevOkxWs = process.env.OKX_USE_WEBSOCKET;
		const prevOkxKey = process.env.OKX_API_KEY;
		const prevOkxSecret = process.env.OKX_API_SECRET;
		const prevOkxPass = process.env.OKX_API_PASSPHRASE;
		const prevOkxReq = OkxClient.prototype.request;
		Object.assign(process.env, {
			EXCHANGE: "okx",
			OKX_USE_TESTNET: "true",
			OKX_USE_WEBSOCKET: "false",
			OKX_API_KEY: "offline-key",
			OKX_API_SECRET: "offline-secret",
			OKX_API_PASSPHRASE: "offline-pass",
		});
		await db.execute(`ALTER TABLE account_history ADD COLUMN environment TEXT DEFAULT '${quantEnvironment().id}'`);
		await db.execute(
			"INSERT INTO account_history (timestamp, total_value, available_cash, wallet_balance_usdt, unrealized_pnl, realized_pnl, return_percent) VALUES ('2026-01-01T00:00:00Z', 600, 175, 100, 500, 0, 0)",
		);
		try {
			for (const [label, payload, expectedWallet, expectedUpl] of [
				[
					"missing totalEq (wallet 1000, avail 175, upl 0)",
					{ details: [{ ccy: "USDT", eq: "1000", eqUsd: "1000", cashBal: "1000", upl: "0", availBal: "175" }] },
					1000,
					0,
				],
				[
					"missing eqUsd (wallet 1000, avail 175, upl 0)",
					{ totalEq: "1000", details: [{ ccy: "USDT", eq: "1000", cashBal: "1000", upl: "0", availBal: "175" }] },
					1000,
					0,
				],
				[
					"missing totalEq (wallet 100, upl 900, eq 1000, avail 175 - must NOT show uPnL-only 900)",
					{ details: [{ ccy: "USDT", eq: "1000", eqUsd: "1000", cashBal: "100", upl: "900", availBal: "175" }] },
					100,
					900,
				],
				[
					"missing eqUsd (wallet 100, upl 900, eq 1000, avail 175 - must NOT show uPnL-only 900 or upperBound 1000)",
					{ totalEq: "600", details: [{ ccy: "USDT", eq: "1000", cashBal: "100", upl: "900", availBal: "175" }] },
					100,
					900,
				],
			] as const) {
				resetExchangeClient();
				OkxClient.prototype.request = (async (_m: string, ep: string) => ep === "/api/v5/account/balance" ? [payload] : []) as any;
				const accRes = await app.request("/api/account?refresh=1", { headers });
				assert.equal(accRes.status, 200, label);
				const body = await accRes.json() as any;
				assert.equal(body.equityStatus, "unknown", `${label}: equityStatus must be unknown`);
				assert.equal(body.equityVerified, false, `${label}: equityVerified must be false`);
				assert.equal(body.walletBalanceUsdt, expectedWallet, `${label}: verified wallet balance`);
				assert.equal(body.dashboardBalance?.walletBalanceUsdt, expectedWallet, `${label}: dashboardBalance wallet`);
				assert.equal(body.availableBalance, 175, `${label}: verified available balance`);
				assert.equal(body.dashboardBalance?.availableBalanceUsdt, 175, `${label}: dashboardBalance available`);
				assert.equal(body.dashboardBalance?.equityCurrency, null, `${label}: equityCurrency must be null`);
				assert.equal(body.unrealisedPnl, expectedUpl, `${label}: verified uPnL`);
				assert.equal(body.totalBalance, null, `${label}: totalBalance must be null (no fake 0)`);
				assert.equal(body.returnPercent, null, `${label}: returnPercent must be null (no fake -100%)`);
				assert.equal(body.assetSummary?.equity, null, `${label}: equity must be null (no fake 0, uPnL 900, or upperBound)`);
				assert.equal(body.assetSummary?.drawdownPercent, null, `${label}: drawdownPercent must be null`);
				assert.equal(body.assetSummary?.drawdownUsdt, null, `${label}: drawdownUsdt must be null`);
				assert.equal(body.assetSummary?.marginUsagePercent, null, `${label}: marginUsagePercent must be null`);
				assert.equal(body.assetSummary?.dayChange?.available, false, `${label}: dayChange unavailable`);
				assert.equal(body.assetSummary?.weekChange?.available, false, `${label}: weekChange unavailable`);
				assert.equal(body.assetSummary?.peakEquity, 600, `${label}: historical peak must remain 600`);
			}

			// Complete verified OKX account renders normally without regression
			resetExchangeClient();
			OkxClient.prototype.request = (async (_m: string, ep: string) =>
				ep === "/api/v5/account/balance"
					? [{ totalEq: "1000", details: [{ ccy: "USDT", eq: "1000", eqUsd: "1000", cashBal: "1000", upl: "0", availBal: "175" }] }]
					: []) as any;
			const okRes = await app.request("/api/account?refresh=1", { headers });
			assert.equal(okRes.status, 200);
			const okBody = await okRes.json() as any;
			assert.equal(okBody.equityStatus, "verified");
			assert.equal(okBody.equityVerified, true);
			assert.equal(okBody.totalBalance, 1000);
			assert.equal(okBody.walletBalanceUsdt, 1000);
			assert.equal(okBody.availableBalance, 175);
			assert.equal(okBody.unrealisedPnl, 0);
			assert.equal(okBody.uplMissing, false);
			assert.equal(okBody.assetSummary?.equity, 1000);
			assert.equal(okBody.dashboardBalance?.equityCurrency, "USDT");
			assert.equal(okBody.stale, false);

			// Equity=600, Initial=600, uPnL=900: history API and refresh API must both report returnPercent === 0
			await db.execute("DELETE FROM account_history");
			await db.execute(
				"INSERT INTO account_history (timestamp, total_value, available_cash, wallet_balance_usdt, unrealized_pnl, realized_pnl, return_percent) VALUES ('2026-01-01T00:00:00Z', 600, 175, 100, 900, 0, 0)",
			);
			const hist600 = await (await app.request("/api/account", { headers })).json() as any;
			assert.equal(hist600.source, "history");
			assert.equal(hist600.stale, true);
			assert.equal(hist600.assetSummary?.equity, 600);
			assert.equal(hist600.unrealisedPnl, 900);
			assert.equal(hist600.returnPercent, 0, "history API equity=600/initial=600/upl=900 must yield 0%");

			resetExchangeClient();
			OkxClient.prototype.request = (async (_m: string, ep: string) =>
				ep === "/api/v5/account/balance"
					? [{ totalEq: "600", details: [{ ccy: "USDT", eq: "1000", eqUsd: "1000", cashBal: "100", upl: "900", availBal: "175" }] }]
					: []) as any;
			const refresh600 = await (await app.request("/api/account?refresh=1", { headers })).json() as any;
			assert.equal(refresh600.source, "exchange");
			assert.equal(refresh600.stale, false);
			assert.equal(refresh600.assetSummary?.equity, 600);
			assert.equal(refresh600.unrealisedPnl, 900);
			assert.equal(refresh600.returnPercent, 0, "refresh API equity=600/initial=600/upl=900 must yield 0%");

			// Missing upl (uplMissing: true with placeholder "0" or undefined) must output unrealisedPnl: null (no fake 0)
			const prevGetFuturesAccount = OkxClient.prototype.getFuturesAccount;
			try {
				for (const [label, fakeAccount] of [
					[
						"uplMissing true with placeholder '0'",
						{ currency: "USDT", total: "1000", available: "175", positionMargin: "0", orderMargin: "0", unrealisedPnl: "0", uplMissing: true, dashboardBalance: { walletBalanceUsdt: 1000, availableBalanceUsdt: 175, equityCurrency: "USDT" } },
					],
					[
						"uplMissing true with undefined unrealisedPnl",
						{ currency: "USDT", total: "1000", available: "175", positionMargin: "0", orderMargin: "0", unrealisedPnl: undefined, uplMissing: true, dashboardBalance: { walletBalanceUsdt: 1000, availableBalanceUsdt: 175, equityCurrency: "USDT" } },
					],
				] as const) {
					resetExchangeClient();
					OkxClient.prototype.getFuturesAccount = (async () => fakeAccount) as any;
					const missingUplRes = await (await app.request("/api/account?refresh=1", { headers })).json() as any;
					assert.equal(missingUplRes.unrealisedPnl, null, `${label}: unrealisedPnl must be null`);
					assert.equal(missingUplRes.uplMissing, true, `${label}: uplMissing must be true`);
					assert.equal(missingUplRes.assetSummary?.equity, 1000, `${label}: verified equity preserved`);
				}
			} finally {
				OkxClient.prototype.getFuturesAccount = prevGetFuturesAccount;
			}

			// No history cold start must NOT claim stale historical snapshot
			await db.execute("DELETE FROM account_history");
			const noHistoryBody = await (await app.request("/api/account", { headers })).json() as any;
			assert.equal(noHistoryBody.source, "unavailable");
			assert.equal(noHistoryBody.stale, false, "unavailable cold start without history must not set stale=true");
			assert.equal(noHistoryBody.unrealisedPnl, null);
			assert.equal(noHistoryBody.uplMissing, true);
			assert.equal(noHistoryBody.initialBalance, null);
			assert.equal(noHistoryBody.initialBalanceSource, "none");
			assert.equal(noHistoryBody.returnPercent, null);

			// R7 common scenario: OKX totalEq="600", USDT eq="1000", eqUsd="1000", cashBal="1000", availBal="100", BTC eqUsd="-400"
			// 4 upl variants (omit, "", null, "0") across live refresh, history, snapshot cache, and refresh-failure fallback,
			// plus initial baseline controls: empty DB without INITIAL_BALANCE -> returnPercent=null (no fake +500%),
			// explicit INITIAL_BALANCE="500" -> +20%, valid history baseline 600 -> 0% / +10%.
			const prevInitialBalanceEnv = process.env.INITIAL_BALANCE;
			delete process.env.INITIAL_BALANCE;
			try {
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

				// 1) Empty DB + no INITIAL_BALANCE -> returnPercent must be null (never +500% from hardcoded 100)
				for (const uplSpec of ["omit", "", null, "0"] as const) {
					resetExchangeClient();
					OkxClient.prototype.request = (async (_m: string, ep: string) =>
						ep === "/api/v5/account/balance" ? [makeCommonOkx(uplSpec)] : []) as any;
					const liveBody = await (await app.request("/api/account?refresh=1", { headers })).json() as any;
					const expectMissing = uplSpec !== "0";
					assert.equal(liveBody.source, "exchange");
					assert.equal(liveBody.equityVerified, true, `live[${String(uplSpec)}]: equityVerified`);
					assert.equal(liveBody.assetSummary?.equity, 600, `live[${String(uplSpec)}]: equity=600`);
					assert.equal(liveBody.walletBalanceUsdt, 1000, `live[${String(uplSpec)}]: wallet=1000`);
					assert.equal(liveBody.availableBalance, 100, `live[${String(uplSpec)}]: avail=100`);
					assert.equal(liveBody.uplMissing, expectMissing, `live[${String(uplSpec)}]: uplMissing`);
					assert.equal(liveBody.unrealisedPnl, expectMissing ? null : 0, `live[${String(uplSpec)}]: unrealisedPnl`);
					assert.equal(liveBody.initialBalance, null, `live[${String(uplSpec)}]: no hardcoded 100 baseline`);
					assert.equal(liveBody.initialBalanceSource, "none");
					assert.equal(liveBody.returnPercent, null, `live[${String(uplSpec)}]: must NOT report +500%`);
				}

				// 2) Empty DB + invalid INITIAL_BALANCE formats (hex 0x3e8, binary, octal, junk, Infinity/NaN, underflow/overflow, <=0, whitespace)
				// must NEVER produce fake initialBalance or fake returnPercent in /api/account
				for (const invalidInitial of [
					"0x3e8", "0X3E8", "0b1010", "0o777", "100abc", "Infinity", "-Infinity",
					"NaN", "1e999", "1e-999", "1e", "0", "-100", "", "   ",
				]) {
					process.env.INITIAL_BALANCE = invalidInitial;
					resetExchangeClient();
					OkxClient.prototype.request = (async (_m: string, ep: string) =>
						ep === "/api/v5/account/balance" ? [makeCommonOkx("0")] : []) as any;
					const invalidCfgBody = await (await app.request("/api/account?refresh=1", { headers })).json() as any;
					assert.equal(invalidCfgBody.assetSummary?.equity, 600, `invalid INITIAL_BALANCE=${JSON.stringify(invalidInitial)}: equity`);
					assert.equal(invalidCfgBody.initialBalance, null, `invalid INITIAL_BALANCE=${JSON.stringify(invalidInitial)}: initialBalance must be null`);
					assert.equal(invalidCfgBody.initialBalanceSource, "none", `invalid INITIAL_BALANCE=${JSON.stringify(invalidInitial)}: source must be none`);
					assert.equal(invalidCfgBody.returnPercent, null, `invalid INITIAL_BALANCE=${JSON.stringify(invalidInitial)}: returnPercent must be null`);
				}

				// 2b) Empty DB + explicit valid decimal INITIAL_BALANCE ("500", " 500 ", "600.5") -> consistent config baseline
				for (const [rawInitial, expectedBase, expectedReturn] of [
					["500", 500, 20],
					[" 500 ", 500, 20],
					["600.5", 600.5, ((600 - 600.5) / 600.5) * 100],
				] as const) {
					process.env.INITIAL_BALANCE = rawInitial;
					resetExchangeClient();
					OkxClient.prototype.request = (async (_m: string, ep: string) =>
						ep === "/api/v5/account/balance" ? [makeCommonOkx("omit")] : []) as any;
					const cfgBaseBody = await (await app.request("/api/account?refresh=1", { headers })).json() as any;
					assert.equal(cfgBaseBody.initialBalance, expectedBase, `valid INITIAL_BALANCE=${JSON.stringify(rawInitial)}`);
					assert.equal(cfgBaseBody.initialBalanceSource, "config", `valid INITIAL_BALANCE=${JSON.stringify(rawInitial)}`);
					assert.ok(
						Math.abs(cfgBaseBody.returnPercent - expectedReturn) < 1e-9,
						`valid INITIAL_BALANCE=${JSON.stringify(rawInitial)}: expected ${expectedReturn}, got ${cfgBaseBody.returnPercent}`,
					);
					assert.equal(cfgBaseBody.uplMissing, true);
					assert.equal(cfgBaseBody.unrealisedPnl, null);
				}
				delete process.env.INITIAL_BALANCE;

				// 3) Snapshot cache path & refresh-failure fallback to snapshot
				let mockedSnap: any = null;
				const snapApp = createApiRoutes({ getAccountSnapshot: () => mockedSnap });
				const snapLogin = await snapApp.request("/api/login", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ password }),
				});
				const snapHeaders = { Authorization: "Bearer " + ((await snapLogin.json()) as { token: string }).token };
				for (const [label, snapValue, expectMissing] of [
					[
						"snapshot uplMissing=true with placeholder 0",
						{ totalBalance: 600, availableBalance: 100, unrealisedPnl: 0, uplMissing: true, returnPercent: 0, timestamp: new Date().toISOString(), dashboardBalance: { walletBalanceUsdt: 1000, availableBalanceUsdt: 100, equityCurrency: "USDT" } },
						true,
					],
					[
						"snapshot unrealisedPnl=null",
						{ totalBalance: 600, availableBalance: 100, unrealisedPnl: null, returnPercent: 0, timestamp: new Date().toISOString(), dashboardBalance: { walletBalanceUsdt: 1000, availableBalanceUsdt: 100, equityCurrency: "USDT" } },
						true,
					],
					[
						"snapshot explicit zero upl",
						{ totalBalance: 600, availableBalance: 100, unrealisedPnl: 0, uplMissing: false, returnPercent: 0, timestamp: new Date().toISOString(), dashboardBalance: { walletBalanceUsdt: 1000, availableBalanceUsdt: 100, equityCurrency: "USDT" } },
						false,
					],
				] as const) {
					mockedSnap = snapValue;
					const snapBody = await (await snapApp.request("/api/account", { headers: snapHeaders })).json() as any;
					assert.equal(snapBody.source, "snapshot", label);
					assert.equal(snapBody.assetSummary?.equity, 600, label);
					assert.equal(snapBody.walletBalanceUsdt, 1000, label);
					assert.equal(snapBody.availableBalance, 100, label);
					assert.equal(snapBody.uplMissing, expectMissing, label);
					assert.equal(snapBody.unrealisedPnl, expectMissing ? null : 0, label);
					assert.equal(snapBody.returnPercent, null, `${label}: empty DB snapshot without config has null returnPercent`);

					// Refresh failure falls back to snapshot with identical uplMissing & equity semantics
					resetExchangeClient();
					OkxClient.prototype.request = (async () => { throw new Error("offline simulated refresh failure"); }) as any;
					const snapFallback = await (await snapApp.request("/api/account?refresh=1", { headers: snapHeaders })).json() as any;
					assert.equal(snapFallback.source, "snapshot", `${label}: fallback source`);
					assert.equal(snapFallback.assetSummary?.equity, 600, `${label}: fallback equity`);
					assert.equal(snapFallback.walletBalanceUsdt, 1000, `${label}: fallback wallet`);
					assert.equal(snapFallback.availableBalance, 100, `${label}: fallback avail`);
					assert.equal(snapFallback.uplMissing, expectMissing, `${label}: fallback uplMissing`);
					assert.equal(snapFallback.unrealisedPnl, expectMissing ? null : 0, `${label}: fallback upl`);
				}
				mockedSnap = null;

				// 4) History path (NULL vs explicit 0) & refresh-failure fallback to history, plus valid history baseline (600 -> 0%, 660 -> +10%)
				await db.execute(
					"INSERT INTO account_history (timestamp, total_value, available_cash, wallet_balance_usdt, unrealized_pnl, realized_pnl, return_percent) VALUES ('2026-01-01T00:00:00Z', 600, 100, 1000, NULL, 0, 0)",
				);
				const histNullBody = await (await app.request("/api/account", { headers })).json() as any;
				assert.equal(histNullBody.source, "history");
				assert.equal(histNullBody.stale, true);
				assert.equal(histNullBody.assetSummary?.equity, 600);
				assert.equal(histNullBody.walletBalanceUsdt, 1000);
				assert.equal(histNullBody.dashboardBalance?.walletBalanceUsdt, 1000);
				assert.equal(histNullBody.availableBalance, 100);
				assert.equal(histNullBody.uplMissing, true);
				assert.equal(histNullBody.unrealisedPnl, null);
				assert.equal(histNullBody.initialBalance, 600);
				assert.equal(histNullBody.initialBalanceSource, "history");
				assert.equal(histNullBody.returnPercent, 0);

				resetExchangeClient();
				OkxClient.prototype.request = (async () => { throw new Error("offline simulated refresh failure"); }) as any;
				const histFallbackBody = await (await app.request("/api/account?refresh=1", { headers })).json() as any;
				assert.equal(histFallbackBody.source, "history");
				assert.equal(histFallbackBody.stale, true);
				assert.equal(histFallbackBody.assetSummary?.equity, 600);
				assert.equal(histFallbackBody.walletBalanceUsdt, 1000);
				assert.equal(histFallbackBody.availableBalance, 100);
				assert.equal(histFallbackBody.uplMissing, true);
				assert.equal(histFallbackBody.unrealisedPnl, null);
				assert.equal(histFallbackBody.returnPercent, 0);

				// Live refresh after valid history baseline=600 -> equity 660 yields +10%
				resetExchangeClient();
				OkxClient.prototype.request = (async (_m: string, ep: string) =>
					ep === "/api/v5/account/balance"
						? [{ totalEq: "660", details: [{ ccy: "USDT", eq: "1000", eqUsd: "1000", cashBal: "1000", availBal: "100" }, { ccy: "BTC", eq: "-0.01", eqUsd: "-340" }] }]
						: []) as any;
				const liveWithHistBase = await (await app.request("/api/account?refresh=1", { headers })).json() as any;
				assert.equal(liveWithHistBase.initialBalance, 600);
				assert.equal(liveWithHistBase.initialBalanceSource, "history");
				assert.equal(liveWithHistBase.returnPercent, 10);
				assert.equal(liveWithHistBase.uplMissing, true);
				assert.equal(liveWithHistBase.unrealisedPnl, null);

				// History explicit zero unrealized_pnl=0 preserves real zero
				await db.execute(
					"INSERT INTO account_history (timestamp, total_value, available_cash, wallet_balance_usdt, unrealized_pnl, realized_pnl, return_percent) VALUES ('2026-01-02T00:00:00Z', 600, 100, 1000, 0, 0, 0)",
				);
				const histZeroBody = await (await app.request("/api/account", { headers })).json() as any;
				assert.equal(histZeroBody.source, "history");
				assert.equal(histZeroBody.uplMissing, false);
				assert.equal(histZeroBody.unrealisedPnl, 0);
				assert.equal(histZeroBody.walletBalanceUsdt, 1000);
				assert.equal(histZeroBody.returnPercent, 0);
			} finally {
				if (prevInitialBalanceEnv === undefined) delete process.env.INITIAL_BALANCE;
				else process.env.INITIAL_BALANCE = prevInitialBalanceEnv;
			}
		} finally {
			OkxClient.prototype.request = prevOkxReq;
			resetExchangeClient();
			if (prevExchange === undefined) delete process.env.EXCHANGE; else process.env.EXCHANGE = prevExchange;
			if (prevOkxTestnet === undefined) delete process.env.OKX_USE_TESTNET; else process.env.OKX_USE_TESTNET = prevOkxTestnet;
			if (prevOkxWs === undefined) delete process.env.OKX_USE_WEBSOCKET; else process.env.OKX_USE_WEBSOCKET = prevOkxWs;
			if (prevOkxKey === undefined) delete process.env.OKX_API_KEY; else process.env.OKX_API_KEY = prevOkxKey;
			if (prevOkxSecret === undefined) delete process.env.OKX_API_SECRET; else process.env.OKX_API_SECRET = prevOkxSecret;
			if (prevOkxPass === undefined) delete process.env.OKX_API_PASSPHRASE; else process.env.OKX_API_PASSPHRASE = prevOkxPass;
		}
		assert.equal((await app.request("/api/runtime-config", { method: "PATCH", headers: { Cookie: cookie } })).status, 403);
		assert.equal((await app.request("/api/agent/v1/admin/tokens", { headers: { Cookie: cookie } })).status, 403);
		const logout = await app.request("/api/logout", { method: "POST", headers: { Cookie: cookie } });
		assert.equal(logout.status, 204);
		assert.match(logout.headers.get("Set-Cookie") ?? "", /Max-Age=0/);
		process.env.CLOSE_POSITION_PASSWORD = "rotated-dashboard-password";
		assert.equal((await app.request("/api/runtime-config", { headers: { Cookie: cookie } })).status, 403);
	} finally {
		db.close();
		await rm(temporary, { recursive: true, force: true }).catch(() => {});
	}
}

main().then(() => process.exit(0), (error) => {
	console.error(error);
	process.exit(1);
});
