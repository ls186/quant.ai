import { portfolioSteps } from "../portfolio/executionDiagnostics";
import { getRuntimeStringUncached } from "../utils/runtimeConfig";
import { classifyPosition, classifyRestingOrder, type CryptoChannel } from "./tradeAttribution";
import {
	diagnosticCode, emptyUniverseMinutes, readChannelPerformance, readEquityWindow, readPortfolioWindow, readQuantWindow,
	readTrendWindow, selectionStatus, summarizeClosed, timingSummary, unavailableFunnel,
} from "./operationalMetrics";
import { createHash, randomUUID } from "node:crypto";
import type { Client } from "@libsql/client";
import { readRuntimeLlmConfig } from "../agents/llmConfig";
import { configuration as loadPortfolioConfiguration } from "../portfolio/store";
import { generateQuantSelection } from "../quant/aiCompletion";
import { inspectProviderRetryAt } from "../quant/aiProviderCooldown";
import { nativeProtectionView } from "./nativeProtectionView";
import { quantEnvironment } from "../quant/environment";
import { pendingQuantOrders } from "../quant/orderJournal";
import { quantSimulationSource } from "../quant/simulationExecution";
import { loadQuantConfig } from "../quant/storage";
import { quantExecutionHistoryBars } from "../quant/strategies";
import { pendingPositionCycleOrders } from "../scanner/utils/pendingPositionCycleOrders";
import { buildIdentity, processStartedAt } from "../utils/buildIdentity";
import { assertRuntimeConfigSnapshot, withRuntimeConfigSnapshot } from "../utils/runtimeConfig";
import { createDecisionPreviewMarket } from "./decisionPreviewMarket";
import { previewDecision, type PreviewRequest } from "./decisionPreview";
import { createExchangeClient } from "./exchangeClient";
import { pendingNativeProtections } from "./nativeProtectionJournal";
import { loadPolicy } from "../system/instrumentPolicy";
import {
	buildOperationalDiagnostics,
	type OperationalChannelSummary,
	type OperationalIncidentItem,
	type OperationalPositionProtection,
	type PortfolioChannelObservation,
	type QuantChannelObservation,
	type SafetyObservation,
	type UsEquityChannelObservation,
} from "./operationalDiagnostics";
import { readEntryLiquidity } from "./scannerExecutionGuard";
import {
	getTokenizedStockContractSettings,
	normalizeTokenizedStockContract,
} from "./tokenizedStockContractConfig";
import {
	classifyTokenizedStockSession,
	getUsEquityEasternDayKey,
} from "./tokenizedStockContractSession";
import {
	checkUsEquityPreMarketSymbolEntry,
	evaluateUsEquityPreMarketQuantGate,
	getCachedUsEquityPreMarketAiOverlay,
	mergeUsEquityPreMarketGate,
} from "./usEquityPreMarketGate";
import {
	evaluateUsEquityQuantSignals,
	filterEquityCandlesBySession,
	normalizeEquityCandles,
	type UsEquityQuantSignal,
	type UsEquityStrategyCheckDiagnostic,
} from "./usEquityQuantEngine";
import {
	buildRthDailyBarsFromCandles,
	evaluateIbsRsi2DailySignal,
} from "./usEquityThreeEngines";

function toIsoSafe(val: unknown): string | null {
	if (val === null || val === undefined || val === "") return null;
	if (typeof val === "number" && Number.isFinite(val)) {
		return new Date(val).toISOString();
	}
	const n = Number(val);
	if (Number.isFinite(n) && n > 1_000_000_000_000) {
		return new Date(n).toISOString();
	}
	const t = Date.parse(String(val));
	return Number.isFinite(t) ? new Date(t).toISOString() : null;
}

