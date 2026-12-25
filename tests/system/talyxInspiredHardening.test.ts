import "./helpers/offlineTrading.mjs";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient } from "../../src/database/runtimeClient";
import { ensureDatabaseWal } from "../../src/database/wal";
import { CREATE_TABLES_SQL } from "../../src/database/schema";
import { quantDb } from "../../src/quant/storage";
import type { OhlcvBar } from "../../src/backtesting/quantLabBacktester";
import {
	computeProbabilisticSharpeRatio,
	runQuantLabCostSensitivity,
	runQuantLabLookaheadCheck,
	runUsEquityCostSensitivity,
	runUsEquityLookaheadCheck,
} from "../../src/backtesting/backtestVerification";
import {
	RestRateLimitFuseError,
	RestRateLimitFuseStore,
	listPersistedRateLimitFuses,
} from "../../src/services/restRateLimitFuse";
import { ExchangeRateLimiter } from "../../src/services/exchangeRateLimiter";
import {
	EXPERIENCE_STANDING_HARD_CAP,
	appendExperienceLedger,
	approveExperienceLesson,
	consolidateExperienceLessons,
	distillExperienceCandidatesFromLedger,
	formatStandingExperiencePrompt,
	getStandingExperienceLessons,
	recordExperienceLessonObservation,
	rollbackExperienceLessons,
} from "../../src/portfolio/experienceProtocol";
import { writeTightenedSoftStopNote } from "../../src/quant/softStop";
import {
	ReadOnlyInspectMcpServer,
	redactSensitiveFields,
} from "../../src/mcp/readOnlyInspectMcpServer";
import { createDecisionDispatchRoutes } from "../../src/api/decisionDispatchRoutes";
import { quantEnvironment } from "../../src/quant/environment";

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

