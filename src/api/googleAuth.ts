import { createHash, randomBytes } from "node:crypto";
import type { Client } from "@libsql/client";
import type { Context, Hono } from "hono";
import { deleteCookie, getSignedCookie, setSignedCookie } from "hono/cookie";
import { createLogger } from "../utils/loggerUtils";

import { createRemoteJWKSet, customFetch, decodeProtectedHeader, jwtVerify } from "jose";

const jwksUri = "https://www.googleapis.com/oauth2/v3/certs";
const googleKeys = createRemoteJWKSet(new URL(jwksUri), {
	cacheMaxAge: 300_000, cooldownDuration: 30_000, timeoutDuration: 4000,
	[customFetch]: async (url, { signal }) => {
		if (url !== jwksUri) throw new Error("Invalid key source");
		return fetch(jwksUri, { method: "GET", redirect: "error", signal });
	},
});

const path = "/api/auth/google";
const bindingKey = "auth:google:dashboard";
const flowLifetime = 600;
const logger = createLogger({ name: "google-auth", level: "warn" });

type AuthOptions = {
	db: Client;
	ensureConfigTable: () => Promise<void>;
	getSession: (c: Context) => { token: string; method: "password" | "google" } | undefined;
	issueSession: (c: Context) => Promise<{ token: string; expiresAt: string }>;
};

type Flow = {
	state: string;
	nonce: string;
	verifier: string;
	expiresAt: number;
	passwordSession?: string;
	code?: string;
};

function getSettings() {
	const clientId = process.env.GOOGLE_OAUTH_CLIENT_ID?.trim();
	const clientSecret = process.env.GOOGLE_OAUTH_CLIENT_SECRET?.trim();
	const redirectUri = process.env.GOOGLE_OAUTH_REDIRECT_URI?.trim();
	const password = process.env.CLOSE_POSITION_PASSWORD;
	if (!clientId || !clientSecret || !redirectUri || !password) return;
	let redirect: URL;
	try { redirect = new URL(redirectUri); } catch { return; }
	const secure = redirect.protocol === "https:";
	const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(redirect.hostname);
	if ((!secure && !(loopback && redirect.protocol === "http:")) ||
		redirect.pathname !== `${path}/callback` || redirect.search || redirect.hash ||
		redirect.username || redirect.password || redirect.href !== redirectUri) return;
	return {
		clientId, clientSecret, redirectUri, origin: redirect.origin,
		cookieName: secure ? "__Host-quant-google-flow" : "quant-google-flow",
		cookie: { path: "/", httpOnly: true, secure, sameSite: "Lax" as const },
		cookieKey: digest(JSON.stringify(["quant-google-flow", password, clientId, clientSecret, redirectUri])),
	};
}

type Settings = NonNullable<ReturnType<typeof getSettings>>;
const random = () => randomBytes(32).toString("base64url");
function digest(value: string) {
	return createHash("sha256").update(value).digest("base64url");
}

async function readFlow(c: Context, config: Settings): Promise<Flow | undefined> {
	const cookie = await getSignedCookie(c, config.cookieKey, config.cookieName);
	if (!cookie) return;
	const flow: Flow = JSON.parse(cookie);
	if (flow.expiresAt > Date.now()) return flow;
}

async function writeFlow(c: Context, config: Settings, flow: Flow) {
	await setSignedCookie(c, config.cookieName, JSON.stringify(flow), config.cookieKey, {
		...config.cookie,
		maxAge: Math.ceil((flow.expiresAt - Date.now()) / 1000),
	});
}

async function exchangeCode(config: Settings, flow: Flow & { code: string }): Promise<string> {
	// The ID token is obtained directly from Google's HTTPS token endpoint using
	// this client's secret and PKCE verifier. Browser-supplied ID tokens are not accepted.
	const response = await fetch("https://oauth2.googleapis.com/token", {
		method: "POST",
		body: new URLSearchParams({
			grant_type: "authorization_code", code: flow.code, code_verifier: flow.verifier,
			client_id: config.clientId, client_secret: config.clientSecret, redirect_uri: config.redirectUri,
		}),
		redirect: "error",
		signal: AbortSignal.timeout(10_000),
	});
	if (!response.ok) throw new Error(`Google token endpoint returned ${response.status}`);
	const result = await response.json() as { id_token?: unknown };
	const token = result.id_token;
	if (typeof token !== "string" || token.length > 16384) throw new Error("Google ID token missing");
	const header = decodeProtectedHeader(token);
	if (typeof header.kid !== "string" || !header.kid || header.jku || header.jwk || header.x5u || header.x5c) {
		throw new Error("Invalid Google signing key reference");
	}
	const { payload: claims } = await jwtVerify(token, googleKeys, {
		algorithms: ["RS256"], issuer: ["accounts.google.com", "https://accounts.google.com"],
		audience: config.clientId, requiredClaims: ["sub", "exp", "iat", "nonce"],
	});
	if (claims.aud !== config.clientId || (claims.azp !== undefined && claims.azp !== config.clientId) ||
		!Number.isSafeInteger(claims.exp) || !Number.isSafeInteger(claims.iat) ||
		claims.iat! > Math.floor(Date.now() / 1000) + 60 || claims.iat! >= claims.exp! ||
		claims.nonce !== flow.nonce || typeof claims.sub !== "string" || !/^[\x21-\x7e]{1,255}$/.test(claims.sub)) {
		throw new Error("Google ID token claims did not match OAuth flow");
	}
	return claims.sub;
}

