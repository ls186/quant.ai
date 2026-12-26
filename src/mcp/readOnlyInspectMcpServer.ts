/**
 * 只读巡检 MCP 服务（借鉴 TalyxTerminal 动作副作用标签 + 统一 MCP 桥接 + 20KB 返回硬上限）。
 *
 * 安全红线：
 * 1. 所有工具严格声明 `readOnlyHint: true, destructiveHint: false, sideEffects: ["read"]`。
 * 2. 仅执行只读 SQL (`SELECT` / 只读 `PRAGMA`)，绝不写入数据库、绝不调用交易所写接口、绝不读取或回显密钥/口令。
 * 3. 响应硬上限 20,000 字符（超过时返回结构化 `too_large` 错误并提示缩小 `limit` 分页，严禁静默截断）。
 * 4. 所有错误携带二维语义：`execution` + `effects: "none"`。
 */
import { quantEnvironment } from "../quant/environment";
import { createInterface } from "node:readline";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Client } from "@libsql/client";
import { createClient } from "../database/runtimeClient";
import { effectiveLocalStopPrice, readSoftStopLoss } from "../quant/softStop";
import { listPersistedRateLimitFuses } from "../services/restRateLimitFuse";
import { getExperienceMode, getStandingExperienceLessons } from "../portfolio/experienceProtocol";

const PROTOCOL_VERSION = "2024-11-05";
export const MAX_MCP_RESPONSE_CHARS = 20_000;

type JsonRpcId = string | number | null;

interface JsonRpcMessage {
	jsonrpc?: string;
	id?: JsonRpcId;
	method?: string;
	params?: unknown;
}

export interface ReadOnlyMcpToolDefinition {
	name: string;
	description: string;
	sideEffects: readonly ["read"];
	annotations: {
		readOnlyHint: true;
		destructiveHint: false;
		idempotentHint: true;
		openWorldHint: false;
	};
	inputSchema: Record<string, unknown>;
}

const READ_ONLY_ANNOTATIONS = {
	readOnlyHint: true as const,
	destructiveHint: false as const,
	idempotentHint: true as const,
	openWorldHint: false as const,
};

function objectSchema(properties: Record<string, unknown>, required: string[] = []): Record<string, unknown> {
	return {
		type: "object",
		properties,
		required,
		additionalProperties: false,
	};
}

export const READ_ONLY_INSPECT_TOOLS: ReadOnlyMcpToolDefinition[] = [
	{
		name: "quant_inspect_system_health",
		description: "只读巡检系统运行健康：安全模式、交易循环开关、账户熔断与原生保护状态、SQLite WAL/auto_vacuum 指标及最新账户权益。",
		sideEffects: ["read"],
		annotations: READ_ONLY_ANNOTATIONS,
		inputSchema: objectSchema({}),
	},
	{
		name: "quant_inspect_positions",
		description: "只读巡检当前持仓与挂单：加密货币持仓（含原生止损与软止损分层）、美股永续持仓及活跃挂单。",
		sideEffects: ["read"],
		annotations: READ_ONLY_ANNOTATIONS,
		inputSchema: objectSchema({
			limit: { type: "number", minimum: 1, maximum: 100, description: "每类最多返回条数，默认 50" },
		}),
	},
	{
		name: "quant_inspect_trades",
		description: "只读分页查询历史已平仓成交账本（含 order_source / opened_strategy 归因与盈亏费用）。",
		sideEffects: ["read"],
		annotations: READ_ONLY_ANNOTATIONS,
		inputSchema: objectSchema({
			symbol: { type: "string", description: "可选币种过滤（如 ETH、BTC）" },
			limit: { type: "number", minimum: 1, maximum: 100, description: "返回条数，默认 20，最大 100" },
			offset: { type: "number", minimum: 0, maximum: 10000, description: "分页偏移，默认 0" },
		}),
	},
	{
		name: "quant_inspect_portfolio_audit",
		description: "只读巡检 AI Portfolio 最近评估周期、反事实结算统计及已晋升的常驻经验指令。",
		sideEffects: ["read"],
		annotations: READ_ONLY_ANNOTATIONS,
		inputSchema: objectSchema({
			environment: { type: "string", description: "可选环境标识过滤（默认自动读取最近活跃环境）" },
			limit: { type: "number", minimum: 1, maximum: 50, description: "最近周期条数，默认 10" },
		}),
	},
	{
		name: "quant_inspect_backtest_runs",
		description: "只读巡检 Quant Lab 最近回测记录及核心绩效摘要。",
		sideEffects: ["read"],
		annotations: READ_ONLY_ANNOTATIONS,
		inputSchema: objectSchema({
			limit: { type: "number", minimum: 1, maximum: 30, description: "返回条数，默认 10" },
		}),
	},
	{
		name: "quant_inspect_rate_limit_fuses",
		description: "只读巡检 Binance / OKX / Gate 持久化 REST 429/418 限频熔断状态。",
		sideEffects: ["read"],
		annotations: READ_ONLY_ANNOTATIONS,
		inputSchema: objectSchema({
			activeOnly: { type: "boolean", description: "是否仅返回仍在冷却中的熔断项，默认 false" },
			limit: { type: "number", minimum: 1, maximum: 50, description: "返回条数，默认 20" },
		}),
	},
];