export function createOperationalReviewService(
	db: Client,
	readSafety: () => Promise<SafetyObservation>,
) {
	const readModel = async () => (await withRuntimeConfigSnapshot(readRuntimeLlmConfig, db)).value;

	// Narrowed consistency evidence: only core safety / mode / risk keys so unrelated caches do not cause false unknown states.
	const readEvidence = async () =>
		(
			await db.execute(`SELECT key,value FROM system_config
        WHERE key LIKE 'quant:provider_cooldown:%'
          OR key IN (
            'safety:account_halt','safety:native_protection_failure','operation_mode',
            'runtime:OPERATION_SAFETY_MODE','runtime:TRADING_LOOPS_ENABLED',
            'account_stop_loss_usdt','account_take_profit_usdt','account_max_loss_usdt'
          ) ORDER BY key`)
		).rows;

	async function readOperationalOverview(
		safety: SafetyObservation | undefined,
		nowMs: number,
	): Promise<{
		portfolioChannel?: PortfolioChannelObservation;
		quantChannel?: QuantChannelObservation;
		usEquityChannel?: UsEquityChannelObservation;
		channels: OperationalChannelSummary[];
		positionsProtection: OperationalPositionProtection[];
		recentIncidents: OperationalIncidentItem[];
	}> {
		const tables = new Set<string>();
		try {
			const res = await db.execute("SELECT name FROM sqlite_master WHERE type='table'");
			for (const r of res.rows) tables.add(String(r.name || ""));
		} catch {
			return { channels: [], positionsProtection: [], recentIncidents: [] };
		}

		const cut24hMs = nowMs - 86_400_000;
		const endIso = new Date(nowMs).toISOString();
		const cut48hIso = new Date(nowMs - 48 * 3_600_000).toISOString();
		const environment = quantEnvironment().id;

		const incidents: OperationalIncidentItem[] = [];
		const positionsProtection: OperationalPositionProtection[] = [];

		// Native protection / account halt incident entries
		if (safety?.accountHalt) {
			incidents.push({
				id: `halt:${safety.accountHalt.triggeredAt || "active"}`,
				at: toIsoSafe(safety.accountHalt.triggeredAt) || new Date(nowMs).toISOString(),
				module: "protection",
				severity: "error",
				title: "账户安全熔断激活",
				detail: String(safety.accountHalt.reason || "account_halt"),
			});
		}
		const npf = safety?.nativeProtectionFailure as
			| { contract?: string; stage?: string; failedAt?: string; message?: string }
			| null
			| undefined;
		if (npf && typeof npf === "object") {
			incidents.push({
				id: `npf:${npf.failedAt || "active"}`,
				at: toIsoSafe(npf.failedAt) || new Date(nowMs).toISOString(),
				module: "protection",
				severity: "error",
				title: `原生止损保护异常${npf.contract ? ` · ${npf.contract}` : ""}`,
				detail: [npf.stage, npf.message].filter(Boolean).join(" — ") || "native_protection_failure",
			});
		}

		const equitySettings = await getTokenizedStockContractSettings().catch(() => null);
		const perf = await readChannelPerformance(db, nowMs, environment, equitySettings?.executionMode)
			.catch(() => () => summarizeClosed([], true));

		// Load native stop records from system_config for crypto positions
		const cryptoStopMap = new Map<string, { id: string; price: number | null }>();
		if (tables.has("system_config")) {
			try {
				const stopRows = (
					await db.execute("SELECT key, value FROM system_config WHERE key LIKE 'safety:native_stop:%'")
				).rows;
				for (const r of stopRows) {
					try {
						const parsed = nativeProtectionView(String(r.key), r.value, quantEnvironment().id);
						if (parsed?.contract && parsed?.side && parsed?.id) {
							cryptoStopMap.set(`${String(parsed.contract).toUpperCase()}:${String(parsed.side).toLowerCase()}`, {
								id: String(parsed.id),
								price: Number.isFinite(Number(parsed.price)) ? Number(parsed.price) : null,
							});
						}
					} catch {
						// Ignore malformed stop config
					}
				}
			} catch {
				// Ignore
			}
		}

		const open: Partial<Record<CryptoChannel, number>> = {};
		const resting: Partial<Record<CryptoChannel, number>> = {};
		if (tables.has("llm_resting_orders")) {
			const rows = await db.execute({
				sql: "SELECT * FROM llm_resting_orders WHERE environment=? AND status IN ('open','preparing','uncertain')",
				args: [environment],
			}).catch(() => null);
			for (const r of rows?.rows || []) {
				const channel = classifyRestingOrder(r);
				resting[channel] = (resting[channel] || 0) + 1;
			}
		}
		if (tables.has("positions")) {
			try {
				const posRows = (
					await db.execute(
						"SELECT symbol, side, quantity, entry_price, current_price, unrealized_pnl, stop_loss, profit_target, source, opened_at, opened_strategy, intent_note, time_horizon, risk_profile FROM positions WHERE ABS(CAST(quantity AS REAL)) > 0",
					)
				).rows;
				for (const p of posRows) {
					const sym = String(p.symbol || "").toUpperCase();
					const contract = sym.endsWith("_USDT") ? sym : `${sym.replace(/USDT$/, "")}_USDT`;
					const side = String(p.side || "long").toLowerCase() === "short" ? "short" : "long";
					const stopRec = cryptoStopMap.get(`${contract}:${side}`);
					const openedIso = toIsoSafe(p.opened_at);
					const holdH = openedIso ? Number(((nowMs - Date.parse(openedIso)) / 3_600_000).toFixed(1)) : null;
					const src = String(p.source || "crypto");
					const channel = classifyPosition(p);
					open[channel] = (open[channel] || 0) + 1;

					positionsProtection.push({
						assetClass: "crypto",
						symbol: sym,
						side,
						quantity: Math.abs(Number(p.quantity || 0)),
						entryPrice: Number(p.entry_price || 0),
						markPrice: Number.isFinite(Number(p.current_price)) ? Number(p.current_price) : null,
						unrealizedPnl: Number.isFinite(Number(p.unrealized_pnl)) ? Number(p.unrealized_pnl) : null,
						stopLoss: stopRec?.price ?? (Number.isFinite(Number(p.stop_loss)) ? Number(p.stop_loss) : null),
						takeProfit: Number.isFinite(Number(p.profit_target)) ? Number(p.profit_target) : null,
						nativeStopOrderId: stopRec?.id ?? null,
						protected: Boolean(stopRec?.id),
						holdingHours: holdH,
						source: src,
						openedAt: openedIso,
					});
				}
			} catch {
				// Ignore missing columns in minimal test DBs
			}
		}

		// 1. Portfolio AI Channel observation
		let portfolioChannel: PortfolioChannelObservation | undefined;
		let portfolioSummary: OperationalChannelSummary | null = null;
		if (tables.has("ai_portfolio_cycles")) {
			try {
				const pfCfg = await loadPortfolioConfiguration(db);
				const pfMode = pfCfg?.policy?.mode || "legacy";
				const pfEnabled = pfMode !== "legacy";
				const cycRows = (await db.execute({
					sql: "SELECT id, status, reason, updated FROM ai_portfolio_cycles WHERE environment=? AND updated<? ORDER BY updated DESC LIMIT 8",
					args: [environment, nowMs],
				})).rows;
				const recentCycles = cycRows.map((r) => ({
					id: String(r.id || ""),
					status: String(r.status || "unknown"),
					reason: diagnosticCode(r.reason),
					updatedAt: toIsoSafe(r.updated) || endIso,
				}));

				let consecutiveFailures = 0;
				for (const c of recentCycles) {
					if (["rejected","check_required","failed","uncertain","expired"].includes(c.status)) {
						consecutiveFailures += 1;
					} else {
						break;
					}
				}
				const lastReviewed = recentCycles.find((c) => c.status === "reviewed" || c.status === "settled")?.updatedAt ?? null;

				let pendingActions = 0;
				if (tables.has("ai_portfolio_actions")) {
					const aRows = (await db.execute({
						sql: `SELECT COUNT(*) AS cnt FROM ai_portfolio_actions a JOIN ai_portfolio_cycles c ON a.cycle_id=c.id
							WHERE c.environment=? AND a.status IN ('submitting','sending','reserved','check_required','uncertain')`,
						args: [environment],
					})).rows;
					pendingActions = Number(aRows[0]?.cnt || 0);
				}
				let pendingReservations = 0;
				if (tables.has("account_risk_reservations")) {
					const rRows = (await db.execute({
						sql: "SELECT COUNT(*) AS cnt FROM account_risk_reservations WHERE environment=? AND status NOT IN ('released','settled')",
						args: [environment],
					})).rows;
					pendingReservations = Number(rRows[0]?.cnt || 0);
				}

				const { funnel, selected } = await readPortfolioWindow(db, nowMs, environment, tables.has("ai_portfolio_actions"));
				const steps = await portfolioSteps(db, selected.map(s => String(s.cycle_id)));
				const byTarget = new Map<string, typeof steps>();
				for (const step of steps) {
					const key = JSON.stringify([step.cycleId, step.target]);
					const history = byTarget.get(key) || [];
					history.push(step);
					byTarget.set(key, history);
				}
				const traces = selected.map(r => byTarget.get(JSON.stringify([r.cycle_id, r.target])) ?? []);
				const recentSelections = selected.slice(0, 8).map((r,i) => {
					const step = traces[i].at(-1);
					return {
						at: toIsoSafe(step?.observedAt ?? r.updated) || endIso, status: selectionStatus(r),
						reason: diagnosticCode(step?.reason ?? r.reason), stage: diagnosticCode(step?.stage),
						elapsedMs: step?.elapsedMs ?? null, signalAgeMs: step?.signalAgeMs ?? null,
						stages: traces[i].map(s => ({stage: diagnosticCode(s.stage) ?? "unknown",
							status: diagnosticCode(s.status) ?? "unknown", elapsedMs:s.elapsedMs})),
					};
				});
				if (funnel.timings) {
					funnel.timings.recheck = timingSummary(traces.map(t => t.find(s => s.stage === "recheck")?.signalAgeMs ?? NaN));
				}
				const failures = await db.execute({
					sql: `SELECT id,status,updated,reason FROM ai_portfolio_cycles WHERE environment=? AND updated>=? AND updated<?
						AND status IN ('rejected','failed','check_required','uncertain','expired','released') ORDER BY updated DESC LIMIT 20`,
					args: [environment, nowMs - 48 * 3_600_000, nowMs],
				});
				for (const r of failures.rows) {
					const st = String(r.status);
					const tsMs = Number(r.updated);
					incidents.push({
						id: `pf:${String(r.id).slice(0, 12)}`,
						at: toIsoSafe(tsMs) || new Date(nowMs).toISOString(),
						module: "portfolio_ai",
						severity: st === "check_required" || st === "uncertain" ? "error" : "warning",
						title: `组合 AI 周期 ${st}`,
						detail: diagnosticCode(r.reason) ?? st,
					});
				}

				portfolioChannel = {
					mode: pfMode,
					enabled: pfEnabled,
					recentCycles,
					consecutiveFailures,
					pendingActions,
					pendingReservations,
					lastReviewedAt: lastReviewed,
				};

				const chStatus: OperationalChannelSummary["status"] = !pfEnabled
					? "disabled"
					: pendingActions > 0 || pendingReservations > 0 || consecutiveFailures >= 2
						? "blocked"
						: consecutiveFailures === 1
							? "warning"
							: "ok";
				portfolioSummary = {
					id: "portfolio_ai",
					label: "组合 AI 执行",
					enabled: pfEnabled,
					mode: pfMode,
					status: chStatus,
					statusText: !pfEnabled
						? "未启用"
						: chStatus === "blocked"
							? pendingActions || pendingReservations ? "执行待核验" : `连续 ${consecutiveFailures} 轮异常`
							: chStatus === "warning"
								? "最近 1 轮受阻"
								: `正常 (${recentCycles[0]?.status || "idle"})`,
					lastActivityAt: recentCycles[0]?.updatedAt || null,
					funnel24h: funnel, recentSelections,
					perf7d: perf("portfolio_ai"),
					openPositions: open.portfolio_ai || 0,
					activeResting: resting.portfolio_ai || 0,
					navTab: "tab-portfolio",
				};
			} catch {
				// Best-effort
			}
		}

		// 2. Crypto Multi-Strategy Quant Channel
		let quantChannel: QuantChannelObservation | undefined;
		let quantSummary: OperationalChannelSummary | null = null;
		try {
			const qCfg = await loadQuantConfig(db);
			const qEnabled = qCfg.mode === "multi";
			const quant = await readQuantWindow(db, nowMs, qCfg.execution).catch(() => ({ funnel: unavailableFunnel(), last: null }));
			let qUniverseWarning = false;
			let qEntryMode = "normal";
			let qRangeMode = "whitelist";
			let qAllowedCount = 0;
			let emptyMinutes: number | null = null;
			let inspectionFailed = false;
			if (qEnabled && tables.has("system_config")) {
				try {
					const qPolicy = await loadPolicy(db, "crypto_perp", qCfg.execution === "paper" ? "paper" : undefined);
					qEntryMode = qPolicy.entryMode;
					qRangeMode = qPolicy.rangeMode;
					const denied = new Set(qPolicy.deniedSymbols);
					qAllowedCount = qPolicy.rangeMode === "whitelist"
						? qPolicy.allowedSymbols.filter((s) => !denied.has(s)).length
						: -1;
					qUniverseWarning = qPolicy.entryMode === "manage_only" || (qPolicy.rangeMode === "whitelist" && qAllowedCount === 0);
					if (tables.has("universe_snapshots")) {
						emptyMinutes = await emptyUniverseMinutes(db, qPolicy.scope, qPolicy.revision, nowMs);
						qUniverseWarning ||= emptyMinutes !== null && emptyMinutes >= 15;
					}
				} catch {
					inspectionFailed = true;
					qUniverseWarning = true;
				}
			}
			quantChannel = {
				enabled: qEnabled,
				execution: qCfg.execution,
				timeframe: qCfg.timeframe,
				entryMode: qEntryMode,
				rangeMode: qRangeMode,
				allowedSymbolCount: qAllowedCount,
				universeWarning: qUniverseWarning,
				emptyMinutes, inspectionFailed,
			};
			quantSummary = {
				id: "crypto_quant",
				label: "多策略量化 (15m)",
				enabled: qEnabled,
				mode: `${qCfg.mode}/${qCfg.execution}`,
				status: !qEnabled ? "disabled" : qUniverseWarning ? "warning" : "ok",
				statusText: !qEnabled
					? "未启用 (legacy)"
					: qUniverseWarning
						? inspectionFailed ? "选币池状态无法核验"
							: emptyMinutes !== null && emptyMinutes >= 15
								? `${qCfg.execution} · 选币池连续为空至少 ${emptyMinutes} 分钟`
								: `${qCfg.execution} · 选币池为空（未配置准入范围）`
						: `${qCfg.execution} · ${qCfg.timeframe}`,
				lastActivityAt: quant.last,
				funnel24h: quant.funnel,
				perf7d: perf("crypto_quant"),
				openPositions: open.crypto_quant || 0,
				activeResting: resting.crypto_quant || 0,
				navTab: "tab-quant",
			};
		} catch {
			// Ignore
		}

		// 3. 4H Midterm Direct Engine Channel
		let midtermSummary: OperationalChannelSummary | null = null;
		if (tables.has("midterm_trend_events")) {
			try {
				const flag = async (key: string, def: string) => (await getRuntimeStringUncached(key, def, db)).trim().toLowerCase() === "true";
				const mtEnabled = await flag("MIDTERM_4H_TREND_ENGINE_ENABLED", "false");
				const modes = [await flag("MIDTERM_4H_EMA20_ENABLED","true") && "EMA20", await flag("MIDTERM_4H_KELTNER_ENABLED","true") && "Keltner"].filter(Boolean);
				const mt = await readTrendWindow(db, nowMs, environment, tables.has("llm_resting_orders"))
					.catch(() => ({ funnel: unavailableFunnel(), last: null, placed: null, keltner: null, ema: null }));
				const strategies = (["midterm_4h_ema20","midterm_4h_keltner"] as const).map((id, i) => ({
					id, label: i ? "Keltner" : "EMA20 GTX", perf7d: perf(id), openPositions: open[id] || 0,
					activeResting: resting[id] || 0, placed: i ? 0 : mt.placed, filled: i ? mt.keltner : mt.ema,
				}));
				const openMidtermCount = strategies.reduce((n,s) => n+s.openPositions, 0);
				const activeMtResting = strategies.reduce((n,s) => n+s.activeResting, 0);
				const running = mtEnabled && modes.length > 0;
				const enabled = running || openMidtermCount + activeMtResting > 0;
				midtermSummary = {
					id: "midterm_4h", label: "4H 中长线直通引擎", enabled, mode: ["4H",...modes].join(" · "),
					status: enabled ? "ok" : "disabled",
					statusText: running ? `在线 · 在持 ${openMidtermCount} 笔` : enabled ? `仅持仓管理 (${openMidtermCount})` : "已关闭",
					lastActivityAt: mt.last, funnel24h: mt.funnel, strategies,
					perf7d: perf("midterm_4h_ema20","midterm_4h_keltner"),
					openPositions: openMidtermCount, activeResting: activeMtResting,
					navTab: "tab-quant",
				};
			} catch {
				// Ignore
			}
		}

		// 4. Scanner Bridge Channel
		const scannerExpected = Boolean(safety?.scannerBridge?.expected || safety?.scanner?.isRunning);
		const scannerHealthy = safety?.scannerBridge ? safety.scannerBridge.healthy !== false : Boolean(safety?.scanner?.isRunning);
		const scan = tables.has("scanner_forward_evaluations") ? (await db.execute({
			sql: `SELECT count(*) n,max(timestamp) last,sum(decision='pass') passed,sum(decision='block') blocked
				FROM scanner_forward_evaluations WHERE timestamp>=? AND timestamp<?`, args:[cut24hMs, nowMs],
		}).catch(() => null))?.rows[0] : null;
		const scannerSummary: OperationalChannelSummary = {
			id: "scanner_bridge",
			label: "信号扫描器桥接",
			enabled: scannerExpected,
			mode: safety?.mode || "unknown",
			status: !scannerExpected ? "idle" : scannerHealthy ? "ok" : "blocked",
			statusText: !scannerExpected ? "未启用/待机" : scannerHealthy ? "桥接在线" : "桥接缺失",
			lastActivityAt: toIsoSafe(scan?.last),
			funnel24h: scan ? { evaluated: Number(scan.n), signals: Number(scan.passed), executed: 0, blocked: Number(scan.blocked), topBlockReason: null } : unavailableFunnel(),
			perf7d: summarizeClosed([]),
			openPositions: 0,
			activeResting: 0,
			navTab: "tab-scan",
		};

		// 5. US Equity Perp Channel + Cross-Asset Protection
		let usEquityChannel: UsEquityChannelObservation | undefined;
		let usEquitySummary: OperationalChannelSummary | null = null;
		try {
			const eqSettings = equitySettings;
			if (!eqSettings) throw new Error("equity_settings_unavailable");
			const eqScope = [environment, eqSettings.executionMode];
			const session = classifyTokenizedStockSession(new Date(nowMs));
			const etDayKey = getUsEquityEasternDayKey(new Date(nowMs));
			const cachedPmAi = await getCachedUsEquityPreMarketAiOverlay(etDayKey).catch(() => null);

			let eqOpenCount = 0;
			let eqUnprotected = 0;
			if (tables.has("tokenized_stock_contract_positions")) {
				const eqPosRows = (
					await db.execute(
						{sql: `SELECT position_id,symbol,side,status,quantity,entry_price,mark_price,unrealized_pnl,stop_loss,take_profit,COALESCE(NULLIF(native_stop_order_id,''),CASE WHEN json_valid(metadata_json) THEN json_extract(metadata_json,'$.nativeStopOrderId') END) AS native_stop_order_id,source,opened_at
							FROM tokenized_stock_contract_positions WHERE UPPER(status)='OPEN' AND
							CASE WHEN json_valid(metadata_json) THEN coalesce(json_extract(metadata_json,'$.executionEnvironment'),?)=?
							AND coalesce(json_extract(metadata_json,'$.executionMode'),?)=? ELSE 1 END`,
							args: [environment,environment,eqSettings.executionMode,eqSettings.executionMode]},
					)
				).rows;
				for (const p of eqPosRows) {
					eqOpenCount += 1;
					const hasStop = eqSettings.executionMode === "dry_run"
						? Boolean(p.stop_loss)
						: Boolean(p.stop_loss && p.native_stop_order_id);
					if (!hasStop) eqUnprotected += 1;
					const openedIso = toIsoSafe(p.opened_at);
					const holdH = openedIso ? Number(((nowMs - Date.parse(openedIso)) / 3_600_000).toFixed(1)) : null;
					positionsProtection.push({
						assetClass: "us_equity",
						symbol: String(p.symbol || ""),
						side: String(p.side || "long").toLowerCase() === "short" ? "short" : "long",
						quantity: Math.abs(Number(p.quantity || 0)),
						entryPrice: Number(p.entry_price || 0),
						markPrice: Number.isFinite(Number(p.mark_price)) ? Number(p.mark_price) : null,
						unrealizedPnl: Number.isFinite(Number(p.unrealized_pnl)) ? Number(p.unrealized_pnl) : null,
						stopLoss: Number.isFinite(Number(p.stop_loss)) ? Number(p.stop_loss) : null,
						takeProfit: Number.isFinite(Number(p.take_profit)) ? Number(p.take_profit) : null,
						nativeStopOrderId: p.native_stop_order_id ? String(p.native_stop_order_id) : null,
						protected: hasStop,
						holdingHours: holdH,
						source: String(p.source || "us_equity_perp"),
						openedAt: openedIso,
					});
				}
			}

			let eqActiveResting = 0;
			let eqFailedResting24h = 0;
			if (tables.has("tokenized_stock_resting_orders")) {
				const roRows = (await db.execute({
					sql: `SELECT id,symbol,side,status,cancel_reason,updated_at FROM tokenized_stock_resting_orders
						WHERE environment=? AND execution_mode=? AND (status IN ('open','preparing','uncertain')
						OR (julianday(updated_at)>=julianday(?) AND julianday(updated_at)<julianday(?)))`,
					args: [...eqScope,cut48hIso,endIso],
				})).rows;
				for (const r of roRows) {
					const st = String(r.status || "").toLowerCase();
					const upd = String(r.updated_at || "");
					if (["open","preparing","uncertain"].includes(st)) eqActiveResting += 1;
					if (st === "failed" && Date.parse(upd) >= cut24hMs) eqFailedResting24h += 1;
					if ((st === "failed" || st === "cancelled") && Date.parse(upd) >= Date.parse(cut48hIso) && r.cancel_reason) {
						incidents.push({
							id: `eqro:${String(r.id).slice(0, 12)}`,
							at: toIsoSafe(upd) || new Date(nowMs).toISOString(),
							module: "us_equity",
							severity: st === "failed" ? "error" : "warning",
							title: `美股挂单 ${st} · ${String(r.symbol || "")}`,
							detail: diagnosticCode(r.cancel_reason) ?? st,
						});
					}
				}
			}

			const eqWindow = await readEquityWindow(db, nowMs, environment, eqSettings.executionMode).catch(unavailableFunnel);
			let latestEqStatus: string | null = null;
			let latestEqAt: string | null = null;
			let latestEqReason: string | null = null;
			let latestPmBias: string | null = null;
			let latestPmScale: number | null = cachedPmAi ? cachedPmAi.riskScale : null;
			let latestPmBlocked: string[] = cachedPmAi?.blockedSymbols || [];
			if (tables.has("tokenized_stock_contract_cycles")) {
				const eqCycRows = (await db.execute({
					sql: `SELECT status,reason,as_of,snapshot_json FROM tokenized_stock_contract_cycles
						WHERE environment=? AND execution_mode=? AND julianday(as_of)<julianday(?) ORDER BY as_of DESC LIMIT 1`,
					args: [...eqScope,endIso],
				})).rows;
				if (eqCycRows[0]) {
					latestEqStatus = String(eqCycRows[0].status || "");
					latestEqAt = toIsoSafe(eqCycRows[0].as_of);
					latestEqReason = diagnosticCode(eqCycRows[0].reason);
					try {
						const snap = JSON.parse(String(eqCycRows[0].snapshot_json || "{}"));
						if (snap?.preMarketGate) {
							latestPmBias = snap.preMarketGate.effectiveBias ?? null;
							latestPmScale = typeof snap.preMarketGate.effectiveRiskScale === "number" ? snap.preMarketGate.effectiveRiskScale : latestPmScale;
							latestPmBlocked = Array.isArray(snap.preMarketGate.blockedSymbols) ? snap.preMarketGate.blockedSymbols : latestPmBlocked;
						}
					} catch {
						// Ignore
					}
				}
			}
			usEquityChannel = {
				enabled: eqSettings.enabled,
				executionMode: eqSettings.executionMode,
				decisionMode: eqSettings.decisionMode,
				session: session.session,
				enabledStrategies: eqSettings.enabledStrategies,
				preMarketGateMode: eqSettings.preMarketGateMode,
				preMarketEffectiveBias: latestPmBias,
				preMarketRiskScale: latestPmScale,
				preMarketBlockedSymbols: latestPmBlocked,
				openPositions: eqOpenCount,
				unprotectedPositions: eqUnprotected,
				activeResting: eqActiveResting,
				recentFailedResting24h: eqFailedResting24h,
				latestCycleStatus: latestEqStatus,
				latestCycleAt: latestEqAt,
				latestCycleReason: latestEqReason,
			};

			const eqStatus: OperationalChannelSummary["status"] = !eqSettings.enabled
				? "disabled"
				: eqUnprotected > 0
					? "blocked"
					: eqFailedResting24h >= 3 || latestPmScale === 0
						? "warning"
						: "ok";

			usEquitySummary = {
				id: "us_equity",
				label: "币安美股永续",
				enabled: eqSettings.enabled,
				mode: `${eqSettings.executionMode} · ${eqSettings.decisionMode}`,
				status: eqStatus,
				statusText: !eqSettings.enabled
					? "已关闭"
					: eqUnprotected > 0
						? `${eqUnprotected} 笔无原生止损`
						: `${session.label} · 盘前 ${eqSettings.preMarketGateMode}${latestPmScale !== null ? ` (${latestPmScale}x)` : ""}`,
				lastActivityAt: latestEqAt,
				funnel24h: eqWindow,
				perf7d: perf("us_equity"),
				openPositions: eqOpenCount,
				activeResting: eqActiveResting,
				navTab: "tab-tokenized-equities",
			};
		} catch {
			// Best-effort
		}

		const missing = (id: string, label: string, navTab: string): OperationalChannelSummary => ({
			id, label, navTab, enabled: false, mode: "—", status: "warning", statusText: "数据不可用",
			lastActivityAt: null, funnel24h: unavailableFunnel(), perf7d: summarizeClosed([],true),
			openPositions: null, activeResting: null,
		});
		const channels: OperationalChannelSummary[] = [
			portfolioSummary ?? missing("portfolio_ai", "组合 AI 执行", "tab-portfolio"),
			quantSummary ?? missing("crypto_quant", "多策略量化 (15m)", "tab-quant"),
			midtermSummary ?? missing("midterm_4h", "4H 中长线直通引擎", "tab-quant"),
		];
		for (const id of ["legacy_midterm","unattributed"] as const) {
			const perf7d = perf(id);
			if (!perf7d.trades && !open[id] && !resting[id]) continue;
			channels.push({
				id, label: id === "legacy_midterm" ? "历史中长线" : "归属待核验", enabled: false, mode: "—",
				status: "idle", statusText: "仅统计持仓与平仓", lastActivityAt: null, funnel24h: unavailableFunnel(),
				perf7d, openPositions: open[id] || 0, activeResting: resting[id] || 0, navTab: "tab-quant",
			});
		}
		channels.push(scannerSummary);
		channels.push(usEquitySummary ?? missing("us_equity", "币安美股永续", "tab-us-equity"));
		for (const channel of channels) {
			if (channel.status === "ok" && (channel.funnel24h.unavailable || channel.perf7d.unavailable)) {
				channel.status = "warning";
				channel.statusText = "数据不可用";
			}
		}

		incidents.sort((a, b) => Date.parse(b.at) - Date.parse(a.at));

		return {
			portfolioChannel,
			quantChannel,
			usEquityChannel,
			channels,
			positionsProtection,
			recentIncidents: incidents.slice(0, 20),
		};
	}

	async function diagnostics() {
		const observedAt = Date.now();
		const environment = quantEnvironment().id;
		const initial = await readEvidence();
		const [safety, pending, model] = await Promise.allSettled([
			withRuntimeConfigSnapshot(readSafety, db).then((result) => result.value),
			Promise.all([
				pendingQuantOrders(db),
				pendingNativeProtections(db),
				pendingPositionCycleOrders(db),
			]).then((rows) => rows.reduce((n, r) => n + r.length, 0)),
			Promise.all([readModel(), loadQuantConfig(db)]).then(async ([llm, config]) => ({
				configured: !!llm.apiKey,
				retryAt: await inspectProviderRetryAt(llm, db),
				required: config.selection === "ai",
				fallback: config.aiFallback,
			})),
		]);
		const safetyVal = safety.status === "fulfilled" ? safety.value : undefined;
		const overview = await readOperationalOverview(safetyVal, observedAt).catch(() => ({
			portfolioChannel: undefined,
			quantChannel: undefined,
			usEquityChannel: undefined,
			channels: [] as OperationalChannelSummary[],
			positionsProtection: [] as OperationalPositionProtection[],
			recentIncidents: [] as OperationalIncidentItem[],
		}));
		const final = await readEvidence();
		const savedMode = initial.find((row) => row.key === "operation_mode")?.value ?? "market_scanner";
		const consistent =
			JSON.stringify(initial) === JSON.stringify(final) &&
			environment === quantEnvironment().id &&
			safety.status === "fulfilled" &&
			safety.value.mode === savedMode;

		const bi = buildIdentity;
		return buildOperationalDiagnostics({
			safety: safetyVal,
			observedAt,
			consistent,
			pendingOrders: pending.status === "fulfilled" ? pending.value : undefined,
			model: model.status === "fulfilled" ? model.value : undefined,
			buildInfo: {
				commit: bi?.commit ? String(bi.commit).slice(0, 10) : null,
				builtAt: bi?.builtAt ?? null,
				startedAt: processStartedAt,
			},
			portfolioChannel: overview.portfolioChannel,
			quantChannel: overview.quantChannel,
			usEquityChannel: overview.usEquityChannel,
			channels: overview.channels,
			positionsProtection: overview.positionsProtection,
			recentIncidents: overview.recentIncidents,
		});
	}

	async function previewUsEquityReadOnly(request: PreviewRequest) {
		const startedAt = Date.now();
		const id = randomUUID();
		const norm = normalizeTokenizedStockContract(request.symbol);
		if (!norm.contract) {
			throw new Error("无效的美股永续标的代码（例如 NVDA / NVDAUSDT / MSTRUSDT）");
		}
		const settings = await getTokenizedStockContractSettings();
		const session = classifyTokenizedStockSession(new Date(startedAt));
		const etDayKey = getUsEquityEasternDayKey(new Date(startedAt));
		const client = createExchangeClient();

		const [raw1h, raw15m, rawSpy1h, rawQqq1h, diag] = await Promise.all([
			client.getFuturesCandles(norm.contract, "1h", 180),
			client.getFuturesCandles(norm.contract, "15m", 120).catch(() => []),
			client.getFuturesCandles("SPY_USDT", "1h", 180).catch(() => []),
			client.getFuturesCandles("QQQ_USDT", "1h", 180).catch(() => []),
			diagnostics(),
		]);

		const bars1h = filterEquityCandlesBySession(normalizeEquityCandles(raw1h));
		const spy1h = filterEquityCandlesBySession(normalizeEquityCandles(rawSpy1h));
		const qqq1h = filterEquityCandlesBySession(normalizeEquityCandles(rawQqq1h));

		const spyClose = spy1h.at(-1)?.c ?? 0;
		const qqqClose = qqq1h.at(-1)?.c ?? 0;
		const calcTrend = (arr: typeof spy1h): "bullish" | "bearish" | "neutral" | "unknown" => {
			if (arr.length < 50) return "unknown";
			const k20 = 2 / 21;
			const k50 = 2 / 51;
			let e20 = arr.slice(0, 20).reduce((s, b) => s + b.c, 0) / 20;
			for (let i = 20; i < arr.length; i++) e20 = arr[i].c * k20 + e20 * (1 - k20);
			let e50 = arr.slice(0, 50).reduce((s, b) => s + b.c, 0) / 50;
			for (let i = 50; i < arr.length; i++) e50 = arr[i].c * k50 + e50 * (1 - k50);
			const last = arr[arr.length - 1].c;
			const gap = (e20 - e50) / e50;
			if (gap > 0.002 && last >= e20) return "bullish";
			if (gap < -0.002 && last <= e20) return "bearish";
			return "neutral";
		};
		const spyTrend = calcTrend(spy1h);
		const qqqTrend = calcTrend(qqq1h);

		const quantGate = evaluateUsEquityPreMarketQuantGate({
			dayKey: etDayKey,
			mode: settings.preMarketGateMode,
			spyBars1h: spy1h,
			qqqBars1h: qqq1h,
		});
		const cachedAi = await getCachedUsEquityPreMarketAiOverlay(etDayKey).catch(() => null);
		const preMarketGate = mergeUsEquityPreMarketGate({
			mode: settings.preMarketGateMode,
			aiEnabled: settings.preMarketAiAdvisorEnabled,
			quant: quantGate,
			ai: cachedAi,
		});

		const quantEval = evaluateUsEquityQuantSignals({
			symbol: norm.symbol,
			candles15m: Array.isArray(raw15m) ? raw15m : [],
			candles1h: Array.isArray(raw1h) ? raw1h : [],
			enabledStrategies: settings.enabledStrategies,
			stopAtrMult: settings.stopAtrMult,
			takeProfitRMultiple: settings.takeProfitRMultiple,
			tickSize: 0.01,
			nowMs: startedAt,
			session,
			benchmarkTrend: { spy: spyTrend, qqq: qqqTrend },
			spreadBps: 3,
		});

		// 三引擎单标的只读预演：实时评估 ibs_rsi2_daily；xsec_momentum / crypto_proxy_zscore 明确标注需跨标的/BTC 联合周期
		const threeEngineSignals: UsEquityQuantSignal[] = [...quantEval.signals];
		const threeEngineDiagnostics: UsEquityStrategyCheckDiagnostic[] = [];
		const rthDaily = buildRthDailyBarsFromCandles(bars1h);
		for (const strat of settings.enabledStrategies) {
			if (strat === "ibs_rsi2_daily") {
				const ibsEval = evaluateIbsRsi2DailySignal({
					symbol: norm.symbol,
					rthDailyBars: rthDaily,
					session,
					tickSize: 0.01,
				});
				if (ibsEval.signal) {
					threeEngineSignals.push(ibsEval.signal);
					threeEngineDiagnostics.push({
						strategy: "ibs_rsi2_daily",
						enabled: true,
						triggered: true,
						score: ibsEval.signal.score,
						reason: ibsEval.signal.reason,
					});
				} else {
					threeEngineDiagnostics.push({
						strategy: "ibs_rsi2_daily",
						enabled: true,
						triggered: false,
						reason: ibsEval.reason,
					});
				}
			} else if (strat === "xsec_momentum") {
				threeEngineDiagnostics.push({
					strategy: "xsec_momentum",
					enabled: true,
					triggered: false,
					reason: "横截面动量 L3/S3 需在美东尾盘聚合全观察池 14 股 RTH 日线统一排名（单标的预演不独立生成腿）",
				});
			} else if (strat === "crypto_proxy_zscore") {
				threeEngineDiagnostics.push({
					strategy: "crypto_proxy_zscore",
					enabled: true,
					triggered: false,
					reason: "跨市场残差 Z-Score 需联合 BTC 1H 序列计算 120H 滚动 OLS 残差（由组合规划器周期评估）",
				});
			} else {
				const existing = quantEval.diagnostics.find((d) => d.strategy === strat);
				if (existing) threeEngineDiagnostics.push(existing);
			}
		}

		const candidates = threeEngineSignals.map((sig) => {
			const pmCheck = checkUsEquityPreMarketSymbolEntry({
				gate: preMarketGate,
				symbol: norm.symbol,
				side: sig.side,
				stockBars1h: bars1h,
			});
			return {
				signal: sig,
				status: pmCheck.allowed ? "requires_execution_checks" : "blocked",
				preMarketGateCheck: pmCheck,
			};
		});

		const outcome =
			diag.state === "blocked" || diag.state === "close_only"
				? "blocked"
				: candidates.some((c) => c.status !== "blocked")
					? "requires_execution_checks"
					: "waiting_signal";

		const durationMs = Date.now() - startedAt;
		const record = {
			id,
			protocol: 1,
			scope: "us_equity_preview",
			market: "us_equity",
			status: "completed",
			outcome,
			durationMs,
			request: { symbol: norm.symbol, runModel: false, market: "us_equity" },
			model: cachedAi?.model ? `premarket:${cachedAi.model}` : "us_equity_rules",
			selection: `美股时段 ${session.label} · 盘前闸门 ${preMarketGate.mode}(${preMarketGate.effectiveBias} ${preMarketGate.effectiveRiskScale}x) · SPY=${spyTrend}(${spyClose || "--"}) / QQQ=${qqqTrend}(${qqqClose || "--"})`,
			note: "美股只读预演：未执行任何订单，未消耗额外模型费用（复用当日盘前 AI 缓存与美股三引擎只读核）。",
			snapshot: {
				observedAt: startedAt,
				source: "binance_tradfi_public",
				config: {
					mode: settings.decisionMode,
					execution: settings.executionMode,
					enabledStrategies: settings.enabledStrategies,
					preMarketGateMode: settings.preMarketGateMode,
				},
				session,
				preMarketGate,
			},
			evaluation: {
				regime: quantEval.regime,
				diagnostics: threeEngineDiagnostics,
			},
			candidates,
			unchecked: [
				"实盘下单前仍须核验实时盘口深度/点差、独立预算剩余保证金、板块/并发上限及币安原生止损挂载。",
			],
			usage: null,
			prompt: null,
			responseText: cachedAi ? JSON.stringify(cachedAi, null, 2) : "未命中当日 AI 盘前缓存，按量化盘前基线评估。",
		};

		await db.execute({
			sql: "INSERT INTO system_config(key,value,updated_at) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at",
			args: [`audit:decision-preview:${id}`, JSON.stringify(record), new Date().toISOString()],
		});
		return record;
	}

	async function preview(request: PreviewRequest) {
		if (request.market === "us_equity") {
			return previewUsEquityReadOnly(request);
		}
		const environmentId = quantEnvironment().id;
		const source = quantSimulationSource();
		// Bind only public read methods. The runner never receives the exchange object.
		const market = createDecisionPreviewMarket(source);
		const readCandles = market.getFuturesCandles.bind(market);
		const readInfo = market.getContractInfo.bind(market);
		const readBook = market.getOrderBook.bind(market);
		const llm = await readModel();
		const modelIdentity = (v: typeof llm) => createHash("sha256").update(JSON.stringify(v)).digest("hex");
		const originalModel = modelIdentity(llm);
		return previewDecision(request, {
			async capture(symbol) {
				const observedAt = Date.now();
				const safetyDigest = createHash("sha256").update(JSON.stringify(await readEvidence())).digest("hex");
				const captured = await withRuntimeConfigSnapshot(() => loadQuantConfig(db), db);
				const config = captured.value;
				const [raw, hourly, btc, status] = await Promise.all([
					readCandles(`${symbol}_USDT`, config.timeframe, quantExecutionHistoryBars(config.timeframe) + 1),
					readCandles(`${symbol}_USDT`, "1h", 80),
					symbol === "BTC" ? Promise.resolve(undefined) : readCandles("BTC_USDT", "1h", 80).catch(() => undefined),
					diagnostics(),
				]);
				if (source !== quantSimulationSource() || environmentId !== quantEnvironment().id) {
					throw new Error("预演期间交易环境变化");
				}
				return {
					observedAt,
					source,
					config,
					configDigest: captured.digest,
					safetyDigest,
					raw,
					hourly,
					btc: symbol === "BTC" ? hourly : btc,
					diagnostics: status,
				};
			},
			async quote(symbol, side, reference, config, deviationLimits) {
				const observedAt = Date.now();
				try {
					const instrument = await readInfo(`${symbol}_USDT`);
					const book = await readEntryLiquidity(
						(depth) => readBook(`${symbol}_USDT`, depth),
						reference,
						side,
						{
							...(deviationLimits ?? { maxDeviationBps: 20 }),
							maxSpreadBps: config.maxSpreadBps,
							minDepthUsdt: config.minDepthUsdt,
						},
						Number(instrument.quantoMultiplier ?? instrument.quanto_multiplier),
					);
					return { observedAt, source, instrument, book };
				} catch {
					throw new Error("盘口或合约元数据查询失败，候选不可核验");
				}
			},
			async complete(prompt, onUsage) {
				if (Date.now() < (await inspectProviderRetryAt(llm, db))) throw new Error("模型供应商冷却中");
				return { text: await generateQuantSelection(prompt, llm, globalThis.fetch, onUsage), model: llm.modelName };
			},
			async assertSnapshot(snapshot) {
				await assertRuntimeConfigSnapshot(snapshot.configDigest, db);
				if (snapshot.safetyDigest !== createHash("sha256").update(JSON.stringify(await readEvidence())).digest("hex")) {
					throw new Error("预演期间安全状态变化");
				}
				if (
					source !== quantSimulationSource() ||
					environmentId !== quantEnvironment().id ||
					modelIdentity(await readModel()) !== originalModel
				) {
					throw new Error("运行配置或交易环境变化");
				}
			},
			async audit(id, record) {
				await db.execute({
					sql: "INSERT INTO system_config(key,value,updated_at) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at",
					args: [`audit:decision-preview:${id}`, JSON.stringify(record), new Date().toISOString()],
				});
			},
		});
	}

	async function history() {
		const rows = await db.execute(`SELECT key,updated_at,
      CASE WHEN json_valid(value) THEN json_extract(value,'$.request.symbol') END AS symbol,
      CASE WHEN json_valid(value) THEN json_extract(value,'$.request.market') END AS market,
      CASE WHEN json_valid(value) THEN json_extract(value,'$.status') END AS status,
      CASE WHEN json_valid(value) THEN json_extract(value,'$.model') END AS model
      FROM system_config WHERE key LIKE 'audit:decision-preview:%' ORDER BY updated_at DESC,key DESC LIMIT 20`);
		return rows.rows.map((row) => ({
			id: String(row.key).slice("audit:decision-preview:".length),
			symbol: row.symbol,
			market: row.market || "crypto",
			status: row.status,
			model: row.model,
			updatedAt: row.updated_at,
		}));
	}

	async function getPreview(id: string) {
		const rows = await db.execute({
			sql: "SELECT value, updated_at FROM system_config WHERE key = ? LIMIT 1",
			args: [`audit:decision-preview:${id}`],
		});
		const row = rows.rows[0];
		if (!row?.value) return null;
		try {
			const parsed = JSON.parse(String(row.value));
			return { ...parsed, id: parsed.id || id, updatedAt: row.updated_at };
		} catch {
			return null;
		}
	}

	return { diagnostics, preview, history, getPreview };
}
