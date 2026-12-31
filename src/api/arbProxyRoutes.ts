/**
 * Main-App Read/Command Gateway Proxy for Isolated Arbitrage Execution (`/api/arb/*`).
 *
 * Isolation Rules (v2 Section 8.1 & 10.1 + Review Refinement #1):
 * - Main process (`3100`) NEVER reads isolated arbitrage API keys, NEVER opens `arb.db` directly,
 *   and NEVER mixes arbitrage state into `trading.db`.
 * - When `ARB_EXEC_URL` (strictly loopback `http://127.0.0.1:...`) & `ARB_IPC_SECRET` are configured,
 *   forwards ONLY allowlisted paths signed with HMAC-SHA256 IPC headers (`signIpcRequest`).
 * - When unconfigured (default safe state: `mode = "off"`), serves read-only `off` status and
 *   hard-rejects all mutating/execution requests with `403`.
 * - NEVER proxies arbitrary upstream URLs; NEVER exposes a browser endpoint to enable `live` mode.
 */

import { randomUUID } from "node:crypto";
import { type Context, Hono } from "hono";
import { buildDefaultFrozenStrategyRule } from "../arbExec/autoStrategy";
import { signIpcRequest } from "../arbExec/stepUpAuth";
import { ARB_CONFIRM_PHRASES, defaultRiskLimitsForMode } from "../arbExec/types";
import { DEFAULT_ARB_EGRESS_LIMITS } from "../arbExec/venueAdapters";

const MAX_PROXY_BODY_BYTES = 32_768;
const MAX_PROXY_RESP_BYTES = 524_288;
const PROXY_TIMEOUT_MS = 15_000;

class ProxyPayloadTooLargeError extends Error {}

async function readStreamBoundedText(stream: ReadableStream<Uint8Array> | null, fallbackText: () => Promise<string>, maxBytes: number): Promise<string> {
	if (!stream) {
		const txt = await fallbackText();
		if (Buffer.byteLength(txt, "utf8") > maxBytes) throw new ProxyPayloadTooLargeError("请求体过大");
		return txt;
	}
	const reader = stream.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			if (!value) continue;
			total += value.byteLength;
			if (total > maxBytes) {
				await reader.cancel().catch(() => {});
				throw new ProxyPayloadTooLargeError("请求体过大");
			}
			chunks.push(value);
		}
	} finally {
		reader.releaseLock();
	}
	return Buffer.concat(chunks.map((ch) => Buffer.from(ch.buffer, ch.byteOffset, ch.byteLength))).toString("utf8");
}

const ALLOWED_GET_PATTERNS = [
	/^\/status$/,
	/^\/bindings$/,
	/^\/positions$/,
	/^\/operations\/[a-zA-Z0-9_-]{4,64}$/,
	/^\/events$/,
	/^\/funding-ledger$/,
	/^\/conflicts$/,
	/^\/auto\/status$/,
	/^\/auto\/decisions$/,
	/^\/auto\/shadow-runs$/,
];

const ALLOWED_POST_PATTERNS = [
	/^\/auth\/step-up$/,
	/^\/bindings$/,
	/^\/positions\/preview$/,
	/^\/positions\/open$/,
	/^\/positions\/[a-zA-Z0-9_-]{4,64}\/(reduce|close|reconcile)$/,
	/^\/halt$/,
	/^\/recovery\/(verify|confirm)$/,
	/^\/conflicts\/[a-zA-Z0-9_-]{4,64}\/resolve$/,
	/^\/auto\/(evaluate|shadow-simulate|kill|config)$/,
	/^\/auto\/principal\/(issue|revoke)$/,
	/^\/auto\/recovery\/authorize$/,
];

function isLoopbackUrl(raw: string): boolean {
	try {
		const u = new URL(raw);
		return (u.protocol === "http:" || u.protocol === "https:")
			&& (u.hostname === "127.0.0.1" || u.hostname === "localhost" || u.hostname === "::1" || u.hostname === "[::1]");
	} catch {
		return false;
	}
}

export interface ArbProxyRoutesOptions {
	/** Optional loopback base URL of the isolated execution process (e.g. `http://127.0.0.1:3199`). */
	execBaseUrl?: string;
	/** Optional HMAC shared secret for loopback IPC. */
	ipcSecret?: string;
	/** Optional direct Hono app handler for in-process isolated testing (zero network socket needed). */
	directHandler?: (req: Request) => Promise<Response> | Response;
	resolveActor?: (c: Context) => string;
	isConfigReadOnly?: () => boolean;
}