const SENSITIVE_KEY_RE = /api[_-]?key|secret|password|passwd|token|cookie|authorization|private[_-]?key/i;

export function redactSensitiveFields(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(redactSensitiveFields);
	if (value && typeof value === "object") {
		const out: Record<string, unknown> = {};
		for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
			out[k] = SENSITIVE_KEY_RE.test(k) ? "[REDACTED]" : redactSensitiveFields(v);
		}
		return out;
	}
	return value;
}

function clampInt(raw: unknown, fallback: number, min: number, max: number): number {
	const n = Math.floor(Number(raw));
	if (!Number.isFinite(n)) return fallback;
	return Math.max(min, Math.min(max, n));
}

function safeJsonParse(raw: unknown): unknown {
	if (typeof raw !== "string" || !raw.trim()) return null;
	try {
		return redactSensitiveFields(JSON.parse(raw));
	} catch {
		return raw;
	}
}

async function tableExists(db: Pick<Client, "execute">, table: string): Promise<boolean> {
	const res = await db.execute({
		sql: "SELECT 1 FROM sqlite_master WHERE type='table' AND name=? LIMIT 1",
		args: [table],
	});
	return res.rows.length > 0;
}

function jsonRpcResult(id: JsonRpcId | undefined, result: unknown) {
	return { jsonrpc: "2.0", id: id ?? null, result };
}

function jsonRpcError(id: JsonRpcId | undefined, code: number, message: string, data?: unknown) {
	return {
		jsonrpc: "2.0",
		id: id ?? null,
		error: {
			code,
			message,
			...(data === undefined ? {} : { data }),
		},
	};
}

export class ReadOnlyInspectMcpServer {
	private readonly db: Pick<Client, "execute">;
	private readonly maxChars: number;

	constructor(options: { db: Pick<Client, "execute">; maxChars?: number }) {
		this.db = options.db;
		this.maxChars = Math.max(512, Math.floor(options.maxChars ?? MAX_MCP_RESPONSE_CHARS));
	}

	async handleMessage(message: JsonRpcMessage): Promise<Record<string, unknown> | null> {
		if (!message || typeof message !== "object" || !message.method) {
			return jsonRpcError(message?.id, -32600, "Invalid Request");
		}
		const { id, method, params } = message;
		if (method === "notifications/initialized" || method === "notifications/cancelled") {
			return null;
		}
		if (method === "initialize") {
			return jsonRpcResult(id, {
				protocolVersion: PROTOCOL_VERSION,
				capabilities: { tools: {} },
				serverInfo: {
					name: "quant-ai-readonly-inspect",
					version: "1.0.0",
				},
			});
		}
		if (method === "ping") {
			return jsonRpcResult(id, {});
		}
		if (method === "tools/list") {
			return jsonRpcResult(id, {
				tools: READ_ONLY_INSPECT_TOOLS.map((t) => ({
					name: t.name,
					description: t.description,
					inputSchema: t.inputSchema,
					annotations: t.annotations,
					_meta: { sideEffects: t.sideEffects },
				})),
			});
		}
		if (method === "tools/call") {
			const p = (params && typeof params === "object" ? params : {}) as Record<string, unknown>;
			const name = String(p.name || "");
			const args = (p.arguments && typeof p.arguments === "object" ? p.arguments : {}) as Record<string, unknown>;
			return this.executeTool(id, name, args);
		}
		return jsonRpcError(id, -32601, `Method not found: ${method}`, {
			execution: "not_started",
			effects: "none",
		});
	}

