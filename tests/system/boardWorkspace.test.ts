import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { existsSync, mkdtempSync, readdirSync, rmdirSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient } from "@libsql/client";
import { Hono } from "hono";
import { registerBoardWorkspaceRoutes } from "../../src/api/boardWorkspace";
import { createBoardStorage } from "../../src/services/marketBoards/boardStorage";
import { registerImmutableManifest } from "../../src/services/marketBoards/researchRegistry";
import { ensureResearchRunStorage } from "../../src/services/marketBoards/researchRuns";

async function main(root: string) {
	const tradingDb = createClient({ url: `file:${join(root, "trading.db")}` });
	const boardDb = createBoardStorage(root);
	const app = new Hono();
	registerBoardWorkspaceRoutes(app, {
		tradingDb, boardDb,
		authorize: c => c.req.header("Authorization") ? undefined : c.json({ success: false }, 403),
		sessionOf: c => c.req.header("Authorization"),
	});
	try {
		const a = { Authorization: "test-a", "Content-Type": "application/json" };
		const b = { Authorization: "test-b", "Content-Type": "application/json" };
		for (const path of ["/api/market-boards/meta", "/api/board-research/manifests", "/api/arb-paper/runs", "/api/arb/status"]) {
			assert.equal((await app.request(path)).status, 403, path);
		}
		assert.equal(existsSync(join(root, "market-boards.db")), false, "idle and unauthenticated traffic cannot open storage");
		await tradingDb.execute("CREATE TABLE mock_trade (id INTEGER PRIMARY KEY)");
		const tx = await tradingDb.transaction("write");
		try {
			await tx.execute("INSERT INTO mock_trade VALUES (1)");
			const saved = await app.request("/api/market-boards/presets", { method: "POST", headers: a,
				body: JSON.stringify({ name: "sample", scope: "binance", board: "gainers" }) });
			assert.equal(saved.status, 200, "board writes succeed while trading holds a write lock");
			const meta = await (await app.request("/api/market-boards/meta", { headers: b })).json() as { sharedDashboardWorkspace: boolean; presets: { name: string }[] };
			assert.equal(meta.sharedDashboardWorkspace, true);
			assert.equal(meta.presets[0]?.name, "sample");
			const watch = await app.request("/api/market-boards/watchlist", { method: "POST", headers: a,
				body: JSON.stringify({ candidateKey: "single:binance:crypto_perp:SOL", symbol: "SOL", scope: "binance", board: "gainers" }) });
			assert.equal(watch.status, 200);
			assert.equal((await app.request("/api/board-research/manifests", { headers: b })).status, 200);
			await tx.commit();
		} finally {
			tx.close();
		}
		const tableNames = await tradingDb.execute("SELECT name FROM sqlite_master WHERE type='table'");
		assert.deepEqual(tableNames.rows.map(r => r.name), ["mock_trade"]);
		const watches = await boardDb.execute("SELECT principal_key FROM board_research_watchlist");
		assert.equal(watches.rows[0]?.principal_key, "dashboard-admin");
		await ensureResearchRunStorage(boardDb);
		const start = Date.now();
		let ticked = false;
		const tick = new Promise<void>(resolve => setImmediate(() => { ticked = true; resolve(); }));
		await Promise.all(Array.from({ length: 32 }, () => boardDb.execute("SELECT count(*) FROM board_research_manifests")));
		assert.ok(ticked, "synchronous local SQLite calls must not drain a whole request batch on the trading thread");
		await tick;
		const save = (principalKey: string, n: number) => registerImmutableManifest(boardDb, {
			principalKey, environment: "test", scope: "binance", board: "gainers", viewMode: "raw",
			assetClass: "crypto_perp", mode: "rank", ruleVersion: "test", selectedAt: start, dataAvailableAt: start,
			comparisonGroup: { rawTopSymbols: [], curatedTopSymbols: [] },
			candidates: [{ candidateKey: "test", selectionId: null, symbol: "SOL", scope: "binance", board: "gainers",
				assetClass: "crypto_perp", observedAt: start, price: 42 }],
		}, start + n);
		// A constraint failure in a queued group must not lose a neighbour, or
		// let a later insert become visible before a read that preceded it.
		const insert = (id: string) => boardDb.execute({
			sql: `INSERT INTO board_research_manifests (
				manifest_id, principal_key, environment, scope, board, view_mode, mode, asset_class,
				rule_version, algorithm_version, selected_at, data_available_at, first_tradable_at, payload_json, created_at
			) VALUES (?, 'burst', 'test', 'binance', 'gainers', 'raw', 'rank', 'crypto_perp', 'v1', 'v1', 1, 1, 1, '{}', 'fixture')`,
			args: [id],
		}).then(result => result.rowsAffected);
		const count = async () => (await boardDb.execute(
			"SELECT count(*) AS n FROM board_research_manifests WHERE principal_key='burst'",
		)).rows[0].n;
		// A BUSY statement may leave the native connection in a transaction even
		// after it reports a successful next write. Verify durability independently.
		const external = createClient({ url: `file:${join(root, "market-boards.db")}` });
		try {
			for (const size of [1, 5]) {
				const lock = await external.transaction("write");
				try {
					await Promise.all(Array.from({ length: size }, (_, i) =>
						assert.rejects(insert(`locked-${size}-${i}`), /榜单独立存储暂不可用/)));
					await lock.rollback();
				} finally {
					lock.close();
				}
				const id = `after-lock-${size}`;
				assert.equal(await insert(id), 1);
				const visible = await external.execute(
					"SELECT manifest_id FROM board_research_manifests WHERE principal_key='burst'",
				);
				assert.deepEqual(visible.rows.map(row => row.manifest_id), [id]);
				await boardDb.execute("DELETE FROM board_research_manifests WHERE principal_key='burst'");
			}
		} finally {
			external.close();
		}
		assert.deepEqual(await Promise.all([
			insert("head"), insert("left"), assert.rejects(insert("left"), /榜单独立存储暂不可用/),
			insert("right"), count(), insert("last"), count(),
		]), [1, 1, undefined, 1, 3, 1, 4]);
		await boardDb.execute("DELETE FROM board_research_manifests WHERE principal_key='burst'");
		const keep = await save("dashboard-admin", 0);
		await boardDb.execute({
			sql: "INSERT INTO board_research_runs(run_id,principal_key,manifest_id,research_run_type,environment,status,created_at,params_json) VALUES ('sample','dashboard-admin',?,'forward_eval','test','completed','2026-01-01','{}')",
			args: [keep.manifestId],
		});
		await save("other", 0);
		for (let n = 1; n <= 205; n++) await save("dashboard-admin", n);
		const stored = await boardDb.execute("SELECT manifest_id,principal_key FROM board_research_manifests");
		assert.equal(stored.rows.length, 202, "retain 200 per owner + linked manifests");
		assert.ok(stored.rows.some(r => r.manifest_id === keep.manifestId));
		const crossSession = await app.request(`/api/board-research/manifests/${keep.manifestId}`, { headers: b });
		assert.equal(crossSession.status, 200, "password and linked logins use a shared dashboard workspace");
		await Promise.all(Array.from({ length: 50 }, (_, i) => Promise.all([
			tradingDb.execute({ sql: "INSERT INTO mock_trade VALUES (?)", args: [i + 2] }), save("dashboard-admin", i + 300),
		])));
		assert.equal((await tradingDb.execute("SELECT count(*) AS n FROM mock_trade")).rows[0].n, 51);
		if (Number(process.versions.node.split(".")[0]) >= 23) {
			const { importBoardWorkspace } = await import("../../scripts/import-board-workspace.ts");
			const backup = join(root, "trading.db");
			const output = join(root, "imported.db");
			await tradingDb.execute("CREATE TABLE system_config (key text, value text, updated_at text)");
			await tradingDb.execute("INSERT INTO system_config VALUES ('trading_setting','must_not_copy','now'),('market_boards:presets','[]','now')");
			await tradingDb.execute("CREATE TABLE market_board_ai_reports(id text, created_at text, scope text, mode text, symbols_json text, headline text, model text, llm_status text, report_json text)");
			for (const [id, principalKey] of [["legacy", undefined], ["admin", "dashboard-admin"], ["private", "other"]] as const) {
				await tradingDb.execute({
					sql: "INSERT INTO market_board_ai_reports VALUES (?, 'now', 'binance', 'rank', '[]', 'hello', null, 'ok', ?)",
					args: [id, JSON.stringify({ id, principalKey })],
				});
			}
			assert.equal((await importBoardWorkspace(backup, output)).skippedReports, 1);
			await assert.rejects(() => importBoardWorkspace(backup, output), /already exists/);
			const restored = createClient({ url: `file:${output}` });
			try {
				assert.equal((await restored.execute("SELECT count(*) n FROM system_config")).rows[0].n, 1);
				assert.equal((await restored.execute("SELECT count(*) n FROM sqlite_master WHERE name='mock_trade'")).rows[0].n, 0);
				assert.equal((await restored.execute("SELECT count(*) n FROM market_board_ai_reports WHERE principal_key='dashboard-admin'")).rows[0].n, 2);
				assert.equal((await tradingDb.execute("SELECT count(*) n FROM market_board_ai_reports")).rows[0].n, 3);
			} finally {
				restored.close();
			}
		}
		console.log("PASS boardWorkspace.test.ts");
	} finally {
		boardDb.close();
		tradingDb.close();
	}
}

// Native SQLite may retain handles on Windows until process exit.
if (process.argv[2] === "--workspace-child") {
	await main(process.argv[3]);
} else {
	const root = mkdtempSync(join(tmpdir(), "board-workspace-"));
	try {
		const child = spawnSync(process.execPath, [...process.execArgv, fileURLToPath(import.meta.url), "--workspace-child", root],
			{ windowsHide: true, stdio: "inherit", timeout: 30_000 });
		assert.equal(child.status, 0, child.error?.message);
	} finally {
		for (const file of readdirSync(root)) {
			assert.match(file, /^(market-boards|trading|imported)\.db(-journal|-wal|-shm)?$/);
			unlinkSync(join(root, file));
		}
		rmdirSync(root);
	}
}