function buildOfflineSafeStatus() {
	return {
		mode: "off" as const,
		isolatedProcessConnected: false,
		instanceId: null,
		writerEpoch: 0,
		dbPath: null,
		stepUpAuthConfigured: false,
		riskLimits: defaultRiskLimitsForMode("off"),
		halt: {
			halted: true,
			haltId: null,
			reason: "isolated_exec_service_offline_mode_off",
			triggeredBy: "system",
			triggeredAt: null,
			allowsNewRisk: false,
			allowsDeRiskAndReconcile: true,
		},
		egressBudget: {
			binance: { used: 0, limit: DEFAULT_ARB_EGRESS_LIMITS.binanceWeightPerMin, coolingDown: false, sharedFuseActive: false },
			okx: { used: 0, limit: DEFAULT_ARB_EGRESS_LIMITS.okxUnitsPerMin, coolingDown: false, sharedFuseActive: false },
			gate: { used: 0, limit: DEFAULT_ARB_EGRESS_LIMITS.gateUnitsPerMin, coolingDown: false, sharedFuseActive: false },
		},
		privateStreams: [],
		bindingsCount: 0,
		admittedBindingsCount: 0,
		activePositionsCount: 0,
		reconcilingUnknownCount: 0,
		openConflictsCount: 0,
		confirmPhrases: ARB_CONFIRM_PHRASES,
	};
}

function buildOfflineAutoStatus() {
	return {
		environment: "off" as const,
		autoEnabled: false,
		strategyMode: "off" as const,
		frozenReason: "isolated_exec_service_offline_mode_off",
		rule: buildDefaultFrozenStrategyRule("off"),
		recoveryAuth: {
			monitorAuthorized: false,
			manualDeriskAuthorized: false,
			autoNewRiskAuthorized: false,
			lastMonitorAuthorizedAt: null,
			lastManualDeriskAuthorizedAt: null,
			lastAutoNewRiskAuthorizedAt: null,
		},
		effectiveLimits: {
			maxNotionalPerLegUsdt: 0,
			maxActivePositions: 0,
			maxDailyLossUsdt: 0,
		},
		activePrincipals: [],
		updatedAt: new Date(0).toISOString(),
	};
}