	private async executeTool(
		id: JsonRpcId | undefined,
		name: string,
		args: Record<string, unknown>,
	): Promise<Record<string, unknown>> {
		const def = READ_ONLY_INSPECT_TOOLS.find((t) => t.name === name);
		if (!def) {
			return jsonRpcError(id, -32602, `Unknown read-only inspection tool: ${name}`, {
				code: "unknown_tool",
				execution: "not_started",
				effects: "none",
			});
		}

		try {
			let payload: unknown;
			switch (name) {
				case "quant_inspect_system_health":
					payload = await this.inspectSystemHealth();
					break;
				case "quant_inspect_positions":
					payload = await this.inspectPositions(clampInt(args.limit, 50, 1, 100));
					break;
				case "quant_inspect_trades":
					payload = await this.inspectTrades({
						symbol: typeof args.symbol === "string" ? args.symbol.trim().toUpperCase() : undefined,
						limit: clampInt(args.limit, 20, 1, 100),
						offset: clampInt(args.offset, 0, 0, 10000),
					});
					break;
				case "quant_inspect_portfolio_audit":
					payload = await this.inspectPortfolioAudit({
						environment: typeof args.environment === "string" ? args.environment.trim() : undefined,
						limit: clampInt(args.limit, 10, 1, 50),
					});
					break;
				case "quant_inspect_backtest_runs":
					payload = await this.inspectBacktestRuns(clampInt(args.limit, 10, 1, 30));
					break;
				case "quant_inspect_rate_limit_fuses":
					payload = await this.inspectRateLimitFuses({
						activeOnly: Boolean(args.activeOnly),
						limit: clampInt(args.limit, 20, 1, 50),
					});
					break;
				default:
					throw new Error(`Unsupported tool: ${name}`);
			}

			const safePayload = redactSensitiveFields(payload);
			const text = JSON.stringify(safePayload);
			if (text.length > this.maxChars) {
				// 借鉴 TalyxTerminal：超限拒绝静默截断，返回明确 too_large 与分页指引
				const errPayload = {
					code: "too_large",
					execution: "completed",
					effects: "none",
					actualChars: text.length,
					maxChars: this.maxChars,
					hint: "响应超过 20,000 字符硬上限，请缩小 limit 或使用 offset 分页查询。",
				};
				return jsonRpcResult(id, {
					isError: true,
					content: [{ type: "text", text: JSON.stringify(errPayload) }],
				});
			}

			return jsonRpcResult(id, {
				isError: false,
				content: [{ type: "text", text }],
			});
		} catch (error) {
			const errPayload = {
				code: "inspect_failed",
				execution: "failed",
				effects: "none",
				message: error instanceof Error ? error.message : String(error),
			};
			return jsonRpcResult(id, {
				isError: true,
				content: [{ type: "text", text: JSON.stringify(errPayload) }],
			});
		}
	}

	private async inspectSystemHealth() {
		const configKeys = [
			"operation_mode",
			"runtime:OPERATION_SAFETY_MODE",
			"runtime:TRADING_LOOPS_ENABLED",
			"safety:account_halt",
			"safety:native_protection_failure",
			"runtime:AI_PORTFOLIO_EXPERIENCE_MODE",
		];
		const config: Record<string, unknown> = {};
		if (await tableExists(this.db, "system_config")) {
			const res = await this.db.execute({
				sql: `SELECT key, value, updated_at FROM system_config WHERE key IN (${configKeys.map(() => "?").join(",")})`,
				args: configKeys,
			});
			for (const row of res.rows as Array<Record<string, unknown>>) {
				const k = String(row.key);
				const v = String(row.value ?? "");
				config[k] = k.startsWith("safety:") ? safeJsonParse(v) : v;
			}
		}

		let latestAccount: Record<string, unknown> | null = null;
		if (process.env.TRADING_ACCOUNT_ID?.trim() && (await this.db.execute("PRAGMA table_info(account_history)")).rows.some(r => r.name === "environment")) {
			const acc = await this.db.execute({
				sql: "SELECT timestamp, total_value, available_cash, unrealized_pnl, return_percent FROM account_history WHERE environment=? ORDER BY unixepoch(timestamp) DESC,id DESC LIMIT 1",
				args: [quantEnvironment().id],
			});
			if (acc.rows.length > 0) latestAccount = acc.rows[0] as Record<string, unknown>;
		}

		const sqlite: Record<string, unknown> = {};
		for (const [pragma, col] of [
			["PRAGMA journal_mode", "journal_mode"],
			["PRAGMA auto_vacuum", "auto_vacuum"],
			["PRAGMA freelist_count", "freelist_count"],
			["PRAGMA page_count", "page_count"],
			["PRAGMA wal_autocheckpoint", "wal_autocheckpoint"],
		] as const) {
			try {
				const r = await this.db.execute(pragma);
				sqlite[col] = (r.rows[0] as Record<string, unknown> | undefined)?.[col] ?? null;
			} catch {
				sqlite[col] = null;
			}
		}

		return {
			observedAt: new Date().toISOString(),
			experienceMode: getExperienceMode(),
			config,
			latestAccount,
			sqlite,
		};
	}

