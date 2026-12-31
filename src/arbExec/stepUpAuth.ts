/**
 * Single-Host Single-Admin Step-Up Authentication & Loopback/Socket HMAC IPC (Review Refinement #1).
 *
 * - Step-up auth: Verifies independent `ARB_ADMIN_PASSWORD` via constant-time hash comparison and
 *   issues a 60-second single-use, single-action token bound to `(operatorId, action, targetScope, jti)`.
 * - Consumed JTIs are persisted in `arb_consumed_step_up_tokens` so tokens can NEVER be replayed across
 *   restarts or reused across actions.
 * - HMAC IPC: Signs & verifies requests between the main dashboard process (`3100`) and the isolated
 *   `quant-arb-exec` service (`127.0.0.1:3199` / Unix socket) with ±30s timestamp window + nonce replay cache.
 */

import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { Client } from "@libsql/client";
import type { ArbHighRiskAction } from "./types";

const STEP_UP_TTL_MS = 60_000;
const IPC_MAX_SKEW_MS = 30_000;
const MAX_IPC_NONCE_CACHE = 4_096;
const STEP_UP_MAX_FAILURES = 5;
const STEP_UP_LOCKOUT_MS = 60_000;
const ACTIONS_REQUIRING_EXPLICIT_SCOPE = new Set<ArbHighRiskAction>([
	"open",
	"reduce",
	"close",
	"binding_save",
	"conflict_resolve",
	"auto_config",
	"auto_principal_issue",
	"auto_principal_revoke",
]);

export interface StepUpTokenClaims {
	jti: string;
	operatorId: string;
	action: ArbHighRiskAction;
	targetScope: string;
	issuedAt: number;
	expiresAt: number;
}

function sha256Buf(text: string): Buffer {
	return createHash("sha256").update(text, "utf8").digest();
}

export function constantTimeEqualText(a: string, b: string): boolean {
	if (!a || !b) return false;
	return timingSafeEqual(sha256Buf(a), sha256Buf(b));
}

export class StepUpAuthService {
	private readonly signingSecret: string;
	private readonly adminPassword: string;
	private readonly nowFn: () => number;
	private readonly failedAttempts = new Map<string, { count: number; lockedUntil: number }>();

	constructor(options: {
		adminPassword?: string;
		signingSecret?: string;
		nowMs?: () => number;
	} = {}) {
		this.adminPassword = options.adminPassword ?? process.env.ARB_ADMIN_PASSWORD ?? "";
		this.signingSecret = options.signingSecret
			?? process.env.ARB_STEP_UP_SECRET
			?? (this.adminPassword ? createHash("sha256").update(`arb-step-up:${this.adminPassword}`).digest("hex") : "");
		this.nowFn = options.nowMs ?? Date.now;
	}

	isConfigured(): boolean {
		return this.adminPassword.length >= 8 && this.signingSecret.length >= 16;
	}

	/**
	 * Authenticate operator via independent `ARB_ADMIN_PASSWORD` and issue a 60s single-action token.
	 */
	issueStepUpToken(params: {
		password: string;
		operatorId: string;
		action: ArbHighRiskAction;
		targetScope?: string;
	}): { token: string; claims: StepUpTokenClaims } {
		if (!this.isConfigured()) {
			throw new StepUpAuthError("未配置隔离套利独立管理口令 (ARB_ADMIN_PASSWORD ≥ 8 位)，拒绝签发二次认证令牌", 503);
		}
		const opId = String(params.operatorId || "").trim().slice(0, 64);
		if (!opId) {
			throw new StepUpAuthError("缺少操作员身份标识", 400);
		}
		const now = this.nowFn();
		const lockInfo = this.failedAttempts.get(opId);
		if (lockInfo && lockInfo.lockedUntil > now) {
			throw new StepUpAuthError("二次认证失败次数过多，已触发临时冷却保护，请稍后重试", 429);
		}
		if (!constantTimeEqualText(params.password, this.adminPassword)) {
			const nextCount = (lockInfo && lockInfo.lockedUntil <= now ? lockInfo.count : 0) + 1;
			this.failedAttempts.set(opId, {
				count: nextCount >= STEP_UP_MAX_FAILURES ? 0 : nextCount,
				lockedUntil: nextCount >= STEP_UP_MAX_FAILURES ? now + STEP_UP_LOCKOUT_MS : 0,
			});
			throw new StepUpAuthError("隔离套利二次认证口令不正确", 401);
		}
		this.failedAttempts.delete(opId);

		const targetScope = String(params.targetScope || "").trim().slice(0, 128);
		if (ACTIONS_REQUIRING_EXPLICIT_SCOPE.has(params.action)) {
			if (!targetScope || targetScope === "*") {
				throw new StepUpAuthError("该高危动作必须绑定明确的目标范围 targetScope，禁止使用通配符 *", 400);
			}
		}

		const claims: StepUpTokenClaims = {
			jti: `su_${randomBytes(12).toString("hex")}`,
			operatorId: opId,
			action: params.action,
			targetScope: targetScope || "*",
			issuedAt: now,
			expiresAt: now + STEP_UP_TTL_MS,
		};
		const payloadB64 = Buffer.from(JSON.stringify(claims), "utf8").toString("base64url");
		const sig = createHmac("sha256", this.signingSecret).update(payloadB64).digest("base64url");
		return { token: `${payloadB64}.${sig}`, claims };
	}