export function createArbProxyRoutes(
	authorize: (context: Context) => Response | undefined,
	options: ArbProxyRoutesOptions = {},
) {
	const app = new Hono();
	const resolveActor = options.resolveActor ?? (() => "dashboard-admin");

	const getExecConfig = () => {
		const url = (options.execBaseUrl ?? process.env.ARB_EXEC_URL ?? "").trim().replace(/\/+$/, "");
		const secret = (options.ipcSecret ?? process.env.ARB_IPC_SECRET ?? "").trim();
		const hasRemote = Boolean(url && secret && isLoopbackUrl(url));
		const hasDirect = Boolean(options.directHandler && secret);
		return { url, secret, enabled: hasRemote || hasDirect, hasDirect };
	};

	// Hard deny browser mode switching at gateway level as well
	app.all("/mode*", (c) => {
		const denied = authorize(c);
		if (denied) return denied;
		return c.json({ success: false, code: "mode_switch_forbidden", message: "禁止通过前端接口开启或切换隔离套利实盘模式" }, 403);
	});

	app.all("*", async (c) => {
		const denied = authorize(c);
		if (denied) return denied;

		const url = new URL(c.req.url);
		// Strip `/api/arb` mount prefix to obtain relative sub-path
		const subPath = url.pathname.replace(/^\/api\/arb(?=\/|$)/, "") || "/";
		const method = c.req.method.toUpperCase();

		const isAllowed = method === "GET"
			? ALLOWED_GET_PATTERNS.some((re) => re.test(subPath))
			: method === "POST"
				? ALLOWED_POST_PATTERNS.some((re) => re.test(subPath))
				: false;
		if (!isAllowed) {
			return c.json({ success: false, code: "route_not_allowed", message: "隔离套利网关不允许访问该路径" }, 403);
		}

		// Read bounded request body via streaming reader BEFORE checking action-specific readonly rules (P0-9)
		let rawBody = "";
		if (method === "POST") {
			const len = Number(c.req.header("Content-Length"));
			if (Number.isFinite(len) && len > MAX_PROXY_BODY_BYTES) {
				return c.json({ success: false, code: "payload_too_large", message: "请求体过大" }, 413);
			}
			try {
				rawBody = await readStreamBoundedText(c.req.raw.body, () => c.req.text(), MAX_PROXY_BODY_BYTES);
			} catch (err) {
				if (err instanceof ProxyPayloadTooLargeError) {
					return c.json({ success: false, code: "payload_too_large", message: "请求体过大" }, 413);
				}
				return c.json({ success: false, code: "invalid_body", message: "读取请求体失败" }, 400);
			}
		}

		// Config read-only gate (P1-2): allow ONLY emergency halt/de-risk/reconcile/verify (and step-up strictly for halt/reduce/close)
		const isReadOnly = options.isConfigReadOnly
			? options.isConfigReadOnly()
			: (process.env.CONFIG_READ_ONLY === "true" || process.env.QUANT_CONFIG_READ_ONLY === "true");
		if (isReadOnly && method === "POST") {
			const emergencyPostAllowed = /^\/halt$/.test(subPath)
				|| /^\/auto\/kill$/.test(subPath)
				|| /^\/auto\/evaluate$/.test(subPath)
				|| /^\/positions\/[a-zA-Z0-9_-]{4,64}\/(reduce|close|reconcile)$/.test(subPath)
				|| /^\/recovery\/verify$/.test(subPath);
			let stepUpEmergencyAllowed = false;
			if (subPath === "/auth/step-up") {
				try {
					const parsed = JSON.parse(rawBody || "{}");
					stepUpEmergencyAllowed = ["halt", "reduce", "close", "auto_kill"].includes(String(parsed?.action || ""));
				} catch {
					stepUpEmergencyAllowed = false;
				}
			}
			if (!emergencyPostAllowed && !stepUpEmergencyAllowed) {
				return c.json({
					success: false,
					code: "config_read_only",
					message: "当前为配置只读态，仅允许应急熔断、冻结自动策略、减险、平仓与只读核验（禁止修改绑定、规则、主体、开仓、冲突决议或解除熔断）",
				}, 403);
			}
		}

		const cfg = getExecConfig();
		if (!cfg.enabled) {
			if (method === "GET") {
				if (/^\/operations\//.test(subPath)) {
					return c.json({ success: false, code: "operation_not_found", message: "操作任务不存在（隔离执行服务未启动）" }, 404);
				}
				c.header("Cache-Control", "no-store");
				const data = subPath === "/status"
					? buildOfflineSafeStatus()
					: (subPath === "/auto/status" ? buildOfflineAutoStatus() : []);
				return c.json({
					success: true,
					requestId: `req_${randomUUID().slice(0, 12)}`,
					contractVersion: 2,
					asOf: Date.now(),
					coverage: "complete",
					reasonCodes: ["isolated_exec_service_offline_mode_off"],
					data,
				});
			}
			return c.json({
				success: false,
				code: "isolated_exec_service_offline",
				message: "隔离套利执行服务未启用（当前默认关闭 mode=off），禁止执行写操作",
			}, 403);
		}

		const actor = resolveActor(c);
		const pathAndQuery = `${subPath}${url.search}`;
		const idemKey = c.req.header("Idempotency-Key") || "";
		const ipcHeaders = signIpcRequest(cfg.secret, method, pathAndQuery, actor, rawBody, Date.now(), idemKey);
		const forwardHeaders: Record<string, string> = {
			...ipcHeaders,
			Accept: "application/json",
		};
		if (method === "POST") {
			forwardHeaders["Content-Type"] = "application/json";
		}
		if (idemKey) forwardHeaders["Idempotency-Key"] = idemKey;
		const stepUpHdr = c.req.header("x-arb-step-up-token");
		if (stepUpHdr) forwardHeaders["x-arb-step-up-token"] = stepUpHdr;

		try {
			const targetUrl = cfg.hasDirect ? `http://127.0.0.1${pathAndQuery}` : `${cfg.url}${pathAndQuery}`;
			const reqInit: RequestInit = {
				method,
				headers: forwardHeaders,
				signal: AbortSignal.timeout(PROXY_TIMEOUT_MS),
				...(method === "POST" ? { body: rawBody } : {}),
			};
			const upstreamResp = cfg.hasDirect
				? await options.directHandler!(new Request(targetUrl, reqInit))
				: await fetch(targetUrl, reqInit);

			const text = await readStreamBoundedText(upstreamResp.body, () => upstreamResp.text(), MAX_PROXY_RESP_BYTES);
			c.header("Cache-Control", "no-store");
			return new Response(text, {
				status: upstreamResp.status,
				headers: {
					"Content-Type": upstreamResp.headers.get("Content-Type") || "application/json; charset=utf-8",
					"Cache-Control": "no-store",
				},
			});
		} catch (err) {
			if (err instanceof ProxyPayloadTooLargeError) {
				return c.json({ success: false, code: "upstream_response_too_large", message: "隔离执行服务响应超过安全限制" }, 502);
			}
			return c.json({
				success: false,
				code: "isolated_exec_unreachable",
				message: "隔离套利执行服务暂不可达，请核实独立进程状态或启用交易所侧人工接管",
			}, 503);
		}
	});

	return app;
}