	private async inspectPositions(limit: number) {
		const cryptoPositions: Array<Record<string, unknown>> = [];
		if (await tableExists(this.db, "positions")) {
			const res = await this.db.execute({
				sql: `SELECT position_uid, exchange, symbol, side, quantity, entry_price, current_price,
				             leverage, stop_loss, profit_target, unrealized_pnl, source, opened_at, intent_note
				      FROM positions
				      WHERE ABS(CAST(quantity AS REAL)) > 0
				      ORDER BY opened_at DESC LIMIT ?`,
				args: [limit],
			});
			for (const row of res.rows as Array<Record<string, unknown>>) {
				const side = String(row.side) === "short" ? "short" : "long";
				const nativeStop = row.stop_loss != null ? Number(row.stop_loss) : null;
				const softPrice = readSoftStopLoss(row.intent_note);
				const noteObj = safeJsonParse(row.intent_note);
				const softReason =
					noteObj && typeof noteObj === "object" && !Array.isArray(noteObj) && (noteObj as Record<string, unknown>).softStopReason
						? String((noteObj as Record<string, unknown>).softStopReason)
						: null;
				cryptoPositions.push({
					positionUid: row.position_uid ?? null,
					exchange: row.exchange ?? null,
					symbol: row.symbol,
					side,
					quantity: Number(row.quantity),
					entryPrice: Number(row.entry_price),
					currentPrice: row.current_price != null ? Number(row.current_price) : null,
					leverage: row.leverage != null ? Number(row.leverage) : null,
					nativeStopLoss: nativeStop,
					softStopLoss: softPrice,
					softStopReason: softReason,
					effectiveStopLoss: effectiveLocalStopPrice(side, nativeStop, row.intent_note),
					profitTarget: row.profit_target != null ? Number(row.profit_target) : null,
					unrealizedPnl: row.unrealized_pnl != null ? Number(row.unrealized_pnl) : null,
					source: row.source ?? null,
					openedAt: row.opened_at ?? null,
				});
			}
		}

		let equityRestingOrders = 0;
		if (await tableExists(this.db, "tokenized_stock_resting_orders")) {
			const r = await this.db.execute(
				"SELECT COUNT(*) AS n FROM tokenized_stock_resting_orders WHERE status IN ('submitting', 'resting', 'open')",
			);
			equityRestingOrders = Number((r.rows[0] as Record<string, unknown>)?.n ?? 0);
		}

		return {
			observedAt: new Date().toISOString(),
			cryptoPositionCount: cryptoPositions.length,
			cryptoPositions,
			activeEquityRestingOrderCount: equityRestingOrders,
		};
	}

	private async inspectTrades(opts: { symbol?: string; limit: number; offset: number }) {
		if (!(await tableExists(this.db, "trades"))) {
			return { total: 0, limit: opts.limit, offset: opts.offset, trades: [] };
		}
		const colsRes = await this.db.execute("PRAGMA table_info(trades)");
		const cols = new Set((colsRes.rows as Array<Record<string, unknown>>).map((r) => String(r.name)));
		const selectCols = [
			"id",
			"order_id",
			"symbol",
			"side",
			"type",
			"quantity",
			"price",
			"leverage",
			"pnl",
			"fee",
			"status",
			"timestamp",
			"order_source",
			"opened_strategy",
			"position_uid",
		].filter((c) => cols.has(c));

		const where = opts.symbol ? "WHERE UPPER(symbol) = ?" : "";
		const baseArgs = opts.symbol ? [opts.symbol] : [];
		const countRes = await this.db.execute({
			sql: `SELECT COUNT(*) AS n FROM trades ${where}`,
			args: baseArgs,
		});
		const total = Number((countRes.rows[0] as Record<string, unknown>)?.n ?? 0);
		const rowsRes = await this.db.execute({
			sql: `SELECT ${selectCols.join(", ")} FROM trades ${where} ORDER BY id DESC LIMIT ? OFFSET ?`,
			args: [...baseArgs, opts.limit, opts.offset],
		});

		return {
			total,
			limit: opts.limit,
			offset: opts.offset,
			trades: rowsRes.rows,
		};
	}

