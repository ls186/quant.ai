/**
 * Standalone Isolated Arbitrage Execution HTTP Service (Loopback / Unix-Socket HMAC IPC).
 *
 * Security boundaries (v2 Section 8.1 & 10.1 + Review Refinement #1):
 * - Runs as an independent process bound strictly to loopback (`127.0.0.1`) or local Unix socket.
 * - Rejects EVERY request lacking a valid HMAC-SHA256 IPC signature (`IpcHmacVerifier`).
 * - NEVER reads main `.env`, NEVER opens `trading.db`, NEVER returns raw secrets or upstream error bodies.
 * - NO route exists to flip `mode` to `"live"` from a browser — mode is strictly process-deployment locked.
 * - Bounded request body size (`413`), uniform envelope (`requestId, contractVersion, asOf, coverage, reasonCodes, data`).
 */

import { randomUUID } from "node:crypto";
import { type Context, Hono } from "hono";
import {
	ArbAutoStrategyController,
	type ArbAutoCandidateInput,
	type ArbExitArbitrationInput,
	arbitrateArbExitPriority,
	type ShadowHoldoutSample,
	validateCandidateInput,
	validateFrozenStrategyRule,
} from "./autoStrategy";
import { ArbExecError, type ArbExecutionEngine } from "./executionEngine";
import { IpcHmacVerifier, StepUpAuthError } from "./stepUpAuth";
import type {
	ArbAccountProofInput,
	ArbAutoPrincipalAction,
	ArbAutoRecoveryLevel,
	ArbAutoStrategyMode,
	ArbHighRiskAction,
	FrozenArbStrategyRule,
} from "./types";

const MAX_ARB_BODY_BYTES = 32_768;

class ArbBodyTooLargeError extends Error {}

async function readBoundedText(c: Context, maxBytes = MAX_ARB_BODY_BYTES): Promise<string> {
	const contentLen = Number(c.req.header("Content-Length"));
	if (Number.isFinite(contentLen) && contentLen > maxBytes) {
		throw new ArbBodyTooLargeError("请求体过大");
	}
	const bodyStream = c.req.raw.body;
	if (!bodyStream) {
		const txt = await c.req.text();
		if (Buffer.byteLength(txt, "utf8") > maxBytes) throw new ArbBodyTooLargeError("请求体过大");
		return txt;
	}
	const reader = bodyStream.getReader();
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
				throw new ArbBodyTooLargeError("请求体过大");
			}
			chunks.push(value);
		}
	} finally {
		reader.releaseLock();
	}
	return Buffer.concat(chunks.map((ch) => Buffer.from(ch.buffer, ch.byteOffset, ch.byteLength))).toString("utf8");
}

function okEnvelope(c: Context, data: unknown, status: 200 | 201 | 202 = 200, reasonCodes: string[] = []) {
	c.header("Cache-Control", "no-store");
	return c.json({
		success: true,
		requestId: `req_${randomUUID().slice(0, 12)}`,
		contractVersion: 2,
		asOf: Date.now(),
		coverage: "complete",
		reasonCodes,
		data,
	}, status);
}

function errorEnvelope(c: Context, err: unknown) {
	if (err instanceof ArbBodyTooLargeError) {
		return c.json({ success: false, code: "payload_too_large", message: "请求体超过大小限制" }, 413);
	}
	if (err instanceof StepUpAuthError) {
		return c.json({ success: false, code: "step_up_auth_failed", message: err.message }, err.status);
	}
	if (err instanceof ArbExecError) {
		return c.json({ success: false, code: err.code, message: err.message }, err.status);
	}
	return c.json({ success: false, code: "internal_error", message: "隔离执行服务处理失败" }, 500);
}

export interface ArbExecServerOptions {
	engine: ArbExecutionEngine;
	ipcSecret: string;
	autoController?: ArbAutoStrategyController;
	nowMs?: () => number;
}

/**
 * Create the HMAC-protected Hono app for the isolated arbitrage execution service.
 */
