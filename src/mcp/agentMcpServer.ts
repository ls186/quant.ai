/**
 * Agent MCP 薄封装。
 *
 * 中文注释：MCP 只负责把 AI 工具请求转发到现有 Agent REST Gateway，
 * 不直接读取数据库、不接触交易所密钥，也不绕过 token/scope/audit/idempotency。
 */
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import path from "node:path";

type JsonRpcId = string | number | null;

interface JsonRpcMessage {
	jsonrpc?: string;
	id?: JsonRpcId;
	method?: string;
	params?: unknown;
}

interface McpToolDefinition {
	name: string;
	description: string;
	inputSchema: Record<string, unknown>;
}

interface AgentMcpServerOptions {
	baseUrl?: string;
	token?: string;
	timeoutMs?: number;
	fetchImpl?: typeof fetch;
}

interface AgentRequestOptions {
	query?: Record<string, unknown>;
	body?: unknown;
	idempotencyKey?: string;
	requiresToken?: boolean;
}

const PROTOCOL_VERSION = "2024-11-05";

const TOOLS: McpToolDefinition[] = [
	{
		name: "nof1_agent_health",
		description: "检查 nof1.ai Agent Gateway 健康状态。",
		inputSchema: objectSchema({}),
	},
	{
		name: "nof1_backtest_state",
		description: "读取智能回测运行状态、最近结果、StrategySpec 生命周期和后验摘要。",
		inputSchema: objectSchema({}),
	},
	{
		name: "nof1_scanner_direct_open_ranking",
		description: "读取 Scanner 直开组合排序状态，包含配置、排队候选、最近窗口和限制原因。",
		inputSchema: objectSchema({}),
	},
	{
		name: "nof1_backtest_history",
		description: "读取最近智能回测历史。",
		inputSchema: objectSchema({
			limit: numberProperty("返回条数，默认 10，最大 100。", 1, 100),
		}),
	},
	{
		name: "nof1_submit_backtest_job",
		description: "提交异步智能回测任务。该工具走 Agent B scope，不会自动应用参数。",
		inputSchema: objectSchema({
			config: {
				type: "object",
				description: "传给 /api/agent/v1/jobs/backtest 的 config 覆盖项。",
				additionalProperties: true,
			},
			idempotencyKey: {
				type: "string",
				description: "可选幂等键；相同请求体会返回同一个提交结果。",
			},
		}),
	},
	{
		name: "nof1_get_job",
		description: "读取 Agent 异步任务状态。",
		inputSchema: objectSchema(
			{
				jobId: {
					type: "string",
					description: "Agent jobId。",
				},
			},
			["jobId"],
		),
	},
	{
		name: "nof1_cancel_job",
		description: "取消当前 Agent token 拥有的 queued 异步任务，需要 B scope；运行中任务不会被伪取消。",
		inputSchema: objectSchema(
			{
				jobId: {
					type: "string",
					description: "Agent jobId。",
				},
			},
			["jobId"],
		),
	},
	{
		name: "nof1_retry_job",
		description: "重试当前 Agent token 拥有的 failed/cancelled/abandoned backtest job，需要 B scope；会创建新的异步任务。",
		inputSchema: objectSchema(
			{
				jobId: {
					type: "string",
					description: "Agent jobId。",
				},
			},
			["jobId"],
		),
	},
	{
		name: "nof1_wait_job",
		description: "轮询等待 Agent 异步任务结束，适合 MCP 客户端替代 SSE 进度流。",
		inputSchema: objectSchema(
			{
				jobId: {
					type: "string",
					description: "Agent jobId。",
				},
				timeoutMs: numberProperty("最长等待毫秒数，默认 120000，最大 600000。", 1000, 600000),
				intervalMs: numberProperty("轮询间隔毫秒数，默认 2000。", 500, 10000),
			},
			["jobId"],
		),
	},
	{
		name: "nof1_strategy_specs",
		description: "读取 StrategySpec 版本列表。",
		inputSchema: objectSchema({
			limit: numberProperty("返回条数，默认 50，最大 200。", 1, 200),
		}),
	},
	{
		name: "nof1_strategy_spec",
		description: "读取单个 StrategySpec 详情，可使用 id 或 spec_hash。",
		inputSchema: objectSchema(
			{
				id: {
					type: "string",
					description: "StrategySpec id 或 spec_hash。",
				},
			},
			["id"],
		),
	},
	{
		name: "nof1_strategy_spec_applications",
		description: "读取 StrategySpec 应用记录。",
		inputSchema: objectSchema({
			limit: numberProperty("返回条数，默认 50，最大 200。", 1, 200),
		}),
	},
	{
		name: "nof1_strategy_spec_lifecycle",
		description: "读取 StrategySpec 应用窗口生命周期表现，优先使用逐笔强关联记录。",
		inputSchema: objectSchema({
			limit: numberProperty("返回条数，默认 20，最大 100。", 1, 100),
		}),
	},
	{
		name: "nof1_strategy_spec_comparison",
		description: "读取 StrategySpec 跨版本对比表现，包含最近回测、应用次数、强归因交易和信号后验。",
		inputSchema: objectSchema({
			limit: numberProperty("返回条数，默认 30，最大 100。", 1, 100),
		}),
	},
	{
		name: "nof1_reflection_summary",
		description: "读取信号后验摘要。",
		inputSchema: objectSchema({
			limit: numberProperty("样本上限，默认 500，最大 5000。", 1, 5000),
		}),
	},
	{
		name: "nof1_run_reflection",
		description: "触发信号后验重算。该工具走 Agent B scope。",
		inputSchema: objectSchema({
			horizonMinutes: numberProperty("后验窗口分钟数，默认由服务端决定。", 5, 1440),
			limit: numberProperty("重算样本上限。", 1, 1000),
			overwrite: {
				type: "boolean",
				description: "是否覆盖刷新已有后验，默认 true。",
			},
		}),
	},
];