	private async inspectPortfolioAudit(opts: { environment?: string; limit: number }) {
		let recentCycles: Array<Record<string, unknown>> = [];
		let inferredEnv = opts.environment || "";
		if (await tableExists(this.db, "ai_portfolio_cycles")) {
			const colsRes = await this.db.execute("PRAGMA table_info(ai_portfolio_cycles)");
			const cols = new Set((colsRes.rows as Array<Record<string, unknown>>).map((r) => String(r.name)));
			const pick = ["id", "environment", "status", "reason", "stance", "created", "updated"].filter((c) =>
				cols.has(c),
			);
			const orderCol = cols.has("updated") ? "updated" : cols.has("created") ? "created" : "rowid";
			const res = await this.db.execute({
				sql: `SELECT ${pick.join(", ")} FROM ai_portfolio_cycles ORDER BY ${orderCol} DESC LIMIT ?`,
				args: [opts.limit],
			});
			recentCycles = res.rows as Array<Record<string, unknown>>;
			if (!inferredEnv && recentCycles[0]?.environment) {
				inferredEnv = String(recentCycles[0].environment);
			}
		}

		const standingLessons = inferredEnv
			? await getStandingExperienceLessons(this.db, inferredEnv)
			: [];

		return {
			observedAt: new Date().toISOString(),
			environment: inferredEnv || null,
			experienceMode: getExperienceMode(),
			standingLessonsCount: standingLessons.length,
			standingLessons,
			recentCycles,
		};
	}

	private async inspectBacktestRuns(limit: number) {
		if (!(await tableExists(this.db, "quant_lab_backtest_runs"))) {
			return { runs: [] };
		}
		const res = await this.db.execute({
			sql: `SELECT id, strategy, label, summary_json, applied_at, created_at
			      FROM quant_lab_backtest_runs
			      ORDER BY created_at DESC LIMIT ?`,
			args: [limit],
		});
		return {
			runs: (res.rows as Array<Record<string, unknown>>).map((r) => ({
				id: String(r.id),
				strategy: String(r.strategy),
				label: String(r.label || ""),
				summary: safeJsonParse(r.summary_json),
				appliedAt: r.applied_at ? String(r.applied_at) : null,
				createdAt: String(r.created_at),
			})),
		};
	}

	private async inspectRateLimitFuses(opts: { activeOnly: boolean; limit: number }) {
		const now = Date.now();
		const fuses = await listPersistedRateLimitFuses(this.db, {
			activeOnly: opts.activeOnly,
			now,
			limit: opts.limit,
		});
		return {
			observedAt: new Date(now).toISOString(),
			activeCount: fuses.filter((f) => f.retryAt > now).length,
			fuses: fuses.map((f) => ({
				...f,
				active: f.retryAt > now,
				remainingSeconds: Math.max(0, Math.ceil((f.retryAt - now) / 1000)),
			})),
		};
	}
}

export async function runReadOnlyInspectMcpStdio(dbUrl = process.env.DATABASE_URL || "file:./.voltagent/trading.db"): Promise<void> {
	const db = createClient({ url: dbUrl });
	const server = new ReadOnlyInspectMcpServer({ db });
	const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
	try {
		for await (const line of rl) {
			const trimmed = line.trim();
			if (!trimmed) continue;
			let response: Record<string, unknown> | null;
			try {
				const parsed = JSON.parse(trimmed) as JsonRpcMessage;
				response = await server.handleMessage(parsed);
			} catch (error) {
				response = jsonRpcError(null, -32700, "Parse error", {
					execution: "not_started",
					effects: "none",
					detail: error instanceof Error ? error.message : String(error),
				});
			}
			if (response) {
				process.stdout.write(`${JSON.stringify(response)}\n`);
			}
		}
	} finally {
		rl.close();
		db.close();
	}
}

const __filename = fileURLToPath(import.meta.url);
if (path.resolve(process.argv[1] || "") === __filename) {
	runReadOnlyInspectMcpStdio().catch((err) => {
		process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
		process.exit(1);
	});
}