	/**
	 * Verify AND atomically consume a single-use step-up token against `arb_consumed_step_up_tokens`.
	 * Rejects expired, forged, wrong-action, wrong-operator, wrong-scope, or replayed tokens.
	 */
	async verifyAndConsumeToken(
		db: Pick<Client, "execute">,
		token: string | undefined | null,
		expected: {
			operatorId: string;
			action: ArbHighRiskAction;
			targetScope?: string;
		},
	): Promise<StepUpTokenClaims> {
		if (!this.isConfigured()) {
			throw new StepUpAuthError("隔离套利二次认证服务未配置", 503);
		}
		if (!token || typeof token !== "string" || !token.includes(".")) {
			throw new StepUpAuthError("缺少有效的二次认证令牌，请先完成口令再认证", 401);
		}
		const [payloadB64, sig] = token.split(".");
		if (!payloadB64 || !sig) {
			throw new StepUpAuthError("二次认证令牌格式无效", 401);
		}
		const expectedSig = createHmac("sha256", this.signingSecret).update(payloadB64).digest("base64url");
		if (!constantTimeEqualText(sig, expectedSig)) {
			throw new StepUpAuthError("二次认证令牌签名校验失败", 401);
		}

		let claims: StepUpTokenClaims;
		try {
			claims = JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf8")) as StepUpTokenClaims;
		} catch {
			throw new StepUpAuthError("二次认证令牌载荷解析失败", 401);
		}

		const now = this.nowFn();
		if (!claims.jti || !Number.isFinite(claims.expiresAt) || now > claims.expiresAt || now + 5_000 < claims.issuedAt) {
			throw new StepUpAuthError("二次认证令牌已过期，请重新认证", 401);
		}
		if (claims.operatorId !== expected.operatorId) {
			throw new StepUpAuthError("二次认证令牌与当前操作员不匹配", 403);
		}
		if (claims.action !== expected.action) {
			throw new StepUpAuthError("二次认证令牌动作权限不匹配（禁止跨动作复用）", 403);
		}
		if (ACTIONS_REQUIRING_EXPLICIT_SCOPE.has(expected.action)) {
			if (!expected.targetScope || claims.targetScope === "*" || claims.targetScope !== expected.targetScope) {
				throw new StepUpAuthError("二次认证令牌目标范围不匹配（禁止通配符或跨目标复用）", 403);
			}
		} else if (expected.targetScope && claims.targetScope !== "*" && claims.targetScope !== expected.targetScope) {
			throw new StepUpAuthError("二次认证令牌目标范围不匹配", 403);
		}

		// Atomic single-use consumption via UNIQUE PRIMARY KEY on `jti`; distinguish constraint replay (409) vs storage error (503)
		try {
			await db.execute({
				sql: `INSERT INTO arb_consumed_step_up_tokens (jti, operator_id, action, consumed_at)
					VALUES (?, ?, ?, ?)`,
				args: [claims.jti, claims.operatorId, claims.action, now],
			});
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			if (/UNIQUE|PRIMARY KEY|CONSTRAINT/i.test(msg)) {
				throw new StepUpAuthError("二次认证令牌已被消费（禁止重放）", 409);
			}
			throw new StepUpAuthError("隔离执行库写入失败，无法核销二次认证令牌", 503);
		}
		return claims;
	}
}

export class StepUpAuthError extends Error {
	readonly status: 400 | 401 | 403 | 409 | 429 | 503;
	constructor(message: string, status: 400 | 401 | 403 | 409 | 429 | 503 = 401) {
		super(message);
		this.status = status;
	}
}

