import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const SCENARIOS = [
	{ name: "no-config", initialBalance: undefined },
	{ name: "invalid-empty", initialBalance: "" },
	{ name: "invalid-alpha", initialBalance: "abc" },
	{ name: "invalid-hex-0x3e8", initialBalance: "0x3e8" },
	{ name: "invalid-binary-0b1010", initialBalance: "0b1010" },
	{ name: "invalid-octal-0o777", initialBalance: "0o777" },
	{ name: "invalid-trailing-junk", initialBalance: "100abc" },
	{ name: "invalid-infinity", initialBalance: "Infinity" },
	{ name: "invalid-underflow", initialBalance: "1e-999" },
	{ name: "invalid-zero", initialBalance: "0" },
	{ name: "invalid-negative", initialBalance: "-100" },
	{ name: "explicit-600", initialBalance: "600" },
	{ name: "explicit-decimal-spaced", initialBalance: " 600.5 " },
	{ name: "real-peak-1000", initialBalance: undefined },
	{ name: "first-600-drawdown", initialBalance: undefined },
	{ name: "hard-stop-50", initialBalance: undefined },
] as const;

type ScenarioName = (typeof SCENARIOS)[number]["name"];

function buildIsolatedChildEnv(tempDir: string, dbUrl: string, initialBalance: string | undefined): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = {};
	for (const [key, value] of Object.entries(process.env)) {
		if (/^(PATH|SystemRoot|WINDIR|COMSPEC|PATHEXT|TEMP|TMP|TMPDIR|HOME|USERPROFILE|LOCALAPPDATA|APPDATA|LANG|LC_ALL)$/i.test(key)) {
			env[key] = value;
		}
	}
	env.NODE_ENV = "test";
	env.CI = "true";
	env.DOTENV_CONFIG_PATH = join(tempDir, "no-project-env");
	env.SCENARIO_DB_URL = dbUrl;
	env.DATABASE_URL = dbUrl;
	env.EXCHANGE = "okx";
	env.OKX_USE_TESTNET = "true";
	env.OKX_USE_WEBSOCKET = "false";
	env.CLOSE_POSITION_PASSWORD = "offline-r8-e2e-password";
	env.ACCOUNT_STOP_LOSS_USDT = "50";
	env.ACCOUNT_DRAWDOWN_FORCE_CLOSE_PERCENT = "20";
	env.ACCOUNT_MAX_LOSS_USDT = "0";
	if (initialBalance !== undefined) {
		env.INITIAL_BALANCE = initialBalance;
	}
	return env;
}