export function registerGoogleAuthRoutes(app: Hono, options: AuthOptions) {
	async function getBinding() {
		await options.ensureConfigTable();
		const result = await options.db.execute({
			sql: "SELECT value FROM system_config WHERE key = ?", args: [bindingKey],
		});
		return result.rows[0]?.value;
	}

	app.use(`${path}/*`, async (c, next) => {
		c.header("Cache-Control", "no-store");
		c.header("Referrer-Policy", "no-referrer");
		await next();
	});

	app.get(`${path}/status`, async (c) => {
		const session = options.getSession(c);
		const enabled = Boolean(getSettings());
		const bound = enabled && Boolean(await getBinding());
		return c.json({ enabled, bound, canBind: enabled && !bound && session?.method === "password", authenticated: Boolean(session) });
	});

	app.post(`${path}/start`, async (c) => {
		const config = getSettings();
		if (!config) return c.json({ message: "Google 登录尚未配置" }, 403);
		if (c.req.header("Origin") !== config.origin) return c.json({ message: "请从配置的仪表盘地址访问 Google 登录" }, 403);
		const body = await c.req.json().catch(() => null);
		const mode = body?.mode;
		if (mode !== "bind" && mode !== "login") return c.json({ message: "无效的 Google 操作" }, 400);
		const session = options.getSession(c);
		if (mode === "bind" && session?.method !== "password") return c.json({ message: "请先用管理密码登录，再绑定 Google" }, 403);
		const bound = Boolean(await getBinding());
		if (mode === "bind" && bound) return c.json({ message: "管理员已绑定 Google 账号" }, 409);
		if (mode === "login" && !bound) return c.json({ message: "请先用管理密码登录并绑定 Google 账号" }, 403);
		const flow: Flow = {
			state: random(), nonce: random(), verifier: random(), expiresAt: Date.now() + flowLifetime * 1000,
			passwordSession: mode === "bind" && session ? digest(session.token) : undefined,
		};
		await writeFlow(c, config, flow);
		const authorize = new URL("https://accounts.google.com/o/oauth2/v2/auth");
		authorize.search = new URLSearchParams({
			client_id: config.clientId, redirect_uri: config.redirectUri, response_type: "code",
			scope: "openid email", state: flow.state, nonce: flow.nonce, prompt: "select_account",
			code_challenge_method: "S256", code_challenge: digest(flow.verifier),
		}).toString();
		return c.json({ url: authorize.href, state: flow.state });
	});

	app.get(`${path}/callback`, async (c) => {
		const config = getSettings();
		if (!config) return c.redirect("/?google_auth=invalid", 303);
		const flow = await readFlow(c, config);
		if (!flow || flow.code || flow.state !== c.req.query("state")) return c.redirect("/?google_auth=invalid", 303);
		const code = c.req.query("code");
		if (!code || code.length > 1024 || c.req.query("error")) {
			deleteCookie(c, config.cookieName, config.cookie);
			return c.redirect("/?google_auth=cancelled", 303);
		}
		await writeFlow(c, config, { ...flow, code });
		return c.redirect("/?google_auth=complete", 303);
	});

	app.post(`${path}/complete`, async (c) => {
		const config = getSettings();
		if (!config || c.req.header("Origin") !== config.origin) return c.json({ message: "Google 登录不可用" }, 403);
		const body = await c.req.json().catch(() => null);
		const flow = await readFlow(c, config);
		if (!flow?.code || flow.state !== body?.state) return c.json({ message: "Google 验证已失效，请重试" }, 403);
		deleteCookie(c, config.cookieName, config.cookie);
		const hasPasswordSession = () => {
			const session = options.getSession(c);
			return session?.method === "password" && digest(session.token) === flow.passwordSession;
		};
		if (flow.passwordSession && !hasPasswordSession()) return c.json({ message: "密码登录会话已失效，请重新登录后绑定" }, 403);
		let subject: string;
		try {
			subject = await exchangeCode(config, { ...flow, code: flow.code });
		} catch {
			logger.warn("Google OAuth 授权码交换或身份校验失败");
			return c.json({ message: "Google 验证失败，请重试或用密码登录" }, 502);
		}
		if (flow.passwordSession) {
			if (!hasPasswordSession()) return c.json({ message: "密码登录会话已失效，请重新登录后绑定" }, 403);
			await options.ensureConfigTable();
			const result = await options.db.execute({
				sql: "INSERT INTO system_config(key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO NOTHING",
				args: [bindingKey, subject, new Date().toISOString()],
			});
			if (!result.rowsAffected && await getBinding() !== subject) return c.json({ message: "管理员已绑定另一个 Google 账号" }, 409);
			return c.json({ bound: true });
		}
		if (await getBinding() !== subject) return c.json({ message: "这个 Google 账号尚未绑定，请用管理密码登录" }, 403);
		return c.json(await options.issueSession(c));
	});
}