// =========================================================================
// 1. 回测防前视截断检验 + 成本敏感度矩阵 + PSR/DSR
// =========================================================================
{
	const strong = computeProbabilisticSharpeRatio([0.04, 0.03, 0.05, 0.02, 0.06, 0.03, 0.04, 0.05, 0.03, 0.04], {
		effectiveTrials: 1,
	});
	assert.ok(strong.psr > 0.95, `高夏普稳定收益序列 PSR 应 > 0.95，实际=${strong.psr}`);
	const deflated = computeProbabilisticSharpeRatio([0.04, 0.03, 0.05, 0.02, 0.06, 0.03, 0.04, 0.05, 0.03, 0.04], {
		effectiveTrials: 50,
	});
	assert.ok(deflated.dsr <= strong.psr, "多参数试验消偏 DSR 不应高于单试验 PSR");

	const weak = computeProbabilisticSharpeRatio([-0.03, -0.02, -0.04, -0.01, -0.05, -0.02]);
	assert.ok(weak.psr < 0.1, `稳定亏损序列 PSR 应 < 0.1，实际=${weak.psr}`);

	// 构造确定性 4H 上升趋势 + 回踩触发 + 达标止盈的合成样本
	const startMs = Date.UTC(2026, 0, 1, 0);
	const warmupHours = 62 * 24;
	const testHours = 12 * 24;
	const totalHours = warmupHours + testHours;
	const btc: OhlcvBar[] = [];
	const eth: OhlcvBar[] = [];
	const base = 1000 + warmupHours * 0.8;
	for (let i = 0; i < totalHours; i++) {
		const t = startMs + i * HOUR_MS;
		const btcP = 50000 + i * 25;
		btc.push({ t, o: btcP - 20, h: btcP + 60, l: btcP - 60, c: btcP, v: 1000 });

		const rel = i - warmupHours;
		let o = 1000 + i * 0.8;
		let h = o + 3;
		let l = o - 3;
		let c = o + 0.6;
		if (rel >= 0 && rel < 4) {
			o = base;
			h = base + 4;
			l = base - 2;
			c = base + 2;
		} else if (rel >= 4 && rel < 8) {
			o = base;
			h = base + 2;
			l = base - 40;
			c = base - 20;
		} else if (rel >= 8 && rel < 60) {
			const step = rel - 7;
			o = base - 20 + step * 6;
			h = o + 10;
			l = o - 2;
			c = o + 6;
		} else if (rel >= 60) {
			const top = base + 300;
			o = top + (rel - 60) * 0.5;
			h = o + 3;
			l = o - 3;
			c = o + 0.3;
		}
		eth.push({ t, o, h, l, c, v: 500 });
	}

	const windowStartMs = startMs + warmupHours * HOUR_MS;
	const windowEndMs = startMs + (totalHours - 1) * HOUR_MS;
	const barsBySymbol = new Map<string, OhlcvBar[]>([
		["BTC", btc],
		["ETH", eth],
	]);
	const cfg4h = {
		strategy: "midterm_4h_ema20_gtx" as const,
		symbols: ["ETH"],
		days: 60,
		folds: 2,
		initialEquity: 1000,
		riskPercent: 1.0,
		maxConcurrent: 1,
		minAdx: 15,
		minEr: 0.1,
		slAtrMult: 2.5,
		tpRMultiple: 4.0,
		applyRealFunding: false,
	};

	const lookahead4h = runQuantLabLookaheadCheck({
		config: cfg4h,
		barsBySymbol,
		windowStartMs,
		windowEndMs,
		cutFraction: 0.6,
	});
	assert.equal(lookahead4h.status, "clean", `4H 回测截断一致性必须 clean: ${JSON.stringify(lookahead4h.mismatches)}`);
	assert.equal(lookahead4h.mismatches.length, 0);
	assert.ok(lookahead4h.fullTradesBeforeCut >= 1, "截断点前应包含至少 1 笔完整成交以验证非空一致性");

	const stress4h = runQuantLabCostSensitivity({
		config: cfg4h,
		barsBySymbol,
		windowStartMs,
		windowEndMs,
		multipliers: [1.0, 1.5, 2.0],
	});
	assert.equal(stress4h.points.length, 3);
	assert.ok(
		stress4h.points[0].netPnlUsdt >= stress4h.points[1].netPnlUsdt &&
			stress4h.points[1].netPnlUsdt >= stress4h.points[2].netPnlUsdt,
		"成本乘数升高时净收益必须单调递减或持平",
	);
	assert.equal(stress4h.survivesStress15x, true);
	assert.equal(stress4h.survivesStress20x, true);

	// 美股永续回测截断一致性与成本敏感度校验
	await quantDb.executeMultiple(CREATE_TABLES_SQL);
	const eqStart = Date.parse("2026-10-05T00:00:00Z");
	const makeEqSeries = (isBtc: boolean) =>
		Array.from({ length: 320 }, (_, i) => {
			const common = 0.0005 * i + 0.01 * Math.sin(i / 10);
			const residual = i === 180 ? 0.021 : 0.01 * Math.sin(i);
			const c = (isBtc ? 60000 : 100) * Math.exp(common + (isBtc ? 0 : residual));
			return { t: eqStart + i * HOUR_MS, o: c, h: c + 0.1, l: c - 0.1, c, v: 1000 };
		});
	const eqStock = makeEqSeries(false);
	const eqBtc = makeEqSeries(true);
	const eqInput = {
		symbols: ["COINUSDT"],
		days: 14,
		budgetUsdt: 500,
		executionStyle: "market" as const,
		enabledStrategies: ["crypto_proxy_zscore" as const],
		weekendGuardMode: "allow" as const,
		client: {
			getFuturesCandles: async (symbol: string, interval: string) =>
				interval !== "1h" ? [] : symbol === "BTC_USDT" ? eqBtc : eqStock,
		},
	};
	const eqLookahead = await runUsEquityLookaheadCheck({ backtestInput: eqInput, cutFraction: 0.7 });
	assert.equal(eqLookahead.status, "clean", `美股回测截断一致性必须 clean: ${JSON.stringify(eqLookahead.mismatches)}`);
	const eqStress = await runUsEquityCostSensitivity({ backtestInput: eqInput, multipliers: [1.0, 2.0] });
	assert.equal(eqStress.points.length, 2);
	assert.ok(eqStress.points[0].trades >= 1);
}