// ============================================================================
// LOOPBACK / UNIX-SOCKET HMAC-SHA256 IPC AUTHENTICATOR
// ============================================================================

export interface SignedIpcHeaders {
	"x-arb-ipc-ts": string;
	"x-arb-ipc-nonce": string;
	"x-arb-ipc-actor": string;
	"x-arb-ipc-sig": string;
}

export function buildIpcSignature(
	secret: string,
	method: string,
	pathAndQuery: string,
	timestampMs: string,
	nonce: string,
	actor: string,
	rawBody: string,
	idempotencyKey = "",
): string {
	const bodyHash = createHash("sha256").update(rawBody, "utf8").digest("hex");
	const canonical = `${method.toUpperCase()}\n${pathAndQuery}\n${timestampMs}\n${nonce}\n${actor}\n${idempotencyKey}\n${bodyHash}`;
	return createHmac("sha256", secret).update(canonical, "utf8").digest("hex");
}

export function signIpcRequest(
	secret: string,
	method: string,
	pathAndQuery: string,
	actor: string,
	rawBody = "",
	nowMs = Date.now(),
	idempotencyKey = "",
): SignedIpcHeaders {
	const ts = String(nowMs);
	const nonce = randomBytes(12).toString("hex");
	const sig = buildIpcSignature(secret, method, pathAndQuery, ts, nonce, actor, rawBody, idempotencyKey);
	return {
		"x-arb-ipc-ts": ts,
		"x-arb-ipc-nonce": nonce,
		"x-arb-ipc-actor": actor,
		"x-arb-ipc-sig": sig,
	};
}

export class IpcHmacVerifier {
	private readonly secret: string;
	private readonly nowFn: () => number;
	private readonly seenNonces = new Map<string, number>();

	constructor(secret: string, nowMs: () => number = Date.now) {
		this.secret = secret;
		this.nowFn = nowMs;
	}

	verify(params: {
		method: string;
		pathAndQuery: string;
		headers: {
			ts?: string | null;
			nonce?: string | null;
			actor?: string | null;
			sig?: string | null;
			idempotencyKey?: string | null;
		};
		rawBody: string;
	}): { ok: true; actor: string } | { ok: false; reason: string; status: 401 | 403 | 429 } {
		if (!this.secret || this.secret.length < 16) {
			return { ok: false, reason: "ipc_secret_not_configured", status: 403 };
		}
		const tsStr = String(params.headers.ts || "").trim();
		const nonce = String(params.headers.nonce || "").trim();
		const actor = String(params.headers.actor || "").trim();
		const sig = String(params.headers.sig || "").trim();
		const idemKey = String(params.headers.idempotencyKey || "").trim();
		if (!tsStr || !nonce || !actor || !sig) {
			return { ok: false, reason: "missing_ipc_hmac_headers", status: 401 };
		}
		if (nonce.length > 128 || actor.length > 128 || sig.length > 128 || idemKey.length > 128) {
			return { ok: false, reason: "ipc_header_too_long", status: 401 };
		}
		const tsNum = Number(tsStr);
		const now = this.nowFn();
		if (!Number.isSafeInteger(tsNum) || Math.abs(now - tsNum) > IPC_MAX_SKEW_MS) {
			return { ok: false, reason: "ipc_timestamp_out_of_window", status: 401 };
		}
		// Prune expired nonces and enforce hard memory cap (fail-closed, P2-1)
		if (this.seenNonces.size >= MAX_IPC_NONCE_CACHE) {
			for (const [k, exp] of this.seenNonces.entries()) {
				if (exp <= now) this.seenNonces.delete(k);
			}
			if (this.seenNonces.size >= MAX_IPC_NONCE_CACHE) {
				return { ok: false, reason: "ipc_nonce_cache_saturated", status: 429 };
			}
		}
		if (this.seenNonces.has(nonce)) {
			return { ok: false, reason: "ipc_nonce_replayed", status: 401 };
		}
		const expected = buildIpcSignature(this.secret, params.method, params.pathAndQuery, tsStr, nonce, actor, params.rawBody, idemKey);
		if (!constantTimeEqualText(sig, expected)) {
			return { ok: false, reason: "ipc_signature_mismatch", status: 401 };
		}
		this.seenNonces.set(nonce, now + IPC_MAX_SKEW_MS * 2);
		return { ok: true, actor };
	}
}