async function runScenario(scenario: ScenarioName): Promise<void> {
	await import("./helpers/safetyPreload.mjs");
	const preloadDbUrl = process.env.DATABASE_URL;
	const targetDbUrl = process.env.SCENARIO_DB_URL;
	assert.ok(targetDbUrl, "SCENARIO_DB_URL must be set by harness");
	process.env.DATABASE_URL = targetDbUrl;
	process.env.EXCHANGE = "okx";

	const { createClient } = await import("@libsql/client");
	const { initDatabase } = await import("../../src/database/init");
	const { createExchangeClient, resetExchangeClient } = await import("../../src/services/exchangeClient");
	const { createApiRoutes } = await import("../../src/api/routes");
	const { __riskCoordinatorReplay: replay, getLatestLiveAccountRisk } =
		await import("../../src/scheduler/riskCoordinator");
	const { getAccountHalt } = await import("../../src/services/accountSafety");

	const db = createClient({ url: targetDbUrl });
	try {
		resetExchangeClient();
		await initDatabase({ exitOnError: false });
		await (await import("../../src/quant/environment")).bindRuntimeOwner(db);

		const historyCount = async () => Number((await db.execute("SELECT COUNT(*) AS n FROM account_history")).rows[0].n);
		const stopLossRow = await db.execute({ sql: "SELECT value FROM system_config WHERE key = ?", args: ["account_stop_loss_usdt"] });
		const drawdownRow = await db.execute({ sql: "SELECT value FROM system_config WHERE key = ?", args: ["runtime:ACCOUNT_DRAWDOWN_FORCE_CLOSE_PERCENT"] });
		assert.equal(Number(stopLossRow.rows[0]?.value), 50, `${scenario}: stop loss must be 50`);
		assert.equal(Number(drawdownRow.rows[0]?.value), 20, `${scenario}: drawdown threshold must be 20%`);

		assert.equal(Number((await db.execute("SELECT COUNT(*) AS n FROM positions")).rows[0].n), 0);
		assert.equal(await getAccountHalt(db), null);
		let currentEquity = 600;
		let qty = 2;
		let orderId = 800;
		const closeOrders: Array<{ contract: string; reduceOnly?: boolean; size: number }> = [];

		// Register SOL long 2 as a real system-managed open position so coordinator reconciliation does not mark it observe-only
		await db.execute({
			sql: `INSERT INTO positions (
				position_uid, exchange, exchange_position_key, symbol, quantity,
				entry_price, current_price, liquidation_price, unrealized_pnl,
				leverage, side, entry_order_id, opened_at, source
			) VALUES (?, 'okx', 'okx:SOL:long', 'SOL', 2, 100, 101, 55, 2, 2, 'long', 'e2e-open-sol-1', ?, 'ai')`,
			args: [`e2e-sol-long-${scenario}`, new Date().toISOString()],
		});

		const client = createExchangeClient();
		Object.assign(client, {
			request: async (method: string, path: string) => {
				assert.equal(method, "GET");
				if (path !== "/api/v5/account/balance") return [];
				const avail = Math.max(0, Math.min(currentEquity, 200));
				return [{
					totalEq: String(currentEquity),
					details: [{
						ccy: "USDT",
						eq: String(currentEquity),
						eqUsd: String(currentEquity),
						cashBal: String(currentEquity),
						upl: "0",
						availBal: String(avail),
					}],
				}];
			},
			getPositions: async () =>
				qty > 0
					? [{ contract: "SOL_USDT", size: String(qty), positionSide: "long", entryPrice: "100", markPrice: "101", leverage: "2" }]
					: [],
			getContractInfo: async () => ({
				quantoMultiplier: 1,
				lotSize: 0.01,
				orderSizeMin: 0.01,
				orderSizeMax: 100,
				marketOrderSizeMax: 100,
				priceTick: 0.01,
			}),
			getFundingRate: async () => ({ fundingRate: "0" }),
			getFeeRates: async () => ({ maker: 0.0002, taker: 0.0005 }),
			getOpenOrders: async () => [],
			getOpenConditionalOrders: async () => [],
			findProtectiveStop: async () => null,
			findNativeTakeProfit: async () => null,
			placeOrder: async (order: any) => {
				await order.beforeSend?.();
				const sizeNum = Number(order.size);
				closeOrders.push({ contract: String(order.contract), reduceOnly: Boolean(order.reduceOnly), size: sizeNum });
				qty = Math.max(0, qty + sizeNum);
				return { id: String(++orderId), status: "open" };
			},
			getOrder: async (id: string) => ({
				id,
				contract: "SOL_USDT",
				status: "filled",
				size: "-2",
				left: "0",
				filled: 2,
				fill_price: 101,
			}),
		});

		const app = createApiRoutes();
		const loginRes = await app.request("/api/login", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ password: "offline-r8-e2e-password" }),
		});
		assert.equal(loginRes.status, 200);
		const { token } = (await loginRes.json()) as { token: string };
		const authHeaders = { Authorization: `Bearer ${token}` };

		const fetchApiAccount = async (refresh = true) => {
			const res = await app.request(refresh ? "/api/account?refresh=1" : "/api/account", { headers: authHeaders });
			assert.equal(res.status, 200);
			return (await res.json()) as Record<string, any>;
		};

		replay.start();
		try {
			if (scenario === "no-config" || scenario.startsWith("invalid-")) {
				// 1 & 2: Unconfigured or invalid INITIAL_BALANCE must NEVER seed a fake 1000 row,
				// must NOT report fake -40%/+500%, and must NOT trigger 20% drawdown liquidation on SOL long 2.
				currentEquity = 600;
				const beforeRecordApi = await fetchApiAccount(true);
				await replay.cycle(["account-safety"]);
				await replay.cycle(["account-safety"]);
				const halt = await getAccountHalt(db);
				const seededRows = await historyCount();
				const diag = `seededRows=${seededRows}, apiInitial=${beforeRecordApi.initialBalance}, apiReturn=${beforeRecordApi.returnPercent}, halt=${halt?.reason ?? "none"}, closeOrders=${JSON.stringify(closeOrders)}, remainingQty=${qty}`;
				assert.equal(closeOrders.length, 0, `${scenario}: must not false-liquidate SOL long 2 (${diag})`);
				assert.equal(qty, 2, `${scenario}: SOL long 2 position must remain open (${diag})`);
				assert.equal(halt, null, `${scenario}: must not latch account halt (${diag})`);
				assert.equal(seededRows, 0, `${scenario}: initDatabase must not seed fake 1000 account_history row (${diag})`);
				assert.equal(beforeRecordApi.assetSummary?.equity, 600, `${scenario}: API equity must be 600 (${diag})`);
				assert.equal(beforeRecordApi.initialBalance, null, `${scenario}: initialBalance must be null (${diag})`);
				assert.equal(beforeRecordApi.initialBalanceSource, "none", `${scenario}: initialBalanceSource must be none (${diag})`);
				assert.equal(beforeRecordApi.returnPercent, null, `${scenario}: returnPercent must be null (${diag})`);
				assert.equal(getLatestLiveAccountRisk()?.status, "verified", `${scenario}: risk status verified`);
				assert.equal(getLatestLiveAccountRisk()?.drawdownPercent, 0, `${scenario}: drawdown must be 0% without fake 1000 peak`);
			} else if (scenario === "explicit-600") {
				// 3: Explicit INITIAL_BALANCE=600 -> returnPercent=0, no false close at 600, real close at 479 (20.17% drawdown)
				currentEquity = 600;
				const apiAt600 = await fetchApiAccount(true);
				assert.equal(apiAt600.assetSummary?.equity, 600);
				assert.equal(apiAt600.initialBalance, 600);
				assert.equal(apiAt600.returnPercent, 0);

				await replay.cycle(["account-safety", "risk-coordinator"]);
				assert.equal(await getAccountHalt(db), null, "explicit-600: must not halt at 600");
				assert.equal(closeOrders.length, 0, "explicit-600: must not close at 600");
				assert.equal(qty, 2);

				// Real 20% drawdown breach (600 -> 479 = 20.17%) MUST still close SOL long 2
				currentEquity = 479;
				await replay.cycle(["account-safety"]);
				const halt = await getAccountHalt(db);
				assert.ok(halt, "explicit-600: real 20% drawdown at 479 must latch account halt");
				assert.deepEqual(
					closeOrders.map((o) => [o.contract, o.reduceOnly, o.size]),
					[["SOL_USDT", true, -2]],
					"explicit-600: real 20% drawdown must close SOL long 2",
				);
				assert.equal(qty, 0);
			} else if (scenario === "explicit-decimal-spaced") {
				// Trimmed positive decimal string must seed consistently in initDatabase and resolve identically in API
				assert.equal(await historyCount(), 1, "explicit-decimal-spaced: initDatabase must seed 1 row for ' 600.5 '");
				currentEquity = 600.5;
				const apiAtSeed = await fetchApiAccount(true);
				assert.equal(apiAtSeed.assetSummary?.equity, 600.5);
				assert.equal(apiAtSeed.initialBalance, 600.5);
				assert.equal(apiAtSeed.initialBalanceSource, "history");
				assert.equal(apiAtSeed.returnPercent, 0);
				await replay.cycle(["account-safety"]);
				assert.equal(await getAccountHalt(db), null);
				assert.equal(closeOrders.length, 0);
			} else if (scenario === "real-peak-1000") {
				// 4: Unconfigured INITIAL_BALANCE, real recorded peak 1000 -> drop to 600 (40% drawdown) MUST close SOL long 2
				assert.equal(await historyCount(), 0, "real-peak-1000: initDatabase must start without synthetic seed");

				currentEquity = 1000;
				await replay.cycle(["account-safety", "risk-coordinator"]);
				assert.equal(await historyCount(), 1, "real-peak-1000: real 1000 equity must be recorded");
				assert.equal(await getAccountHalt(db), null);
				assert.equal(closeOrders.length, 0);
				assert.equal(qty, 2);

				currentEquity = 600;
				const apiAt600 = await fetchApiAccount(true);
				assert.equal(apiAt600.initialBalance, 1000);
				assert.equal(apiAt600.initialBalanceSource, "history");
				assert.equal(apiAt600.returnPercent, -40);
				assert.equal(apiAt600.assetSummary?.drawdownPercent, 40);

				await replay.cycle(["account-safety"]);
				const halt = await getAccountHalt(db);
				assert.ok(halt, "real-peak-1000: real 40% drawdown from 1000 to 600 must latch halt");
				assert.deepEqual(
					closeOrders.map((o) => [o.contract, o.reduceOnly, o.size]),
					[["SOL_USDT", true, -2]],
					"real-peak-1000: real 40% drawdown must close SOL long 2",
				);
				assert.equal(qty, 0);
			} else if (scenario === "first-600-drawdown") {
				// 5a: Unconfigured INITIAL_BALANCE -> first real 600 -> mild drawdown 500 (16.67% < 20%) -> breach 479 (20.17% >= 20%)
				assert.equal(await historyCount(), 0, "first-600-drawdown: initDatabase must start without synthetic seed");

				currentEquity = 600;
				await replay.cycle(["account-safety", "risk-coordinator"]);
				assert.equal(await historyCount(), 1, "first-600-drawdown: first real 600 must be recorded");
				const api600 = await fetchApiAccount(true);
				assert.equal(api600.initialBalance, 600);
				assert.equal(api600.initialBalanceSource, "history");
				assert.equal(api600.returnPercent, 0);
				assert.equal(closeOrders.length, 0);
				assert.equal(qty, 2);

				// Mild drawdown 600 -> 500 (16.67% < 20% and > 50 hard stop): must NOT close
				currentEquity = 500;
				const api500 = await fetchApiAccount(true);
				assert.ok(Math.abs(api500.returnPercent - (-100 / 6)) < 1e-6, `expected -16.67% return, got ${api500.returnPercent}`);
				await replay.cycle(["account-safety"]);
				assert.equal(await getAccountHalt(db), null, "first-600-drawdown: 16.67% drawdown must not halt");
				assert.equal(closeOrders.length, 0, "first-600-drawdown: 16.67% drawdown must not close");
				assert.equal(qty, 2);

				// Breach 600 -> 479 (20.17% >= 20%): MUST close SOL long 2
				currentEquity = 479;
				await replay.cycle(["account-safety"]);
				const halt = await getAccountHalt(db);
				assert.ok(halt, "first-600-drawdown: 20.17% drawdown at 479 must latch halt");
				assert.deepEqual(
					closeOrders.map((o) => [o.contract, o.reduceOnly, o.size]),
					[["SOL_USDT", true, -2]],
					"first-600-drawdown: 20.17% drawdown must close SOL long 2",
				);
				assert.equal(qty, 0);
			} else if (scenario === "hard-stop-50") {
				// 5b: Real hard stop loss at 50 (peak 55 -> drop to 50 is only 9.09% < 20% drawdown, isolating pure hard-stop path)
				assert.equal(await historyCount(), 0, "hard-stop-50: initDatabase must start without synthetic seed");

				currentEquity = 55;
				await replay.cycle(["account-safety", "risk-coordinator"]);
				assert.equal(await getAccountHalt(db), null, "hard-stop-50: equity 55 > 50 must not halt");
				assert.equal(closeOrders.length, 0);
				assert.equal(qty, 2);

				currentEquity = 50;
				await replay.cycle(["account-safety"]);
				const halt = await getAccountHalt(db);
				assert.equal(halt?.reason, "account_equity_floor_reached", "hard-stop-50: equity <= 50 must trigger hard stop floor");
				assert.deepEqual(
					closeOrders.map((o) => [o.contract, o.reduceOnly, o.size]),
					[["SOL_USDT", true, -2]],
					"hard-stop-50: hard stop must close SOL long 2",
				);
				assert.equal(qty, 0);
			}
		} finally {
			replay.stop();
		}
		if (scenario.startsWith("invalid-")) {
			// Restore the empty account before the next initDatabase call. A
			// leftover seed, halt or position must fail, never be silently cleared.
			const removed = await db.execute({
				sql: "DELETE FROM positions WHERE position_uid = ?", args: [`e2e-sol-long-${scenario}`],
			});
			assert.equal(removed.rowsAffected, 1);
		}
		console.log(`PASS initDatabase E2E [${scenario}]`);
	} finally {
		db.close();
		if (preloadDbUrl && preloadDbUrl !== targetDbUrl && preloadDbUrl.startsWith("file:")) {
			try {
				rmSync(dirname(preloadDbUrl.slice("file:".length)), { recursive: true, force: true, maxRetries: 2 });
			} catch {}
		}
	}
}