export function createArbExecServerApp(options: ArbExecServerOptions) {
	const app = new Hono();
	const engine = options.engine;
	const autoController = options.autoController
		?? (!engine.hasAutoPrincipalVerifier() ? new ArbAutoStrategyController({ engine, nowMs: options.nowMs }) : null);
	const verifier = new IpcHmacVerifier(options.ipcSecret, options.nowMs);

	// Mandatory HMAC IPC middleware on ALL routes (reads raw body once and stores parsed text on context)
	app.use("*", async (c, next) => {
		let rawBody = "";
		if (!["GET", "HEAD"].includes(c.req.method.toUpperCase())) {
			try {
				rawBody = await readBoundedText(c);
			} catch (err) {
				return errorEnvelope(c, err);
			}
		}
		const url = new URL(c.req.url);
		const pathAndQuery = `${url.pathname}${url.search}`;
		const check = verifier.verify({
			method: c.req.method,
			pathAndQuery,
			headers: {
				ts: c.req.header("x-arb-ipc-ts"),
				nonce: c.req.header("x-arb-ipc-nonce"),
				actor: c.req.header("x-arb-ipc-actor"),
				sig: c.req.header("x-arb-ipc-sig"),
				idempotencyKey: c.req.header("Idempotency-Key"),
			},
			rawBody,
		});
		if (!check.ok) {
			return c.json({ success: false, code: check.reason, message: "IPC 签名校验未通过" }, check.status);
		}
		c.set("ipcActor" as never, check.actor as never);
		c.set("rawBody" as never, rawBody as never);
		await next();
	});

	const getActor = (c: Context) => String(c.get("ipcActor" as never) || "unknown");
	const parseBody = (c: Context): Record<string, unknown> => {
		const raw = String(c.get("rawBody" as never) || "").trim();
		if (!raw) return {};
		let parsed: unknown;
		try {
			parsed = JSON.parse(raw);
		} catch {
			throw new ArbExecError("请求体必须为合法 JSON 对象", 400, "invalid_json");
		}
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
			throw new ArbExecError("请求体必须为 JSON 对象", 400, "invalid_json_object");
		}
		return parsed as Record<string, unknown>;
	};

	// Hard deny any mode-switching / arbitrary proxy attempts from client/browser
	app.all("/mode*", (c) => c.json({ success: false, code: "mode_switch_forbidden", message: "禁止通过接口切换隔离执行模式（须由服务端独立部署清单变更）" }, 403));

	// =========================================================================
	// READ ROUTES (REDACTED, MINIMAL PRIVILEGE)
	// =========================================================================
	app.get("/status", async (c) => {
		try {
			return okEnvelope(c, await engine.getStatus());
		} catch (err) {
			return errorEnvelope(c, err);
		}
	});

	app.get("/bindings", async (c) => {
		try {
			return okEnvelope(c, await engine.getBindings());
		} catch (err) {
			return errorEnvelope(c, err);
		}
	});

	app.get("/positions", async (c) => {
		try {
			const limit = Number(c.req.query("limit") ?? 50);
			return okEnvelope(c, await engine.listPositions(Number.isFinite(limit) ? limit : 50));
		} catch (err) {
			return errorEnvelope(c, err);
		}
	});

	app.get("/operations/:id", async (c) => {
		try {
			const op = await engine.getOperation(c.req.param("id"));
			if (!op) return c.json({ success: false, code: "operation_not_found", message: "操作任务不存在" }, 404);
			return okEnvelope(c, op);
		} catch (err) {
			return errorEnvelope(c, err);
		}
	});

	app.get("/events", async (c) => {
		try {
			const limit = Number(c.req.query("limit") ?? 60);
			return okEnvelope(c, await engine.listEvents(Number.isFinite(limit) ? limit : 60));
		} catch (err) {
			return errorEnvelope(c, err);
		}
	});

	app.get("/funding-ledger", async (c) => {
		try {
			const limit = Number(c.req.query("limit") ?? 60);
			return okEnvelope(c, await engine.listFundingLedger(Number.isFinite(limit) ? limit : 60));
		} catch (err) {
			return errorEnvelope(c, err);
		}
	});

	app.get("/conflicts", async (c) => {
		try {
			const onlyOpen = c.req.query("status") === "open" ? "open" : undefined;
			return okEnvelope(c, await engine.listConflicts(onlyOpen));
		} catch (err) {
			return errorEnvelope(c, err);
		}
	});

	// =========================================================================
	// STEP-UP AUTH (60s SINGLE-ACTION TOKEN)
	// =========================================================================
	app.post("/auth/step-up", async (c) => {
		try {
			const body = parseBody(c);
			const allowedActions = new Set<ArbHighRiskAction>([
				"open",
				"reduce",
				"close",
				"halt",
				"recovery_confirm",
				"binding_save",
				"conflict_resolve",
				"auto_kill",
				"auto_config",
				"auto_principal_issue",
				"auto_principal_revoke",
				"auto_recovery_monitor",
				"auto_recovery_manual_derisk",
				"auto_recovery_new_risk",
			]);
			const action = String(body.action || "") as ArbHighRiskAction;
			if (!allowedActions.has(action)) {
				throw new ArbExecError("不支持的二次认证动作类型", 400, "invalid_step_up_action");
			}
			const issued = engine.stepUpAuth.issueStepUpToken({
				password: String(body.password || ""),
				operatorId: getActor(c),
				action,
				targetScope: typeof body.targetScope === "string" ? body.targetScope : "*",
			});
			return okEnvelope(c, {
				stepUpToken: issued.token,
				action: issued.claims.action,
				targetScope: issued.claims.targetScope,
				expiresAt: issued.claims.expiresAt,
			});
		} catch (err) {
			return errorEnvelope(c, err);
		}
	});

	// =========================================================================
	// ACCOUNT BINDINGS, PREVIEW, IDEMPOTENT EXECUTION, HALT & RECOVERY
	// =========================================================================
	app.post("/bindings", async (c) => {
		try {
			const body = parseBody(c);
			const probeExchange = typeof body.probeExchange === "string" && ["binance", "okx", "gate"].includes(body.probeExchange)
				? body.probeExchange as "binance" | "okx" | "gate"
				: undefined;
			// P0-R2-2: Hard server-route guard — live mode NEVER accepts unprobed client `proof`!
			if (engine.mode === "live" && !probeExchange) {
				throw new ArbExecError(
					"实盘模式严禁接受未探活的客户端自证绑定，必须通过 probeExchange 触发服务端隔离探针核验",
					403,
					"live_requires_server_proof_probe",
				);
			}
			// Runtime schema guard (P0-1): never crash 500 on malformed/null proof
			if (body.proof !== undefined) {
				if (!body.proof || typeof body.proof !== "object" || Array.isArray(body.proof)) {
					throw new ArbExecError("proof 必须为合法对象", 400, "invalid_proof_object");
				}
				const pr = body.proof as Record<string, unknown>;
				if (!pr.permissions || typeof pr.permissions !== "object" || Array.isArray(pr.permissions)) {
					throw new ArbExecError("proof.permissions 缺失或格式无效", 400, "invalid_proof_permissions");
				}
				if (!["binance", "okx", "gate"].includes(String(pr.exchange))) {
					throw new ArbExecError("proof.exchange 仅支持 binance / okx / gate", 400, "invalid_proof_exchange");
				}
			}
			const res = await engine.saveAccountBinding({
				operatorId: getActor(c),
				stepUpToken: String(body.stepUpToken || c.req.header("x-arb-step-up-token") || ""),
				confirmPhrase: String(body.confirmPhrase || ""),
				proof: body.proof as ArbAccountProofInput | undefined,
				probeExchange,
				probeAccountAlias: typeof body.probeAccountAlias === "string" ? body.probeAccountAlias : undefined,
			});
			return okEnvelope(c, res, 200, res.reasons);
		} catch (err) {
			return errorEnvelope(c, err);
		}
	});

	app.post("/positions/preview", async (c) => {
		try {
			const body = parseBody(c);
			if (!body.sizingInput || typeof body.sizingInput !== "object" || Array.isArray(body.sizingInput)) {
				throw new ArbExecError("缺少合法的 sizingInput 对象", 400, "invalid_sizing_input");
			}
			const si = body.sizingInput as Record<string, unknown>;
			if (!si.longSpec || typeof si.longSpec !== "object" || !si.shortSpec || typeof si.shortSpec !== "object") {
				throw new ArbExecError("sizingInput 缺少 longSpec 或 shortSpec", 400, "invalid_sizing_specs");
			}
			const plan = await engine.createExecutionPlan({
				operatorId: getActor(c),
				role: "operator",
				planOrigin: typeof body.planOrigin === "string" ? body.planOrigin : undefined,
				sizingInput: body.sizingInput as never,
			});
			return okEnvelope(c, plan);
		} catch (err) {
			return errorEnvelope(c, err);
		}
	});

	app.post("/positions/open", async (c) => {
		try {
			const body = parseBody(c);
			const idemKey = String(c.req.header("Idempotency-Key") || body.idempotencyKey || "");
			// P0-1: NEVER forward untrusted client-supplied `latestQuote` to engine!
			const res = await engine.submitOpenPosition({
				operatorId: getActor(c),
				idempotencyKey: idemKey,
				planToken: String(body.planToken || ""),
				stepUpToken: String(body.stepUpToken || c.req.header("x-arb-step-up-token") || ""),
				confirmPhrase: String(body.confirmPhrase || ""),
			});
			return okEnvelope(c, res, 202);
		} catch (err) {
			return errorEnvelope(c, err);
		}
	});

	app.post("/positions/:id/reduce", async (c) => {
		try {
			const body = parseBody(c);
			const idemKey = String(c.req.header("Idempotency-Key") || body.idempotencyKey || "");
			const res = await engine.submitReduceExcessLeg({
				operatorId: getActor(c),
				idempotencyKey: idemKey,
				positionId: c.req.param("id"),
				stepUpToken: String(body.stepUpToken || c.req.header("x-arb-step-up-token") || ""),
				confirmPhrase: String(body.confirmPhrase || ""),
				protectiveLimitPrice: String(body.protectiveLimitPrice || ""),
			});
			return okEnvelope(c, res, 202);
		} catch (err) {
			return errorEnvelope(c, err);
		}
	});

	app.post("/positions/:id/close", async (c) => {
		try {
			const body = parseBody(c);
			const idemKey = String(c.req.header("Idempotency-Key") || body.idempotencyKey || "");
			const res = await engine.submitClosePosition({
				operatorId: getActor(c),
				idempotencyKey: idemKey,
				positionId: c.req.param("id"),
				stepUpToken: String(body.stepUpToken || c.req.header("x-arb-step-up-token") || ""),
				confirmPhrase: String(body.confirmPhrase || ""),
				longCloseLimitPrice: String(body.longCloseLimitPrice || ""),
				shortCloseLimitPrice: String(body.shortCloseLimitPrice || ""),
			});
			return okEnvelope(c, res, 202);
		} catch (err) {
			return errorEnvelope(c, err);
		}
	});

	app.post("/positions/:id/reconcile", async (c) => {
		try {
			const body = parseBody(c);
			const pos = await engine.reconcilePosition(c.req.param("id"), {
				finalizeAccountingIfClean: Boolean(body.finalizeAccountingIfClean),
			});
			return okEnvelope(c, pos);
		} catch (err) {
			return errorEnvelope(c, err);
		}
	});

	app.post("/halt", async (c) => {
		try {
			const body = parseBody(c);
			const state = await engine.triggerHalt({
				operatorId: getActor(c),
				reason: String(body.reason || "operator_manual_halt"),
				stepUpToken: String(body.stepUpToken || c.req.header("x-arb-step-up-token") || ""),
				confirmPhrase: String(body.confirmPhrase || ""),
			});
			return okEnvelope(c, state);
		} catch (err) {
			return errorEnvelope(c, err);
		}
	});

	app.post("/recovery/verify", async (c) => {
		try {
			const res = await engine.verifyRecovery(getActor(c));
			return okEnvelope(c, res, 200, res.blockingReasons);
		} catch (err) {
			return errorEnvelope(c, err);
		}
	});

	app.post("/recovery/confirm", async (c) => {
		try {
			const body = parseBody(c);
			const state = await engine.confirmRecovery({
				operatorId: getActor(c),
				recoveryVerifyToken: String(body.recoveryVerifyToken || ""),
				stepUpToken: String(body.stepUpToken || c.req.header("x-arb-step-up-token") || ""),
				confirmPhrase: String(body.confirmPhrase || ""),
				rootCauseNote: String(body.rootCauseNote || ""),
			});
			return okEnvelope(c, state);
		} catch (err) {
			return errorEnvelope(c, err);
		}
	});

	app.post("/conflicts/:id/resolve", async (c) => {
		try {
			const body = parseBody(c);
			const resolution = body.resolution === "resolved_accept_amendment"
				? "resolved_accept_amendment"
				: "resolved_keep_existing";
			const resolved = await engine.resolveConflict({
				operatorId: getActor(c),
				conflictId: c.req.param("id"),
				resolution,
				note: String(body.note || ""),
				stepUpToken: String(body.stepUpToken || c.req.header("x-arb-step-up-token") || ""),
				confirmPhrase: String(body.confirmPhrase || ""),
			});
			return okEnvelope(c, resolved);
		} catch (err) {
			return errorEnvelope(c, err);
		}
	});

	// =========================================================================
	// M3.2 AUTONOMOUS ARBITRAGE STRATEGY GOVERNANCE ROUTES (DEFAULT OFF / SHADOW)
	// =========================================================================
	const requireAutoController = (): ArbAutoStrategyController => {
		if (!autoController) {
			throw new ArbExecError("自主套利策略治理控制器未挂载", 503, "auto_controller_not_attached");
		}
		return autoController;
	};

	app.get("/auto/status", async (c) => {
		try {
			return okEnvelope(c, await requireAutoController().getState());
		} catch (err) {
			return errorEnvelope(c, err);
		}
	});

	app.get("/auto/decisions", async (c) => {
		try {
			const limit = Number(c.req.query("limit") ?? 50);
			return okEnvelope(c, await requireAutoController().listDecisions(Number.isFinite(limit) ? limit : 50));
		} catch (err) {
			return errorEnvelope(c, err);
		}
	});

	app.get("/auto/shadow-runs", async (c) => {
		try {
			const limit = Number(c.req.query("limit") ?? 20);
			return okEnvelope(c, await requireAutoController().listShadowRuns(Number.isFinite(limit) ? limit : 20));
		} catch (err) {
			return errorEnvelope(c, err);
		}
	});

	app.post("/auto/evaluate", async (c) => {
		try {
			const body = parseBody(c);
			const ctrl = requireAutoController();
			if (body.exitInput !== undefined) {
				if (!body.exitInput || typeof body.exitInput !== "object" || Array.isArray(body.exitInput)) {
					throw new ArbExecError("exitInput 必须为合法对象", 400, "invalid_auto_evaluate_input");
				}
				const st = await ctrl.getState();
				const exitDecision = arbitrateArbExitPriority(body.exitInput as ArbExitArbitrationInput, st.rule);
				return okEnvelope(c, { exitDecision });
			}
			const candCheck = validateCandidateInput(body.candidate);
			if (!candCheck.ok) {
				throw new ArbExecError(`candidate 参数无效: ${candCheck.reasons.join(", ")}`, 400, "invalid_auto_evaluate_input");
			}
			const result = await ctrl.evaluateCandidateReadOnly(candCheck.candidate as ArbAutoCandidateInput);
			return okEnvelope(c, result, 200, result.reasonCodes);
		} catch (err) {
			return errorEnvelope(c, err);
		}
	});

	app.post("/auto/shadow-simulate", async (c) => {
		try {
			const body = parseBody(c);
			if (!Array.isArray(body.samples) || body.samples.length === 0 || body.samples.length > 500) {
				throw new ArbExecError("samples 必须为 1–500 条影子样本数组", 400, "invalid_shadow_samples");
			}
			const splitMs = Number(body.holdoutSplitAtMs);
			if (!Number.isFinite(splitMs)) {
				throw new ArbExecError("holdoutSplitAtMs 必须为有效时间戳", 400, "invalid_holdout_split");
			}
			let minHoldout: number | undefined;
			if (body.minHoldoutAdmittedSamples !== undefined) {
				const parsedMin = Number(body.minHoldoutAdmittedSamples);
				if (!Number.isInteger(parsedMin) || parsedMin < 1) {
					throw new ArbExecError("minHoldoutAdmittedSamples 必须为正整数", 400, "invalid_min_holdout_samples");
				}
				minHoldout = parsedMin;
			}
			const res = await requireAutoController().runAndArchiveShadowHoldout({
				holdoutSplitAtMs: splitMs,
				samples: body.samples as ShadowHoldoutSample[],
				minHoldoutAdmittedSamples: minHoldout,
			});
			return okEnvelope(c, res, 200, res.report.promotionBlockingReasons);
		} catch (err) {
			return errorEnvelope(c, err);
		}
	});

	app.post("/auto/kill", async (c) => {
		try {
			const body = parseBody(c);
			const st = await requireAutoController().killAutoStrategy({
				operatorId: getActor(c),
				reason: String(body.reason || "operator_auto_kill"),
				stepUpToken: String(body.stepUpToken || c.req.header("x-arb-step-up-token") || ""),
				confirmPhrase: String(body.confirmPhrase || ""),
			});
			return okEnvelope(c, st);
		} catch (err) {
			return errorEnvelope(c, err);
		}
	});

	app.post("/auto/config", async (c) => {
		try {
			const body = parseBody(c);
			const modeRaw = body.strategyMode !== undefined ? String(body.strategyMode) : undefined;
			if (modeRaw !== undefined && !["off", "shadow", "active"].includes(modeRaw)) {
				throw new ArbExecError("strategyMode 仅支持 off / shadow / active", 400, "invalid_strategy_mode");
			}
			if (body.rule !== undefined) {
				const ruleCheck = validateFrozenStrategyRule(body.rule);
				if (!ruleCheck.ok) {
					throw new ArbExecError(`rule 字段校验未通过: ${ruleCheck.reasons.join(", ")}`, 400, "invalid_rule_object");
				}
			}
			const st = await requireAutoController().updateConfig({
				operatorId: getActor(c),
				stepUpToken: String(body.stepUpToken || c.req.header("x-arb-step-up-token") || ""),
				confirmPhrase: String(body.confirmPhrase || ""),
				autoEnabled: typeof body.autoEnabled === "boolean" ? body.autoEnabled : undefined,
				strategyMode: modeRaw as ArbAutoStrategyMode | undefined,
				rule: body.rule as FrozenArbStrategyRule | undefined,
			});
			return okEnvelope(c, st);
		} catch (err) {
			return errorEnvelope(c, err);
		}
	});

	app.post("/auto/principal/issue", async (c) => {
		try {
			const body = parseBody(c);
			if (!Array.isArray(body.allowedActions) || !Array.isArray(body.allowedSymbols) || !Array.isArray(body.allowedExchanges)) {
				throw new ArbExecError("缺少合法的 allowedActions / allowedSymbols / allowedExchanges 数组", 400, "invalid_principal_params");
			}
			let ttlMs: number | undefined;
			if (body.ttlMs !== undefined) {
				const parsedTtl = Number(body.ttlMs);
				if (!Number.isFinite(parsedTtl)) {
					throw new ArbExecError("ttlMs 必须为有限毫秒数", 400, "invalid_principal_ttl");
				}
				ttlMs = parsedTtl;
			}
			const res = await requireAutoController().issuePrincipal({
				operatorId: getActor(c),
				stepUpToken: String(body.stepUpToken || c.req.header("x-arb-step-up-token") || ""),
				confirmPhrase: String(body.confirmPhrase || ""),
				allowedActions: body.allowedActions as ArbAutoPrincipalAction[],
				allowedSymbols: body.allowedSymbols.map(String),
				allowedExchanges: body.allowedExchanges as ("binance" | "okx" | "gate")[],
				ttlMs,
			});
			return okEnvelope(c, res, 201);
		} catch (err) {
			return errorEnvelope(c, err);
		}
	});

	app.post("/auto/principal/revoke", async (c) => {
		try {
			const body = parseBody(c);
			const res = await requireAutoController().revokePrincipal({
				operatorId: getActor(c),
				principalId: String(body.principalId || ""),
				stepUpToken: String(body.stepUpToken || c.req.header("x-arb-step-up-token") || ""),
				confirmPhrase: String(body.confirmPhrase || ""),
			});
			return okEnvelope(c, res);
		} catch (err) {
			return errorEnvelope(c, err);
		}
	});

	app.post("/auto/recovery/authorize", async (c) => {
		try {
			const body = parseBody(c);
			const level = String(body.level || "") as ArbAutoRecoveryLevel;
			if (!["resume_monitor", "allow_manual_derisk", "allow_auto_new_risk"].includes(level)) {
				throw new ArbExecError("level 仅支持 resume_monitor / allow_manual_derisk / allow_auto_new_risk", 400, "invalid_recovery_level");
			}
			const st = await requireAutoController().authorizeRecoveryLevel({
				operatorId: getActor(c),
				level,
				stepUpToken: String(body.stepUpToken || c.req.header("x-arb-step-up-token") || ""),
				confirmPhrase: String(body.confirmPhrase || ""),
				rootCauseNote: typeof body.rootCauseNote === "string" ? body.rootCauseNote : undefined,
			});
			return okEnvelope(c, st);
		} catch (err) {
			return errorEnvelope(c, err);
		}
	});

	return app;
}