function objectSchema(
	properties: Record<string, unknown>,
	required: string[] = [],
): Record<string, unknown> {
	return {
		type: "object",
		properties,
		required,
		additionalProperties: false,
	};
}

function numberProperty(description: string, minimum: number, maximum: number): Record<string, unknown> {
	return {
		type: "number",
		description,
		minimum,
		maximum,
	};
}

function normalizeBaseUrl(value: string | undefined): string {
	const raw = String(value || "http://localhost:3100").trim().replace(/\/+$/, "");
	return raw || "http://localhost:3100";
}

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
	const parsed = Math.floor(Number(value));
	if (!Number.isFinite(parsed)) return fallback;
	return Math.max(min, Math.min(max, parsed));
}

function stringifyForMcp(value: unknown): string {
	return JSON.stringify(value, null, 2);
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

export class AgentMcpServer {
	private readonly baseUrl: string;
	private readonly token: string;
	private readonly timeoutMs: number;
	private readonly fetchImpl: typeof fetch;

	constructor(options: AgentMcpServerOptions = {}) {
		this.baseUrl = normalizeBaseUrl(options.baseUrl || process.env.NOF1_AGENT_MCP_BASE_URL || process.env.NOF1_AGENT_BASE_URL);
		this.token = String(options.token || process.env.NOF1_AGENT_MCP_TOKEN || process.env.AGENT_API_TOKEN || "").trim();
		this.timeoutMs = clampInt(options.timeoutMs || process.env.NOF1_AGENT_MCP_TIMEOUT_MS, 30_000, 1000, 300_000);
		this.fetchImpl = options.fetchImpl || globalThis.fetch;
	}

	async handleMessage(message: JsonRpcMessage): Promise<Record<string, unknown> | undefined> {
		const method = String(message.method || "");
		if (!method) return jsonRpcError(message.id, -32600, "无效 JSON-RPC 请求：缺少 method");

		if (message.id === undefined && method.startsWith("notifications/")) return undefined;

		try {
			switch (method) {
				case "initialize":
					return jsonRpcResult(message.id, {
						protocolVersion: PROTOCOL_VERSION,
						capabilities: {
							tools: {},
						},
						serverInfo: {
							name: "open-nof1-agent-mcp",
							version: "0.1.0",
						},
						instructions: "通过现有 Agent REST Gateway 调用 nof1.ai 研究与回测能力；不会提供实盘下单工具。",
					});
				case "ping":
					return jsonRpcResult(message.id, {});
				case "tools/list":
					return jsonRpcResult(message.id, { tools: TOOLS });
				case "tools/call":
					return jsonRpcResult(message.id, await this.callTool(asToolCallParams(message.params)));
				default:
					return jsonRpcError(message.id, -32601, `不支持的 MCP 方法：${method}`);
			}
		} catch (error: unknown) {
			return jsonRpcError(message.id, -32603, errorMessage(error));
		}
	}

	private async callTool(params: { name?: string; arguments?: Record<string, unknown> }) {
		const name = String(params.name || "");
		const args = params.arguments || {};
		try {
			const result = await this.dispatchTool(name, args);
			return {
				content: [{ type: "text", text: stringifyForMcp(result) }],
			};
		} catch (error: unknown) {
			return {
				isError: true,
				content: [{ type: "text", text: errorMessage(error) }],
			};
		}
	}

	private async dispatchTool(name: string, args: Record<string, unknown>) {
		switch (name) {
			case "nof1_agent_health":
				return this.agentRequest("GET", "/api/agent/v1/health", { requiresToken: false });
			case "nof1_backtest_state":
				return this.agentRequest("GET", "/api/agent/v1/backtest/state", { requiresToken: true });
			case "nof1_scanner_direct_open_ranking":
				return this.agentRequest("GET", "/api/agent/v1/scanner/direct-open-ranking", { requiresToken: true });
			case "nof1_backtest_history":
				return this.agentRequest("GET", "/api/agent/v1/backtest/history", {
					requiresToken: true,
					query: { limit: clampInt(args.limit, 10, 1, 100) },
				});
			case "nof1_submit_backtest_job":
				return this.agentRequest("POST", "/api/agent/v1/jobs/backtest", {
					requiresToken: true,
					body: { config: isPlainObject(args.config) ? args.config : {} },
					idempotencyKey: stringOrUndefined(args.idempotencyKey),
				});
			case "nof1_get_job": {
				const jobId = String(args.jobId || "").trim();
				if (!jobId) throw new Error("jobId 必填");
				return this.agentRequest("GET", `/api/agent/v1/jobs/${encodeURIComponent(jobId)}`, { requiresToken: true });
			}
			case "nof1_cancel_job": {
				const jobId = String(args.jobId || "").trim();
				if (!jobId) throw new Error("jobId 必填");
				return this.agentRequest("POST", `/api/agent/v1/jobs/${encodeURIComponent(jobId)}/cancel`, { requiresToken: true });
			}
			case "nof1_retry_job": {
				const jobId = String(args.jobId || "").trim();
				if (!jobId) throw new Error("jobId 必填");
				return this.agentRequest("POST", `/api/agent/v1/jobs/${encodeURIComponent(jobId)}/retry`, { requiresToken: true });
			}
			case "nof1_wait_job": {
				const jobId = String(args.jobId || "").trim();
				if (!jobId) throw new Error("jobId 必填");
				return this.waitForJob(
					jobId,
					clampInt(args.timeoutMs, 120_000, 1000, 600_000),
					clampInt(args.intervalMs, 2000, 500, 10_000),
				);
			}
			case "nof1_strategy_specs":
				return this.agentRequest("GET", "/api/agent/v1/strategy-specs", {
					requiresToken: true,
					query: { limit: clampInt(args.limit, 50, 1, 200) },
				});
			case "nof1_strategy_spec": {
				const id = String(args.id || "").trim();
				if (!id) throw new Error("id 必填");
				return this.agentRequest("GET", `/api/agent/v1/strategy-specs/${encodeURIComponent(id)}`, { requiresToken: true });
			}
			case "nof1_strategy_spec_applications":
				return this.agentRequest("GET", "/api/agent/v1/strategy-spec-applications", {
					requiresToken: true,
					query: { limit: clampInt(args.limit, 50, 1, 200) },
				});
			case "nof1_strategy_spec_lifecycle":
				return this.agentRequest("GET", "/api/agent/v1/strategy-spec-lifecycle", {
					requiresToken: true,
					query: { limit: clampInt(args.limit, 20, 1, 100) },
				});
			case "nof1_strategy_spec_comparison":
				return this.agentRequest("GET", "/api/agent/v1/strategy-spec-comparison", {
					requiresToken: true,
					query: { limit: clampInt(args.limit, 30, 1, 100) },
				});
			case "nof1_reflection_summary":
				return this.agentRequest("GET", "/api/agent/v1/reflection/summary", {
					requiresToken: true,
					query: { limit: clampInt(args.limit, 500, 1, 5000) },
				});
			case "nof1_run_reflection":
				return this.agentRequest("POST", "/api/agent/v1/reflection/run", {
					requiresToken: true,
					body: {
						horizonMinutes: args.horizonMinutes === undefined ? undefined : clampInt(args.horizonMinutes, 60, 5, 1440),
						limit: args.limit === undefined ? undefined : clampInt(args.limit, 200, 1, 1000),
						overwrite: args.overwrite !== false,
					},
				});
			default:
				throw new Error(`未知工具：${name}`);
		}
	}

	private async waitForJob(jobId: string, timeoutMs: number, intervalMs: number) {
		const startedAt = Date.now();
		let polls = 0;
		let lastResponse: unknown = null;
		let lastProgressSignature = "";
		const progressEvents: Array<Record<string, unknown>> = [];
		while (Date.now() - startedAt <= timeoutMs) {
			polls += 1;
			lastResponse = await this.agentRequest("GET", `/api/agent/v1/jobs/${encodeURIComponent(jobId)}`, { requiresToken: true });
			const responseRecord = isPlainObject(lastResponse) ? lastResponse : {};
			const job = isPlainObject(responseRecord.job) ? responseRecord.job : {};
			const status = String(job.status || "").toLowerCase();
			const progressEvent = buildJobProgressEvent(job, polls, Date.now() - startedAt);
			const progressSignature = JSON.stringify({
				status: progressEvent.status,
				progress: progressEvent.progress ?? null,
				error: progressEvent.error ?? null,
				finishedAt: progressEvent.finishedAt ?? null,
			});
			if (progressSignature !== lastProgressSignature) {
				progressEvents.push(progressEvent);
				lastProgressSignature = progressSignature;
				if (progressEvents.length > 25) progressEvents.shift();
			}
			if (isTerminalJobStatus(status)) {
				return {
					success: true,
					terminal: true,
					polls,
					elapsedMs: Date.now() - startedAt,
					progressEvents,
					lastProgress: progressEvents.at(-1) || null,
					...(lastResponse as Record<string, unknown>),
				};
			}
			await sleep(intervalMs);
		}
		return {
			success: false,
			timeout: true,
			terminal: false,
			polls,
			elapsedMs: Date.now() - startedAt,
			progressEvents,
			lastProgress: progressEvents.at(-1) || null,
			lastResponse,
		};
	}

	private async agentRequest(method: "GET" | "POST", pathName: string, options: AgentRequestOptions = {}) {
		if (!this.fetchImpl) throw new Error("当前 Node.js 运行时缺少 fetch，请使用 Node.js 20+");
		if (options.requiresToken !== false && !this.token) {
			throw new Error("缺少 Agent token，请设置 NOF1_AGENT_MCP_TOKEN 或 AGENT_API_TOKEN。");
		}
		const url = new URL(`${this.baseUrl}${pathName}`);
		for (const [key, value] of Object.entries(options.query || {})) {
			if (value === undefined || value === null || value === "") continue;
			url.searchParams.set(key, String(value));
		}

		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), this.timeoutMs);
		try {
			const headers: Record<string, string> = { Accept: "application/json" };
			if (options.requiresToken !== false && this.token) headers.Authorization = `Bearer ${this.token}`;
			if (options.idempotencyKey) headers["Idempotency-Key"] = options.idempotencyKey;
			const hasBody = method !== "GET" && options.body !== undefined;
			if (hasBody) headers["Content-Type"] = "application/json";
			const response = await this.fetchImpl(url, {
				method,
				headers,
				body: hasBody ? JSON.stringify(pruneUndefined(options.body)) : undefined,
				signal: controller.signal,
			});
			const text = await response.text();
			const body = parseJson(text);
			if (!response.ok) {
				throw new Error(`Agent REST ${method} ${url.pathname} 返回 ${response.status}: ${text.slice(0, 800)}`);
			}
			return body;
		} finally {
			clearTimeout(timer);
		}
	}
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return !!value && typeof value === "object" && !Array.isArray(value);
}