// =========================================================================
// 2. 三所持久化跨进程 REST 429/418 限频熔断器
// =========================================================================
const tmpDir = mkdtempSync(join(tmpdir(), "talyx-hardening-"));
const dbUrl = `file:${join(tmpDir, "hardening.db").replaceAll("\\", "/")}`;
const prevFailFast = process.env.REST_RATE_LIMIT_FUSE_FAIL_FAST;
try {
	await ensureDatabaseWal(dbUrl);
	const db = createClient({ url: dbUrl });
	try {
		await db.executeMultiple(CREATE_TABLES_SQL);

		// 进程 1：触发 Binance(418) / OKX(429) / Gate(429) 熔断并落盘
		const store1 = new RestRateLimitFuseStore();
		store1.bindDatabase(db);
		const limiter1 = new ExchangeRateLimiter(store1);
		limiter1.noteRateLimit("binance", "candles", new Error("HTTP 418 IP banned"));
		limiter1.noteRateLimit("okx", "orderbook", new Error("HTTP 429"));
		limiter1.noteRateLimit("gate", "funding", new Error("HTTP 429"));
		await store1.flush();

		// 同一冷却窗口内重复触发不应再次宣布
		const dup = store1.openFuseSync({
			exchange: "okx",
			endpointGroup: "orderbook",
			retryAt: Date.now() + 20_000,
			reason: "HTTP 429 repeat",
		});
		assert.equal(dup.announcedFirst, false, "活跃冷却期内重复触发不得重复宣布");

		// 进程 2（全新内存实例，模拟进程重启/子进程）：从 SQLite 恢复熔断状态
		const store2 = new RestRateLimitFuseStore();
		const limiter2 = new ExchangeRateLimiter(store2);
		const restored = await limiter2.hydratePersistedFuses(db);
		assert.ok(restored >= 3, `重启后应至少恢复 3 条活跃熔断记录，实际=${restored}`);
		assert.equal(limiter2.isCoolingDown("binance", "candles"), true);
		assert.equal(limiter2.isCoolingDown("binance", "ticker"), true, "Binance 公共冷却应覆盖同所其他行情组");
		assert.equal(limiter2.isCoolingDown("okx", "orderbook"), true);
		assert.equal(limiter2.isCoolingDown("gate", "funding"), true);

		// 开启 fail-fast 模式：本地立即拒发且声明 execution=not_started, effects=none
		process.env.REST_RATE_LIMIT_FUSE_FAIL_FAST = "true";
		let caught: unknown = null;
		try {
			await limiter2.acquire("binance", "candles", 1);
		} catch (e) {
			caught = e;
		}
		assert.ok(caught instanceof RestRateLimitFuseError, "fail-fast 模式下必须抛出 RestRateLimitFuseError");
		assert.equal(caught.execution, "not_started");
		assert.equal(caught.effects, "none");
		assert.equal(caught.exchange, "binance");
		process.env.REST_RATE_LIMIT_FUSE_FAIL_FAST = "false";

		const persisted = await listPersistedRateLimitFuses(db, { activeOnly: true });
		assert.ok(persisted.some((f) => f.exchange === "binance" && f.endpointGroup === "candles"));
		assert.ok(persisted.some((f) => f.exchange === "okx" && f.endpointGroup === "orderbook"));
		assert.ok(persisted.some((f) => f.exchange === "gate" && f.endpointGroup === "funding"));

		// =========================================================================
		// 3. AI Portfolio 经验自进化协议（不可变账本 + 3次/2任务晋升 + 12条上限 + 备份回滚）
		// =========================================================================
		const env = "binance:testnet";
		const t0 = Date.now();
		const led1 = await appendExperienceLedger(db, {
			environment: env,
			taskId: "cycle-101",
			symbol: "ETH",
			strategy: "portfolio_ai",
			action: "select_ioc",
			hypothesis: "突破追多",
			outcome: "点差扩大滑点打损",
			deltaR: -0.45,
			runRef: "c-101",
			now: t0,
		});
		assert.ok(led1.id.startsWith("exp_led_"));

		// 仅在单一任务内复现 3 次不得晋升（不满足 distinctTasks >= 2）
		for (let i = 0; i < 3; i++) {
			const r = await recordExperienceLessonObservation(db, {
				environment: env,
				title: "高点差禁追市价",
				ruleText: "点差 > 8bps 时优先 GTX 挂单而非 IOC 追单",
				applicability: "crypto_breakout",
				taskId: "single-task-only",
				ledgerId: `${led1.id}_${i}`,
				mode: "auto",
				now: t0 + i * 1000,
			});
			assert.equal(r.promoted, false, "单任务内复现 3 次不满足跨任务门槛，严禁晋升");
			assert.equal(r.lesson.status, "candidate");
		}

		// 在第 2 个独立任务复现后（ask 模式 -> pending_approval -> 显式审批晋升）
		const askRes = await recordExperienceLessonObservation(db, {
			environment: env,
			title: "高点差禁追市价",
			ruleText: "点差 > 8bps 时优先 GTX 挂单而非 IOC 追单",
			applicability: "crypto_breakout",
			taskId: "cycle-102",
			ledgerId: `${led1.id}_cross`,
			mode: "ask",
			now: t0 + 5000,
		});
		assert.equal(askRes.promoted, false);
		assert.equal(askRes.proposedForApproval, true);
		assert.equal(askRes.lesson.status, "pending_approval");
		const approved = await approveExperienceLesson(db, askRes.lesson.id, t0 + 6000);
		assert.equal(approved.status, "standing");

		// 验证 12 条常驻硬上限：再自动晋升 11 条（共 12 条），第 13 条必须触发 capReached=true 且不可超限
		for (let k = 2; k <= EXPERIENCE_STANDING_HARD_CAP; k++) {
			for (const task of [`t-${k}-a`, `t-${k}-a`, `t-${k}-b`]) {
				await recordExperienceLessonObservation(db, {
					environment: env,
					title: `经验规则_${k}`,
					ruleText: `规则正文_${k}`,
					applicability: "general",
					taskId: task,
					mode: "auto",
					now: t0 + k * 10_000,
				});
			}
		}
		const standing12 = await getStandingExperienceLessons(db, env, t0 + 200_000);
		assert.equal(standing12.length, EXPERIENCE_STANDING_HARD_CAP, "常驻经验应恰好达到 12 条");
		assert.ok(formatStandingExperiencePrompt(standing12)?.includes("上限 12 条"));

		let thirteenthId = "";
		for (const task of ["t-13-a", "t-13-a", "t-13-b"]) {
			const r13 = await recordExperienceLessonObservation(db, {
				environment: env,
				title: "第13条规则",
				ruleText: "超出硬上限测试",
				applicability: "general",
				taskId: task,
				mode: "auto",
				now: t0 + 210_000,
			});
			thirteenthId = r13.lesson.id;
			if (task === "t-13-b") {
				assert.equal(r13.promoted, false, "达到 12 条硬上限后严禁自动晋升第 13 条");
				assert.equal(r13.capReached, true);
				assert.equal(r13.lesson.status, "pending_approval");
			}
		}
		await assert.rejects(approveExperienceLesson(db, thirteenthId), /硬上限 12 条/);

		// 插入一条 90 天前的过期候选，验证 consolidate 备份+归档 与 rollback 原子还原
		const staleObs = await recordExperienceLessonObservation(db, {
			environment: env,
			title: "陈旧单次观察",
			ruleText: "临时波动观察",
			applicability: "legacy",
			taskId: "old-task",
			mode: "ask",
			now: t0 - 90 * DAY_MS,
		});
		const cons = await consolidateExperienceLessons(db, {
			environment: env,
			staleDays: 60,
			now: t0 + 220_000,
		});
		assert.ok(cons.backupId.startsWith("exp_bak_"));
		assert.equal(cons.archivedCount, 1);
		assert.equal(cons.standingCount, EXPERIENCE_STANDING_HARD_CAP);

		const afterCons = (
			await db.execute({
				sql: "SELECT status FROM ai_portfolio_experience_lessons WHERE id=?",
				args: [staleObs.lesson.id],
			})
		).rows[0] as Record<string, unknown>;
		assert.equal(afterCons.status, "archived");

		const rolled = await rollbackExperienceLessons(db, cons.backupId);
		assert.ok(rolled.restoredLessons >= 14);
		const afterRollback = (
			await db.execute({
				sql: "SELECT status FROM ai_portfolio_experience_lessons WHERE id=?",
				args: [staleObs.lesson.id],
			})
		).rows[0] as Record<string, unknown>;
		assert.equal(afterRollback.status, "candidate", "回滚后过期候选状态必须恢复为整理前的 candidate");
		// 不可变账本保持完好
		const ledgerCount = Number(
			((await db.execute("SELECT COUNT(*) AS n FROM ai_portfolio_experience_ledger")).rows[0] as Record<string, unknown>)
				.n,
		);
		assert.equal(ledgerCount, 1);

		// =========================================================================
		// 4. 只读巡检 MCP 服务（副作用标签、全只读工具、脱敏、20KB 拒绝静默截断）
		// =========================================================================
		// 准备测试数据
		await db.execute({
			sql: "INSERT OR REPLACE INTO system_config(key, value, updated_at) VALUES(?, ?, ?)",
			args: ["runtime:OPERATION_SAFETY_MODE", "normal", new Date(t0).toISOString()],
		});
		const softNote = writeTightenedSoftStopNote(null, "long", 2180, "tp1_breakeven");
		await db.execute({
			sql: `INSERT INTO positions(position_uid, exchange, symbol, quantity, entry_price, current_price, liquidation_price, unrealized_pnl, leverage, side, stop_loss, profit_target, entry_order_id, opened_at, source, intent_note)
			      VALUES('uid-mcp-1', 'binance', 'ETH', 0.5, 2100, 2250, 1500, 75, 3, 'long', 2020, 2400, 'ord-1', ?, 'midterm_4h', ?)`,
			args: [new Date(t0).toISOString(), softNote],
		});
		for (let i = 0; i < 6; i++) {
			await db.execute({
				sql: `INSERT INTO trades(order_id, symbol, side, type, quantity, price, leverage, pnl, fee, timestamp, status, order_source, opened_strategy)
				      VALUES(?, 'ETH', 'long', 'close', 0.2, 2200, 3, ?, 0.4, ?, 'filled', 'midterm_4h', 'midterm_4h_ema20_gtx')`,
				args: [`ord-close-${i}`, 10 + i, new Date(t0 + i * 1000).toISOString()],
			});
		}

		// 脱敏工具校验
		const redacted = redactSensitiveFields({ apiKey: "secret-123", nested: { password: "p", ok: 1 } }) as any;
		assert.equal(redacted.apiKey, "[REDACTED]");
		assert.equal(redacted.nested.password, "[REDACTED]");
		assert.equal(redacted.nested.ok, 1);

		const mcp = new ReadOnlyInspectMcpServer({ db });
		const initRes = (await mcp.handleMessage({ jsonrpc: "2.0", id: 1, method: "initialize" })) as any;
		assert.equal(initRes.result.serverInfo.name, "quant-ai-readonly-inspect");

		const listRes = (await mcp.handleMessage({ jsonrpc: "2.0", id: 2, method: "tools/list" })) as any;
		assert.equal(listRes.result.tools.length, 6);
		for (const tool of listRes.result.tools) {
			assert.equal(tool.annotations.readOnlyHint, true, `${tool.name} 必须声明 readOnlyHint=true`);
			assert.equal(tool.annotations.destructiveHint, false);
			assert.deepEqual(tool._meta.sideEffects, ["read"]);
		}

		const healthRes = (await mcp.handleMessage({
			jsonrpc: "2.0",
			id: 3,
			method: "tools/call",
			params: { name: "quant_inspect_system_health", arguments: {} },
		})) as any;
		assert.equal(healthRes.result.isError, false);
		const healthBody = JSON.parse(healthRes.result.content[0].text);
		assert.equal(healthBody.config["runtime:OPERATION_SAFETY_MODE"], "normal");
		assert.equal(String(healthBody.sqlite.journal_mode).toLowerCase(), "wal");
		assert.equal(Number(healthBody.sqlite.auto_vacuum), 2);

		const posRes = (await mcp.handleMessage({
			jsonrpc: "2.0",
			id: 4,
			method: "tools/call",
			params: { name: "quant_inspect_positions", arguments: { limit: 10 } },
		})) as any;
		const posBody = JSON.parse(posRes.result.content[0].text);
		assert.equal(posBody.cryptoPositionCount, 1);
		assert.equal(posBody.cryptoPositions[0].nativeStopLoss, 2020);
		assert.equal(posBody.cryptoPositions[0].softStopLoss, 2180);
		assert.equal(posBody.cryptoPositions[0].effectiveStopLoss, 2180);

		const tradesRes = (await mcp.handleMessage({
			jsonrpc: "2.0",
			id: 5,
			method: "tools/call",
			params: { name: "quant_inspect_trades", arguments: { symbol: "ETH", limit: 2, offset: 1 } },
		})) as any;
		const tradesBody = JSON.parse(tradesRes.result.content[0].text);
		assert.equal(tradesBody.total, 6);
		assert.equal(tradesBody.trades.length, 2);
		assert.equal(tradesBody.trades[0].order_source, "midterm_4h");

		const auditRes = (await mcp.handleMessage({
			jsonrpc: "2.0",
			id: 6,
			method: "tools/call",
			params: { name: "quant_inspect_portfolio_audit", arguments: { environment: env, limit: 5 } },
		})) as any;
		const auditBody = JSON.parse(auditRes.result.content[0].text);
		assert.equal(auditBody.standingLessonsCount, EXPERIENCE_STANDING_HARD_CAP);

		const fusesRes = (await mcp.handleMessage({
			jsonrpc: "2.0",
			id: 7,
			method: "tools/call",
			params: { name: "quant_inspect_rate_limit_fuses", arguments: { activeOnly: true } },
		})) as any;
		const fusesBody = JSON.parse(fusesRes.result.content[0].text);
		assert.ok(fusesBody.activeCount >= 3);

		// 验证 20KB（此处用 512 字符上限实例测试）超限返回结构化 too_large，严禁静默截断
		const smallCapMcp = new ReadOnlyInspectMcpServer({ db, maxChars: 512 });
		const bigRes = (await smallCapMcp.handleMessage({
			jsonrpc: "2.0",
			id: 8,
			method: "tools/call",
			params: { name: "quant_inspect_trades", arguments: { limit: 20 } },
		})) as any;
		assert.equal(bigRes.result.isError, true);
		const bigErr = JSON.parse(bigRes.result.content[0].text);
		assert.equal(bigErr.code, "too_large");
		assert.equal(bigErr.execution, "completed");
		assert.equal(bigErr.effects, "none");
		assert.ok(bigErr.actualChars > 512);

		// =========================================================================
		// 5. 经验自进化管理 HTTP API（GET / PUT mode / approve / archive / consolidate / rollback）
		// =========================================================================
		const dispatchApp = createDecisionDispatchRoutes(() => undefined, db as any);
		const apiEnv = quantEnvironment().id;

		// 初始读取
		const rInit = await dispatchApp.request("http://local/portfolio/experience");
		assert.equal(rInit.status, 200);
		const jInit = (await rInit.json()) as any;
		assert.equal(jInit.success, true);
		assert.equal(jInit.hardCap, EXPERIENCE_STANDING_HARD_CAP);

		// 切换模式 -> ask，校验非法模式返回 400
		const rBadMode = await dispatchApp.request("http://local/portfolio/experience/mode", {
			method: "PUT",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ mode: "invalid" }),
		});
		assert.equal(rBadMode.status, 400);

		const rAskMode = await dispatchApp.request("http://local/portfolio/experience/mode", {
			method: "PUT",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ mode: "ask" }),
		});
		assert.equal(rAskMode.status, 200);
		const jAskMode = (await rAskMode.json()) as any;
		assert.equal(jAskMode.mode, "ask");

		// 构造 1 条待审批教训并用 HTTP 接口审批 -> 整理备份 -> 归档 -> 回滚
		let pendingId = "";
		for (const tk of ["api-t1", "api-t1", "api-t2"]) {
			const obs = await recordExperienceLessonObservation(db, {
				environment: apiEnv,
				title: "API 验收教训",
				ruleText: "高波动缩半仓位",
				applicability: "api_test",
				taskId: tk,
				mode: "ask",
			});
			pendingId = obs.lesson.id;
		}
		const rApprove = await dispatchApp.request(`http://local/portfolio/experience/lessons/${pendingId}/approve`, {
			method: "POST",
		});
		assert.equal(rApprove.status, 200);
		const jApprove = (await rApprove.json()) as any;
		assert.ok(jApprove.standing.some((s: any) => s.id === pendingId), "HTTP approve 应将教训晋升为 standing");

		const rCons = await dispatchApp.request("http://local/portfolio/experience/consolidate", {
			method: "POST",
		});
		assert.equal(rCons.status, 200);
		const jCons = (await rCons.json()) as any;
		assert.ok(jCons.consolidate?.backupId, "consolidate 必须返回 backupId");

		const rArchive = await dispatchApp.request(`http://local/portfolio/experience/lessons/${pendingId}/archive`, {
			method: "POST",
		});
		assert.equal(rArchive.status, 200);
		const jArchive = (await rArchive.json()) as any;
		assert.ok(!jArchive.standing.some((s: any) => s.id === pendingId), "archive 后应移出 standing");

		const rRollback = await dispatchApp.request("http://local/portfolio/experience/rollback", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ backupId: jCons.consolidate.backupId }),
		});
		assert.equal(rRollback.status, 200);
		const jRollback = (await rRollback.json()) as any;
		assert.ok(jRollback.standing.some((s: any) => s.id === pendingId), "rollback 后必须恢复被归档的 standing 教训");

		// 确定性聚类提炼 + ledgerId 幂等防重复计数 + HTTP /distill 验证
		const distillNow = Date.now();
		for (const [idx, taskId] of ["dist-task-1", "dist-task-2", "dist-task-3"].entries()) {
			await appendExperienceLedger(db, {
				environment: apiEnv,
				taskId,
				symbol: "SOL",
				strategy: "portfolio_ai",
				action: "select_ioc",
				hypothesis: "高点差追多测试",
				outcome: "滑点触发止损",
				deltaR: -0.42,
				runRef: `dist-run-${idx}`,
				now: distillNow - (3 - idx) * 60_000,
			});
		}
		const d1 = await distillExperienceCandidatesFromLedger(db, {
			environment: apiEnv,
			windowDays: 30,
			mode: "ask",
			now: distillNow,
		});
		assert.ok(d1.scannedLedgerCount >= 3, "确定性聚类应扫描到 >=3 条账本记录");
		assert.ok(d1.clustersMatched >= 2, `应命中 IOC 执行路径与 SOL×select_ioc 聚类，实际=${d1.clustersMatched}`);
		assert.ok(d1.observationsAdded >= 6, `首次提炼应新增观测，实际=${d1.observationsAdded}`);
		assert.ok(d1.pendingApprovalCount >= 2, `ask 模式下达到 3次/2任务 的聚类应转入 pending_approval，实际=${d1.pendingApprovalCount}`);

		// 幂等校验：相同账本再次聚类提炼，绝不可重复计数
		const d2 = await distillExperienceCandidatesFromLedger(db, {
			environment: apiEnv,
			windowDays: 30,
			mode: "ask",
			now: distillNow + 1000,
		});
		assert.equal(d2.observationsAdded, 0, "重复聚类同一事实账本必须 100% 幂等，严禁重复计数");

		// HTTP POST /portfolio/experience/distill 接口验收
		const rDistill = await dispatchApp.request("http://local/portfolio/experience/distill", {
			method: "POST",
		});
		assert.equal(rDistill.status, 200);
		const jDistill = (await rDistill.json()) as any;
		assert.equal(jDistill.success, true);
		assert.equal(jDistill.distill.observationsAdded, 0);
		assert.ok(jDistill.pendingApproval.length >= 2, "HTTP /distill 返回应包含待审批聚类教训");

		// 恢复默认 off 模式
		await dispatchApp.request("http://local/portfolio/experience/mode", {
			method: "PUT",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ mode: "off" }),
		});
	} finally {
		db.close();
	}
} finally {
	if (prevFailFast === undefined) delete process.env.REST_RATE_LIMIT_FUSE_FAIL_FAST;
	else process.env.REST_RATE_LIMIT_FUSE_FAIL_FAST = prevFailFast;
	try {
		rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
	} catch {}
}

console.log("PASS Talyx-inspired hardening: lookahead check, cost sensitivity/PSR, persistent REST fuse, AI experience protocol & read-only MCP");