async function main() {
	const arg = process.argv.find((item) => item.startsWith("--scenario="));
	if (arg) {
		const names = arg.slice("--scenario=".length).split(",");
		for (const name of names) {
			const item = SCENARIOS.find(s => s.name === name);
			assert.ok(item, "Unknown scenario");
			if (item.initialBalance === undefined) delete process.env.INITIAL_BALANCE;
			else process.env.INITIAL_BALANCE = item.initialBalance;
			await runScenario(item.name);
		}
		return;
	}

	const selfPath = fileURLToPath(import.meta.url);
	const tsxImport = import.meta.resolve("tsx");
	// Loading the full API graph dominates Windows startup. Share it only for
	// invalid inputs, which never record equity or execute orders. Keep every
	// history-changing case and the unset environment in its own process.
	const invalid = SCENARIOS.filter(item => item.name.startsWith("invalid-"));
	const groups = [
		...SCENARIOS.filter(item => !item.name.startsWith("invalid-")).map(item => [item]),
		invalid.slice(0, 5), invalid.slice(5),
	];
	for (const group of groups) {
		const item = group[0];
		const names = group.map(s => s.name).join(",");
		const tempDir = mkdtempSync(join(tmpdir(), `quant-r8-init-e2e-${item.name}-`));
		const dbUrl = `file:${join(tempDir, "test.db").replaceAll("\\", "/")}`;
		try {
			const childEnv = buildIsolatedChildEnv(tempDir, dbUrl, item.initialBalance);
			const result = spawnSync(
				process.execPath,
				["--import", tsxImport, selfPath, `--scenario=${names}`],
				{
					cwd: process.cwd(),
					env: childEnv,
					encoding: "utf8",
					windowsHide: true,
					timeout: 45_000,
				},
			);
			if (result.status !== 0) {
				const details = [result.stdout, result.stderr].filter(Boolean).join("\n").trim();
				throw new Error(`Scenario [${names}] failed (exit=${result.status}, signal=${result.signal}):\n${details}`);
			}
			const passed = result.stdout.split(/\r?\n/).filter(line => line.startsWith("PASS initDatabase E2E"));
			assert.deepEqual(passed, group.map(s => `PASS initDatabase E2E [${s.name}]`));
			for (const line of passed) console.log(line);
		} finally {
			try {
				rmSync(tempDir, { recursive: true, force: true, maxRetries: 3 });
			} catch {}
		}
	}
	console.log(`✅ initDatabaseEquityProtectionE2e: all ${SCENARIOS.length} E2E scenarios passed`);
}

main().then(
	() => process.exit(0),
	(error) => {
		console.error(error instanceof Error ? error.message : error);
		process.exit(1);
	},
);