function buildJobProgressEvent(job: Record<string, unknown>, poll: number, elapsedMs: number): Record<string, unknown> {
	return {
		poll,
		elapsedMs,
		status: String(job.status || ""),
		...(job.progress === undefined ? {} : { progress: job.progress }),
		...(job.error === undefined || job.error === null || job.error === "" ? {} : { error: job.error }),
		...(job.finishedAt === undefined || job.finishedAt === null || job.finishedAt === "" ? {} : { finishedAt: job.finishedAt }),
	};
}

function asToolCallParams(value: unknown): { name?: string; arguments?: Record<string, unknown> } {
	if (!isPlainObject(value)) return {};
	const args = isPlainObject(value.arguments) ? value.arguments : {};
	return {
		name: typeof value.name === "string" ? value.name : undefined,
		arguments: args,
	};
}

function errorMessage(error: unknown): string {
	if (error instanceof Error) return error.message;
	return String(error);
}

function stringOrUndefined(value: unknown): string | undefined {
	const text = String(value || "").trim();
	return text || undefined;
}

function isTerminalJobStatus(status: string): boolean {
	return ["succeeded", "failed", "cancelled", "canceled", "abandoned"].includes(status);
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

function pruneUndefined(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(pruneUndefined);
	if (!isPlainObject(value)) return value;
	return Object.fromEntries(
		Object.entries(value)
			.filter(([, item]) => item !== undefined)
			.map(([key, item]) => [key, pruneUndefined(item)]),
	);
}

function parseJson(text: string): unknown {
	if (!text) return null;
	try {
		return JSON.parse(text);
	} catch {
		return text;
	}
}

export async function startAgentMcpStdioServer(options: AgentMcpServerOptions = {}): Promise<void> {
	const server = new AgentMcpServer(options);
	const rl = createInterface({
		input: process.stdin,
		crlfDelay: Number.POSITIVE_INFINITY,
	});
	for await (const line of rl) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		try {
			const message = JSON.parse(trimmed) as JsonRpcMessage;
			const response = await server.handleMessage(message);
			if (response) process.stdout.write(`${JSON.stringify(response)}\n`);
		} catch (error: unknown) {
			const response = jsonRpcError(null, -32700, `JSON 解析失败：${errorMessage(error)}`);
			process.stdout.write(`${JSON.stringify(response)}\n`);
		}
	}
}

const currentFile = fileURLToPath(import.meta.url);
const invokedFile = process.argv[1] ? path.resolve(process.argv[1]) : "";

if (invokedFile && path.resolve(currentFile) === invokedFile) {
	startAgentMcpStdioServer().catch((error) => {
		process.stderr.write(`Agent MCP server 启动失败：${errorMessage(error)}\n`);
		process.exit(1);
	});
}
